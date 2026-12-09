/**
 * Inbound attachments: download files people send through the Chat media API, enforce the
 * limits, and (AMP path) upload them through AI Maestro's attachment flow.
 *
 * Drive files (driveDataRef) cannot be opened as the app: the sender is told once and the item
 * is dropped. Over 10 files, or one over 25 MB, the sender is told and nothing is forwarded.
 */

import { createHash } from 'crypto';
import type { GatewayConfig } from './types.js';
import type { ChatEvent } from './events.js';
import { AttachmentTooLargeError, type ChatClient } from './chat-client.js';
import { isPermanentChatError } from './retry-policy.js';
import { PermanentError, TransientError } from './inbound-queue.js';
import { errLine } from './log-hygiene.js';

export const MAX_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export const DRIVE_NOTICE = "I can't open Google Drive files yet — attach the file itself.";
export const TOO_MANY_NOTICE = `You can send at most ${MAX_ATTACHMENTS} files in one message. Please send fewer; I did not pass this message on.`;
export const DOWNLOAD_NOTICE = "I couldn't download your attachment. Try sending it again.";
export const tooLargeNotice = (name: string): string =>
  `${name || 'One file'} is larger than the 25 MB limit. Please send a smaller file; I did not pass this message on.`;

export interface DownloadedFile {
  filename: string;
  mime: string;
  bytes: Buffer;
}

export type AttachmentChat = Pick<ChatClient, 'postMessage'> & Partial<Pick<ChatClient, 'downloadAttachment'>>;

/**
 * Download a message's files. Returns null when a limit stopped the message (the sender has been
 * told). Throws PermanentError/TransientError when a download fails.
 */
export async function collectAttachments(
  chat: AttachmentChat,
  event: ChatEvent,
  once: (key: string) => boolean
): Promise<DownloadedFile[] | null> {
  const items = event.message?.attachments ?? [];
  if (items.length === 0) return [];
  const space = event.space.name;
  const thread = event.message?.thread || undefined;

  if (items.some((a) => !a.resourceName && a.driveFileId) && once('drive')) {
    await chat.postMessage(space, DRIVE_NOTICE, thread);
  }
  const media = items.filter((a) => a.resourceName);
  if (media.length === 0) return [];
  if (media.length > MAX_ATTACHMENTS) {
    await chat.postMessage(space, TOO_MANY_NOTICE, thread);
    return null;
  }
  if (!chat.downloadAttachment) throw new PermanentError('attachment download is not available', DOWNLOAD_NOTICE);

  const files: DownloadedFile[] = [];
  for (const item of media) {
    let bytes: Buffer;
    try {
      bytes = await chat.downloadAttachment(item.resourceName, MAX_ATTACHMENT_BYTES);
    } catch (error) {
      if (error instanceof AttachmentTooLargeError) {
        await chat.postMessage(space, tooLargeNotice(item.contentName), thread);
        return null;
      }
      const msg = `attachment download failed: ${errLine(error)}`;
      if (isPermanentChatError(error)) throw new PermanentError(msg, DOWNLOAD_NOTICE);
      throw new TransientError(msg, DOWNLOAD_NOTICE);
    }
    files.push({
      filename: item.contentName || 'attachment',
      mime: item.contentType || 'application/octet-stream',
      bytes,
    });
  }
  return files;
}

// ---- AMP attachment flow (ported from the Lark gateway) --------------------------------------

export interface AmpAttachmentReference {
  id: string;
  filename: string;
  content_type: string;
  size: number;
  digest: string;
  scan_status?: string;
  expires_at?: string;
  url?: string;
}

/** A filename AI Maestro accepts: [a-zA-Z0-9._-], no reserved device names, else the fallback. */
export function sanitizeAttachmentFilename(raw: string, fallback: string): string {
  const reserved = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
  const valid = (value: string): string | null => {
    const s = value.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
    return s.length > 0 && s.length <= 255 && /^[a-zA-Z0-9._-]+$/.test(s) && !reserved.test(s.split('.')[0]) ? s : null;
  };
  const cleaned = (raw.split(/[\\/]/).pop() || '').replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/_+/g, '_');
  const dot = cleaned.lastIndexOf('.');
  const ext = dot > 0 ? cleaned.slice(dot, dot + 16) : '';
  const stem = dot > 0 ? cleaned.slice(0, dot) : cleaned;
  const readable = (stem.match(/[a-zA-Z0-9]/g) || []).length >= 2 ? `${stem.slice(0, 255 - ext.length)}${ext}` : `${fallback}${ext}`;
  return valid(raw) || valid(readable) || valid(fallback) || 'attachment';
}

async function ampData(response: Response, operation: string): Promise<Record<string, unknown>> {
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(`AMP attachment ${operation} failed (${response.status}): ${String(body.message || body.error || 'request failed')}`);
  }
  return (body.data as Record<string, unknown>) || body;
}

/** Init, PUT the bytes, confirm, read the status; returns the small reference an agent receives. */
export async function uploadAmpAttachment(
  config: GatewayConfig,
  file: DownloadedFile,
  fallbackName: string,
  fetchImpl: typeof fetch = fetch
): Promise<AmpAttachmentReference> {
  const name = sanitizeAttachmentFilename(file.filename, fallbackName);
  const digest = `sha256:${createHash('sha256').update(file.bytes).digest('hex')}`;
  const base = config.amp.maestroUrl.replace(/\/$/, '');
  const headers = { authorization: `Bearer ${config.amp.apiKey}`, 'content-type': 'application/json' };
  const timeout = () => AbortSignal.timeout(120_000);

  const init = await ampData(
    await fetchImpl(`${base}/api/v1/attachments/upload`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ filename: name, content_type: file.mime, size: file.bytes.length, digest }),
      signal: timeout(),
    }),
    'init'
  );
  const id = String(init.id || init.attachment_id || '');
  const uploadUrl = String(init.upload_url || '');
  if (!id || !uploadUrl) throw new Error('AMP attachment init omitted attachment_id or upload_url');

  await ampData(
    await fetchImpl(uploadUrl, {
      method: 'PUT',
      headers: { 'content-type': file.mime },
      body: Uint8Array.from(file.bytes).buffer as ArrayBuffer,
      signal: timeout(),
    }),
    'content upload'
  );
  const confirmed = await ampData(
    await fetchImpl(`${base}/api/v1/attachments/${encodeURIComponent(id)}/confirm`, { method: 'POST', headers, body: '{}', signal: timeout() }),
    'confirm'
  );
  if (confirmed.scan_status === 'rejected') throw new Error('AMP rejected the attachment during scanning');
  const status = await ampData(
    await fetchImpl(`${base}/api/v1/attachments/${encodeURIComponent(id)}`, { method: 'GET', headers, signal: timeout() }),
    'status'
  );
  if (typeof status.url !== 'string') throw new Error('AMP attachment status did not provide a download URL');
  const scan = typeof status.scan_status === 'string' ? status.scan_status : confirmed.scan_status;
  return {
    id,
    filename: name,
    content_type: file.mime,
    size: file.bytes.length,
    digest,
    scan_status: typeof scan === 'string' ? scan : undefined,
    expires_at: typeof status.expires_at === 'string' ? status.expires_at : undefined,
    url: status.url,
  };
}
