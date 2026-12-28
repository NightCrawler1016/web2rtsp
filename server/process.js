import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

// The server may hold NET_ADMIN (to add per-camera LAN addresses). Nothing it
// starts needs that, and Chromium and ffmpeg handle untrusted data from the
// internet, so every child gives the capability up before it runs.
const DROP_CAPS = ['setpriv', '--ambient-caps=-all', '--inh-caps=-all', '--'];
// Browsers and encoders can want more than the computer has. The web page then still
// answers, and when the memory is full, one of them ends and not the server.
// A container can start with a higher score than that, and nothing may lower its own.
const SCORE = '/proc/self/oom_score_adj';
const STAND_BACK = ['nice', '-n', '10', 'choom', '-n', String(Math.max(300, existsSync(SCORE) ? Number(readFileSync(SCORE)) : 0)), '--'];

function launch(command, args, options, vital = false) {
  const [first, ...rest] = [...(vital ? [] : STAND_BACK), ...DROP_CAPS, command, ...args];
  return spawn(first, rest, options);
}

export const sleep = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted) return resolve();
  const done = () => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', done);
    resolve();
  };
  const timer = setTimeout(done, ms);
  signal?.addEventListener('abort', done);
});

export function withTimeout(promise, ms, message) {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/**
 * Start a long-running helper. `exited` always resolves (never rejects) with
 * { code, tail }, where tail is the last few lines of its error output.
 * All streams need a `vital` one, so it does not stand back for the others.
 */
export function start(command, args, { env, onStdout, vital = false } = {}) {
  const child = launch(command, args, {
    env: { ...process.env, ...env },
    stdio: ['ignore', onStdout ? 'pipe' : 'ignore', 'pipe'],
  }, vital);
  const tail = [];
  child.stderr.setEncoding('utf8').on('data', text => {
    tail.push(...text.split(/[\r\n]+/).filter(Boolean));
    tail.splice(0, tail.length - 8);
  });
  if (onStdout) child.stdout.on('data', onStdout);
  const exited = new Promise(resolve => {
    child.once('error', err => resolve({ code: -1, tail: err.message }));
    child.once('close', code => resolve({ code, tail: tail.join('\n') }));
  });
  return { child, exited };
}

export async function stop(proc, graceMs = 4000) {
  if (!proc) return;
  proc.child.kill('SIGTERM');
  const timer = setTimeout(() => proc.child.kill('SIGKILL'), graceMs);
  await proc.exited;
  clearTimeout(timer);
}

/** Run a short command and return its stdout as a Buffer. */
export function capture(command, args, { env, timeoutMs = 15000, signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = launch(command, args, {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      signal,
      killSignal: 'SIGKILL',
    });
    const out = [];
    let err = '';
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.setEncoding('utf8').on('data', text => { err = (err + text).slice(-2000); });
    child.once('error', reject);
    child.once('close', code => {
      if (code === 0) return resolve(Buffer.concat(out));
      reject(new Error(err.trim().split('\n').at(-1) || `${command} exited with ${code ?? 'a timeout'}`));
    });
  });
}
