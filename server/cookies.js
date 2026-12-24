import { BadRequest } from './config.js';

const SAME_SITE = { strict: 'Strict', lax: 'Lax', none: 'None', no_restriction: 'None' };

function fromNetscape(text) {
  return text.split(/\r?\n/).flatMap(line => {
    const httpOnly = line.startsWith('#HttpOnly_');
    const row = httpOnly ? line.slice(10) : line;
    if (!row.trim() || row.startsWith('#')) return [];
    const [domain, , path, secure, expires, name, ...value] = row.split('\t');
    if (!name) return [];
    return [{ name, value: value.join('\t'), domain, path, secure: secure === 'TRUE', httpOnly, expires: Number(expires) || -1 }];
  });
}

function fromJson(text) {
  const parsed = JSON.parse(text);
  const list = Array.isArray(parsed) ? parsed : parsed.cookies;
  if (!Array.isArray(list)) throw new Error('no cookie list');
  return list.filter(c => c?.name && c.domain).map(c => ({
    name: String(c.name),
    value: String(c.value ?? ''),
    domain: String(c.domain),
    path: String(c.path ?? '/'),
    secure: Boolean(c.secure),
    httpOnly: Boolean(c.httpOnly),
    expires: Number(c.expirationDate ?? c.expires) || -1,
    ...(SAME_SITE[String(c.sameSite).toLowerCase()] && { sameSite: SAME_SITE[String(c.sameSite).toLowerCase()] }),
  }));
}

/** Read a cookies.txt file or the JSON that cookie browser extensions export. */
export function parseCookies(text) {
  const trimmed = String(text ?? '').trim();
  let cookies;
  try {
    cookies = /^[[{]/.test(trimmed) ? fromJson(trimmed) : fromNetscape(trimmed);
  } catch {
    throw new BadRequest('That is not valid cookie JSON');
  }
  if (!cookies.length) throw new BadRequest('No cookies found. Paste a cookies.txt file or a JSON export.');
  return cookies;
}

/** Cookies in the Set-Cookie form ffmpeg expects, so each one only goes to its own site. */
export const toFfmpegCookies = cookies => cookies
  .map(c => `${c.name}=${c.value}; path=${c.path}; domain=${c.domain.replace(/^\./, '')};`)
  .join('\n');

/** The Cookie header a browser would send to this address. */
export const cookieHeader = (cookies, url) => {
  const { hostname } = new URL(url);
  return cookies
    .filter(({ domain }) => domain.startsWith('.') ? `.${hostname}`.endsWith(domain) : hostname === domain)
    .map(c => `${c.name}=${c.value}`)
    .join('; ');
};
