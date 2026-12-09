/**
 * State directory helpers. Everything the gateway must keep across restarts (inbound queue, dedupe,
 * thread maps) lives in STATE_DIR: the directory is 0700 and every file 0600, written atomically.
 */

import * as fs from 'fs';
import * as path from 'path';

/** Create the directory (and parents) and force mode 0700, also on a directory that already exists. */
export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Not ours to change (a mounted volume, say): keep going.
  }
}

/** Write JSON through a temporary file and a rename, so a crash never leaves half a file. Mode 0600. */
export function writeJsonAtomic(file: string, data: unknown): void {
  ensurePrivateDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Read a JSON file, or undefined when it is missing or unreadable. */
export function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as T;
  } catch {
    return undefined;
  }
}
