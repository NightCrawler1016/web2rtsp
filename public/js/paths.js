// The last part of a stream's RTSP address. The server decides it, and the page shows it while a name is typed.

/** Small letters, digits and dashes only, because recorders are picky about addresses. */
export const pathFrom = text => text.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

/** For the RTSP server this means every path. */
export const RESERVED = 'all';

/** One that no other stream has. */
export function freePath(name, streams) {
  const base = pathFrom(name) || 'stream';
  const taken = new Set([RESERVED, ...streams.map(({ path }) => path)]);
  let path = base;
  for (let n = 2; taken.has(path); n += 1) path = `${base}-${n}`;
  return path;
}
