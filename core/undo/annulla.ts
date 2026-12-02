import { join } from 'node:path';
import { type CheckpointStore, listCheckpointStores } from '../checkpoint/shadow.js';
import { paths } from '../config/config.js';
import { acquireSqliteMutex } from '../lock/sqlite-mutex.js';
import { type UndoEntry, UndoJournal } from './journal.js';
import {
  journalUndoBlocker,
  marcaDisfatto,
  restoreJournalTurn,
  saveJournalSafety,
  type UndoLine,
  undoOfId,
} from './restore-turn.js';

/**
 * `muffin undo` e `/annulla`, le due porte della stessa operazione: disfare
 * l'ultimo turno, sia ciò che il journal per-file ha fotografato (`fs_write`
 * e simili, anche fuori dal workspace) sia ciò che ha cambiato l'albero del
 * workspace — comandi di shell compresi — e che solo il git ombra
 * (`core/checkpoint`) sa riportare indietro (ADR-0067: l'undo **marca** il
 * turno, non lo riscrive).
 *
 * Restituisce frasi, non le stampa: il terminale le scrive su stdout/stderr,
 * Telegram le manda in chat. Il comando senza `yes` mostra cosa farebbe e non
 * tocca niente.
 */

export type AnnullaResult = { code: number; lines: UndoLine[] };
type UndoRequest = { turnId: string; yes: boolean };

type Candidate = {
  turnId: string;
  at: string;
  entry: UndoEntry | null;
  store: CheckpointStore | null;
};

const MAX_CHANGE_LINES = 40;

function candidates(home: string): Candidate[] {
  const journal = new UndoJournal(paths(home).undo);
  const stores = listCheckpointStores(paths(home).checkpoints);
  const byId = new Map<string, Candidate>();
  for (const turnId of journal.turns()) {
    const entry = journal.read(turnId);
    if (entry === null) continue;
    byId.set(turnId, { turnId, at: entry.snapshots.at(-1)?.takenAt ?? '', entry, store: null });
  }
  for (const store of stores) {
    for (const t of store.turns()) {
      const prev = byId.get(t.turnId);
      byId.set(t.turnId, {
        turnId: t.turnId,
        at: prev !== undefined && prev.at > t.at ? prev.at : t.at,
        entry: prev?.entry ?? null,
        store,
      });
    }
  }
  return [...byId.values()].sort((a, b) =>
    a.at === b.at ? (a.turnId < b.turnId ? 1 : -1) : a.at < b.at ? 1 : -1,
  );
}

function cap(changes: string[]): string[] {
  return changes.length <= MAX_CHANGE_LINES
    ? changes
    : [...changes.slice(0, MAX_CHANGE_LINES), `… e altri ${changes.length - MAX_CHANGE_LINES}`];
}

/** Il turno più recente che si può disfare (`/annulla`, `muffin undo --last`), o `null`. */
export function ultimoDisfacibile(home: string): { turnId: string; at: string } | null {
  const first = candidates(home)[0];
  return first === undefined ? null : { turnId: first.turnId, at: first.at };
}

/**
 * Lock the Home before choosing a candidate. The safety turn may be visible
 * in one store before the other, so discovering candidates outside the lock
 * can route a redo down the journal-only branch during a combined undo.
 * The shadow repository lock is always acquired inside this Home lock.
 */
export async function withUndoLock<T>(
  home: string,
  run: (undo: (req: UndoRequest) => Promise<AnnullaResult>) => Promise<T>,
  unavailable: (detail: string) => T,
): Promise<T> {
  let release: () => void;
  try {
    release = await acquireSqliteMutex(
      join(paths(home).undo, 'operation-lock.sqlite'),
      "c'è già un ripristino in corso",
    );
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : String(error));
  }
  try {
    return await run((req) => annullaLocked(home, req));
  } finally {
    release();
  }
}

export function annulla(home: string, req: UndoRequest): Promise<AnnullaResult> {
  return withUndoLock(
    home,
    (undo) => undo(req),
    (detail): AnnullaResult => ({
      code: 1,
      lines: [{ stream: 'err', text: `non ho potuto iniziare il ripristino: ${detail}\n` }],
    }),
  );
}

async function annullaLocked(home: string, req: UndoRequest): Promise<AnnullaResult> {
  const lines: UndoLine[] = [];
  const out = (text: string): void => void lines.push({ stream: 'out', text });
  const err = (text: string): void => void lines.push({ stream: 'err', text });

  const all = candidates(home);
  const exact = all.find((c) => c.turnId === req.turnId);
  const matches =
    exact === undefined ? all.filter((c) => c.turnId.startsWith(req.turnId)) : [exact];
  if (matches.length === 0) {
    err(
      journalUndoBlocker(home, req.turnId, null) ??
        `nessun turno "${req.turnId}" nel registro di undo.\n`,
    );
    return { code: 1, lines };
  }
  if (matches.length > 1) {
    err(`"${req.turnId}" è ambiguo: ${matches.map((m) => m.turnId).join(', ')}\n`);
    return { code: 1, lines };
  }
  const target = matches[0] as Candidate;
  const { turnId } = target;
  if (target.store === null) {
    const blocker = journalUndoBlocker(home, turnId, target.entry);
    if (blocker !== null) {
      err(blocker);
      return { code: 1, lines };
    }
  }
  const snapshots = target.entry?.snapshots ?? [];
  const snapshotPaths = [...new Set(snapshots.map((s) => s.path))];

  if (!req.yes) {
    out(`disfare ${turnId} rimetterebbe:\n`);
    let remaining = snapshots;
    if (target.store !== null) {
      const p = await target.store.preview(turnId, snapshotPaths);
      if (!p.ok) {
        err(`    (anteprima del workspace non disponibile: ${p.detail})\n`);
        return { code: 1, lines };
      }
      for (const c of cap(p.changes)) out(`    ${c}\n`);
      remaining = snapshots.filter((s) => p.journalPaths.has(s.path));
    }
    for (const s of [...remaining].reverse())
      out(`    ${s.path} — ${s.copy === null ? 'rimosso (non esisteva)' : 'ripristinato'}\n`);
    out(`\nlo stato attuale viene messo da parte come "${undoOfId(turnId)}".\n`);
    out(`aggiungi --yes per procedere.\n`);
    return { code: 1, lines };
  }

  const journal = new UndoJournal(paths(home).undo);
  if (target.store !== null) {
    const rete = undoOfId(turnId);
    const callIds = target.store.callIds(turnId);
    let journalPaths: ReadonlySet<string> = new Set();
    const r = await target.store.restore(turnId, rete, {
      paths: snapshotPaths,
      saveSafety: (paths) => {
        journalPaths = paths;
        return saveJournalSafety(
          journal,
          rete,
          snapshots.filter((s) => paths.has(s.path)),
        );
      },
    });
    if (!r.ok) {
      err(`non ho potuto ripristinare il workspace: ${r.detail}\n`);
      return { code: 1, lines };
    }
    for (const c of cap(r.changes)) out(`  ${c}\n`);
    if (journalPaths.size > 0) {
      const restored = journal.restore(turnId, journalPaths);
      if (restored === null) {
        err(`\n${turnId} disfatto solo in parte: il journal non è disponibile.\n`);
        return { code: 1, lines };
      }
      for (const path of restored.restored) out(`  ${path}\n`);
      for (const problem of restored.problems) err(`  ! ${problem}\n`);
      if (restored.problems.length > 0) {
        err(`\n${turnId} disfatto solo in parte — le copie restano, riprova dopo aver risolto.\n`);
        return { code: 1, lines };
      }
    }
    if (target.entry !== null) journal.forget(turnId);
    await target.store.drop(turnId);
    const avviso = marcaDisfatto(home, turnId, [
      ...new Set([...callIds, ...snapshots.map((s) => s.callId)]),
    ]);
    if (avviso !== null) err(avviso);
    out(`\ndisfatto ${turnId}. per tornare com'era: muffin undo ${rete} --yes\n`);
    return { code: 0, lines };
  }
  if (target.entry !== null) {
    const j = restoreJournalTurn(home, journal, turnId, target.entry);
    lines.push(...j.lines);
    return { code: j.code, lines };
  }
  return { code: 0, lines };
}

/** Quanti nomi di file mostra la lista di `muffin undo` per turno. */
const ELENCO_FILE_MAX = 5;

/** La lista per `muffin undo` senza argomenti: i turni disfacibili, dal più recente. */
export function elencoDisfacibili(home: string): string[] {
  const all = candidates(home);
  return all.map((c) => {
    const parts = [`${c.turnId}  ${c.at}`];
    if (c.entry !== null) {
      const files = [...new Set(c.entry.snapshots.map((s) => s.path))];
      // I nomi, con un tetto: «cosa posso disfare?» si risponde con i file, non con un
      // conteggio; ma un turno da cento file non deve riempire il terminale.
      const n = c.entry.snapshots.length;
      const mostrati = files.slice(0, ELENCO_FILE_MAX);
      const resto = files.length - mostrati.length;
      parts.push(
        `    ${n} ${n === 1 ? 'modifica' : 'modifiche'}: ${mostrati.join(', ')}${resto > 0 ? ` e altri ${resto}` : ''}`,
      );
    }
    if (c.store !== null) parts.push(`    workspace con checkpoint`);
    return parts.join('\n');
  });
}
