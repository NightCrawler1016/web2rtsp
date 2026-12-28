// End-to-end test of the finished Docker image. Needs Node 22 and the docker CLI.
//
//   node test/e2e/run.js               every scenario, about six minutes
//   node test/e2e/run.js feed login    only these
//
// E2E_IMAGE       the image to test (web2rtsp:test)
// E2E_SITE_IMAGE  any image with Node and ffmpeg to serve the fixture sites (the image under test)
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openLiveBrowser } from './live.js';

const IMAGE = process.env.E2E_IMAGE || 'web2rtsp:test';
const SITE_IMAGE = process.env.E2E_SITE_IMAGE || IMAGE;
const APP = 'w2r-e2e-app';
const SITE = 'w2r-e2e-site';
const LXC = 'w2r-e2e-lxc';
const NETWORK = 'w2r-e2e-net';
const VOLUME = 'w2r-e2e-config';
const BACKUPS = 'w2r-e2e-backup';
const PAGES = 'http://cams.test:8080';
const HERE = fileURLToPath(new URL('.', import.meta.url));
const UI_PASSWORD = randomUUID();

// Fine enough that a scrollbar left at the edge of the picture spoils a cell.
const COLUMNS = 64;
const ROWS = 36;
const FRAME_BYTES = COLUMNS * ROWS * 3;
// Fifteen browsers at the normal size are too much for the two cores of a CI machine.
const SMALL = { width: 640, height: 360, fps: 10 };
const COLORS = {
  red: [255, 0, 0], green: [0, 128, 0], blue: [0, 0, 255], magenta: [255, 0, 255], orange: [255, 165, 0],
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// ---- Docker ---------------------------------------------------------------

/** Run docker and collect what it prints. Never throws. */
function docker(args, { input, onOutput, timeoutMs = 60_000 } = {}) {
  return new Promise(resolve => {
    const child = spawn('docker', args, { timeout: timeoutMs });
    const out = [];
    let err = '';
    child.stdout.on('data', chunk => {
      out.push(chunk);
      onOutput?.(chunk);
    });
    child.stderr.setEncoding('utf8').on('data', text => { err += text; });
    child.once('error', error => resolve({ code: -1, out: Buffer.alloc(0), err: error.message }));
    child.once('close', code => resolve({ code, out: Buffer.concat(out), err: err.trim() }));
    child.stdin.end(input);
  });
}

async function mustDocker(args) {
  const { code, out, err } = await docker(args, { timeoutMs: 300_000 });
  if (code !== 0) throw new Error(`docker ${args[0]} failed: ${err}`);
  return out.toString().trim();
}

const publishedUrl = async container => `http://${(await mustDocker(['port', container, '8080/tcp'])).split('\n')[0]}`;

async function cleanUp() {
  await docker(['rm', '-f', '-v', APP, SITE, LXC]);
  await Promise.all([docker(['network', 'rm', NETWORK]), docker(['volume', 'rm', VOLUME, BACKUPS])]);
}

/** Repeat until the answer is truthy. Returns the last answer when time is up. */
async function waitFor(ask, seconds, everyMs = 1000) {
  const until = Date.now() + seconds * 1000;
  for (;;) {
    const answer = await ask();
    if (answer || Date.now() > until) return answer;
    await sleep(everyMs);
  }
}

// ---- The app and the fixture sites ----------------------------------------

let appUrl;
let siteUrl;
let session = '';
let camera;

async function api(method, route, body) {
  const res = await fetch(appUrl + route, {
    method,
    headers: { cookie: session, ...(body && { 'content-type': 'application/json' }) },
    body: body && JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${route} answered ${res.status}: ${await res.text()}`);
  return res;
}

const appState = () => api('GET', '/api/state').then(res => res.json());
const siteState = () => fetch(`${siteUrl}/state`).then(res => res.json());

/** Whether an address answers with this status. A request to a container that is still starting may never end. */
const answers = (url, status) => Promise.race([fetch(url).then(res => res.status === status, () => false), sleep(3000)]);

async function findApp() {
  appUrl = await publishedUrl(APP);
  const up = await waitFor(() => answers(`${appUrl}/api/state`, 401), 40, 300);
  if (!up) throw new Error(`The app did not start:\n${(await docker(['logs', '--tail', '40', APP])).out}`);
  const login = await api('POST', '/api/login', { password: UI_PASSWORD });
  session = login.headers.get('set-cookie').split(';')[0];
}

async function startEverything() {
  await mustDocker(['network', 'create', NETWORK]);
  await Promise.all([
    mustDocker([
      'run', '-d', '--name', SITE, '--network', NETWORK, '--network-alias', 'cams.test', '--network-alias', 'player.test', '--network-alias', 'tuner.test',
      '-p', '127.0.0.1::8080', '--no-healthcheck', '--mount', `type=bind,src=${HERE},dst=/e2e,readonly`, '--entrypoint', 'node', SITE_IMAGE, '/e2e/site.js',
    ]),
    mustDocker(['run', '-d', '--name', APP, '--network', NETWORK, '-p', '127.0.0.1::8080', '-v', `${VOLUME}:/config`, '-v', `${BACKUPS}:/backup`, '-e', 'BACKUP_KEEP=3', '-e', `UI_PASSWORD=${UI_PASSWORD}`, IMAGE]),
  ]);
  siteUrl = await publishedUrl(SITE);
  const siteUp = await waitFor(() => answers(`${siteUrl}/state`, 200), 30, 300);
  if (!siteUp) throw new Error(`The fixture sites did not start: ${(await docker(['logs', SITE])).err}`);
  await findApp();
  const state = await appState();
  camera = state.settings;
  console.log(`Testing ${IMAGE}, encoder: ${state.encoder.label}\n`);
}

const waitLive = (id, seconds = 90) => waitFor(async () => {
  const stream = (await appState()).streams.find(s => s.id === id);
  return stream.status.state === 'live' && stream;
}, seconds);

/** Save what was clicked in the live browser. Resolves to how many clicks it asked about. */
async function keepClicks({ id }, choose = () => ({ keep: true })) {
  const { clicks } = await api('GET', `/api/streams/${id}/control`).then(res => res.json());
  await api('POST', `/api/streams/${id}/control/keep`, { clicks: clicks.map(choose) });
  return clicks.length;
}

// ---- Looking at a stream --------------------------------------------------

const withLogin = (url, password = camera.cameraPassword) => url.replace('rtsp://', `rtsp://${camera.cameraUser}:${password}@`);
const rtspUrl = ({ path }, password) => withLogin(`rtsp://127.0.0.1:8554/${path}`, password);

async function probe(url, container = APP) {
  const { code, out, err } = await docker(['exec', container, 'ffprobe', '-v', 'error', '-rtsp_transport', 'tcp', '-show_streams', '-of', 'json', url]);
  const tracks = code === 0 ? JSON.parse(out).streams : [];
  return { code, err, video: tracks.find(t => t.codec_type === 'video'), audio: tracks.find(t => t.codec_type === 'audio') };
}

/**
 * Stay connected to a stream for some seconds. Every picture comes back as a
 * 64x36 grid of average colours with the time it arrived.
 */
async function watch(stream, seconds) {
  const frames = [];
  let rest = Buffer.alloc(0);
  const { code, err } = await docker([
    'exec', APP, 'timeout', String(seconds), 'ffmpeg', '-v', 'error', '-rtsp_transport', 'tcp', '-i', rtspUrl(stream), '-an',
    '-vf', `scale=${COLUMNS}:${ROWS}:flags=area`, '-fps_mode', 'passthrough', '-enc_time_base', '1:90000', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-flush_packets', '1', '-',
  ], {
    timeoutMs: (seconds + 20) * 1000,
    onOutput: chunk => {
      rest = Buffer.concat([rest, chunk]);
      for (; rest.length >= FRAME_BYTES; rest = rest.subarray(FRAME_BYTES)) frames.push({ at: Date.now(), rgb: Buffer.from(rest.subarray(0, FRAME_BYTES)) });
    },
  });
  // 124 is how `timeout` says that it, and nothing else, ended the connection.
  return { frames, connected: code === 124, err: err.split('\n').at(-1) };
}

const cell = (frame, column, row) => [...frame.rgb.subarray((row * COLUMNS + column) * 3, (row * COLUMNS + column) * 3 + 3)];
const centre = frame => cell(frame, COLUMNS / 2, ROWS / 2);
const isColor = (rgb, name) => rgb.every((value, i) => Math.abs(value - COLORS[name][i]) < 50);
const corners = frame => [[0, 0], [COLUMNS - 1, 0], [0, ROWS - 1], [COLUMNS - 1, ROWS - 1]].map(([column, row]) => cell(frame, column, row));
const allCells = frame => Array.from({ length: COLUMNS * ROWS }, (_, i) => cell(frame, i % COLUMNS, Math.floor(i / COLUMNS)));
const shows = (frame, name) => allCells(frame).every(rgb => isColor(rgb, name));
/** Whether the fixture clip fills the picture. */
const isFilled = frame => [centre(frame), ...corners(frame)].every(rgb => isColor(rgb, 'magenta'));

/** The longest stretch, in seconds, in which the picture never stood still for two seconds. */
function movingSeconds(frames) {
  let longest = 0;
  let began;
  let changed;
  for (const [i, frame] of frames.entries()) {
    if (!i || !frame.rgb.some((value, n) => Math.abs(value - frames[i - 1].rgb[n]) > 2)) continue;
    if (!changed || frame.at - changed > 2000) began = frame.at;
    changed = frame.at;
    longest = Math.max(longest, (changed - began) / 1000);
  }
  return longest;
}

/** Look at a stream again and again until its last picture passes, then return that picture. */
async function lookFor(stream, test, seconds = 40) {
  let last;
  const passed = await waitFor(async () => {
    last = (await watch(stream, 3)).frames.at(-1);
    return last && test(last);
  }, seconds, 0);
  return { passed: Boolean(passed), seen: last ? `centre ${centre(last)}, corners ${corners(last).join(' ')}` : 'no picture' };
}

/** Which part of the sound is a pure tone of this pitch, from 0 to 1 (Goertzel). */
function toneShare(samples, frequency, rate) {
  const k = 2 * Math.cos((2 * Math.PI * frequency) / rate);
  let [a, b, energy] = [0, 0, 0];
  for (const sample of samples) {
    [a, b] = [sample + k * a - b, a];
    energy += sample * sample;
  }
  return energy ? (2 * (a * a + b * b - k * a * b)) / (samples.length * energy) : 0;
}

/** In how many of 30 tenths of a second the sound is a clean tone. Judged that way so that one small hiccup does not spoil the whole measurement. */
async function cleanTenths(stream, frequency) {
  const rate = 16_000;
  const { out } = await docker([
    'exec', APP, 'ffmpeg', '-v', 'error', '-rtsp_transport', 'tcp', '-i', rtspUrl(stream), '-vn', '-t', '4', '-ac', '1', '-ar', String(rate), '-f', 's16le', '-',
  ]);
  const samples = Array.from({ length: Math.floor(out.length / 2) }, (_, i) => out.readInt16LE(i * 2)).slice(-3 * rate);
  return Array.from({ length: 30 }, (_, i) => samples.slice(i * rate / 10, (i + 1) * rate / 10)).filter(part => toneShare(part, frequency, rate) > 0.9).length;
}

// ---- ONVIF ----------------------------------------------------------------

const POST_FROM_STDIN = `
  let body = '';
  for await (const chunk of process.stdin) body += chunk;
  const res = await fetch(process.argv[1], { method: 'POST', headers: { 'content-type': 'application/soap+xml; charset=utf-8' }, body });
  console.log(JSON.stringify({ status: res.status, text: await res.text() }));`;

function securityHeader() {
  const nonce = randomBytes(16);
  const created = new Date().toISOString();
  const digest = createHash('sha1').update(nonce).update(created).update(camera.cameraPassword).digest('base64');
  return `<s:Header><Security s:mustUnderstand="1" xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd"><UsernameToken>
    <Username>${camera.cameraUser}</Username>
    <Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">${digest}</Password>
    <Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">${nonce.toString('base64')}</Nonce>
    <Created xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">${created}</Created>
  </UsernameToken></Security></s:Header>`;
}

/** Ask like a recorder would: from another machine, which here is the fixture site's container. */
async function onvif(url, body, header = securityHeader()) {
  const envelope = `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope">${header}<s:Body>${body}</s:Body></s:Envelope>`;
  const { code, out, err } = await docker(['exec', '-i', SITE, 'node', '--input-type=module', '-e', POST_FROM_STDIN, url], { input: envelope });
  if (code !== 0) throw new Error(`No ONVIF answer from ${url}: ${err.split('\n').find(line => line.includes('Error')) ?? err}`);
  return JSON.parse(out);
}

const xml = (text, pattern) => new RegExp(pattern, 's').exec(text)?.[1]?.replaceAll('&amp;', '&');

// ---- The app's own page ----------------------------------------------------

const PRESS_BUTTONS = readFileSync(new URL('./buttons.js', import.meta.url));

/**
 * Press buttons on the card of a stream, or on the page itself without one, and in the dialogs that follow.
 * "Name=Harbor" fills a field. Resolves to the question about its clicks, if it came up.
 */
async function press({ name = '' }, ...buttons) {
  const { code, out, err } = await docker(['exec', '-i', APP, 'node', '--input-type=module', '-', UI_PASSWORD, name, ...buttons], { input: PRESS_BUTTONS });
  if (code !== 0) throw new Error(err.split('\n').find(line => line.includes('Error')) ?? err);
  return out.toString().trim();
}

// ---- Scenarios ------------------------------------------------------------

// Each opens its stream first, at a small size unless it says otherwise. A
// scenario may return a function, which runs after the container has been
// stopped and started again. The slowest come first, for machines that cannot
// run all of them at once.
const scenarios = {
  // The app has to fetch a new address before this one runs out, or the video would stop.
  async renew(t) {
    const stream = await t.open(['/lasting?seconds=230'], {});
    const watching = watch(stream, 255);
    await sleep(20_000);
    await fetch(`${siteUrl}/away${new URL(stream.status.feeds[0].url).search}`);
    const { frames, connected, err } = await watching;
    const loads = (await siteState())['/lasting'];
    // Without the first half minute, because the picture stands still while the site is away.
    t.check('plays on while the address of its feed is replaced', connected && loads > 1 && movingSeconds(frames) > 215, err || `${movingSeconds(frames).toFixed(0)} s, page opened ${loads} times`);
    const { status } = (await appState()).streams.find(({ id }) => id === stream.id);
    t.check('and still uses the feed', status.mode === 'feed', status.message);
    t.check('and did not start again when the site was away for 12 seconds', status.liveAt === stream.status.liveAt, `${((status.liveAt - stream.status.liveAt) / 1000).toFixed(0)} s later`);
  },

  async feed(t) {
    const stream = await t.open(['/live'], {});
    const { mode, width, height, fps } = stream.status;
    t.check('uses the site\'s own feed at 1280x720', mode === 'feed' && width === 1280 && height === 720, `${mode} ${width}x${height} at ${fps} fps`);

    const watching = watch(stream, 75);
    const refusedAt = await waitFor(async () => (await siteState())['refused-token'] && Date.now(), 70);
    const { frames, connected, err } = await watching;
    const before = movingSeconds(frames.filter(({ at }) => !refusedAt || at < refusedAt));
    t.check('plays 10 seconds of moving video', before >= 10, `${before.toFixed(0)} s, ${frames.length} pictures`);
    const after = movingSeconds(frames.filter(({ at }) => refusedAt && at > refusedAt));
    t.check('plays again after its address expired', after >= 10, `${after.toFixed(0)} s of video`);
    t.check('the viewer stayed connected the whole time', connected, connected ? '' : err);
  },

  // The tuner has room for one channel at a time.
  async address(t) {
    const stream = await t.open(['/feed.m3u8'], {});
    t.check('the address of a feed works in place of a page', stream.status.mode === 'feed', stream.status.message);
  },

  async tv(t) {
    const opening = t.open(['http://tuner.test:5004/auto/v5.1'], { width: 1280, height: 720, fps: 30, audio: 'g711' });
    const channels = await api('POST', '/api/channels', { address: 'tuner.test' }).then(res => res.json());
    const about = channels.map(({ number, name, isHd, isSilent, isProtected }) => [number, name, isHd && 'hd', isSilent && 'silent', isProtected && 'protected'].filter(Boolean).join(' ')).join(', ');
    t.check('lists the channels of an HDHomeRun', about === '5.1 FIXT-HD hd, 5.2 FIXT-SD, 79.1 LOCKED hd protected, 105.1 FIXT-4K hd silent', about);
    const [hd, sd, locked] = channels;
    const stream = await opening;
    t.check('at the address that is used here', stream.pages[0].url === hd.url, hd.url);
    const { video, audio, err } = await probe(rtspUrl(stream));
    t.check('turns a channel into H.264 with sound', video?.codec_name === 'h264' && video.width === 1280 && !video.has_b_frames && audio?.codec_name === 'pcm_mulaw', err || `${video?.codec_name} ${video?.width}x${video?.height}, ${audio?.codec_name}`);
    const clean = await cleanTenths(stream, 600);
    t.check('with its 600 Hz tone', clean >= 27, `clean in ${clean} of 30 tenths of a second`);
    const { frames } = await watch(stream, 12);
    // Closer than isColor, because wrong HD colours are only a little off.
    const isExact = frame => centre(frame).every((value, i) => Math.abs(value - COLORS.magenta[i]) < 12);
    t.check('that moves, in exactly the right colours', movingSeconds(frames) >= 8 && frames.every(isFilled) && frames.every(isExact), `${movingSeconds(frames).toFixed(0)} s, ${frames.length} pictures, centre ${frames.length && centre(frames[0])}`);

    await press({}, 'Add stream', 'Choose a TV channel from an HDHomeRun', 'Address of your HDHomeRun=tuner.test', 'Show channels', `Channel=${sd.number} ${sd.name}`, 'Use this channel', 'Save');
    const { id, fps, audio: sound } = (await appState()).streams.find(({ name }) => name === sd.name);
    t.check('another channel can be chosen on the page', fps === 30 && sound === 'g711', `${fps} fps, sound ${sound}`);
    const find = async () => (await appState()).streams.find(s => s.id === id).status;
    const refused = await waitFor(async () => (await find()).state === 'retrying', 40);
    t.check('says so when no tuner is free', refused && (await find()).message.startsWith('All tuners of the HDHomeRun are in use'), (await find()).message);
    await api('POST', `/api/streams/${stream.id}/stop`, {});
    const second = await waitLive(id);
    t.check('and gets the channel when one is', second);
    const wide = await lookFor(second, frame => isFilled(frame) && isExact(frame));
    t.check('a small widescreen channel fills the picture', wide.passed, wide.seen);

    await api('PUT', `/api/streams/${id}`, { pages: [{ url: locked.url }] });
    await press({ name: sd.name }, 'Edit', 'Choose the fallback from an HDHomeRun', `Channel=${sd.number} ${sd.name}`, 'Use this channel', 'Save');
    const third = await waitFor(async () => {
      const { state, message } = await find();
      return state === 'live' && message.startsWith(`Fallback channel ${sd.number}`);
    }, 60);
    t.check('another channel stands in for one that cannot be shown', third, (await find()).message);
    const standIn = await lookFor(second, frame => isFilled(frame) && isExact(frame));
    t.check('and fills the picture', standIn.passed, standIn.seen);
    await api('DELETE', `/api/streams/${id}`);
  },

  // Capturing the error page of every camera of a site would be too much for the server.
  async outage(t) {
    const stream = await t.open(['/harbor'], {});
    await fetch(`${siteUrl}/close-harbor${new URL(stream.status.feeds[0].url).search}`);
    const seen = new Set();
    const isBack = await waitFor(async () => {
      const { mode, state, message } = (await appState()).streams.find(({ id }) => id === stream.id).status;
      seen.add(mode ?? message.split(':')[0]);
      return state === 'live' && seen.size > 1;
    }, 180);
    t.check('nothing is captured while the site does not answer', seen.has('The page did not load') && !seen.has('browser'), [...seen].join(', '));
    const { frames } = await watch(stream, 8);
    t.check('and the feed plays again afterwards', isBack && movingSeconds(frames) >= 4, `${movingSeconds(frames).toFixed(0)} s`);
  },

  async hang(t) {
    const stream = await t.open(['/hang']);
    const began = Date.now();
    const again = await waitFor(async () => (await siteState())['/hanging'] > 1, 100);
    t.check('a player that hangs inside a frame gets a new browser', again, `after ${Math.round((Date.now() - began) / 1000)} s`);
    const { passed, seen } = await lookFor(stream, isFilled);
    t.check('and plays again', passed, seen);
  },

  async adverts(t) {
    await t.open(['/adverts'], { ...SMALL, source: 'browser', reloadMinutes: 1 });
    await waitFor(async () => (await siteState())['/adverts'] >= 3, 150);
    const { '/adverts': loads } = await siteState();
    const alone = await waitFor(async () => (await siteState()).staying === 1, 20);
    t.check('a page that was loaded again does not stay open', loads >= 3 && alone, `${(await siteState()).staying} open after ${loads} loads`);
  },

  async ending(t) {
    const stream = await t.open(['/film'], { ...SMALL, ending: 'loop' });
    const loads = async () => (await siteState())['/film'];
    const find = async () => (await appState()).streams.find(({ id }) => id === stream.id).status.video;
    await lookFor(stream, isFilled);
    const { frames } = await watch(stream, 20);
    t.check('a video with an end is played again and again', movingSeconds(frames) >= 15 && await loads() === 1, `${movingSeconds(frames).toFixed(0)} s, page opened ${await loads()} times`);
    t.check('and always fills the picture, whatever size its player sets', frames.length > 0 && frames.every(isFilled), `${frames.filter(frame => !isFilled(frame)).length} of ${frames.length} pictures not filled`);

    await press(stream, 'Edit', 'When a video ends=Stop', 'Save');
    const stopped = await waitFor(async () => (await find())?.isPaused, 60);
    const opened = await loads();
    // Longer than a frozen video may stand still.
    const still = await watch(stream, 55);
    t.check('or stops with its last picture', stopped && still.frames.length > 0 && still.frames.every(isFilled) && !movingSeconds(still.frames) && await loads() === opened, `${movingSeconds(still.frames).toFixed(0)} s of movement, page opened ${await loads() - opened} times more`);

    const steer = action => api('POST', `/api/streams/${stream.id}/video/${action}`, {}).then(res => res.json());
    await steer('restart');
    const { time, isPaused } = await steer('pause');
    await sleep(6000);
    const later = await find();
    t.check('it can be started over and paused', isPaused && later.isPaused && time < 5 && later.time - time < 1, `${time.toFixed(1)} s, later ${later.time.toFixed(1)} s`);
    // The clip is short, so connect before it plays.
    const watching = watch(stream, 14);
    await sleep(4000);
    await steer('play');
    const { frames: playing } = await watching;
    t.check('and goes on', movingSeconds(playing) >= 1.5, `${movingSeconds(playing).toFixed(1)} s`);
  },

  // The page asks after a minute without activity.
  async idle(t) {
    const stream = await t.open(['/idle?after=60']);
    const { frames } = await watch(stream, 65);
    const state = await siteState();
    t.check('looks active, so the page never asks', state['idle60-activity'] > 0 && !state['idle60-prompt'], `activity ${state['idle60-activity'] ?? 0}, asked ${state['idle60-prompt'] ?? 0} times`);
    t.check('and the video keeps moving', movingSeconds(frames) >= 55, `${movingSeconds(frames).toFixed(0)} s`);
  },

  async freeze(t) {
    const stream = await t.open(['/freeze']);
    const loads = (await siteState())['/freeze'];
    const began = Date.now();
    const reloaded = await waitFor(async () => (await siteState())['/freeze'] > loads, 100);
    t.check('a frozen video gets the page reloaded', reloaded, `after ${Math.round((Date.now() - began) / 1000)} s`);
    const { frames } = await watch(stream, 10);
    t.check('and plays again', movingSeconds(frames) >= 4, `${movingSeconds(frames).toFixed(0)} s`);
  },

  async vanish(t) {
    const stream = await t.open(['/vanish']);
    const loads = (await siteState())['/vanish'];
    const began = Date.now();
    const reloaded = await waitFor(async () => (await siteState())['/vanish'] > loads, 100);
    t.check('a video that disappears gets the page reloaded', reloaded, `after ${Math.round((Date.now() - began) / 1000)} s`);
    const { frames } = await watch(stream, 12);
    t.check('and plays again', movingSeconds(frames) >= 3, `${movingSeconds(frames).toFixed(0)} s`);
  },

  async clicks(t) {
    const stream = await t.open(['/map']);
    const live = await openLiveBrowser(appUrl, session, stream.id);
    await live.click(610, 30);
    await live.drag(600, 300, 100, 300);
    await live.click(200, 300);
    await live.click(400, 180);
    const opened = await waitFor(async () => (await siteState())['opened-on-map'], 10);
    t.check('a camera on a map opens in the live browser', opened);
    // The one that hit nothing.
    const isMistake = ({ y }) => y === 300;
    await keepClicks(stream, click => ({ keep: !isMistake(click), picture: 'data:image/jpeg;base64,AAAA' }));
    await live.close();
    const { pages: [page] } = (await appState()).streams.find(({ id }) => id === stream.id);
    t.check('the clicks are saved, from where the map was moved to', page.url.endsWith('/map?left=500') && page.clicks.length === 2, `${page.url}, ${page.clicks.map(({ what, x, y }) => `${what} at ${x},${y}`).join(', ')}`);
    t.check('without the one that was a mistake, and with their pictures', !page.clicks.some(isMistake) && await api('GET', `/api/clicks/${page.clicks[1].picture}`));
    const reopened = await waitFor(async () => (await siteState())['opened-on-map'] > opened, 60);
    const after = await lookFor(stream, isFilled);
    t.check('and the camera is opened again and fills the picture', reopened && after.passed, after.seen);

    return async () => {
      await waitLive(stream.id);
      const again = await lookFor(stream, isFilled);
      t.check('also after a container restart', again.passed, again.seen);
    };
  },

  // The button that puts the message away also moves the map, so only the message's close button can be repeated.
  async welcome(t) {
    const stream = await t.open(['/welcome']);
    const live = await openLiveBrowser(appUrl, session, stream.id);
    await live.click(60, 30);
    await live.drag(600, 300, 400, 300);
    await live.click(400, 180);
    const opened = await waitFor(async () => (await siteState())['opened-on-welcome'], 10);
    const clicks = await keepClicks(stream);
    await live.close();
    const { pages: [page] } = (await appState()).streams.find(({ id }) => id === stream.id);
    t.check('the message is closed in another way than by the button that also moves the map', page.url.endsWith('/welcome?left=500') && page.clicks[0].what === 'button Close' && clicks === page.clicks.length, `${page.url}, ${page.clicks.map(({ what }) => what).join(', ')}, asked about ${clicks}`);
    const reopened = await waitFor(async () => (await siteState())['opened-on-welcome'] > opened, 60);
    const after = await lookFor(stream, isFilled);
    t.check('and the camera behind it is opened again', reopened && after.passed, after.seen);
  },

  // All later changes wait for this one, so it must not get lost while the browser is still opening.
  async early(t) {
    const stream = await t.open(['/color/green'], { ...SMALL, source: 'browser' });
    await api('POST', `/api/streams/${stream.id}/restart`, {});
    const stopped = await Promise.race([api('POST', `/api/streams/${stream.id}/stop`, {}), sleep(20_000)]);
    t.check('can be turned off while its browser is opening', stopped);

    const { id } = await api('POST', '/api/streams', { ...SMALL, name: 'deleted', source: 'browser', pages: stream.pages }).then(res => res.json());
    await waitLive(id);
    await Promise.all([api('POST', `/api/streams/${id}/restart`, {}), sleep(100).then(() => api('DELETE', `/api/streams/${id}`))]);
    await sleep(4000);
    // A stream that still runs makes its folder again.
    const { code } = await docker(['exec', APP, 'test', '-e', `/config/streams/${id}`]);
    t.check('and stays away when it is deleted during a restart', code === 1);

    // As on a busy server.
    for (const [when, wait] of [['has begun to', 3000], ['is about to', 0]]) {
      const slow = await api('POST', '/api/streams', { ...SMALL, name: 'slow', enabled: false, pages: stream.pages }).then(res => res.json());
      const script = 'server/chromium.sh';
      await mustDocker(['exec', APP, 'sed', '-i', `2i case "$*" in *${slow.id}*) exec sleep 120 ;; esac`, script]);
      await api('POST', `/api/streams/${slow.id}/start`, {});
      await sleep(wait);
      const began = Date.now();
      await api('DELETE', `/api/streams/${slow.id}`);
      const seconds = (Date.now() - began) / 1000;
      await mustDocker(['exec', APP, 'sed', '-i', '2d', script]);
      t.check(`a slow browser that ${when} start holds nothing up`, seconds < 10, `${seconds.toFixed(1)} s`);
    }
  },

  async delete(t) {
    const stream = await t.open(['/color/red'], { ...SMALL, source: 'browser' });
    const add = name => api('POST', '/api/streams', { name, enabled: false, pages: stream.pages }).then(res => res.json());
    const others = [await add('delete too'), await add('delete alone')];
    const kept = await add('delete not');
    const filesLeft = async () => (await docker(['exec', APP, 'ls', '/config/streams'])).out.toString().includes('.deleted-');
    // A disk that takes as long as it wants.
    await mustDocker(['exec', APP, 'sh', '-c', `printf '#!/bin/sh\\nuntil [ -e /tmp/go-on ]; do sleep 1; done\\nexec /usr/bin/rm "$@"' > /usr/local/bin/rm && chmod +x /usr/local/bin/rm`]);
    try {
      await press(others[1], 'Delete', 'Delete stream');
      await press(stream, 'Delete several', 'delete too=ticked', 'Delete 2 streams');
      const left = (await appState()).streams.map(({ id }) => id);
      t.check('several can be deleted at once', ![stream, ...others].some(({ id }) => left.includes(id)) && left.includes(kept.id), `${left.length} left`);
      t.check('without waiting for a slow disk', await filesLeft());
      const gone = await probe(rtspUrl(stream));
      t.check('and recorders lose the camera', gone.code !== 0, gone.err.split(': ').at(-1));
    } finally {
      await docker(['exec', APP, 'touch', '/tmp/go-on']);
    }
    t.check('the files are gone in the end', await waitFor(async () => !await filesLeft(), 30));
    await mustDocker(['exec', APP, 'sh', '-c', '/usr/bin/rm /usr/local/bin/rm && mkdir -p /config/streams/0123abcd.deleted-1/profile']);
    return async () => t.check('also when a restart came in between', await waitFor(async () => !await filesLeft(), 30));
  },

  async rename(t) {
    const stream = await t.open(['/color/blue'], { ...SMALL, source: 'browser' });
    const find = async () => (await appState()).streams.find(({ id }) => id === stream.id);
    await press(stream, 'Edit', 'Name=Boat ramp', 'Save');
    const moved = await find();
    const after = await lookFor(moved, frame => shows(frame, 'blue'));
    t.check('the address follows the name', moved.path === 'boat-ramp' && after.passed, `${moved.path}, ${after.seen}`);
    const old = await probe(rtspUrl(stream));
    t.check('and the old one is gone', old.code !== 0, old.err.split(': ').at(-1));
    await press(moved, 'Edit', 'Name=Slipway', 'Keep the old one', 'Save');
    const kept = await find();
    t.check('unless the user keeps it', kept.name === 'Slipway' && kept.path === 'boat-ramp', `${kept.name}: ${kept.path}`);
    await press(kept, 'Edit', 'Address for recorders=Jetty 7', 'Save');
    const chosen = await find();
    t.check('or types another one', chosen.name === 'Slipway' && chosen.path === 'jetty-7', chosen.path);
    await press(chosen, 'Duplicate', 'Name=Lagoon', 'Save');
    const copy = (await appState()).streams.find(({ name }) => name === 'Lagoon');
    t.check('and a copy gets the address of its new name', copy?.path === 'lagoon', copy?.path);
    await api('POST', '/api/delete', { ids: [copy.id] });
  },

  async duplicate(t) {
    const stream = await t.open(['/color/red', '/color/blue']);
    const click = { x: 10, y: 10, what: 'button Camera 1', scroll: [0, 0, 0] };
    const pages = stream.pages.map(({ url }, i) => ({ url, clicks: i ? [click] : [click, click] }));
    await api('PUT', `/api/streams/${stream.id}`, { enabled: false, feedMatch: 'camera-1', pages });
    // How many clicks each page of the copy has, and its feed filter. It is deleted, so it takes no time from the other scenarios.
    const takeCopy = async () => {
      const copies = (await appState()).streams.filter(({ name }) => name === `${stream.name} copy`);
      for (const { id } of copies) await api('DELETE', `/api/streams/${id}`);
      return copies.map(copy => `${copy.pages.map(page => page.clicks.length).join('+')} ${copy.feedMatch}`.trim()).join(', ') || 'no copy';
    };

    const question = await press(stream, 'Duplicate', 'Leave them out', 'Save');
    const without = await takeCopy();
    t.check('asks about the saved clicks, and leaves them out', question === 'Copy your 3 saved clicks too?' && without === '0+0', `${question} ${without}`);
    await press(stream, 'Duplicate', 'Copy them', 'Save');
    const both = await takeCopy();
    t.check('or copies them', both === '2+1 camera-1', both);
    await press(stream, 'Duplicate', 'Cancel');
    const none = await takeCopy();
    t.check('or makes no copy', none === 'no copy', none);
    await api('PUT', `/api/streams/${stream.id}`, { pages: stream.pages.map(({ url }) => ({ url })) });
    const nothing = await press(stream, 'Duplicate', 'Save');
    const plain = await takeCopy();
    t.check('does not ask when there are none', !nothing && plain === '0+0 camera-1', `${nothing} ${plain}`);
  },

  async list(t) {
    const stream = await t.open(['/list']);
    const live = await openLiveBrowser(appUrl, session, stream.id);
    await api('POST', `/api/streams/${stream.id}/control/whole`, {});
    await live.click(408, 30);
    await live.scrollDown(450, 150, 5);
    await live.click(450, 150);
    const chosen = async () => Object.entries(await siteState()).filter(([name]) => name.startsWith('Camera-'));
    const [camera] = await waitFor(async () => (await chosen())[0], 10) || [];
    t.check('a camera far down a list is chosen', Number(camera?.split('-')[1]) > 5, camera);
    await keepClicks(stream);
    await live.close();
    const chosenAgain = async times => {
      const all = await waitFor(async () => {
        const found = await chosen();
        return found.some(([, count]) => count >= times) && found;
      }, 60) || await chosen();
      return [all.length === 1 && all[0][1] >= times, all.map(([name, count]) => `${name}: ${count} times`).join(', ')];
    };
    t.check('and the same one again when the page loads', ...await chosenAgain(2));
    return async () => t.check('also after a container restart', ...await chosenAgain(3));
  },

  async frame(t) {
    const stream = await t.open(['/frame']);
    const live = await openLiveBrowser(appUrl, session, stream.id);
    await live.click(200, 130);
    t.check('a camera inside a frame is opened', await waitFor(async () => (await siteState())['poster-clicked'], 10));
    await keepClicks(stream);
    await live.close();
    const again = await waitFor(async () => (await siteState())['poster-clicked'] > 1, 60);
    const { passed, seen } = await lookFor(stream, isFilled);
    t.check('and again when the page loads, where it fills the picture', again && passed, seen);
  },

  async button(t) {
    const stream = await t.open(['/button']);
    const { passed, seen } = await lookFor(stream, isFilled);
    t.check('a player that only starts with its own button plays', passed, seen);
    // More often than the app presses a button that does nothing.
    const presses = await waitFor(async () => {
      const pressed = (await siteState())['button-pressed'];
      return pressed > 3 && pressed;
    }, 70);
    const answered = (await siteState())['button-continue'];
    t.check('and is started again whenever it stops', presses && answered, `started ${presses || 'up to 3'} times, answered ${answered ?? 0} times`);
  },

  async login(t) {
    const stream = await t.open(['/private'], { ...SMALL, source: 'browser' });
    const before = await lookFor(stream, frame => shows(frame, 'red'));
    t.check('shows the signed-out page at first', before.passed, before.seen);

    const signIn = await fetch(`${siteUrl}/login`, { method: 'POST', body: new URLSearchParams({ user: 'tester', password: 'fixture-only' }), redirect: 'manual' });
    const [name, value] = signIn.headers.get('set-cookie').split(';')[0].split('=');
    await api('POST', `/api/streams/${stream.id}/cookies`, { text: `#HttpOnly_cams.test\tFALSE\t/\tFALSE\t0\t${name}\t${value}\n` });
    const after = await lookFor(stream, frame => shows(frame, 'orange'));
    t.check('is signed in with the imported cookie', after.passed, after.seen);

    return async () => {
      await waitLive(stream.id);
      const again = await lookFor(stream, frame => shows(frame, 'orange'));
      t.check('is still signed in after a container restart', again.passed, again.seen);
    };
  },

  async rotation(t) {
    // The last page must not hold up the others.
    const stream = await t.open(['/color/red', '/color/blue', '/silent'], { ...SMALL, rotateSeconds: 5 });
    const ready = await lookFor(stream, frame => shows(frame, 'blue'));
    const { frames } = await watch(stream, 22);
    const now = frames.map(frame => (centre(frame)[0] > 128 ? 'red' : 'blue'));
    const changes = now.filter((name, i) => i && name !== now[i - 1]).length;
    t.check('switches between the pages', ready.passed && changes >= 3, `${changes} changes in ${frames.length} pictures`);
    // Cut mid-change a picture can be part red and part blue, but white has green in it and black has nothing.
    const flashes = frames.filter(frame => allCells(frame).some(([r, g, b]) => g > 60 || r + b < 150));
    t.check('without a white or black flash', frames.length > 0 && !flashes.length, `${flashes.length} bad pictures`);
  },

  async embed(t) {
    const stream = await t.open(['/embed'], {});
    const { passed, seen } = await lookFor(stream, isFilled);
    t.check('the embedded video fills the picture', passed, seen);
    const { frames } = await watch(stream, 8);
    t.check('and stays that way while it moves', movingSeconds(frames) >= 4 && frames.every(isFilled), `${movingSeconds(frames).toFixed(0)} s, ${frames.length} pictures`);
  },

  // The page asks after 20 seconds, which is sooner than the app's own activity.
  async prompt(t) {
    const stream = await t.open(['/idle']);
    const answered = await waitFor(async () => (await siteState())['idle20-continue'], 60);
    t.check('"Are you still watching?" is answered', answered, `answered ${answered ?? 0} times`);
    const { frames } = await watch(stream, 12);
    t.check('and the video goes on', movingSeconds(frames) >= 4, `${movingSeconds(frames).toFixed(0)} s`);
  },

  async popup(t) {
    const stream = await t.open(['/popup']);
    const closed = await waitFor(async () => (await siteState())['alert-closed'], 30);
    t.check('the message box is closed', closed);
    const { passed, seen } = await lookFor(stream, frame => shows(frame, 'blue'));
    const { frames } = await watch(stream, 5);
    t.check('no pop-up covers the page', passed && frames.length > 0 && frames.every(frame => shows(frame, 'blue')), `${seen}, ${(await siteState())['/popup-window'] ?? 0} pop-ups opened`);
  },

  async banner(t) {
    const stream = await t.open(['/banner']);
    const { passed, seen } = await lookFor(stream, frame => shows(frame, 'green'));
    const state = await siteState();
    t.check('the cookie banner is gone', passed, seen);
    t.check('it was declined, not accepted', state['banner-reject'] > 0 && !state['banner-accept'], `rejected ${state['banner-reject'] ?? 0}, accepted ${state['banner-accept'] ?? 0}`);
  },

  async audio(t) {
    const stream = await t.open(['/tone'], { ...SMALL, audio: 'aac' });
    const { video, audio, err } = await probe(rtspUrl(stream));
    t.check('has a picture and an AAC sound track', video && audio?.codec_name === 'aac', err || `${video?.codec_name}, ${audio?.codec_name ?? 'no sound'}`);
    const clean = await cleanTenths(stream, 440);
    t.check('carries the page\'s 440 Hz tone', clean >= 27, `clean in ${clean} of 30 tenths of a second`);
    // Waiting for the sound must not hold back the picture.
    const { frames } = await watch(stream, 8);
    const different = frames.filter((frame, i) => i && !frame.rgb.equals(frames[i - 1].rgb)).length;
    t.check('and the picture stays smooth', different >= frames.length / 4, `${different} of ${frames.length} pictures differ from the one before`);
  },

  async access(t) {
    const stream = await t.open(['/tone']);
    const [silent, wrong, signedOut] = await Promise.all([
      probe(rtspUrl(stream)), probe(rtspUrl(stream, 'wrong-password')), fetch(`${appUrl}/api/state`),
    ]);
    t.check('has no sound track when sound is off', silent.video && !silent.audio, silent.err || silent.video?.codec_name);
    t.check('a wrong RTSP password is refused', wrong.code !== 0 && /401/.test(wrong.err), wrong.err.split('\n')[0] || 'it played');
    t.check('the API needs a sign-in', signedOut.status === 401, `answered ${signedOut.status}`);

    const device = `http://${APP}:${stream.onvifPort}/onvif/device_service`;
    const capabilities = await onvif(device, '<GetCapabilities xmlns="http://www.onvif.org/ver10/device/wsdl"><Category>Media</Category></GetCapabilities>');
    const media = xml(capabilities.text, '<(?:\\w+:)?Media>.*?<(?:\\w+:)?XAddr>\\s*(.*?)\\s*<') ?? device;
    const getProfiles = '<GetProfiles xmlns="http://www.onvif.org/ver10/media/wsdl"/>';
    const profiles = await onvif(media, getProfiles);
    const token = xml(profiles.text, '<(?:\\w+:)?Profiles\\b[^>]*\\btoken="([^"]+)"');
    t.check('ONVIF lists a profile', token, token ?? `answered ${profiles.status}`);

    const refused = await onvif(media, getProfiles, '');
    t.check('ONVIF refuses a request without a login', refused.status >= 400 && !refused.text.includes(`token="${token}"`), `answered ${refused.status}`);

    const answer = await onvif(media, `<GetStreamUri xmlns="http://www.onvif.org/ver10/media/wsdl"><StreamSetup>
      <Stream xmlns="http://www.onvif.org/ver10/schema">RTP-Unicast</Stream><Transport xmlns="http://www.onvif.org/ver10/schema"><Protocol>RTSP</Protocol></Transport>
    </StreamSetup><ProfileToken>${token}</ProfileToken></GetStreamUri>`);
    const uri = xml(answer.text, '<(?:\\w+:)?Uri>\\s*(.*?)\\s*<');
    const played = uri && await probe(withLogin(uri), SITE);
    t.check('the ONVIF stream address plays from another machine', played?.video, played?.err || uri);

    await mustDocker(['exec', SITE, 'node', '-e', `
      const head = 'GET /api/streams/x/vnc HTTP/1.1\\r\\nHost: a\\r\\nConnection: Upgrade\\r\\nUpgrade: websocket\\r\\n\\r\\n';
      for (let i = 0; i < 100; i += 1) {
        const socket = require('net').connect(8080, '${APP}', () => { socket.write(head); socket.resetAndDestroy(); });
      }`]);
    await sleep(1000);
    const alive = await fetch(`${appUrl}/api/health`).then(res => res.ok, () => false);
    t.check('clients that vanish while connecting do no harm', alive);

    const tasks = (await mustDocker(['exec', APP, 'ps', '-eo', 'pid=,ppid=,ni=,comm='])).split('\n').map(line => line.trim().split(/\s+/));
    const [server] = tasks.find(([, parent, , name]) => parent === '1' && name.startsWith('node')) ?? [];
    // Only what the server started. The test itself runs programs in the container too.
    const started = tasks.filter(([, parent]) => parent === server);
    const isRight = ([, , nice, name]) => Number(nice) === (/^(mediamtx|pulseaudio)/.test(name) ? 0 : 10);
    const seen = [...new Set(started.map(([, , nice, name]) => `${name} ${nice}`))].join(', ');
    t.check('browsers and encoders let the web page go first', /chrom/.test(seen) && /ffmpeg/.test(seen) && started.every(isRight), seen);
  },

  // Proxmox runs the image as an LXC container, without a restart policy and with its network card on the LAN.
  async proxmox(t) {
    await mustDocker(['run', '-d', '--name', LXC, '--network', NETWORK, '-p', '127.0.0.1::8080', '--cap-add', 'NET_ADMIN', '-e', 'container=lxc', '-e', `UI_PASSWORD=${UI_PASSWORD}`, IMAGE]);
    const url = await publishedUrl(LXC);
    const isUp = () => waitFor(() => answers(`${url}/api/state`, 401), 40, 300);
    t.check('starts', await isUp());
    const post = (route, body, cookie = '') => fetch(url + route, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const cookie = (await post('/api/login', { password: UI_PASSWORD })).headers.get('set-cookie').split(';')[0];
    const ip = (await mustDocker(['inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', LXC])).replace(/\d+$/, '200');
    await post('/api/streams', { ip, pages: [{ url: `${PAGES}/live` }] }, cookie);
    const { streams: [{ network }] } = await fetch(`${url}/api/state`, { headers: { cookie } }).then(res => res.json());
    const { status } = await onvif(`http://${ip}/onvif/device_service`, '<GetSystemDateAndTime xmlns="http://www.onvif.org/ver10/device/wsdl"/>', '').catch(err => ({ status: err.message }));
    t.check('a stream can have its own address', !network.error && status === 200, network.error || `${ip} answered ${status}`);

    await mustDocker(['exec', LXC, 'pkill', '-9', '-f', '^node server/index.js']);
    await sleep(1000);
    t.check('starts again by itself after a crash', await isUp());
    const began = Date.now();
    await docker(['stop', '-t', '30', LXC]);
    const seconds = (Date.now() - began) / 1000;
    const exitCode = await mustDocker(['inspect', '-f', '{{.State.ExitCode}}', LXC]);
    t.check('and still stops cleanly', seconds < 15 && exitCode === '0', `${seconds.toFixed(1)} s, exit code ${exitCode}`);
  },

  // Changes all streams, so it only starts when the other scenarios are done.
  async backup(t) {
    const stream = await t.open(['/color/green'], { ...SMALL, source: 'browser' });
    const add = name => api('POST', '/api/streams', { name, enabled: false, pages: [{ url: `${PAGES}/color/red` }] }).then(res => res.json());
    const backUp = () => api('POST', '/api/backups', {});
    const list = () => api('GET', '/api/backups').then(res => res.json());
    const now = async () => {
      const { streams, settings } = await appState();
      return [settings.publicAddress, ...streams.map(({ id, path, onvifPort, name }) => `${id} ${path} ${onvifPort} ${name}`)].join('\n');
    };
    const extra = await add('extra');
    const before = await now();
    await backUp();
    const { folder, items: [first] } = await list();
    const download = await api('GET', '/api/backup').then(res => res.json());
    t.check('is made in the folder of the user', folder === '/backup' && first.streams.some(({ id }) => id === extra.id), folder);

    await api('DELETE', `/api/streams/${extra.id}`);
    await add('later');
    await api('PUT', `/api/streams/${stream.id}`, { name: 'renamed' });
    await api('PUT', '/api/settings', { ...camera, publicAddress: '192.168.1.5' });
    const changed = await now();
    const watching = watch(stream, 12);
    await sleep(3000);
    await api('POST', '/api/restore', { name: first.name });
    const restored = await now();
    t.check('brings everything back, with the same addresses for recorders', restored === before && changed !== before);
    const { connected, frames } = await watching;
    t.check('while streams that stay the same play on', connected && frames.at(-1)?.at - frames[0]?.at > 7000 && frames.every((frame, i) => !i || frame.at - frames[i - 1].at < 2000) && frames.every(frame => shows(frame, 'green')), `${frames.length} pictures`);

    const ids = (await appState()).streams.map(({ id }) => id).reverse();
    const newcomer = await add('newcomer');
    await api('PUT', '/api/order', { ids });
    const order = (await appState()).streams.map(({ id }) => id);
    t.check('streams can be put in another order, and a new one goes last', order.join() === [...ids, newcomer.id].join(), order.join(' '));

    await api('POST', '/api/restore', { name: (await list()).items.find(({ streams }) => streams.some(({ name }) => name === 'later')).name });
    t.check('can be undone', await now() === changed);
    await api('POST', '/api/restore', { backup: download });
    t.check('also comes back from a file', await now() === before);

    const pair = [];
    for (const color of ['red', 'blue']) pair.push(await api('POST', '/api/streams', { ...SMALL, name: color, source: 'browser', pages: [{ url: `${PAGES}/color/${color}` }] }).then(res => res.json()));
    const swapped = await api('GET', '/api/backup').then(res => res.json());
    const [red, blue] = pair.map(({ id }) => swapped.streams.find(stream => stream.id === id));
    [red.path, blue.path] = [blue.path, red.path];
    await api('POST', '/api/restore', { backup: swapped });
    const looks = await Promise.all([lookFor({ path: 'blue' }, frame => shows(frame, 'red')), lookFor({ path: 'red' }, frame => shows(frame, 'blue'))]);
    t.check('two streams can swap their addresses', looks.every(({ passed }) => passed), looks.map(({ seen }) => seen).join(' / '));
    await api('POST', '/api/restore', { backup: download });

    const damaged = { ...download, streams: [...download.streams, { ...download.streams[0], id: '../../x' }] };
    const answer = await api('POST', '/api/restore', { backup: damaged }).then(() => 'it was taken', err => err.message);
    t.check('a damaged file changes nothing', answer.includes('400') && await now() === before, answer);
    for (const name of ['a', 'b', 'c', 'd']) {
      await api('PUT', `/api/streams/${stream.id}`, { name });
      await backUp();
      await sleep(1100);
    }
    const { items } = await list();
    t.check('only the newest are kept', items.length === 3 && items[0].streams.some(({ name }) => name === 'd') && !items.some(({ name }) => name === first.name), `${items.length} of at least 6`);
  },
};
const LAST = 'backup';

// ---- Running them ---------------------------------------------------------

let failures = 0;
const opened = [];
const afterRestart = [];

function report(name, what, ok, detail) {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(9)} ${what}${detail ? `  (${detail})` : ''}`);
}

async function runScenario(name, makeRoom) {
  let failed = false;
  let id;
  const check = (what, ok, detail) => {
    failed ||= !ok;
    report(name, what, ok, detail);
  };
  const open = async (routes, fields = SMALL) => {
    const pages = routes.map(route => ({ url: new URL(route, PAGES).href }));
    ({ id } = await api('POST', '/api/streams', { name, pages, ...fields }).then(res => res.json()));
    const stream = await waitLive(id);
    if (!stream) throw new Error('The stream did not go live within 90 seconds');
    return stream;
  };
  const t = {
    check,
    open: (...args) => {
      const opening = open(...args);
      opened.push(opening);
      return opening;
    },
  };
  try {
    const later = await scenarios[name](t);
    if (later) afterRestart.push(later);
    else if (makeRoom && id) await api('POST', `/api/streams/${id}/stop`, {});
  } catch (err) {
    check('ran to the end', false, err.message);
  }
  if (failed && id) {
    const log = await api('GET', `/api/streams/${id}/log`).then(res => res.json(), () => []);
    for (const { time, level, message, count } of log.slice(-12)) {
      console.log(`      ${new Date(time).toISOString().slice(11, 19)} ${level} ${message}${count > 1 ? ` (x${count})` : ''}`);
    }
  }
}

async function main() {
  const names = process.argv.slice(2);
  const unknown = names.filter(name => !Object.hasOwn(scenarios, name));
  if (unknown.length) throw new Error(`Unknown scenario: ${unknown.join(', ')}. Choose from: ${Object.keys(scenarios).join(', ')}`);
  const chosen = names.length ? names : Object.keys(scenarios);

  await cleanUp();
  await startEverything();
  // A browser with a video needs about half a core.
  const atOnce = Math.min(chosen.length, 2 * Number(await mustDocker(['info', '-f', '{{.NCPU}}'])));
  const queue = chosen.filter(name => name !== LAST);
  const running = Array.from({ length: atOnce }, async () => {
    while (queue.length) await runScenario(queue.shift(), atOnce < chosen.length);
  });
  // Each of those has started its first stream by now.
  const live = (await Promise.allSettled(opened)).filter(({ status }) => status === 'fulfilled').length;
  const usage = await docker(['stats', '--no-stream', '--format', 'CPU {{.CPUPerc}} (100% is one core), memory {{.MemUsage}}, {{.PIDs}} processes and threads', APP]);
  console.log(`INFO  ${live} streams running: ${usage.out.toString().trim()}`);
  await Promise.all(running);
  // An app without streams makes no backups.
  if (chosen.includes(LAST) && chosen.length > 1) {
    const made = await waitFor(async () => (await docker(['exec', APP, 'ls', '/backup'])).out.includes('web2rtsp-'), 75);
    report(LAST, 'is made without being asked', made);
  }

  const began = Date.now();
  await docker(['stop', '-t', '30', APP]);
  const seconds = (Date.now() - began) / 1000;
  const exitCode = await mustDocker(['inspect', '-f', '{{.State.ExitCode}}', APP]);
  report('stop', 'the container stops cleanly within 15 seconds', seconds < 15 && exitCode === '0', `${seconds.toFixed(1)} s, exit code ${exitCode}`);
  await mustDocker(['start', APP]);
  await findApp();
  await Promise.all(afterRestart.map(check => check()));
  if (chosen.includes(LAST)) await runScenario(LAST);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    await cleanUp();
    process.exit(1);
  });
}

try {
  await main();
} catch (err) {
  failures += 1;
  console.error(err.message);
} finally {
  await cleanUp();
}
console.log(failures ? `\n${failures} failed` : '\nAll passed');
process.exitCode = failures ? 1 : 0;
