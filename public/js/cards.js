import { openConnect } from './connect.js';
import { openControl } from './control.js';
import { deleteSeveral, deleteStream } from './deleting.js';
import { openEditor } from './editor.js';
import { getState, getStream, refresh } from './main.js';
import { channelOf } from './tv.js';
import { $, attempt, call, h, openForm, toast } from './ui.js';

// The first picture of a stream can still show the page loading, so two more follow.
const SETTLE_MS = 40_000;
const SETTLE_EVERY_MS = 15_000;
// Browsers only open a few connections at once. Taking them all would hold up everything else.
const MAX_LOADING = 3;
const STATE_TEXT = { live: 'Live', starting: 'Starting', retrying: 'Problem', stopped: 'Off' };
const grid = $('#streams');
const cards = new Map();
let dragged = null;
let places = []; // where the cards were when the drag began
let saving = 0;
let loading = 0;

export function showCards(streams, previews) {
  for (const [id, card] of cards) {
    if (streams.some(stream => stream.id === id)) continue;
    card.remove();
    cards.delete(id);
    if (card === dragged) dragged = null;
  }
  for (const stream of streams) {
    if (!cards.has(stream.id)) cards.set(stream.id, createCard(stream.id));
    updateCard(cards.get(stream.id), stream);
  }
  if (!dragged && !saving) putInOrder(streams);
  grid.classList.toggle('no-pictures', previews === 'off');
  updatePictures();
}

function createCard(id) {
  const card = $('#card').content.firstElementChild.cloneNode(true);
  const menu = $('.menu', card);
  $('[data-do=menu]', card).popoverTargetElement = menu;
  $('.picture', card).onclick = () => openPreview(getStream(id));
  card.addEventListener('click', event => {
    const action = event.target.closest('[data-do]')?.dataset.do;
    if (!ACTIONS[action]) return;
    if (menu.matches(':popover-open')) menu.hidePopover();
    ACTIONS[action](getStream(id));
  });
  card.dataset.id = id;
  grid.append(card);
  return card;
}

function updateCard(card, stream) {
  const { status } = stream;
  const problem = stream.network?.error;
  card.dataset.state = status.state;
  $('h2', card).textContent = stream.name;
  const { hostname } = new URL(stream.pages[0].url);
  const channel = channelOf(stream.pages[0].url);
  const more = stream.pages.length > 1 ? ` and ${stream.pages.length - 1} more` : '';
  $('.host', card).textContent = channel ? `Channel ${channel} from ${hostname}` : hostname + more;
  // There is no page to open or to sign in to.
  $('[data-do=control]', card).hidden = Boolean(channel);
  $('[data-do=cookies]', card).hidden = Boolean(channel);
  $('.state', card).textContent = STATE_TEXT[status.state];
  $('.viewers', card).textContent = status.viewers ? `${status.viewers} watching` : '';
  $('.message', card).textContent = [
    status.controlled ? 'Someone is using the live browser' : status.message,
    status.state === 'live' && `${status.width} × ${status.height}, ${status.fps} fps`,
    problem && `Network address: ${problem}`,
  ].filter(Boolean).join(' · ');
  $('.picture', card).disabled = status.state !== 'live';
  $('.picture', card).setAttribute('aria-label', `Watch ${stream.name}`);
  $('[data-do=toggle]', card).textContent = stream.enabled ? 'Turn off' : 'Turn on';
  $('[data-do=restart]', card).hidden = !stream.enabled;
}

// ---- Pictures -------------------------------------------------------------

/** Renew pictures that are old enough, and those of streams that show something new. */
function updatePictures() {
  const { streams, settings: { previews } } = getState();
  if (previews === 'off' || document.hidden) return;
  const every = Number(previews) * 1000 || Infinity;
  const now = Date.now();
  const due = [];
  for (const { id, status } of streams) {
    if (status.state !== 'live') continue;
    const card = cards.get(id);
    // Using the live browser changes what a stream shows, without a new start.
    const showing = `${status.liveAt} ${status.controlled}`;
    if (card.showing !== showing) Object.assign(card, { showing, showingSince: now, pictureAt: 0, hasPicture: false });
    const isNew = !card.hasPicture || now - card.showingSince < SETTLE_MS;
    if (now - card.pictureAt > (isNew ? Math.min(every, SETTLE_EVERY_MS) : every)) due.push(card);
  }
  due.sort((a, b) => a.pictureAt - b.pictureAt).slice(0, MAX_LOADING - loading).forEach(updatePicture);
}

async function updatePicture(card) {
  card.pictureAt = Date.now();
  loading += 1;
  try {
    const res = await fetch(`api/streams/${card.dataset.id}/snapshot.jpg`);
    if (!res.ok) return;
    const img = $('img', card);
    const old = img.src;
    img.src = URL.createObjectURL(await res.blob());
    if (old) URL.revokeObjectURL(old);
    card.hasPicture = true;
  } catch { /* the server is away, which the page says already */ } finally {
    loading -= 1;
    updatePictures();
  }
}

// ---- Rearranging ----------------------------------------------------------

/** Only moves what is in the wrong place, because a card that moves loses its open menu. */
function putInOrder(streams) {
  streams.forEach(({ id }, i) => {
    const card = cards.get(id);
    if (grid.children[i] !== card) grid.insertBefore(card, grid.children[i]);
  });
}

grid.addEventListener('dragstart', event => {
  if (!event.target.matches?.('.card')) return; // selected text
  dragged = event.target;
  // Some browsers only start a drag that carries something.
  event.dataTransfer.setData('text/plain', $('h2', dragged).textContent);
  event.dataTransfer.effectAllowed = 'move';
  dragged.classList.add('dragged');
  places = [...grid.children].map(card => {
    const { left, right, top, bottom } = card.getBoundingClientRect();
    return { left: left + scrollX, right: right + scrollX, top: top + scrollY, bottom: bottom + scrollY };
  });
});
grid.addEventListener('dragover', event => {
  if (!dragged) return;
  event.preventDefault();
  // Not the card under the pointer now: cards of different heights would swap back and forth.
  const { pageX: x, pageY: y } = event;
  const place = places.findIndex(({ left, right, top, bottom }) => x >= left && x <= right && y >= top && y <= bottom);
  if (place < 0) return;
  const next = [...grid.children].filter(card => card !== dragged)[place] ?? null;
  if (dragged.nextElementSibling !== next) grid.insertBefore(dragged, next);
});
grid.addEventListener('drop', event => event.preventDefault());
grid.addEventListener('dragend', async event => {
  if (!dragged) return;
  dragged.classList.remove('dragged');
  dragged = null;
  const ids = [...grid.children].map(card => card.dataset.id);
  // Dropped outside or given up with Escape: the next refresh puts the card back.
  if (event.dataTransfer.dropEffect !== 'none') {
    saving += 1;
    await attempt(() => call('PUT', 'order', { ids }));
    saving -= 1;
  }
  refresh();
});

const act = (stream, action, message) => attempt(async () => {
  await call('POST', `streams/${stream.id}/${action}`, {});
  toast(message);
  refresh();
});

const ACTIONS = {
  control: openControl,
  connect: openConnect,
  edit: stream => openEditor(stream),
  duplicate,
  toggle: stream => act(stream, stream.enabled ? 'stop' : 'start', stream.enabled ? 'Turned off' : 'Turned on'),
  restart: stream => act(stream, 'restart', 'Restarting'),
  log: openLog,
  cookies: stream => {
    const dialog = $('#cookies');
    // Also now, because a browser can fill in what was here before the page was loaded again.
    $('form', dialog).reset();
    dialog.onclose = () => $('form', dialog).reset();
    openForm(dialog, async form => {
      const { count } = await call('POST', `streams/${stream.id}/cookies`, { text: form.text.value });
      toast(`${count} ${count === 1 ? 'cookie' : 'cookies'} imported`);
      refresh();
    });
  },
  delete: deleteStream,
  'delete-several': deleteSeveral,
};

/** Ask about saved clicks first, because a copy is often for another camera on the same site. */
function duplicate(stream) {
  const copy = { ...stream, id: undefined, name: `${stream.name} copy`, ip: '', network: null };
  const clicks = stream.pages.reduce((sum, page) => sum + page.clicks.length, 0);
  if (!clicks) return openEditor(copy);
  const dialog = $('#copy-clicks');
  $('h2', dialog).textContent = clicks === 1 ? 'Copy your saved click too?' : `Copy your ${clicks} saved clicks too?`;
  // Closing a dialog in any other way than with an answer keeps the previous one.
  dialog.returnValue = '';
  dialog.onclose = () => {
    if (dialog.returnValue === 'copy') openEditor(copy);
    // A chosen feed belongs to what the clicks opened.
    if (dialog.returnValue === 'leave') openEditor({ ...copy, feedMatch: '', pages: copy.pages.map(page => ({ ...page, clicks: [] })) });
  };
  dialog.showModal();
}

function openPreview(stream) {
  const dialog = $('#preview');
  $('h2', dialog).textContent = stream.name;
  const img = $('img', dialog);
  img.src = `api/streams/${stream.id}/preview.mjpeg`;
  // Without this the server would keep encoding the preview.
  dialog.onclose = () => img.removeAttribute('src');
  dialog.showModal();
}

async function openLog(stream) {
  await attempt(async () => {
    const lines = await call('GET', `streams/${stream.id}/log`);
    const dialog = $('#log');
    $('h2', dialog).textContent = `Activity of ${stream.name}`;
    const list = $('ol', dialog);
    list.replaceChildren(...lines.map(({ time, level, message, count }) => h('li', { className: level },
      h('time', {}, new Date(time).toLocaleString([], { dateStyle: 'short', timeStyle: 'medium' })),
      h('span', {}, count > 1 ? `${message} (${count} times)` : message))));
    if (!lines.length) list.append(h('li', {}, 'Nothing has happened yet.'));
    dialog.showModal();
    list.scrollTop = list.scrollHeight;
  });
}
