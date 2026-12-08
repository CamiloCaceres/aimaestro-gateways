/**
 * Durable inbound queue.
 *
 * A Pub/Sub event is written here first and acked after, so a crash, a restart or a firm-app outage
 * never loses a message. A worker drains the queue in arrival order: one space at a time in order,
 * several spaces at once. A failed entry is retried with exponential backoff kept in the entry
 * itself (attempts, next_at), and parked in undeliverable-inbound/ after 8 attempts or 24 hours,
 * with one notice to the sender.
 */

import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { ensurePrivateDir, readJson, writeJsonAtomic } from './state.js';
import { errLine } from './log-hygiene.js';
import { logEvent } from './api/activity-log.js';
import { metrics } from './metrics.js';

export interface QueueEntry {
  /** File name without .json. */
  id: string;
  bot: string;
  /** Dedupe key (the Chat message name). */
  key: string;
  space: string;
  received_at: number;
  attempts: number;
  next_at: number;
  last_error?: string;
  /** Text to post to the sender if the entry is parked. */
  notice?: string;
  /** Notices already posted for this entry (posted at most once across retries). */
  notices: string[];
  event: unknown;
}

/** Retry later. `notice` is what the sender is told if retries run out. */
export class TransientError extends Error {
  constructor(message: string, readonly notice?: string) {
    super(message);
    this.name = 'TransientError';
  }
}

/** Will never succeed: park now. */
export class PermanentError extends Error {
  constructor(message: string, readonly notice?: string) {
    super(message);
    this.name = 'PermanentError';
  }
}

export interface QueueOptions {
  maxAttempts?: number;
  maxAgeMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  concurrency?: number;
}

/** `once(key)` is true the first time it is called for this entry, across retries and restarts. */
export type QueueHandler = (entry: QueueEntry, once: (key: string) => boolean) => Promise<void>;
export type ParkHandler = (entry: QueueEntry, reason: string) => Promise<void>;

export class InboundQueue {
  readonly dir: string;
  readonly parkDir: string;
  private opts: Required<QueueOptions>;
  private busy = false;
  private stopped = true;
  /** Set by stop(): a running drain finishes the entry in hand and stops. */
  private halted = false;
  private timer: NodeJS.Timeout | null = null;
  private handler: QueueHandler | null = null;
  private onPark: ParkHandler | null = null;

  constructor(stateDir: string, opts: QueueOptions = {}) {
    this.dir = path.join(stateDir, 'inbound-queue');
    this.parkDir = path.join(stateDir, 'undeliverable-inbound');
    ensurePrivateDir(this.dir);
    this.opts = {
      maxAttempts: opts.maxAttempts ?? 8,
      maxAgeMs: opts.maxAgeMs ?? 24 * 60 * 60 * 1000,
      baseDelayMs: opts.baseDelayMs ?? 30_000,
      maxDelayMs: opts.maxDelayMs ?? 30 * 60 * 1000,
      concurrency: opts.concurrency ?? 4,
    };
  }

  /** Persist one event. Throws on a disk error, so the caller can nack instead of ack. */
  enqueue(bot: string, key: string, space: string, event: unknown, now = Date.now()): QueueEntry {
    const id = `${String(now).padStart(14, '0')}-${createHash('sha256').update(`${bot}|${key}`).digest('hex').slice(0, 16)}`;
    const entry: QueueEntry = { id, bot, key, space, received_at: now, attempts: 0, next_at: now, notices: [], event };
    writeJsonAtomic(this.file(id), entry);
    this.kick();
    return entry;
  }

  depth(): number {
    try {
      return fs.readdirSync(this.dir).filter((n) => n.endsWith('.json')).length;
    } catch {
      return 0;
    }
  }

  start(handler: QueueHandler, onPark: ParkHandler, intervalMs = 1000): void {
    this.handler = handler;
    this.onPark = onPark;
    this.stopped = false;
    this.halted = false;
    this.kick();
    this.timer = setInterval(() => this.kick(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    this.halted = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private kick(): void {
    if (this.stopped || this.busy || !this.handler || !this.onPark) return;
    void this.drain(this.handler, this.onPark).catch((error) => {
      console.error(`[QUEUE] Drain failed: ${errLine(error)}`);
    });
  }

  /** One pass over the queue. Exported for tests (call it directly with a handler). */
  async drain(handler: QueueHandler, onPark: ParkHandler, now = Date.now()): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const names = fs.readdirSync(this.dir).filter((n) => n.endsWith('.json')).sort();
      const groups = new Map<string, QueueEntry[]>();
      for (const name of names) {
        const entry = readJson<QueueEntry>(path.join(this.dir, name));
        if (!entry || typeof entry !== 'object' || !entry.id) {
          this.moveToPark(name.replace(/\.json$/, ''), 'unreadable queue file');
          continue;
        }
        if (entry.next_at > now) continue;
        const list = groups.get(entry.space) ?? [];
        list.push(entry);
        groups.set(entry.space, list);
      }

      const pending = [...groups.values()];
      const worker = async () => {
        for (let list = pending.shift(); list; list = pending.shift()) {
          for (const entry of list) {
            if (this.halted) return;
            const ok = await this.runOne(entry, handler, onPark, now);
            // Keep a person's messages in order: the rest of this space waits for the next pass.
            if (!ok) break;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.max(1, this.opts.concurrency) }, worker));
    } finally {
      this.busy = false;
    }
  }

  private async runOne(entry: QueueEntry, handler: QueueHandler, onPark: ParkHandler, now: number): Promise<boolean> {
    const once = (key: string): boolean => {
      if (entry.notices.includes(key)) return false;
      entry.notices.push(key);
      // Recorded before the notice is posted: at most once, even across a crash.
      writeJsonAtomic(this.file(entry.id), entry);
      return true;
    };
    try {
      await handler(entry, once);
      fs.rmSync(this.file(entry.id), { force: true });
      return true;
    } catch (error) {
      await this.fail(entry, error, onPark, now);
      return false;
    }
  }

  private async fail(entry: QueueEntry, error: unknown, onPark: ParkHandler, now: number): Promise<void> {
    const attempts = entry.attempts + 1;
    const sig = errLine(error);
    const notice = (error as { notice?: string }).notice;
    if (notice) entry.notice = notice;
    entry.attempts = attempts;
    entry.last_error = sig;

    let reason = '';
    if (error instanceof PermanentError) reason = `permanent failure: ${sig}`;
    else if (attempts >= this.opts.maxAttempts) reason = `gave up after ${attempts} attempts: ${sig}`;
    else if (now - entry.received_at >= this.opts.maxAgeMs) reason = `gave up after 24h: ${sig}`;

    if (reason) {
      writeJsonAtomic(this.file(entry.id), entry);
      this.moveToPark(entry.id, reason);
      await onPark(entry, reason).catch((e) => console.error(`[QUEUE] Could not notify the sender of ${entry.id}: ${errLine(e)}`));
      return;
    }

    const delay = Math.min(this.opts.baseDelayMs * 2 ** (attempts - 1), this.opts.maxDelayMs);
    entry.next_at = now + delay;
    writeJsonAtomic(this.file(entry.id), entry);
    console.error(`[QUEUE] ${entry.id} failed (attempt ${attempts}), retrying in ${Math.round(delay / 1000)}s: ${sig}`);
  }

  private moveToPark(id: string, reason: string): void {
    try {
      ensurePrivateDir(this.parkDir);
      fs.renameSync(this.file(id), path.join(this.parkDir, `${id}.json`));
      writeJsonAtomic(path.join(this.parkDir, `${id}.reason.json`), { reason, parkedAt: new Date().toISOString() });
    } catch (error) {
      console.error(`[QUEUE] Could not park ${id}: ${errLine(error)}`);
      return;
    }
    metrics.parkedInbound++;
    console.error(`[QUEUE] ${id} parked: ${reason}`);
    logEvent('error', 'Inbound Google Chat message parked', { error: reason });
  }

  private file(id: string): string {
    return path.join(this.dir, `${id}.json`);
  }
}
