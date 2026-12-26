// Container log plus a short in-memory history per scope, shown in the web UI.
const HISTORY = 200;
const history = new Map();

/** Page and feed addresses can hold sign-in tokens, so only the host is shown. */
export const hideAddresses = text => text.replace(/\b(https?|rtsp):\/\/(?:[^\s/@]*@)?([^\s/?#]+)\S*/g, '$1://$2/…');

export function logger(scope, label = scope) {
  if (!history.has(scope)) history.set(scope, []);
  const lines = history.get(scope);
  const write = level => text => {
    // Pages choose the names of their buttons, and a terminal obeys control characters.
    const message = hideAddresses(text).replace(/(?!\n)\p{Cc}/gu, '');
    const last = lines.at(-1);
    if (last?.message === message && last.level === level) {
      last.count += 1;
      last.time = Date.now();
      return;
    }
    lines.push({ time: Date.now(), level, message, count: 1 });
    if (lines.length > HISTORY) lines.shift();
    console.log(`${new Date().toISOString()} [${label}] ${level === 'info' ? '' : `${level.toUpperCase()} `}${message}`);
  };
  return { info: write('info'), warn: write('warn'), error: write('error') };
}

export const logHistory = scope => history.get(scope) ?? [];
export const dropLog = scope => history.delete(scope);
