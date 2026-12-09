/**
 * Google Chat REST client (app authentication, scope chat.bot).
 *
 * The app posts as ITSELF (its configured name and avatar). Google gives a Chat app no way to
 * post under another name, so a different identity means a different Chat app (see types.ts).
 * Plain fetch with a google-auth-library token: no googleapis dependency.
 */

import { GoogleAuth, Impersonated } from 'google-auth-library';

const CHAT_API = 'https://chat.googleapis.com/v1';
const SCOPE = 'https://www.googleapis.com/auth/chat.bot';

/** Messages are capped at 32,000 bytes. Stay well under it and break on paragraph/line ends. */
export const MAX_MESSAGE_BYTES = 28000;

/** A failed Chat API call. `data.error` carries Google's status string so retry-policy can read it. */
export class ChatApiError extends Error {
  readonly httpStatus: number;
  readonly data: { error?: string };
  constructor(httpStatus: number, status: string | undefined, message: string) {
    super(message);
    this.name = 'ChatApiError';
    this.httpStatus = httpStatus;
    this.data = { error: status };
  }
}

/** An attachment over the size limit (checked from Content-Length, then while reading). */
export class AttachmentTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AttachmentTooLargeError';
  }
}

export interface PostedMessage {
  /** `spaces/AAAA/messages/CCCC` */
  name: string;
  /** `spaces/AAAA/threads/BBBB` */
  thread: string;
}

export interface ChatTransport {
  token(): Promise<string>;
  fetch: typeof fetch;
}

/**
 * Split text into chunks of at most `maxBytes` UTF-8 bytes, preferring paragraph, then line,
 * then word boundaries. Never splits a character.
 */
export function splitMessage(text: string, maxBytes: number = MAX_MESSAGE_BYTES): string[] {
  const enc = new TextEncoder();
  return splitBy(text, maxBytes, (s) => enc.encode(s).length);
}

/** Same as splitMessage, measured in characters (code units): firm replies are kept to 4000. */
export function splitChars(text: string, maxChars: number): string[] {
  return splitBy(text, maxChars, (s) => s.length);
}

function splitBy(text: string, max: number, size: (s: string) => number): string[] {
  if (size(text) <= max) return [text];

  const chunks: string[] = [];
  let rest = text;
  while (size(rest) > max) {
    // Largest prefix (by characters) that fits.
    let lo = 1;
    let hi = rest.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (size(rest.slice(0, mid)) <= max) lo = mid;
      else hi = mid - 1;
    }
    let cut = lo;
    const head = rest.slice(0, cut);
    const boundary = Math.max(head.lastIndexOf('\n\n'), head.lastIndexOf('\n'), head.lastIndexOf(' '));
    if (boundary > cut * 0.5) cut = boundary;
    // Do not cut inside a surrogate pair.
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).replace(/^\s+/, '');
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/** Turn a Google error body into a ChatApiError. Re-labels "API switched off" as a global failure. */
export function toChatError(httpStatus: number, body: string): ChatApiError {
  let status: string | undefined;
  let message = body.slice(0, 300);
  try {
    const err = JSON.parse(body)?.error;
    if (err) {
      status = typeof err.status === 'string' ? err.status : undefined;
      message = typeof err.message === 'string' ? err.message : message;
      const reasons: string[] = (err.details ?? [])
        .map((d: { reason?: unknown }) => d?.reason)
        .filter((r: unknown): r is string => typeof r === 'string');
      if (reasons.includes('SERVICE_DISABLED')) status = 'SERVICE_DISABLED';
      else if (reasons.includes('ACCESS_TOKEN_SCOPE_INSUFFICIENT')) status = 'SCOPE_INSUFFICIENT';
    }
  } catch {
    // Not JSON (a proxy page, say): keep the raw text.
  }
  return new ChatApiError(httpStatus, status, `Chat API ${httpStatus} ${status ?? ''}: ${message}`.trim());
}

export class ChatClient {
  constructor(private transport: ChatTransport, private timeoutMs = 15000) {}

  /**
   * Credentials come from a key file, or from the machine (ADC). With `impersonate` set to a service
   * account email, the machine's own login is used to mint short-lived `chat.bot` tokens for that
   * account (IAM Credentials API), so no key file is needed on a cloud VM: a VM token carries only the
   * broad cloud-platform scope, which the Chat API refuses.
   */
  static fromCredentials(credentialsFile?: string, impersonate?: string): ChatClient {
    const auth = new GoogleAuth({
      keyFile: credentialsFile,
      scopes: impersonate ? ['https://www.googleapis.com/auth/cloud-platform'] : [SCOPE],
    });
    let impersonated: Impersonated | undefined;
    return new ChatClient({
      token: async () => {
        const source = await auth.getClient();
        let t;
        if (impersonate) {
          impersonated ??= new Impersonated({
            sourceClient: source as never,
            targetPrincipal: impersonate,
            targetScopes: [SCOPE],
            delegates: [],
            lifetime: 3600,
          });
          t = await impersonated.getAccessToken();
        } else {
          t = await source.getAccessToken();
        }
        if (!t.token) throw new ChatApiError(401, 'UNAUTHENTICATED', 'no access token from Google credentials');
        return t.token;
      },
      fetch: (...a) => fetch(...a),
    });
  }

  private async call<T>(method: string, pathAndQuery: string, body?: unknown): Promise<T> {
    const res = await this.transport.fetch(`${CHAT_API}/${pathAndQuery}`, {
      method,
      headers: {
        Authorization: `Bearer ${await this.transport.token()}`,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) throw toChatError(res.status, text);
    return (text ? JSON.parse(text) : {}) as T;
  }

  /**
   * Post text to a space. `thread` is a thread resource name to reply in; without it the
   * message starts a new thread. Long text goes out as several messages in the same thread.
   * Returns the FIRST message posted.
   */
  async postMessage(space: string, text: string, thread?: string): Promise<PostedMessage> {
    let first: PostedMessage | undefined;
    let threadName = thread;
    for (const chunk of splitMessage(text)) {
      const posted = await this.createMessage(space, chunk, { thread: threadName });
      first ??= posted;
      threadName = posted.thread || threadName;
    }
    return first!;
  }

  /**
   * Post one message (no splitting). `thread` replies in that thread (or starts a new one if it is
   * gone). `requestId` makes the call idempotent: Google returns the message already created with
   * that id; a 409 ALREADY_EXISTS is read as success too (`duplicate`, name unknown).
   */
  async createMessage(
    space: string,
    text: string,
    opts: { thread?: string; requestId?: string } = {}
  ): Promise<PostedMessage & { duplicate?: boolean }> {
    const params = new URLSearchParams();
    if (opts.thread) params.set('messageReplyOption', 'REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD');
    if (opts.requestId) params.set('requestId', opts.requestId);
    const query = params.size ? `?${params}` : '';
    const body: Record<string, unknown> = { text };
    if (opts.thread) body.thread = { name: opts.thread };
    try {
      const msg = await this.call<{ name?: string; thread?: { name?: string } }>('POST', `${space}/messages${query}`, body);
      return { name: msg.name ?? '', thread: msg.thread?.name ?? opts.thread ?? '' };
    } catch (error) {
      if (
        opts.requestId &&
        error instanceof ChatApiError &&
        (error.httpStatus === 409 || error.data.error === 'ALREADY_EXISTS')
      ) {
        return { name: '', thread: opts.thread ?? '', duplicate: true };
      }
      throw error;
    }
  }

  /**
   * Download an uploaded attachment (`attachmentDataRef.resourceName`) as the app, through the
   * media API. Stops reading past `maxBytes` and throws AttachmentTooLargeError.
   */
  async downloadAttachment(resourceName: string, maxBytes: number): Promise<Buffer> {
    const encoded = resourceName.split('/').map(encodeURIComponent).join('/');
    const res = await this.transport.fetch(`${CHAT_API}/media/${encoded}?alt=media`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${await this.transport.token()}` },
      signal: AbortSignal.timeout(Math.max(this.timeoutMs, 120_000)),
    });
    if (!res.ok) throw toChatError(res.status, await res.text().catch(() => ''));
    const declared = Number(res.headers.get('content-length') || 0);
    if (declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new AttachmentTooLargeError(`attachment is ${declared} bytes, over the ${maxBytes} limit`);
    }
    if (!res.body) return Buffer.from(await res.arrayBuffer());
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new AttachmentTooLargeError(`attachment is over the ${maxBytes} byte limit`);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  }

  /** The direct-message space between this app and a user (`users/123` or an email). */
  async findDirectMessage(user: string): Promise<string> {
    const res = await this.call<{ name?: string }>(
      'GET',
      `spaces:findDirectMessage?name=${encodeURIComponent(user.startsWith('users/') ? user : `users/${user}`)}`
    );
    if (!res.name) throw new ChatApiError(404, 'NOT_FOUND', `no direct message space with ${user}`);
    return res.name;
  }
}
