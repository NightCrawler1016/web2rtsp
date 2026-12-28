import { existsSync, rmSync } from 'node:fs';
import { capture, sleep, start, stop } from './process.js';

const SOCKET = '/tmp/web2rtsp/pulse.sock';
export const PULSE_ENV = { PULSE_SERVER: `unix:${SOCKET}` };

let daemon;
const listeners = new Set();

// Started by the first stream with sound on, so silent setups never run it.
const ensureDaemon = () => daemon ??= launch();

async function launch() {
  rmSync(SOCKET, { force: true });
  const proc = start('pulseaudio', [
    '-n', '--daemonize=no', '--exit-idle-time=-1', '--use-pid-file=no', '--disallow-exit',
    '-L', `module-native-protocol-unix auth-anonymous=1 socket=${SOCKET}`,
  ], { vital: true });
  proc.exited.then(() => {
    daemon = undefined;
    for (const lost of listeners) lost();
    listeners.clear();
  });
  for (let tries = 0; tries < 50 && !existsSync(SOCKET); tries += 1) await sleep(100);
  if (existsSync(SOCKET)) return;
  await stop(proc);
  throw new Error('The sound service did not start');
}

/**
 * Give one browser its own virtual speaker, so streams never hear each other.
 * `lost` is called when the sound service dies, which a browser cannot recover from.
 */
export async function addSpeaker(id, lost) {
  await ensureDaemon();
  const name = `web2rtsp_${id}`;
  const module = (await capture('pactl', [
    'load-module', 'module-null-sink', `sink_name=${name}`, 'rate=48000', 'channels=2',
  ], { env: PULSE_ENV })).toString().trim();
  listeners.add(lost);
  return {
    env: { ...PULSE_ENV, PULSE_SINK: name },
    source: `${name}.monitor`,
    remove: async () => {
      // After a crash the number may already belong to another stream's speaker.
      if (listeners.delete(lost)) await capture('pactl', ['unload-module', module], { env: PULSE_ENV }).catch(() => {});
    },
  };
}
