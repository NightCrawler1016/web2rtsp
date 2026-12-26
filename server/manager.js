import { createHash } from 'node:crypto';
import { BadRequest, cleanSettings, cleanStream, saveConfig } from './config.js';
import { startDiscovery } from './discovery.js';
import { logger } from './log.js';
import { CameraNetwork } from './network.js';
import { OnvifServer } from './onvif.js';
import { autoBitrate } from './encoder.js';
import { Stream } from './stream.js';

const RTSP_PORT = 8554;

// Recorders recognise a camera by these, so they come from the stream's id and
// never change, whatever else is edited.
function identity(id) {
  const hex = createHash('sha256').update(`web2rtsp ${id}`).digest('hex');
  return {
    uuid: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`,
    serial: `W2R${id.toUpperCase()}`,
  };
}

/** Owns every stream and keeps the RTSP, ONVIF and network side in step with it. */
export class Manager {
  streams = new Map();

  #discovery;
  #poll;
  #changes = Promise.resolve();

  constructor(config, rtsp, encoder) {
    this.config = config;
    this.rtsp = rtsp;
    this.encoder = encoder;
    this.log = logger('app');
    this.network = new CameraNetwork(this.log);
    this.onvif = new OnvifServer(this.log);
  }

  async start() {
    // First, because the web page can already ask for the list.
    for (const cfg of this.config.streams) this.#create(cfg);
    await this.network.start();
    for (const cfg of this.config.streams) if (cfg.enabled) await this.rtsp.setPath(cfg);
    await this.#advertise();
    this.#discovery = startDiscovery({ log: this.log, cameras: () => this.#cameras() });
    this.#poll = setInterval(async () => {
      const viewers = await this.rtsp.viewers().catch(() => ({}));
      for (const stream of this.streams.values()) stream.viewers = viewers[stream.cfg.path] ?? 0;
    }, 3000);
    this.#launch();
  }

  #launch() {
    for (const stream of this.streams.values()) if (stream.cfg.enabled) stream.start();
  }

  async close() {
    clearInterval(this.#poll);
    this.#discovery?.close();
    await Promise.all([this.onvif.close(), ...[...this.streams.values()].map(stream => stream.stop())]);
    await this.rtsp.close();
  }

  #create(cfg) {
    const stream = new Stream(cfg, { rtsp: this.rtsp, encoder: this.encoder });
    this.streams.set(cfg.id, stream);
    return stream;
  }

  /**
   * Bring network addresses and ONVIF in step with the saved streams. Always all
   * of them: an address that was refused before may be free now, and its camera
   * then has to move there.
   */
  async #advertise() {
    const { streams } = this.config;
    await this.network.sync(streams);
    // Closed first, so another stream can take over a port or address.
    await Promise.all(streams.filter(cfg => !cfg.enabled).map(cfg => this.onvif.remove(cfg.id)));
    await Promise.all(streams.filter(cfg => cfg.enabled).map(cfg => {
      const own = this.#ownAddress(cfg.id);
      return this.onvif.set(cfg.id, {
        host: own?.ip ?? '0.0.0.0',
        port: own ? 80 : cfg.onvifPort,
        describe: () => this.#describe(this.streams.get(cfg.id)),
      });
    }));
  }

  #ownAddress(id) {
    const own = this.network.of(id);
    return own && !own.error ? own : null;
  }

  #describe(stream) {
    const { cfg } = stream;
    const { cameraUser: user, cameraPassword: password, publicAddress } = this.config.settings;
    const own = this.#ownAddress(cfg.id);
    return {
      ...identity(cfg.id), ...stream.format,
      id: cfg.id, name: cfg.name, path: cfg.path, audio: cfg.audio === 'off' ? '' : cfg.audio,
      bitrate: cfg.bitrate || autoBitrate(stream.format),
      user, password,
      mac: own?.mac ?? '', ip: own?.ip ?? '', prefix: own?.prefix ?? 24,
      rtspAddress: publicAddress, rtspPort: RTSP_PORT,
      snapshot: () => stream.snapshot(),
    };
  }

  #cameras() {
    return [...this.streams.values()].filter(({ cfg }) => cfg.enabled).map(({ cfg }) => {
      const own = this.#ownAddress(cfg.id);
      return { uuid: identity(cfg.id).uuid, name: cfg.name, ip: own?.ip ?? '', port: own ? 80 : cfg.onvifPort, mac: own?.mac ?? '' };
    });
  }

  list() {
    return this.config.streams.map(({ id }) => ({ ...this.streams.get(id).view(), network: this.network.of(id) }));
  }

  // Edits wait their turn, so two quick saves cannot stop and start a stream at once.
  #inTurn(change) {
    const result = this.#changes.then(change);
    this.#changes = result.catch(() => {});
    return result;
  }

  add(input) { return this.#inTurn(() => this.#add(input)); }
  update(id, input) { return this.#inTurn(() => this.#update(id, input)); }
  remove(ids) { return this.#inTurn(() => this.#remove(ids)); }
  reorder(ids) { return this.#inTurn(() => this.#reorder(ids)); }
  restore(backup) { return this.#inTurn(() => this.#restore(backup)); }

  async #add(input) {
    const cfg = cleanStream(input);
    this.config.streams.push(cfg);
    saveConfig();
    const stream = this.#create(cfg);
    if (cfg.enabled) await this.rtsp.setPath(cfg);
    await this.#advertise();
    if (cfg.enabled) stream.start();
    return stream;
  }

  async #update(id, input) {
    const stream = this.streams.get(id);
    if (!stream) throw new BadRequest('That stream no longer exists');
    const cfg = cleanStream(input, stream.cfg);
    this.config.streams[this.config.streams.findIndex(s => s.id === id)] = cfg;
    saveConfig();
    await this.#leave(stream, cfg);
    await this.#enter(stream, cfg);
    await this.#advertise();
    return stream;
  }

  /** The first half of a change: free the RTSP path if the stream will not use it any more. */
  async #leave(stream, cfg) {
    const leaves = stream.cfg.enabled && (!cfg.enabled || cfg.path !== stream.cfg.path);
    // Nothing may be publishing while its RTSP path is removed or changes sound format.
    if (leaves || cfg.audio !== stream.cfg.audio) await stream.stop();
    if (leaves) await this.rtsp.removePath(stream.cfg.path);
  }

  async #enter(stream, cfg) {
    if (cfg.enabled) await this.rtsp.setPath(cfg);
    await stream.update(cfg);
  }

  async #remove(ids) {
    if (!Array.isArray(ids)) throw new BadRequest('Choose the streams to delete');
    const streams = [...this.streams.values()].filter(({ cfg }) => ids.includes(cfg.id));
    this.config.streams = this.config.streams.filter(({ id }) => !ids.includes(id));
    saveConfig();
    for (const { cfg } of streams) this.streams.delete(cfg.id);
    await Promise.all(streams.map(async stream => {
      const { id, path } = stream.cfg;
      await this.onvif.remove(id);
      await stream.remove();
      await this.rtsp.removePath(path);
    }));
    await this.#advertise();
  }

  /** Show the streams in this order. One that is not in it, because it was just added, goes last. */
  #reorder(ids) {
    if (!Array.isArray(ids)) throw new BadRequest('The order must be a list');
    const place = ({ id }) => (ids.includes(id) ? ids.indexOf(id) : ids.length);
    this.config.streams = this.config.streams.toSorted((a, b) => place(a) - place(b));
    saveConfig();
  }

  /** Make all streams and the camera login as they are in a checked backup. Streams that stay the same play on. */
  async #restore({ settings, streams }) {
    const isKept = old => streams.some(cfg => cfg.id === old.id && cfg.onvifPort === old.onvifPort);
    await this.#remove(this.config.streams.filter(old => !isKept(old)).map(({ id }) => id));
    const added = streams.filter(cfg => !this.streams.has(cfg.id));
    for (const cfg of added) this.#create(cfg);
    this.config.streams = streams;
    Object.assign(this.config.settings, settings);
    saveConfig();
    // All of them first, so two streams can swap their paths.
    for (const cfg of streams) await this.#leave(this.streams.get(cfg.id), cfg);
    for (const cfg of streams) await this.#enter(this.streams.get(cfg.id), cfg);
    await this.#advertise();
    this.#launch();
    // Last, because this is the only step that can fail.
    await this.rtsp.applyLogin();
  }

  async saveSettings(input) {
    Object.assign(this.config.settings, cleanSettings(input));
    saveConfig();
    await this.rtsp.applyLogin();
  }
}
