import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { availableParallelism, totalmem } from 'node:os';
import path from 'node:path';
import { channelOf } from '../public/js/tv.js';
import { BrowserSession } from './browser.js';
import { sameStart } from './clicks.js';
import { CPU } from './encoder.js';
import { expiryOf, inspectFeed } from './feeds.js';
import { deleteFolder, folderOf } from './folders.js';
import { dropLog, logger } from './log.js';
import { canCopy, captureArgs, feedArgs, runFfmpeg } from './pipeline.js';
import { capture, sleep, withTimeout } from './process.js';
import { relayFeed } from './relay.js';
import { tuneIn } from './tuner.js';

const FEED_FIRST_MS = 12_000;
const FEED_ONLY_MS = 60_000;
const PAGE_WAIT_MS = 15_000;
const HEALTHY_MS = 60_000;
const MAX_WAIT_S = 120;
const SNAPSHOT_MS = 3000;
const CLICKS_WAIT_MS = 90_000;
const RETRY_FEED_MS = 600_000;
const FEED_REST_MS = 3_600_000;
const EXPIRED_REST_MS = 24 * FEED_REST_MS;
// Opening the page and finding the feed again can take a slow computer a minute.
const RENEW_EARLY_MS = 90_000;
// Some sites renew the addresses of all their cameras together, so each stream has a moment of its own.
const RENEW_SPREAD_MS = 120_000;
const RENEW_PAUSE_MS = 20_000;
// Opening the page more often than this costs more than capturing it.
const RENEW_WORTH_MS = 180_000;
const MAX_LATE = 3;
// How often to look for a TV channel while its fallback plays.
const CHANNEL_CHECK_MS = 600_000;
const CHECKS_WITHOUT_TUNER = 6;
// Twenty pages loading at once, after a start or when a site was away, would swamp the server.
const MAX_OPENING = 3;
const OPENING_MS = 60_000;
// Cameras of one site can all need new addresses at the same time, and those that wait too long lose their feed.
const RENEW_TURN_MS = 20_000;
const opening = new Set();
// Not among the others. When many cameras of one site are away, they open their pages all the time.
const renewals = new Set();
// When a site is up but its feeds are not, all its cameras would be captured at once. That takes
// a processor core and 300 MB each, and a server that is too full never gets back to the feeds.
const memory = Math.min(totalmem(), process.constrainedMemory() || Infinity);
const MAX_STAND_INS = Math.max(1, Math.round(Math.min(availableParallelism(), memory / 2 ** 30) / 2));
const standIns = new Set();

// These take effect in the running browser. Anything else restarts the stream.
const LIVE_FIELDS = new Set(['name', 'view', 'zoom', 'cookieBanners', 'keepAlive', 'reloadMinutes', 'rotateSeconds', 'ip', 'enabled']);

/** One web page (or rotation of pages) turned into one RTSP path. */
export class Stream {
  viewers = 0;

  #run = null;
  #session = null;
  #changing = null;
  #openings = new AbortController();
  #rethink = false;
  #feeds = new Map(); // stays after the browser has closed, for the choices in the editor
  #feedFailures = 0;
  #feedRestsUntil = 0;
  #late = 0; // how many addresses in a row ran out before the page had a new one
  #status = { state: 'stopped', mode: null, message: '', width: 0, height: 0, fps: 0, liveAt: 0 };
  #snapshot = null;

  constructor(cfg, { rtsp, encoder }) {
    this.cfg = cfg;
    this.rtsp = rtsp;
    this.encoder = encoder;
    this.log = logger(cfg.id, cfg.path);
    this.dir = folderOf(cfg.id);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  get session() { return this.#session?.dead ? null : this.#session; }

  view() {
    const feeds = [...this.#feeds.values()].map(({ url, type }) => ({ url, type }));
    // Reloading a page does not start its stream again, but it shows something new.
    const liveAt = this.#status.mode === 'browser' ? Math.max(this.#status.liveAt, this.session?.loadedAt ?? 0) : this.#status.liveAt;
    return { ...this.cfg, status: { ...this.#status, liveAt, viewers: this.viewers, feeds, video: this.video, controlled: Boolean(this.session?.controllers) } };
  }

  /** The video that recorders see, when it is one that the user can pause. */
  get video() { return this.#status.mode === 'browser' ? this.session?.video ?? null : null; }

  /** Size and frame rate the stream really has, for ONVIF. */
  get format() {
    const { width, height, fps } = this.#status.state === 'live' ? this.#status : this.cfg;
    return { width, height, fps };
  }

  #set(state, message, extra = {}) {
    const isSame = state === this.#status.state && extra.mode === this.#status.mode;
    const liveAt = state === 'live' ? (isSame && this.#status.liveAt) || Date.now() : 0;
    this.#status = { ...this.#status, state, message, liveAt, ...extra };
  }

  // ---- Running ----------------------------------------------------------

  start() {
    if (this.#run) return;
    const abort = new AbortController();
    this.#feedFailures = 0;
    this.#feedRestsUntil = 0;
    this.#late = 0;
    this.#rethink = false;
    this.#run = { abort, done: this.#loop(abort.signal) };
  }

  async stop() {
    const run = this.#run;
    run?.abort.abort();
    this.#endOpenings();
    await run?.done;
    // Meanwhile someone may have opened the live browser.
    this.#endOpenings();
    await this.#changing;
    // Someone may still have the live browser open. It has the old settings, so it closes too.
    if (this.#session) await this.#closeSession(this.#session);
    // Two stops can overlap, and the first may already have been followed by a start.
    if (this.#run !== run) return;
    this.#run = null;
    this.#set('stopped', '', { mode: null });
  }

  async restart() {
    await this.stop();
    if (this.cfg.enabled) this.start();
  }

  async update(cfg) {
    const old = this.cfg;
    const couldUseFeed = this.#wantsFeed();
    this.cfg = cfg;
    if (cfg.path !== old.path) this.log = logger(cfg.id, cfg.path);
    const changed = Object.keys(cfg).filter(key => JSON.stringify(cfg[key]) !== JSON.stringify(old[key]));
    const moved = cfg.pages.some((page, i) => !sameStart(page, old.pages[i]));
    // The live browser can already be at the new address, because the user went there.
    const there = cfg.pages.every((page, i) => page.url === old.pages[i]?.url || this.session?.isAt(i, page));
    const samePages = cfg.pages.length === old.pages.length && there;
    const live = changed.every(key => LIVE_FIELDS.has(key) || (key === 'pages' && samePages));
    if (!live || Boolean(this.#run) !== cfg.enabled) return this.restart();
    if (!this.#run) return this.#apply(cfg);

    const wantsFeed = this.#wantsFeed();
    if (!wantsFeed) standIns.delete(this);
    const rethink = this.#status.mode === 'feed' ? moved || !wantsFeed : wantsFeed && (moved || !couldUseFeed);
    if (rethink && !this.session?.controllers) return this.restart();
    this.#rethink ||= rethink;
    await this.#apply(cfg);
    if (this.#status.liveAt) this.#status.liveAt = Date.now();
  }

  // A page that is still loading can keep the browser busy. The change then comes a
  // little later, because all other edits wait for this one.
  #apply(cfg) {
    return withTimeout(this.session?.apply(cfg), 8000, 'The page is busy, so the change comes when it is done').catch(err => this.log.info(err.message));
  }

  async remove() {
    // Or a restart that is still waiting for the old run to end would start it again.
    this.cfg = { ...this.cfg, enabled: false };
    await this.stop();
    await deleteFolder(this.cfg.id).catch(err => this.log.warn(`Could not delete the browser profile: ${err.message}`));
    dropLog(this.cfg.id);
  }

  async #loop(signal) {
    let failures = 0;
    while (!signal.aborted) {
      try {
        await this.#once(signal);
        failures = 0;
      } catch (err) {
        if (signal.aborted) return;
        // Not the time since the start, because waiting for a turn to open the page can take minutes.
        const { liveAt } = this.#status;
        failures = liveAt && Date.now() - liveAt > HEALTHY_MS ? 1 : failures + 1;
        const wait = failures === 1 ? 2 : Math.min(5 * 2 ** (failures - 2), MAX_WAIT_S);
        this.log.error(err.message);
        this.#set('retrying', `${err.message}. Trying again in ${wait} seconds.`, { mode: null });
        await sleep(wait * 1000, signal);
      }
    }
  }

  async #once(signal) {
    if (channelOf(this.cfg.pages[0].url)) return this.#runChannel(signal);
    this.#set('starting', opening.size < MAX_OPENING ? 'Opening the page' : 'Waiting for other pages to load', { mode: null });
    // Cameras of a site lose their feeds together. Each keeps its place until it has a feed again or is captured.
    const { promise: done, resolve: finish } = Promise.withResolvers();
    const session = await this.#acquireInTurn(signal, { done: this.#wantsFeed() && this.#hadFeed() ? done : undefined });
    if (!session) return;
    this.#set('starting', 'Opening the page');
    let held = true;
    const letGo = async () => {
      if (!held) return;
      held = false;
      await this.release(session).finally(finish);
    };
    try {
      if (this.cfg.pages[0].clicks.length) {
        this.#set('starting', 'Repeating your clicks on the page');
        await Promise.race([session.loaded, session.gone, sleep(CLICKS_WAIT_MS, signal)]);
        if (signal.aborted) return;
      }
      let feed = null;
      if (this.#wantsFeed() && Date.now() >= this.#feedRestsUntil) {
        this.#set('starting', 'Looking for a direct video feed');
        feed = await this.#findFeed(session, this.cfg.source === 'feed' ? FEED_ONLY_MS : FEED_FIRST_MS, signal);
        if (signal.aborted) return;
      }
      if (!feed && this.#wantsFeed()) {
        await Promise.race([session.loaded, session.gone, sleep(CLICKS_WAIT_MS, signal)]);
        if (signal.aborted) return;
        // Capturing the browser's error page would take as much of the server as a camera.
        if (session.loadError) throw new Error(session.loadError);
        if (this.cfg.source === 'feed') throw new Error('No usable video feed was found on the page');
      }
      if (!feed) finish();
      feed ??= await this.#runBrowser(session, signal);
      if (!feed || signal.aborted) return;
      await letGo();
      await this.#runFeed(feed, signal);
    } finally {
      await letGo();
    }
  }

  #wantsFeed() {
    const { pages, source, view } = this.cfg;
    if (channelOf(pages[0].url)) return true;
    // A rotation has no single feed.
    if (pages.length > 1 || source === 'browser') return false;
    if (source === 'feed') return true;
    // Asking for the whole page, or for a part of it, means that and not the video.
    return view === 'video' && !pages[0].selector;
  }

  /** A TV channel comes straight from the tuner, without a browser. */
  async #runChannel(signal) {
    const { pages: [{ url }], fallback } = this.cfg;
    this.#set('starting', 'Tuning in', { mode: null });
    const rests = fallback && Date.now() < this.#feedRestsUntil;
    const feed = rests ? new Error('This channel keeps stopping') : await tuneIn(url, signal).catch(err => err);
    if (signal.aborted) return;
    if (!(feed instanceof Error)) return this.#runTuned(feed, signal);
    if (!fallback) throw feed;
    await this.#runFallback(feed.message, signal);
  }

  async #runTuned(feed, signal) {
    if (!feed.hasAudio && this.cfg.audio !== 'off') this.log.warn('The sound of this channel cannot be converted, so the stream is silent. ATSC 3.0 channels often have a second number with sound');
    await this.#runFeed(feed, signal);
  }

  /** Show another channel until the one the user wants can be shown again. */
  async #runFallback(reason, signal) {
    const { pages: [{ url }], fallback } = this.cfg;
    const feed = await tuneIn(fallback, signal).catch(err => err);
    if (signal.aborted) return;
    this.#feedRestsUntil = 0;
    if (feed instanceof Error) throw new Error(`${reason}. The fallback does not work either: ${feed.message}`);
    this.log.warn(`${reason}. Showing the fallback, channel ${channelOf(fallback)}`);
    const ended = new AbortController();
    const looking = this.#findChannel(url, AbortSignal.any([signal, ended.signal])).then(() => ended.abort());
    try {
      await this.#runTuned(feed, AbortSignal.any([signal, ended.signal]));
      if (!signal.aborted) this.log.info(`Going back to channel ${channelOf(url)}`);
    } finally {
      ended.abort();
      await looking;
    }
  }

  /** Resolves when it is worth trying a channel again that could not be shown. */
  async #findChannel(url, signal) {
    for (let checks = 1; ; checks += 1) {
      await sleep(CHANNEL_CHECK_MS, signal);
      if (signal.aborted) return;
      const fault = await tuneIn(url, signal).then(() => null, err => err);
      // The fallback may have the last tuner. Without letting go of it now and then, nobody would ever know.
      if (!fault || (fault.noTuner && checks % CHECKS_WITHOUT_TUNER === 0)) return;
    }
  }

  // ---- Direct feed ------------------------------------------------------

  /**
   * Whether a direct feed of this page, with these clicks, has ever played. A restart must not forget that,
   * because it is what people try when many feeds are away.
   */
  #hadFeed() {
    try {
      return sameStart(JSON.parse(readFileSync(this.#feedNote, 'utf8')), this.cfg.pages[0]);
    } catch {
      return false;
    }
  }

  get #feedNote() { return path.join(this.dir, 'feed.json'); }

  /**
   * Look for a usable feed on the page, for some time after it has loaded. That can take most of
   * a minute on a busy server. With `pathname`, only for the one with that path.
   */
  async #findFeed(session, forMs, signal, pathname) {
    let until = Infinity;
    session.loaded.then(() => { until = session.loadError && forMs < Infinity ? 0 : Date.now() + forMs; });
    const tried = new Map();
    let misses = 0;
    while (Date.now() < until && !signal.aborted && !session.dead) {
      const due = [...session.feeds.values()]
        .filter(({ url }) => url.includes(this.cfg.feedMatch) && (!pathname || new URL(url).pathname === pathname))
        .filter(({ url }) => !(Date.now() - tried.get(url) < RETRY_FEED_MS))
        .slice(0, 4); // the main playlist, with all qualities, is among the first
      if (due.length) {
        const checks = Promise.all(due.map(async candidate => {
          const again = tried.has(candidate.url);
          tried.set(candidate.url, Date.now());
          const feed = await inspectFeed(candidate, url => session.cookiesFor(url)).catch(err => {
            if (!again) this.log.info(`Skipped a feed from ${new URL(candidate.url).hostname}: ${err.message}`);
          });
          // The browser forgets the feeds of a page that lost its clicks, because it is the wrong one.
          return (!this.cfg.pages[0].clicks.length || session.feeds.has(candidate.url)) && feed;
        }));
        // Checks can take most of a minute. Stopping the stream does not wait for them.
        const results = await Promise.race([checks, sleep(60_000, signal)]);
        const best = results?.filter(Boolean).sort((a, b) => b.height - a.height)[0];
        if (best) return best;
        misses += 1;
      }
      // Some players use a new address for every request. Checking each of those would never end.
      await sleep(Math.min(1000 * 2 ** Math.max(0, misses - 5), RETRY_FEED_MS), signal);
    }
    return null;
  }

  async #runFeed(feed, signal) {
    const isTv = feed.type === 'tv';
    const copy = canCopy(this.cfg, feed);
    const size = copy ? feed : this.cfg;
    // GPUs limit how many videos they encode at once, so do not count on it after a failure.
    // TV may also have failed because the tuner was taken or the signal was weak, so it gets a second try.
    const encoder = this.#feedFailures > (isTv ? 1 : 0) ? CPU : this.encoder;
    const how = copy ? 'no re-encoding' : `re-encoding with ${encoder.label}`;
    const slowKeys = copy && feed.keyframeSeconds > 4;
    const isFallback = isTv && feed.url === this.cfg.fallback;
    const channel = isFallback ? `Fallback channel ${channelOf(feed.url)}` : 'TV channel';
    const source = isTv ? channel : `Direct ${feed.type.toUpperCase()} feed`;
    this.log.info(`${source}, ${feed.width}x${feed.height}, ${how}`);
    if (slowKeys) this.log.warn(`This feed has a keyframe only every ${feed.keyframeSeconds} seconds. If your recorder complains, turn on "Re-encode the direct feed".`);
    const began = Date.now();
    // With the end time in the path, the new address could not be told from other feeds.
    const renews = feed.expiresAt < Infinity && expiryOf(feed.pathname) === Infinity;
    const relay = renews ? await relayFeed(feed) : null;
    const ended = new AbortController();
    const renewing = relay && this.#keepFresh(feed, relay, AbortSignal.any([signal, ended.signal]));
    try {
      await runFfmpeg(feedArgs(this.cfg, relay?.feed ?? feed, encoder, this.rtsp.localUrl(this.cfg.path)), signal, () => {
        if (!isTv && !this.#hadFeed()) writeFile(this.#feedNote, JSON.stringify(this.cfg.pages[0]), { mode: 0o600 }).catch(err => this.log.warn(err.message));
        this.#set('live', `${source}, ${how}${slowKeys ? `. Keyframe every ${feed.keyframeSeconds} s` : ''}`, {
          mode: 'feed', width: size.width, height: size.height, fps: size.fps, bFrames: copy && feed.bFrames,
        });
        // ffmpeg can flood a DASH site with requests when it gets stuck, so do not wait long.
      }, { frozenSeconds: feed.type === 'dash' ? 10 : 30, cushionSeconds: feed.cushionSeconds });
    } catch (err) {
      const lasted = Date.now() - (err.stillFor ?? 0) - began;
      this.#feedFailures = lasted > HEALTHY_MS ? 0 : this.#feedFailures + 1;
      // It can be tuned in, but does not play, also not without the GPU. Its fallback is better than trying that forever.
      if (isTv && !isFallback && encoder === CPU && this.#feedFailures >= 2) this.#feedRestsUntil = Date.now() + CHANNEL_CHECK_MS;
      const hasPage = this.cfg.source === 'auto' && !isTv;
      if (hasPage && err.refused && lasted > HEALTHY_MS && lasted < FEED_REST_MS) {
        // At its end time, the site may only be late with a new one. Its clock can be a little ahead.
        const isLate = relay && Date.now() > relay.current.expiresAt - 30_000;
        this.#late = isLate ? this.#late + 1 : MAX_LATE;
        if (this.#late >= MAX_LATE) {
          // The site's own player gets a new address in time, but this feed would stop every few minutes.
          this.log.warn('The address of the direct feed is only valid for a short time, capturing the page for the next day');
          this.#feedRestsUntil = Date.now() + EXPIRED_REST_MS;
        }
      }
      if (hasPage && this.#feedFailures >= 2) {
        // A feed that keeps dying is worse than a captured page.
        this.log.warn('The direct feed keeps failing, capturing the page for the next hour');
        this.#feedRestsUntil = Date.now() + FEED_REST_MS;
      }
      throw err;
    } finally {
      ended.abort();
      relay?.close();
      await renewing;
    }
  }

  /** Get a new address from the page shortly before the one in use runs out, so recorders never notice. */
  async #keepFresh(feed, relay, signal) {
    let current = feed;
    const share = Math.random();
    // Less for an address that is short-lived, or the page would open too often.
    const spread = () => share * Math.min(RENEW_SPREAD_MS, Math.max(0, current.expiresAt - Date.now() - RENEW_EARLY_MS - RENEW_WORTH_MS));
    let early = RENEW_EARLY_MS + spread();
    // An address that still works a minute after its end time does not need a new one.
    while (current.expiresAt < Infinity && Date.now() < current.expiresAt + 60_000) {
      await sleep(Math.max(current.expiresAt - early - Date.now(), RENEW_PAUSE_MS), signal);
      if (signal.aborted) return;
      early = RENEW_EARLY_MS; // for another try, if the page has no new address yet
      const next = await this.#findAgain(feed, signal).catch(err => { if (!signal.aborted) this.log.warn(err.message); });
      // Another size or sound would confuse recorders in the middle of the video.
      const same = next && ['codec', 'width', 'height', 'videoIndex', 'audioIndex', 'hasAudio'].every(key => next[key] === feed[key]);
      if (!same || next.expiresAt <= current.expiresAt) continue;
      if (next.expiresAt - Date.now() < RENEW_WORTH_MS) return;
      relay.renew(next);
      this.#late = 0;
      current = next;
      early += spread();
      this.log.info('Got a new address for the direct feed from the page');
    }
  }

  async #findAgain({ pathname }, signal) {
    const { promise: done, resolve: finish } = Promise.withResolvers();
    const session = await this.#acquireInTurn(signal, { places: renewals, done, turnMs: RENEW_TURN_MS });
    if (!session) return null;
    try {
      await Promise.race([session.loaded, session.gone, sleep(CLICKS_WAIT_MS, signal)]);
      return await this.#findFeed(session, FEED_ONLY_MS, signal, pathname);
    } finally {
      await this.release(session).finally(finish);
    }
  }

  // ---- Captured page ----------------------------------------------------

  /** Capture the page. Returns a feed if one turns up while capturing. */
  async #runBrowser(session, signal) {
    if (this.#wantsFeed() && this.#hadFeed()) {
      if (standIns.size >= MAX_STAND_INS) {
        this.#feedRestsUntil = 0;
        throw new Error('The direct feed is not there, and this server has no room to capture one more page instead. If this page has no feed any more, set its video source to "Always capture the page"');
      }
      standIns.add(this);
    }
    const local = new AbortController();
    const halt = () => local.abort();
    signal.addEventListener('abort', halt);
    // The stream may have been stopped while the browser was opening.
    if (signal.aborted) halt();
    let found = null;
    if (this.#wantsFeed()) {
      // Without a time limit, because the page may only load after an outage of hours.
      const search = sleep(Math.max(0, this.#feedRestsUntil - Date.now()), local.signal).then(() => this.#findFeed(session, Infinity, local.signal));
      search.then(feed => {
        if (!feed || !this.#wantsFeed()) return;
        // Never pull the browser away from someone who is using it. Switch when they are done.
        if (session.controllers) {
          this.#rethink = true;
          return;
        }
        found = feed;
        halt();
      });
    }
    let capturing;
    try {
      // Let the page draw first, so recordings do not start with a blank screen.
      await Promise.race([session.loaded, session.gone, sleep(PAGE_WAIT_MS, signal)]);
      capturing = this.#capture(session, local.signal);
      await Promise.race([capturing, session.gone]);
      return found;
    } finally {
      halt();
      await capturing?.catch(() => {});
      signal.removeEventListener('abort', halt);
      standIns.delete(this);
    }
  }

  async #capture(session, signal) {
    let { encoder } = this;
    for (let quickFailures = 0; !signal.aborted;) {
      const began = Date.now();
      try {
        await runFfmpeg(captureArgs(this.cfg, session, encoder, this.rtsp.localUrl(this.cfg.path)), signal, () => {
          this.#set('live', `Captured page, encoded with ${encoder.label}`, {
            mode: 'browser', width: this.cfg.width, height: this.cfg.height, fps: this.cfg.fps,
          });
        });
      } catch (err) {
        quickFailures = Date.now() - began > HEALTHY_MS ? 0 : quickFailures + 1;
        if (quickFailures > 4) throw err;
        this.log.warn(err.message);
        // GPUs limit how many videos they encode at once. The CPU has no such limit.
        if (encoder !== CPU && quickFailures > 1) {
          this.log.warn(`${encoder.label} is not available for this stream, using the CPU`);
          encoder = CPU;
        }
        await sleep(1000, signal);
      }
    }
  }

  // ---- Browser, shared with the control page ------------------------------

  /** On a busy server a browser can take minutes to start, and other changes wait for a stop. */
  #endOpenings() {
    this.#openings.abort(new Error('The stream was stopped before its browser was open'));
    this.#openings = new AbortController();
  }

  async acquire() {
    const { signal } = this.#openings;
    while (this.#changing) await this.#changing;
    if (!this.session) {
      const old = this.#session;
      await this.#change(async () => {
        await old?.close();
        this.#session = await BrowserSession.open(this.cfg, this.dir, this.log, signal);
        this.#feeds = this.#session.feeds;
      });
    }
    this.#session.users += 1;
    return this.#session;
  }

  /**
   * Open the browser when few other streams are opening theirs. The next one follows when the page has
   * loaded or failed, or when `done` resolves, but not later than after `turnMs`. A user who wants to
   * use the browser does not wait.
   */
  async #acquireInTurn(signal, { places = opening, done, turnMs = OPENING_MS }) {
    while (places.size >= MAX_OPENING && !signal.aborted) await Promise.race([...places, sleep(OPENING_MS, signal)]);
    if (signal.aborted) return null;
    const { promise, resolve } = Promise.withResolvers();
    const leave = () => {
      places.delete(promise);
      resolve();
    };
    places.add(promise);
    try {
      const session = await this.acquire();
      Promise.race([done ?? session.loaded, session.gone, sleep(turnMs, signal)]).then(leave, leave);
      return session;
    } catch (err) {
      leave();
      throw err;
    }
  }

  async release(session) {
    session.users -= 1;
    if (!session.users) await this.#closeSession(session);
  }

  #closeSession(session) {
    if (this.#session === session) this.#session = null;
    return this.#change(() => session.close());
  }

  // Two browsers must never use the same profile folder, so opening and closing take turns.
  async #change(task) {
    const result = (this.#changing ?? Promise.resolve()).then(task);
    const settled = result.catch(() => {});
    this.#changing = settled;
    try {
      await result;
    } finally {
      if (this.#changing === settled) this.#changing = null;
    }
  }

  /** Someone opened the control page. Returns the session and a function to call when they leave. */
  async control() {
    const session = await this.acquire();
    session.beginControl();
    return {
      session,
      end: async () => {
        await session.endControl();
        // Start over when a direct feed was running without this browser, so a new
        // sign-in is used, or when the user's changes may call for another source.
        const startOver = !session.dead && !session.controllers && (session.users === 1 || this.#status.mode === 'feed' || this.#rethink);
        await this.release(session);
        if (startOver && this.#run) await this.restart();
      },
    };
  }

  /** Save cookies from the user's own browser and reload with them. */
  async importCookies(cookies) {
    await this.stop();
    writeFileSync(path.join(this.dir, 'cookies.json'), JSON.stringify(cookies), { mode: 0o600 });
    if (this.cfg.enabled) this.start();
  }

  // ---- Pictures -----------------------------------------------------------

  /** A recent JPEG of the stream, shared by everyone asking at the same moment. */
  snapshot() {
    if (!this.#snapshot || Date.now() - this.#snapshot.at > SNAPSHOT_MS) {
      const { session, cfg } = this;
      const input = session && this.#status.mode === 'browser'
        ? ['-f', 'x11grab', '-draw_mouse', '0', '-video_size', `${cfg.width}x${cfg.height}`, '-i', `:${session.display}`]
        : ['-rtsp_transport', 'tcp', '-i', this.rtsp.localUrl(cfg.path)];
      const image = capture('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...input, '-frames:v', '1', '-c:v', 'mjpeg', '-q:v', '4', '-f', 'image2pipe', '-']);
      const entry = { at: Date.now(), image };
      image.catch(() => { if (this.#snapshot === entry) this.#snapshot = null; });
      this.#snapshot = entry;
    }
    return this.#snapshot.image;
  }
}
