// Fixture websites for the end-to-end test. Needs only Node and ffmpeg.
// Ports 8080 and 8081 serve the same pages. Reached as http://cams.test:8080 and
// http://player.test:8081 they are two different sites to a browser.
// Ports 80 and 5004 are an HDHomeRun with a single tuner, http://tuner.test.
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream, existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

const TOKEN_MS = (Number(process.env.TOKEN_SECONDS) || 40) * 1000;
const PLAYER_SITE = 'http://player.test:8081';
const SESSION = randomUUID();
const MEDIA = mkdtempSync(path.join(tmpdir(), 'site-'));
const media = name => path.join(MEDIA, name);

// ---- Media ----------------------------------------------------------------

const X264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'];
const ffmpeg = args => ['-hide_banner', '-loglevel', 'error', ...args];

// Magenta with a moving white block that stays clear of the corners and the
// centre, which is where the test looks at the colour.
execFileSync('ffmpeg', ffmpeg([
  '-f', 'lavfi', '-i', 'color=c=magenta:s=320x180:r=25:d=8', '-f', 'lavfi', '-i', 'color=c=white:s=40x30:r=25:d=8',
  '-filter_complex', "[0][1]overlay=x='60+20*t':y=122", ...X264, '-crf', '15', '-movflags', '+faststart', media('loop.mp4'),
]));
execFileSync('ffmpeg', ffmpeg([
  '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=15', ...X264, '-g', '25',
  '-movflags', 'frag_keyframe+empty_moov+default_base_moof', media('freeze.mp4'),
]));
// The small version comes first in the master playlist, so taking the first one is a visible mistake.
spawn('ffmpeg', ffmpeg([
  '-readrate', '1', '-readrate_initial_burst', '8',
  '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=600:sample_rate=48000',
  '-filter_complex', '[0:v]split[high][copy];[copy]scale=640:360[low]', '-map', '[low]', '-map', '1:a', '-map', '[high]', '-map', '1:a',
  ...X264, '-g', '50', '-sc_threshold', '0', '-b:v:0', '600k', '-b:v:1', '2500k', '-c:a', 'aac',
  '-f', 'hls', '-hls_time', '2', '-hls_list_size', '6', '-hls_flags', 'delete_segments+independent_segments',
  '-master_pl_name', 'master.m3u8', '-var_stream_map', 'v:0,a:0,name:low v:1,a:1,name:high',
  '-hls_segment_filename', media('%v-%d.ts'), media('%v.m3u8'),
]), { stdio: ['ignore', 'inherit', 'inherit'] }).once('exit', code => {
  console.error(`The live feed stopped (${code})`);
  process.exit(1);
});

// ---- What the pages did ---------------------------------------------------

const counts = {};
const count = name => { counts[name] = (counts[name] ?? 0) + 1; };

// ---- Answers --------------------------------------------------------------

const html = (res, body, { background = 'white', status = 200, headers = {} } = {}) => res
  .writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers })
  .end(`<!doctype html><title>Fixture</title><body style="margin:0;background:${background};font:16px sans-serif">${body}`);

const hasCookie = (req, pair) => (req.headers.cookie ?? '').split(/;\s*/).includes(pair);

function sendClip(req, res, name) {
  const { size } = statSync(media(name));
  const [, from, to] = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '') ?? [];
  const start = Number(from ?? 0);
  const end = to ? Math.min(Number(to), size - 1) : size - 1;
  res.writeHead(from ? 206 : 200, {
    'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': end - start + 1,
    ...(from && { 'content-range': `bytes ${start}-${end}/${size}` }),
  });
  createReadStream(media(name), { start, end }).pipe(res);
}

function hlsRefusal(req, url) {
  if (!hasCookie(req, 'viewer=1')) return 'cookie';
  if (!req.headers.referer?.startsWith(`http://${req.headers.host}/`)) return 'referer';
  if (url.pathname.endsWith('.m3u8') && !(Number(url.searchParams.get('token')) > Date.now())) return 'token';
  return null;
}

const away = new Map(); // until when addresses with this token do not answer
let harborIsBackAt = 0;

function sendHls(req, res, url) {
  if (away.get(url.searchParams.get('token')) > Date.now()) return res.writeHead(503).end();
  const refusal = hlsRefusal(req, url);
  if (refusal) {
    count(`refused-${refusal}`);
    return res.writeHead(403).end();
  }
  const file = media(path.basename(url.pathname));
  if (!existsSync(file)) return res.writeHead(404).end();
  if (file.endsWith('.ts')) return res.writeHead(200, { 'content-type': 'video/mp2t' }).end(readFileSync(file));
  res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'no-store' })
    .end(readFileSync(file, 'utf8').replace(/^.+\.m3u8$/gm, `$&?token=${url.searchParams.get('token')}`));
}

async function readBody(req) {
  let body = '';
  for await (const chunk of req) body += chunk;
  return body;
}

// ---- Pages ----------------------------------------------------------------

const LOREM = '<p style="margin:20px;max-width:600px">Welcome to the harbour camera. Conditions are updated every hour. </p>';
const clip = (src, extra = '') => `<video id="v" src="${src}" width="320" height="180" autoplay muted playsinline ${extra}></video>`;

const pages = {
  '/live': (req, res, { search }) => html(res, `${LOREM}<video id="v" width="320" height="180" autoplay muted playsinline></video>${LOREM}<script>
    fetch('/token${search}').then(r => r.text()).then(token => { v.src = '/hls/master.m3u8?token=' + token; });
  </script>`, { headers: { 'set-cookie': 'viewer=1; Path=/; HttpOnly' } }),

  '/lasting': (...args) => pages['/live'](...args),
  // A site that can go away completely.
  '/harbor': (req, res, url) => (Date.now() < harborIsBackAt ? req.socket.destroy() : pages['/live'](req, res, url)),

  '/embed': (req, res) => html(res, `<div style="height:1500px">${LOREM.repeat(4)}
    <div style="width:320px;height:180px;margin-left:200px;overflow:hidden;transform:scale(.9)">
      <iframe src="${PLAYER_SITE}/player" width="320" height="180" style="border:0" allow="autoplay"></iframe>
    </div>${LOREM.repeat(4)}</div>`),
  '/player': (req, res) => html(res, clip('/loop.mp4', 'loop')),

  '/banner': (req, res) => html(res, `<div id="banner" style="position:fixed;inset:0;background:white;padding:40px">
    <h1>We value your privacy</h1><p>We use cookies to improve this site.</p>
    <button id="reject">Reject all</button> <button id="accept">Accept all</button></div><script>
    for (const button of [reject, accept]) button.onclick = () => { navigator.sendBeacon('/event/banner-' + button.id); banner.remove(); };
  </script>`, { background: 'green' }),

  // Like real players, it stays paused until the question is answered.
  '/idle': (req, res, url) => {
    const after = Number(url.searchParams.get('after')) || 20;
    html(res, `${clip('/loop.mp4', 'loop')}<div id="ask" hidden style="position:fixed;inset:100px;background:silver">
      <p>Are you still watching?</p><button id="yes">Yes, continue</button></div><script>
      const tell = what => navigator.sendBeacon('/event/idle${after}-' + what);
      let timer;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => { ask.hidden = false; v.pause(); tell('prompt'); }, ${after * 1000});
      };
      for (const type of ['mousemove', 'keydown']) document.addEventListener(type, () => { tell('activity'); if (ask.hidden) arm(); });
      v.onplay = () => { if (!ask.hidden) v.pause(); };
      yes.onclick = () => { ask.hidden = true; v.play(); tell('continue'); arm(); };
      arm();
    </script>`);
  },

  // Like YouTube: the player sets its own size, starts again when it is paused without its own button,
  // and goes on to something else at the end.
  '/film': (req, res) => html(res, `<div id="movie_player">${clip('/loop.mp4')}</div><script>
    let isPaused = false;
    movie_player.pauseVideo = () => { isPaused = true; v.pause(); };
    movie_player.playVideo = () => { isPaused = false; v.play(); };
    movie_player.seekTo = time => { v.currentTime = time; };
    v.onpause = () => { if (!isPaused && !v.ended) v.play(); };
    v.onended = () => { location = '/color/blue?after=film'; };
    setInterval(() => { v.style.width = '200px'; }, 300);
  </script>`),

  // Like a page full of adverts: a frame goes away while the page is busy, again and again.
  '/adverts': (req, res) => html(res, `${clip('/loop.mp4', 'loop')}<script>
    fetch('/stay');
    let advert;
    setInterval(() => {
      for (const until = performance.now() + 150; performance.now() < until;);
      advert?.remove();
      advert = document.body.appendChild(document.createElement('iframe'));
    }, 400);
  </script>`),

  // A player from another site that hangs, the first time.
  '/hang': (req, res) => html(res, `<iframe src="${PLAYER_SITE}/hanging" width="320" height="180" style="border:0" allow="autoplay"></iframe>`),
  '/hanging': (req, res) => html(res, clip('/loop.mp4', 'loop') + (counts['/hanging'] > 1 ? '' : '<script>setTimeout(() => { for (;;); }, 8000);</script>')),

  '/freeze': (req, res) => html(res, clip('/freeze.mp4')),
  // Only the first time, like a site that has an outage.
  '/vanish': (req, res) => html(res, clip('/loop.mp4', 'loop') + (counts['/vanish'] > 1 ? '' : `<script>
    setTimeout(() => document.body.replaceChildren('Stream offline'), 10000);
  </script>`)),
  // Takes the connection and never answers.
  '/silent': () => {},

  // The page server presses play buttons, and that click lets the second window through.
  '/popup': (req, res) => html(res, `<button aria-label="Play" style="all:unset;position:fixed;inset:30%"></button><script>
    const advert = () => window.open('/popup-window', '_blank', 'width=400,height=300');
    advert();
    document.addEventListener('click', advert, { once: true });
    setTimeout(() => { alert('Subscribe to our newsletter'); navigator.sendBeacon('/event/alert-closed'); }, 3000);
  </script>`, { background: 'blue' }),
  '/popup-window': (req, res) => html(res, '<h1>Advertisement</h1>'),

  // Like a traffic map: a welcome message on every visit, the position in the address, and a
  // camera that opens on a click. It is only in view after the map was dragged to the left.
  '/map': (req, res) => html(res, `<div id="map" style="position:fixed;inset:0"></div>
    <div id="welcome" aria-modal="true" style="position:fixed;inset:0;background:silver">
      <button id="shut" aria-label="Close" style="position:absolute;right:20px;top:20px"><x-icon></x-icon></button>
      <button id="preset" style="position:absolute;left:20px;top:20px">Default location</button>
    </div><script>
    customElements.define('x-icon', class extends HTMLElement {
      constructor() {
        super();
        this.attachShadow({ mode: 'open' }).innerHTML = '<b>X</b>';
      }
    });
    const CAMERA = { x: 900, y: 180 };
    let left = Number(new URLSearchParams(location.search).get('left')) || 0;
    let from;
    shut.onclick = () => welcome.remove();
    preset.onclick = () => {
      welcome.remove();
      left = 300;
      history.replaceState(null, '', '?left=300');
    };
    map.onpointerdown = event => { from = event.clientX; };
    map.onpointerup = event => {
      left += from - event.clientX;
      history.replaceState(null, '', '?left=' + left);
    };
    map.onclick = event => {
      if (event.clientX !== from || Math.hypot(event.clientX + left - CAMERA.x, event.clientY - CAMERA.y) > 20) return;
      navigator.sendBeacon('/event/opened-on-' + location.pathname.slice(1));
      map.innerHTML = '<video src="/loop.mp4" width="200" height="112" autoplay muted loop style="margin:20px"></video>';
      history.replaceState(null, '', '?left=' + (left + 30));
    };
  </script>`, { background: 'green' }),

  '/welcome': (...args) => pages['/map'](...args),

  // One camera plays, and others are in a list with its own scroll bar. The list comes late, and
  // the site remembers that it was switched on.
  '/list': (req, res) => html(res, `${clip('/loop.mp4', 'loop')}
    <label style="position:fixed;left:400px;top:20px"><input id="on" type="checkbox"> Cameras</label>
    <div id="list" style="position:fixed;left:400px;top:60px;width:200px;height:200px;overflow:auto;background:silver"></div><script>
    const show = () => {
      list.innerHTML = on.checked ? Array.from({ length: 40 }, (_, i) => '<div style="height:40px;overflow:hidden"><p style="margin:0;height:50px">Camera ' + i + '</p></div>').join('') : '';
    };
    on.checked = localStorage.cameras === 'true';
    on.onchange = () => {
      localStorage.cameras = on.checked;
      show();
    };
    setTimeout(show, 1500);
    list.onclick = ({ target }) => navigator.sendBeacon('/event/' + target.textContent.replace(' ', '-'));
  </script>`),

  // A camera inside a frame of another site, which opens on a click.
  '/frame': (req, res) => html(res, `<iframe src="${PLAYER_SITE}/poster" width="320" height="180" style="position:fixed;left:50px;top:50px;border:0" allow="autoplay">Your browser cannot show frames.</iframe>`),
  '/poster': (req, res) => html(res, `<script>
    onclick = () => {
      onclick = null;
      navigator.sendBeacon('/event/poster-clicked');
      document.body.innerHTML = '${clip('/loop.mp4', 'loop')}';
    };
  </script>`, { background: 'orange' }),

  // Only its own button gives this player a video. Started in any other way it waits forever, without the button.
  // It also stops by itself: first after a question that is not on a button, then for good.
  '/button': (req, res) => html(res, `<video id="v" width="320" height="180" muted loop preload="none"></video>
    <div id="big" class="demo-bigPlayBase" style="position:fixed;left:120px;top:60px;width:80px;height:60px;background:silver"></div>
    <div id="ask" hidden><span>Click to continue watching</span></div><script>
    const tell = what => navigator.sendBeacon('/event/button-' + what);
    const stop = () => {
      v.src = URL.createObjectURL(new MediaSource());
      big.hidden = false;
      big.style.display = '';
    };
    v.onplay = () => { big.style.display = 'none'; };
    big.onclick = () => {
      tell('pressed');
      v.src = '/loop.mp4';
      v.play();
      setTimeout(() => { ask.hidden = false; }, 2500);
    };
    ask.onclick = () => {
      ask.hidden = true;
      tell('continue');
      setTimeout(stop, 2500);
    };
    stop();
  </script>`),

  '/login': async (req, res) => {
    if (req.method !== 'POST') {
      return html(res, '<form method="post"><input name="user"> <input name="password" type="password"> <button>Sign in</button></form>');
    }
    const form = new URLSearchParams(await readBody(req));
    if (form.get('user') !== 'tester' || form.get('password') !== 'fixture-only') return html(res, 'Wrong login', { status: 401 });
    res.writeHead(303, { location: '/private', 'set-cookie': `session=${SESSION}; Path=/; HttpOnly` }).end();
  },
  '/private': (req, res) => html(res, '', { background: hasCookie(req, `session=${SESSION}`) ? 'orange' : 'red' }),

  '/tone': (req, res) => html(res, `${clip('/loop.mp4', 'loop')}<script>
    const context = new AudioContext();
    const tone = new OscillatorNode(context, { frequency: 440 });
    tone.connect(new GainNode(context, { gain: 0.3 })).connect(context.destination);
    tone.start();
  </script>`, { background: 'gray' }),
};

const files = {
  '/token': (req, res, url) => res.end(String(Date.now() + (url.searchParams.get('seconds') * 1000 || TOKEN_MS))),
  '/away': (req, res, url) => {
    away.set(url.searchParams.get('token'), Date.now() + 12_000);
    res.end();
  },
  '/close-harbor': (req, res, url) => {
    harborIsBackAt = Date.now() + 70_000;
    away.set(url.searchParams.get('token'), Infinity);
    res.end();
  },
  // A feed for anyone, but with a type that makes a browser download it.
  '/feed.m3u8': (req, res) => res.writeHead(200, { 'content-type': 'application/octet-stream' })
    .end(readFileSync(media('high.m3u8'), 'utf8').replace(/^high/gm, '/open/high')),
  // Never ends, so it shows how many pages are open.
  '/stay': (req, res) => {
    count('staying');
    req.once('close', () => { counts.staying -= 1; });
    res.writeHead(200).flushHeaders();
  },
  '/loop.mp4': (req, res) => sendClip(req, res, 'loop.mp4'),
  // Never finishing the answer is what a stalled live stream looks like to the player.
  '/freeze.mp4': (req, res) => res.writeHead(200, { 'content-type': 'video/mp4' }).write(readFileSync(media('freeze.mp4'))),
  '/state': (req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(counts)),
};

function answer(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const { pathname } = url;
  if (Object.hasOwn(pages, pathname)) {
    if (req.method === 'GET') count(pathname);
    return pages[pathname](req, res, url);
  }
  if (Object.hasOwn(files, pathname)) return files[pathname](req, res, url);
  if (pathname.startsWith('/hls/')) return sendHls(req, res, url);
  if (pathname.startsWith('/open/')) return createReadStream(media(path.basename(pathname))).once('error', () => res.writeHead(404).end()).pipe(res);
  const [, kind, name] = /^\/(color|event)\/([\w-]+)$/.exec(pathname) ?? [];
  if (kind === 'color') return html(res, '', { background: name });
  if (kind === 'event') {
    count(name);
    return res.writeHead(204).end();
  }
  res.writeHead(404).end();
}

// ---- The TV tuner ----------------------------------------------------------

// Like American stations: MPEG-2 with 5.1 sound, HD as half pictures in turn, and small channels
// in widescreen with pixels that are not square. Neither says which colours it uses.
const CHANNELS = {
  5.1: { size: '1920x1080', pixels: '1', matrix: 'bt709', name: 'FIXT-HD', extra: { HD: 1, VideoCodec: 'MPEG2', AudioCodec: 'AC3' } },
  5.2: { size: '704x480', pixels: '40/33', matrix: 'bt601', name: 'FIXT-SD', extra: { VideoCodec: 'MPEG2', AudioCodec: 'AC3' } },
  79.1: { name: 'LOCKED', extra: { HD: 1, DRM: 1 } },
  105.1: { name: 'FIXT-4K', extra: { HD: 1, ATSC3: 1, VideoCodec: 'HEVC', AudioCodec: 'AC4' } },
};
// Encoded only once, because full HD keeps a processor core busy.
for (const { size, pixels, matrix, name } of Object.values(CHANNELS)) {
  if (!size) continue;
  execFileSync('ffmpeg', ffmpeg([
    '-t', '4', '-i', media('loop.mp4'), '-f', 'lavfi', '-i', 'sine=frequency=600:sample_rate=48000:duration=4', '-map', '0:v', '-map', '1:a',
    '-vf', `fps=60000/1001,scale=${size.replace('x', ':')}:out_color_matrix=${matrix}:out_range=tv,setsar=${pixels},tinterlace=interleave_top,format=yuv420p`,
    '-c:v', 'mpeg2video', '-flags', '+ildct+ilme', '-g', '15', '-bf', '2', '-b:v', '8M', '-maxrate', '12M', '-bufsize', '8M',
    '-bsf:v', 'mpeg2_metadata=colour_primaries=2:transfer_characteristics=2:matrix_coefficients=2',
    '-c:a', 'ac3', '-ac', '6', media(`${name}.ts`),
  ]));
}
const LINEUP = Object.entries(CHANNELS).map(([number, { name, extra }]) => ({ GuideNumber: number, GuideName: name, ...extra, URL: `http://hdhr-12345678.local:5004/auto/v${number}` }));
let tuned = null;

function sendChannel(req, res) {
  const refuse = (status, error) => res.writeHead(status, { 'x-hdhomerun-error': error }).end();
  const channel = CHANNELS[/^\/auto\/v([\d.]+)$/.exec(req.url)?.[1]];
  if (!channel?.size) return refuse(404, '801 Unknown Channel');
  if (tuned) return refuse(503, '805 All Tuners In Use');
  count(`tuned-${channel.name}`);
  // One picture gets a time that is ten hours ahead, as a bit error can do when the signal is weak.
  const error = 'setts=pts=if(eq(N\\,240)\\,PTS+3240000000\\,PTS)';
  tuned = spawn('ffmpeg', ffmpeg([
    '-re', '-stream_loop', '-1', '-i', media(`${channel.name}.ts`), '-map', '0', '-c', 'copy', '-bsf:v', error, '-f', 'mpegts', '-',
  ]), { stdio: ['ignore', 'pipe', 'inherit'] });
  tuned.once('close', () => {
    tuned = null;
    res.end();
  });
  res.writeHead(200, { 'content-type': 'video/mpeg' });
  tuned.stdout.pipe(res);
  res.once('close', () => tuned?.kill('SIGKILL'));
}

while (!existsSync(media('high.m3u8'))) await new Promise(resolve => setTimeout(resolve, 100));
for (const port of [8080, 8081]) createServer(answer).listen(port);
createServer((req, res) => (req.url === '/lineup.json' ? res.end(JSON.stringify(LINEUP)) : res.writeHead(404).end())).listen(80);
createServer(sendChannel).listen(5004);
console.log('Fixture sites are ready');
