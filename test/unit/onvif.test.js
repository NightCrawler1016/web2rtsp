import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { after, before, test } from 'node:test';
import { probeId, probeLimiter, probeMatch, startDiscovery } from '../../server/discovery.js';
import { CameraNetwork, stableMac } from '../../server/network.js';
import { elementText, OnvifServer } from '../../server/onvif.js';

const PORT = 18_099;
const BASE = `http://127.0.0.1:${PORT}`;
const HOSTILE = `<b>"Beach" & 'Pier'</b> \u0007é漢`;
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const quiet = { info() {}, warn() {}, error() {} };

const camera = {
  id: 'a1b2c3d4', uuid: '11111111-2222-4333-8444-555555555555', serial: 'W2RA1B2C3D4',
  name: 'Beach', path: 'beach', width: 1280, height: 720, fps: 15, bitrate: 2074, audio: 'aac',
  user: 'camera', password: 'p&ss<1>', mac: '02:00:5e:00:53:01', ip: '192.0.2.10', prefix: 24,
  rtspAddress: '', rtspPort: 8554, snapshot: async () => JPEG,
};

const onvif = new OnvifServer(quiet);
const describe = changes => onvif.set('cam', { host: '127.0.0.1', port: PORT, describe: () => ({ ...camera, ...changes }) });

before(() => describe());
after(() => onvif.close());

/** Fails on anything a strict XML reader would refuse in our replies. */
function assertWellFormed(xml) {
  const open = [];
  const declared = new Set(['xml', ...[...xml.matchAll(/xmlns:(\w+)=/g)].map(([, prefix]) => prefix)]);
  const rest = xml.replace(/^<\?xml [^?]*\?>/, '').replace(/<(\/?)((\w+):\w+)((?: [\w:]+="[^"<]*")*)(\/?)>/g, (_, closing, name, prefix, _attributes, empty) => {
    assert.ok(declared.has(prefix), `undeclared prefix ${prefix}`);
    if (closing) assert.equal(open.pop(), name);
    else if (!empty) open.push(name);
    return '';
  });
  assert.deepEqual(open, []);
  assert.doesNotMatch(rest, /[<>\0-\x08]|&(?!#\d+;)/);
}

function token({ user = camera.user, password = camera.password, created = new Date().toISOString(), plain = false } = {}) {
  const nonce = randomBytes(16);
  const escape = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const digest = createHash('sha1').update(Buffer.concat([nonce, Buffer.from(created + password)])).digest('base64');
  const type = `http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#Password${plain ? 'Text' : 'Digest'}`;
  return `<s:Header><w:Security><w:UsernameToken><w:Username>${escape(user)}</w:Username><w:Password Type="${type}">${plain ? escape(password) : digest}</w:Password><w:Nonce>${nonce.toString('base64')}</w:Nonce><u:Created>${created}</u:Created></w:UsernameToken></w:Security></s:Header>`;
}

async function soap(operation, { header = '', service = 'device', inner = '', headers = {} } = {}) {
  const res = await fetch(`${BASE}/onvif/${service}_service`, {
    method: 'POST',
    headers,
    body: `<?xml version="1.0"?><s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope">${header}<s:Body><x:${operation} xmlns:x="urn:x">${inner}</x:${operation}></s:Body></s:Envelope>`,
  });
  const xml = await res.text();
  assertWellFormed(xml);
  return { status: res.status, xml, challenge: res.headers.get('www-authenticate') };
}

const md5 = text => createHash('md5').update(text).digest('hex');
function digestLogin(challenge, method, uri, password = camera.password) {
  const { realm, nonce } = Object.fromEntries([...challenge.matchAll(/(\w+)="([^"]*)"/g)].map(([, key, value]) => [key, value]));
  const response = md5([md5(`${camera.user}:${realm}:${password}`), nonce, '00000001', 'abc', 'auth', md5(`${method}:${uri}`)].join(':'));
  return `Digest username="${camera.user}", realm="${realm}", nonce="${nonce}", uri="${uri}", qop=auth, nc=00000001, cnonce="abc", response="${response}"`;
}
const basicLogin = password => `Basic ${Buffer.from(`${camera.user}:${password}`).toString('base64')}`;

test('a SOAP login is accepted only when it is right and recent', async () => {
  const hoursAgo = hours => new Date(Date.now() - hours * 3_600_000).toISOString();
  const status = async header => (await soap('GetProfiles', { header, service: 'media' })).status;
  assert.equal(await status(token()), 200);
  assert.equal(await status(token({ plain: true })), 200);
  assert.equal(await status(token({ password: 'wrong' })), 401);
  assert.equal(await status(token({ password: 'wrong', plain: true })), 401);
  assert.equal(await status(token({ user: 'other' })), 401);
  assert.equal(await status(token({ created: hoursAgo(1) })), 401);
  assert.equal(await status(token({ created: hoursAgo(-1) })), 401);
  assert.equal(await status(token({ created: 'yesterday' })), 401);
  const timestamp = `<u:Timestamp><u:Created>${hoursAgo(1)}</u:Created></u:Timestamp>`;
  assert.equal(await status(token().replace('<w:UsernameToken>', `${timestamp}<w:UsernameToken>`)), 200);
  const missing = await soap('GetProfiles', { service: 'media' });
  assert.equal(missing.status, 401);
  assert.match(missing.xml, /ter:NotAuthorized.*Sender not authorized/);
  assert.match(missing.challenge, /^Digest /);
});

test('HTTP Digest and Basic logins work for SOAP and for the picture', async () => {
  const { challenge } = await soap('GetProfiles', { service: 'media' });
  const uri = '/onvif/media_service';
  const status = async authorization => (await soap('GetProfiles', { service: 'media', headers: { authorization } })).status;
  assert.equal(await status(digestLogin(challenge, 'POST', uri)), 200);
  assert.equal(await status(digestLogin(challenge, 'POST', uri, 'wrong')), 401);
  assert.equal(await status(digestLogin(challenge, 'POST', '/elsewhere')), 401);
  assert.equal(await status(basicLogin(camera.password)), 200);
  assert.equal(await status(basicLogin('wrong')), 401);

  const picture = authorization => fetch(`${BASE}/snapshot.jpg`, { headers: authorization && { authorization } });
  const refused = await picture();
  assert.equal(refused.status, 401);
  const good = await picture(digestLogin(refused.headers.get('www-authenticate'), 'GET', '/snapshot.jpg'));
  assert.equal(good.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await good.arrayBuffer()), JPEG);
  assert.equal((await picture(basicLogin(camera.password))).status, 200);
  assert.equal((await picture(basicLogin('wrong'))).status, 401);
});

test('an expired or forged nonce is refused and marked stale', async t => {
  const { challenge } = await soap('GetProfiles', { service: 'media' });
  const use = async text => soap('GetProfiles', { service: 'media', headers: { authorization: digestLogin(text, 'POST', '/onvif/media_service') } });
  const forged = await use(challenge.replace(/nonce="\d/, 'nonce="9'));
  assert.equal(forged.status, 401);
  assert.match(forged.challenge, /stale=true/);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 301_000 });
  const expired = await use(challenge);
  assert.equal(expired.status, 401);
  assert.match(expired.challenge, /stale=true/);
});

test('operations a recorder needs before it can log in are open', async () => {
  for (const name of ['GetSystemDateAndTime', 'GetServices', 'GetCapabilities', 'GetServiceCapabilities', 'GetHostname']) {
    assert.equal((await soap(name)).status, 200, name);
  }
  assert.equal((await soap('GetDeviceInformation')).status, 401);
  assert.equal(await (await fetch(`${BASE}/`)).status, 200);
});

const DEVICE = {
  GetSystemDateAndTime: new RegExp(`<tt:Year>${new Date().getUTCFullYear()}</tt:Year>`),
  SetSystemDateAndTime: /SetSystemDateAndTimeResponse/,
  GetNTP: /<tt:FromDHCP>false/,
  SetNTP: /SetNTPResponse/,
  GetServices: new RegExp(`<tds:XAddr>${BASE}/onvif/device_service</tds:XAddr>.*<tds:XAddr>${BASE}/onvif/media_service</tds:XAddr>`),
  GetCapabilities: new RegExp(`<tt:Media><tt:XAddr>${BASE}/onvif/media_service</tt:XAddr>.*<tt:RTP_RTSP_TCP>true`),
  GetServiceCapabilities: /<tds:Security HttpDigest="true"/,
  GetDeviceInformation: /<tds:Manufacturer>web2rtsp<.*<tds:Model>Beach<.*<tds:SerialNumber>W2RA1B2C3D4</,
  GetScopes: /onvif:\/\/www.onvif.org\/name\/Beach</,
  GetHostname: /<tt:Name>beach</,
  GetNetworkInterfaces: /<tt:HwAddress>02:00:5e:00:53:01<.*<tt:Address>192.0.2.10<.*<tt:PrefixLength>24</,
};
const MEDIA = {
  GetServiceCapabilities: /<trt:Capabilities SnapshotUri="true">/,
  GetProfiles: /<trt:Profiles token="main" fixed="true">.*<tt:FrameRateLimit>15<.*<tt:BitrateLimit>2074<.*<tt:GovLength>15<.*<tt:H264Profile>Main<.*<tt:Encoding>AAC<.*<tt:SampleRate>16</,
  GetProfile: /<trt:Profile token="main"/,
  CreateProfile: /<trt:Profile token="extra"/,
  DeleteProfile: /DeleteProfileResponse/,
  GetVideoSources: /<tt:Width>1280<.*<tt:Height>720</,
  GetVideoSourceConfigurations: /<trt:Configurations token="video_source_config">/,
  GetVideoSourceConfiguration: /<trt:Configuration token="video_source_config">/,
  GetVideoEncoderConfigurations: /<trt:Configurations token="video_encoder_config">.*<tt:Encoding>H264</,
  GetVideoEncoderConfiguration: /<trt:Configuration token="video_encoder_config">/,
  GetVideoEncoderConfigurationOptions: /<tt:FrameRateRange><tt:Min>15<\/tt:Min><tt:Max>15<.*<tt:Extension>.*<tt:BitrateRange><tt:Min>2074</,
  SetVideoEncoderConfiguration: /SetVideoEncoderConfigurationResponse/,
  GetAudioSources: /<tt:Channels>1</,
  GetAudioSourceConfigurations: /<trt:Configurations token="audio_source_config">/,
  GetAudioSourceConfiguration: /<trt:Configuration token="audio_source_config">/,
  GetAudioEncoderConfigurations: /<tt:Encoding>AAC<.*<tt:Bitrate>64</,
  GetAudioEncoderConfiguration: /<trt:Configuration token="audio_encoder_config">/,
  GetAudioEncoderConfigurationOptions: /<tt:SampleRateList><tt:Items>16</,
  GetStreamUri: /<tt:Uri>rtsp:\/\/192.0.2.10:8554\/beach</,
  GetSnapshotUri: new RegExp(`<tt:Uri>${BASE}/snapshot.jpg<`),
};

test('every operation answers with the camera\'s values', async () => {
  for (const [service, operations] of [['device', DEVICE], ['media', MEDIA]]) {
    for (const [name, expected] of Object.entries(operations)) {
      const { status, xml } = await soap(name, { header: token(), service });
      assert.equal(status, 200, name);
      assert.match(xml, new RegExp(`<t(ds|rt):${name}Response>`));
      assert.match(xml, expected, name);
    }
  }
});

test('an unknown operation gets an empty answer, which Synology needs', async () => {
  for (const name of ['GetPresets', 'toString', '__proto__']) {
    const { status, xml } = await soap(name, { header: token() });
    assert.equal(status, 200);
    assert.match(xml, new RegExp(`<tds:${name}Response></tds:${name}Response>`));
  }
  assert.equal((await soap('GetPresets')).status, 401);
});

test('changes to a camera show without reopening its port', async () => {
  try {
    await describe({ name: HOSTILE, audio: '', password: '', user: '', ip: '', mac: '', fps: 29.97, rtspAddress: 'cams.example:9554' });
    const info = await soap('GetDeviceInformation');
    assert.equal(info.status, 200);
    assert.equal(elementText(info.xml, 'Model'), HOSTILE.replace('\u0007', ''));
    await soap('GetScopes');
    assert.match((await soap('GetStreamUri', { service: 'media' })).xml, /rtsp:\/\/cams.example:9554\/beach</);
    const { xml } = await soap('GetProfiles', { service: 'media' });
    assert.doesNotMatch(xml, /Audio/);
    assert.match(xml, /<tt:FrameRateLimit>30</);
    assert.equal((await soap('GetAudioSourceConfiguration', { service: 'media' })).status, 500);
    const network = await soap('GetNetworkInterfaces');
    assert.equal(elementText(network.xml, 'HwAddress'), stableMac(camera.id));
    assert.equal(elementText(network.xml, 'Address'), '127.0.0.1');
    assert.equal((await fetch(`${BASE}/snapshot.jpg`)).status, 200);

    await describe({ ip: '', rtspAddress: 'cams.example' });
    assert.match((await soap('GetStreamUri', { header: token(), service: 'media' })).xml, /rtsp:\/\/cams.example:8554\/beach</);
    await describe({ ip: '', audio: 'g711' });
    assert.match((await soap('GetProfiles', { header: token(), service: 'media' })).xml, /<tt:Encoding>G711<.*<tt:SampleRate>8</);
    assert.match((await soap('GetStreamUri', { header: token(), service: 'media' })).xml, /rtsp:\/\/127.0.0.1:8554\/beach</);
  } finally {
    await describe();
  }
});

test('a profile Synology creates keeps its own token, safely escaped', async () => {
  const { xml } = await soap('CreateProfile', { header: token(), service: 'media', inner: '<x:Name>a"&lt;b</x:Name><x:Token>Syno"1</x:Token>' });
  assert.match(xml, /<trt:Profile token="Syno&#34;1" fixed="false"><tt:Name>a&#34;&#60;b</);
});

test('a request body over 64 KiB is refused', async () => {
  const post = length => fetch(`${BASE}/onvif/device_service`, { method: 'POST', body: '<'.repeat(length) });
  assert.equal((await post(65_537)).status, 413);
  assert.equal((await post(65_536)).status, 401);
});

test('a port that is taken is logged, and works once it is free', async () => {
  const errors = [];
  const second = new OnvifServer({ ...quiet, error: message => errors.push(message) });
  const target = { host: '127.0.0.1', port: PORT, describe: () => camera };
  await second.set('cam', target);
  assert.match(errors[0], /18099.*EADDRINUSE/);
  await onvif.close();
  await second.set('cam', target);
  assert.equal((await soap('GetServices')).status, 200);
  await second.close();
  await describe();
});

const probe = (types, id = 'urn:uuid:1', extra = '') => `<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope"${extra}><s:Header><a:MessageID>${id}</a:MessageID></s:Header><s:Body><d:Probe>${types === null ? '' : `<d:Types>${types}</d:Types>`}<d:Scopes/></d:Probe></s:Body></s:Envelope>`;

test('only searches for cameras are answered', () => {
  const onvifDevice = ' xmlns:tds="http://www.onvif.org/ver10/device/wsdl"';
  assert.equal(probeId(probe('dn:NetworkVideoTransmitter')), 'urn:uuid:1');
  assert.equal(probeId(probe('dn:NetworkVideoTransmitter tds:Device', 'x', onvifDevice)), 'x');
  assert.equal(probeId(probe(null)), 'urn:uuid:1');
  assert.equal(probeId(probe('')), 'urn:uuid:1');
  assert.equal(probeId(probe('wsdp:Device', 'x', ' xmlns:wsdp="http://schemas.xmlsoap.org/ws/2006/02/devprof"')), '');
  assert.equal(probeId(probe('dn:NetworkVideoDisplay')), '');
  assert.equal(probeId(probe(null, 'x'.repeat(101))), '');
  assert.equal(probeId(probe(null).replaceAll('Probe', 'Hello')), '');
  assert.equal(probeId('not xml'), '');
});

test('a reply fits in one packet and escapes the camera name', () => {
  const found = { uuid: camera.uuid, name: HOSTILE, port: 80 };
  const xml = probeMatch(found, '192.0.2.10', 'urn:uuid:1');
  assertWellFormed(xml);
  assert.match(xml, /<d:XAddrs>http:\/\/192.0.2.10\/onvif\/device_service</);
  assert.match(xml, /<a:RelatesTo>urn:uuid:1</);
  assert.match(probeMatch({ ...found, port: 8101 }, '192.0.2.5', 'x'), /http:\/\/192.0.2.5:8101\/onvif/);
  const longest = probeMatch({ ...found, name: '漢'.repeat(80), port: 8101 }, '192.168.100.100', 'x'.repeat(100));
  assert.ok(Buffer.byteLength(longest) < 1400, `${Buffer.byteLength(longest)} bytes`);
});

test('one search is answered once, and a flood is cut off', () => {
  const allow = probeLimiter();
  assert.equal(allow('192.0.2.1', 'a'), true);
  assert.equal(allow('192.0.2.1', 'a'), false);
  assert.equal(allow('192.0.2.2', 'a'), true);
  const allowed = Array.from({ length: 50 }, (_, n) => allow('192.0.2.1', `flood ${n}`)).filter(Boolean);
  assert.equal(allowed.length, 4);
});

const wait = ms => new Promise(resolve => { setTimeout(resolve, ms); });
// Windows uses this port itself, so a result there would prove nothing.
const skip = process.platform === 'win32';

test('discovery gives up quietly when its port is taken', { skip }, async () => {
  const other = createSocket('udp4');
  await new Promise(resolve => { other.bind(3702, resolve); });
  const warnings = [];
  const discovery = startDiscovery({ cameras: () => [], log: { warn: message => warnings.push(message) } });
  await wait(100);
  discovery.close();
  other.close();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /EADDRINUSE/);
});

test('a search over the network gets one reply per camera', { skip }, async () => {
  const cameras = [1, 2].map(n => ({ uuid: `${camera.uuid.slice(0, -1)}${n}`, name: `Cam ${n}`, ip: '', port: 8100 + n, mac: '' }));
  const discovery = startDiscovery({ cameras: () => cameras, log: quiet });
  const recorder = createSocket('udp4');
  const replies = [];
  recorder.on('message', message => replies.push(message.toString()));
  await wait(200);
  for (let copy = 0; copy < 3; copy += 1) recorder.send(probe('dn:NetworkVideoTransmitter'), 3702, '127.0.0.1');
  await wait(500);
  recorder.close();
  discovery.close();
  assert.deepEqual(replies.map(xml => elementText(xml, 'XAddrs')).sort(), [
    'http://127.0.0.1:8101/onvif/device_service', 'http://127.0.0.1:8102/onvif/device_service',
  ]);
});

test('a camera address needs a network that allows it, and sync never throws', async () => {
  const network = new CameraNetwork(quiet);
  await network.start();
  await network.sync([
    { id: 'aaaaaaaa', enabled: true, ip: '192.0.2.10' },
    { id: 'bbbbbbbb', enabled: false, ip: '192.0.2.11' },
    { id: 'cccccccc', enabled: true, ip: '' },
  ]);
  assert.equal(network.mode, 'other');
  assert.ok(network.of('aaaaaaaa').error);
  assert.equal(network.of('bbbbbbbb'), null);
  assert.equal(network.of('cccccccc'), null);
  await network.sync([]);
  assert.equal(network.of('aaaaaaaa'), null);
  assert.match(stableMac('aaaaaaaa'), /^.[26ae](:[\da-f]{2}){5}$/);
  assert.notEqual(stableMac('aaaaaaaa'), stableMac('bbbbbbbb'));
});
