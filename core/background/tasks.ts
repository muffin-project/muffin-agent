import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';

/**
 * Il registro del lavoro che vive oltre il turno che lo ha avviato
 * (ADR-0118 §4, U3).
 *
 * ## Cosa è, e cosa non è
 *
 * Una riga per ogni lavoro staccato (un processo in sfondo di F8, un harness
 * esterno di F12): chi lo ha avviato, dove avvisare, in che stato è. **Non è uno
 * scheduler** (quello è `jobs`) **e non è un secondo `turns`**: un turno ha già la
 * sua riga; questa tiene solo ciò che un turno non può tenere — un lavoro che
 * finisce quando il turno è chiuso e deve poterlo dire alla chat giusta, anche
 * dopo un riavvio. Stesso schema di OpenClaw (*activity ledger*): record, non
 * esecutore.
 *
 * ## Stati
 *
 * `queued → running → succeeded | failed | cancelled | lost`. Uno stato terminale
 * non si riscrive: un `cancelled` o un `failed` resta tale anche se arriva un
 * successo in ritardo (come nel registro di OpenClaw, e per la stessa ragione:
 * un lavoro fermato dall'owner non deve tornare «riuscito»).
 *
 * ## Esecuzione e consegna sono due fatti
 *
 * Il lavoro può essere `succeeded` e l'avviso non essere partito:
 * `notice` dice cosa è successo all'avviso (`pending`, `attempting`, `sent`,
 * `failed:…`, `none`) ed è scritto da un'altra colonna. Un avviso mai consegnato
 * non trasforma il successo in un fallimento. `attempting` che sopravvive a un
 * crash **non** viene rispedito (potrebbe essere già arrivato): è lo stesso
 * criterio del journal di consegna di Telegram (`possibly_sent`).
 *
 * ## Chi avvisa e quando (`notify`)
 *
 * - `done_only` (default per ciò che l'owner ha chiesto a voce): un solo avviso,
 *   alla fine, **alla chat di origine**.
 * - `all`: anche `failed`/`lost`/`cancelled` già sono avvisi; `all` è riservato a
 *   chi vorrà anche gli intermedi (non li emette nessuno oggi).
 * - `silent` (routine, automazioni): nessun avviso; il lavoro resta nel registro
 *   e in `/stato`. Un fallimento di un lavoro `silent` **non** è silenzio: vedi
 *   `noticeFor`, un guasto si dice sempre.
 */

export type BackgroundState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'lost';
export type BackgroundNotify = 'done_only' | 'all' | 'silent';
export type NoticeState = 'pending' | 'attempting' | 'sent' | 'none' | `failed:${string}`;

export type BackgroundTask = {
  id: string;
  /** Chi lo ha prodotto: `process`, `harness`, … Una parola, scelta dal produttore. */
  kind: string;
  /** Una riga che dice di cosa si tratta, per `/stato` e per l'avviso. */
  label: string;
  state: BackgroundState;
  /** Il canale da cui è nato (`telegram:123`, `cli`): dove va l'avviso. */
  originChannel: string;
  /** Il turno che lo ha avviato, quando c'è. */
  originTurn: string | null;
  notify: BackgroundNotify;
  notice: NoticeState;
  /** L'esito in una riga, scritto dal produttore a fine lavoro. */
  summary: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
};

const TERMINAL: readonly BackgroundState[] = ['succeeded', 'failed', 'cancelled', 'lost'];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS background_tasks (
  id             TEXT PRIMARY KEY,
  kind           TEXT NOT NULL,
  label          TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN ('queued','running','succeeded','failed','cancelled','lost')),
  origin_channel TEXT NOT NULL,
  origin_turn    TEXT,
  notify         TEXT NOT NULL CHECK (notify IN ('done_only','all','silent')),
  notice         TEXT NOT NULL,
  summary        TEXT,
  created_at     TEXT NOT NULL,
  started_at     TEXT,
  ended_at       TEXT
);
CREATE INDEX IF NOT EXISTS idx_background_state ON background_tasks(state, created_at);
CREATE INDEX IF NOT EXISTS idx_background_notice ON background_tasks(notice);
`;

type Row = {
  id: string;
  kind: string;
  label: string;
  state: BackgroundState;
  origin_channel: string;
  origin_turn: string | null;
  notify: BackgroundNotify;
  notice: NoticeState;
  summary: string | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
};

const toTask = (r: Row): BackgroundTask => ({
  id: r.id,
  kind: r.kind,
  label: r.label,
  state: r.state,
  originChannel: r.origin_channel,
  originTurn: r.origin_turn,
  notify: r.notify,
  notice: r.notice,
  summary: r.summary,
  createdAt: r.created_at,
  startedAt: r.started_at,
  endedAt: r.ended_at,
});

/**
 * Cosa si dice all'owner per questo lavoro, o `null` se non si dice niente.
 * La sola funzione che decide: lo store non spedisce, il notificatore non decide.
 *
 * Un lavoro `silent` che **riesce** tace; uno che fallisce, si perde o viene
 * annullato da altri no — un guasto che nessuno vede è il difetto che il
 * registro esiste per togliere.
 */
export function noticeFor(task: BackgroundTask): string | null {
  const what = task.summary === null ? '' : `: ${task.summary}`;
  switch (task.state) {
    case 'succeeded':
      return task.notify === 'silent' ? null : `✅ Finito: ${task.label}${what}`;
    case 'failed':
      return `❌ Non è andato a buon fine: ${task.label}${what}`;
    case 'cancelled':
      return task.notify === 'silent' ? null : `⏹ Fermato: ${task.label}${what}`;
    case 'lost':
      return `⚠️ Perso (il processo non c'è più, non so come è finito): ${task.label}`;
    default:
      return null;
  }
}

export class BackgroundTaskStore {
  constructor(
    private readonly db: Database.Database,
    private readonly clock: () => Date = () => new Date(),
  ) {
    db.exec(SCHEMA);
  }

  register(spec: {
    kind: string;
    label: string;
    originChannel: string;
    originTurn?: string | undefined;
    notify?: BackgroundNotify | undefined;
  }): BackgroundTask {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO background_tasks (id, kind, label, state, origin_channel, origin_turn, notify, notice, created_at)
         VALUES (@id, @kind, @label, 'queued', @originChannel, @originTurn, @notify, 'pending', @now)`,
      )
      .run({
        id,
        kind: spec.kind,
        label: spec.label,
        originChannel: spec.originChannel,
        originTurn: spec.originTurn ?? null,
        notify: spec.notify ?? 'done_only',
        now: this.clock().toISOString(),
      });
    return this.get(id) as BackgroundTask;
  }

  get(id: string): BackgroundTask | null {
    const row = this.db.prepare(`SELECT * FROM background_tasks WHERE id = ?`).get(id) as
      | Row
      | undefined;
    return row === undefined ? null : toTask(row);
  }

  /** `queued → running`. `false` se non era in coda (già partito, o già finito). */
  start(id: string): boolean {
    return (
      this.db
        .prepare(
          `UPDATE background_tasks SET state = 'running', started_at = ? WHERE id = ? AND state = 'queued'`,
        )
        .run(this.clock().toISOString(), id).changes === 1
    );
  }

  /**
   * Chiude il lavoro. Lo stato terminale **non si riscrive**: la `WHERE` lo
   * vieta nella stessa istruzione, non in un controllo letto prima.
   */
  finish(
    id: string,
    state: Exclude<BackgroundState, 'queued' | 'running'>,
    summary?: string,
  ): boolean {
    return (
      this.db
        .prepare(
          `UPDATE background_tasks SET state = @state, summary = @summary, ended_at = @now
            WHERE id = @id AND state IN ('queued','running')`,
        )
        .run({ id, state, summary: summary ?? null, now: this.clock().toISOString() }).changes === 1
    );
  }

  /**
   * I lavori che dovrebbero girare e non girano più (riavvio, processo morto).
   * La vivezza la decide chi li ha prodotti — qui arriva solo la risposta — e
   * quelli morti diventano `lost`: l'owner lo legge, invece di aspettare per
   * sempre un avviso che non arriverà.
   */
  sweep(alive: (task: BackgroundTask) => boolean): string[] {
    const lost: string[] = [];
    for (const task of this.active()) {
      if (!alive(task) && this.finish(task.id, 'lost')) lost.push(task.id);
    }
    return lost;
  }

  /** Quelli ancora vivi (`queued` o `running`), dal più vecchio. */
  active(): BackgroundTask[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM background_tasks WHERE state IN ('queued','running') ORDER BY created_at ASC`,
        )
        .all() as Row[]
    ).map(toTask);
  }

  /** Quelli finiti da poco, per `/stato` (i più recenti prima). */
  recent(limit = 5): BackgroundTask[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM background_tasks WHERE state NOT IN ('queued','running')
            ORDER BY ended_at DESC LIMIT ?`,
        )
        .all(limit) as Row[]
    ).map(toTask);
  }

  /** Terminali con l'avviso ancora da mandare. */
  awaitingNotice(): BackgroundTask[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM background_tasks WHERE notice = 'pending' AND state NOT IN ('queued','running')
            ORDER BY ended_at ASC`,
        )
        .all() as Row[]
    )
      .map(toTask)
      .filter((t) => TERMINAL.includes(t.state));
  }

  /** `pending → attempting`, atomico: chi lo vince è l'unico a spedire. */
  claimNotice(id: string): boolean {
    return (
      this.db
        .prepare(
          `UPDATE background_tasks SET notice = 'attempting' WHERE id = ? AND notice = 'pending'`,
        )
        .run(id).changes === 1
    );
  }

  settleNotice(id: string, notice: Exclude<NoticeState, 'pending' | 'attempting'>): void {
    this.db
      .prepare(`UPDATE background_tasks SET notice = ? WHERE id = ? AND notice = 'attempting'`)
      .run(notice, id);
  }

  /** `attempting → pending`: il canale non era ancora raggiungibile, si riprova alla passata dopo. */
  releaseNotice(id: string): void {
    this.db
      .prepare(
        `UPDATE background_tasks SET notice = 'pending' WHERE id = ? AND notice = 'attempting'`,
      )
      .run(id);
  }

  /** Niente da dire (`silent` riuscito): l'avviso non esiste, non è «fallito». */
  noNotice(id: string): void {
    this.db
      .prepare(`UPDATE background_tasks SET notice = 'none' WHERE id = ? AND notice = 'pending'`)
      .run(id);
  }
}
