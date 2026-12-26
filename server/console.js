// Runs the app on Proxmox, and does there what Docker does by its settings: start the app again when it
// fails, and show its log since the start to whoever opens the console. Proxmox itself keeps no log.
import { spawn } from 'node:child_process';
import { existsSync, globSync, readFileSync, rmSync } from 'node:fs';
import { createInterface } from 'node:readline';

const KEEP = 1000; // as many lines as the console in the web interface holds
const ASK_MS = 2000;
// Nothing tells the container that a console was opened. So the terminal is asked whether its paste mode is on,
// which it never is in a new one, and with the log it is switched on. The end wipes what is left on
// the screen of a terminal that does not know the question. There, Enter shows the log.
const ASK = '\x1b[?2004$p\r\x1b[K';
const WANTS_LOG = /\x1b\[\?2004;2\$y|[\r\n]/;
const START_LOG = '/tmp/start.log'; // what entrypoint.sh had to say
const START_OVER = '\x1b[H\x1b[2J\x1b[3J\x1b[?2004h';

const [command, ...args] = process.argv.slice(2);
const lines = existsSync(START_LOG) ? readFileSync(START_LOG, 'utf8').trimEnd().split('\n') : [];
let app;
let stopping = false;

function print(line) {
  lines.push(line);
  if (lines.length > KEEP) lines.shift();
  process.stdout.write(`${line}\n`);
}

function run() {
  app = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  for (const input of [app.stdout, app.stderr]) createInterface({ input }).on('line', print);
  app.once('close', code => {
    if (stopping) process.exit(code ?? 1);
    print('web2rtsp ended unexpectedly. Starting it again.');
    // What it had started is still running, and holds the ports.
    try {
      process.kill(-1, 'SIGKILL');
    } catch { /* nothing was */ }
    for (const file of globSync(['/tmp/.X11-unix/X*', '/tmp/.X*-lock'])) rmSync(file, { force: true });
    app = null;
    setTimeout(run, 5000);
  });
}

process.on('SIGTERM', () => {
  if (!app) process.exit(0);
  stopping = true;
  app.kill();
});

if (process.stdin.isTTY) {
  // Otherwise the answers would show up on the screen, and never arrive here.
  process.stdin.setRawMode(true);
  process.stdin.on('data', data => {
    if (WANTS_LOG.test(data)) process.stdout.write(`${START_OVER}${lines.join('\n')}\n`);
  });
  setInterval(() => process.stdout.write(ASK), ASK_MS);
}
run();
