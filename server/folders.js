import { mkdirSync, readdirSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { logger } from './log.js';
import { capture } from './process.js';

const FOLDER = path.join(DATA_DIR, 'streams');
const MARK = '.deleted-';
const LIMIT_MS = 3_600_000;
const log = logger('app');
let erasing = Promise.resolve();

/** The folder of a stream, with its browser profile. */
export const folderOf = id => path.join(FOLDER, id);

// One at a time, so a slow disk still has time for the other streams.
function erase(folder) {
  erasing = erasing.then(() => capture('rm', ['-rf', folder], { timeoutMs: LIMIT_MS }))
    .catch(err => log.warn(`Could not delete the files of a stream: ${err.message}`));
}

/**
 * A browser profile has thousands of files, and deleting them takes minutes on a slow disk. So the
 * folder only gets another name at once, which also lets a backup bring the same stream back.
 */
export async function deleteFolder(id) {
  const marked = `${folderOf(id)}${MARK}${Date.now()}`;
  await rename(folderOf(id), marked);
  erase(marked);
}

/** Go on with what the last stop of the container cut short. */
export function finishDeleting() {
  mkdirSync(FOLDER, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(FOLDER)) if (name.includes(MARK)) erase(path.join(FOLDER, name));
}
