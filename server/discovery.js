import { randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';
import { elementText, escapeXml, operation, scopes } from './onvif.js';

const PORT = 3702;
const GROUP = '239.255.255.250';
const REFRESH_MS = 5000;
const WINDOW_MS = 2000;
const PROBES_PER_WINDOW = 5;
const MAX_SENDERS = 256;

/** The message id of a search that cameras should answer, or ''. */
export function probeId(xml) {
  if (operation(xml) !== 'Probe') return '';
  const wanted = elementText(xml, 'Types').split(/\s+/).filter(Boolean).map(type => type.split(':').at(-1));
  // Windows looks for PCs and printers with a "Device" of another namespace.
  const forCameras = wanted.every(type => type === 'NetworkVideoTransmitter'
    || (type === 'Device' && xml.includes('http://www.onvif.org/ver10/device/wsdl')));
  const id = elementText(xml, 'MessageID');
  return forCameras && /^[\w:./{}@#?=+~-]{1,100}$/.test(id) ? id : '';
}

export function probeMatch({ uuid, name, port }, address, relatesTo) {
  const url = `http://${address}${port === 80 ? '' : `:${port}`}/onvif/device_service`;
  return `<?xml version="1.0" encoding="UTF-8"?><s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:a="http://schemas.xmlsoap.org/ws/2004/08/addressing" xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" xmlns:dn="http://www.onvif.org/ver10/network/wsdl" xmlns:tds="http://www.onvif.org/ver10/device/wsdl"><s:Header><a:MessageID>urn:uuid:${randomUUID()}</a:MessageID><a:RelatesTo>${escapeXml(relatesTo)}</a:RelatesTo><a:To>http://schemas.xmlsoap.org/ws/2004/08/addressing/role/anonymous</a:To><a:Action>http://schemas.xmlsoap.org/ws/2005/04/discovery/ProbeMatches</a:Action></s:Header><s:Body><d:ProbeMatches><d:ProbeMatch><a:EndpointReference><a:Address>urn:uuid:${uuid}</a:Address></a:EndpointReference><d:Types>dn:NetworkVideoTransmitter tds:Device</d:Types><d:Scopes>${escapeXml(scopes({ name }).join(' '))}</d:Scopes><d:XAddrs>${url}</d:XAddrs><d:MetadataVersion>1</d:MetadataVersion></d:ProbeMatch></d:ProbeMatches></s:Body></s:Envelope>`;
}

/**
 * Says whether to answer. One search arrives once for every interface that
 * listens, so repeats of its id are dropped, and nobody gets more than a few
 * answers a second: a small forged search must not become a flood of replies.
 */
export function probeLimiter() {
  const senders = new Map();
  return (address, id) => {
    const now = Date.now();
    for (const [key, { until }] of senders) if (until <= now) senders.delete(key);
    const { until, ids } = senders.get(address) ?? { until: now + WINDOW_MS, ids: new Set() };
    if (ids.has(id) || ids.size >= PROBES_PER_WINDOW) return false;
    if (!senders.has(address) && senders.size >= MAX_SENDERS) return false;
    senders.set(address, { until, ids: ids.add(id) });
    return true;
  };
}

/** The address of ours that this device can reach. */
const localAddressTo = address => new Promise((resolve, reject) => {
  const socket = createSocket('udp4');
  socket.once('error', reject);
  socket.connect(PORT, address, () => {
    resolve(socket.address().address);
    socket.close();
  });
});

/** Answers recorders that search the network for ONVIF cameras. */
export function startDiscovery({ cameras, log }) {
  const allow = probeLimiter();
  const own = new Map(); // a camera's address -> { mac, socket }
  let timer;
  let closed = false;

  const main = createSocket({ type: 'udp4', reuseAddr: true });
  // A lost reply is harmless, because recorders keep searching.
  const reply = (socket, text, { port, address }) => socket.send(text, port, address, () => {});

  async function answer(message, sender) {
    const xml = message.toString();
    const id = probeId(xml);
    if (!id || !sender.port || !allow(sender.address, id)) return;
    const shared = await localAddressTo(sender.address).catch(() => '');
    if (closed) return;
    for (const camera of cameras()) {
      if (!camera.ip && shared) reply(main, probeMatch(camera, shared, id), sender);
      // UniFi Protect takes the MAC of whoever sends the reply as the camera's MAC.
      if (own.has(camera.ip)) reply(own.get(camera.ip).socket, probeMatch(camera, camera.ip, id), sender);
    }
  }

  function joinMain() {
    try {
      main.addMembership(GROUP);
    } catch {
      // Without a default route the kernel cannot pick an interface.
      main.addMembership(GROUP, Object.values(networkInterfaces()).flat().find(({ family, internal }) => family === 'IPv4' && !internal)?.address);
    }
  }

  function leave(ip) {
    const { socket } = own.get(ip);
    own.delete(ip);
    socket.close();
    try {
      main.dropMembership(GROUP, ip);
    } catch { /* see join */ }
  }

  function join(ip, mac) {
    const socket = createSocket({ type: 'udp4', reuseAddr: true });
    own.set(ip, { mac, socket });
    // The address may not be up yet. The next refresh tries again.
    socket.on('error', () => { if (own.get(ip)?.socket === socket) leave(ip); });
    socket.on('message', answer);
    socket.bind(PORT, ip);
    try {
      main.addMembership(GROUP, ip);
    } catch {
      // Fails when addresses share one interface (ipvlan), or past the kernel's
      // limit of 20. Searches then still arrive through the main interface.
    }
  }

  function refresh() {
    const wanted = new Map(cameras().filter(camera => camera.ip).map(camera => [camera.ip, camera.mac]));
    // Another MAC on the same address means that another interface holds it now.
    for (const [ip, { mac }] of own) if (wanted.get(ip) !== mac) leave(ip);
    for (const [ip, mac] of wanted) if (!own.has(ip)) join(ip, mac);
  }

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    for (const ip of [...own.keys()]) leave(ip);
    main.close();
  }

  main.on('error', err => {
    log.warn(`Recorders cannot find the cameras by themselves, add them by address instead (${err.message})`);
    close();
  });
  main.on('message', answer);
  main.bind(PORT, () => {
    try {
      joinMain();
    } catch (err) {
      log.warn(`Searches for cameras do not reach this container: ${err.message}`);
    }
    refresh();
    timer = setInterval(refresh, REFRESH_MS);
  });

  return { close };
}
