import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { isFullBuildSha } from '../gateway/installed-build.js';
import type { Principal } from '../policy/types.js';

export const UPDATE_CHANNELS = ['main', 'dev'] as const;
export type UpdateChannel = (typeof UPDATE_CHANNELS)[number];

export function isUpdateChannel(value: string): value is UpdateChannel {
  return UPDATE_CHANNELS.some((channel) => value === channel);
}

export function isUpdateRequestId(value: string): boolean {
  return /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
}
export type UpdateOrigin =
  | { surface: 'cli'; principal: Principal; eventId: string }
  | {
      surface: 'telegram' | 'discord';
      principal: Principal;
      eventId: string;
      directAddress: string;
      authored: boolean;
    };

export type AuthenticatedUpdateOrigin = {
  surface: UpdateOrigin['surface'];
  ownerId: string;
  eventId: string;
  directAddress: string | null;
};

function authenticate(origin: UpdateOrigin): AuthenticatedUpdateOrigin | null {
  if (
    origin.principal.kind !== 'owner' ||
    origin.principal.connector !== origin.surface ||
    !/^[a-z0-9._:-]{1,128}$/i.test(origin.eventId) ||
    origin.principal.externalId === ''
  ) {
    return null;
  }
  if (origin.surface === 'cli') {
    if (origin.principal.externalId !== 'local') return null;
  } else {
    const id = /^[1-9]\d{0,24}$/;
    if (!origin.authored || !id.test(origin.directAddress) || !id.test(origin.principal.externalId))
      return null;
  }
  return {
    surface: origin.surface,
    ownerId: origin.principal.externalId,
    eventId: origin.eventId,
    directAddress: origin.surface === 'cli' ? null : origin.directAddress,
  };
}

type UpdateState =
  | 'queued'
  | 'running'
  | 'pending_restart'
  | 'uncertain'
  | 'succeeded'
  | 'unchanged'
  | 'failed'
  | 'busy';

export type UpdateReceipt = {
  id: string;
  origin: AuthenticatedUpdateOrigin;
  channel: UpdateChannel;
  state: UpdateState;
  activeRequestId: string | null;
  previousSha: string | null;
  targetSha: string | null;
};

export type UpdateAdmission =
  | { kind: 'queued' | 'duplicate' | 'busy'; receipt: UpdateReceipt }
  | { kind: 'denied' };

type ReceiptRow = {
  id: string;
  surface: AuthenticatedUpdateOrigin['surface'];
  owner_id: string;
  event_id: string;
  direct_address: string | null;
  channel: UpdateChannel;
  state: UpdateState;
  active_request_id: string | null;
  previous_sha: string | null;
  target_sha: string | null;
};

function toReceipt(row: ReceiptRow): UpdateReceipt {
  return {
    id: row.id,
    origin: {
      surface: row.surface,
      ownerId: row.owner_id,
      eventId: row.event_id,
      directAddress: row.direct_address,
    },
    channel: row.channel,
    state: row.state,
    activeRequestId: row.active_request_id,
    previousSha: row.previous_sha,
    targetSha: row.target_sha,
  };
}

const ACTIVE_STATES = "('queued','running','pending_restart','uncertain')";
const releaseBinding = z.object({
  sha: z.string().refine(isFullBuildSha),
  entry: z.string(),
  forwardFrom: z.string().refine(isFullBuildSha).optional(),
});
const releasePublication = z.object({
  launcher: z.string(),
  previous: releaseBinding,
  previousBefore: releaseBinding.nullable(),
  currentBefore: releaseBinding.nullable(),
  current: releaseBinding,
});
export type ReleasePublication = z.infer<typeof releasePublication>;
export type ReleaseObservation = {
  activeLauncherSha: string | null;
  runningReadySha: string | null;
  metadata: 'previous' | 'target' | 'unknown';
};

/** A per-Home receipt reserves the effect before a caller acknowledges the source event. */
export class UpdateRequestStore {
  constructor(
    private readonly db: Database.Database,
    private readonly now: () => Date = () => new Date(),
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS update_requests (
        id TEXT PRIMARY KEY,
        surface TEXT NOT NULL CHECK (surface IN ('cli','telegram','discord')),
        owner_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        direct_address TEXT,
        channel TEXT NOT NULL CHECK (channel IN ('main','dev')),
        state TEXT NOT NULL CHECK (state IN ('queued','running','pending_restart','uncertain','succeeded','unchanged','failed','busy')),
        active_request_id TEXT,
        previous_sha TEXT,
        target_sha TEXT,
        publication TEXT,
        launch_attempts INTEGER NOT NULL DEFAULT 0,
        repair_attempts INTEGER NOT NULL DEFAULT 0,
        restart_requested INTEGER NOT NULL DEFAULT 0,
        needs_attention INTEGER NOT NULL DEFAULT 0,
        notice TEXT NOT NULL DEFAULT 'pending' CHECK (notice IN ('pending','attempting','sent','failed')),
        created_at TEXT NOT NULL,
        UNIQUE (surface, owner_id, event_id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_one_active_update
        ON update_requests ((1)) WHERE state IN ${ACTIVE_STATES};
    `);
  }

  submit(origin: UpdateOrigin, channel: UpdateChannel): UpdateAdmission {
    const request = authenticate(origin);
    if (request === null || !isUpdateChannel(channel)) return { kind: 'denied' };
    return this.db
      .transaction((): UpdateAdmission => {
        const replay = this.db
          .prepare(
            'SELECT * FROM update_requests WHERE surface = ? AND owner_id = ? AND event_id = ?',
          )
          .get(request.surface, request.ownerId, request.eventId) as ReceiptRow | undefined;
        if (replay !== undefined) return { kind: 'duplicate', receipt: toReceipt(replay) };
        const active = this.active();
        const state = active === null ? 'queued' : 'busy';
        const receipt: UpdateReceipt = {
          id: randomUUID(),
          origin: request,
          channel,
          state,
          activeRequestId: active?.id ?? null,
          previousSha: null,
          targetSha: null,
        };
        this.db
          .prepare(`
        INSERT INTO update_requests
          (id, surface, owner_id, event_id, direct_address, channel, state, active_request_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
          .run(
            receipt.id,
            request.surface,
            request.ownerId,
            request.eventId,
            request.directAddress,
            channel,
            state,
            receipt.activeRequestId,
            this.now().toISOString(),
          );
        return { kind: state, receipt };
      })
      .immediate();
  }

  byId(id: string): UpdateReceipt | null {
    const row = this.db.prepare('SELECT * FROM update_requests WHERE id = ?').get(id) as
      | ReceiptRow
      | undefined;
    return row === undefined ? null : toReceipt(row);
  }

  active(): UpdateReceipt | null {
    const row = this.db
      .prepare(`SELECT * FROM update_requests WHERE state IN ${ACTIVE_STATES}`)
      .get() as ReceiptRow | undefined;
    return row === undefined ? null : toReceipt(row);
  }

  /** Bound retries before a worker has claimed the work, including a rejected launch. */
  reserveLaunch(id: string): boolean {
    return (
      this.db
        .prepare(`
      UPDATE update_requests SET launch_attempts = launch_attempts + 1
      WHERE id = ? AND state = 'queued' AND launch_attempts < 3
    `)
        .run(id).changes === 1
    );
  }

  reserveRepair(id: string): boolean {
    return (
      this.db
        .prepare(`
      UPDATE update_requests SET repair_attempts = repair_attempts + 1
      WHERE id = ? AND state IN ('running','pending_restart','uncertain')
      AND publication IS NOT NULL AND repair_attempts < 2
    `)
        .run(id).changes === 1
    );
  }

  awaitingNotices(local: boolean): UpdateReceipt[] {
    const operator = local ? '=' : '!=';
    const rows = this.db
      .prepare(`
      SELECT * FROM update_requests WHERE surface ${operator} 'cli' AND notice = 'pending'
      AND (state IN ('succeeded','unchanged','failed') OR needs_attention = 1) ORDER BY created_at, id
    `)
      .all() as ReceiptRow[];
    return rows.map(toReceipt);
  }

  claimNotice(id: string): boolean {
    return (
      this.db
        .prepare(`
      UPDATE update_requests SET notice = 'attempting' WHERE id = ? AND notice = 'pending'
      AND (state IN ('succeeded','unchanged','failed') OR needs_attention = 1)
    `)
        .run(id).changes === 1
    );
  }

  settleNotice(id: string, notice: 'pending' | 'sent' | 'failed'): void {
    this.db
      .prepare(`
      UPDATE update_requests SET notice = ? WHERE id = ? AND notice = 'attempting'
    `)
      .run(notice, id);
  }

  markAttention(id: string): void {
    this.db
      .prepare(`
      UPDATE update_requests SET needs_attention = 1
      WHERE id = ? AND state IN ('pending_restart','uncertain')
    `)
      .run(id);
  }

  /** Called by the supervised helper, never by the launcher or chat acknowledgement. */
  claim(id: string): boolean {
    return (
      this.db
        .prepare(`UPDATE update_requests SET state = 'running' WHERE id = ? AND state = 'queued'`)
        .run(id).changes === 1
    );
  }

  /** Record the exact transition before touching release files or launchers. */
  planActivation(id: string, previousSha: string, targetSha: string): boolean {
    if (!isFullBuildSha(previousSha) || !isFullBuildSha(targetSha)) return false;
    return (
      this.db
        .prepare(`
      UPDATE update_requests SET previous_sha = ?, target_sha = ?
      WHERE id = ? AND state = 'running' AND previous_sha IS NULL AND target_sha IS NULL
    `)
        .run(previousSha, targetSha, id).changes === 1
    );
  }

  /** Persist exact metadata on the last safe boundary before replacing the launcher. */
  recordPublication(id: string, publication: ReleasePublication): boolean {
    const checked = releasePublication.safeParse(publication);
    if (!checked.success) return false;
    return (
      this.db
        .prepare(`
      UPDATE update_requests SET publication = ?
      WHERE id = ? AND state = 'running' AND previous_sha = ? AND target_sha = ?
      AND publication IS NULL
    `)
        .run(JSON.stringify(checked.data), id, publication.previous.sha, publication.current.sha)
        .changes === 1
    );
  }

  publication(id: string): ReleasePublication | null {
    const row = this.db.prepare('SELECT publication FROM update_requests WHERE id = ?').get(id) as
      | { publication: string | null }
      | undefined;
    if (row?.publication == null) return null;
    try {
      const parsed = releasePublication.safeParse(JSON.parse(row.publication));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  /** A stopped helper may recover a pending restart only if nobody requested it before. */
  claimRestart(id: string): boolean {
    return (
      this.db
        .prepare(`
      UPDATE update_requests SET restart_requested = 1
      WHERE id = ? AND state = 'pending_restart' AND restart_requested = 0
    `)
        .run(id).changes === 1
    );
  }

  /** Only the caller with live same-Home gateway readiness evidence may settle success. */
  verifyRestart(id: string, codeSha: string, metadata: ReleaseObservation['metadata']): boolean {
    if (metadata !== 'target') return false;
    return (
      this.db
        .prepare(`
      UPDATE update_requests SET state = 'succeeded'
      WHERE id = ? AND state = 'pending_restart' AND target_sha = ?
    `)
        .run(id, codeSha).changes === 1
    );
  }

  fail(id: string): boolean {
    return (
      this.db
        .prepare(`
      UPDATE update_requests SET state = 'failed'
      WHERE id = ? AND state IN ('queued','running') AND target_sha IS NULL
    `)
        .run(id).changes === 1
    );
  }

  /** Call after the supervisor attests the worker stopped. Unknown states are never rerun. */
  recoverStoppedWorker(id: string, observation: ReleaseObservation): UpdateState | null {
    return this.db
      .transaction(() => {
        const current = this.byId(id);
        if (
          current === null ||
          (current.state !== 'running' &&
            current.state !== 'pending_restart' &&
            current.state !== 'uncertain')
        ) {
          return null;
        }
        const { previousSha, targetSha } = current;
        let state: UpdateState = 'uncertain';
        if (targetSha === null)
          state = 'failed'; // The worker never recorded permission to apply.
        else if (observation.metadata === 'target' && observation.activeLauncherSha === targetSha) {
          state =
            observation.runningReadySha === targetSha
              ? previousSha === targetSha
                ? 'unchanged'
                : 'succeeded'
              : 'pending_restart';
        } else if (
          observation.metadata === 'previous' &&
          observation.activeLauncherSha === previousSha &&
          previousSha !== null &&
          observation.runningReadySha === previousSha
        ) {
          state = previousSha === targetSha ? 'unchanged' : 'failed';
        }
        this.db.prepare('UPDATE update_requests SET state = ? WHERE id = ?').run(state, id);
        return state;
      })
      .immediate();
  }
}

export type SubmitUpdate = (origin: UpdateOrigin, channel: UpdateChannel) => UpdateAdmission;

export type UpdateCommand = { kind: 'update'; channel: UpdateChannel | null } | { kind: 'invalid' };

/** Only a complete command from the adapter's own-text field can select maintenance. */
export function parseUpdateCommand(text: string): UpdateCommand | null {
  const command = text.trim();
  if (!/^\/update(?:[ \t]|$)/i.test(command)) return null;
  const args = /^\/update(?:[ \t]+(?:--channel[ \t]+)?(main|dev))?$/i.exec(command);
  if (args === null) return { kind: 'invalid' };
  const channel = args[1]?.toLowerCase();
  return { kind: 'update', channel: channel === 'dev' || channel === 'main' ? channel : null };
}

export function updateCommandReply(
  text: string,
  origin: UpdateOrigin,
  submit?: SubmitUpdate,
  attestedChannel?: UpdateChannel,
): string | null {
  const command = parseUpdateCommand(text);
  if (command === null || authenticate(origin) === null) return null;
  if (submit === undefined) {
    return 'Su questa installazione puoi aggiornare Muffin dal terminale con `muffin update`.';
  }
  if (command.kind === 'invalid') return 'Usa /update main oppure /update dev.';
  const channel = command.channel ?? attestedChannel;
  if (channel === undefined)
    return 'Scegli quale versione installare: /update main per la versione promossa, /update dev per quella di test.';
  const result = submit(origin, channel);
  switch (result.kind) {
    case 'denied':
      return null;
    case 'queued':
      return 'Ho registrato la richiesta di aggiornamento. Ti dirò com’è andata.';
    case 'busy':
      return 'C’è già una richiesta di aggiornamento da completare o verificare.';
    case 'duplicate':
      return 'Questa richiesta di aggiornamento è già registrata.';
  }
}
