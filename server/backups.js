import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { BadRequest, DATA_DIR, cleanBackup, makeBackup } from './config.js';
import { withTimeout } from './process.js';

// The user can put any folder here, also one on another computer.
const CHOSEN_FOLDER = '/backup';
const OWN_FOLDER = path.join(DATA_DIR, 'backups');
const NAME = /^web2rtsp-\d{4}-\d\d-\d\dT\d{6}Z\.json$/;
const KEEP = Math.max(1, Math.round(Number(process.env.BACKUP_KEEP)) || 30);
const FIRST_CHECK_MS = 60_000;
const CHECK_MS = 600_000;
const LOOK_AGAIN_MS = 86_400_000;
const WAIT_MS = 20_000;

/** The name sorts by time, and has no characters that Windows shares refuse. */
export const backupName = savedAt => `web2rtsp-${savedAt.slice(0, 19).replaceAll(':', '')}Z.json`;
const contentOf = ({ settings, streams }) => JSON.stringify([settings, streams]);

/**
 * Copies of the streams and settings, made by themselves after every change. A share on
 * another computer can hang, so nothing else ever waits for the folder.
 */
export class Backups {
  /** Why the last backup failed, for the web page. */
  problem = '';

  #busy = Promise.resolve();
  #saved = '';
  #savedAt = 0;

  constructor(manager) {
    this.manager = manager;
  }

  start() {
    const check = async () => {
      // Mostly without looking at the folder, so its disk can sleep while nothing changes. Once a
      // day it does, because the last backup is out of sight when a share was connected after it.
      const isSaved = contentOf(makeBackup(this.manager.config)) === this.#saved && Date.now() - this.#savedAt < LOOK_AGAIN_MS;
      if (isSaved && !this.problem) return;
      await this.save().catch(err => this.manager.log.warn(err.message));
    };
    setTimeout(check, FIRST_CHECK_MS);
    setInterval(check, CHECK_MS);
  }

  /** One thing at a time, so a folder that hangs cannot use up more than one of Node's few file threads. */
  #inTurn(task) {
    const result = this.#busy.then(async () => {
      const isChosen = await stat(CHOSEN_FOLDER).then(() => true, err => {
        if (err.code === 'ENOENT') return false;
        throw err;
      });
      const folder = isChosen ? CHOSEN_FOLDER : OWN_FOLDER;
      if (!isChosen) await mkdir(folder, { recursive: true });
      return task(folder);
    });
    this.#busy = result.catch(() => {});
    return withTimeout(result, WAIT_MS, 'it does not answer').catch(err => {
      if (err instanceof BadRequest) throw err;
      const reason = /^E(ACCES|PERM|ROFS)$/.test(err.code) ? 'web2rtsp is not allowed to use it' : err.message;
      throw new BadRequest(`The backup folder has a problem: ${reason}`);
    });
  }

  /** Newest first. */
  async #names(folder) {
    return (await readdir(folder)).filter(name => NAME.test(name)).sort().reverse();
  }

  async #read(folder, name) {
    return JSON.parse(await readFile(path.join(folder, name), 'utf8'));
  }

  list() {
    return this.#inTurn(async folder => {
      const items = [];
      for (const name of await this.#names(folder)) {
        const { savedAt, streams } = await this.#read(folder, name).catch(() => ({}));
        if (Array.isArray(streams)) items.push({ name, savedAt, streams: streams.map(stream => ({ id: stream.id, name: stream.name })) });
      }
      return { folder, keep: KEEP, items };
    });
  }

  /** Save a backup, unless the newest one is the same. Returns whether it did. */
  async save() {
    try {
      const isNew = await this.#inTurn(folder => this.#write(folder));
      this.problem = '';
      return isNew;
    } catch (err) {
      this.problem = err.message;
      throw err;
    }
  }

  async #write(folder) {
    const backup = makeBackup(this.manager.config);
    const content = contentOf(backup);
    // A new installation, which must not push out the backups of the old one.
    if (!backup.streams.length) return false;
    const [newest] = await this.#names(folder);
    const last = newest && await this.#read(folder, newest).catch(() => null);
    const isNew = !last || contentOf(last) !== content;
    if (isNew) {
      const temp = path.join(folder, 'web2rtsp.tmp');
      // The group may read it too, because people fetch backups over the network.
      await writeFile(temp, JSON.stringify(backup, null, 2), { mode: 0o640 });
      await rename(temp, path.join(folder, backupName(backup.savedAt)));
      for (const name of (await this.#names(folder)).slice(KEEP)) await rm(path.join(folder, name), { force: true });
    }
    this.#saved = content;
    this.#savedAt = Date.now();
    return isNew;
  }

  /** Keep what there is now in the app's own folder, because the chosen one does not work. */
  async #saveAside() {
    await mkdir(OWN_FOLDER, { recursive: true });
    await this.#write(OWN_FOLDER);
    return OWN_FOLDER;
  }

  /**
   * Go back to a backup from the folder or from a file. What there is now is saved first, so
   * this can be undone. Returns the folder for that when it was not the usual one.
   */
  async restore({ name, backup }) {
    if (name !== undefined && !NAME.test(name)) throw new BadRequest('That backup does not exist');
    const unreadable = () => { throw new BadRequest('That backup cannot be read. Choose another one.'); };
    const wanted = cleanBackup(name ? await this.#inTurn(folder => this.#read(folder, name).catch(unreadable)) : backup);
    const hasStreams = this.manager.config.streams.length > 0;
    const savedAside = hasStreams ? await this.save().then(() => null, () => this.#saveAside()) : null;
    await this.manager.restore(wanted);
    return savedAside;
  }
}
