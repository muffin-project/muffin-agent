import { statSync } from 'node:fs';
import {
  DELIVERED,
  type DeliveryOutcome,
  type FileSpec,
  MUTA,
  type Negotiation,
  type Place,
  type StreamingCapability,
  type Surface,
} from './types.js';

/**
 * The terminal, as a surface like any other.
 *
 * This file is small, and its size is the point. The CLI used to be the `if` at
 * the top of three different `Deliver` implementations —
 * `if (channel === 'cli') { write(text); return; }` — which is what "la CLI è la
 * superficie primaria" had degraded into: not primary, *special-cased*. Owner
 * directive, verbatim: *«mi sembra che siamo troppo basati su telegram, noi
 * siamo CLI»*. A primary surface implements the contract; it does not get
 * exempted from it.
 *
 * Making it an implementation buys one concrete thing beyond tidiness: the CLI
 * is now the surface the registry finds by *asking*, so a home with Telegram
 * enabled and the CLI present no longer has two code paths deciding delivery in
 * two files that can disagree — and they did.
 *
 * It lives in `core/` rather than `cli/` because `core/scheduler` and
 * `cli/observe.ts` both need it, and `core/` importing from `cli/` would invert
 * the dependency the rest of the tree keeps in one direction.
 */

/**
 * Where the terminal's copy goes. Injected because the three callers write to
 * three different places — the REPL has to reprint its prompt afterwards, the
 * gateway's stdout is the journal under a supervisor, and a test wants an array.
 * Existing writers can return arbitrary values (e.g. Array.push). Only the
 * explicit 'written' receipt counts for a requested confirmation.
 */
export type CliWriter = (text: string, confirm?: true) => unknown;

/** Ordinary terminal writes retain their synchronous contract. Only a claimed
 * single attempt needs a receipt from the stream for this specific line. */
export function writeCliLine(line: string, confirm?: true): undefined | Promise<'written'> {
  if (!confirm) {
    process.stdout.write(line);
    return;
  }
  return new Promise((resolve, reject) => {
    process.stdout.write(line, (error) => (error ? reject(error) : resolve('written')));
  });
}

/**
 * Come un file si annuncia sul terminale — la stessa riga ovunque: qui, e nel
 * client che riceve un turno dal gateway (`cli/repl.ts`, frame `file`). Una
 * sola forma perché due forme divergono.
 */
export function formatFileReady(absolutePath: string, bytes: number, caption?: string): string {
  return (
    `[allegato pronto: ${absolutePath} (${Math.round(bytes / 1024)}KB)]` +
    (caption ? `\n${caption}` : '')
  );
}

/**
 * L0-1: the surface of last resort, which is why it cannot be disabled and why
 * it is the only one whose `handles` does not depend on configuration.
 *
 * `maxMessageChars` is `Infinity` and that is a statement, not a placeholder: a
 * terminal has no message limit, and giving it a fake one would make the
 * splitter cut prose that nothing was going to reject.
 */
export function cliSurface(
  write: CliWriter,
  opts: {
    /**
     * Defaults from `process.stdout.isTTY`, the same signal `cli/repl.ts`
     * reads to decide whether to attach `TurnInput.onDelta` at all — a caller
     * that already knows better (a test, `--no-stream`) can say so directly
     * rather than this file guessing from a flag it has never seen.
     */
    streaming?: StreamingCapability;
  } = {},
): Surface {
  const streaming: StreamingCapability = opts.streaming ?? {
    transport: process.stdout.isTTY === true ? 'stdout' : 'off',
  };
  return {
    id: 'cli',
    limits: {
      maxMessageChars: Number.POSITIVE_INFINITY,
      // Infinity, not zero. `deliverFile` does not move a single byte over a
      // wire — the owner is on this machine, so "delivering" a file here is
      // naming where it already sits, which costs nothing regardless of size.
      // (An earlier version of this file set this to 0, reasoning that a
      // caller probing "can I attach here" should be told no rather than
      // discover there was no code behind a yes — right at the time, when
      // `deliverFile` did not exist. It does now, below, so the honest answer
      // changed with it.)
      maxUploadBytes: Number.POSITIVE_INFINITY,
      maxDownloadBytes: 0,
    },
    streaming: streaming,
    // Una stanza sola, ed è l'unica che non è una chat. `'stdout'` quando il
    // terminale è un TTY, `'off'` quando è una pipe — la stessa domanda che
    // `streaming` già poneva, chiesta dalla stanza invece che dalla porta.
    // Nessun file esce di qui: l'owner è su questa macchina, quindi
    // «consegnare» un file è dire dov'è già, che è `'say'` e non `'native'`
    // per quanto grande sia `maxUploadBytes`.
    places: ['terminal'],
    negotiate: (place: Place): Negotiation =>
      place === 'terminal'
        ? {
            stream: streaming.transport === 'stdout' ? ['stdout', 'off'] : ['off'],
            editEveryMs: 0,
            maxEditsPerMinute: 0,
            draftTtlMs: 0,
            files: ['say'],
          }
        : MUTA,
    handles: (channel) => channel === 'cli',
    deliver: async (_channel, text, turn): Promise<DeliveryOutcome> => {
      if (turn?.singleAttempt) {
        if (turn.claimRoutine && !turn.claimRoutine())
          return { delivered: false, status: 'deferred', why: 'Terminal attempt not claimed' };
        if (turn.canAttemptRoutine?.() === false)
          return {
            delivered: false,
            status: 'deferred',
            why: 'Routine expired before terminal write',
          };
        if ((await write(text, true)) !== 'written')
          return {
            delivered: false,
            status: 'possibly_sent',
            why: 'Terminal write was not acknowledged',
          };
      } else write(text);
      return DELIVERED;
    },
    deliverFile: async (_channel, file: FileSpec): Promise<DeliveryOutcome> => {
      // No transport, so no way to fail *sending* — the one way this can go
      // wrong is the file not being there any more, which is worth saying
      // rather than printing a path to nothing.
      let bytes: number;
      try {
        bytes = statSync(file.absolutePath).size;
      } catch (error) {
        return {
          delivered: false,
          why: `${file.absolutePath} non è leggibile: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      write(formatFileReady(file.absolutePath, bytes, file.caption));
      return DELIVERED;
    },
  };
}
