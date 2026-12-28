import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { isIPv4 } from 'node:net';
import path from 'node:path';
import { freePath, pathFrom, RESERVED } from '../public/js/paths.js';
import { channelOf } from '../public/js/tv.js';
import { defaultEnding } from '../public/js/youtube.js';

export const DATA_DIR = process.env.DATA_DIR || '/config';
const FILE = path.join(DATA_DIR, 'config.json');
const VERSION = 1;
const FIRST_ONVIF_PORT = 8101;
const LAST_ONVIF_PORT = 8199;

// How often the pictures on the cards are renewed: in seconds, only when a stream starts, or not at all.
const PREVIEWS = ['5', '10', '30', '60', '300', 'start', 'off'];

// MediaMTX refuses to load a password with characters outside this set.
const CREDENTIAL = /^[a-zA-Z0-9!$()*+.;<=>[\]^_\-{}@#&]+$/;

export class BadRequest extends Error {}

const DEFAULT_STREAM = {
  enabled: true,
  rotateSeconds: 30,
  source: 'auto',
  feedMatch: '',
  reencode: false,
  view: 'video',
  zoom: 100,
  width: 1280,
  height: 720,
  fps: 15,
  bitrate: 0,
  audio: 'off',
  fallback: '',
  cookieBanners: 'decline',
  keepAlive: true,
  reloadMinutes: 0,
  ip: '',
};

let config;

export function loadConfig() {
  mkdirSync(DATA_DIR, { recursive: true });
  try {
    config = JSON.parse(readFileSync(FILE, 'utf8'));
  } catch (err) {
    // A damaged file must stop the start: carrying on would replace the
    // user's streams with an empty list on the next save.
    if (err.code !== 'ENOENT') throw new Error(`Cannot read ${FILE}: ${err.message}`);
    config = {
      version: VERSION,
      settings: { cameraUser: 'camera', cameraPassword: randomBytes(9).toString('hex'), publicAddress: '' },
      streams: [],
    };
    saveConfig();
  }
  // Not in settings from before version 1.3.
  config.settings.previews ??= '60';
  for (const stream of config.streams) {
    // Streams saved by the first version have no clicks.
    stream.pages = stream.pages.map(page => ({ clicks: [], video: false, ...page }));
    // Not in streams from before version 1.7.
    stream.fallback ??= '';
    stream.ending ??= usualEnding(stream.pages);
  }
  return config;
}

export function saveConfig() {
  const temp = `${FILE}.tmp`;
  writeFileSync(temp, JSON.stringify(config, null, 2), { mode: 0o600 });
  renameSync(temp, FILE);
}

const text = (value, max, label) => {
  const out = String(value ?? '').trim();
  if (out.length > max) throw new BadRequest(`${label} is too long`);
  return out;
};

const number = (value, min, max, label) => {
  const out = Math.round(Number(value));
  if (!Number.isFinite(out) || out < min || out > max) throw new BadRequest(`${label} must be between ${min} and ${max}`);
  return out;
};

const choice = (value, options, label) => {
  if (!options.includes(value)) throw new BadRequest(`${label} must be one of: ${options.join(', ')}`);
  return value;
};

export function cleanUrl(value, label = 'Page address') {
  const raw = text(value, 4000, label);
  const url = URL.parse(/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[^/]+:\d+/.test(raw) ? raw : `https://${raw}`);
  if (!raw || !url || !['http:', 'https:'].includes(url.protocol)) {
    throw new BadRequest(`${label} must be a web address such as https://example.com/camera`);
  }
  // Entered without http://, and tuners know nothing else.
  if (channelOf(url.href)) url.protocol = 'http:';
  return url.href;
}

/** The path is what recorders have saved, so it only changes when the user asks for another one. An empty one comes from the name. */
function cleanPath(input, name, existing, others) {
  if (existing && (input === undefined || input === existing.path)) return existing.path;
  const free = others.filter(s => s.id !== existing?.id);
  const path = pathFrom(text(input, 100, 'Address for recorders'));
  if (!path) return freePath(name, free);
  if (path === RESERVED) throw new BadRequest(`The address "${path}" cannot be used`);
  const clash = free.find(s => s.path === path);
  if (clash) throw new BadRequest(`The address "${path}" is already used by "${clash.name}"`);
  return path;
}

function freeOnvifPort() {
  const taken = new Set(config.streams.map(s => s.onvifPort));
  for (let port = FIRST_ONVIF_PORT; port <= LAST_ONVIF_PORT; port += 1) if (!taken.has(port)) return port;
  throw new BadRequest('Every ONVIF port from 8101 to 8199 is in use');
}

/** What the user clicked in the live browser, to be done again whenever the page loads. */
function cleanClicks(clicks) {
  if (!Array.isArray(clicks)) throw new BadRequest('Clicks must be a list');
  if (clicks.length > 20) throw new BadRequest('At most 20 clicks can be repeated. Untick the ones that are not needed.');
  const place = value => number(value, 0, 100_000, 'The place of a click');
  return clicks.map(({ x, y, what, on, scroll, filled, picture }) => ({
    x: place(x), y: place(y), what: text(what, 100, 'What was clicked'),
    on: on == null ? null : Boolean(on), scroll: [0, 1, 2].map(i => place(scroll?.[i])), filled: text(filled ?? '', 1000, 'What was filled'),
    ...(/^[0-9a-f]{16}$/.test(picture) && { picture }),
  }));
}

const usualEnding = pages => defaultEnding(pages.map(({ url }) => url));

function cleanPages(pages) {
  if (!Array.isArray(pages) || !pages.length) throw new BadRequest('Add at least one page address');
  if (pages.length > 20) throw new BadRequest('A stream can rotate through at most 20 pages');
  return pages.map(page => {
    const clicks = cleanClicks(page.clicks ?? []);
    const url = cleanUrl(page.url);
    if (pages.length > 1 && channelOf(url)) throw new BadRequest('A TV channel cannot take turns with other pages. Give it a stream of its own.');
    return { url, selector: text(page.selector, 1000, 'Selector'), clicks, video: clicks.length > 0 && Boolean(page.video) };
  });
}

/** The channel that stands in when a TV channel cannot be shown. */
function cleanFallback(value, channelUrl) {
  if (!text(value, 4000, 'Fallback channel')) return '';
  const url = cleanUrl(value, 'Fallback channel');
  if (!channelOf(url)) throw new BadRequest('The fallback must be a TV channel of an HDHomeRun, such as http://192.168.1.50:5004/auto/v5.1');
  if (url === channelUrl) throw new BadRequest('Choose a fallback that is another channel');
  return url;
}

/** Validate a stream coming from the UI. `existing` is the saved stream when editing. */
export function cleanStream(input, existing, others = config.streams) {
  const merged = { ...DEFAULT_STREAM, ...existing, ...input };
  const pages = cleanPages(merged.pages);
  const channel = channelOf(pages[0].url);
  const name = text(merged.name, 80, 'Name') || (channel ? `TV ${channel}` : new URL(pages[0].url).hostname.replace(/^www\./, ''));
  const ip = text(merged.ip, 15, 'Camera address');
  if (ip && !isIPv4(ip)) throw new BadRequest('Camera address must be an IPv4 address such as 192.168.1.60');
  const clash = ip && others.find(s => s.ip === ip && s.id !== existing?.id);
  if (clash) throw new BadRequest(`${ip} is already used by "${clash.name}"`);
  // It follows the address until the user chooses something else.
  const isChosen = existing?.ending && existing.ending !== usualEnding(existing.pages);
  const ending = input.ending ?? (isChosen ? existing.ending : usualEnding(pages));
  // Even sizes only: H.264 with 4:2:0 colour cannot encode an odd width or height.
  const even = (value, min, max, label) => number(value, min, max, label) & ~1;
  return {
    id: existing?.id ?? randomBytes(4).toString('hex'),
    name,
    path: cleanPath(input.path, name, existing, others),
    onvifPort: existing?.onvifPort ?? freeOnvifPort(),
    enabled: Boolean(merged.enabled),
    pages,
    rotateSeconds: number(merged.rotateSeconds, 5, 3600, 'Seconds per page'),
    source: choice(merged.source, ['auto', 'feed', 'browser'], 'Source'),
    feedMatch: text(merged.feedMatch, 1000, 'Feed filter'),
    reencode: Boolean(merged.reencode),
    view: choice(merged.view, ['video', 'page'], 'View'),
    zoom: number(merged.zoom, 25, 400, 'Zoom'),
    width: even(merged.width, 320, 3840, 'Width'),
    height: even(merged.height, 240, 2160, 'Height'),
    fps: number(merged.fps, 1, 30, 'Frame rate'),
    bitrate: number(merged.bitrate, 0, 50000, 'Bitrate'),
    audio: choice(merged.audio, ['off', 'aac', 'g711'], 'Sound'),
    ending: choice(ending, ['site', 'loop', 'stop'], 'When a video ends'),
    fallback: channel ? cleanFallback(merged.fallback, pages[0].url) : '',
    cookieBanners: choice(merged.cookieBanners, ['decline', 'accept', 'leave'], 'Cookie banners'),
    keepAlive: Boolean(merged.keepAlive),
    reloadMinutes: number(merged.reloadMinutes, 0, 10080, 'Reload interval'),
    ip,
  };
}

export function cleanSettings(input) {
  const cameraUser = text(input.cameraUser, 40, 'Camera user');
  const cameraPassword = text(input.cameraPassword, 80, 'Camera password');
  if (Boolean(cameraUser) !== Boolean(cameraPassword)) throw new BadRequest('Set both a camera user and password, or leave both empty');
  if (cameraUser && !(CREDENTIAL.test(cameraUser) && CREDENTIAL.test(cameraPassword))) {
    throw new BadRequest('The camera login can use letters, digits and ! $ ( ) * + . ; < = > [ ] ^ _ - { } @ # &');
  }
  if (cameraUser === 'any') throw new BadRequest('"any" is a reserved user name');
  const publicAddress = text(input.publicAddress, 260, 'Address in links');
  if (publicAddress && !/^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(publicAddress)) {
    throw new BadRequest('Address in links must look like 192.168.1.5 or 192.168.1.5:8554');
  }
  // Backups from before version 1.3 do not have it, and leave it as it is.
  const previews = input.previews === undefined ? {} : { previews: choice(input.previews, PREVIEWS, 'Pictures on the cards') };
  return { cameraUser, cameraPassword, publicAddress, ...previews };
}

/** What of the settings the web page and backups get. Not the password of the web page. */
export const sharedSettings = ({ cameraUser, cameraPassword, publicAddress, previews }) => ({ cameraUser, cameraPassword, publicAddress, previews });

export function makeBackup({ settings, streams }) {
  return { app: 'web2rtsp', version: VERSION, savedAt: new Date().toISOString(), settings: sharedSettings(settings), streams };
}

/** Check a whole backup, so that nothing is changed when any part of it is wrong. */
export function cleanBackup(input) {
  if (input?.app !== 'web2rtsp' || !Array.isArray(input.streams)) throw new BadRequest('This is not a web2rtsp backup');
  if (input.version > VERSION) throw new BadRequest('This backup is from a newer version of web2rtsp. Update first, then restore it.');
  const streams = [];
  try {
    if (typeof input.settings.cameraUser !== 'string') throw new Error('it has no camera login');
    for (const saved of input.streams) {
      const { id, path: name, onvifPort } = saved;
      // The id is also the name of a folder, and the path is part of an address.
      const isValid = typeof id === 'string' && typeof name === 'string'
        && /^[0-9a-f]{8}$/.test(id) && /^[a-z0-9-]{1,50}$/.test(name)
        && Number.isInteger(onvifPort) && onvifPort >= FIRST_ONVIF_PORT && onvifPort <= LAST_ONVIF_PORT;
      if (!isValid || streams.some(s => s.id === id || s.path === name || s.onvifPort === onvifPort)) throw new Error('a stream has a wrong id, path or port');
      streams.push(cleanStream(saved, { id, path: name, onvifPort }, streams));
    }
    return { settings: cleanSettings(input.settings), streams };
  } catch (err) {
    throw new BadRequest(`This backup is damaged: ${err.message}`);
  }
}
