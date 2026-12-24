import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { sleep } from './process.js';

const NAME = 'w2r';
const RULE_PRIORITY = '1000';
const run = promisify(execFile);

// Not through process.js: this is the one helper that needs NET_ADMIN, which
// process.js takes away from everything it starts.
async function iproute(...args) {
  try {
    return (await run('ip', args, { timeout: 10_000 })).stdout;
  } catch (err) {
    throw new Error(err.stderr?.trim().split('\n')[0] || err.message);
  }
}

const query = async (...args) => JSON.parse(await iproute('-j', ...args) || '[]');

const toNumber = ip => ip.split('.').reduce((sum, part) => sum * 256 + Number(part), 0);
const toAddress = number => [24, 16, 8, 0].map(shift => (number >>> shift) & 255).join('.');

function hasNetAdmin() {
  const [, held] = /^CapEff:\s*(\w+)/m.exec(readFileSync('/proc/self/status', 'utf8'));
  return Boolean(Number.parseInt(held.slice(-8), 16) & (1 << 12));
}

/** UniFi Protect knows a camera by its MAC, so it follows from the stream's id and never changes. */
export function stableMac(id) {
  const bytes = createHash('sha256').update(`web2rtsp mac ${id}`).digest().subarray(0, 6);
  bytes[0] = (bytes[0] & 0xfc) | 2; // locally administered, not multicast
  return bytes.toString('hex').match(/../g).join(':');
}

/** Gives a stream its own address on the LAN, so recorders see a separate camera. */
export class CameraNetwork {
  mode = 'other';

  #parent;
  #blocked = 'The network setup of this container could not be read';
  #cameras = new Map();
  #turn = Promise.resolve();

  constructor(log) {
    this.log = log;
  }

  async start() {
    try {
      const [route] = await query('-4', 'route', 'show', 'default');
      const dev = route?.dev ?? 'eth0'; // a camera network may have no router
      const [link] = await query('-d', 'addr', 'show', 'dev', dev);
      const { local, prefixlen } = link.addr_info.find(address => address.family === 'inet');
      this.#parent = { dev, gateway: route?.gateway, ip: local, prefix: prefixlen, mac: link.address };
      const kind = link.linkinfo?.info_kind;
      if (kind === 'macvlan' || kind === 'ipvlan') this.mode = kind;
      // On Proxmox the container is connected to the LAN like a virtual machine. With Docker, the same
      // kind of interface leads to a network inside the server.
      else if (kind === 'veth' && process.env.container === 'lxc') this.mode = 'macvlan';
      this.#blocked = this.#findBlocker();
      if (!this.#blocked) await this.#removeLeftovers();
    } catch (err) {
      this.log.warn(`Streams cannot have their own address: ${err.message}`);
    }
  }

  #findBlocker() {
    if (this.mode === 'other') {
      return 'A stream can only have its own address when the container is on a custom network such as br0. It is on a bridge or host network now.';
    }
    if (!hasNetAdmin()) return 'The container needs --cap-add=NET_ADMIN in its Extra Parameters before a stream can have its own address';
    if (this.mode === 'macvlan' && readFileSync('/proc/sys/net/ipv4/conf/all/arp_ignore', 'utf8').trim() === '0') {
      this.log.warn('Add --sysctl net.ipv4.conf.all.arp_ignore=1 --sysctl net.ipv4.conf.all.arp_announce=2 to the Extra Parameters, or recorders can mix up cameras that have their own address');
    }
    return '';
  }

  async #removeLeftovers() {
    for (const { ifname } of await query('link', 'show')) {
      if (ifname.startsWith(NAME)) await iproute('link', 'del', ifname);
    }
    for (const { priority, src, table } of await query('rule', 'show')) {
      if (String(priority) === RULE_PRIORITY) await iproute('rule', 'del', 'from', src, 'table', String(table), 'priority', RULE_PRIORITY);
    }
  }

  /** Make the addresses match the streams. A failure is kept per stream, see of(). */
  sync(streams) {
    this.#turn = this.#turn.then(() => this.#apply(streams));
    return this.#turn;
  }

  async #apply(streams) {
    const wanted = new Map(streams.filter(s => s.enabled && s.ip).map(s => [s.id, s.ip]));
    const upToDate = id => {
      const camera = this.#cameras.get(id);
      return camera && !camera.error && camera.ip === wanted.get(id);
    };
    // Every old address goes first, so two streams can swap theirs.
    for (const [id, camera] of this.#cameras) {
      if (upToDate(id)) continue;
      if (!camera.error) await this.#takeDown(id, camera.ip);
      if (!wanted.has(id)) this.#cameras.delete(id);
    }
    await Promise.all([...wanted.keys()].filter(id => !upToDate(id)).map(id => this.#add(id, wanted.get(id))));
  }

  /** { ip, prefix, mac, error, sharedMac }, or null. The address only works while error is empty. */
  of(id) {
    return this.#cameras.get(id) ?? null;
  }

  async #add(id, ip) {
    const camera = { ip, prefix: this.#parent?.prefix ?? 0, mac: '', error: '', sharedMac: this.mode === 'ipvlan' };
    try {
      await this.#check(ip);
      if (this.mode === 'macvlan') {
        camera.mac = stableMac(id);
        await this.#addInterface(id, ip, camera.mac);
      } else {
        camera.mac = this.#parent.mac;
        await iproute('addr', 'replace', `${ip}/${camera.prefix}`, 'dev', this.#parent.dev);
      }
      this.log.info(`Camera address ${ip} is up (${camera.mac})`);
    } catch (err) {
      camera.error = err.message;
      this.log.warn(`Camera address ${ip} is not available: ${err.message}`);
    }
    this.#cameras.set(id, camera);
  }

  get #subnet() {
    const size = 2 ** (32 - this.#parent.prefix);
    const first = Math.floor(toNumber(this.#parent.ip) / size) * size;
    return { first, last: first + size - 1, text: `${toAddress(first)}/${this.#parent.prefix}` };
  }

  async #check(ip) {
    if (this.#blocked) throw new Error(this.#blocked);
    if (ip === this.#parent.ip) throw new Error(`${ip} is the address of the container itself`);
    if (ip === this.#parent.gateway) throw new Error(`${ip} is the address of your router`);
    const { first, last, text } = this.#subnet;
    const number = toNumber(ip);
    if (number <= first || number >= last) throw new Error(`${ip} is outside the container's network, ${text}`);
    const owner = await this.#findOwner(ip);
    if (owner) throw new Error(`${ip} is already used by another device (${owner})`);
  }

  /** MAC of a device that already answers for this address, or undefined. */
  async #findOwner(ip) {
    const { dev } = this.#parent;
    await iproute('neigh', 'flush', 'to', ip, 'dev', dev);
    // Any packet makes the kernel ask the LAN who has the address, and unlike
    // ping this needs no extra capability. Port 9 is "discard".
    const socket = createSocket('udp4');
    socket.on('error', () => {});
    socket.send('', 9, ip, () => socket.close());
    for (let tries = 0; tries < 10; tries += 1) {
      await sleep(100);
      const [neighbour] = await query('neigh', 'show', 'to', ip, 'dev', dev);
      if (neighbour?.lladdr) return neighbour.lladdr;
    }
  }

  async #addInterface(id, ip, mac) {
    const { dev, gateway, prefix } = this.#parent;
    const name = NAME + id.slice(0, 8);
    // Each address needs its own table to leave through its own interface. Its
    // numeric value is a table number nothing else uses.
    const table = String(toNumber(ip));
    try {
      await iproute('link', 'add', 'link', dev, 'name', name, 'address', mac, 'type', 'macvlan', 'mode', 'bridge');
      // Keeps the interface from picking up IPv6 addresses and routes, which Docker did not ask for.
      await iproute('link', 'set', name, 'addrgenmode', 'none').catch(() => {});
      await iproute('addr', 'add', `${ip}/${prefix}`, 'dev', name, 'noprefixroute');
      await iproute('link', 'set', name, 'up');
      await iproute('route', 'add', this.#subnet.text, 'dev', name, 'src', ip, 'table', table);
      if (gateway) await iproute('route', 'add', 'default', 'via', gateway, 'dev', name, 'src', ip, 'table', table);
      await iproute('rule', 'add', 'from', ip, 'table', table, 'priority', RULE_PRIORITY);
    } catch (err) {
      await this.#takeDown(id, ip);
      throw err;
    }
  }

  async #takeDown(id, ip) {
    const { dev, prefix } = this.#parent;
    const steps = this.mode === 'macvlan'
      ? [
        ['rule', 'del', 'from', ip, 'table', String(toNumber(ip)), 'priority', RULE_PRIORITY],
        ['link', 'del', NAME + id.slice(0, 8)],
      ]
      : [['addr', 'del', `${ip}/${prefix}`, 'dev', dev]];
    // After a half-finished add some of these do not exist.
    for (const step of steps) await iproute(...step).catch(() => {});
  }
}
