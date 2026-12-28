import { writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { sleep, start, stop } from './process.js';

const API = 'http://127.0.0.1:9997/v3';
const USER = 'web2rtsp';

// Readers stay connected while a page reloads or a feed restarts: MediaMTX
// loops an offline clip until the picture is back. The Dockerfile makes the
// clips. A clip cannot have G.711 sound, so there MediaMTX's own one is used.
const pathConfig = ({ audio }) => ({
  alwaysAvailable: true,
  ...(audio === 'g711'
    ? { alwaysAvailableTracks: [{ codec: 'H264' }, { codec: 'G711', muLaw: true, sampleRate: 8000, channelCount: 1 }] }
    : { alwaysAvailableFile: `/app/offline/${audio}.mp4` }),
});

/** Runs the RTSP server and keeps its list of streams in step with ours. */
export class MediaMtx {
  // Pages run in the same container and can reach 127.0.0.1, and the API can
  // run commands, so publishing and the API need a password made fresh each start.
  #password = randomBytes(24).toString('hex');
  #file = '/tmp/web2rtsp/mediamtx.yml';
  #proc;
  #stopping = false;
  #paths = new Map();

  constructor(settings, log) {
    this.settings = settings;
    this.log = log;
  }

  #users() {
    const { cameraUser, cameraPassword } = this.settings;
    return [
      {
        user: USER, pass: this.#password, ips: ['127.0.0.1', '::1'],
        permissions: [{ action: 'publish' }, { action: 'read' }, { action: 'api' }],
      },
      {
        user: cameraUser || 'any', pass: cameraPassword || '', ips: [],
        permissions: [{ action: 'read' }],
      },
    ];
  }

  async run() {
    while (!this.#stopping) {
      // JSON is valid YAML, so no YAML library is needed to write this file.
      writeFileSync(this.#file, JSON.stringify({
        logLevel: 'warn',
        authMethod: 'internal',
        authInternalUsers: this.#users(),
        api: true,
        apiAddress: '127.0.0.1:9997',
        rtsp: true,
        // UDP does not survive Docker's port mapping. Recorders that try it first fall back to TCP.
        rtspTransports: ['tcp'],
        rtspEncryption: 'no',
        rtspAddress: ':8554',
        rtspAuthMethods: ['basic', 'digest'],
        // Feeds arrive in bursts, and a slow site can go quiet for a while.
        readTimeout: '30s',
        rtmp: false, hls: false, webrtc: false, srt: false, moq: false,
        paths: Object.fromEntries([...this.#paths.values()].map(s => [s.path, pathConfig(s)])),
      }), { mode: 0o600 });
      this.#proc = start('mediamtx', [this.#file], {
        vital: true,
        onStdout: chunk => String(chunk).split('\n').filter(line => / (WAR|ERR) /.test(line)).forEach(line => this.log.warn(line.slice(20))),
      });
      const { code, tail } = await this.#proc.exited;
      if (this.#stopping) return;
      this.log.error(`RTSP server stopped (${code}), restarting. ${tail}`);
      await sleep(2000);
    }
  }

  async ready() {
    for (let tries = 0; tries < 50; tries += 1) {
      if (await this.#call('GET', '/paths/list').catch(() => null)) return;
      await sleep(200);
    }
    throw new Error('The RTSP server did not start. Is port 8554 already in use?');
  }

  async close() {
    this.#stopping = true;
    await stop(this.#proc);
  }

  async #call(method, route, body) {
    const res = await fetch(API + route, {
      method,
      headers: {
        authorization: `Basic ${Buffer.from(`${USER}:${this.#password}`).toString('base64')}`,
        'content-type': 'application/json',
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(`RTSP server: ${json.error ?? res.status}`);
    return json;
  }

  /** Add a stream, or apply a changed one. Unchanged streams keep their viewers. */
  async setPath(stream) {
    const next = { path: stream.path, audio: stream.audio };
    const current = this.#paths.get(stream.path);
    this.#paths.set(stream.path, next);
    if (!current) await this.#change('POST', `add/${stream.path}`, pathConfig(next));
    else if (current.audio !== next.audio) await this.#change('POST', `replace/${stream.path}`, pathConfig(next));
  }

  async removePath(path) {
    if (this.#paths.delete(path)) await this.#change('DELETE', `delete/${path}`);
  }

  // Not fatal: this only fails while the server is down, and it reads all paths when it starts again.
  #change(method, route, body) {
    return this.#call(method, `/config/paths/${route}`, body).catch(err => this.log.warn(err.message));
  }

  async applyLogin() {
    await this.#call('PATCH', '/config/global/patch', { authInternalUsers: this.#users() });
  }

  /** Viewers per path, not counting this app's own preview readers. */
  async viewers() {
    const { items } = await this.#call('GET', '/rtsp/sessions/list?itemsPerPage=1000');
    const counts = {};
    for (const session of items) {
      if (session.state === 'read' && session.user !== USER) counts[session.path] = (counts[session.path] ?? 0) + 1;
    }
    return counts;
  }

  localUrl(path) {
    return `rtsp://${USER}:${this.#password}@127.0.0.1:8554/${path}`;
  }
}
