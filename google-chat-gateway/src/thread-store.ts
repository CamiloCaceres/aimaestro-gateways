/**
 * Thread Context Store
 *
 * Maps AMP message IDs to Google Chat thread context so agent replies
 * can be routed back to the correct space, thread and bot. Each context also
 * records the agent on the other end: an agent reply is posted only if its
 * sender is that agent (outbound.ts).
 *
 * With a file path the store is saved on every change (atomic, mode 0600) and
 * loaded at start, so a restart does not orphan replies. Capped at maxEntries.
 */

import * as fs from 'fs';
import type { ThreadContext } from './types.js';
import { writeJsonAtomic } from './state.js';

/**
 * Google Chat DM threads can go quiet for weeks between messages. With a 24-hour
 * TTL the context expires while the conversation is still live, and the only
 * symptom is agent replies vanishing with a "No Chat context, skipping" log
 * line. 30 days is generous and costs little — the store holds one small
 * entry per thread.
 */
const DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export class ThreadStore {
  private store = new Map<string, ThreadContext>();
  private cleanupIntervalId: ReturnType<typeof setInterval> | null = null;
  private ttlMs: number;

  constructor(
    ttlMs: number = DEFAULT_TTL_MS,
    private filePath?: string,
    private maxEntries = 5000
  ) {
    this.ttlMs = ttlMs;
    if (filePath) this.load(filePath);
  }

  set(messageId: string, context: ThreadContext): void {
    this.store.delete(messageId);
    this.store.set(messageId, context);
    while (this.store.size > this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest === undefined) break;
      this.store.delete(oldest);
    }
    this.persist();
  }

  get(messageId: string): ThreadContext | undefined {
    const ctx = this.store.get(messageId);
    if (!ctx) return undefined;

    if (Date.now() - ctx.createdAt > this.ttlMs) {
      this.store.delete(messageId);
      return undefined;
    }

    return ctx;
  }

  /**
   * Find a thread context by space + thread resource name (the newest one). Used for thread
   * affinity: a human reply in a thread an agent already answers goes back to that agent. With
   * `agentAddress`, only a context recorded for that agent matches.
   */
  findByThread(space: string, thread: string, agentAddress?: string): ThreadContext | undefined {
    let found: ThreadContext | undefined;
    for (const ctx of this.store.values()) {
      if (ctx.space !== space || ctx.thread !== thread) continue;
      if (Date.now() - ctx.createdAt > this.ttlMs) continue;
      if (agentAddress && ctx.agentAddress?.toLowerCase() !== agentAddress.trim().toLowerCase()) continue;
      if (!found || ctx.createdAt >= found.createdAt) found = ctx;
    }
    return found;
  }

  /** Remove all expired entries. */
  cleanup(): void {
    const now = Date.now();
    let changed = false;
    for (const [key, ctx] of this.store) {
      if (now - ctx.createdAt > this.ttlMs) {
        this.store.delete(key);
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  /** Start periodic cleanup. */
  startCleanup(intervalMs: number = 60000): void {
    this.stopCleanup();
    this.cleanupIntervalId = setInterval(() => this.cleanup(), intervalMs);
    this.cleanupIntervalId.unref?.();
  }

  /** Stop periodic cleanup. */
  stopCleanup(): void {
    if (this.cleanupIntervalId !== null) {
      clearInterval(this.cleanupIntervalId);
      this.cleanupIntervalId = null;
    }
  }

  size(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }

  private persist(): void {
    if (this.filePath) this.save(this.filePath);
  }

  /** Save to a JSON file (the store's own file when none is given). */
  save(filePath: string | undefined = this.filePath): void {
    if (!filePath) return;
    try {
      writeJsonAtomic(filePath, Object.fromEntries(this.store));
    } catch (err) {
      console.error('[ThreadStore] Failed to save:', (err as Error).message);
    }
  }

  /** Load from a JSON file (also used once to import the pre-0.2 thread-store.json). */
  load(filePath: string): void {
    try {
      if (!fs.existsSync(filePath)) return;
      const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      const now = Date.now();
      const entries = Object.entries(data as Record<string, ThreadContext>)
        .filter(([, ctx]) => ctx && Number.isFinite(ctx.createdAt) && now - ctx.createdAt < this.ttlMs)
        .sort((a, b) => a[1].createdAt - b[1].createdAt)
        .slice(-this.maxEntries);
      for (const [key, context] of entries) this.store.set(key, context);
      console.log(`[ThreadStore] Loaded ${this.store.size} thread(s) from ${filePath}`);
    } catch (err) {
      console.error('[ThreadStore] Failed to load:', (err as Error).message);
    }
  }
}
