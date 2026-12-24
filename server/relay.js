import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { fetchText, withFullAddresses } from './feeds.js';

const firstNumber = text => Number(/^#EXT-X-MEDIA-SEQUENCE:(\d+)/m.exec(text)?.[1] ?? 0);
const lastNumber = text => firstNumber(text) + (text.match(/^#EXTINF/gm)?.length ?? 0);

const sendPlaylist = (res, playlist) => res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end(playlist);

/**
 * Gives the playlist of a feed an address that stays the same, so its real one can be
 * replaced before it runs out and ffmpeg plays on. Only the playlist goes through here.
 * ffmpeg gets the video itself straight from the site.
 */
export async function relayFeed(feed) {
  let current = feed;
  const last = {}; // each playlist as ffmpeg got it last
  const seen = {}; // the first segment number in each playlist
  let before = {}; // and what it was at the last change of address
  // Pages run in the same container, and must not find out what other streams play.
  const secret = randomUUID();
  const server = createServer(async (req, res) => {
    const source = { [`/${secret}/video.m3u8`]: current.url, [`/${secret}/sound.m3u8`]: current.audioUrl }[req.url];
    if (!source) return res.writeHead(404).end();
    try {
      const { text, url } = await fetchText(source, current.headers, current.cookies);
      const playlist = withFullAddresses(text, url);
      // A site that counts for every visitor starts over. ffmpeg would wait for the old numbers.
      if (lastNumber(text) < before[req.url]) return res.writeHead(403).end();
      last[req.url] = playlist;
      seen[req.url] = firstNumber(text);
      delete before[req.url];
      sendPlaylist(res, playlist);
    } catch (err) {
      // ffmpeg gives up after one failure, but waits when it gets the same playlist again. That bridges a
      // hiccup, or a site that is late with new addresses. When it takes too long, runFfmpeg ends it.
      const isRefused = [401, 403].includes(err.status) || (err.status < 500 && Date.now() > current.expiresAt);
      if (last[req.url] && !(isRefused && current === feed)) return sendPlaylist(res, last[req.url]);
      // ffmpeg reports a refusal, which tells the stream what went wrong.
      res.writeHead(isRefused ? 403 : err.status ?? 502).end();
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject).listen(0, '127.0.0.1', resolve); });
  const base = `http://127.0.0.1:${server.address().port}/${secret}`;
  return {
    feed: { ...feed, url: `${base}/video.m3u8`, audioUrl: feed.audioUrl && `${base}/sound.m3u8` },
    get current() { return current; },
    renew: next => {
      current = next;
      before = { ...seen };
    },
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
