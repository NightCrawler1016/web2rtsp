import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

const FOLDER = path.join(DATA_DIR, 'clicks');
const MAX_BYTES = 100_000;

export const pictureFile = name => path.join(FOLDER, `${name}.jpg`);

/**
 * Keep the picture of a click, so the user can still see later what it was on. Returns its
 * name, which comes from its content, so that copies of a stream can share it.
 */
export function savePicture(dataUrl) {
  const data = Buffer.from(/^data:image\/jpeg;base64,([\w+/]+=*)$/.exec(dataUrl)?.[1] ?? '', 'base64');
  if (!data.length || data.length > MAX_BYTES) return '';
  const name = createHash('sha256').update(data).digest('hex').slice(0, 16);
  mkdirSync(FOLDER, { recursive: true, mode: 0o700 });
  writeFileSync(pictureFile(name), data, { mode: 0o600 });
  return name;
}

/** Delete the pictures that no stream uses any more. */
export function dropOldPictures(streams) {
  mkdirSync(FOLDER, { recursive: true, mode: 0o700 });
  const used = new Set(streams.flatMap(({ pages }) => pages.flatMap(({ clicks }) => clicks.map(({ picture }) => `${picture}.jpg`))));
  for (const file of readdirSync(FOLDER)) if (!used.has(file)) rmSync(path.join(FOLDER, file));
}
