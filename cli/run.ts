import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import Database from 'better-sqlite3';
import { loadImage } from '../agent/images.js';
import { runTurn, type TurnResult } from '../agent/loop.js';
import { buildRuntime, readMcpStartup } from '../agent/runtime.js';
import { paths } from '../core/config/config.js';
import {
  mintExecutionId,
  runViaGateway,
  UnknownOutcomeError,
  validPreviewIds,
} from '../core/gateway/forward.js';
import {
  localExecAllowed,
  NO_GATEWAY_REMEDY,
  resolveExecutionOwner,
} from '../core/gateway/ownership.js';
import { describeAbort } from './abort/receipt.js';

/**
 * Headless single turn.
 *
 * stdout carries the answer and nothing else, so `muffin run "..." | pbcopy`
 * does what you expect. Everything else — warnings, safe mode, spend — goes to
 * stderr. The exit code distinguishes the ways a turn can end, because a script
 * that cannot tell "answered" from "hit the cap" will treat both as success.
 */

export type RunOptions = {
  goal: string;
  previewNotes?: number[];
  project?: string;
  json?: boolean;
  sessionId?: string;
  timeoutSeconds?: number;
  home?: string;
  /** Percorsi di immagini da mostrare al modello insieme all'obiettivo. */
  images?: string[];
};

/** 0 answered · 1 error · 3 needs approval · 4 budget · 5 iteration cap · 6 suspended · 7 continuable */
export type RunExit = 0 | 1 | 3 | 4 | 5 | 6 | 7;

export async function runHeadless(options: RunOptions): Promise<RunExit> {
  if (
    options.previewNotes !== undefined &&
    (!validPreviewIds(options.previewNotes) ||
      options.sessionId !== undefined ||
      options.project !== undefined ||
      options.images !== undefined)
  ) {
    process.stderr.write(
      'Use --preview-notes with positive episode IDs only, without session, project or images.\n',
    );
    return 1;
  }
  const home = options.home ?? paths().home;
  let runtime: ReturnType<typeof buildRuntime> | undefined;
  let proprietario: Awaited<ReturnType<typeof resolveExecutionOwner>>;
  try {
    // A live protocol-2 gateway owns the Home. A forwarding client must not
    // open (or migrate) its database or attach a second EI store.
    proprietario = await resolveExecutionOwner(home);
    if (
      proprietario.kind === 'local' &&
      options.project === undefined &&
      options.previewNotes === undefined
    ) {
      // A silent socket is not proof of local ownership. Inspect the durable
      // claim without constructing a runtime or upgrading the database.
      const dbFile = paths(home).db;
      if (existsSync(dbFile)) {
        const db = new Database(dbFile, { readonly: true, fileMustExist: true });
        try {
          proprietario = await resolveExecutionOwner(home, db);
        } finally {
          db.close();
        }
      }
      if (proprietario.kind === 'local' && localExecAllowed()) {
        runtime = buildRuntime(home);
        // A gateway may have appeared while we constructed the test runtime.
        proprietario = await resolveExecutionOwner(home, runtime.db);
      }
    }
  } catch (error) {
    runtime?.close();
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }

  // A headless turn gets its own thread unless asked to continue one: a script
  // run in a loop should not silently accumulate a conversation.
  const sessionId =
    options.sessionId ??
    `run-${new Date().toISOString().slice(0, 10)}-${randomBytes(3).toString('hex')}`;

  // Le immagini si caricano **prima** di aprire qualunque cosa verso il
  // provider: un percorso sbagliato deve costare un messaggio, non un turno
  // avviato a metà. Un fallimento qui ferma il comando invece di proseguire
  // silenziosamente senza l'immagine — chiedere «cosa vedi in questa foto» e
  // ricevere una risposta su nessuna foto è il fallimento peggiore dei due.
  const images = [];
  for (const percorso of options.images ?? []) {
    const caricata = loadImage(percorso);
    if (!caricata.ok) {
      process.stderr.write(`immagine non usabile (${percorso}): ${caricata.why}\n`);
      runtime?.close();
      return 1;
    }
    images.push(caricata.block);
  }

  const controller = new AbortController();
  const timeout = options.timeoutSeconds
    ? setTimeout(() => controller.abort(), options.timeoutSeconds * 1000)
    : null;

  // #533 + ADR-0103: un solo execution owner per Home. Con un gateway vivo
  // il turno gira lì — stesso runtime, stessa ModelLane e stesso budget di
  // Telegram — non in un secondo runtime costruito qui. Senza gateway,
  // nessuno esegue qui: fail closed con il rimedio (solo l'hatch di test
  // MUFFIN_EXEC_LOCAL=1 ripristina l'esecuzione locale). Un conflitto non
  // esegue affatto.
  if (proprietario.kind === 'conflict') {
    process.stderr.write(`non eseguo: ${proprietario.reason}\n→ ${proprietario.remedy}\n`);
    if (timeout) clearTimeout(timeout);
    runtime?.close();
    return 1;
  }
  if (
    proprietario.kind === 'local' &&
    (options.project !== undefined || options.previewNotes !== undefined || !localExecAllowed())
  ) {
    process.stderr.write(`non eseguo: ${NO_GATEWAY_REMEDY}\n`);
    if (timeout) clearTimeout(timeout);
    runtime?.close();
    return 1;
  }
  if (proprietario.kind === 'gateway') {
    process.stderr.write(`esecuzione sul gateway (pid ${proprietario.pid})\n`);
  } else {
    // Esplicito, su stderr (stdout resta la risposta e basta): con un gateway
    // vivo questo comando non eseguirebbe mai in proprio — se lo fa, lo dice.
    process.stderr.write(`esecuzione locale (hatch MUFFIN_EXEC_LOCAL=1, solo test)\n`);
  }

  if (proprietario.kind === 'local' && runtime !== undefined) {
    if (runtime.safeMode) {
      process.stderr.write(
        `! safe mode: root of trust diverged (${runtime.safeMode.reason}: ${runtime.safeMode.diverged.join(', ')})\n` +
          `  capabilities above low risk are denied — \`muffin rot verify\` for detail\n`,
      );
    }

    for (const line of runtime.bootLines) process.stderr.write(`${line}\n`);
    // Same MCP surface as the REPL: headless work has the same hands, and a
    // suspended server is reported on stderr where the script's operator looks.
    const mcpStartup = await readMcpStartup(runtime, home);
    if (!mcpStartup.ok) {
      process.stderr.write(`${mcpStartup.refusal.message}\n`);
      if (timeout) clearTimeout(timeout);
      runtime.close();
      return 1;
    }
    for (const line of mcpStartup.lines) process.stderr.write(`${line}\n`);
    // `bootLines` above was rendered before `attachMcp` registered anything —
    // `recomputeExposure` redoes the `maxToolsExposed` cut against what is
    // actually registered now, so an MCP tool that tips a small profile over
    // the line is named here instead of staying invisible until a turn hits it.
    for (const line of runtime.recomputeExposure()) process.stderr.write(`! ${line}\n`);
  }

  const session =
    proprietario.kind === 'local' ? runtime?.deps.sessions.open(sessionId) : undefined;

  let result: TurnResult;
  try {
    if (proprietario.kind === 'gateway') {
      result = await runViaGateway(
        home,
        {
          id: mintExecutionId(),
          ...(options.previewNotes === undefined ? {} : { previewNotes: options.previewNotes }),
          ...(options.project === undefined ? {} : { project: options.project }),
          text: options.goal,
          sessionId,
          ...(images.length > 0 ? { images } : {}),
        },
        {
          onProject: ({ id, path }) =>
            process.stderr.write(
              `progetto selezionato: ${id} (${JSON.stringify(path)}) — turno senza strumenti\n`,
            ),
          onFile: (file) => process.stderr.write(`[allegato pronto: ${file.absolutePath}]\n`),
          // Headless non ha un canale per chiedere: come in locale (dove
          // `deps.approve` è assente), un `ask` ferma il turno con exit 3
          // invece di inventare un consenso.
          approve: async () => 'unavailable',
          signal: controller.signal,
        },
      );
    } else if (runtime !== undefined && session !== undefined) {
      result = await runTurn(runtime.deps, {
        principal: { kind: 'owner', connector: 'cli', externalId: 'local' },
        tenant: 'host',
        surface: 'cli',
        session,
        text: options.goal,
        ...(images.length > 0 ? { images } : {}),
        signal: controller.signal,
      });
    } else {
      throw new Error(NO_GATEWAY_REMEDY);
    }
  } catch (error) {
    if (error instanceof UnknownOutcomeError) {
      process.stderr.write(
        `esito sconosciuto — il turno ${error.turnId.slice(0, 12)} potrebbe aver completato, effetti inclusi\n` +
          `→ \`muffin gateway turn ${error.turnId}\` per l'esito, non rilanciare alla cieca\n`,
      );
      return 1;
    }
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    if (timeout) clearTimeout(timeout);
    runtime?.close();
  }

  if (options.json) {
    process.stdout.write(
      `${JSON.stringify({ ...result, session: options.previewNotes ? null : sessionId }, null, 2)}\n`,
    );
  } else {
    process.stdout.write(`${result.text}\n`);
  }

  process.stderr.write(
    `\n${result.iterations} passaggi · ${result.usage.inputTokens} token in / ${result.usage.outputTokens} out` +
      `${result.usage.cacheReadTokens > 0 ? ` · ${result.usage.cacheReadTokens} da cache` : ''}` +
      // The write line is what stops the first turn reading as "cache broken":
      // it pays to fill the cache the next turn reads from.
      `${result.usage.cacheWriteTokens > 0 ? ` · ${result.usage.cacheWriteTokens} scritti in cache` : ''}` +
      (options.previewNotes
        ? ' · preview (no saved session)\n'
        : ` · sessione ${sessionId} · trace ${result.traceId.slice(0, 12)}\n`),
  );

  switch (result.stopped) {
    case 'answered':
      return 0;
    case 'budget':
      return 4;
    case 'cap':
      return 5;
    case 'ask':
      // The one exit code a script can act on: nothing was done, and a person
      // has to decide. Headless has no channel by design — inventing consent on
      // behalf of an absent owner is the failure mode this whole layer exists to
      // prevent.
      process.stderr.write(
        `serve approvazione: ${result.pending?.capability ?? '?'}` +
          `${result.pending?.resource ? ` su ${result.pending.resource}` : ''}` +
          ` — rilancia in \`muffin\` interattivo per decidere\n`,
      );
      return 3;
    case 'suspended':
      /**
       * Its own code (ADR-0047 §7), because a script that cannot tell this from
       * `answered` will print an empty string and call it a result.
       *
       * Nothing was lost: the row is `waiting` and durable, and the gateway's
       * lane resumes it at the deadline — in *that* process, not this one, which
       * is exiting. Said out loud with the turn id, because a headless caller
       * with no gateway running has a turn that will sit there until one is, and
       * silence would make that look like an answer that never came.
       */
      process.stderr.write(
        `turno sospeso fino a ${result.suspendedUntil?.wakeAt ?? '?'} — riprende dalla corsia del gateway ` +
          `(\`muffin gateway run\`), turno ${result.turnId.slice(0, 12)}\n`,
      );
      return 6;
    case 'aborted':
      process.stderr.write(`${describeAbort(result)}\n`);
      return 1;
    case 'continuable':
      /**
       * Its own code, like `suspended` above: a script that cannot tell a
       * yielded lease from an answer would print a diagnostic and call it a
       * result. Nothing was lost — the row is `continuable` and durable —
       * and the remedy names the exact recovery (`muffin resume`), because a
       * headless caller has no conversational "riprendi" to send.
       */
      process.stderr.write(
        `lease esaurita, lavoro salvato — continua con \`muffin resume ${result.turnId}\` (turno ${result.turnId.slice(0, 12)})\n`,
      );
      return 7;
    case 'error':
      return 1;
  }
}
