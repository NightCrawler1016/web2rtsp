import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const dir = mkdtempSync(path.join(tmpdir(), 'web2rtsp-'));
process.env.DATA_DIR = dir;
after(() => rmSync(dir, { recursive: true, force: true }));

const { isControl, isOptional, isPreparation, stepsFrom } = await import('../../server/clicks.js');
const { BadRequest, cleanBackup, cleanSettings, cleanStream, cleanUrl, loadConfig, makeBackup, saveConfig } = await import('../../server/config.js');
const { cookieHeader, parseCookies, toFfmpegCookies } = await import('../../server/cookies.js');
const { bestVariant, dashIsSafe, expiryOf, looksLikeFeed, parsePlaylist, withFullAddresses } = await import('../../server/feeds.js');
const { logHistory, logger } = await import('../../server/log.js');
const { dropOldPictures, pictureFile, savePicture } = await import('../../server/pictures.js');
const { canCopy, feedArgs } = await import('../../server/pipeline.js');
const { CPU } = await import('../../server/encoder.js');
const { relayFeed } = await import('../../server/relay.js');
const { listChannels } = await import('../../server/tuner.js');
const { channelOf } = await import('../../public/js/tv.js');
const { defaultEnding, isYouTube } = await import('../../public/js/youtube.js');

const config = loadConfig();
const page = url => ({ pages: [{ url }] });

test('settings are saved and read back', () => {
  saveConfig();
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'config.json'), 'utf8')), config);
  assert.match(config.settings.cameraPassword, /^[0-9a-f]{18}$/);
});

test('only web addresses are accepted', () => {
  assert.equal(cleanUrl('example.com/cam'), 'https://example.com/cam');
  assert.equal(cleanUrl('192.168.1.5:8123/view'), 'https://192.168.1.5:8123/view');
  assert.equal(cleanUrl('http://localhost:3000'), 'http://localhost:3000/');
  for (const bad of ['', 'file:///etc/passwd', 'javascript:alert(1)', 'chrome://settings', 'data:text/html,x']) {
    assert.throws(() => cleanUrl(bad), /web address/, bad);
  }
});

test('a new stream gets defaults, a name, a path and a port of its own', () => {
  const first = cleanStream(page('https://www.example.com/a'));
  assert.equal(first.name, 'example.com');
  assert.equal(first.path, 'example-com');
  assert.equal(first.onvifPort, 8101);
  config.streams.push(first);
  const second = cleanStream(page('https://example.com/b'));
  assert.equal(second.path, 'example-com-2');
  assert.equal(second.onvifPort, 8102);
});

test('editing keeps what recorders rely on', () => {
  const [stream] = config.streams;
  const edited = cleanStream({ name: 'Harbor', id: 'x', onvifPort: 1, width: 1281 }, stream);
  assert.deepEqual([edited.id, edited.path, edited.onvifPort], [stream.id, stream.path, stream.onvifPort]);
  assert.equal(edited.name, 'Harbor');
  assert.equal(edited.width, 1280);
});

test('the address for recorders can be chosen', () => {
  const [stream] = config.streams;
  const other = { ...stream, id: '0123abcd', name: 'Pier', path: 'pier' };
  const pathOf = (input, existing = stream) => cleanStream({ ...page('https://a.example'), ...input }, existing, [stream, other]).path;
  assert.equal(pathOf({ path: 'Harbor Café/2 ' }), 'harbor-cafe-2');
  assert.equal(pathOf({ path: '', name: 'Harbor' }), 'harbor', 'an empty one comes from the name');
  assert.equal(pathOf({ path: '', name: 'Pier' }), 'pier-2');
  assert.equal(pathOf({ path: '', name: 'All' }), 'all-2', 'the RTSP server needs that word itself');
  assert.throws(() => pathOf({ path: 'ALL' }), /cannot be used/);
  assert.equal(pathOf({ path: stream.path }), stream.path, 'its own is not taken');
  assert.equal(pathOf({ path: 'pond', name: 'Harbor' }, undefined), 'pond', 'also of a new stream');
  assert.throws(() => pathOf({ path: 'PIER' }), /already used by "Pier"/);
  const long = { ...stream, path: 'a'.repeat(43) };
  assert.equal(pathOf({ path: long.path }, long), long.path, 'one from before is never cut');
});

test('bad stream settings are refused', () => {
  for (const [field, value] of [['fps', 0], ['fps', 'x'], ['width', 9999], ['ip', '1.2.3'], ['source', 'x'], ['pages', []], ['audio', true]]) {
    assert.throws(() => cleanStream({ ...page('https://a.example'), [field]: value }), BadRequest, `${field}=${value}`);
  }
  config.streams[0].ip = '192.168.1.60';
  assert.throws(() => cleanStream({ ...page('https://a.example'), ip: '192.168.1.60' }), /already used by "example.com"/);
});

test('streams saved before clicks existed still load', () => {
  const file = path.join(dir, 'config.json');
  const saved = readFileSync(file, 'utf8');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(saved), streams: [{ id: 'a', pages: [{ url: 'https://a.example/', selector: '#x' }] }] }));
  assert.deepEqual(loadConfig().streams[0].pages, [{ clicks: [], video: false, url: 'https://a.example/', selector: '#x' }]);
  writeFileSync(file, saved);
  loadConfig();
});

test('clicks are checked before they are saved', () => {
  const click = { x: 10.4, y: 20, what: 'button close', on: null, scroll: [0, 300, 40], filled: '#map' };
  const clean = clicks => cleanStream({ pages: [{ url: 'https://a.example', clicks, video: true }] }).pages[0];
  assert.deepEqual(clean([{ ...click, url: 'https://a.example', from: 'https://a.example', double: false }]).clicks, [{ ...click, x: 10 }]);
  assert.equal(clean([click]).video, true);
  assert.equal(clean([]).video, false);
  for (const bad of ['x', [{ ...click, x: 'x' }], [{ ...click, scroll: null }], Array(21).fill(click)]) assert.throws(() => clean(bad), BadRequest);
});

test('clicks from before a map was moved are only kept when they still make sense', () => {
  const [a, b, c] = [1, 2, 3].map(at => `https://map.example/?at=${at}`);
  const click = (what, from, url = from) => ({ what, from, url });
  // Opening a camera changes the address too, which is not the user moving the map.
  const still = [click('button Close', a), click('div', a), click('div', b)];
  assert.deepEqual(stepsFrom(a, still), { url: a, clicks: still });
  const [close, marker, layers, zoomIn, preset] = [click('button Close', a), click('div', a), click('label Cameras', a), click('button Zoom in', a), click('button Downtown', a)];
  const moved = click('canvas', a, c);
  assert.deepEqual(stepsFrom(a, [close, marker, layers, zoomIn, moved]), { url: c, clicks: [close, layers, moved] });
  // This button moved the map itself, so the new address has that already. The message still has to go.
  const later = click('canvas', b, c);
  assert.deepEqual(stepsFrom(a, [preset, later]).clicks, [later]);
  assert.deepEqual(stepsFrom(a, [close, later]).clicks, [close, later]);
  // When it was in a message, that one has to go in another way. What a page says cannot change the address.
  const closer = { x: 9, y: 9, what: 'button Close', url: 'https://evil.example', from: 'x' };
  const steps = (...clicks) => stepsFrom(a, clicks).clicks.map(({ what, from }) => `${what} ${from === a}`);
  assert.deepEqual(steps({ ...preset, closer }, later), ['button Close true', 'canvas false']);
  // Only the last click in a message put it away, and a choice made there still counts.
  assert.deepEqual(steps({ ...marker, closer }, { ...preset, closer }, later), ['button Close true', 'canvas false']);
  assert.deepEqual(steps({ ...layers, closer }, { ...click('button Apply', a), closer }, moved), ['label Cameras true', 'button Apply true', 'canvas true']);
});

test('a click that is only sometimes needed is told from one that opens the camera', () => {
  const messages = ['button', 'button X', 'div Close', 'button No, thanks', 'a Maybe later', 'button I understand', 'span Yes, I agree'];
  const cameras = ['a Camera 5', 'button Xavier St', 'a Springfield, OK', 'a Main St x 3rd Ave'];
  const places = ['div', 'canvas', 'button +', 'button Zoom in'];
  const kinds = is => [...messages, ...cameras, 'iframe', ...places].filter(what => is({ what }));
  assert.deepEqual(kinds(isOptional), [...messages, 'iframe']);
  // One without a name could also be the camera, so its feeds have to wait for it.
  assert.deepEqual(kinds(isPreparation), messages.slice(1));
  for (const what of ['input', 'input Email', 'button Sign in', 'a Log in', 'label Remember me', 'button Play Video']) assert.ok(isPreparation({ what, on: null }), what);
  assert.ok(!isPreparation({ what: 'input Cameras', on: true }));
  assert.deepEqual(kinds(isControl), [...messages, ...cameras]);
});

test('the camera login must be complete and usable in a link', () => {
  const login = (cameraUser, cameraPassword, publicAddress = '') => cleanSettings({ cameraUser, cameraPassword, publicAddress });
  assert.equal(login('cam', 'abc123').cameraUser, 'cam');
  assert.equal(login('', '').cameraPassword, '');
  assert.throws(() => login('cam', ''), /both/);
  assert.throws(() => login('cam', 'a/b'), /can use/);
  assert.throws(() => login('any', 'abc'), /reserved/);
  assert.throws(() => login('cam', 'abc', 'http://x'), /must look like/);
});

test('how often the pictures on the cards are new can be chosen', () => {
  assert.equal(config.settings.previews, '60');
  assert.equal(cleanSettings({ previews: 'off' }).previews, 'off');
  assert.throws(() => cleanSettings({ previews: '1' }), BadRequest);
  // Neither old backups nor other changes may reset it.
  assert.equal('previews' in cleanSettings({}), false);
});

test('cookies.txt and extension JSON are both read', () => {
  const [a, b] = parseCookies('# Netscape HTTP Cookie File\n#HttpOnly_.example.com\tTRUE\t/\tTRUE\t1900000000\tsid\ta=b\nexample.com\tFALSE\t/x\tFALSE\t0\tk\tv');
  assert.deepEqual(a, { name: 'sid', value: 'a=b', domain: '.example.com', path: '/', secure: true, httpOnly: true, expires: 1900000000 });
  assert.equal(b.expires, -1);
  const [c] = parseCookies('[{"name":"n","value":"v","domain":"example.com","sameSite":"no_restriction","expirationDate":5.5}]');
  assert.deepEqual([c.sameSite, c.expires, c.path], ['None', 5.5, '/']);
  assert.throws(() => parseCookies('hello'), /No cookies/);
  assert.throws(() => parseCookies('{broken'), /not valid/);
});

test('cookies only go to their own site', () => {
  const cookies = [{ name: 'a', value: '1', domain: '.example.com', path: '/' }, { name: 'b', value: '2', domain: 'cdn.example.com', path: '/' }];
  assert.equal(cookieHeader(cookies, 'https://cdn.example.com/x'), 'a=1; b=2');
  assert.equal(cookieHeader(cookies, 'https://example.com/x'), 'a=1');
  assert.equal(cookieHeader(cookies, 'https://notexample.com/x'), '');
  assert.equal(toFfmpegCookies(cookies), 'a=1; path=/; domain=example.com;\nb=2; path=/; domain=cdn.example.com;');
});

test('feeds are recognised by address or type', () => {
  assert.equal(looksLikeFeed('https://a.example/live.m3u8?token=1'), 'hls');
  assert.equal(looksLikeFeed('https://a.example/x', 'application/vnd.apple.mpegurl'), 'hls');
  assert.equal(looksLikeFeed('https://a.example/x.mpd'), 'dash');
  assert.equal(looksLikeFeed('https://a.example/x', 'multipart/x-mixed-replace; boundary=b'), 'mjpeg');
  assert.equal(looksLikeFeed('https://a.example/m3u8.html', 'text/html'), null);
});

test('the sharpest H.264 version and its sound are chosen', () => {
  const { variants, audio } = parsePlaylist(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="en",DEFAULT=YES,URI="audio/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2",AUDIO="aud"
low.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=9000000,RESOLUTION=3840x2160,CODECS="hvc1.1.6.L150,mp4a.40.2",AUDIO="aud"
uhd.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud"
https://cdn.example/hd.m3u8`, 'https://a.example/live/master.m3u8');
  const best = bestVariant(variants);
  assert.equal(best.url, 'https://cdn.example/hd.m3u8');
  assert.equal(audio[best.audio], 'https://a.example/live/audio/en.m3u8');
});

test('recordings and copy-protected feeds are told apart from live ones', () => {
  const read = lines => parsePlaylist(`#EXTM3U\n#EXT-X-TARGETDURATION:6\n${lines}`, 'https://a.example/x.m3u8');
  const live = read('#EXTINF:6,\na.ts\n#EXTINF:6,\nb.ts');
  assert.deepEqual([live.live, live.protected, live.segments, live.segmentSeconds], [true, false, 2, 6]);
  assert.equal(read('#EXTINF:6,\na.ts\n#EXT-X-ENDLIST').live, false);
  assert.equal(read('#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x"').protected, true);
  assert.equal(read('#EXT-X-KEY:METHOD=AES-128,URI="k",KEYFORMAT="com.widevine"').protected, true);
  assert.equal(read('#EXT-X-KEY:METHOD=AES-128,URI="k"').protected, false);
});

test('a DASH feed with numbered segments has to play far enough behind live', () => {
  const mpd = (delay, template) => `<MPD type="dynamic" ${delay}><SegmentTemplate ${template} media="$Number$.m4s">`;
  const numbered = 'timescale="1000" duration="4000"';
  assert.equal(dashIsSafe(mpd('suggestedPresentationDelay="PT10S"', numbered)), true);
  assert.equal(dashIsSafe(mpd('suggestedPresentationDelay="PT1M"', numbered)), true);
  assert.equal(dashIsSafe(mpd('suggestedPresentationDelay="PT9.5S"', numbered)), false);
  assert.equal(dashIsSafe(mpd('', numbered)), false);
  assert.equal(dashIsSafe(mpd('', 'timescale="1000"')), true); // has a timeline, which ffmpeg does wait for
});

test('an H.264 feed is copied unless the user asks otherwise', () => {
  const cfg = cleanStream(page('https://a.example'));
  const feed = { type: 'hls', url: 'https://a.example/x.m3u8', videoIndex: 2, codec: 'h264', headers: {}, cookies: [], startIndex: -3, hasAudio: false };
  assert.ok(canCopy(cfg, feed));
  assert.ok(!canCopy({ ...cfg, reencode: true }, feed));
  assert.ok(!canCopy(cfg, { ...feed, codec: 'hevc' }));
  assert.ok(feedArgs(cfg, feed, CPU, 'rtsp://x').join(' ').includes('-map 0:2 -c:v copy -bsf:v h264_mp4toannexb -f rtsp'));
  assert.match(feedArgs({ ...cfg, audio: 'g711' }, feed, CPU, 'rtsp://x').join(' '), /anullsrc.* -shortest /);
});

test('TV channels are told from web pages', () => {
  assert.equal(channelOf('http://192.168.1.50:5004/auto/v5.1'), '5.1');
  assert.equal(channelOf('http://192.168.1.50:5004/tuner1/v78.1?transcode=mobile'), '78.1');
  assert.equal(channelOf('http://192.168.1.50:5004/auto/ch473000000-3'), '473000000-3');
  for (const other of ['https://cars.example/auto/v8', 'http://192.168.1.50:5004/lineup.json', 'http://192.168.1.50/auto/v5.1', '', '192.168.1.50']) {
    assert.equal(channelOf(other), null, other);
  }
  const { pages: [{ url }], name, path: route } = cleanStream(page('192.168.1.50:5004/auto/v5.1'));
  assert.deepEqual([url, name, route], ['http://192.168.1.50:5004/auto/v5.1', 'TV 5.1', 'tv-5-1']);
  assert.throws(() => cleanStream({ pages: [{ url }, { url: 'https://a.example' }] }), /stream of its own/);
});

test('only a TV channel can have a fallback, and only another one', () => {
  const [first, second] = ['http://192.168.1.50:5004/auto/v5.1', 'http://192.168.1.50:5004/auto/v7.1'];
  const stream = cleanStream({ ...page(first), fallback: '192.168.1.50:5004/auto/v7.1' });
  assert.equal(stream.fallback, second);
  assert.equal(cleanStream({ name: 'News' }, stream).fallback, second, 'stays when something else is edited');
  assert.equal(cleanStream(page('https://a.example'), stream).fallback, '', 'means nothing for a web page');
  assert.equal(cleanStream(page(first)).fallback, '');
  assert.throws(() => cleanStream({ ...page(first), fallback: 'https://a.example' }), /must be a TV channel/);
  assert.throws(() => cleanStream({ ...page(first), fallback: first }), /another channel/);
});

test('a video of YouTube plays again at its end, unless the user wants something else', () => {
  for (const address of ['https://www.youtube.com/watch?v=abc', 'youtu.be/abc?t=90', 'https://m.youtube.com/live/abc']) {
    assert.ok(isYouTube(address), address);
    assert.equal(defaultEnding([address]), 'loop');
  }
  for (const address of ['https://example.com/youtube.com/', 'https://notyoutube.com/watch', '']) assert.ok(!isYouTube(address), address);
  assert.equal(defaultEnding(['https://www.youtube.com/watch?v=abc&list=xyz']), 'site');
  const film = cleanStream(page('https://www.youtube.com/watch?v=abc'));
  assert.equal(film.ending, 'loop');
  assert.equal(cleanStream({ ending: 'stop' }, film).ending, 'stop');
  assert.equal(cleanStream(page('https://example.com/film')).ending, 'site');
  assert.throws(() => cleanStream({ ending: 'explode' }, film), BadRequest);
  // Until the user chooses, it follows the address.
  const other = page('https://example.com/film');
  assert.equal(cleanStream(other, film).ending, 'site');
  assert.equal(cleanStream(other, { ...film, ending: 'stop' }).ending, 'stop');
});

test('TV is always encoded, with whole pictures in their real shape and colours', () => {
  const cfg = cleanStream({ ...page('http://192.168.1.50:5004/auto/v5.1'), audio: 'g711', fps: 30 });
  const feed = { type: 'tv', codec: 'h264', url: cfg.pages[0].url, headers: {}, cookies: [], hasAudio: true, videoIndex: 0, audioIndex: 2, needsHdColors: true };
  const args = feedArgs(cfg, feed, CPU, 'rtsp://x').join(' ');
  assert.match(args, /-nofind_stream_info .*bwdif=\S*,setparams=colorspace=bt709,fps=30,scale='min\(1280,720\*dar\)':'min\(720,1280\/dar\)',setsar=1,pad=\S* -c:v libx264 /);
  assert.doesNotMatch(args, / -re /);
  assert.match(feedArgs(cfg, { ...feed, hasAudio: false }, CPU, 'rtsp://x').join(' '), /anullsrc/);
});

test('the channels of an HDHomeRun can be chosen from', async t => {
  let lineup = [
    { GuideNumber: '5.1', GuideName: 'NEWS5', HD: 1, URL: 'http://hdhr-12345678.local:5004/auto/v5.1' },
    { GuideNumber: '105.1', GuideName: 'NEWS5', Tags: 'favorite,drm', AudioCodec: 'AC4' },
  ];
  const asked = t.mock.method(globalThis, 'fetch', async () => Response.json(lineup));
  const channels = await listChannels(' http://192.168.1.50/lineup.html ');
  assert.equal(asked.mock.calls[0].arguments[0], 'http://192.168.1.50/lineup.json');
  assert.deepEqual(channels, [
    { number: '5.1', name: 'NEWS5', url: 'http://192.168.1.50:5004/auto/v5.1', isHd: true, isProtected: false, isSilent: false },
    { number: '105.1', name: 'NEWS5', url: 'http://192.168.1.50:5004/auto/v105.1', isHd: false, isProtected: true, isSilent: true },
  ]);
  lineup = [];
  await assert.rejects(listChannels('192.168.1.50'), /scan for channels/);
  lineup = { error: 'x' };
  await assert.rejects(listChannels('192.168.1.50'), /Open http:\/\/192.168.1.50 in your browser/);
  await assert.rejects(listChannels('hdhomerun.local'), /Enter its number/);
  await assert.rejects(listChannels(''), /Enter the address/);
});

test('a backup is taken back as it was', () => {
  const settings = { cameraUser: 'nvr', cameraPassword: 'fixture-only', publicAddress: '' };
  const streams = [cleanStream({ ...page('https://a.example'), ip: '192.168.1.70' }, { id: '0123abcd', path: 'a', onvifPort: 8105 }, [])];
  const backup = JSON.parse(JSON.stringify(makeBackup({ settings: { ...settings, uiPassword: { salt: 'x', key: 'y' } }, streams })));
  assert.deepEqual(backup.settings, settings, 'without the password of the web page');
  assert.deepEqual(cleanBackup(backup), { settings, streams });

  // An address that a stream has now may belong to another one in the backup.
  config.streams[0].ip = '192.168.1.70';
  assert.doesNotThrow(() => cleanBackup(backup));
  delete config.streams[0].ip;

  const [stream] = backup.streams;
  const twice = { ...stream, id: '0123abce', path: 'b', onvifPort: 8106 };
  for (const [what, bad] of Object.entries({
    'not a backup': {}, 'nothing': null, 'no login': { ...backup, settings: {} }, 'no settings': { ...backup, settings: undefined },
    'an id that is a list': { ...backup, streams: [{ ...stream, id: [stream.id] }] },
    'a folder outside': { ...backup, streams: [{ ...stream, id: '../../x' }] }, 'a path with a slash': { ...backup, streams: [{ ...stream, path: 'a/b' }] },
    'a port of something else': { ...backup, streams: [{ ...stream, onvifPort: 8080 }] }, 'the same stream twice': { ...backup, streams: [stream, stream] },
    'the same address twice': { ...backup, streams: [stream, twice] }, 'no page': { ...backup, streams: [{ ...stream, pages: [null] }] },
    'a later version': { ...backup, version: 2 },
  })) assert.throws(() => cleanBackup(bad), BadRequest, what);
});

test('pictures of clicks are kept as long as a stream uses them', () => {
  const picture = text => `data:image/jpeg;base64,${Buffer.from(text).toString('base64')}`;
  const [used, old] = [savePicture(picture('one')), savePicture(picture('two'))];
  assert.equal(readFileSync(pictureFile(used), 'utf8'), 'one');
  for (const bad of ['', undefined, 'data:text/html;base64,AAAA', picture('x'.repeat(200_000))]) assert.equal(savePicture(bad), '');

  const click = { x: 1, y: 1, what: 'div', scroll: [0, 0, 0] };
  const saved = names => cleanStream({ pages: [{ url: 'https://a.example', clicks: names.map(picture => ({ ...click, picture })) }] });
  const stream = saved([used, '../../config', undefined]);
  assert.deepEqual(stream.pages[0].clicks.map(({ picture }) => picture), [used, undefined, undefined]);
  dropOldPictures([stream]);
  assert.deepEqual(readdirSync(path.dirname(pictureFile(old))), [`${used}.jpg`]);
});

test('the end time in the address of a feed is found', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  const seconds = now / 1000;
  const jwt = claims => ['{"alg":"HS256"}', JSON.stringify(claims), 'x'].map(part => Buffer.from(part).toString('base64url')).join('.');
  for (const [address, expected] of [
    [`https://a.example/x.m3u8?token=${jwt({ iat: seconds - 60, exp: seconds + 600 })}`, 600],
    [`https://a.example/x.m3u8?hdnts=st=${seconds - 5}~exp=${seconds + 300}~acl=/*~hmac=12ab`, 300],
    [`https://a.example/x.m3u8?expires=${now + 90_000}`, 90],
    [`https://a.example/${seconds - 10}/x.m3u8?id=1234567890123456`, Infinity],
    ['https://a.example/x.m3u8', Infinity],
  ]) assert.equal((expiryOf(address, now) - now) / 1000, expected, address);
});

test('a feed goes on at its new address', async () => {
  let isAway = false;
  const site = createServer((req, res) => {
    if (isAway) return res.destroy();
    if (req.url.includes('gone')) return res.writeHead(410).end();
    if (req.url.includes('token=page')) return res.end('<script>\n// expired\n</script>');
    if (req.url.includes('token=other')) return res.end('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:2,\n/seg-0.ts\n');
    if (!req.url.includes('token=new')) return res.writeHead(403).end();
    res.end('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:7\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:2,\n../seg-1.ts?a=b\r\n\nhttps://cdn.example/seg-2.ts\n');
  });
  await new Promise(resolve => { site.listen(0, '127.0.0.1', resolve); });
  const address = `http://127.0.0.1:${site.address().port}`;
  const feed = { url: `${address}/live/x.m3u8?token=old`, headers: {}, cookies: [] };
  const relay = await relayFeed(feed);
  assert.equal((await fetch(relay.feed.url)).status, 403, 'a refusal is passed on');
  relay.renew({ ...feed, url: `${address}/live/x.m3u8?token=new` });
  const playlist = await fetch(relay.feed.url).then(res => res.text());
  assert.equal(playlist, `#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:7\n#EXT-X-KEY:METHOD=AES-128,URI="${address}/live/key.bin"\n#EXTINF:2,\n${address}/seg-1.ts?a=b\n\nhttps://cdn.example/seg-2.ts\n`);
  // ffmpeg ends at the first failure, so it gets the same again while the site is away or late with a new address.
  isAway = true;
  assert.equal(await fetch(relay.feed.url).then(res => res.text()), playlist, 'a hiccup');
  isAway = false;
  for (const token of ['late', 'page']) {
    relay.renew({ ...feed, url: `${address}/live/x.m3u8?token=${token}` });
    assert.equal(await fetch(relay.feed.url).then(res => res.text()), playlist, token);
  }
  relay.renew({ ...feed, url: `${address}/live/x.m3u8?token=other` });
  for (const time of ['first', 'second']) assert.equal((await fetch(relay.feed.url)).status, 403, `ffmpeg would wait for segment 7, ${time} time`);
  assert.equal((await fetch(new URL('/x/video.m3u8', relay.feed.url))).status, 404, 'only for those who know the address');
  relay.close();
  const over = await relayFeed({ ...feed, url: `${address}/live/gone.m3u8?token=new`, expiresAt: Date.now() - 1000 });
  assert.equal((await fetch(over.feed.url)).status, 403, 'any refusal after the end time, so the stream knows why');
  over.close();
  site.close();
  assert.equal(withFullAddresses('#EXTM3U', 'https://a.example'), '#EXTM3U');
});

test('a console that was just opened gets the log since the start', { skip: process.platform !== 'linux' }, async () => {
  const file = fileURLToPath(new URL('../../server/console.js', import.meta.url));
  // "script" gives it a terminal, as Proxmox does.
  const proc = spawn('script', ['-qec', `node ${file} sh -c 'echo first; seq 2000; echo last >&2; exec sleep 60'`, '/dev/null']);
  const answered = async (answer, expected) => {
    let seen = '';
    const look = chunk => { seen += chunk; };
    proc.stdout.on('data', look);
    if (answer) proc.stdin.write(answer);
    for (let tries = 0; tries < 60 && !expected.test(seen); tries += 1) await new Promise(resolve => { setTimeout(resolve, 100); });
    proc.stdout.off('data', look);
    assert.match(seen, expected, answer);
    return seen;
  };
  try {
    await answered('', /first\r\n1\r\n[^]*2000[^]*\x1b\[\?2004\$p/);
    const again = await answered('\x1b[?2004;2$y', /\x1b\[2J[^]*last\r\n/);
    assert.match(again, /\x1b\[\?2004h1\d\d\d\r\n/, 'only the newest lines');
    assert.equal(again.match(/\r\n/g).length, 1000);
    await answered('\r', /\x1b\[2J[^]*last\r\n/);
    const quiet = await answered('\x1b[?2004;1$y', /\?2004\$p/);
    assert.doesNotMatch(quiet, /last/, 'a console that has it already is left alone');
  } finally {
    proc.kill();
  }
});

test('text of a page cannot give orders to a terminal', () => {
  logger('orders').info('Clicked "\x1b[?2004l\x9bkeep watching"\nand more');
  assert.equal(logHistory('orders')[0].message, 'Clicked "[?2004lkeep watching"\nand more');
});
