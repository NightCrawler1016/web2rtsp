import RFB from '../novnc/core/rfb.js';
import { clickList, keptOf } from './clicks.js';
import { getStream, refresh } from './main.js';
import { $, attempt, call, h, openForm, toast } from './ui.js';

const POLL_MS = 1500;
const RETRY_MS = 3000;
const SHOT_WIDTH = 480;
const MAX_SHOTS = 60;
const root = $('#control');
const bar = $('#control-bar');
const screen = $('#screen');
const pickButton = $('[data-action=pick]', root);
const saveButton = $('[data-action=save-url]', root);

let id = null;
let rfb = null;
let connected = false;
let picking = false;
let showing = null;
let shots = []; // what the page looked like at each click
let timer;

const stream = () => getStream(id);
const act = (action, body = {}) => call('POST', `streams/${id}/control/${action}`, body).then(show);

export function openControl({ id: streamId }) {
  id = streamId;
  root.hidden = false;
  $('#dashboard').inert = true;
  shots = [];
  setPicking(false);
  connect();
}

function connect() {
  note('Opening the browser. This can take a few seconds.');
  const socket = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${location.pathname.replace(/[^/]*$/, '')}api/streams/${id}/vnc`;
  const client = new RFB(screen, socket);
  rfb = client;
  rfb.scaleViewport = true;
  rfb.qualityLevel = 7;
  rfb.addEventListener('connect', () => {
    connected = true;
    rfb.focus();
    poll();
  });
  rfb.addEventListener('disconnect', () => {
    // This can arrive late, when another stream's browser is already open.
    if (!id || rfb !== client) return;
    connected = false;
    clearTimeout(timer);
    if (!stream()) return close();
    note('The live browser closed. Opening it again.');
    timer = setTimeout(connect, RETRY_MS);
  });
}

function close() {
  id = null;
  connected = false;
  clearTimeout(timer);
  rfb.disconnect();
  screen.replaceChildren();
  root.hidden = true;
  $('#dashboard').inert = false;
  refresh();
}

async function poll() {
  clearTimeout(timer);
  const status = await call('GET', `streams/${id}/control`).catch(() => null);
  if (!connected) return;
  show(status);
  timer = setTimeout(poll, POLL_MS);
}

function show(status) {
  if (!status || !id) return;
  showing = status;
  // There is no address before the first page has loaded. Chromium's own error page has
  // another kind, and what was typed is then kept, so it can be corrected.
  const real = status.url?.startsWith('http');
  if (real && document.activeElement !== bar.elements.url) bar.elements.url.value = status.url;
  const saved = stream().pages[status.pageIndex];
  // Repeated clicks can change the address too, and then there is nothing new to save.
  saveButton.hidden = !real || status.url === saved.url || (status.settled && saved.clicks.length > 0);
  const { page } = bar.elements;
  page.hidden = status.pageCount < 2;
  if (page.options.length !== status.pageCount) {
    page.replaceChildren(...stream().pages.map(({ url }, index) => new Option(`Page ${index + 1}: ${new URL(url).hostname}`, index)));
  }
  page.value = status.pageIndex;
  if (picking) return;
  const opening = 'The page is still opening. Wait until that is done, because clicks do not count yet.';
  note(status.error ?? (status.url ? describe(status) : opening));
}

function describe({ view, selector, missing }) {
  const { status, source } = stream();
  if (status.mode === 'feed' && source === 'feed') return 'This stream only uses the site\'s own video feed. Sign in here if you need to.';
  if (status.mode === 'feed' && (view === 'page' || selector)) return 'Saved. Recorders switch to this when you press Done.';
  if (status.mode === 'feed') return 'Recorders are getting the site\'s own video feed. Sign in here if you need to, or pick something to show that instead.';
  if (view === 'page') return 'Recorders see the whole page, including what you do here.';
  if (missing) return 'The part you picked is not on this page, so recorders see the whole page. Pick again, or fill it with the main video.';
  return selector ? 'Recorders see the part you picked.' : 'Recorders see the main video, or the whole page if it has none.';
}

const note = message => { $('#control-note').textContent = message; };

// ---- Choosing what fills the picture ---------------------------------------

function setPicking(on) {
  picking = on;
  screen.classList.toggle('picking', on);
  pickButton.setAttribute('aria-pressed', on);
}

// Clicks go to the page unless something is being picked.
for (const type of ['mousedown', 'mouseup', 'mousemove', 'touchstart', 'touchend']) {
  screen.addEventListener(type, event => { if (picking) event.stopPropagation(); }, { capture: true });
}
screen.addEventListener('click', event => {
  if (!picking) return;
  event.stopPropagation();
  const box = $('canvas', screen).getBoundingClientRect();
  const { width, height } = stream();
  const x = Math.round((event.clientX - box.left) / box.width * width);
  const y = Math.round((event.clientY - box.top) / box.height * height);
  attempt(async () => {
    note('Filling the picture');
    await act('pick', { x, y });
    setPicking(false);
    await refresh();
    show(showing);
  });
}, { capture: true });

async function choose(view) {
  const pages = stream().pages.map((page, index) => (index === showing.pageIndex ? { ...page, selector: '' } : page));
  await call('PUT', `streams/${id}`, { view, pages });
  await refresh();
  await poll();
}

// ---- Repeating clicks --------------------------------------------------------

// Taken when the button goes down, because the page can look different right after.
screen.addEventListener('pointerdown', event => {
  const canvas = $('canvas', screen);
  if (picking || event.target !== canvas) return;
  const { width, height } = stream();
  const small = h('canvas', { width: SHOT_WIDTH, height: Math.round(SHOT_WIDTH * height / width) });
  small.getContext('2d').drawImage(canvas, 0, 0, small.width, small.height);
  shots = [...shots, { at: Date.now(), shot: small.toDataURL('image/jpeg', 0.6) }].slice(-MAX_SHOTS);
}, { capture: true });

/** Add to each new click the picture from just before it. Those from an earlier visit have theirs. */
function withShots(clicks) {
  const now = Date.now();
  return clicks.map(click => ({ ...click, shot: shots.findLast(({ at }) => at <= now - click.age)?.shot }));
}

const keepClicks = $('#keep-clicks');

/** Without this, whatever the user opened by clicking would be gone after the next reload. */
async function done() {
  const status = await call('GET', `streams/${id}/control`).catch(() => null);
  if (!status?.clicks.length) return close();
  const clicks = withShots(status.clicks);
  $('h2', keepClicks).textContent = clicks.length === 1 ? 'Repeat your click?' : `Repeat your ${clicks.length} clicks?`;
  const list = clickList(clicks, stream());
  list.onchange = () => { $('.primary', keepClicks).disabled = !keptOf(list).includes(true); };
  $('.clicks', keepClicks).replaceWith(list);
  $('.primary', keepClicks).disabled = false;
  const start = $('#clicks-start');
  start.hidden = status.start === stream().pages[status.pageIndex].url;
  start.textContent = `The stream then starts from ${status.start}, because that is where your clicks began.`;
  openForm(keepClicks, async () => {
    await act('keep', { clicks: keptOf(list).map((keep, i) => ({ keep, picture: keep ? clicks[i].shot : '' })) });
    close();
  });
}
$('[data-leave]', keepClicks).onclick = () => {
  keepClicks.close();
  close();
};

const ACTIONS = {
  done,
  back: () => act('back'),
  reload: () => act('reload'),
  pick: async () => {
    setPicking(!picking);
    if (picking) {
      note('Click the part of the page you want recorders to see.');
      await act('whole');
    } else {
      await call('PUT', `streams/${id}`, { view: stream().view });
    }
  },
  auto: () => choose('video'),
  whole: () => choose('page'),
  'save-url': async () => {
    const pages = stream().pages.map((page, index) => (index === showing.pageIndex ? { ...page, url: showing.url, clicks: [] } : page));
    await call('PUT', `streams/${id}`, { pages });
    toast('This address is now the one being streamed');
    await refresh();
    show(showing);
  },
  paste: () => openForm($('#paste'), async form => {
    // Typed key by key, so it also works in fields that refuse a real paste.
    for (const char of form.text.value) {
      const code = char.codePointAt(0);
      rfb.sendKey(code < 256 ? code : 0x01000000 + code);
    }
    form.reset();
  }),
};

// The page cannot get the keyboard back before the dialog is gone.
$('#paste').addEventListener('close', () => rfb.focus());
document.addEventListener('signed-out', () => { if (id) close(); });
root.addEventListener('click', event => {
  const action = ACTIONS[event.target.closest('[data-action]')?.dataset.action];
  if (action) attempt(async () => action());
});
bar.onsubmit = event => {
  event.preventDefault();
  bar.elements.url.blur();
  attempt(() => act('goto', { url: bar.elements.url.value }));
};
bar.elements.page.onchange = () => attempt(() => act('page', { index: bar.elements.page.value }));
