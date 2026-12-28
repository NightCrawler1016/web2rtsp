import { chooseChannel } from './channels.js';
import { clickList, keptOf } from './clicks.js';
import { rtspServer } from './connect.js';
import { getState, refresh } from './main.js';
import { freePath, pathFrom } from './paths.js';
import { channelOf } from './tv.js';
import { $, call, h, openForm, toast } from './ui.js';
import { defaultEnding, isYouTube } from './youtube.js';

const dialog = $('#editor');
const form = $('form', dialog);
const { elements } = form;
const TEXT = ['name', 'source', 'view', 'audio', 'ending', 'fallback', 'cookieBanners', 'feedMatch', 'ip', 'reloadMinutes'];
const NUMBERS = ['rotateSeconds', 'width', 'height', 'fps', 'zoom', 'bitrate'];
const CHECKS = ['keepAlive', 'reencode'];
let chosenName = ''; // of the TV channel chosen last, which another choice may replace
let edited; // the stream as it was when the editor opened
let followsName; // whether the address changes with the name
let usualEnding; // what the pages do at the end of a video unless the user chooses something else
const NEW = {
  name: '', source: 'auto', view: 'video', audio: 'off', ending: 'site', fallback: '', cookieBanners: 'decline', feedMatch: '', ip: '', reloadMinutes: 0,
  rotateSeconds: 30, width: 1280, height: 720, fps: 15, zoom: 100, bitrate: 0, keepAlive: true, reencode: false,
  pages: [{ url: '', selector: '', clicks: [], video: false }],
};

const IP_HELP = {
  macvlan: 'Gives this camera its own IP and MAC address, which UniFi Protect needs for more than one camera. Use a free address outside your router\'s DHCP range.',
  ipvlan: 'Gives this camera its own IP address. Your Docker network is ipvlan, so all addresses share one MAC and UniFi Protect may mix the cameras up. See the README for macvlan.',
  other: 'Needs the container on a custom network such as br0. On the current network, leave this empty and use the camera\'s own ONVIF port.',
};

/** Add a stream, or edit one that already has an id. */
export function openEditor(stream = NEW) {
  edited = stream;
  $('h2', dialog).textContent = stream.id ? `Edit ${stream.name}` : 'Add stream';
  for (const key of [...TEXT, ...NUMBERS]) elements[key].value = stream[key];
  for (const key of CHECKS) elements[key].checked = stream[key];
  const reload = elements.reloadMinutes;
  if (reload.selectedIndex < 0) {
    reload.append(new Option(`Every ${stream.reloadMinutes} minutes`, stream.reloadMinutes));
    reload.value = stream.reloadMinutes;
  }
  const size = `${stream.width}x${stream.height}`;
  elements.size.value = size;
  if (elements.size.selectedIndex < 0) elements.size.value = 'custom';
  $('#page-list').replaceChildren(...stream.pages.map(page => pageRow(page, stream)));
  showFeeds(stream.status?.feeds ?? []);
  $('#ip-help').textContent = IP_HELP[getState().networkMode];
  const { host, port } = rtspServer(stream);
  $('#path-start').textContent = `rtsp://${host}:${port}/`;
  followName();
  $('#advanced').open = false;
  usualEnding = defaultEnding(stream.pages.map(({ url }) => url));
  arrange();
  openForm(dialog, async () => {
    const body = { pages: readPages() };
    for (const key of [...TEXT, ...NUMBERS]) body[key] = elements[key].value;
    for (const key of CHECKS) body[key] = elements[key].checked;
    // Only when it changed here. The server has the latest list of streams, so it makes the address from the name.
    if (!stream.id || elements.path.value !== stream.path) body.path = followsName ? '' : elements.path.value;
    if (stream.id) await call('PUT', `streams/${stream.id}`, body);
    else await call('POST', 'streams', body);
    toast(stream.id ? 'Saved' : 'Stream added');
    refresh();
  });
}

function pageRow(page, { width, height }) {
  const { url, selector, clicks } = page;
  const input = h('input', { type: 'text', inputMode: 'url', value: url, placeholder: 'https://example.com/harbor-cam', required: true, spellcheck: false });
  input.setAttribute('aria-label', 'Page address');
  const remove = h('button', { type: 'button' }, 'Remove');
  const row = h('div', { className: 'page-row' }, input, remove);
  row.page = { ...page };
  input.addEventListener('input', arrange);
  remove.onclick = () => {
    row.remove();
    arrange();
  };
  if (selector) {
    const forget = h('button', { type: 'button', className: 'link' }, 'Forget it');
    const note = h('small', {}, 'Filled with the part of the page you picked. ', forget);
    forget.onclick = () => {
      row.page.selector = '';
      note.remove();
    };
    row.append(note);
  }
  if (clicks.length) {
    const saved = h('details', {}, h('summary', {}, clicks.length === 1 ? '1 click is repeated' : `${clicks.length} clicks are repeated`),
      h('small', {}, 'Untick the ones to remove. To add or change clicks, open the live browser.'),
      clickList(clicks, { width, height, pages: [page] }));
    row.append(saved);
    // They belong to this address and nothing else.
    input.addEventListener('input', () => saved.remove(), { once: true });
  }
  return row;
}

function pathFromName() {
  const name = elements.name.value.trim();
  return name && freePath(name, getState().streams.filter(({ id }) => id !== edited.id));
}

/** Until the user types an address, it comes from the name. The one from before comes back with the name from before. */
function followName() {
  followsName = true;
  elements.path.value = edited.id && elements.name.value === edited.name ? edited.path : pathFromName();
  showPathChange();
}

function showPathChange() {
  $('#path-changed').hidden = !edited.id || elements.path.value === edited.path;
}

const readPages = () => [...$('#page-list').children].map(row => {
  const list = $('.clicks', row);
  const kept = list ? keptOf(list) : [];
  // The last click is what usually opened the video, which is not expected back without it.
  return { ...row.page, url: $('input', row).value, clicks: row.page.clicks.filter((_, i) => kept[i]), video: row.page.video && kept.at(-1) };
});

/** Show only the fields that matter for the current choices. */
function arrange() {
  const rows = [...$('#page-list').children];
  for (const row of rows) $('button', row).hidden = rows.length === 1;
  $('#rotate-field').hidden = rows.length === 1;
  // Several pages are always captured, since a feed belongs to one of them.
  const isTv = Boolean(rows.length === 1 && channelOf($('input', rows[0]).value));
  for (const field of dialog.querySelectorAll('.page-only')) field.hidden = isTv;
  $('#source-field').hidden = rows.length > 1 || isTv;
  $('#add-page').hidden = isTv;
  // It replaces the page, which nobody expects of a whole rotation.
  $('#choose-channel').hidden = rows.length > 1;
  for (const field of dialog.querySelectorAll('.tv-only')) field.hidden = !isTv;
  const addresses = rows.map(row => $('input', row).value);
  const usual = defaultEnding(addresses);
  if (elements.ending.value === usualEnding) elements.ending.value = usual;
  usualEnding = usual;
  $('#youtube-note').hidden = !addresses.some(isYouTube);
  $('#playlist-note').hidden = !addresses.some(address => isYouTube(address) && /\/playlist\?/.test(address));
  // Nobody could correct a wrong value while it is hidden.
  if (isTv) elements.zoom.value = NEW.zoom;
  for (const field of dialog.querySelectorAll('.custom-size')) field.hidden = elements.size.value !== 'custom';
}

function showFeeds(feeds) {
  $('#feed-choices').replaceChildren(...feeds.slice(0, 12).map(({ url, type }) => {
    const { hostname, pathname } = new URL(url);
    const button = h('button', { type: 'button', className: 'link' }, `Found ${type.toUpperCase()}: ${hostname}${pathname}`);
    button.onclick = () => { elements.feedMatch.value = pathname; };
    return button;
  }));
}

// A field with a wrong value has to be visible for the browser to point at it.
dialog.addEventListener('invalid', event => {
  const section = event.target.closest('details');
  if (section) section.open = true;
}, { capture: true });
elements.name.oninput = () => { if (followsName) followName(); };
elements.path.oninput = () => {
  followsName = false;
  showPathChange();
};
elements.path.onchange = () => {
  const typed = pathFrom(elements.path.value);
  followsName = !typed;
  elements.path.value = typed || pathFromName();
  showPathChange();
};
$('#keep-path').onclick = () => {
  followsName = false;
  elements.path.value = edited.path;
  showPathChange();
};
elements.size.onchange = () => {
  if (elements.size.value !== 'custom') [elements.width.value, elements.height.value] = elements.size.value.split('x');
  arrange();
};
$('#add-page').onclick = () => {
  $('#page-list').append(pageRow(NEW.pages[0], NEW));
  arrange();
  $('#page-list').lastElementChild.firstElementChild.focus();
};
$('#choose-channel').onclick = () => chooseChannel($('#page-list input').value, ({ url, name }) => {
  // TV without sound, or as jerky as a traffic camera, is rarely what someone wants.
  if ($('#fallback-field').hidden) {
    elements.fps.value = 30;
    if (elements.audio.value === 'off') elements.audio.value = 'g711';
  }
  $('#page-list').replaceChildren(pageRow({ ...NEW.pages[0], url }, NEW));
  if (!elements.name.value || elements.name.value === chosenName) elements.name.value = name;
  chosenName = name;
  if (followsName) followName();
  arrange();
});
$('#choose-fallback').onclick = () => chooseChannel(elements.fallback.value || $('#page-list input').value, ({ url }) => { elements.fallback.value = url; });
