import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { BadRequest, saveConfig } from './config.js';

const COOKIE = 'web2rtsp_session';
const SESSION_DAYS = 30;
const MIN_PASSWORD = 8;

const hash = (password, salt) => scryptSync(password, salt, 32).toString('hex');
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * One admin password. UI_PASSWORD, when set, wins over the saved one, which
 * also makes it the way back in after a forgotten password.
 */
export class Auth {
  #settings;
  #sessions;
  #failures = new Map();

  constructor(config) {
    this.#settings = config.settings;
    // UI_PASSWORD may have been changed to shut someone out, so then everyone signs in again.
    this.#sessions = new Map(this.passwordFromEnv ? [] : Object.entries(config.sessions ?? {}));
    this.config = config;
  }

  get needsSetup() { return !process.env.UI_PASSWORD && !this.#settings.uiPassword; }
  get passwordFromEnv() { return Boolean(process.env.UI_PASSWORD); }

  #verify(password) {
    if (process.env.UI_PASSWORD) return same(hash(password, 'env'), hash(process.env.UI_PASSWORD, 'env'));
    const { salt, key } = this.#settings.uiPassword;
    return same(hash(password, salt), key);
  }

  setPassword(password) {
    if (String(password).length < MIN_PASSWORD) throw new BadRequest(`Use at least ${MIN_PASSWORD} characters`);
    const salt = randomBytes(16).toString('hex');
    this.#settings.uiPassword = { salt, key: hash(String(password), salt) };
    this.#sessions.clear();
    this.#persist();
  }

  changePassword(current, next) {
    if (this.passwordFromEnv) throw new BadRequest('The password is set by UI_PASSWORD in the container settings');
    if (!this.#verify(String(current))) throw new BadRequest('The current password is wrong');
    this.setPassword(next);
  }

  /** Returns false for a wrong password and throws while the address is locked out. */
  login(password, address) {
    const failure = this.#failures.get(address);
    if (failure && failure.count >= 5 && Date.now() < failure.until) throw new BadRequest('Too many attempts. Try again in a minute.');
    if (this.#verify(String(password))) {
      this.#failures.delete(address);
      return true;
    }
    const recent = failure && Date.now() < failure.until ? failure.count : 0;
    this.#failures.set(address, { count: recent + 1, until: Date.now() + 60_000 });
    return false;
  }

  startSession(res) {
    const token = randomBytes(32).toString('hex');
    this.#sessions.set(token, Date.now() + SESSION_DAYS * 86_400_000);
    this.#persist();
    res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'strict', maxAge: SESSION_DAYS * 86_400_000, path: '/' });
  }

  endSession(req, res) {
    this.#sessions.delete(this.#token(req));
    this.#persist();
    res.clearCookie(COOKIE, { path: '/' });
  }

  allows(req) {
    return (this.#sessions.get(this.#token(req)) ?? 0) > Date.now();
  }

  #token(req) {
    const pair = (req.headers.cookie ?? '').split(/;\s*/).find(part => part.startsWith(`${COOKIE}=`));
    return pair?.slice(COOKIE.length + 1) ?? '';
  }

  #persist() {
    for (const [token, expires] of this.#sessions) if (expires < Date.now()) this.#sessions.delete(token);
    this.config.sessions = Object.fromEntries(this.#sessions);
    saveConfig();
  }
}
