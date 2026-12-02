import { statSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { CHECKPOINTED_CAPABILITIES } from '../checkpoint/checkpointer.js';
import { paths } from '../config/config.js';
import { migrate } from '../db/migrate.js';
import { openDb } from '../db/open.js';
import { MemoryStore } from '../memory/store.js';
import { readEffectIntents } from '../turns/effects.js';
import { TurnStore } from '../turns/store.js';
import type { Snapshot, UndoEntry, UndoJournal } from './journal.js';

/**
 * Il ripristino di un turno dal journal per-file, estratto da `cli/undo.ts`
 * perché lo usano due porte — `muffin undo` e `/annulla` su Telegram — e due
 * copie di un'operazione che sovrascrive il disco sono il modo in cui una delle
 * due smette di mettere da parte lo stato attuale. Le frasi sono quelle di
 * sempre; chi chiama le stampa (il terminale) o le manda (Telegram).
 */

/** L'unico tenant che questo comando conosce: `muffin undo` gira sulla macchina dell'owner. */
const TENANT = 'host';

export type UndoLine = { stream: 'out' | 'err'; text: string };

/** Il turno sotto cui finisce lo stato *attuale* prima che l'undo lo sovrascriva. */
export function undoOfId(turnId: string): string {
  // Il journal tronca a 64 caratteri, e un id di turno è un uuid (36): il
  // prefisso ci sta. Il taglio qui è per non dipendere da quel fatto.
  return `annulla-${turnId.slice(0, 48)}`;
}

/** A journal-only undo must not mark a known unbacked workspace effect undone. */
export function journalUndoBlocker(
  home: string,
  turnId: string,
  entry: UndoEntry | null,
): string | null {
  const file = paths(home).db;
  let db: Database.Database | undefined;
  try {
    // Older per-file journals can exist without a turns database.
    if (statSync(file, { throwIfNoEntry: false }) === undefined) return null;
    db = new Database(file, { readonly: true, fileMustExist: true, timeout: 0 });
    const saved = entry?.snapshots ?? [];
    const uncovered = readEffectIntents(db, turnId).filter(
      (row) =>
        CHECKPOINTED_CAPABILITIES.has(row.capability) &&
        (row.capability === 'sys.shell.write' ||
          !saved.some((s) => s.callId === row.callId && s.capability === row.capability)),
    );
    if (uncovered.length === 0) return null;
    const capabilities = [...new Set(uncovered.map((row) => row.capability))].join(', ');
    return `non posso disfare ${turnId}: mancano copie per ${capabilities}. Nessun file è stato modificato; il registro resta disponibile.\n`;
  } catch {
    return `non posso verificare gli effetti registrati di ${turnId}. Nessun file è stato modificato; il registro resta disponibile.\n`;
  } finally {
    db?.close();
  }
}

/** Take one before-image per path. Retries keep the original before-image. */
export function saveJournalSafety(
  journal: UndoJournal,
  safetyTurnId: string,
  snapshots: readonly Snapshot[],
): string | null {
  const existing = journal.read(safetyTurnId);
  const captured = new Set(existing?.snapshots.map((s) => s.path));
  for (const snapshot of snapshots) {
    if (captured.has(snapshot.path)) continue;
    try {
      journal.take(safetyTurnId, {
        callId: snapshot.callId,
        capability: 'sys.undo',
        path: snapshot.path,
      });
      captured.add(snapshot.path);
    } catch (error) {
      return `non ho potuto mettere da parte ${snapshot.path} (${error instanceof Error ? error.message : String(error)}).`;
    }
  }
  return null;
}

export function restoreJournalTurn(
  home: string,
  journal: UndoJournal,
  bersaglio: string,
  entry: UndoEntry,
): { code: number; lines: UndoLine[] } {
  const lines: UndoLine[] = [];
  const out = (text: string): void => void lines.push({ stream: 'out', text });
  const err = (text: string): void => void lines.push({ stream: 'err', text });
  // Prima di sovrascrivere, metti da parte quello che c'è adesso — è ciò che
  // fa `muffin restore` col database, ed è ciò che rende reversibile l'undo
  // stesso. Un percorso una volta sola: due scritture nello stesso turno hanno
  // due copie, ma lo stato *attuale* è uno.
  const rete = undoOfId(bersaglio);
  const safetyFailure = saveJournalSafety(journal, rete, entry.snapshots);
  if (safetyFailure !== null) {
    err(
      `${safetyFailure}\nNiente è stato toccato: senza rete non disfo, perché l'undo sovrascrive.\n`,
    );
    return { code: 1, lines };
  }

  const esito = journal.restore(bersaglio);
  if (esito === null) {
    err(`nessun turno "${bersaglio}" nel registro di undo.\n`);
    return { code: 1, lines };
  }
  for (const r of esito.restored) out(`  ${r}\n`);
  for (const p of esito.problems) err(`  ! ${p}\n`);

  if (esito.problems.length === 0) {
    // Turno disfatto: le sue copie sono peso morto, e il ritorno indietro
    // dell'undo vive sotto `annulla-…`, che resta.
    journal.forget(bersaglio);
    const avviso = marcaDisfatto(
      home,
      bersaglio,
      entry.snapshots.map((s) => s.callId),
    );
    if (avviso !== null) err(avviso);
    out(`\ndisfatto ${bersaglio}. per tornare com'era: muffin undo ${rete} --yes\n`);
    return { code: 0, lines };
  }
  out(`\n${bersaglio} disfatto solo in parte — le copie restano, riprova dopo aver risolto.\n`);
  return { code: 1, lines };
}

/**
 * D11: dopo un restore **completo**, riallinea la cronologia del turno e la
 * memoria — mai su un restore parziale, perché una marcatura totale su un
 * disfacimento parziale sarebbe la stessa bugia che questa slice ripara,
 * solo spostata di un livello (vedi B3 in `docs/status/day1/critical-path.md`).
 *
 * `callIds` sono esattamente quelli che `entry.snapshots` porta per questo
 * turno — mai «ogni chiamata del turno», che marcherebbe come disfatte anche
 * letture che l'undo non ha mai toccato.
 *
 * Non fa fallire il comando: il filesystem è già tornato com'era quando
 * questa funzione gira, e un errore qui (database assente, disco pieno) è un
 * fatto in meno nella cronologia, non un restore fallito. Dichiarato su
 * stderr, mai inghiottito in silenzio.
 */
export function marcaDisfatto(
  home: string,
  turnId: string,
  callIds: readonly string[],
): string | null {
  let db: ReturnType<typeof openDb> | undefined;
  try {
    db = openDb(paths(home).db);
    const now = new Date().toISOString();
    migrate(db, { backupDir: join(home, 'backups') });
    new TurnStore(db).markUndone(turnId, callIds);
    new MemoryStore(db).markEpisodesUndone(TENANT, turnId, now);
  } catch (error) {
    return (
      `! i file sono tornati com'erano, ma non sono riuscito ad aggiornare cronologia/memoria ` +
      `(${error instanceof Error ? error.message : String(error)}). Il modello potrebbe ancora leggere «ho scritto».\n`
    );
  } finally {
    db?.close();
  }
  return null;
}
