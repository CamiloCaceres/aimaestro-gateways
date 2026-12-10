/**
 * Firm mode.
 *
 * Inbound: a staff DM is POSTed to the firm app (FIRM_INBOUND_URL), which hands it to that
 * person's agent. The firm app answers later through POST /api/firm/deliver, which this file also
 * serves: find the person's DM with the app, convert the Markdown, post with an idempotent
 * requestId, in the Chat thread the conversation started in when we know it.
 *
 * Firm-bound text is not wrapped in <external-content> (staff are authenticated people to the
 * firm); it is still scanned and the flags travel with it.
 */

import { createHash, timingSafeEqual } from 'crypto';
import type { Request, Response } from 'express';
import type { FirmConfig } from './types.js';
import type { ChatEvent } from './events.js';
import { splitChars, type ChatClient } from './chat-client.js';
import { DmDirectory } from './dm-directory.js';
import { scanForInjection } from './content-security.js';
import { PermanentError, TransientError } from './inbound-queue.js';
import type { DownloadedFile } from './attachments.js';
import { isGlobalFailure } from './retry-policy.js';
import { readJson, writeJsonAtomic } from './state.js';
import { logEvent } from './api/activity-log.js';
import { errLine, clip } from './log-hygiene.js';
import { metrics } from './metrics.js';
import { SPACE_NAME } from './config.js';

export const FIRM_DOWN_NOTICE = "I couldn't reach the firm app. Try again in a moment.";
export const OUTSIDE_FIRM_NOTICE = "Sorry, I can only help people with a firm account. Please message me from your work account.";
export const FIRM_TIMEOUT_MS = 30_000;
const MAX_PART_CHARS = 4000;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** `ana@firm.com` -> `a***@firm.com`, for logs. */
export function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at < 1) return email ? '***' : '(no email)';
  return `${email[0]}***${email.slice(at)}`;
}

export function emailAllowed(email: string, domains: string[]): boolean {
  const e = email.trim().toLowerCase();
  if (!EMAIL.test(e)) return false;
  return domains.includes(e.slice(e.lastIndexOf('@') + 1));
}

export function firmGreeting(firm: FirmConfig, dm: boolean): string {
  if (!dm) return firm.groupPointer;
  const app = firm.appUrl ? ` (${firm.appUrl})` : '';
  return `Hi! I'm ${firm.appName}. Message me here and your agent will answer, the same conversation as in the app${app}.`;
}

/**
 * Firm Markdown to Google Chat text: `[text](https://url)` -> `<https://url|text>`, and
 * `**bold**` -> `*bold*` (boldStyle 'single'). Code spans and fenced blocks are left alone.
 */
export function markdownToChat(md: string, boldStyle: 'single' | 'double' = 'single'): string {
  // 'double': the app's markup syntax is standard Markdown (Chat API configuration), which renders [text](url) and **bold** as written.
  if (boldStyle === 'double') return md;
  return md
    .split(/(```[\s\S]*?```|`[^`\n]+`)/g)
    .map((part, i) => {
      if (i % 2 === 1) return part;
      let out = part.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, text: string, url: string) => `<${url}|${text}>`);
      if (boldStyle === 'single') out = out.replace(/\*\*(?=\S)([^*\n]*?\S)\*\*/g, '*$1*');
      return out;
    })
    .join('');
}

/** Chat requestId for a firm message: the id itself when it is plain, else a hash of it. */
export function deliveryRequestId(messageId: string, part: number): string {
  const id = /^[A-Za-z0-9._:-]{1,100}$/.test(messageId)
    ? messageId
    : createHash('sha256').update(messageId).digest('hex').slice(0, 32);
  return part === 0 ? `firm-${id}` : `firm-${id}-${part + 1}`;
}

/** Firm thread id -> the Chat thread it lives in. Persisted, capped, 30-day TTL. */
export class FirmThreadMap {
  private map = new Map<string, { space: string; thread: string; at: number }>();

  constructor(
    private filePath?: string,
    private ttlMs = 30 * 24 * 60 * 60 * 1000,
    private maxEntries = 5000
  ) {
    if (!filePath) return;
    const data = readJson<Record<string, { space: string; thread: string; at: number }>>(filePath) ?? {};
    const now = Date.now();
    for (const [k, v] of Object.entries(data).sort((a, b) => a[1].at - b[1].at)) {
      if (v && typeof v.space === 'string' && typeof v.thread === 'string' && now - v.at < ttlMs) this.map.set(k, v);
    }
  }

  get(firmThread: string): { space: string; thread: string } | undefined {
    const v = this.map.get(firmThread);
    if (!v || Date.now() - v.at >= this.ttlMs) return undefined;
    return { space: v.space, thread: v.thread };
  }

  set(firmThread: string, space: string, thread: string): void {
    const prev = this.map.get(firmThread);
    if (prev && prev.space === space && prev.thread === thread && Date.now() - prev.at < 60 * 60 * 1000) return;
    this.map.delete(firmThread);
    this.map.set(firmThread, { space, thread, at: Date.now() });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
    if (this.filePath) writeJsonAtomic(this.filePath, Object.fromEntries(this.map));
  }

  size(): number {
    return this.map.size;
  }
}

export interface FirmRuntime {
  config: FirmConfig;
  threads: FirmThreadMap;
  /** email -> Chat user id and DM space, on disk. Filled by every human event in a DM. */
  dms: DmDirectory;
}

export function createFirmRuntime(config: FirmConfig, threadsFile?: string, dms: DmDirectory = new DmDirectory()): FirmRuntime {
  return { config, threads: new FirmThreadMap(threadsFile), dms };
}

/**
 * POST one DM to the firm app. Returns normally when the message is handled (sent, or refused
 * with a reply posted); throws TransientError to retry, PermanentError to park.
 */
export async function forwardToFirm(
  firm: FirmRuntime,
  chat: Pick<ChatClient, 'postMessage'>,
  event: ChatEvent,
  text: string,
  files: DownloadedFile[],
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  const message = event.message!;
  const email = event.user.email.trim().toLowerCase();
  const space = event.space.name;
  const thread = message.thread || undefined;
  firm.dms.note(firm.config.botId, email, event.user.name, space);

  const flags = scanForInjection(text);
  if (flags.length > 0) {
    console.log(`[SECURITY] ${flags.length} injection pattern(s) flagged from ${maskEmail(email)} (firm-bound): ${flags.map((f) => f.category).join(', ')}`);
    logEvent('security', `Injection patterns flagged from ${maskEmail(email)}`, {
      from: maskEmail(email),
      to: 'firm',
      subject: clip(text),
      securityFlags: flags.map((f) => `${f.category}: ${f.pattern}`),
    });
  }

  const body = {
    email,
    text,
    message_name: message.name,
    space,
    attachments: files.map((f) => ({ filename: f.filename, mime: f.mime, data_base64: f.bytes.toString('base64') })),
    security_flags: [...new Set(flags.map((f) => f.category))],
  };

  let res: globalThis.Response;
  try {
    res = await fetchImpl(firm.config.inboundUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${firm.config.token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(FIRM_TIMEOUT_MS),
    });
  } catch (error) {
    throw new TransientError(`firm app unreachable: ${errLine(error)}`, FIRM_DOWN_NOTICE);
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const reply = typeof data.reply === 'string' ? data.reply.trim() : '';

  const clientError = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
  if ((res.ok && data.status === 'refused') || (clientError && reply)) {
    if (reply) await chat.postMessage(space, reply, firm.config.replyInThread ? thread : undefined);
    metrics.firmRefusals++;
    console.log(`[firm] refused ${maskEmail(email)} (${res.status})`);
    logEvent('inbound', `Firm app refused a message from ${maskEmail(email)}`, { from: maskEmail(email), deliveryStatus: `refused ${res.status}` });
    return;
  }
  if (res.ok) {
    if (typeof data.thread === 'string' && data.thread && message.thread) {
      firm.threads.set(data.thread, space, message.thread);
    }
    metrics.firmForwards++;
    console.log(`[-> firm] ${maskEmail(email)}${files.length ? ` (+${files.length} file(s))` : ''}: ${clip(text, 50)}`);
    logEvent('inbound', `Google Chat DM forwarded to the firm app: ${maskEmail(email)}`, {
      from: maskEmail(email),
      to: typeof data.agent === 'string' ? data.agent : 'firm',
      subject: clip(text),
      deliveryStatus: String(data.status ?? res.status),
    });
    return;
  }

  if (clientError) throw new PermanentError(`firm app rejected the message (${res.status})`, FIRM_DOWN_NOTICE);
  throw new TransientError(`firm app answered ${res.status}`, FIRM_DOWN_NOTICE);
}

/** Bearer check without leaking the token length or content through timing. */
export function bearerMatches(header: string | undefined, token: string): boolean {
  const a = createHash('sha256').update(header || '').digest();
  const b = createHash('sha256').update(`Bearer ${token}`).digest();
  return timingSafeEqual(a, b);
}

export interface DeliverDeps {
  firm: FirmRuntime;
  chat: Pick<ChatClient, 'findDirectMessage' | 'createMessage'>;
}

function chatFailure(res: Response, error: unknown): void {
  const detail = errLine(error);
  const status = (error as { httpStatus?: number }).httpStatus ?? 0;
  if (status >= 500 || isGlobalFailure(error)) {
    res.status(502).json({ error: 'chat_unavailable', detail });
  } else {
    res.status(422).json({ error: 'chat_rejected', detail });
  }
}

/** POST /api/firm/deliver: body { email, text, message_id, agent, thread }. */
export function createFirmDeliverHandler(deps: DeliverDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      await deliver(deps, req, res);
    } catch (error) {
      console.error(`[firm deliver] unexpected error: ${errLine(error)}`);
      if (!res.headersSent) res.status(500).json({ error: 'internal', detail: errLine(error) });
    }
  };
}

async function deliver(deps: DeliverDeps, req: Request, res: Response): Promise<void> {
  const { firm, chat } = deps;
  if (!bearerMatches(req.headers.authorization, firm.config.token)) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  const b = (req.body ?? {}) as Record<string, unknown>;
  const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : '';
  const text = typeof b.text === 'string' ? b.text : '';
  const messageId = typeof b.message_id === 'string' || typeof b.message_id === 'number' ? String(b.message_id).trim() : '';
  const firmThread = typeof b.thread === 'string' || typeof b.thread === 'number' ? String(b.thread).trim() : '';
  const agent = typeof b.agent === 'string' ? b.agent : '';
  if (!EMAIL.test(email) || !text.trim() || !messageId) {
    res.status(400).json({ error: 'bad_request', detail: 'email, text and message_id are required' });
    return;
  }
  if (!emailAllowed(email, firm.config.emailDomains)) {
    res.status(403).json({ error: 'domain_not_allowed', detail: `${email} is outside FIRM_EMAIL_DOMAINS` });
    return;
  }

  const bot = firm.config.botId;
  let space = firm.dms.space(bot, email);
  const cached = Boolean(space);
  if (!space) {
    // App auth can only find a DM by user id, which we learn when the person first writes or opens the app.
    const user = firm.dms.user(bot, email);
    if (!user) {
      res.status(409).json({ error: 'no_dm', detail: `${email} has not opened a chat with the app` });
      return;
    }
    try {
      space = await chat.findDirectMessage(user);
    } catch (error) {
      if ((error as { httpStatus?: number }).httpStatus === 404) {
        res.status(409).json({ error: 'no_dm', detail: `${email} has not opened a chat with the app` });
        return;
      }
      chatFailure(res, error);
      return;
    }
    firm.dms.setSpace(bot, email, space);
  }

  // A DM reads as one conversation: answers go inline, not as thread replies, unless FIRM_REPLY_IN_THREAD=true.
  const mapped = firmThread && firm.config.replyInThread ? firm.threads.get(firmThread) : undefined;
  let thread = mapped && mapped.space === space ? mapped.thread : undefined;
  const parts = splitChars(markdownToChat(text, firm.config.boldStyle), MAX_PART_CHARS);
  let first = '';
  try {
    for (let i = 0; i < parts.length; i++) {
      const posted = await chat.createMessage(space, parts[i], { thread, requestId: deliveryRequestId(messageId, i) });
      if (!first) first = posted.name;
      if (posted.thread && firm.config.replyInThread) thread = posted.thread;
    }
  } catch (error) {
    // A cached DM space can go stale (app removed and re-added): look it up again next time.
    const stale = cached && (error as { httpStatus?: number }).httpStatus === 404;
    if (stale) firm.dms.forgetSpace(bot, email);
    console.error(`[firm deliver] ${maskEmail(email)} message ${clip(messageId, 40)} failed: ${errLine(error)}`);
    if (stale) res.status(502).json({ error: 'chat_unavailable', detail: 'cached DM space is gone; retry' });
    else chatFailure(res, error);
    return;
  }
  if (firmThread && thread && !mapped) firm.threads.set(firmThread, space, thread);

  metrics.firmDeliveries++;
  console.log(`[firm -> Chat] ${agent ? `${clip(agent, 40)} -> ` : ''}${maskEmail(email)} (${parts.length} part(s))`);
  logEvent('outbound', `Firm reply delivered to ${maskEmail(email)}`, {
    from: agent || 'firm',
    to: maskEmail(email),
    subject: clip(text),
    deliveryStatus: 'delivered',
  });
  res.json({ name: first });
}


// ---- space post ---------------------------------------------------------------

export interface SpacePostDeps {
  firm: FirmRuntime;
  chat: Pick<ChatClient, 'createMessage'>;
}

/** Chat requestId for a space post: its own prefix, so a post id never meets a DM delivery's id. */
export function spacePostRequestId(postId: string, part: number): string {
  return deliveryRequestId(postId, part).replace(/^firm-/, 'firm-post-');
}

/**
 * POST /api/firm/space-post: body { space, text, post_id }. The firm app posts one announcement (What's new) into a space
 * the Chat app is a member of, as the app, a new message (no thread). Same token as /api/firm/deliver. post_id makes it
 * idempotent: Google returns the message already made with that requestId, so a retry never posts twice.
 */
export function createFirmSpacePostHandler(deps: SpacePostDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      await spacePost(deps, req, res);
    } catch (error) {
      console.error(`[firm space-post] unexpected error: ${errLine(error)}`);
      if (!res.headersSent) res.status(500).json({ error: 'internal', detail: errLine(error) });
    }
  };
}

async function spacePost(deps: SpacePostDeps, req: Request, res: Response): Promise<void> {
  const { firm, chat } = deps;
  if (!bearerMatches(req.headers.authorization, firm.config.token)) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  const b = (req.body ?? {}) as Record<string, unknown>;
  const space = typeof b.space === 'string' ? b.space.trim() : '';
  const text = typeof b.text === 'string' ? b.text : '';
  const postId = typeof b.post_id === 'string' || typeof b.post_id === 'number' ? String(b.post_id).trim() : '';
  if (!SPACE_NAME.test(space) || !text.trim() || !postId) {
    res.status(400).json({ error: 'bad_request', detail: 'space (spaces/AAAA), text and post_id are required' });
    return;
  }
  if (firm.config.postSpaces.length && !firm.config.postSpaces.includes(space)) {
    res.status(403).json({ error: 'space_not_allowed', detail: `${space} is not in FIRM_POST_SPACES` });
    return;
  }

  const parts = splitChars(markdownToChat(text, firm.config.boldStyle), MAX_PART_CHARS);
  let first = '';
  let thread: string | undefined;
  try {
    for (let i = 0; i < parts.length; i++) {
      // A long post stays together: later parts reply in the first part's thread.
      const posted = await chat.createMessage(space, parts[i], { thread, requestId: spacePostRequestId(postId, i) });
      if (!first) first = posted.name;
      if (posted.thread) thread = posted.thread;
    }
  } catch (error) {
    const status = (error as { httpStatus?: number }).httpStatus ?? 0;
    console.error(`[firm space-post] ${space} post ${clip(postId, 40)} failed: ${errLine(error)}`);
    if (status === 403 || status === 404) {
      res.status(409).json({ error: 'not_in_space', detail: `the app cannot post in ${space}: add the Chat app to the space` });
      return;
    }
    chatFailure(res, error);
    return;
  }

  metrics.firmSpacePosts++;
  console.log(`[firm -> Chat space] ${space} (${parts.length} part(s))`);
  logEvent('outbound', `Firm post to space ${space}`, { from: 'firm', to: space, subject: clip(text), deliveryStatus: 'delivered' });
  res.json({ name: first });
}
