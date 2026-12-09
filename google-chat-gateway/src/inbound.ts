/**
 * Google Chat Gateway - Inbound (Chat -> firm app or AMP)
 *
 * Each bot (Chat app) has a Pub/Sub pull subscription. An event is parsed, de-duplicated on disk
 * (Pub/Sub is at-least-once and Chat can retry), written to the durable queue, and only then
 * acked. The queue worker calls handleEvent:
 *
 *   firm bot, DM          -> the firm app (FIRM_INBOUND_URL), unless an admin starts with @AIM:agent
 *   firm bot, space       -> admins reach AMP agents; everyone else gets the pointer line
 *   other bots / no firm  -> AMP agent by tag, thread affinity or default, as before
 *
 * Messages from other apps, and the app's own, are ignored so two bots cannot talk in a loop.
 */

import { PubSub, type Message } from '@google-cloud/pubsub';
import type { AMPRouteRequest, BotConfig, GatewayConfig } from './types.js';
import type { SecurityConfig } from './content-security.js';
import { sanitizeChatMessage } from './content-security.js';
import type { AgentResolver } from './agent-resolver.js';
import type { ThreadStore } from './thread-store.js';
import type { ChatClient } from './chat-client.js';
import type { DmDirectory } from './dm-directory.js';
import { parseChatEvent, isDirectMessage, type ChatEvent, type ChatUser } from './events.js';
import { chooseAgent } from './routing.js';
import { DedupeStore } from './dedupe.js';
import { InboundQueue, TransientError, type QueueEntry } from './inbound-queue.js';
import { collectAttachments, uploadAmpAttachment, type AmpAttachmentReference, type AttachmentChat, type DownloadedFile } from './attachments.js';
import { emailAllowed, firmGreeting, forwardToFirm, OUTSIDE_FIRM_NOTICE, type FirmRuntime } from './firm.js';
import { logEvent } from './api/activity-log.js';
import { errLine, clip } from './log-hygiene.js';

export interface BotRuntime {
  bot: BotConfig;
  chat: ChatClient;
  /** Stop listening. */
  stop: () => Promise<void>;
  connected: () => boolean;
}

export interface InboundDeps {
  config: GatewayConfig;
  resolver: AgentResolver;
  securityConfig: () => SecurityConfig;
  threadStore: ThreadStore;
  /** Disk dedupe (24 h). Memory-only when absent. */
  dedupe?: DedupeStore;
  /** Present when firm mode is on. */
  firm?: FirmRuntime;
  /** email -> Chat user id + DM space, so replies and agent-started messages can find the DM later. */
  dms?: DmDirectory;
}

export const AMP_DOWN_NOTICE = "I couldn't deliver your message to the agent. Try again in a moment.";
export const GENERIC_DOWN_NOTICE = "I couldn't deliver your message. Try again in a moment.";

/** Used when no store is given (tests). */
const memoryDedupe = new DedupeStore();

/** An admin's @AIM: tag must open the message to reach an AMP agent in firm mode. */
const LEADING_TAG = /^@AIM:[a-zA-Z0-9_@.-]+/i;

/** Short greeting when the app is added to a space or a DM is opened. */
export function greeting(bot: BotConfig, dm: boolean): string {
  if (bot.agent) {
    const name = bot.agent.split('@')[0];
    return dm
      ? `Hi, I'm connected to ${name}. Send me a message and ${name} will answer here.`
      : `Hi, I'm connected to ${name}. @mention me in this space and ${name} will answer in the thread.`;
  }
  return dm
    ? 'Hi, I connect you to AI Maestro agents. Send a message, or start it with @AIM:agent-name to pick the agent.'
    : 'Hi, @mention me in this space. Add @AIM:agent-name to pick the agent.';
}

/** Stable id of an event, for dedupe: the message name, else space + time (+ text). */
export function eventKey(event: ChatEvent): string {
  if (event.kind === 'message' && event.message) {
    return event.message.name || `${event.space.name}|${event.eventTime}|${event.message.text}`;
  }
  return `${event.kind}|${event.space.name}|${event.eventTime}`;
}

/** True when the user is on GCHAT_ADMINS (by email or users/ id). */
export function isAdmin(admins: string[] | undefined, user: ChatUser): boolean {
  if (!admins?.length) return false;
  return [user.email, user.name].some((id) => id && admins.includes(id.toLowerCase()));
}

function firmFor(deps: InboundDeps, bot: BotConfig): FirmRuntime | undefined {
  return deps.firm && deps.firm.config.botId === bot.id ? deps.firm : undefined;
}

/**
 * Handle one parsed event. Returns when it is handled; throws to have the queue retry it.
 * `once(key)` is true the first time per queued event (for notices that must not repeat).
 */
export async function handleEvent(
  deps: InboundDeps,
  bot: BotConfig,
  chat: AttachmentChat,
  event: ChatEvent,
  once: (key: string) => boolean = () => true
): Promise<void> {
  const firm = firmFor(deps, bot);
  const dms = deps.dms ?? firm?.dms;
  // Only from a message the person sent: when an admin installs the app for someone, the ADDED_TO_SPACE
  // event can name the admin, which would map the admin's email to someone else's DM.
  if (dms && event.kind === 'message' && event.user.type !== 'BOT' && event.user.email && isDirectMessage(event.space)) {
    dms.note(bot.id, event.user.email, event.user.name, event.space.name);
  }

  if (event.kind === 'added') {
    const dm = isDirectMessage(event.space);
    await chat.postMessage(event.space.name, firm ? firmGreeting(firm.config, dm) : greeting(bot, dm));
    logEvent('inbound', `Bot ${bot.id} added to ${event.space.displayName || event.space.name}`, {
      from: event.user.displayName,
    });
    return;
  }
  if (event.kind !== 'message' || !event.message) return;

  // Other apps' messages (and our own) never reach an agent.
  if (event.user.type === 'BOT') return;

  const dedupe = deps.dedupe ?? memoryDedupe;
  const doneKey = `done:${bot.id}:${eventKey(event)}`;
  if (dedupe.has(doneKey)) return;
  await routeMessage(deps, bot, chat, event, firm, once);
  dedupe.mark(doneKey);
}

async function routeMessage(
  deps: InboundDeps,
  bot: BotConfig,
  chat: AttachmentChat,
  event: ChatEvent,
  firm: FirmRuntime | undefined,
  once: (key: string) => boolean
): Promise<void> {
  const { config } = deps;
  const message = event.message!;
  const space = event.space.name;
  const thread = message.thread || undefined;
  const text = message.argumentText.trim();
  if (!text && message.attachments.length === 0) return;

  const admin = isAdmin(config.admins, event.user);
  const dm = isDirectMessage(event.space);

  if (firm) {
    if (!dm && !admin) {
      await chat.postMessage(space, firm.config.groupPointer, thread);
      return;
    }
    if (dm && !(admin && LEADING_TAG.test(text))) {
      if (!emailAllowed(event.user.email, firm.config.emailDomains) && !admin) {
        await chat.postMessage(space, OUTSIDE_FIRM_NOTICE, thread);
        logEvent('inbound', 'Google Chat DM from outside the firm domains refused', { from: event.user.displayName });
        return;
      }
      const files = await collectAttachments(chat, event, once);
      if (files === null) return;
      if (!text && files.length === 0) return;
      await forwardToFirm(firm, chat, event, text, files);
      return;
    }
  }

  // AMP. In a firm DM only an explicit tag gets here, so no thread affinity there.
  const threadAgent = thread && !(firm && dm) ? deps.threadStore.findByThread(space, thread)?.agentAddress : undefined;
  const choice = chooseAgent(bot, text, threadAgent, config.amp.defaultAgent);
  if (!choice.agent) {
    await chat.postMessage(space, firm ? firm.config.groupPointer : 'Start the message with @AIM:agent-name to pick an agent.', thread);
    return;
  }
  const { address } = deps.resolver.lookupAgent(choice.agent);

  const files = await collectAttachments(chat, event, once);
  if (files === null) return;

  try {
    await sendToAgent(deps, bot, address, choice.message, event, files);
  } catch (error) {
    const msg = (error as Error).message;
    let reply: string;
    if (msg.startsWith('agent_not_found')) {
      reply = `I couldn't find an agent called "${choice.agent.split('@')[0]}".`;
    } else if (msg.startsWith('rate_limited')) {
      reply = 'The agent is receiving too many messages right now. Try again in a moment.';
    } else {
      // Maestro down or erroring: the queue retries, and tells the sender if it gives up.
      console.error(`[INBOUND] ${bot.id} -> ${address} failed: ${errLine(error)}`);
      logEvent('error', `Failed to route Chat message to ${address}`, { error: errLine(error) });
      throw new TransientError(`AMP route to ${address} failed: ${errLine(error)}`, AMP_DOWN_NOTICE);
    }
    console.error(`[INBOUND] ${bot.id} -> ${address} failed: ${errLine(error)}`);
    logEvent('error', `Failed to route Chat message to ${address}`, { error: errLine(error) });
    await chat.postMessage(space, reply, thread).catch(() => {});
  }
}

async function sendToAgent(
  deps: InboundDeps,
  bot: BotConfig,
  targetAddress: string,
  text: string,
  event: ChatEvent,
  files: DownloadedFile[] = []
): Promise<void> {
  const { config } = deps;
  const message = event.message!;
  const userName = event.user.displayName;
  const { sanitized, trust, flags } = sanitizeChatMessage(
    text,
    [event.user.name, event.user.email],
    userName,
    deps.securityConfig()
  );

  if (flags.length > 0) {
    console.log(`[SECURITY] ${flags.length} injection pattern(s) flagged from ${userName} (trust: ${trust.level})`);
    logEvent('security', `Injection patterns flagged from ${userName}`, {
      from: userName,
      to: targetAddress,
      subject: clip(text),
      securityFlags: flags.map((f) => `${f.category}: ${f.match}`),
    });
  }

  const attachments: AmpAttachmentReference[] = [];
  for (const [i, file] of files.entries()) {
    attachments.push(await uploadAmpAttachment(config, file, `gchat-attachment-${i + 1}`));
  }

  const ampRequest: AMPRouteRequest = {
    to: targetAddress,
    subject: `Google Chat message from ${userName}`,
    priority: 'normal',
    payload: {
      type: 'request',
      message: sanitized,
      ...(attachments.length ? { attachments } : {}),
      context: {
        channel: {
          type: 'google-chat',
          sender: userName,
          sender_id: event.user.name,
          thread_id: event.space.name,
          bridge_agent: config.amp.agentAddress,
          received_at: new Date().toISOString(),
        },
        gchat: { bot: bot.id, space: event.space.name, thread: message.thread, user: userName },
        security: {
          trust: trust.level,
          source: 'google-chat',
          scanned: true,
          injection_flags: flags.map((f) => f.category),
          wrapped: trust.level !== 'operator',
          scanned_at: new Date().toISOString(),
        },
      },
    },
  };

  const response = await fetch(`${config.amp.maestroUrl}/api/v1/route`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.amp.apiKey}` },
    body: JSON.stringify(ampRequest),
    signal: AbortSignal.timeout(config.polling.timeoutMs),
  });

  if (!response.ok) {
    const errorBody = await response.text().catch(() => '');
    if (response.status === 404) throw new Error(`agent_not_found: ${targetAddress}`);
    if (response.status === 429) throw new Error(`rate_limited: ${targetAddress}`);
    throw new Error(`AMP route failed (${response.status}): ${errorBody}`);
  }

  const result = await response.json();

  if (result.id) {
    deps.threadStore.set(result.id, {
      botId: bot.id,
      space: event.space.name,
      thread: message.thread,
      user: event.user.name,
      userName,
      ampMessageId: result.id,
      createdAt: Date.now(),
      // The only sender whose reply may be posted back here (outbound owner check).
      agentAddress: targetAddress,
    });
  }

  console.log(`[-> ${targetAddress}] Message from ${userName} via ${bot.id} (trust: ${trust.level}): ${clip(text, 50)}`);
  logEvent('inbound', `Google Chat message routed: ${userName} -> ${targetAddress.split('@')[0]}`, {
    from: userName,
    to: targetAddress,
    subject: clip(text),
    ampMessageId: result.id,
    deliveryStatus: result.status,
  });
}

/**
 * Accept one Pub/Sub payload: parse, drop what is ignored or already seen, write to the queue.
 * Returns true when queued. Throws on a disk error (the caller nacks, Pub/Sub redelivers).
 */
export function acceptEvent(deps: InboundDeps, queue: InboundQueue, bot: BotConfig, raw: unknown): boolean {
  const event = parseChatEvent(raw);
  if (event.kind !== 'message' && event.kind !== 'added') return false;
  if (event.kind === 'message' && event.user.type === 'BOT') return false;
  const dedupe = deps.dedupe ?? memoryDedupe;
  const key = eventKey(event);
  const seenKey = `queued:${bot.id}:${key}`;
  if (dedupe.has(seenKey)) return false;
  queue.enqueue(bot.id, key, event.space.name, raw);
  dedupe.mark(seenKey);
  return true;
}

/** Queue worker body: run one queued event through handleEvent with its bot. */
export async function processQueued(
  deps: InboundDeps,
  runtimes: Pick<BotRuntime, 'bot' | 'chat'>[],
  entry: QueueEntry,
  once: (key: string) => boolean
): Promise<void> {
  const rt = runtimes.find((r) => r.bot.id === entry.bot);
  if (!rt) throw new TransientError(`bot "${entry.bot}" is not configured`);
  await handleEvent(deps, rt.bot, rt.chat, parseChatEvent(entry.event), once);
}

/** When the queue gives up on a message: tell the sender once, in the thread. */
export async function noticeParked(runtimes: Pick<BotRuntime, 'bot' | 'chat'>[], entry: QueueEntry): Promise<void> {
  const rt = runtimes.find((r) => r.bot.id === entry.bot);
  const event = parseChatEvent(entry.event);
  if (!rt || event.kind !== 'message' || !event.message || !event.space.name) return;
  await rt.chat.postMessage(event.space.name, entry.notice || GENERIC_DOWN_NOTICE, event.message.thread || undefined);
}

/** Subscribe one bot to its Pub/Sub subscription. Events are queued durably, then acked. */
export function startBot(deps: InboundDeps, bot: BotConfig, chat: ChatClient, queue: InboundQueue): BotRuntime {
  const pubsub = new PubSub({ projectId: bot.projectId, keyFilename: bot.credentialsFile });
  const subscription = pubsub.subscription(bot.subscriptionId, {
    // Accepting is a disk write; the slow work happens in the queue worker.
    flowControl: { maxMessages: 10 },
  });
  let connected = true;

  subscription.on('message', (m: Message) => {
    connected = true;
    let raw: unknown;
    try {
      raw = JSON.parse(m.data.toString('utf-8'));
    } catch (error) {
      // Unreadable forever: ack so it does not come back.
      m.ack();
      logEvent('error', `Unreadable Pub/Sub message on bot ${bot.id}`, { error: errLine(error) });
      return;
    }
    try {
      acceptEvent(deps, queue, bot, raw);
      m.ack();
    } catch (error) {
      // Not on disk: let Pub/Sub deliver it again.
      m.nack();
      console.error(`[INBOUND] ${bot.id} could not queue an event: ${errLine(error)}`);
      logEvent('error', `Could not queue a Chat event on bot ${bot.id}`, { error: errLine(error) });
    }
  });

  subscription.on('error', (error: Error) => {
    connected = false;
    // The client library reconnects by itself; log one line, not a stack.
    console.error(`[PUBSUB] ${bot.id} subscription error: ${errLine(error)}`);
    logEvent('error', `Pub/Sub error on bot ${bot.id}`, { error: errLine(error) });
  });

  console.log(`[PUBSUB] ${bot.id}: listening on ${bot.projectId}/${bot.subscriptionId}` + (bot.agent ? ` (dedicated to ${bot.agent})` : ' (shared, @AIM: tags)'));

  return {
    bot,
    chat,
    connected: () => connected,
    stop: async () => {
      await subscription.close().catch(() => {});
      await pubsub.close().catch(() => {});
    },
  };
}
