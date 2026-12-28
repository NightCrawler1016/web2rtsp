import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { addSpeaker } from './audio.js';
import { isControl, isOptional, isPreparation, sameStart, stepsFrom } from './clicks.js';
import { looksLikeFeed } from './feeds.js';
import {
  describePoint, elementAt, fillFrame, findVideo, keepVideo, playVideo, pressPlay, reportClicks, scrollPlace, selectorFor, steerVideo, tidyPage,
  unfillFrame, videoMessage, videoState,
} from './pagescripts.js';
import { capture, sleep, start, stop, withTimeout } from './process.js';

const CHROMIUM = fileURLToPath(new URL('./chromium.sh', import.meta.url));
const TICK_MS = 2000;
const MAX_REST_MS = 30_000;
const FORGET_MS = 600_000;
const STALL_MS = 45_000;
const MAX_STALL_MS = 600_000;
const RETRY_MS = 30_000;
const RETRY_LATER_MS = 180_000;
const NUDGE_MS = 45_000;
const BANNER_WINDOW_MS = 60_000;
const PRESS_WAIT_MS = 6000;
const PLACE_WAIT_MS = 8000;
// Longer than it takes to try the play buttons and then the video itself.
const VIDEO_WAIT_MS = 30_000;
const NO_VIDEO = 'The saved clicks did not bring the video back';
const NO_PLACE = 'The saved clicks did not lead to the same place again';
const MAX_FEEDS = 30;
const FRAME_PATH = ' >>> ';

const displays = new Set();
/** The address without what a page may change in it while it is open. */
const pageOf = url => {
  const { origin, pathname } = new URL(url);
  return origin + pathname;
};
const siteOf = url => URL.parse(url)?.hostname.split('.').slice(-2).join('.');
/** Pages can hang, so nothing may wait long for one. Gives null when it takes too long or fails. */
const soon = task => withTimeout(task, 4000, 'timeout').catch(() => null);
/** Adverts come and go in frames. Asking one that is gone throws at once, which soon() cannot catch. */
function* framesOf(page) {
  for (const frame of page.frames()) if (!frame.detached) yield frame;
}
const loadFailure = err => `The page did not load: ${err.message.replace(/ at http.*/s, '')}`;

// Chromium's own sandbox needs user namespaces, which Docker blocks by default.
const sandboxWorks = capture('unshare', ['-U', 'true']).then(() => true, () => false);

/**
 * One Chromium on its own virtual screen, with its own saved profile. Loads the
 * stream's pages, keeps them alive and can be driven over VNC by the user.
 */
export class BrowserSession {
  users = 0;
  controllers = 0;
  dead = false;
  feeds = new Map();
  speaker = null;

  #tabs = [];
  #ours = new WeakSet(); // also has the pages that are still loading
  #active = 0;
  #shownAt = 0;
  #forgotAt = Date.now();
  #busy = Promise.resolve();
  #screen;
  #windows;
  #browser;
  #timer;
  #fail;
  #loading = null;
  #savedCookies = '';
  #closing;

  constructor(cfg, dir, log) {
    this.cfg = cfg;
    this.dir = dir;
    this.log = log;
    this.cookieFile = path.join(dir, 'cookies.json');
    this.vncSocket = `/tmp/web2rtsp/${cfg.id}.vnc`;
    /** Rejects when the browser is lost and the session must be replaced. */
    this.gone = new Promise((_, reject) => { this.#fail = reject; });
    this.gone.catch(() => { this.dead = true; });
  }

  /** The signal ends a start that is not wanted any more. */
  static async open(cfg, dir, log, signal) {
    const session = new BrowserSession(cfg, dir, log);
    try {
      await session.#launch(signal);
      return session;
    } catch (err) {
      await session.close();
      throw err;
    }
  }

  async #launch(signal) {
    signal.throwIfAborted();
    const { width, height } = this.cfg;
    for (this.display = 10; displays.has(this.display); this.display += 1);
    displays.add(this.display);
    const env = { DISPLAY: `:${this.display}` };

    this.#screen = start('Xvnc', [
      `:${this.display}`, '-geometry', `${width}x${height}`, '-depth', '24', '-s', '0', '-nolisten', 'tcp',
      '-SecurityTypes', 'None', '-AlwaysShared', '-rfbport', '-1', '-rfbunixpath', this.vncSocket, '-rfbunixmode', '0600',
    ]);
    this.#screen.exited.then(({ tail }) => this.#fail(new Error(`The virtual screen stopped. ${tail}`)));
    const socket = `/tmp/.X11-unix/X${this.display}`;
    for (let tries = 0; tries < 100 && !existsSync(socket) && !this.dead; tries += 1) await sleep(50);
    if (!existsSync(socket)) throw new Error('The virtual screen did not start');
    this.#windows = start('matchbox-window-manager', ['-use_titlebar', 'no'], { env });

    if (this.cfg.audio !== 'off') this.speaker = await addSpeaker(this.cfg.id, () => this.#fail(new Error('The sound service stopped')));

    const profile = path.join(this.dir, 'profile');
    mkdirSync(profile, { recursive: true });
    // Left behind when the container is stopped hard. Chromium then believes
    // another computer is using the profile and refuses to start.
    for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) rmSync(path.join(profile, name), { force: true });
    // Every start puts 4 MB here, and a browser that is closed within seconds leaves them.
    rmSync(path.join(profile, 'BrowserMetrics'), { recursive: true, force: true });

    signal.throwIfAborted();
    // Only for the start. Later there are sign-ins to save, so close() ends the browser.
    const starting = new AbortController();
    const giveUp = () => starting.abort();
    signal.addEventListener('abort', giveUp);
    const launching = puppeteer.launch({
      executablePath: CHROMIUM,
      userDataDir: profile,
      headless: false,
      pipe: true,
      defaultViewport: null,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      signal: starting.signal,
      waitForInitialPage: false, // or it waits 30 seconds for the page of a browser that the signal has ended
      env: { ...process.env, ...env, ...this.speaker?.env },
      // The first adds a notice bar to the picture, the second lets every page open pop-ups.
      ignoreDefaultArgs: ['--enable-automation', '--disable-popup-blocking'],
      args: [
        '--kiosk', '--window-position=0,0', `--window-size=${width},${height}`,
        '--autoplay-policy=no-user-gesture-required', '--hide-crash-restore-bubble', '--disable-session-crashed-bubble', '--hide-scrollbars',
        '--disable-dev-shm-usage', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
        '--disable-background-timer-throttling', '--enable-unsafe-swiftshader',
        // Going back then loads the page again, so it is known what was clicked on it.
        '--disable-features=BackForwardCache',
        ...(this.speaker ? [] : ['--mute-audio']),
        ...(await sandboxWorks ? [] : ['--no-sandbox', '--test-type']),
      ],
    });
    try {
      const browser = await launching;
      await browser.waitForTarget(target => target.type() === 'page', { signal: starting.signal }).catch(async err => {
        await browser.close(); // until it is gone, no other may use the profile
        throw err;
      });
      this.#browser = browser;
    } catch (err) {
      signal.throwIfAborted();
      throw err;
    } finally {
      signal.removeEventListener('abort', giveUp);
    }
    this.#browser.on('disconnected', () => this.#fail(new Error('The browser closed unexpectedly')));
    this.#browser.on('targetcreated', target => this.#onTarget(target));
    await this.#restoreCookies();

    // Not awaited: a slow site must not hold up stopping or editing the stream.
    const [first] = await this.#browser.pages();
    this.loaded = this.#exclusive(async () => {
      this.#tabs.push(await this.#openTab(this.cfg.pages[0], first));
      this.#shownAt = Date.now();
    }).catch(err => this.log.warn(err.message));
    let ticking = false;
    this.#timer = setInterval(async () => {
      if (ticking) return;
      ticking = true;
      await this.#exclusive(() => this.#tick()).catch(err => this.dead || this.log.warn(err.message));
      ticking = false;
    }, TICK_MS);
  }

  /** When a page of this stream was loaded last. */
  get loadedAt() { return Math.max(0, ...this.#tabs.map(tab => tab.loadedAt)); }

  /** Why there is nothing to see, when the site did not answer. A page that only takes too long does show something. */
  get loadError() {
    const tab = this.#tab;
    // An aborted one is a download, such as a feed whose address was entered. That can be used without the page.
    return tab?.error && !tab.error.includes('ERR_ABORTED') && !tab.page.url().startsWith('http') ? tab.error : null;
  }

  close() { return this.#closing ??= this.#shutDown(); }

  async #shutDown() {
    clearInterval(this.#timer);
    this.dead = true;
    if (this.#browser?.connected) {
      await withTimeout(this.#saveCookies(), 5000, 'timeout').catch(() => {});
      await withTimeout(this.#browser.close(), 8000, 'timeout').catch(() => this.#browser.process()?.kill('SIGKILL'));
    }
    await this.speaker?.remove();
    await stop(this.#windows, 1000);
    await stop(this.#screen, 2000);
    displays.delete(this.display);
    rmSync(this.vncSocket, { force: true });
  }

  /** Run one thing at a time, so a reload and a user command cannot overlap. */
  #exclusive(task) {
    const result = this.#busy.then(() => (this.dead ? undefined : task()));
    this.#busy = result.catch(() => {});
    return result;
  }

  // ---- Cookies ----------------------------------------------------------

  // Chromium keeps cookies that have an expiry date in the profile but drops
  // "session" cookies when it closes, which would sign the user out of some
  // sites on every restart. Those are saved here, next to imported cookies.
  async #restoreCookies() {
    if (!existsSync(this.cookieFile)) return;
    const cookies = JSON.parse(readFileSync(this.cookieFile, 'utf8'));
    for (const cookie of cookies) {
      await this.#browser.setCookie(cookie).catch(err => this.log.warn(`Cookie ${cookie.name} was refused: ${err.message}`));
    }
  }

  async #saveCookies() {
    const session = (await this.#browser.cookies()).filter(cookie => cookie.session);
    const json = JSON.stringify(session);
    if (json === this.#savedCookies) return;
    writeFileSync(this.cookieFile, json, { mode: 0o600 });
    this.#savedCookies = json;
  }

  async cookiesFor(url) {
    const { hostname } = new URL(url);
    return (await this.#browser.cookies()).filter(({ domain }) => {
      const bare = domain.replace(/^\./, '');
      return hostname === bare || hostname.endsWith(`.${bare}`) || bare.endsWith(hostname.split('.').slice(-2).join('.'));
    });
  }

  // ---- Tabs -------------------------------------------------------------

  async #openTab(entry, page) {
    const tab = {
      entry, page: page ?? await this.#browser.newPage({ background: true }),
      error: null, refused: null, dueAt: Infinity, hung: 0, nudgedAt: Date.now(), tidiedAt: null, playPresses: 0, pressedAt: 0, missing: false,
      video: null, played: entry.video, time: -1, stallLimit: STALL_MS,
      playsIn: null, // the frame of the main video, also when that is gone
      state: null, isPaused: false, rests: false, growths: 0, // see get video()
      tendAt: 0, // not before this time
      // What the user did since the page loaded, on top of what was repeated for them.
      start: entry.url, atHome: true, clicks: [], repeated: [], movedFrom: null,
      repeating: !entry.clicks.every(isPreparation), // whether it is on its way to what the user opened
      filled: null, // the selector of what fills the picture, or '' for the main video
      // The picture last moved, and the page was last hidden.
      loadedAt: Date.now(), movedAt: Date.now(), leftAt: Date.now(),
    };
    this.#ours.add(tab.page);
    tab.page.on('dialog', dialog => {
      if (!this.controllers) (dialog.type() === 'confirm' ? dialog.dismiss() : dialog.accept()).catch(() => {});
    });
    for (const event of ['error', 'close']) {
      tab.page.on(event, () => {
        tab.error = 'The page crashed or closed itself';
        tab.dueAt = Date.now();
      });
    }
    // Without the right click, the feeds are those of something else.
    tab.page.on('response', res => { if (!tab.repeating && tab.refused !== NO_PLACE) this.#noteFeed(res); });
    // Also for pages that refresh themselves, which dashboards often do.
    tab.page.on('domcontentloaded', () => {
      const url = tab.page.url();
      if (url.startsWith('chrome-error:')) return;
      this.#applyZoom(tab);
      // The user, the page or Chromium itself may get a failed page to load after all.
      const failed = tab.error ?? tab.refused;
      if (failed) {
        Object.assign(tab, { error: null, refused: null, loadedAt: Date.now(), movedAt: Date.now(), tidiedAt: null, dueAt: this.#nextReload() });
      }
      const atHome = [tab.entry.url, tab.landedAt ?? url].some(home => pageOf(home) === pageOf(url));
      const isReload = tab.landedAt && (failed || Date.now() - tab.loadedAt > STALL_MS);
      // Not started yet, because an address can have a one-time code of a sign-in in it at first.
      Object.assign(tab, { start: null, atHome, clicks: [], repeated: [], movedFrom: null, filled: null, isPaused: false });
      if (isReload && !this.controllers) this.#checkClicks(tab);
    });
    // Requests answered by a service worker are otherwise invisible to feed detection.
    await tab.page.setBypassServiceWorker(true);
    await tab.page.exposeFunction('web2rtspClick', click => this.#noteClick(tab, click));
    await tab.page.evaluateOnNewDocument(`(${reportClicks})(${describePoint})`);
    try {
      const res = await tab.page.goto(entry.url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      if (res?.status() >= 400) tab.refused = `${new URL(entry.url).hostname} answered with error ${res.status()}`;
      if (res?.status() >= 400) tab.dueAt = Date.now() + (res.status() >= 500 ? RETRY_MS : RETRY_LATER_MS);
      else if (entry.clicks.length) await this.#repeatClicks(tab);
    } catch (err) {
      tab.error = loadFailure(err);
      tab.dueAt = Date.now() + RETRY_MS;
    }
    if ((tab.error ?? tab.refused) && !this.dead) this.log.warn(tab.error ?? tab.refused);
    tab.loadedAt = tab.movedAt = tab.leftAt = Date.now();
    tab.landedAt = tab.page.url();
    tab.repeating = false;
    this.#settle(tab, entry);
    tab.dueAt = Math.min(tab.dueAt, this.#nextReload());
    return tab;
  }

  /** Do on a fresh page what the user once clicked there, such as a camera on a map. */
  async #repeatClicks(tab) {
    const { page, entry } = tab;
    // Hidden tabs do not draw, and maps then ignore clicks.
    await soon(page.emulateFocusedPage(true));
    let missed = false; // whether the last click that matters was left out
    for (const click of entry.clicks) {
      const { x, y, what, on, filled } = click;
      const isLast = click === entry.clicks.at(-1);
      await page.waitForNetworkIdle({ idleTime: 1000, concurrency: 2, timeout: 15_000 }).catch(() => {});
      await this.#tidy(tab);
      let seen;
      const isThere = async () => {
        if (filled !== (tab.filled ?? '')) {
          await this.#unframe(tab);
          if (filled) await this.#fill(tab, filled);
        }
        await soon(page.evaluate(scrollPlace, click));
        await soon(page.mouse.move(x, y));
        seen = await soon(page.evaluate(describePoint, x, y));
        return seen?.what === what;
      };
      const found = await this.#waitFor(isThere, PLACE_WAIT_MS);
      if (this.dead) return;
      if (!found) this.log.info(`Left out a saved click, because there is no "${what}" in that place now`);
      if (found || !isOptional(click)) missed = !found;
      if (isLast && missed) tab.refused = NO_PLACE;
      // Feeds from before the click that opens the camera belong to something else on the page.
      const rest = entry.clicks.slice(entry.clicks.indexOf(click) + 1);
      tab.repeating = missed || !rest.every(isPreparation);
      // A switch that the site remembered is already as the user wanted it.
      if (found && seen.on === on) await soon(page.mouse.click(x, y, { delay: 50 }));
    }
    if (tab.filled) await this.#unframe(tab);
    if (entry.video) {
      tab.movedAt = Date.now();
      const plays = async () => {
        await this.#watchVideo(tab);
        return tab.video && tab.time > 0;
      };
      if (!await this.#waitFor(plays, VIDEO_WAIT_MS)) tab.refused ??= NO_VIDEO;
    } else {
      await sleep(2000);
    }
    if (tab.refused) tab.dueAt = Date.now() + RETRY_LATER_MS;
    await soon(page.emulateFocusedPage(false));
  }

  /** The page now shows what the saved address and clicks lead to. */
  #settle(tab, { url: start, clicks }) {
    const url = tab.landedAt;
    Object.assign(tab, { start, atHome: true, clicks: [], repeated: clicks.map(click => ({ ...click, from: url, url })), movedFrom: null });
  }

  /** Load a page again when it lost its saved clicks. What it shows and plays until then is something else. */
  #checkClicks(tab) {
    if (tab.repeated.length >= tab.entry.clicks.length) return;
    Object.assign(tab, { refused: NO_PLACE, dueAt: Date.now() });
    this.feeds.clear();
  }

  async #waitFor(test, ms) {
    for (const until = Date.now() + ms; !this.dead; await sleep(500)) {
      if (await test()) return true;
      if (Date.now() > until) return false;
    }
    return false;
  }

  #nextReload(from = Date.now()) { return this.cfg.reloadMinutes ? from + this.cfg.reloadMinutes * 60_000 : Infinity; }

  async #applyZoom(tab) {
    await soon(tab.page.evaluate(zoom => { document.documentElement.style.zoom = zoom === 100 ? '' : `${zoom}%`; }, this.cfg.zoom));
  }

  /**
   * Load a page of the stream, for the first time or again, in a hidden tab.
   * This can take long, so everything else goes on meanwhile. Returns what
   * went wrong, if anything.
   */
  async #load(index, { asked = false } = {}) {
    const entry = this.cfg.pages[index];
    // Someone asking for it in the live browser wants to start clean.
    const tab = await this.#openTab(asked ? { ...entry, clicks: [], video: false } : entry);
    if (!tab.error) await sleep(2500);
    return this.#exclusive(() => this.#place(index, tab, asked));
  }

  // The switch comes once the picture is filled, so a reload never shows up in a recording.
  async #place(index, tab, asked) {
    const old = this.#tabs[index];
    const problem = tab.error ?? tab.refused;
    // Someone may have taken over the browser, or chosen another address, in the meantime.
    const entry = this.cfg.pages[index];
    const unwanted = asked ? tab.entry.url !== entry.url : this.controllers || !sameStart(tab.entry, entry);
    const worse = tab.error || (tab.refused && !old?.error && !old?.refused);
    if (old && (unwanted || worse)) {
      // The old picture may stand still by now, and would otherwise ask for a reload again at once.
      if (!unwanted) Object.assign(old, { dueAt: tab.dueAt, movedAt: Date.now() });
      await soon(tab.page.close());
      return problem;
    }
    tab.entry = entry;
    // Someone asked for a clean page, but left before it came.
    if (asked && !this.controllers) this.#checkClicks(tab);
    // A video that has played before is expected to come back.
    if (old) Object.assign(tab, { played: old.played || tab.played, stallLimit: old.stallLimit });
    // Whatever goes wrong here, this page and the old one must not stay open unseen. They would play on for days.
    if (!tab.error) await this.#tend(tab).catch(err => this.log.warn(err.message));
    this.#tabs[index] = tab;
    if (index === this.#active) await soon(tab.page.bringToFront());
    if (old) await soon(old.page.close());
    if (old && !problem) this.log.info('Reloaded the page');
    return problem;
  }

  async #onTarget(target) {
    if (target.type() !== 'page' || !target.opener()) return;
    // A window the user opened, such as a "sign in with..." box, is left alone.
    if (this.controllers) return;
    const page = await target.page().catch(() => null);
    await page?.close().catch(() => {});
    this.log.info(`Closed a pop-up from ${URL.parse(target.url())?.hostname || 'the page'}`);
  }

  async #closeExtraWindows() {
    for (const page of await this.#browser.pages()) if (!this.#ours.has(page)) await page.close().catch(() => {});
  }

  #noteFeed(res) {
    const type = looksLikeFeed(res.url(), res.headers()['content-type']);
    if (!type || res.status() >= 400) return;
    // Low-latency players ask for "the next part" with these, a new address every time.
    const url = res.url().replace(/(?<=[?&])_HLS_\w+=[^&]*&?/g, '').replace(/[?&]$/, '');
    this.feeds.delete(url); // so that the ones in use stay at the end
    this.feeds.set(url, { url, type, headers: res.request().headers() });
    if (this.feeds.size > MAX_FEEDS) this.feeds.delete(this.feeds.keys().next().value);
  }

  // ---- Keeping pages alive ----------------------------------------------

  async #tick() {
    await this.#saveCookies().catch(() => {});
    if (Date.now() - this.#forgotAt > FORGET_MS) {
      this.#forgotAt = Date.now();
      for (const { page } of this.#tabs) await this.#forgetLoads(page);
    }
    // Hands off while someone is using the page.
    if (this.controllers || !this.#tabs.length) return;

    if (this.#tabs.length > 1 && Date.now() - this.#shownAt >= this.cfg.rotateSeconds * 1000) await this.#showNext();
    if (!this.#loading) {
      const next = this.#tabs.length < this.cfg.pages.length ? this.#tabs.length : this.#tabs.findIndex(tab => Date.now() >= tab.dueAt);
      if (next >= 0) {
        this.#loading = this.#load(next)
          .catch(err => this.dead || this.log.warn(err.message))
          .finally(() => { this.#loading = null; });
      }
    }
    const tab = this.#tab;
    if (tab.error || !await this.#responds(tab) || Date.now() < tab.tendAt) return;
    const began = Date.now();
    await this.#tend(tab);
    // Some pages grow for days, and looking through them then takes seconds of work. A new page is still changing.
    if (began - tab.loadedAt > BANNER_WINDOW_MS) tab.tendAt = Date.now() + Math.min(5 * (Date.now() - began), MAX_REST_MS);
  }

  /**
   * Puppeteer has Chromium record what a page loads: the last 200 MB, and a note of every request for
   * as long as the page is open. Turning that off and on makes it forget them, or they fill the memory
   * within days.
   */
  async #forgetLoads(page) {
    const clients = new Set([...page.frames(), ...page.workers()].map(({ client }) => client));
    await soon(Promise.all([...clients].flatMap(client => [
      client.send('Network.disable'),
      client.send('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }),
    ])));
    await soon(page.setBypassServiceWorker(true)); // was turned off with it
  }

  async #tend(tab) {
    await this.#tidy(tab);
    await this.#watchVideo(tab);
    await this.#frame(tab);
  }

  async #showNext() {
    for (let step = 1; step < this.#tabs.length; step += 1) {
      const index = (this.#active + step) % this.#tabs.length;
      const tab = this.#tabs[index];
      if (tab.error || !await this.#responds(tab)) continue;
      // The time it was hidden does not count as frozen.
      tab.movedAt += Date.now() - tab.leftAt;
      tab.leftAt = Date.now();
      await this.#tend(tab);
      await this.#show(index);
      return;
    }
    this.#shownAt = Date.now();
  }

  async #show(index) {
    this.#tab.leftAt = Date.now();
    this.#active = index;
    this.#shownAt = Date.now();
    await soon(this.#tab.page.bringToFront());
  }

  /** Whether the page still answers. One that has not for a while is replaced. */
  async #responds(tab) {
    // The player of another site is a program of its own, which can hang while the page around it goes on.
    const frames = [tab.page.mainFrame(), tab.playsIn].filter(frame => frame && !frame.detached);
    try {
      await withTimeout(Promise.all(frames.map(frame => frame.evaluate('1'))), 10_000, 'timeout');
    } catch (err) {
      if (err.message === 'timeout') {
        tab.hung += 1;
        if (tab.hung < 3) return false;
        tab.hung = 0;
        if (this.cfg.pages.length === 1) this.#fail(new Error('The page stopped responding'));
        else this.log.warn(`${new URL(tab.entry.url).hostname} stopped responding, reloading the page`);
        tab.dueAt = Date.now();
        return false;
      }
    }
    tab.hung = 0;
    return true;
  }

  async #tidy(tab) {
    const now = Date.now();
    const nudge = this.cfg.keepAlive && now - tab.nudgedAt > NUDGE_MS;
    if (nudge) tab.nudgedAt = now;
    tab.tidiedAt ??= now;
    const options = {
      banners: now - tab.tidiedAt < BANNER_WINDOW_MS ? this.cfg.cookieBanners : 'leave',
      prompts: this.cfg.keepAlive,
      nudge,
      // A hacked page could forward to a "let this app into your account?" page. Never agree to anything there.
      home: siteOf(tab.page.url()) === siteOf(tab.entry.url),
    };
    for (const frame of framesOf(tab.page)) {
      const clicked = await soon(frame.evaluate(tidyPage, options));
      if (clicked) this.log.info(clicked);
    }
  }

  /** The main video of the page. With `start`, the main one of every frame starts to play. */
  async #findMainVideo(tab, { start = false } = {}) {
    let best = null;
    let resting = false; // whether any of them waits for a start
    for (const frame of framesOf(tab.page)) {
      const element = (await soon(frame.evaluateHandle(findVideo)))?.asElement();
      if (element && start) await soon(element.evaluate(playVideo));
      const state = element && await soon(element.evaluate(videoState));
      if (!state) continue;
      resting ||= state.paused;
      const score = state.area * (state.useless ? 0.001 : 1);
      if (best && score <= best.score) {
        await soon(element.dispose());
        continue;
      }
      await soon(best?.element.dispose());
      best = { element, frame, state, score };
    }
    return best && { ...best, resting };
  }

  /** Press play buttons. Returns false once that is no use, or when there are none. */
  async #pressPlay(tab) {
    if (Date.now() - tab.pressedAt < PRESS_WAIT_MS) return true;
    if (tab.playPresses >= 3) return false;
    let pressed = false;
    for (const frame of framesOf(tab.page)) pressed = await soon(frame.evaluate(pressPlay)) || pressed;
    if (pressed) Object.assign(tab, { playPresses: tab.playPresses + 1, pressedAt: Date.now() });
    return pressed;
  }

  /** Keep the main video playing, and reload the page when it freezes. */
  async #watchVideo(tab) {
    const fills = this.cfg.view === 'video' && !tab.entry.selector;
    tab.rests = Boolean(await soon(tab.video?.element.evaluate(keepVideo, this.cfg.ending, tab.isPaused)));
    let state = await soon(tab.video?.element.evaluate(videoState));
    // At its end, or because the user paused it, it stands still on purpose. Not when the site has taken it away.
    if (tab.rests && state?.length) {
      Object.assign(tab, { state, movedAt: Date.now() });
      return;
    }
    if (!state?.connected || state.paused) {
      let found = await this.#findMainVideo(tab);
      // The player's own button comes first. Some players only fetch their video when it is
      // pressed, and get stuck when the video is started without them.
      const pressed = (!found || found.state.paused) && await this.#pressPlay(tab);
      if (found?.resting && !pressed) {
        await soon(found.element.dispose());
        found = await this.#findMainVideo(tab, { start: true });
      }
      // Another video than the one that fills the picture now.
      if (fills && found && tab.video && !await soon(found.element.evaluate(el => el.matches(':popover-open')))) await this.#unframe(tab);
      await soon(tab.video?.element.dispose());
      tab.video = found;
      if (found) tab.playsIn = found.frame;
      state = found?.state;
    }
    const before = tab.state;
    // What is there of a live video often gets longer all the time. After an advert that happens once.
    if (!before || !state || state.time < before.time) tab.growths = 0;
    else if (before.length && state.length > before.length + 1) tab.growths += 1;
    tab.state = state;
    // Sites swap the video for a message when it breaks. That is no better than a frozen one.
    const lost = !state && tab.played && fills;
    if (!state && !lost) return;

    const now = Date.now();
    if (state && state.time !== tab.time) {
      if (tab.time >= 0 && state.time > 0) {
        Object.assign(tab, { played: true, playPresses: 0 });
        if (tab.refused === NO_VIDEO) Object.assign(tab, { refused: null, dueAt: this.#nextReload(tab.loadedAt) });
      }
      if (tab.played && now - tab.loadedAt > STALL_MS) tab.stallLimit = STALL_MS;
      tab.time = state.time;
      tab.movedAt = now;
      return;
    }
    // A clip that never played may just be decoration on a dashboard, so only
    // the "fill with the video" view treats that as a fault.
    if (!tab.played && this.cfg.view !== 'video') return;
    if (now - tab.movedAt < tab.stallLimit) return;
    const reason = tab.playsIn && !tab.playsIn.detached && await soon(tab.playsIn.evaluate(videoMessage));
    this.log.warn(`The video has ${lost ? 'been gone' : 'not moved'} for ${Math.round((now - tab.movedAt) / 1000)} seconds, reloading the page${reason ? `. It says: ${reason}` : ''}`);
    tab.stallLimit = Math.min(tab.stallLimit * 2, MAX_STALL_MS);
    tab.dueAt = now;
  }

  // ---- What fills the picture -------------------------------------------

  /** Make the chosen element, or the main video, fill the picture. Safe to repeat. */
  async #frame(tab) {
    if (this.cfg.view !== 'page') await this.#fill(tab, tab.entry.selector);
  }

  async #fill(tab, selector) {
    const target = selector ? await this.#resolve(tab.page, selector) : tab.video;
    if (selector && !target !== tab.missing) {
      tab.missing = !target;
      if (tab.missing) this.log.warn('The chosen part of the page was not found, showing the whole page');
    }
    if (!target) return;
    await soon(target.element.evaluate(fillFrame));
    tab.filled = selector;
    // Every handle keeps some of the page's memory until it is given back.
    if (selector) await soon(target.element.dispose());
    for (let { frame } = target; frame.parentFrame(); frame = frame.parentFrame()) {
      const holder = await soon(frame.frameElement());
      await soon(holder?.evaluate(fillFrame));
      await soon(holder?.dispose());
    }
  }

  async #unframe(tab) {
    for (const frame of framesOf(tab.page)) await soon(frame.evaluate(unfillFrame));
    tab.filled = null;
  }

  /** Follow a selector such as "iframe#player >>> video" through nested frames. */
  async #resolve(page, selector) {
    let frame = page.mainFrame();
    let element = null;
    for (const part of selector.split(FRAME_PATH)) {
      if (element) {
        frame = await soon(element.contentFrame());
        await soon(element.dispose());
      }
      element = await soon(frame?.$(part));
      if (!element) return null;
    }
    return { element, frame };
  }

  // ---- Used by the control page -----------------------------------------

  get #tab() { return this.#tabs[this.#active]; }

  status() {
    const tab = this.#tab;
    return {
      url: tab?.error ? tab.entry.url : tab?.page.url(), pageIndex: this.#active, pageCount: this.cfg.pages.length,
      view: this.cfg.view, selector: tab?.entry.selector ?? '', missing: Boolean(tab?.entry.selector && tab.missing), error: tab?.error ?? null,
      // What the user clicked and could be repeated, and whether the page is still where it was opened.
      settled: tab?.page.url() === tab?.landedAt,
      clicks: this.#tabs.flatMap((each, page) => (each.atHome && each.clicks.length ? this.#steps(each).clicks : [])
        .map(({ x, y, what, on, picture, at }) => ({ page, x, y, what, on, picture, age: at && Date.now() - at }))),
      start: tab?.atHome && tab.clicks.length ? this.#steps(tab).url : tab?.entry.url,
    };
  }

  /** What to save so that the page gets to where the user has it now. */
  #steps(tab) { return stepsFrom(tab.start, [...tab.repeated, ...tab.clicks]); }

  /** The user clicked on a page, or began to move something on it when `click` is null. */
  async #noteClick(tab, click) {
    if (!this.controllers || tab.repeating) return;
    // Taken from here and not from the page, which could name any other site.
    const url = tab.page.url();
    // A double click zooms most maps. On a button it is just two clicks.
    if (!click || (click.double && !isControl(click))) {
      tab.movedFrom ??= url;
      return;
    }
    // Nothing but the player is in view then, and keeping that going is the server's own job.
    if (tab.filled === '') return;
    tab.start ??= tab.movedFrom ?? url;
    const entry = { ...click, url, from: tab.movedFrom ?? url, filled: tab.filled ?? '', at: Date.now() };
    tab.movedFrom = null;
    tab.clicks.push(entry);
    if (!click.framed) return;
    // What the page around the frame knows. The frame itself may be gone by now, such as a cookie question.
    const ratio = await soon(tab.page.evaluate('devicePixelRatio')) ?? 1;
    const [x, y] = [entry.x / ratio, entry.y / ratio];
    const around = await soon(tab.page.evaluate(describePoint, x, y));
    Object.assign(entry, { x, y, what: 'iframe', on: null, scroll: around?.scroll ?? [0, 0, 0] });
  }

  /**
   * The pages of the stream, with what the user clicked on them, ready to save. `choices` says
   * for each click in `status()` whether to keep it, and which picture shows it. Gives null
   * when there are more clicks by now, because a slow page can report one late.
   */
  pagesWithClicks(choices) {
    return this.#exclusive(async () => {
      const pages = [];
      const left = [...choices];
      for (const [index, entry] of this.cfg.pages.entries()) {
        const tab = this.#tabs[index];
        if (!tab?.atHome || !tab.clicks.length) {
          pages.push(entry);
          continue;
        }
        const main = await this.#findMainVideo(tab);
        await soon(main?.element.dispose());
        const { url, clicks } = this.#steps(tab);
        const chosen = left.splice(0, clicks.length);
        if (chosen.length < clicks.length) return null;
        const kept = clicks.map((click, i) => ({ ...click, picture: chosen[i].picture || click.picture })).filter((_, i) => chosen[i].keep);
        // What was left out still shows, so the page has to load again.
        if (kept.length < clicks.length) tab.refused = NO_PLACE;
        // The video is not expected back without the click that opened it.
        const opener = clicks.findLastIndex(click => !isPreparation(click));
        const opens = (chosen[opener] ?? chosen.at(-1)).keep;
        pages.push({ ...entry, url: kept.length ? url : entry.url, clicks: kept, video: opens && main?.state.time > 0 });
      }
      return pages;
    });
  }

  beginControl() { this.controllers += 1; }

  async endControl() {
    this.controllers -= 1;
    if (this.controllers || this.dead) return;
    await this.#exclusive(async () => {
      await this.#closeExtraWindows();
      if (!this.#tab) return;
      this.#tab.movedAt = Date.now();
      for (const tab of this.#tabs) {
        // Signing in often ends on another page, or on the same one without the saved clicks.
        // Go back to the one being streamed.
        if (tab.page.url() !== tab.landedAt) tab.dueAt = Date.now();
        this.#checkClicks(tab);
        // Paused before, and started in the live browser.
        const state = tab.isPaused && await soon(tab.video?.element.evaluate(videoState));
        if (state && !state.paused) tab.isPaused = false;
      }
    });
  }

  goto(url) {
    return this.#exclusive(async () => {
      this.#tab.video = null;
      await this.#tab.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(err => { throw new Error(loadFailure(err)); });
    });
  }

  back() { return this.#exclusive(() => this.#tab.page.goBack({ waitUntil: 'domcontentloaded', timeout: 20_000 })); }

  async reload() {
    const problem = await this.#load(this.#active, { asked: true });
    if (problem) throw new Error(problem);
  }

  async showPage(index) {
    if (!this.cfg.pages[index]) throw new Error('That page is not part of this stream');
    // The other pages of a rotation may not have been opened yet.
    while (this.#tabs.length <= index && !this.dead) await (this.#loading ?? this.#load(this.#tabs.length));
    await this.#exclusive(() => this.#show(index));
  }

  /** Work out a selector for whatever is at this point of the picture. */
  pick(x, y) {
    return this.#exclusive(async () => {
      const { page } = this.#tab;
      await this.#unframe(this.#tab);
      await sleep(300);
      const parts = [];
      for (let frame = page.mainFrame(); frame;) {
        const element = (await frame.evaluateHandle(elementAt, x, y)).asElement();
        if (!element) break;
        if (parts.length && await element.evaluate(el => /^(HTML|BODY)$/.test(el.tagName))) break;
        parts.push(await element.evaluate(selectorFor));
        const [left, top] = await element.evaluate(el => {
          const box = el.getBoundingClientRect();
          return [box.left + el.clientLeft, box.top + el.clientTop];
        });
        x -= left;
        y -= top;
        frame = await element.contentFrame();
      }
      return parts.join(FRAME_PATH);
    });
  }

  /** Show the page unfilled, so the user can see everything there is to pick. */
  showWholePage() { return this.#exclusive(() => this.#unframe(this.#tab)); }

  /** How far the main video is, when it is one with an end. There is nothing to pause about a live one. */
  get video() {
    const { state, growths, isPaused, rests } = this.#tab ?? {};
    return state?.length && growths < 2 ? { time: state.time, length: state.length, isPaused: isPaused || rests } : null;
  }

  /** Do what the user wants with the main video: play, pause, restart, back or forward. */
  steer(action) {
    return this.#exclusive(async () => {
      // The page can have changed while this waited for its turn.
      if (!this.video) return;
      const tab = this.#tab;
      if (action === 'pause') tab.isPaused = true;
      if (action === 'play' || action === 'restart') tab.isPaused = false;
      await soon(tab.video?.element.evaluate(steerVideo, action, tab.isPaused));
      tab.rests = tab.isPaused;
      tab.state = await soon(tab.video?.element.evaluate(videoState));
    });
  }

  /** Whether a page of the stream already shows this, because the user went there. */
  isAt(index, { url, clicks }) {
    return this.#tabs[index]?.page.url() === url || (this.controllers > 0 && clicks.length > 0);
  }

  /** Take on changed settings that do not need a new browser. */
  apply(cfg) {
    return this.#exclusive(async () => {
      this.cfg = cfg;
      for (const [index, tab] of this.#tabs.entries()) {
        const entry = cfg.pages[index];
        if (tab.entry.url !== entry.url) {
          Object.assign(tab, { landedAt: tab.page.url(), played: false, atHome: true, isPaused: false });
          // The user moved a map and saved its new address. What counts from there is the same as for a click there.
          if (tab.movedFrom && tab.movedFrom !== entry.url) {
            const here = { what: '', from: tab.movedFrom, url: entry.url };
            const { clicks } = stepsFrom(tab.start, [...tab.repeated, ...tab.clicks, here]);
            Object.assign(tab, { start: entry.url, clicks: clicks.slice(0, -1), repeated: [], movedFrom: null });
          } else {
            // A site can go to another page without loading it. The clicks that led there are not needed now.
            const clicks = tab.clicks.filter(({ url }) => pageOf(url) === pageOf(entry.url));
            if (!clicks.length || clicks.length < tab.clicks.length) Object.assign(tab, { start: entry.url, clicks, repeated: [] });
          }
        }
        const otherClicks = JSON.stringify(tab.entry.clicks) !== JSON.stringify(entry.clicks);
        tab.entry = entry;
        // The user has just made and saved these.
        if (otherClicks && entry.clicks.length) this.#settle(tab, entry);
        if (tab.error) continue;
        tab.dueAt = otherClicks || tab.refused ? Date.now() : this.#nextReload(tab.loadedAt);
        await this.#unframe(tab);
        await this.#applyZoom(tab);
      }
      if (this.#tab.error) return;
      await this.#watchVideo(this.#tab);
      await this.#frame(this.#tab);
    });
  }
}
