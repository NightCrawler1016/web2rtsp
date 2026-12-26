import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import express from 'express';
import { createApi } from './api.js';
import { Auth } from './auth.js';
import { Backups } from './backups.js';
import { loadConfig } from './config.js';
import { detectEncoder } from './encoder.js';
import { finishDeleting } from './folders.js';
import { logger } from './log.js';
import { Manager } from './manager.js';
import { MediaMtx } from './mediamtx.js';
import { dropOldPictures } from './pictures.js';

const PORT = 8080;
const log = logger('app');

mkdirSync('/tmp/web2rtsp', { recursive: true, mode: 0o700 });
const config = loadConfig();
dropOldPictures(config.streams);
finishDeleting();
const encoder = await detectEncoder(log);
const rtsp = new MediaMtx(config.settings, logger('rtsp'));
rtsp.run();
await rtsp.ready();
const manager = new Manager(config, rtsp, encoder);
const backups = new Backups(manager);

const app = express();
const server = createServer(app);
createApi(app, server, { manager, backups, auth: new Auth(config) });
server.listen(PORT, () => log.info(`web2rtsp ${process.env.APP_VERSION || 'dev'} is ready on port ${PORT}`));

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  log.info('Stopping');
  server.close();
  server.closeAllConnections();
  await manager.close();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// A page can make the browser library fail in a place where nothing can catch it.
// That must not take all the other cameras down.
process.on('unhandledRejection', err => log.error(`Unexpected: ${err?.message ?? err}`));

backups.start();
await manager.start();
