import { readFileSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { Message } from '@grammyjs/types';
import { causaDiRete } from '../../core/net/causa.js';
import { matchesPrivateMessageReceipt, type TelegramApiLike } from './api.js';

/**
 * Files in and files out.
 *
 * Two things here are attacker-controlled and both have been the shape of a real
 * vulnerability somewhere: **the filename**, which arrives from whoever sent the
 * message, and **the download URL**, which contains the bot token and must never
 * reach a log, a trace or an error message.
 *
 * The filename is not sanitised, it is *replaced*. Taking a name like
 * `../../.ssh/authorized_keys` and trying to clean it means reasoning about
 * every encoding of `..` that a filesystem might accept; constructing a new name
 * from a known-safe alphabet means not having that conversation. The original is
 * kept as metadata, where it is a string nobody resolves.
 */

/** The public Bot API refuses to serve anything larger, whatever the path says. */
export const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

export type MediaSpec = {
  fileId: string;
  /** What the sender called it. Recorded, never used as a path. */
  originalName: string;
  bytes: number;
  kind: 'photo' | 'document' | 'audio' | 'voice' | 'video' | 'sticker';
  /** Declared duration in seconds, when Telegram states one. Derives the transcription deadline. */
  durationSeconds?: number;
};

/**
 * What is attached to this message, if anything.
 *
 * Photos arrive as an array of sizes, smallest first; the last is the largest
 * Telegram kept. Taking the last rather than the first is the difference between
 * indexing a thumbnail and indexing the picture.
 */
export function attachmentOf(message: Message): MediaSpec | null {
  if (message.document) {
    return {
      fileId: message.document.file_id,
      originalName: message.document.file_name ?? 'documento',
      bytes: message.document.file_size ?? 0,
      kind: 'document',
    };
  }
  if (message.photo && message.photo.length > 0) {
    const largest = message.photo[message.photo.length - 1]!;
    return {
      fileId: largest.file_id,
      originalName: 'foto.jpg',
      bytes: largest.file_size ?? 0,
      kind: 'photo',
    };
  }
  if (message.audio) {
    return {
      fileId: message.audio.file_id,
      originalName: message.audio.file_name ?? 'audio',
      bytes: message.audio.file_size ?? 0,
      kind: 'audio',
      durationSeconds: message.audio.duration,
    };
  }
  if (message.voice) {
    return {
      fileId: message.voice.file_id,
      originalName: 'vocale.ogg',
      bytes: message.voice.file_size ?? 0,
      kind: 'voice',
      durationSeconds: message.voice.duration,
    };
  }
  if (message.video) {
    return {
      fileId: message.video.file_id,
      originalName: message.video.file_name ?? 'video.mp4',
      bytes: message.video.file_size ?? 0,
      kind: 'video',
      durationSeconds: message.video.duration,
    };
  }
  if (message.animation) {
    // Una GIF per Telegram è un video muto: stesso trattamento, nome suo.
    return {
      fileId: message.animation.file_id,
      originalName: message.animation.file_name ?? 'animazione.mp4',
      bytes: message.animation.file_size ?? 0,
      kind: 'video',
      durationSeconds: message.animation.duration,
    };
  }
  if (message.video_note) {
    // I videomessaggi tondi: mp4 anche loro, solo l'inquadratura cambia.
    return {
      fileId: message.video_note.file_id,
      originalName: 'video-nota.mp4',
      bytes: message.video_note.file_size ?? 0,
      kind: 'video',
      durationSeconds: message.video_note.duration,
    };
  }
  if (message.sticker) {
    // Gli sticker non hanno nome né caption: il formato si legge dai byte
    // dopo il download (`formatoSticker`), non da qui. `file_size` può
    // mancare: il secondo controllo sui byte veri resta in `downloadToVault`.
    return {
      fileId: message.sticker.file_id,
      originalName: 'sticker',
      bytes: message.sticker.file_size ?? 0,
      kind: 'sticker',
    };
  }
  return null;
}

/**
 * Che sticker è, dai byte: Telegram ne serve tre formati e il messaggio non
 * lo dice — `is_animated`/`is_video` li dichiara il mittente, la magia no.
 *
 * - `webp`: statico, lo stesso `loadImage` delle foto lo apre;
 * - `webm`: video breve, serve un fotogramma (`core/media/fotogramma.ts`);
 * - `tgs`: Lottie compresso, niente in casa lo renderizza.
 */
export function formatoSticker(byte: Uint8Array): 'webp' | 'webm' | 'tgs' | 'sconosciuto' {
  const b = (i: number): number => byte[i] ?? -1;
  if (b(0) === 0x1f && b(1) === 0x8b) return 'tgs';
  if (b(0) === 0x1a && b(1) === 0x45 && b(2) === 0xdf && b(3) === 0xa3) return 'webm';
  if (
    b(0) === 0x52 &&
    b(1) === 0x49 &&
    b(2) === 0x46 &&
    b(3) === 0x46 &&
    b(8) === 0x57 &&
    b(9) === 0x45 &&
    b(10) === 0x42 &&
    b(11) === 0x50
  )
    return 'webp';
  return 'sconosciuto';
}

/**
 * A filename built from scratch, not cleaned.
 *
 * Everything outside `[a-z0-9._-]` goes, the extension is kept only if it is
 * plausible, and the result is prefixed with the date and the update id — which
 * makes it unique without a collision check and puts the vault in chronological
 * order when listed.
 *
 * Leading dots are stripped: the vault refuses to index dotfiles, and a sender
 * who names their attachment `.env` should not get to decide that.
 */
export function safeVaultName(originalName: string, updateId: number, date: string): string {
  const ext = extname(basename(originalName))
    .toLowerCase()
    .replace(/[^a-z0-9.]/g, '');
  const stem = basename(originalName, extname(originalName))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  const safeExt = /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : '';
  return `${date.slice(0, 10)}-${updateId}-${stem || 'file'}${safeExt}`;
}

export type Downloaded = {
  /** Relative to the vault root: what goes in the database. */
  vaultPath: string;
  bytes: number;
};

/**
 * Downloads an attachment into the vault's `inbox/`.
 *
 * Size is checked twice — against what Telegram declared and against what
 * actually arrived — because the declared size is a number in a message and the
 * real one is what lands on the disk.
 */
export async function downloadToVault(
  api: TelegramApiLike,
  vaultRoot: string,
  spec: MediaSpec,
  updateId: number,
  receivedAt: string,
): Promise<Downloaded> {
  if (spec.bytes > MAX_DOWNLOAD_BYTES) {
    throw new MediaTooLarge(spec.bytes);
  }

  const url = await api.fileUrl(spec.fileId);
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  } catch (error) {
    // The URL carries the bot token. It never appears in an error, a log or a
    // trace — the message says what failed, not where it was fetched from.
    throw new Error(`download fallito: ${causaDiRete(error)}`);
  }
  if (!response.ok) throw new Error(`download fallito: HTTP ${response.status}`);

  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.byteLength > MAX_DOWNLOAD_BYTES) throw new MediaTooLarge(buffer.byteLength);

  const name = safeVaultName(spec.originalName, updateId, receivedAt);
  const relative = `inbox/${name}`;
  writeFileSync(join(vaultRoot, relative), buffer);
  return { vaultPath: relative, bytes: buffer.byteLength };
}

class MediaTooLarge extends Error {
  constructor(readonly bytes: number) {
    super(
      `${(bytes / 1e6).toFixed(1)}MB, oltre il limite di ${MAX_DOWNLOAD_BYTES / 1e6}MB del Bot API pubblico`,
    );
    this.name = 'MediaTooLarge';
  }
}

type DocumentOptions = { caption?: string; filename?: string; threadId?: number; replyTo?: number };

function documentForm(chatId: number, source: string | Blob, options: DocumentOptions): FormData {
  const body = new FormData();
  body.append('chat_id', String(chatId));
  // Stessa ragione di `SendOptions.threadId` (`api.ts`): in un topic
  // `message_thread_id` è ciò che tiene il documento dentro la
  // sotto-conversazione invece che in *General*.
  if (options.threadId !== undefined) body.append('message_thread_id', String(options.threadId));
  if (options.replyTo !== undefined)
    body.append('reply_parameters', JSON.stringify({ message_id: options.replyTo }));
  const file = typeof source === 'string' ? new Blob([readFileSync(source)]) : source;
  body.append(
    'document',
    file,
    options.filename ?? (typeof source === 'string' ? basename(source) : 'document'),
  );
  if (options.caption) {
    // Captions cap at 1024, and a truncated caption is better than a rejected
    // upload of a file that took a minute to read.
    body.append('caption', options.caption.slice(0, 1024));
    body.append('parse_mode', 'HTML');
  }
  return body;
}

/** Sends a disk file or an in-memory Blob as multipart. */
export async function sendDocument(
  api: TelegramApiLike,
  chatId: number,
  source: string | Blob,
  options: DocumentOptions = {},
): Promise<void> {
  await api.upload('sendDocument', documentForm(chatId, source, options));
}

/** Checked multipart receipt for a journaled attachment. */
export function sendDocumentWithReceipt(
  api: TelegramApiLike,
  chatId: number,
  source: Blob,
  options: DocumentOptions,
): Promise<{ message_id: number }> {
  return api.upload('sendDocument', documentForm(chatId, source, options), (result) => {
    if (!matchesPrivateMessageReceipt(result, chatId, options.threadId)) return false;
    const document = (result as Partial<Message.DocumentMessage>).document;
    return typeof document?.file_id === 'string' && document.file_id.trim() !== '';
  });
}

type VoiceOptions = { threadId?: number; replyTo?: number; durationSeconds?: number };

/**
 * Checked `sendVoice` receipt for a spoken reply (#1319), on the document
 * pattern above: the receipt must name this private chat (and topic) and
 * carry a non-empty `voice.file_id`, or the upload is not attested.
 *
 * No caption: the answer text is always delivered beside the bubble as
 * its own message — the searchable, citable record — and repeating it as
 * a caption would say the same thing twice in one glance.
 */
export function sendVoiceWithReceipt(
  api: TelegramApiLike,
  chatId: number,
  ogg: Buffer,
  options: VoiceOptions = {},
): Promise<{ message_id: number }> {
  const body = new FormData();
  body.append('chat_id', String(chatId));
  if (options.threadId !== undefined) body.append('message_thread_id', String(options.threadId));
  if (options.replyTo !== undefined)
    body.append('reply_parameters', JSON.stringify({ message_id: options.replyTo }));
  if (options.durationSeconds !== undefined)
    body.append('duration', String(options.durationSeconds));
  body.append('voice', new Blob([new Uint8Array(ogg)], { type: 'audio/ogg' }), 'voce.ogg');
  return api.upload('sendVoice', body, (result) => {
    if (!matchesPrivateMessageReceipt(result, chatId, options.threadId)) return false;
    const voice = (result as Partial<Message.VoiceMessage>).voice;
    return typeof voice?.file_id === 'string' && voice.file_id.trim() !== '';
  });
}
