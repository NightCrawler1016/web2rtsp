import { Agent, fetch } from 'undici';
import { cookieHeader, toFfmpegCookies } from './cookies.js';
import { capture } from './process.js';

// Sent by the network layer itself, or wrong to repeat for another request.
const SKIPPED_HEADER = /^(:.*|host|cookie|range|accept-encoding|connection|content-length|if-.*|sec-.*)$/i;
// Playlists come from the internet. Without this, one could point ffmpeg at files in the container.
const PROTOCOLS = 'http,https,httpproxy,tcp,tls,crypto,data';

/** What kind of live feed a page request looks like, or null. */
export function looksLikeFeed(url, contentType = '') {
  const file = URL.parse(url)?.pathname ?? '';
  if (/mpegurl/i.test(contentType) || /\.m3u8$/i.test(file)) return 'hls';
  if (/dash\+xml/i.test(contentType) || /\.mpd$/i.test(file)) return 'dash';
  if (/multipart\/x-mixed-replace/i.test(contentType)) return 'mjpeg';
  return null;
}

const attributes = line => Object.fromEntries(
  [...line.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)].map(([, key, value]) => [key, value.replace(/^"|"$/g, '')]),
);

export function parsePlaylist(text, base) {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const variants = [];
  const audio = {};
  lines.forEach((line, index) => {
    if (line.startsWith('#EXT-X-MEDIA:')) {
      const media = attributes(line);
      const group = media['GROUP-ID'];
      if (media.TYPE === 'AUDIO' && media.URI && (!audio[group] || media.DEFAULT === 'YES')) audio[group] = new URL(media.URI, base).href;
    }
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const info = attributes(line);
      const uri = lines.slice(index + 1).find(next => !next.startsWith('#'));
      if (!uri) return;
      const [width, height] = (info.RESOLUTION ?? '0x0').split('x').map(Number);
      variants.push({ url: new URL(uri, base).href, width, height, bandwidth: Number(info.BANDWIDTH) || 0, codecs: info.CODECS ?? '', audio: info.AUDIO });
    }
  });
  return {
    variants,
    audio,
    live: !lines.includes('#EXT-X-ENDLIST'),
    segments: lines.filter(line => line.startsWith('#EXTINF:')).length,
    segmentSeconds: Number(/#EXT-X-TARGETDURATION:(\d+)/.exec(text)?.[1]) || 0,
    // Copy-protected video cannot be passed on. Plain AES-128 is fine, ffmpeg handles it.
    protected: /METHOD=SAMPLE-AES|KEYFORMAT="(?!identity")/.test(text),
  };
}

/** The same playlist with complete addresses, so it can be read from another place. */
export function withFullAddresses(text, base) {
  return text.split(/\r?\n/).map(line => (line.startsWith('#')
    ? line.replace(/\bURI="([^"]+)"/g, (_, uri) => `URI="${new URL(uri, base).href}"`)
    : line.trim() && new URL(line.trim(), base).href)).join('\n');
}

/**
 * When an address stops working, if it has an end time in it: in seconds or milliseconds,
 * either readable or inside a JSON web token. Infinity when it does not say.
 */
export function expiryOf(url, now = Date.now()) {
  const claims = [...url.matchAll(/\beyJ[\w-]+\.([\w-]+)/g)].map(([, part]) => Buffer.from(part, 'base64url').toString());
  const times = [url, ...claims].flatMap(text => text.match(/(?<!\d)\d{10}(\d{3})?(?!\d)/g) ?? []).map(digits => Number(digits.padEnd(13, '0')));
  return Math.min(...times.filter(time => time > now && time < now + 86_400_000));
}

/** The sharpest H.264 version, since that one needs no re-encoding. */
export function bestVariant(variants) {
  return variants
    .filter(v => !v.codecs || /avc[13]/.test(v.codecs))
    .sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth)[0];
}

const PROBE_SECONDS = { hls: 12, mjpeg: 12, dash: 2, tv: 1 };

/**
 * Whether ffmpeg can follow a DASH feed with numbered segments. Past the newest
 * segment it asks for the next one thousands of times a second, so the feed has
 * to play far enough behind live for that never to happen. One segment less than
 * this still got stuck in one of six runs.
 */
export function dashIsSafe(manifest) {
  const templates = [...manifest.matchAll(/<SegmentTemplate\b[^>]*\bduration="(\d+)"[^>]*>/g)];
  const segment = Math.max(0, ...templates.map(([tag, duration]) => duration / (/\btimescale="(\d+)"/.exec(tag)?.[1] ?? 1)));
  if (!segment) return true;
  const [, h = 0, m = 0, s = 0] = /suggestedPresentationDelay="PT(?:([\d.]+)H)?(?:([\d.]+)M)?(?:([\d.]+)S)?"/.exec(manifest) ?? [];
  return h * 3600 + m * 60 + Number(s) >= 2 * segment + PROBE_SECONDS.dash;
}

// Node's own fetch puts all streams of a site on one HTTP/2 connection. When that dies without notice,
// such as at a restart of the router, it goes on using it for two minutes.
const dispatcher = new Agent({ allowH2: false });

export async function fetchText(url, headers, cookies) {
  const res = await fetch(url, { dispatcher, headers: { ...headers, cookie: cookieHeader(cookies, url) }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw Object.assign(new Error(`the feed answered with error ${res.status}`), { status: res.status });
  return { text: await res.text(), url: res.url };
}

/** ffmpeg input options that make its requests look like the page's own. */
function inputArgs({ type, headers, cookies, startIndex }) {
  const { 'user-agent': agent, ...rest } = headers;
  return [
    '-protocol_whitelist', PROTOCOLS, '-rw_timeout', '15000000',
    ...(agent ? ['-user_agent', agent] : []),
    ...(Object.keys(rest).length ? ['-headers', Object.entries(rest).map(([k, v]) => `${k}: ${v}\r\n`).join('')] : []),
    ...(cookies.length ? ['-cookies', toFfmpegCookies(cookies)] : []),
    ...(type === 'mjpeg' ? ['-f', 'mpjpeg', '-use_wallclock_as_timestamps', '1'] : []),
    ...(type === 'hls' ? ['-allowed_extensions', 'ALL', '-allowed_segment_extensions', 'ALL', '-extension_picky', '0', '-http_multiple', '0', '-live_start_index', String(startIndex)] : []),
  ];
}

/** Inputs for the long-running ffmpeg. */
export const feedInputs = feed => [feed.url, feed.audioUrl].filter(Boolean).flatMap((url, index) => [
  // The sound may start at another segment than the picture. This lines them up.
  ...(index ? ['-isync', '0'] : []),
  // Segments arrive in bursts. -re hands them on at normal speed instead.
  ...(['hls', 'dash'].includes(feed.type) ? ['-re'] : []),
  // ffmpeg would look at a TV channel for some seconds first, and then hand all of them on at once.
  // It would also keep the pixel shape it found there when the station changes from HD to a smaller picture.
  ...(feed.type === 'tv' ? ['-nofind_stream_info'] : []),
  ...inputArgs(feed), '-i', url,
]);

/**
 * Check a feed seen on a page: live, not copy-protected, and really playable
 * from outside the browser. Throws with the reason when it is not usable.
 */
export async function inspectFeed(candidate, cookiesFor, signal) {
  const { type } = candidate;
  const headers = Object.fromEntries(Object.entries(candidate.headers).filter(([name]) => !SKIPPED_HEADER.test(name)));
  let { url } = candidate;
  let audioUrl;
  let cookies = await cookiesFor(url);
  let startIndex = -3;
  let cushionSeconds = Infinity;

  if (type === 'hls') {
    let playlist = await fetchText(url, headers, cookies).then(res => parsePlaylist(res.text, res.url));
    if (playlist.variants.length) {
      const variant = bestVariant(playlist.variants);
      if (!variant) throw new Error('it has no H.264 version');
      audioUrl = playlist.audio[variant.audio];
      url = variant.url;
      cookies = await cookiesFor(url);
      playlist = await fetchText(url, headers, cookies).then(res => parsePlaylist(res.text, res.url));
    }
    if (playlist.protected) throw new Error('it is copy-protected');
    if (!playlist.live) throw new Error('it is a recording, not a live feed');
    // Starting at the oldest of three segments risks it expiring before it is read.
    if (playlist.segments <= 3) startIndex = -2;
    cushionSeconds = -startIndex * playlist.segmentSeconds;
  }
  if (type === 'dash') {
    const { text } = await fetchText(url, headers, cookies);
    if (text.includes('ContentProtection')) throw new Error('it is copy-protected');
    if (!/type="dynamic"/.test(text)) throw new Error('it is a recording, not a live feed');
    if (!dashIsSafe(text)) throw new Error('it plays too close to live for ffmpeg');
  }

  const feed = { type, url, audioUrl, headers, cookies, startIndex, cushionSeconds };
  const json = JSON.parse(await capture('ffprobe', [
    '-v', 'error', ...inputArgs(feed), '-read_intervals', `%+${PROBE_SECONDS[type]}`,
    '-show_entries', 'stream=index,codec_type,codec_name,width,height,avg_frame_rate,has_b_frames,color_space,sample_rate:packet=stream_index,pts_time,flags', '-of', 'json', url,
  ], { timeoutMs: PROBE_SECONDS[type] * 1000 + 13_000, signal }));
  // DASH lists every quality as a stream of its own.
  const [video] = json.streams.filter(s => s.codec_type === 'video' && s.width)
    .sort((a, b) => (b.codec_name === 'h264') - (a.codec_name === 'h264') || b.height - a.height);
  if (!video) throw new Error('it has no picture');
  // Some TV channels announce sound and send none. Others have AC-4, the sound of ATSC 3.0, which ffmpeg cannot decode.
  const sound = json.streams.find(s => s.codec_type === 'audio' && s.codec_name !== 'ac4' && Number(s.sample_rate) > 0);
  const [frames, seconds] = video.avg_frame_rate.split('/').map(Number);
  const keys = (json.packets ?? []).filter(p => p.stream_index === video.index && p.flags.startsWith('K')).map(p => Number(p.pts_time)).filter(Number.isFinite);
  return {
    ...feed,
    // The relay that replaces an address only understands HLS playlists.
    expiresAt: type === 'hls' ? expiryOf(url) : Infinity,
    // Tells this feed from others on the page. The rest of the address can be new every time.
    pathname: new URL(candidate.url).pathname,
    videoIndex: video.index,
    audioIndex: sound?.index,
    codec: video.codec_name,
    bFrames: video.has_b_frames > 0,
    width: video.width,
    height: video.height,
    // Without a label ffmpeg takes HD for standard definition, and the colours come out wrong.
    needsHdColors: !video.color_space && video.height >= 720,
    fps: Math.min(60, Math.max(1, Math.round(frames / seconds) || 15)),
    keyframeSeconds: keys.length > 1 ? Math.round((keys.at(-1) - keys[0]) / (keys.length - 1) * 10) / 10 : null,
    hasAudio: Boolean(audioUrl || sound),
  };
}
