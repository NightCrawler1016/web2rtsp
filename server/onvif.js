import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { stableMac } from './network.js';

const MAX_BODY = 64 * 1024;
const LOGIN_LIFE_MS = 300_000;
const REALM = 'web2rtsp';
const SOAP = 'application/soap+xml; charset=utf-8';
const NAMESPACES = {
  s: 'http://www.w3.org/2003/05/soap-envelope',
  tt: 'http://www.onvif.org/ver10/schema',
  tds: 'http://www.onvif.org/ver10/device/wsdl',
  trt: 'http://www.onvif.org/ver10/media/wsdl',
  ter: 'http://www.onvif.org/ver10/error',
};

// ---- XML ------------------------------------------------------------------

export const escapeXml = value => String(value).toWellFormed()
  .replace(/[\0-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '')
  .replace(/[<>&"']/g, char => `&#${char.charCodeAt(0)};`);

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = text => text.replace(/&(?:(amp|lt|gt|quot|apos)|#(\d{1,5})|#x([\da-f]{1,4}));/gi,
  (_, name, decimal, hex) => (name ? ENTITIES[name.toLowerCase()] : String.fromCodePoint(decimal ?? `0x${hex}`)));

/** The request is named by the first element in the Body. UniFi Protect sends no SOAPAction header. */
export const operation = xml => /<(?:[\w-]+:)?Body(?:\s[^<>]*)?>\s*<(?:[\w-]+:)?(\w{1,80})/.exec(xml)?.[1] ?? '';

export const elementText = (xml, tag) =>
  unescapeXml(new RegExp(`<(?:[\\w-]+:)?${tag}(?:\\s[^<>]*)?>([^<]*)<`).exec(xml)?.[1].trim() ?? '');

/** What a camera says about itself, both here and in discovery. */
export function scopes({ name }) {
  // Encoded letters grow up to twelvefold, and a discovery reply has to fit in one packet.
  let label = '';
  for (const char of name.toWellFormed()) {
    const next = encodeURIComponent(char);
    if (label.length + next.length > 90) break;
    label += next;
  }
  return ['type/video_encoder', 'type/NetworkVideoTransmitter', 'Profile/Streaming', 'hardware/web2rtsp', `name/${label}`]
    .map(scope => `onvif://www.onvif.org/${scope}`);
}

const envelope = body => `<?xml version="1.0" encoding="UTF-8"?><s:Envelope ${
  Object.entries(NAMESPACES).map(([prefix, uri]) => `xmlns:${prefix}="${uri}"`).join(' ')}><s:Body>${body}</s:Body></s:Envelope>`;

const fault = (code, subcode, reason) => envelope(`<s:Fault><s:Code><s:Value>s:${code}</s:Value><s:Subcode><s:Value>${subcode}</s:Value></s:Subcode></s:Code><s:Reason><s:Text xml:lang="en">${escapeXml(reason)}</s:Text></s:Reason></s:Fault>`);

// ---- Login ----------------------------------------------------------------

const hash = (algorithm, text) => createHash(algorithm).update(text).digest();
const md5 = text => hash('md5', text).toString('hex');
// Hashed first because timingSafeEqual needs both sides to be the same length.
const same = (a, b) => timingSafeEqual(hash('sha256', a), hash('sha256', b));

function validToken(xml, { user, password }) {
  // The header may also hold a Timestamp with a Created of its own.
  const token = xml.slice(xml.search(/<(?:[\w-]+:)?UsernameToken[\s>]/));
  if (!same(elementText(token, 'Username'), user)) return false;
  const sent = elementText(token, 'Password');
  if (!/#PasswordDigest["']/.test(token)) return same(sent, password);
  const created = elementText(token, 'Created');
  if (!(Math.abs(Date.now() - Date.parse(created)) <= LOGIN_LIFE_MS)) return false;
  const nonce = Buffer.from(elementText(token, 'Nonce'), 'base64');
  return same(sent, hash('sha1', Buffer.concat([nonce, Buffer.from(created + password)])).toString('base64'));
}

// A nonce carries its own time and signature, so none have to be remembered.
const nonceKey = randomBytes(32);
const sign = time => createHmac('sha256', nonceKey).update(time).digest('hex');
const freshNonce = (nonce = '') => {
  const [time, signature = ''] = nonce.split('.');
  return same(signature, sign(time)) && Date.now() - Number(time) < LOGIN_LIFE_MS;
};

function digestFields(req) {
  const [, fields] = /^digest (.*)/i.exec(req.headers.authorization ?? '') ?? [];
  return fields && Object.fromEntries([...fields.matchAll(/(\w+)=(?:"([^"]*)"|([^\s,]+))/g)].map(([, key, quoted, plain]) => [key, quoted ?? plain]));
}

function validHttpLogin(req, { user, password }) {
  const [, basic] = /^basic (.*)/i.exec(req.headers.authorization ?? '') ?? [];
  if (basic) return same(Buffer.from(basic, 'base64'), `${user}:${password}`);
  const digest = digestFields(req);
  if (digest?.qop !== 'auth' || digest.uri !== req.url || !freshNonce(digest.nonce)) return false;
  const expected = md5([
    md5(`${user}:${REALM}:${password}`), digest.nonce, digest.nc, digest.cnonce, 'auth', md5(`${req.method}:${digest.uri}`),
  ].join(':'));
  return same(digest.response ?? '', expected);
}

// Only Digest is offered, though Basic is accepted: some recorders cannot read
// a reply that lists two kinds of login.
function challenge(req) {
  const digest = digestFields(req);
  const time = String(Date.now());
  const stale = digest && !freshNonce(digest.nonce) ? ', stale=true' : '';
  return { 'www-authenticate': `Digest realm="${REALM}", qop="auth", algorithm=MD5, nonce="${time}.${sign(time)}"${stale}` };
}

// ---- Operations -----------------------------------------------------------

const VERSION = '<tds:Version><tt:Major>2</tt:Major><tt:Minor>5</tt:Minor></tds:Version>';
const SESSION = '<tt:Multicast><tt:Address><tt:Type>IPv4</tt:Type><tt:IPv4Address>0.0.0.0</tt:IPv4Address></tt:Address><tt:Port>0</tt:Port><tt:TTL>1</tt:TTL><tt:AutoStart>false</tt:AutoStart></tt:Multicast><tt:SessionTimeout>PT60S</tt:SessionTimeout>';
const DEVICE_CAPABILITIES = '<tds:Capabilities><tds:Network/><tds:Security HttpDigest="true" UsernameToken="true"/><tds:System/></tds:Capabilities>';
const MEDIA_CAPABILITIES = '<trt:Capabilities SnapshotUri="true"><trt:ProfileCapabilities MaximumNumberOfProfiles="1"/><trt:StreamingCapabilities RTPMulticast="false" RTP_TCP="true" RTP_RTSP_TCP="true"/></trt:Capabilities>';

const PROFILE = 'main';
const QUALITY = 4;
// Must match what pipeline.js encodes.
const AUDIO = {
  aac: { encoding: 'AAC', kbps: 64, khz: 16 },
  g711: { encoding: 'G711', kbps: 64, khz: 8 },
};

const service = (prefix, url, capabilities) => `<tds:Service><tds:Namespace>${NAMESPACES[prefix]}</tds:Namespace><tds:XAddr>${url}</tds:XAddr>${capabilities && `<tds:Capabilities>${capabilities}</tds:Capabilities>`}${VERSION}</tds:Service>`;
const size = c => `<tt:Width>${c.width}</tt:Width><tt:Height>${c.height}</tt:Height>`;
const fixed = (tag, value) => `<tt:${tag}><tt:Min>${value}</tt:Min><tt:Max>${value}</tt:Max></tt:${tag}>`;
const mediaUri = uri => `<trt:MediaUri><tt:Uri>${escapeXml(uri)}</tt:Uri><tt:InvalidAfterConnect>false</tt:InvalidAfterConnect><tt:InvalidAfterReboot>false</tt:InvalidAfterReboot><tt:Timeout>PT60S</tt:Timeout></trt:MediaUri>`;
const config = (tag, token, body) => `<${tag} token="${token}"><tt:Name>${token}</tt:Name><tt:UseCount>1</tt:UseCount>${body}</${tag}>`;

const videoSource = (tag, c) => config(tag, 'video_source_config', `<tt:SourceToken>video_source</tt:SourceToken><tt:Bounds x="0" y="0" width="${c.width}" height="${c.height}"/>`);
const audioSource = tag => config(tag, 'audio_source_config', '<tt:SourceToken>audio_source</tt:SourceToken>');
const videoEncoder = (tag, c) => config(tag, 'video_encoder_config', `<tt:Encoding>H264</tt:Encoding><tt:Resolution>${size(c)}</tt:Resolution><tt:Quality>${QUALITY}</tt:Quality><tt:RateControl><tt:FrameRateLimit>${c.fps}</tt:FrameRateLimit><tt:EncodingInterval>1</tt:EncodingInterval><tt:BitrateLimit>${c.bitrate}</tt:BitrateLimit></tt:RateControl><tt:H264><tt:GovLength>${c.fps}</tt:GovLength><tt:H264Profile>Main</tt:H264Profile></tt:H264>${SESSION}`);
const audioEncoder = (tag, { audio }) => config(tag, 'audio_encoder_config', `<tt:Encoding>${audio.encoding}</tt:Encoding><tt:Bitrate>${audio.kbps}</tt:Bitrate><tt:SampleRate>${audio.khz}</tt:SampleRate>${SESSION}`);

const profile = (tag, c, token, name, isFixed) => `<${tag} token="${escapeXml(token)}" fixed="${isFixed}"><tt:Name>${escapeXml(name)}</tt:Name>`
  + videoSource('tt:VideoSourceConfiguration', c)
  + (c.audio ? audioSource('tt:AudioSourceConfiguration') : '')
  + videoEncoder('tt:VideoEncoderConfiguration', c)
  + (c.audio ? audioEncoder('tt:AudioEncoderConfiguration', c) : '')
  + `</${tag}>`;

function dateAndTime() {
  const now = new Date();
  return `<tds:SystemDateAndTime><tt:DateTimeType>NTP</tt:DateTimeType><tt:DaylightSavings>false</tt:DaylightSavings><tt:TimeZone><tt:TZ>UTC0</tt:TZ></tt:TimeZone><tt:UTCDateTime><tt:Time><tt:Hour>${now.getUTCHours()}</tt:Hour><tt:Minute>${now.getUTCMinutes()}</tt:Minute><tt:Second>${now.getUTCSeconds()}</tt:Second></tt:Time><tt:Date><tt:Year>${now.getUTCFullYear()}</tt:Year><tt:Month>${now.getUTCMonth() + 1}</tt:Month><tt:Day>${now.getUTCDate()}</tt:Day></tt:Date></tt:UTCDateTime></tds:SystemDateAndTime>`;
}

// Each returns what goes inside <...Response>, or false when this camera cannot
// answer. There is one profile, so the tokens a recorder sends are not checked:
// UniFi Protect is known to send an empty one.
const OPERATIONS = {
  tds: {
    GetSystemDateAndTime: dateAndTime,
    // UniFi Protect sets the clock of its cameras. Ours is the server's, so agree and do nothing.
    SetSystemDateAndTime: () => '',
    GetNTP: () => '<tds:NTPInformation><tt:FromDHCP>false</tt:FromDHCP></tds:NTPInformation>',
    SetNTP: () => '',
    GetServices: (c, xml) => {
      const detailed = elementText(xml, 'IncludeCapability') === 'true';
      return service('tds', c.deviceUrl, detailed ? DEVICE_CAPABILITIES : '') + service('trt', c.mediaUrl, detailed ? MEDIA_CAPABILITIES : '');
    },
    GetCapabilities: c => `<tds:Capabilities><tt:Device><tt:XAddr>${c.deviceUrl}</tt:XAddr></tt:Device><tt:Media><tt:XAddr>${c.mediaUrl}</tt:XAddr><tt:StreamingCapabilities><tt:RTPMulticast>false</tt:RTPMulticast><tt:RTP_TCP>true</tt:RTP_TCP><tt:RTP_RTSP_TCP>true</tt:RTP_RTSP_TCP></tt:StreamingCapabilities></tt:Media></tds:Capabilities>`,
    GetServiceCapabilities: () => DEVICE_CAPABILITIES,
    // UniFi Protect names the camera "<Manufacturer> <Model>".
    GetDeviceInformation: c => `<tds:Manufacturer>web2rtsp</tds:Manufacturer><tds:Model>${escapeXml(c.name)}</tds:Model><tds:FirmwareVersion>${escapeXml(process.env.APP_VERSION || 'dev')}</tds:FirmwareVersion><tds:SerialNumber>${escapeXml(c.serial)}</tds:SerialNumber><tds:HardwareId>${escapeXml(c.uuid)}</tds:HardwareId>`,
    GetScopes: c => scopes(c).map(scope => `<tds:Scopes><tt:ScopeDef>Fixed</tt:ScopeDef><tt:ScopeItem>${escapeXml(scope)}</tt:ScopeItem></tds:Scopes>`).join(''),
    GetDNS: () => '<tds:DNSInformation><tt:FromDHCP>false</tt:FromDHCP></tds:DNSInformation>',
    GetNetworkDefaultGateway: () => '<tds:NetworkGateway/>',
    GetHostname: c => `<tds:HostnameInformation><tt:FromDHCP>false</tt:FromDHCP><tt:Name>${escapeXml(c.path)}</tt:Name></tds:HostnameInformation>`,
    GetNetworkInterfaces: c => `<tds:NetworkInterfaces token="eth0"><tt:Enabled>true</tt:Enabled><tt:Info><tt:Name>eth0</tt:Name><tt:HwAddress>${c.mac || stableMac(c.id)}</tt:HwAddress><tt:MTU>1500</tt:MTU></tt:Info><tt:IPv4><tt:Enabled>true</tt:Enabled><tt:Config><tt:Manual><tt:Address>${c.ip || c.localAddress}</tt:Address><tt:PrefixLength>${c.prefix}</tt:PrefixLength></tt:Manual><tt:DHCP>false</tt:DHCP></tt:Config></tt:IPv4></tds:NetworkInterfaces>`,
  },
  trt: {
    GetServiceCapabilities: () => MEDIA_CAPABILITIES,
    GetProfiles: c => profile('trt:Profiles', c, PROFILE, PROFILE, true),
    GetProfile: c => profile('trt:Profile', c, PROFILE, PROFILE, true),
    // Synology makes a profile of its own while adding a camera and deletes it
    // later, and stops when that fails. It gets the only stream there is.
    CreateProfile: (c, xml) => profile('trt:Profile', c, elementText(xml, 'Token') || 'extra', elementText(xml, 'Name'), false),
    DeleteProfile: () => '',
    GetVideoSources: c => `<trt:VideoSources token="video_source"><tt:Framerate>${c.fps}</tt:Framerate><tt:Resolution>${size(c)}</tt:Resolution></trt:VideoSources>`,
    GetVideoSourceConfigurations: c => videoSource('trt:Configurations', c),
    GetVideoSourceConfiguration: c => videoSource('trt:Configuration', c),
    GetCompatibleVideoSourceConfigurations: c => videoSource('trt:Configurations', c),
    GetVideoSourceConfigurationOptions: c => `<trt:Options><tt:BoundsRange>${fixed('XRange', 0)}${fixed('YRange', 0)}${fixed('WidthRange', c.width)}${fixed('HeightRange', c.height)}</tt:BoundsRange><tt:VideoSourceTokensAvailable>video_source</tt:VideoSourceTokensAvailable></trt:Options>`,
    GetVideoEncoderConfigurations: c => videoEncoder('trt:Configurations', c),
    GetVideoEncoderConfiguration: c => videoEncoder('trt:Configuration', c),
    GetCompatibleVideoEncoderConfigurations: c => videoEncoder('trt:Configurations', c),
    GetGuaranteedNumberOfVideoEncoderInstances: () => '<trt:TotalNumber>1</trt:TotalNumber><trt:H264>1</trt:H264>',
    // Nothing can be changed from the recorder, so every range holds one value.
    GetVideoEncoderConfigurationOptions: c => {
      const h264 = `<tt:ResolutionsAvailable>${size(c)}</tt:ResolutionsAvailable>${fixed('GovLengthRange', c.fps)}${fixed('FrameRateRange', c.fps)}${fixed('EncodingIntervalRange', 1)}<tt:H264ProfilesSupported>Main</tt:H264ProfilesSupported>`;
      return `<trt:Options>${fixed('QualityRange', QUALITY)}<tt:H264>${h264}</tt:H264><tt:Extension><tt:H264>${h264}${fixed('BitrateRange', c.bitrate)}</tt:H264></tt:Extension></trt:Options>`;
    },
    // An error here leaves UniFi Protect with live view but no recording.
    SetVideoEncoderConfiguration: () => '',
    GetAudioSources: c => (c.audio ? '<trt:AudioSources token="audio_source"><tt:Channels>1</tt:Channels></trt:AudioSources>' : ''),
    GetAudioSourceConfigurations: c => (c.audio ? audioSource('trt:Configurations') : ''),
    GetCompatibleAudioSourceConfigurations: c => (c.audio ? audioSource('trt:Configurations') : ''),
    GetAudioSourceConfiguration: c => c.audio && audioSource('trt:Configuration'),
    GetAudioEncoderConfigurations: c => (c.audio ? audioEncoder('trt:Configurations', c) : ''),
    GetCompatibleAudioEncoderConfigurations: c => (c.audio ? audioEncoder('trt:Configurations', c) : ''),
    GetAudioEncoderConfiguration: c => c.audio && audioEncoder('trt:Configuration', c),
    GetAudioEncoderConfigurationOptions: c => `<trt:Options>${c.audio ? `<tt:Options><tt:Encoding>${c.audio.encoding}</tt:Encoding><tt:BitrateList><tt:Items>${c.audio.kbps}</tt:Items></tt:BitrateList><tt:SampleRateList><tt:Items>${c.audio.khz}</tt:Items></tt:SampleRateList></tt:Options>` : ''}</trt:Options>`,
    GetStreamUri: c => mediaUri(c.rtspUrl),
    GetSnapshotUri: c => mediaUri(c.snapshotUrl),
  },
};

// The ONVIF specification leaves these open, and recorders need the clock before they can log in.
const OPEN_OPERATIONS = new Set(['GetSystemDateAndTime', 'GetServices', 'GetCapabilities', 'GetServiceCapabilities', 'GetHostname']);

// ---- Server ---------------------------------------------------------------

const HOST = /^(?:[\w.-]+|\[[\da-f:.]+\])(?::\d{1,5})?$/i;

/** The camera plus the links for this client, which must use an address that client can reach. */
function withLinks(camera, req) {
  const { localAddress, localPort } = req.socket;
  const host = HOST.test(req.headers.host ?? '') ? req.headers.host : `${localAddress}:${localPort}`;
  const [rtspHost, rtspPort] = (camera.ip || camera.rtspAddress).split(':');
  return {
    ...camera,
    audio: AUDIO[camera.audio],
    fps: Math.round(camera.fps),
    bitrate: Math.round(camera.bitrate),
    localAddress,
    deviceUrl: `http://${host}/onvif/device_service`,
    mediaUrl: `http://${host}/onvif/media_service`,
    snapshotUrl: `http://${host}/snapshot.jpg`,
    rtspUrl: `rtsp://${rtspHost || host.replace(/:\d+$/, '')}:${rtspPort || camera.rtspPort}/${camera.path}`,
  };
}

/** The request body, or null when it is larger than any real request. */
const readBody = req => new Promise((resolve, reject) => {
  const chunks = [];
  let length = 0;
  req.on('data', chunk => {
    length += chunk.length;
    if (length > MAX_BODY) return resolve(null);
    chunks.push(chunk);
  });
  req.on('end', () => resolve(Buffer.concat(chunks).toString()));
  req.on('error', reject);
});

/** One small ONVIF web server per camera. */
export class OnvifServer {
  #servers = new Map();
  #unknown = new Set();

  constructor(log) {
    this.log = log;
  }

  /** Serve a camera, or change it. `describe` returns its current details. */
  async set(id, { host, port, describe }) {
    const current = this.#servers.get(id);
    if (current?.host === host && current.port === port) {
      current.describe = describe;
      return;
    }
    await this.remove(id);
    const entry = { host, port, describe };
    entry.server = createServer(
      { headersTimeout: 10_000, requestTimeout: 15_000, connectionsCheckingInterval: 5000 },
      (req, res) => this.#handle(entry, req, res),
    );
    this.#servers.set(id, entry);
    await new Promise(resolve => {
      entry.server.once('listening', resolve);
      entry.server.on('error', err => {
        this.log.error(`ONVIF cannot use ${host}:${port}: ${err.message}`);
        if (this.#servers.get(id) === entry) this.#servers.delete(id);
        resolve();
      });
      entry.server.listen({ host, port });
    });
  }

  async remove(id) {
    const entry = this.#servers.get(id);
    if (!entry) return;
    this.#servers.delete(id);
    const closed = new Promise(resolve => { entry.server.close(resolve); });
    entry.server.closeAllConnections();
    await closed;
  }

  async close() {
    await Promise.all([...this.#servers.keys()].map(id => this.remove(id)));
  }

  async #handle(entry, req, res) {
    const send = (status, type, body, headers) => {
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...headers });
      res.end(body);
    };
    const [path] = req.url.split('?');
    try {
      const camera = withLinks(entry.describe(), req);
      if (req.method === 'POST') return await this.#soap(camera, path, req, send);
      // Blue Iris asks for "/" first and gives up unless it can read it without a login.
      if (path === '/') return send(200, 'text/plain', 'web2rtsp camera\n');
      if (path !== '/snapshot.jpg') return send(404, 'text/plain', 'Not found\n');
      if (camera.password && !validHttpLogin(req, camera)) return send(401, 'text/plain', 'Login needed\n', challenge(req));
      send(200, 'image/jpeg', await camera.snapshot());
    } catch (err) {
      if (err.code === 'ECONNRESET') return;
      this.log.warn(`ONVIF request failed: ${err.message}`);
      send(503, 'text/plain', 'Not available\n');
    }
  }

  async #soap(camera, path, req, send) {
    const xml = await readBody(req);
    if (xml === null) return send(413, 'text/plain', 'Request too large\n', { connection: 'close' });
    const name = operation(xml);
    const allowed = !camera.password || OPEN_OPERATIONS.has(name) || validToken(xml, camera) || validHttpLogin(req, camera);
    if (!allowed) return send(401, SOAP, fault('Sender', 'ter:NotAuthorized', 'Sender not authorized'), challenge(req));
    // Both services have a GetServiceCapabilities, so the one that was asked goes first.
    const prefixes = path.endsWith('/media_service') ? ['trt', 'tds'] : ['tds', 'trt'];
    const known = prefixes.find(candidate => Object.hasOwn(OPERATIONS[candidate], name));
    if (name && !known && !this.#unknown.has(name)) {
      this.#unknown.add(name);
      this.log.info(`A recorder used the ONVIF request "${name}", which these cameras do not have`);
    }
    // Synology 9.3 drops a camera that answers any request with an error, so a
    // request that is not known gets an empty answer.
    const body = known ? OPERATIONS[known][name](camera, xml) : name && '';
    if (!name || typeof body !== 'string') return send(500, SOAP, fault('Receiver', 'ter:ActionNotSupported', 'This camera does not support that request'));
    const prefix = known ?? prefixes[0];
    send(200, SOAP, envelope(`<${prefix}:${name}Response>${body}</${prefix}:${name}Response>`));
  }
}
