import type Database from 'better-sqlite3';
import { APPROVAL_WINDOW_MS } from '../approvals/store.js';
import type { Principal } from '../policy/types.js';
import { telegramChannel } from '../surface/types.js';
import { redactText } from '../tracing/redact.js';
import { isOwnerActivityAutonomous } from '../turns/activity-allowance.js';
import { visibleWork } from '../turns/schema.js';
import {
  type ContinuableClass,
  isSchedulerAutonomous,
  MAX_AUTONOMOUS_LEASES,
  type TurnCounters,
} from '../turns/store.js';
import { decodeWaitFor } from '../turns/wait.js';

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
  | 'manual_continuation'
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
  telegramQuestionRecorded: boolean;
  /** Recorded metadata available when opening this Work. */
  recorded?: string;
  original?: string;
  /** Il resto che serve a dire lo stato (lo strumento in volo, fino a quando aspetta, perché è fallito). */
  detail?: string;
};

type NextJob = { label: string; at: string };

export type ActivitySnapshot = {
  items: ActivityItem[];
  nextJob: NextJob | null;
};

export type ActivityAudience = {
  sessionId: string;
  owner: Extract<Principal, { kind: 'owner' }>;
  threadId?: number;
};

type ActivitySelection = {
  turnId?: string;
  excludeTurnId?: string;
  privateView?: boolean;
  terminalScope?: string;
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
  opening_scope: string | null;
  reply_channel: string | null;
  job_id: string | null;
  principal: string;
  counters: string;
  continuable_reason: string | null;
  continuation_class: unknown;
  lease_index: number;
  chat_id: number | null;
  wait_for: string | null;
  wake_at: string | null;
  claimed_at: string | null;
  updated_at: string;
  created_at: string;
};

type OpenQuestion = {
  id: string;
  turn_id: string;
  prompt: string;
  asked_at: string;
  bound: 0 | 1;
  telegram_recorded: 0 | 1;
};
type OpenCall = { turn_id: string; tool: string; started_at: string };

// Render only recognized runtime classes, including the historical watchdog
// class. The stored reason can also carry provider IDs, which are not labels.
const CONTINUATION_LABELS: Record<ContinuableClass | 'model_first_activity_timeout', string> = {
  provider_empty: 'risposta vuota del modello',
  truncated: 'risposta interrotta',
  provider_transport: 'errore di comunicazione con il modello',
  model_stall: 'modello senza attività',
  model_deadline: 'tempo del modello esaurito',
  turn_deadline: 'tempo del turno esaurito',
  active_model_budget: 'budget di tempo del modello esaurito',
  recovery_exhausted: 'tentativi di recupero esauriti',
  plan_open: 'piano ancora aperto',
  activity_budget: 'budget di attività esaurito',
  model_first_activity_timeout: 'il modello non ha iniziato a rispondere in tempo',
};

function savedWorkDetail(row: TurnRow, includeMetadata: boolean): string {
  const reference = `turno ${row.id}`;
  if (!includeMetadata) return reference;
  const fields = [reference];
  const started = new Date(row.created_at);
  if (Number.isFinite(started.getTime())) {
    fields.push(`avviato ${started.toISOString().slice(0, 16).replace('T', ' ')} UTC`);
  }
  const kind = row.continuation_class;
  if (typeof kind === 'string' && Object.hasOwn(CONTINUATION_LABELS, kind)) {
    fields.push(CONTINUATION_LABELS[kind as keyof typeof CONTINUATION_LABELS]);
  }
  return fields.join(' · ');
}

/** La mappa fatti → stato. Pura, e l'unica. */
export function stateOfTurn(
  row: Pick<TurnRow, 'status' | 'turn_outcome' | 'delivery'>,
  facts: { openQuestion: boolean; openCall: boolean; automaticContinuation?: boolean },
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
  if (row.status === 'continuable') {
    return facts.automaticContinuation ? 'background' : 'manual_continuation';
  }
  if (facts.openQuestion) return 'waiting_approval';
  switch (row.status) {
    case 'runnable':
      return 'received';
    case 'running':
      return facts.openCall ? 'tool' : 'thinking';
    // Waiting and interrupted work can still be picked up by the gateway.
    default:
      return 'background';
  }
}

/** Read the runtime's eligibility predicates without granting or claiming a lease. */
function automaticContinuation(row: TurnRow): boolean {
  if (row.status !== 'continuable') return false;
  try {
    const principal: Principal = JSON.parse(row.principal);
    const counters: TurnCounters = JSON.parse(row.counters);
    if (counters.contextBuilt !== true) return false;
    return (
      (isSchedulerAutonomous({ principal, jobId: row.job_id }) &&
        row.lease_index < MAX_AUTONOMOUS_LEASES) ||
      isOwnerActivityAutonomous({
        principal,
        counters,
        continuableReason: JSON.parse(row.continuable_reason ?? 'null'),
      })
    );
  } catch {
    return false;
  }
}

function currentQuestion(
  row: TurnRow,
  questions: OpenQuestion[],
  now: number,
): OpenQuestion | undefined {
  const barrier = decodeWaitFor(row.wait_for);
  const isWaitingForApproval =
    row.status === 'waiting' &&
    barrier?.kind === 'approval' &&
    row.wake_at !== null &&
    Date.parse(row.wake_at) > now;
  return questions.find((question) => {
    const awaited =
      row.status === 'running' || (isWaitingForApproval && barrier.id === question.id);
    // Bound calls enforce the approval window at use. A legacy ask has no such
    // check: for a suspended turn, only the stored barrier deadline applies.
    return (
      awaited && (question.bound === 0 || now <= Date.parse(question.asked_at) + APPROVAL_WINDOW_MS)
    );
  });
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
  selection: ActivitySelection = {},
): ActivitySnapshot {
  const since = new Date(now.getTime() - FAILED_WINDOW_MS).toISOString();
  const expectedChannel =
    audience?.owner.connector === 'telegram'
      ? telegramChannel(audience.owner.externalId, audience.threadId)
      : null;
  // Keep explicit null distinct from an absent admission on older checkpoints.
  const openingScope = `CASE WHEN json_type(value, '$.privateHistoryAdmission') IS NOT NULL
    THEN json_extract(value, '$.privateHistoryAdmission')
    ELSE json_extract(value, '$.privateHistoryScope') END`;
  const turns = all<TurnRow>(
    db,
    `SELECT id, surface, status, turn_outcome, delivery,
            CASE WHEN @private = 0 THEN input_text END AS input_text, job_id, wake_at,
            wait_for, principal, counters, continuable_reason, lease_index,
            CASE WHEN status = 'continuable' AND json_valid(continuable_reason)
              THEN json_extract(continuable_reason, '$.class') END AS continuation_class,
            CASE WHEN json_valid(reply_to) THEN json_extract(reply_to, '$.chatId') END AS chat_id,
            CASE WHEN json_valid(reply_to) THEN json_extract(reply_to, '$.channel') END AS reply_channel,
            claimed_at, updated_at, created_at,
            CASE WHEN @session IS NOT NULL AND (@private = 0 OR @id IS NOT NULL) THEN (
              SELECT CASE
                WHEN json_extract(value, '$.origin') = 'owner'
                  AND (@private = 0
                    OR (@connector = 'cli' AND (${openingScope}) = @terminalScope)
                    OR (@connector = 'telegram' AND json_extract(turns.reply_to, '$.channel') = @replyChannel))
                THEN CASE WHEN json_type(value, '$.authoredText') = 'text'
                  THEN json_extract(value, '$.authoredText') END
              END
              FROM json_each(CASE WHEN json_valid(turns.messages) THEN turns.messages END)
              WHERE type = 'object' AND json_extract(value, '$.role') = 'user'
                AND json_extract(value, '$.origin') IN ('owner', 'external')
              ORDER BY key LIMIT 1
            ) END AS authored_text,
            CASE WHEN @terminalScope IS NOT NULL THEN (
              SELECT ${openingScope}
              FROM json_each(CASE WHEN json_valid(turns.messages) THEN turns.messages END)
              WHERE type = 'object' AND json_extract(value, '$.role') = 'user'
                AND json_extract(value, '$.origin') IN ('owner', 'external')
              ORDER BY key LIMIT 1
            ) END AS opening_scope
       FROM turns
      WHERE tenant = @tenant AND ${selection.turnId === undefined ? visibleWork(db) : '1'}
        AND (@id IS NULL OR id = @id)
        AND (@exclude IS NULL OR id != @exclude)
        AND (@session IS NULL OR (
          session_id = @session AND job_id IS NULL
          AND json_extract(principal, '$.kind') = 'owner'
          AND json_extract(principal, '$.connector') = @connector
          AND json_extract(principal, '$.externalId') = @owner
          AND (@connector != 'telegram' OR json_extract(reply_to, '$.threadId') IS @thread)
        ))
        AND (@private = 0 OR (
          surface = @connector AND project_selection IS NULL
          AND (@connector != 'telegram' OR (
            CAST(json_extract(reply_to, '$.chatId') AS TEXT) = @owner
            AND (json_extract(reply_to, '$.channel') IS NULL OR json_extract(reply_to, '$.channel') = @replyChannel)
          ))
        ))
        AND (@id IS NOT NULL OR status != 'done' OR (turn_outcome IN ('error','cap','budget','aborted') AND updated_at >= @since))
      ORDER BY created_at ASC`,
    {
      tenant,
      since,
      session: audience?.sessionId ?? null,
      connector: audience?.owner.connector ?? null,
      owner: audience?.owner.externalId ?? null,
      thread: audience?.threadId ?? null,
      id: selection.turnId ?? null,
      exclude: selection.excludeTurnId ?? null,
      private: selection.privateView ? 1 : 0,
      terminalScope: selection.terminalScope ?? null,
      replyChannel: expectedChannel,
    },
  );
  const questions = new Map<string, OpenQuestion[]>();
  for (const q of all<OpenQuestion>(
    db,
    `SELECT id, turn_id, prompt, asked_at,
            (tool_call_id IS NOT NULL AND invocation_digest IS NOT NULL) AS bound,
            EXISTS (
              SELECT 1 FROM json_each(CASE WHEN json_valid(question_message_ids)
                THEN CASE WHEN json_type(question_message_ids) = 'array' THEN question_message_ids END
              END)
              WHERE type = 'integer' AND value > 0
            ) AS telegram_recorded
       FROM approvals
      WHERE decision IS NULL AND withdrawn_at IS NULL AND consumed_at IS NULL
      ORDER BY asked_at ASC`,
  )) {
    const turnQuestions = questions.get(q.turn_id);
    if (turnQuestions === undefined) questions.set(q.turn_id, [q]);
    else turnQuestions.push(q);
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

  const visibleTurns = turns.filter(
    (row) =>
      selection.terminalScope === undefined ||
      row.opening_scope === null ||
      row.opening_scope === selection.terminalScope,
  );
  const items: ActivityItem[] = visibleTurns.map((row) => {
    const question = currentQuestion(row, questions.get(row.id) ?? [], now.getTime());
    const call = calls.get(row.id);
    const state = stateOfTurn(row, {
      openQuestion: question !== undefined,
      openCall: call !== undefined,
      automaticContinuation: automaticContinuation(row),
    });
    const telegramAudience = audience?.owner.connector === 'telegram';
    const telegramQuestionRecorded =
      telegramAudience &&
      row.chat_id !== null &&
      String(row.chat_id) === audience.owner.externalId &&
      question?.telegram_recorded === 1;
    // The composed input can include quoted text and harness context.
    const label =
      selection.privateView === true
        ? ''
        : audience !== undefined
          ? row.authored_text?.trim()
            ? redactText(row.authored_text)
            : 'testo originale non disponibile'
          : question !== undefined
            ? shorten(question.prompt, 'una conferma')
            : shorten(
                row.input_text,
                row.job_id !== null ? (jobGoals.get(row.job_id) ?? row.job_id) : 'senza testo',
              );
    let detail: string | undefined;
    if (state === 'tool') detail = call?.tool;
    else if (state === 'manual_continuation') {
      detail = savedWorkDetail(row, audience !== undefined && !row.authored_text?.trim());
    } else if (state === 'waiting_approval' && telegramAudience && !telegramQuestionRecorded) {
      detail = 'invio della conferma non verificato';
    } else if (state === 'background') {
      if (row.status === 'continuable') detail = 'idoneo alla ripresa automatica';
      else if (row.status === 'waiting' && row.wake_at !== null) {
        detail =
          Date.parse(row.wake_at) <= now.getTime() ? 'attesa terminata' : `riparte ${row.wake_at}`;
      } else detail = row.status;
    } else if (state === 'failed') detail = row.turn_outcome ?? row.delivery ?? 'errore';
    const mayReadOriginal =
      selection.turnId !== undefined &&
      (telegramAudience
        ? row.reply_channel === expectedChannel
        : selection.terminalScope !== undefined && row.opening_scope === selection.terminalScope);
    const original =
      mayReadOriginal && row.authored_text?.trim() ? redactText(row.authored_text) : undefined;
    return {
      state,
      turnId: row.id,
      origin: row.job_id !== null ? `job ${jobGoals.get(row.job_id) ?? row.job_id}` : row.surface,
      label,
      since:
        question?.asked_at ??
        (state === 'tool' ? call?.started_at : undefined) ??
        (state === 'thinking' ? row.claimed_at : null) ??
        row.updated_at,
      needsOwner: state === 'waiting_approval',
      telegramQuestionRecorded,
      ...(selection.turnId === undefined ? {} : { recorded: savedWorkDetail(row, true) }),
      ...(original === undefined ? {} : { original }),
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
  manual_continuation: 'lavoro salvato',
  done: 'fatto',
  failed: 'non è andato a buon fine',
};

function inProgress(item: ActivityItem): boolean {
  return item.state !== 'manual_continuation' && item.state !== 'failed' && item.state !== 'done';
}

export const ACTIVITY_UNAVAILABLE = 'Dettaglio del lavoro non disponibile qui.';

export function isActivityId(value: string): boolean {
  // Fits in Telegram's callback_data alongside the action prefix.
  return /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,55}$/.test(value);
}

export function readActivityOverview(
  db: Database.Database,
  now: Date,
  audience: ActivityAudience,
  options: Pick<ActivitySelection, 'excludeTurnId' | 'terminalScope'> = {},
): { text: string; ids: string[] } {
  const { items } = collectActivity(db, now, 'host', audience, { ...options, privateView: true });
  const active = items.filter(inProgress);
  const saved = items.filter((item) => item.state === 'manual_continuation');
  const failed = items.filter((item) => item.state === 'failed');
  const lines: string[] = [];
  const ids: string[] = [];
  if (active.length === 0) lines.push('niente in corso.');
  let remaining = 8;
  for (const [heading, group] of [
    ['in corso', active],
    ['ripresa su richiesta', saved],
    ["andati male nell'ultima ora", failed],
  ] as const) {
    if (group.length === 0) continue;
    lines.push(`${heading} (${group.length}):`);
    for (const item of group.toReversed().slice(0, remaining)) {
      if (!isActivityId(item.turnId)) continue;
      ids.push(item.turnId);
      lines.push(`• ${VERB[item.state]} · ${ago(item.since, now)} · ${item.turnId}`);
      remaining -= 1;
    }
  }
  if (active.some((item) => item.telegramQuestionRecorded)) {
    lines.push('Per rispondere, usa i pulsanti nel messaggio di conferma.');
  }
  if (items.length > ids.length) lines.push(`Mostrati ${ids.length} di ${items.length} lavori.`);
  return { text: lines.join('\n'), ids };
}

/** The transport authorizes the viewer before calling this exact, read-only lookup. */
export function readActivityDetail(
  db: Database.Database,
  now: Date,
  audience: ActivityAudience,
  turnId: string,
  terminalScope?: string,
): string | null {
  if (
    !isActivityId(turnId) ||
    (audience.owner.connector === 'cli' && terminalScope === undefined)
  ) {
    return null;
  }
  const [item] = collectActivity(db, now, 'host', audience, {
    turnId,
    privateView: true,
    ...(terminalScope === undefined ? {} : { terminalScope }),
  }).items;
  if (item === undefined) return null;
  const metadata = `${item.recorded} · ${VERB[item.state]}`;
  return item.original === undefined
    ? `${metadata}\nTesto originale non disponibile.`
    : `${metadata}\n\n${item.original}`;
}

/** Un testo solo, per Telegram e per il terminale: nessuna superficie lo riscrive. */
export function formatActivity(snapshot: ActivitySnapshot, now: Date): string {
  const lines: string[] = [];
  const open = snapshot.items.filter(inProgress);
  const manual = snapshot.items.filter((i) => i.state === 'manual_continuation');
  const failed = snapshot.items.filter((i) => i.state === 'failed');
  const listing = (item: ActivityItem) =>
    `• ${VERB[item.state]}${item.detail === undefined ? '' : ` (${item.detail})`} — «${item.label}», ${ago(item.since, now)} · ${item.origin}`;

  if (open.length === 0 && (manual.length > 0 || failed.length === 0))
    lines.push('niente in corso.');
  if (open.length > 0) lines.push(`in corso (${String(open.length)}):`, ...open.map(listing));
  if (open.some((i) => i.telegramQuestionRecorded))
    lines.push('Per rispondere, usa i pulsanti nel messaggio di conferma.');
  if (manual.length > 0)
    lines.push(`ripresa su richiesta (${String(manual.length)}):`, ...manual.map(listing));
  if (failed.length > 0)
    lines.push(`andati male nell'ultima ora (${String(failed.length)}):`, ...failed.map(listing));
  if (snapshot.nextJob !== null) {
    lines.push(`prossimo job: «${snapshot.nextJob.label}» ${inTime(snapshot.nextJob.at, now)}.`);
  }
  return lines.join('\n');
}

/** Una riga per `muffin status`: il conteggio e la strada per il dettaglio. */
export function activityLine(snapshot: ActivitySnapshot): string {
  const open = snapshot.items.filter(inProgress).length;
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
  const open = snapshot.items.filter(inProgress).length;
  if (open === 0) return '';
  const owner = snapshot.items.filter((i) => i.needsOwner).length;
  return `${String(open)} in corso${owner > 0 ? ` · ${String(owner)} aspetta te` : ''}`;
}
