/**
 * Who has a DM with which bot: email -> Chat user id (users/123) and DM space, kept on disk.
 *
 * Chat's spaces:findDirectMessage refuses an email under app (service account) auth ("doesn't
 * support access to user information using email aliases"): it needs users/{id}. Every human
 * event in a DM carries both the email and the id, so we note them here and look DMs up by id.
 */

import { readJson, writeJsonAtomic } from './state.js';

interface Entry {
  user: string;
  space?: string;
  at: number;
}

export class DmDirectory {
  private map = new Map<string, Entry>();

  constructor(private readonly filePath?: string, private readonly maxEntries = 20000) {
    if (!filePath) return;
    const saved = readJson<Record<string, Entry>>(filePath);
    if (saved && typeof saved === 'object') {
      for (const [k, v] of Object.entries(saved)) {
        if (v && typeof v.user === 'string') this.map.set(k, { user: v.user, space: typeof v.space === 'string' ? v.space : undefined, at: Number(v.at) || 0 });
      }
    }
  }

  private key(botId: string, email: string): string {
    return `${botId}|${email.trim().toLowerCase()}`;
  }

  /** Record a person seen in a DM with this bot. Writes only on change. */
  note(botId: string, email: string, user: string, space?: string): void {
    if (!email || !/^users\/[A-Za-z0-9_-]+$/.test(user)) return;
    const k = this.key(botId, email);
    const prev = this.map.get(k);
    if (prev && prev.user === user && prev.space === (space ?? prev.space)) return;
    this.map.delete(k);
    this.map.set(k, { user, space: space ?? prev?.space, at: Date.now() });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
    this.save();
  }

  space(botId: string, email: string): string | undefined {
    return this.map.get(this.key(botId, email))?.space;
  }

  user(botId: string, email: string): string | undefined {
    return this.map.get(this.key(botId, email))?.user;
  }

  setSpace(botId: string, email: string, space: string): void {
    const e = this.map.get(this.key(botId, email));
    if (!e || e.space === space) return;
    e.space = space;
    this.save();
  }

  /** The DM space went stale (app removed): keep the user id, look the space up again. */
  forgetSpace(botId: string, email: string): void {
    const e = this.map.get(this.key(botId, email));
    if (!e || !e.space) return;
    e.space = undefined;
    this.save();
  }

  size(): number {
    return this.map.size;
  }

  private save(): void {
    if (this.filePath) writeJsonAtomic(this.filePath, Object.fromEntries(this.map));
  }
}
