import { createConnection } from 'node:net';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer, createWebSocketStream } from 'ws';
import { backupName } from './backups.js';
import { BadRequest, cleanUrl, makeBackup, sharedSettings } from './config.js';
import { parseCookies } from './cookies.js';
import { logHistory } from './log.js';
import { pictureFile, savePicture } from './pictures.js';
import { start, stop } from './process.js';
import { listChannels } from './tuner.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public', import.meta.url));
const NOVNC_DIR = fileURLToPath(new URL('../node_modules/@novnc/novnc', import.meta.url));
const VERSION = process.env.APP_VERSION || 'dev';

export function createApi(app, server, { manager, backups, auth }) {
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    next();
  });
  app.get('/api/health', (req, res) => res.json({ ok: true }));
  app.use(express.static(PUBLIC_DIR));
  app.use('/novnc', express.static(NOVNC_DIR));
  // Only JSON bodies are read, and other websites cannot send those here without permission.
  // Large enough for the pictures of 20 clicks.
  app.use('/api', express.json({ limit: '4mb' }), (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.method !== 'GET' && req.method !== 'DELETE' && !req.is('json')) return res.status(415).json({ error: 'Send JSON' });
    next();
  });

  // ---- Sign-in ----------------------------------------------------------

  app.get('/api/session', (req, res) => res.json({ signedIn: auth.allows(req), needsSetup: auth.needsSetup }));
  app.post('/api/setup', (req, res) => {
    if (!auth.needsSetup) throw new BadRequest('A password is already set');
    auth.setPassword(String(req.body.password ?? ''));
    auth.startSession(res);
    res.json({ ok: true });
  });
  app.post('/api/login', (req, res) => {
    if (auth.needsSetup || !auth.login(req.body.password ?? '', req.socket.remoteAddress)) return res.status(401).json({ error: 'Wrong password' });
    auth.startSession(res);
    res.json({ ok: true });
  });
  app.use('/api', (req, res, next) => (auth.allows(req) ? next() : res.status(401).json({ error: 'Sign in first' })));
  app.post('/api/logout', (req, res) => {
    auth.endSession(req, res);
    res.json({ ok: true });
  });
  app.post('/api/password', (req, res) => {
    auth.changePassword(req.body.current ?? '', String(req.body.next ?? ''));
    auth.startSession(res);
    res.json({ ok: true });
  });

  // ---- Settings and streams ---------------------------------------------

  app.get('/api/state', (req, res) => {
    res.json({
      version: VERSION,
      streams: manager.list(),
      settings: sharedSettings(manager.config.settings),
      encoder: { label: manager.encoder.label },
      networkMode: manager.network.mode,
      passwordFromEnv: auth.passwordFromEnv,
      backupProblem: backups.problem,
    });
  });
  app.put('/api/settings', async (req, res) => {
    await manager.saveSettings(req.body);
    res.json({ ok: true });
  });
  app.get('/api/backup', (req, res) => {
    const backup = makeBackup(manager.config);
    res.attachment(backupName(backup.savedAt)).send(JSON.stringify(backup, null, 2));
  });
  app.get('/api/backups', async (req, res) => res.json(await backups.list()));
  app.post('/api/backups', async (req, res) => res.json({ isNew: await backups.save() }));
  app.post('/api/restore', async (req, res) => {
    res.json({ savedAside: await backups.restore(req.body) });
  });
  app.post('/api/channels', async (req, res) => res.json(await listChannels(req.body.address)));
  app.post('/api/streams', async (req, res) => res.json((await manager.add(req.body)).view()));
  app.put('/api/order', async (req, res) => {
    await manager.reorder(req.body.ids);
    res.json({ ok: true });
  });

  app.post('/api/delete', async (req, res) => {
    await manager.remove(req.body.ids);
    res.json({ ok: true });
  });

  app.get('/api/clicks/:name', (req, res) => {
    if (!/^[0-9a-f]{16}$/.test(req.params.name)) return res.status(404).json({ error: 'Not found' });
    res.sendFile(pictureFile(req.params.name));
  });

  app.param('id', (req, res, next, id) => {
    req.stream = manager.streams.get(id);
    if (!req.stream) return res.status(404).json({ error: 'That stream no longer exists' });
    next();
  });
  app.put('/api/streams/:id', async (req, res) => res.json((await manager.update(req.params.id, req.body)).view()));
  app.delete('/api/streams/:id', async (req, res) => {
    await manager.remove([req.params.id]);
    res.json({ ok: true });
  });
  app.post('/api/streams/:id/start', async (req, res) => {
    await manager.update(req.params.id, { enabled: true });
    res.json({ ok: true });
  });
  app.post('/api/streams/:id/stop', async (req, res) => {
    await manager.update(req.params.id, { enabled: false });
    res.json({ ok: true });
  });
  app.post('/api/streams/:id/restart', async (req, res) => {
    await req.stream.restart();
    res.json({ ok: true });
  });
  app.post('/api/streams/:id/cookies', async (req, res) => {
    const cookies = parseCookies(req.body.text);
    await req.stream.importCookies(cookies);
    res.json({ count: cookies.length });
  });
  app.post('/api/streams/:id/video/:action', async (req, res) => {
    const { stream, params: { action } } = req;
    if (!['play', 'pause', 'restart', 'back', 'forward'].includes(action)) throw new BadRequest('Unknown action');
    if (!stream.video) throw new BadRequest('This stream has no video that can be paused');
    await stream.session.steer(action);
    res.json(stream.video);
  });
  app.get('/api/streams/:id/log', (req, res) => res.json(logHistory(req.params.id)));
  app.get('/api/streams/:id/snapshot.jpg', async (req, res) => res.type('jpeg').send(await req.stream.snapshot()));

  // A moving preview any browser can show in an <img>, taken from the finished
  // RTSP stream so it shows exactly what a recorder gets.
  app.get('/api/streams/:id/preview.mjpeg', (req, res) => {
    res.type('multipart/x-mixed-replace; boundary=ffmpeg');
    const proc = start('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-rtsp_transport', 'tcp', '-i', manager.rtsp.localUrl(req.stream.cfg.path),
      '-an', '-vf', "fps=8,scale='min(1280,iw)':-2", '-q:v', '6', '-f', 'mpjpeg', '-',
    ], { onStdout: chunk => { if (res.writableLength < 4e6) res.write(chunk); } });
    proc.exited.then(() => res.end());
    res.on('close', () => stop(proc));
  });

  // ---- Driving the browser ----------------------------------------------

  app.get('/api/streams/:id/control', (req, res) => res.json(req.stream.session?.status() ?? null));
  app.post('/api/streams/:id/control/:action', async (req, res) => {
    const { stream: { session }, body, params } = req;
    if (!session?.controllers) throw new BadRequest('Open the live browser first');
    const actions = {
      goto: () => session.goto(cleanUrl(body.url)),
      back: () => session.back(),
      reload: () => session.reload(),
      page: () => session.showPage(Number(body.index)),
      whole: () => session.showWholePage(),
      keep: async () => {
        const { clicks } = session.status();
        if (!clicks.length) throw new BadRequest('The page was loaded again, so your clicks are gone. Cancel and click again.');
        const clickedSince = new BadRequest('Something else was clicked in the meantime. Cancel, and press Done again.');
        if (body.clicks?.length !== clicks.length) throw clickedSince;
        const choices = body.clicks.map(({ keep, picture }) => ({ keep, picture: keep ? savePicture(picture) : '' }));
        const pages = await session.pagesWithClicks(choices);
        if (!pages) throw clickedSince;
        await manager.update(params.id, { pages });
      },
      pick: async () => {
        const { pageIndex } = session.status();
        const selector = await session.pick(Number(body.x), Number(body.y));
        if (!selector) throw new BadRequest('Nothing was found there. Try clicking the middle of the video.');
        const pages = req.stream.cfg.pages.map((page, index) => (index === pageIndex ? { ...page, selector } : page));
        await manager.update(params.id, { pages, view: 'video' });
      },
    };
    if (!Object.hasOwn(actions, params.action)) throw new BadRequest('Unknown action');
    await actions[params.action]();
    res.json(session.status());
  });

  const sockets = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    // Without this, a client that vanishes right here would take the whole server down.
    socket.on('error', () => {});
    const id = /^\/api\/streams\/(\w+)\/vnc$/.exec(req.url)?.[1];
    const stream = manager.streams.get(id);
    // Browsers let any site open a WebSocket here, so check where it comes from.
    const sameSite = URL.parse(req.headers.origin ?? '')?.host === req.headers.host;
    if (!stream || !sameSite || !auth.allows(req)) return socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    sockets.handleUpgrade(req, socket, head, ws => joinScreen(ws, stream));
  });

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const known = err instanceof BadRequest || err.status < 500;
    if (!known) manager.log.error(`${req.method} ${req.path}: ${err.message}`);
    res.status(known ? err.status ?? 400 : 500).json({ error: err.message });
  });
}

/** Connect a control page to the stream's virtual screen. */
async function joinScreen(ws, stream) {
  let control;
  const closed = new Promise(resolve => { ws.once('close', resolve); });
  try {
    control = await stream.control();
    if (ws.readyState !== ws.OPEN) return;
    const screen = createConnection(control.session.vncSocket);
    const duplex = createWebSocketStream(ws);
    duplex.on('error', () => screen.destroy());
    screen.on('error', () => ws.close());
    screen.on('close', () => ws.close());
    duplex.pipe(screen).pipe(duplex);
    // A phone that left the Wi-Fi never says goodbye, and the page is not looked after while someone is here.
    let alive = true;
    ws.on('pong', () => { alive = true; });
    const beat = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, 30_000);
    await closed;
    clearInterval(beat);
    screen.destroy();
  } catch (err) {
    stream.log.error(`Live browser: ${err.message}`);
    ws.close(4000, err.message.slice(0, 100));
  } finally {
    await control?.end().catch(err => stream.log.error(err.message));
  }
}
