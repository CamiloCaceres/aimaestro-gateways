/**
 * Seen-event store, persisted to disk for 24 hours. Pub/Sub delivers at least once and a restart
 * replays the queue, so a key is checked here before a message is queued and before it is handled.
 * Without a file it is memory-only (tests, and the fallback when no store is given).
 */

import { readJson, writeJsonAtomic } from './state.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export class DedupeStore {
  private seen = new Map<string, number>();

  constructor(
    private filePath?: string,
    private ttlMs = DAY_MS,
    private maxEntries = 50000
  ) {
    if (!filePath) return;
    const data = readJson<Record<string, number>>(filePath) ?? {};
    const now = Date.now();
    for (const [key, at] of Object.entries(data)) {
      if (Number.isFinite(at) && now - at < this.ttlMs) this.seen.set(key, at);
    }
  }

  has(key: string): boolean {
    const at = this.seen.get(key);
    if (at === undefined) return false;
    if (Date.now() - at >= this.ttlMs) {
      this.seen.delete(key);
      return false;
    }
    return true;
  }

  mark(key: string): void {
    this.seen.delete(key);
    this.seen.set(key, Date.now());
    this.prune();
    if (this.filePath) writeJsonAtomic(this.filePath, Object.fromEntries(this.seen));
  }

  size(): number {
    return this.seen.size;
  }

  private prune(): void {
    const cutoff = Date.now() - this.ttlMs;
    // Insertion order is age order (mark re-inserts), so stop at the first live key.
    for (const [key, at] of this.seen) {
      if (at >= cutoff && this.seen.size <= this.maxEntries) break;
      this.seen.delete(key);
    }
  }
}
