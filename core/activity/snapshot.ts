import type Database from 'better-sqlite3';
import type { Principal } from '../policy/types.js';
import { redactText } from '../tracing/redact.js';

/**
 * Cosa sta facendo Muffin adesso, letto da righe durevoli (ADR-0118, U1).
 *
 * ## Una proiezione, non un contatore
 *
 * Questo modulo **legge** `turns`, `approvals`, `turn_tool_calls` e `jobs` e
 * non scrive niente, non tiene cache e non prende un orologio suo: `now` lo
 * passa chi chiama. Lo stato è una funzione pura delle righe, quindi vale per il
 * lavoro avviato dall'altra superficie e sopravvive a un riavvio (è la
 * ragione per cui non è un oggetto in RAM accanto al ciclo).
 *
 * ## Il vocabolario è chiuso e viene dai fatti
 *
 * `ActivityState` non si deduce mai dal testo del modello. La mappa è in
 * `stateOfTurn`, una riga per caso, e una superficie che vuole un altro stato
 * deve cambiare questa funzione e il suo test — non inventarne uno suo.
 *
 * Gli stati `received`, `thinking` e `tool` esistono anche come eventi vivi del
 * ciclo (`TurnEvent`): qui li ricava dalle righe — un turno `runnable` è
 * ricevuto e non ancora partito, un turno `running` con una chiamata a
 * strumento senza esito è `tool`, senza è `thinking`.
 *
 * Una tabella assente (home vecchia, test minimale) si legge come nessuna
 * voce, mai come un errore: `/stato` non deve rompersi su una home che
 * precede una tabella.
 */

export type ActivityState =
  | 'received'
  | 'thinking'
  | 'tool'
  | 'waiting_approval'
  | 'background'
  | 'done'
  | 'failed';

type ActivityItem = {
  state: ActivityState;
  turnId: string;
  /** Da dove è arrivato: `telegram`, `cli`, o il nome di un job. */
  origin: string;
  /** Testo della richiesta visibile a chi legge. */
  label: string;
  /** Dal quando lo stato corrente è vero. */
  since: string;
  /** Serve una risposta dell'owner. */
  needsOwner: boolean;
  /** Il resto che serve a dire lo stato (lo strumento in volo, fino a quando aspetta, perché è fallito). */
  detail?: string;
};

type NextJob = { label: string; at: string };

export type ActivitySnapshot = {
  items: ActivityItem[];
  nextJob: NextJob | null;
};

type ActivityAudience = {
  sessionId: string;
  owner: Extract<Principal, { kind: 'owner' }>;
  threadId?: number;
};

/** Quanto indietro si guarda per i turni falliti: oltre, l'owner l'ha già letto o non gli serve più. */
const FAILED_WINDOW_MS = 60 * 60 * 1000;
const LABEL_MAX = 80;

type TurnRow = {
  id: string;
  surface: string;
  status: string;
  turn_outcome: string | null;
  delivery: string | null;
  input_text: string | null;
  authored_text: string | null;
  job_id: string | null;
  wake_at: string | null;
  claimed_at: string | null;
  updated_at: string;
  created_at: string;
};

type OpenQuestion = { turn_id: string; prompt: string; asked_at: string };
type OpenCall = { turn_id: string; tool: string; started_at: string };

/** La mappa fatti → stato. Pura, e l'unica. */
export function stateOfTurn(
  row: Pick<TurnRow, 'status' | 'turn_outcome' | 'delivery'>,
  facts: { openQuestion: boolean; openCall: boolean },
): ActivityState {
  if (row.status === 'done') {
    const ko =
      row.turn_outcome === 'error' ||
      row.turn_outcome === 'cap' ||
      row.turn_outcome === 'budget' ||
      row.turn_outcome === 'aborted' ||
      row.delivery?.startsWith('failed:') === true ||
      row.delivery === 'undeliverable';
    return ko ? 'failed' : 'done';
  }
  // Una domanda aperta batte tutto il resto: nomina cosa deve fare l'owner.
  if (facts.openQuestion) return 'waiting_approval';
  switch (row.status) {
    case 'runnable':
      return 'received';
    case 'running':
      return facts.openCall ? 'tool' : 'thinking';
    // `waiting` (barriera `wait`), `continuable` e `interrupted` sono lavoro
    // dovuto che non sta girando in questo istante: è il «sfondo».
    default:
      return 'background';
  }
}

function shorten(text: string | null, fallback: string): string {
  const one = (text ?? '').replace(/\s+/g, ' ').trim();
  if (one === '') return fallback;
  return one.length > LABEL_MAX ? `${one.slice(0, LABEL_MAX - 1)}…` : one;
}

function missing(error: unknown): boolean {
  return /no such (table|column)/i.test(error instanceof Error ? error.message : String(error));
}

function all<T>(db: Database.Database, sql: string, ...params: unknown[]): T[] {
  try {
    return db.prepare(sql).all(...params) as T[];
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}

export function collectActivity(
  db: Database.Database,
  now: Date,
  tenant = 'host',
  audience?: ActivityAudience,
): ActivitySnapshot {
  const since = new Date(now.getTime() - FAILED_WINDOW_MS).toISOString();
  const turns = all<TurnRow>(
    db,
    `SELECT id, surface, status, turn_outcome, delivery, input_text, job_id, wake_at,
            claimed_at, updated_at, created_at,
            CASE WHEN @session IS NOT NULL THEN (
              SELECT CASE
                WHEN json_extract(value, '$.origin') = 'owner'
                  AND json_type(value, '$.authoredText') = 'text'
                THEN json_extract(value, '$.authoredText')
              END
              FROM json_each(CASE WHEN json_valid(turns.messages) THEN turns.messages END)
              WHERE type = 'object' AND json_extract(value, '$.role') = 'user'
                AND json_extract(value, '$.origin') IN ('owner', 'external')
              ORDER BY key LIMIT 1
            ) END AS authored_text
       FROM turns
      WHERE tenant = @tenant
        AND (@session IS NULL OR (
          session_id = @session AND job_id IS NULL
          AND json_extract(principal, '$.kind') = 'owner'
          AND json_extract(principal, '$.connector') = @connector
          AND json_extract(principal, '$.externalId') = @owner
          AND (@connector != 'telegram' OR json_extract(reply_to, '$.threadId') IS @thread)
        ))
        AND (status != 'done' OR (turn_outcome IN ('error','cap','budget','aborted') AND updated_at >= @since))
      ORDER BY created_at ASC`,
    {
      tenant,
      since,
      session: audience?.sessionId ?? null,
      connector: audience?.owner.connector ?? null,
      owner: audience?.owner.externalId ?? null,
      thread: audience?.threadId ?? null,
    },
  );
  const questions = new Map<string, OpenQuestion>();
  for (const q of all<OpenQuestion>(
    db,
    `SELECT turn_id, prompt, asked_at FROM approvals
      WHERE decision IS NULL AND withdrawn_at IS NULL ORDER BY asked_at ASC`,
  )) {
    if (!questions.has(q.turn_id)) questions.set(q.turn_id, q);
  }
  const calls = new Map<string, OpenCall>();
  for (const c of all<OpenCall>(
    db,
    `SELECT turn_id, tool, started_at FROM turn_tool_calls WHERE ended_at IS NULL ORDER BY started_at DESC`,
  )) {
    if (!calls.has(c.turn_id)) calls.set(c.turn_id, c);
  }
  const jobGoals = new Map<string, string>();
  for (const j of all<{ id: string; goal: string | null }>(db, `SELECT id, goal FROM jobs`)) {
    jobGoals.set(j.id, shorten(j.goal, j.id));
  }

  const items: ActivityItem[] = turns.map((row) => {
    const question = questions.get(row.id);
    const call = calls.get(row.id);
    const state = stateOfTurn(row, {
      openQuestion: question !== undefined,
      openCall: call !== undefined,
    });
    // The composed input can include quoted text and harness context.
    const label =
      audience !== undefined
        ? row.authored_text?.trim()
          ? redactText(row.authored_text)
          : 'testo originale non disponibile'
        : question !== undefined
          ? shorten(question.prompt, 'una conferma')
          : shorten(
              row.input_text,
              row.job_id !== null ? (jobGoals.get(row.job_id) ?? row.job_id) : 'senza testo',
            );
    const detail =
      state === 'tool' && call !== undefined
        ? call.tool
        : state === 'background'
          ? row.status === 'waiting' && row.wake_at !== null
            ? `riparte ${row.wake_at}`
            : row.status
          : state === 'failed'
            ? (row.turn_outcome ?? row.delivery ?? 'errore')
            : undefined;
    return {
      state,
      turnId: row.id,
      origin: row.job_id !== null ? `job ${jobGoals.get(row.job_id) ?? row.job_id}` : row.surface,
      label,
      since: question?.asked_at ?? call?.started_at ?? row.claimed_at ?? row.updated_at,
      needsOwner: question !== undefined,
      ...(detail === undefined ? {} : { detail }),
    };
  });

  const next = all<{
    id: string;
    goal: string | null;
    script: string | null;
    next_fire_at: string;
  }>(
    db,
    `SELECT id, goal, next_fire_at FROM jobs WHERE active = 1 ORDER BY next_fire_at ASC LIMIT 1`,
  )[0];
  return {
    items,
    nextJob:
      audience !== undefined || next === undefined
        ? null
        : { label: shorten(next.goal, next.id), at: next.next_fire_at },
  };
}

function ago(from: string, now: Date): string {
  const ms = Math.max(0, now.getTime() - new Date(from).getTime());
  const min = Math.floor(ms / 60_000);
  if (min < 1) return 'da meno di un minuto';
  if (min < 60) return `da ${String(min)} min`;
  const h = Math.floor(min / 60);
  return h < 48 ? `da ${String(h)} h` : `da ${String(Math.floor(h / 24))} giorni`;
}

function inTime(at: string, now: Date): string {
  const min = Math.round((new Date(at).getTime() - now.getTime()) / 60_000);
  if (min < 1) return 'tra meno di un minuto';
  if (min < 60) return `tra ${String(min)} min`;
  const h = Math.round(min / 60);
  return h < 48 ? `tra ${String(h)} h` : `tra ${String(Math.round(h / 24))} giorni`;
}

const VERB: Record<ActivityState, string> = {
  received: 'in coda',
  thinking: 'sto pensando',
  tool: 'sto usando uno strumento',
  waiting_approval: 'aspetto te',
  background: 'in sfondo',
  done: 'fatto',
  failed: 'non è andato a buon fine',
};

/** Un testo solo, per Telegram e per il terminale: nessuna superficie lo riscrive. */
export function formatActivity(snapshot: ActivitySnapshot, now: Date): string {
  const lines: string[] = [];
  if (snapshot.items.length === 0) lines.push('niente in corso.');
  else {
    const open = snapshot.items.filter((i) => i.state !== 'failed');
    const failed = snapshot.items.filter((i) => i.state === 'failed');
    if (open.length > 0) lines.push(`in corso (${String(open.length)}):`);
    for (const i of open) {
      lines.push(
        `• ${VERB[i.state]}${i.detail === undefined ? '' : ` (${i.detail})`} — «${i.label}», ${ago(i.since, now)} · ${i.origin}`,
      );
    }
    if (failed.length > 0) lines.push(`andati male nell'ultima ora (${String(failed.length)}):`);
    for (const i of failed) {
      lines.push(
        `• ${VERB.failed}${i.detail === undefined ? '' : ` (${i.detail})`} — «${i.label}», ${ago(i.since, now)} · ${i.origin}`,
      );
    }
    if (open.some((i) => i.needsOwner))
      lines.push('Per sbloccare: rispondi alla conferma qui sopra.');
  }
  if (snapshot.nextJob !== null) {
    lines.push(`prossimo job: «${snapshot.nextJob.label}» ${inTime(snapshot.nextJob.at, now)}.`);
  }
  return lines.join('\n');
}

/** Una riga per `muffin status`: il conteggio e la strada per il dettaglio. */
export function activityLine(snapshot: ActivitySnapshot): string {
  const open = snapshot.items.filter((i) => i.state !== 'failed').length;
  const owner = snapshot.items.filter((i) => i.needsOwner).length;
  if (open === 0) return 'niente in corso';
  return `${String(open)} in corso${owner > 0 ? ` · ${String(owner)} aspetta te` : ''} → /stato`;
}

/**
 * Il contatore sul bordo del prompt della CLI: vuoto quando non c'è niente
 * (il bordo resta com'era), altrimenti «2 in corso · 1 aspetta te». Stessi
 * conti di `activityLine`, senza la strada per il dettaglio: il bordo è corto
 * e il suggerimento `/stato` sta già nella riga sotto.
 */
export function footerCounter(snapshot: ActivitySnapshot): string {
  const open = snapshot.items.filter((i) => i.state !== 'failed').length;
  if (open === 0) return '';
  const owner = snapshot.items.filter((i) => i.needsOwner).length;
  return `${String(open)} in corso${owner > 0 ? ` · ${String(owner)} aspetta te` : ''}`;
}
