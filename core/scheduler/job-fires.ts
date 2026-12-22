import type Database from 'better-sqlite3';
import { civilDay } from '../calendar/civil-day.js';
import { ensureColumn } from '../lock/durable.js';
import type { Job } from './jobs.js';

/**
 * The identity/idempotency bridge from a due occurrence to a durable turn.
 *
 * Owner decision, verbatim (2026-08-17, B7/ADR-0035 emendamento №3's open
 * item): *"ogni occorrenza stabile `(job_id, scheduled_for)` deve mappare a
 * UNA sola identità durevole di lavoro/turno; dopo crash Muffin continua o
 * conclude quella stessa identità, non crea un secondo turn e non abbandona
 * il primo."* This table is that mapping, nothing more — **not** a second
 * `TurnStore`. It never carries a transcript, a status or an outcome; `turns`
 * owns all of that. It owns exactly three facts: which occurrence this is,
 * which turn it is bound to (once one exists), and whether the scheduler has
 * finished handling it.
 *
 * `scheduled_for` is the occurrence **that was due** — `Job.nextFireAt` as
 * read at the moment `due()` returned it — never the wall-clock instant a
 * process happened to notice it. Two processes racing on the same cron slot
 * agree on this string; they would not agree on "when I got to it".
 *
 * `(job_id, scheduled_for)` is the primary key, which is the UNIQUE
 * constraint the mandate asks for: SQLite enforces one row per occurrence at
 * the storage layer, not merely by convention in the code that writes it.
 *
 * ## Why additive, on the owner's existing database
 *
 * Same shape as `jobs`/`turns`/every other store in this repo (`AGENTS.md`,
 * `core/turns/store.ts`'s own docstring on migration cost): `CREATE TABLE IF
 * NOT EXISTS` in the constructor is a no-op on a database that already has
 * the table and creates it fresh on one that does not. There is nothing to
 * backfill — a fire this table has never seen simply does not exist yet, and
 * the first `claim()` for it creates the row.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS job_fires (
  job_id        TEXT NOT NULL,
  scheduled_for TEXT NOT NULL,
  turn_id       TEXT,
  settled_at    TEXT,
  created_at    TEXT NOT NULL,
  -- Ricevuta di consegna silenziosa (#598 S4, proprietà 9): 1 quando il fire
  -- ha chiuso un successo ordinario senza messaggio per policy
  -- ("jobs.delivery = 'silent'"), 0 altrimenti. Default 0: le occorrenze
  -- registrate prima di questa colonna hanno parlato come oggi, e la
  -- migrazione non riscrive la loro storia. Non è un secondo "turns.delivery":
  -- quella colonna dice se il messaggio è partito, questa dice se è stato
  -- scelto di non farlo partire — e "core/turns/*" resta intoccato.
  silent        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (job_id, scheduled_for)
);
`;

export type JobFire = {
  jobId: string;
  scheduledFor: string;
  /** `null` until a turn exists for this occurrence. */
  turnId: string | null;
  /** `null` until the scheduler has finished handling this occurrence. */
  settledAt: string | null;
  /**
   * `true` when this occurrence settled a routine success with zero
   * conversational message under a `silent` delivery policy (#598 S4). The
   * durable receipt `core/autonomy/run-status.ts` reads — `false` on every
   * legacy row and every delivered fire.
   */
  silent: boolean;
};

type Row = {
  job_id: string;
  scheduled_for: string;
  turn_id: string | null;
  settled_at: string | null;
  silent?: number | null;
};

function toFire(row: Row): JobFire {
  return {
    jobId: row.job_id,
    scheduledFor: row.scheduled_for,
    turnId: row.turn_id,
    settledAt: row.settled_at,
    // `=== 1` e non truthy: stessa disciplina di `jobs.run_once` — una riga
    // corrotta a mano non deve diventare una ricevuta silenziosa per caso.
    silent: row.silent === 1,
  };
}

export class JobFireStore {
  private readonly insertStmt: Database.Statement;
  private readonly getStmt: Database.Statement;
  private readonly bindStmt: Database.Statement;
  private readonly settleStmt: Database.Statement;
  private pendingScheduledReplyStmt: Database.Statement | undefined;

  constructor(
    private readonly db: Database.Database,
    private readonly clock: () => Date = () => new Date(),
  ) {
    db.exec(SCHEMA);
    // Stessa rete di `jobs` (`core/scheduler/jobs.ts`): `CREATE TABLE IF NOT
    // EXISTS` è un no-op su una tabella che esiste già, quindi senza questa
    // riga un database con fuochi registrati prima di S4 non avrebbe mai la
    // colonna `silent` — e la prima `settle({ silent: true })` morirebbe con
    // «table job_fires has no column named silent» sul giro che doveva tacere.
    ensureColumn(db, 'job_fires', 'silent', 'silent INTEGER NOT NULL DEFAULT 0');
    // OR IGNORE, not OR REPLACE: a second `claim` for a key that already
    // exists (a retry after a crash, a second process reading the same due
    // list) must leave whatever the first claim wrote — including a `turn_id`
    // it may since have gained — untouched. Replacing would silently unbind a
    // turn that already exists, which is precisely the second-turn bug this
    // table exists to rule out.
    this.insertStmt = db.prepare(
      `INSERT OR IGNORE INTO job_fires (job_id, scheduled_for, turn_id, settled_at, created_at)
       VALUES (@jobId, @scheduledFor, NULL, NULL, @now)`,
    );
    this.getStmt = db.prepare(
      `SELECT * FROM job_fires WHERE job_id = @jobId AND scheduled_for = @scheduledFor`,
    );
    // Guarded on `turn_id IS NULL`: whichever caller's write lands first wins,
    // and a loser's `changes === 0` is how `bind` (below) knows to hand back
    // the winner's id instead of its own — never two turns for one occurrence,
    // even if two processes both decided this fire looked unbound at once.
    this.bindStmt = db.prepare(
      `UPDATE job_fires SET turn_id = @turnId WHERE job_id = @jobId AND scheduled_for = @scheduledFor AND turn_id IS NULL`,
    );
    // Guarded on `settled_at IS NULL` for the same reason: idempotent under a
    // retry, and the first settlement is the one that counts.
    this.settleStmt = db.prepare(
      `UPDATE job_fires SET settled_at = @now, silent = @silent
        WHERE job_id = @jobId AND scheduled_for = @scheduledFor AND settled_at IS NULL`,
    );
  }

  /**
   * The occurrence exists before any work does — fault point 1 (crash before
   * the fire → it gets created) and its own recovery in one method: calling
   * this again for a key that already has a row is a read, not a write.
   */
  claim(jobId: string, scheduledFor: string): JobFire {
    this.insertStmt.run({ jobId, scheduledFor, now: this.clock().toISOString() });
    const row = this.getStmt.get({ jobId, scheduledFor }) as Row | undefined;
    if (!row) throw new Error(`job_fires non scritto per ${jobId}@${scheduledFor}`);
    return toFire(row);
  }

  /**
   * First writer wins, and every caller — first or raced — gets back the id
   * that actually landed rather than the one it proposed. A caller that lost
   * never has a turn of its own to run: it asks what the winner's id is and
   * defers to it, which is what makes a second, competing turn for the same
   * occurrence structurally unreachable rather than merely unlikely.
   */
  bind(jobId: string, scheduledFor: string, turnId: string): string {
    this.bindStmt.run({ jobId, scheduledFor, turnId });
    const row = this.getStmt.get({ jobId, scheduledFor }) as Row | undefined;
    if (!row || row.turn_id === null) {
      throw new Error(`job_fires senza turn_id dopo bind per ${jobId}@${scheduledFor}`);
    }
    return row.turn_id;
  }

  /**
   * Marks the occurrence as fully handled by the scheduler. Idempotent, so a
   * duplicate tick or a retried delivery never moves `settled_at` a second
   * time. `Scheduler` calls this immediately before `markRan` and never
   * after — fault point 7, "solo dopo il settlement avanza la schedule".
   *
   * `opts.silent` (#598 S4) writes the silent receipt on the same row, in the
   * same guarded write: a routine success the delivery policy chose not to
   * message. Omitted or false = the occurrence spoke (or failed speaking) as
   * today. The `settled_at IS NULL` guard covers both: whoever settles first
   * owns the receipt too, and a retry never rewrites either.
   */
  settle(jobId: string, scheduledFor: string, opts?: { silent?: boolean }): void {
    this.settleStmt.run({
      jobId,
      scheduledFor,
      now: this.clock().toISOString(),
      silent: opts?.silent === true ? 1 : 0,
    });
  }

  get(jobId: string, scheduledFor: string): JobFire | null {
    const row = this.getStmt.get({ jobId, scheduledFor }) as Row | undefined;
    return row ? toFire(row) : null;
  }

  /** Skip the cursor lock on the ordinary runner path, including a replay
   * of completed Work. Revalidate any candidate under the lock. */
  mayHaveHandoff(jobId: string, scheduledFor: string): boolean {
    const fire = this.get(jobId, scheduledFor);
    if (!fire?.turnId || fire.silent) return false;
    return (
      fire.settledAt !== null ||
      this.db
        .prepare("SELECT 1 FROM turns WHERE id = ? AND status = 'waiting'")
        .get(fire.turnId) !== undefined
    );
  }

  /** Called under the cursor write lock. A suspension commits before both
   * scheduler writes. Completed Work still needs its own delivery recovery. */
  recoverHandoff(job: Job): Date | null {
    const jobId = job.id;
    const scheduledFor = job.nextFireAt.toISOString();
    const fire = this.get(jobId, scheduledFor);
    if (!fire?.turnId || fire.silent) return null;
    if (fire.settledAt) {
      const pending = this.db
        .prepare("SELECT 1 FROM turns WHERE id = ? AND job_id = ? AND status <> 'done'")
        .get(fire.turnId, jobId);
      return pending ? new Date(fire.settledAt) : null;
    }

    // Recover a missing receipt only for a released scheduler wait with a
    // successful tool outcome. An unverified binding or pending effect still
    // belongs to normal recovery. Never change the Work or its delivery.
    const suspendedAt = this.db
      .prepare(`
        SELECT updated_at FROM turns t
        WHERE t.id = @turnId AND t.job_id = @jobId AND t.tenant = @tenant
          AND t.surface = @channel AND json_extract(t.reply_to, '$.channel') = @channel
          AND json_extract(t.principal, '$.kind') = 'system'
          AND json_extract(t.principal, '$.source') = 'scheduler'
          AND t.status = 'waiting' AND t.delivery = 'pending' AND t.turn_outcome IS NULL
          AND t.claimed_by IS NULL AND t.claim_token IS NULL AND t.wake_at IS NOT NULL
          AND (t.wait_for IS NULL OR t.wait_for GLOB 'process_exit:*')
          AND EXISTS (SELECT 1 FROM turn_tool_calls WHERE turn_id = t.id
            AND tool = 'wait' AND capability = 'turn.wait' AND ended_at IS NOT NULL AND is_error = 0)
          AND NOT EXISTS (SELECT 1 FROM turn_tool_calls WHERE turn_id = t.id AND ended_at IS NULL)
      `)
      .pluck()
      .get({ turnId: fire.turnId, jobId, tenant: job.origin.tenant, channel: job.channel });
    if (typeof suspendedAt !== 'string') return null;
    const result = this.settleStmt.run({ jobId, scheduledFor, now: suspendedAt, silent: 0 });
    if (result.changes !== 1) throw new Error('Cannot settle suspended occurrence');
    return new Date(suspendedAt);
  }

  /** Called inside the job cursor transaction. A crash may have written a
   * claim or binding but no Work. Leave any real Work to resolveBound. */
  settleUnstarted(jobId: string, scheduledFor: string): boolean {
    const fire = this.get(jobId, scheduledFor);
    if (!fire) return true;
    if (
      fire.turnId !== null &&
      this.db.prepare('SELECT 1 FROM turns WHERE id = ?').get(fire.turnId)
    )
      return false;
    this.settle(jobId, scheduledFor);
    return true;
  }

  /** A wait may already have advanced jobs.next_fire_at. Only the binding
   * identifies which local date this particular answer belongs to. */
  answerWindow(job: Job, turnId: string): 'current' | 'expired' | 'silent' {
    if (!job.oncePerLocalDay) return 'current';
    const fire = this.db
      .prepare('SELECT scheduled_for, silent FROM job_fires WHERE job_id = ? AND turn_id = ?')
      .get(job.id, turnId) as Pick<Row, 'scheduled_for' | 'silent'> | undefined;
    if (!fire) throw new Error('Missing routine occurrence');
    if (fire.silent === 1) return 'silent';
    const at = Date.parse(fire.scheduled_for);
    if (!Number.isFinite(at)) throw new Error('Invalid routine occurrence');
    // Read the clock last, after SQLite and local calendar resolution.
    const { start, end } = civilDay(at, job.timezone);
    const now = this.clock().getTime();
    return now >= start.toMillis() && now < end.toMillis() ? 'current' : 'expired';
  }

  expiredAnswer(job: Job, turnId: string): boolean {
    return this.answerWindow(job, turnId) !== 'current';
  }

  /** Only the winning terminal/Discord caller, before its first write,
   * can undo its own claim. Never expose a replayable pending answer. */
  silenceUnsentClaim(jobId: string, turnId: string, claimedAt: string): boolean {
    return this.db
      .transaction(() => {
        const released = this.db
          .prepare(`
        UPDATE turns SET delivery = 'pending', updated_at = @now
        WHERE id = @turnId AND job_id = @jobId AND updated_at = @claimedAt
          AND delivery = 'possibly_sent' AND status = 'done' AND turn_outcome = 'answered'
          AND (surface IN ('cli', 'discord') OR surface GLOB 'discord:*')
      `)
          .run({ jobId, turnId, claimedAt, now: this.clock().toISOString() });
        if (released.changes !== 1) return false;
        this.silenceAnswer(jobId, turnId);
        return true;
      })
      .immediate();
  }

  /** A journal receipt or pre-send refusal can only close the still-pending
   * answer of this lease on a non-silent daily occurrence. */
  recordPendingAnswer(
    jobId: string,
    turnId: string,
    lease: number,
    delivery: 'sent' | 'possibly_sent' | `failed:${string}`,
  ): boolean {
    const result = this.db
      .prepare(`
      UPDATE turns SET delivery = @delivery, updated_at = @now
      WHERE id = @turnId AND job_id = @jobId AND COALESCE(lease_index, 0) = @lease
        AND status = 'done' AND turn_outcome = 'answered' AND delivery = 'pending'
        AND EXISTS (
          SELECT 1 FROM job_fires f JOIN jobs j ON j.id = f.job_id
          WHERE f.job_id = @jobId AND f.turn_id = @turnId AND f.silent = 0
            AND j.once_per_local_day = 1 AND j.kind = 'goal' AND j.delivery = 'deliver'
        )`)
      .run({ jobId, turnId, lease, delivery, now: this.clock().toISOString() });
    return result.changes === 1;
  }

  /** Record intentional silence after a wait without moving its settlement.
   * Reconciliation of a prior send always precedes this write. */
  silenceAnswer(jobId: string, turnId: string): void {
    const result = this.db
      .prepare(`
      UPDATE job_fires SET silent = 1, settled_at = COALESCE(settled_at, @now)
      WHERE job_id = @jobId AND turn_id = @turnId AND silent = 0 AND EXISTS (
        SELECT 1 FROM turns WHERE id = @turnId AND job_id = @jobId
          AND status = 'done' AND turn_outcome = 'answered' AND delivery = 'pending'
      )`)
      .run({ jobId, turnId, now: this.clock().toISOString() });
    if (result.changes !== 1) throw new Error('Cannot record routine silence');
  }

  /**
   * The scheduler already advanced this occurrence. Its Work can still owe
   * a reply if the turn lane finished after a wait and died during delivery.
   */
  pendingScheduledReply(): string | undefined {
    this.pendingScheduledReplyStmt ??= this.db
      .prepare(`
      SELECT t.id
      FROM job_fires f
      JOIN turns t ON t.id = f.turn_id AND t.job_id = f.job_id
      JOIN jobs j ON j.id = f.job_id
      WHERE f.settled_at IS NOT NULL AND f.silent = 0
        AND t.status = 'done' AND t.delivery = 'pending'
        AND j.kind = 'goal'
        AND t.surface = j.channel
        AND (j.channel = 'telegram' OR j.channel GLOB 'telegram:*'
          OR ((j.channel IN ('cli', 'discord') OR j.channel GLOB 'discord:*')
              AND j.once_per_local_day = 1 AND j.run_once = 0
              AND t.turn_outcome = 'answered' AND json_extract(t.reply_to, '$.channel') = j.channel))
        AND NOT (j.delivery = 'silent' AND t.turn_outcome IS 'answered')
      ORDER BY f.settled_at, t.id
      LIMIT 1
    `)
      .pluck();
    return this.pendingScheduledReplyStmt.get() as string | undefined;
  }
}
