import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { TelegramApi } from '../connectors/telegram/api.js';
import { escapeHtml } from '../connectors/telegram/render.js';
import { loadConfig, readSecret } from '../core/config/config.js';
import { loadSealedOwner, telegramOwner } from '../core/rot/owner.js';

/**
 * Live status for `/riavvia` and `/aggiorna` (#1333, commodity C8).
 *
 * One Telegram message in the owner's DM, edited in place while the work
 * happens. The state lives in a private file in the home so it survives the
 * gateway restart it describes: the detached update/restart process writes
 * phase transitions synchronously (real signals only — updater steps, exit
 * outcomes, gateway verification), the living gateway edits the message
 * (throttled), and the new gateway resumes the same message on boot and
 * closes it `pronto`/`fallito`. Nobody invents percentages: a phase is
 * shown only when a real producer reported it.
 *
 * The chat id lives only in this private state file (mode 0600): it is
 * never rendered and never logged. Reasons are sanitized and truncated
 * before they can reach the message.
 */

export type SystemCommandKind = 'restart' | 'update';

export type SystemPhase =
  | 'checking'
  | 'downloading'
  | 'installing'
  | 'restarting'
  | 'verifying'
  | 'done'
  | 'failed'
  | 'timeout';

export type SystemStatusState = {
  v: 1;
  id: string;
  kind: SystemCommandKind;
  phase: SystemPhase;
  startedAt: number;
  updatedAt: number;
  deadlineAt: number;
  chatId: number;
  messageId: number | null;
  versionBefore?: string | undefined;
  targetVersion?: string | undefined;
  versionAfter?: string | undefined;
  /** Plain-words note for a final state that is not a failure (e.g. already updated). */
  note?: string | undefined;
  reason?: string | undefined;
  remedy?: string | undefined;
  editFailed?: boolean | undefined;
  finalDelivered?: boolean | undefined;
  /** Last successful edit, persisted so every process shares one throttle. */
  lastEditAt?: number | undefined;
};

/** The slice of the Telegram API the reporter needs; faked in tests. */
export type SystemStatusApi = {
  sendMessage: (
    chatId: number,
    html: string,
    options?: { silent?: boolean },
  ) => Promise<{ message_id: number }>;
  editMessageText: (chatId: number, messageId: number, html: string) => Promise<unknown>;
};

const FINAL_PHASES: ReadonlySet<SystemPhase> = new Set(['done', 'failed', 'timeout']);
export const isFinalPhase = (phase: SystemPhase): boolean => FINAL_PHASES.has(phase);

/** Generous, honest deadlines: past them we say so instead of spinning forever. */
export const SYSTEM_STATUS_DEADLINE_MS: Record<SystemCommandKind, number> = {
  restart: 5 * 60_000,
  update: 20 * 60_000,
};

export function systemStatusPath(home: string): string {
  return join(home, 'system-command-status.json');
}

function isPhase(value: unknown): value is SystemPhase {
  return (
    value === 'checking' ||
    value === 'downloading' ||
    value === 'installing' ||
    value === 'restarting' ||
    value === 'verifying' ||
    value === 'done' ||
    value === 'failed' ||
    value === 'timeout'
  );
}

export function readSystemStatus(home: string): SystemStatusState | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(systemStatusPath(home), 'utf8'));
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const s = raw as Record<string, unknown>;
    const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
    const optString = (v: unknown): boolean => v === undefined || typeof v === 'string';
    const optBool = (v: unknown): boolean => v === undefined || typeof v === 'boolean';
    if (
      s.v !== 1 ||
      typeof s.id !== 'string' ||
      s.id === '' ||
      (s.kind !== 'restart' && s.kind !== 'update') ||
      !isPhase(s.phase) ||
      !finite(s.startedAt) ||
      !finite(s.updatedAt) ||
      !finite(s.deadlineAt) ||
      !finite(s.chatId) ||
      !Number.isSafeInteger(s.chatId) ||
      (s.chatId as number) <= 0 ||
      !(
        s.messageId === null ||
        (finite(s.messageId) && Number.isSafeInteger(s.messageId) && (s.messageId as number) > 0)
      ) ||
      !optString(s.versionBefore) ||
      !optString(s.targetVersion) ||
      !optString(s.versionAfter) ||
      !optString(s.note) ||
      !optString(s.reason) ||
      !optString(s.remedy) ||
      !optBool(s.editFailed) ||
      !optBool(s.finalDelivered) ||
      !(s.lastEditAt === undefined || finite(s.lastEditAt))
    )
      return null;
    return s as unknown as SystemStatusState;
  } catch {
    return null;
  }
}

/** The state a detached producer may still drive: live, of its kind, in window. */
export function liveSystemStatus(
  home: string,
  kind: SystemCommandKind,
  now: number = Date.now(),
): SystemStatusState | null {
  const state = readSystemStatus(home);
  if (state === null || state.kind !== kind) return null;
  if (isFinalPhase(state.phase) || now > state.deadlineAt) return null;
  return state;
}

export function writeSystemStatus(home: string, state: SystemStatusState): void {
  const path = systemStatusPath(home);
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(state)}\n`, { encoding: 'utf8', mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  chmodSync(path, 0o600);
  // Done/failed release the one-at-a-time interlock the old gateway may
  // no longer be alive to release itself. Timeout does NOT: the producer
  // may still be alive past the deadline (a long install), and releasing
  // would let a second command race it. The inflight file goes stale on
  // its own, and a later done/failed (or boot resume) releases it.
  if (state.phase === 'done' || state.phase === 'failed')
    rmSync(join(home, 'system-command.inflight'), { force: true });
}

export function systemInflightPath(home: string): string {
  return join(home, 'system-command.inflight');
}

const INFLIGHT_STALE_MS = 30 * 60_000;

/**
 * One system command at a time: a live state inside its deadline, or a
 * fresh inflight marker (written synchronously by `begin`, before any
 * network, and by the detached spawn). A timeout state with a fresh
 * inflight marker is still busy — the producer may be alive.
 */
export function systemCommandBusy(home: string, now: number = Date.now()): boolean {
  const state = readSystemStatus(home);
  if (state !== null && !isFinalPhase(state.phase) && now <= state.deadlineAt) return true;
  try {
    return now - statSync(systemInflightPath(home)).mtimeMs < INFLIGHT_STALE_MS;
  } catch {
    return false;
  }
}

/** Strip anything secret-shaped and keep the reason short enough to read. */
export function sanitizeReason(text: string): string {
  const cleaned = text
    .replace(/(?:bot)?\d{6,}:[A-Za-z0-9_-]{20,}/g, '[nascosto]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [nascosto]')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[nascosto]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[nascosto]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[nascosto]')
    .replace(
      /\b(password|passwd|pwd|token|api[_-]?key|secret|auth|authorization)\s*[:=]\s*[^\s&,;]+/gi,
      '$1=[nascosto]',
    )
    .replace(/([?&](?:token|api[_-]?key|secret|auth|password)=)[^&\s]+/gi, '$1[nascosto]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1[nascosto]@')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 400 ? `${cleaned.slice(0, 397)}…` : cleaned;
}

const PHASE_LABEL: Record<SystemPhase, string> = {
  checking: 'controllo',
  downloading: 'scarico la versione nuova',
  installing: 'installo',
  restarting: 'riavvio',
  verifying: 'verifico che sia tornato',
  done: 'pronto',
  failed: 'fallito',
  timeout: 'non è tornato in tempo',
};

const PHASE_ORDER: Record<SystemCommandKind, SystemPhase[]> = {
  restart: ['checking', 'restarting', 'verifying'],
  update: ['checking', 'downloading', 'installing', 'restarting', 'verifying'],
};

function elapsedText(state: SystemStatusState, now: number): string {
  const end = isFinalPhase(state.phase) ? state.updatedAt : now;
  const seconds = Math.max(0, Math.round((end - state.startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`;
}

const shortVersion = (sha: string): string => sha.slice(0, 12);

/** The one status message, in plain words. Pure: same state, same text. */
export function renderSystemStatus(state: SystemStatusState, now: number): string {
  const title = state.kind === 'restart' ? 'Riavvio' : 'Aggiornamento';
  const final = isFinalPhase(state.phase);
  const head =
    state.phase === 'done'
      ? `✅ ${title} — pronto`
      : state.phase === 'failed'
        ? `❌ ${title} — fallito`
        : state.phase === 'timeout'
          ? `⏱ ${title} — non è tornato in tempo`
          : `🔄 ${title} in corso`;
  const lines = [head];
  if (!final || state.phase === 'done') {
    const order = PHASE_ORDER[state.kind];
    const current = final ? order.length : order.indexOf(state.phase);
    for (const [index, phase] of order.entries()) {
      const mark = index < current ? '✓' : index === current ? '▶' : '·';
      lines.push(`${mark} ${PHASE_LABEL[phase]}`);
    }
  }
  lines.push(`Tempo: ${elapsedText(state, now)}`);
  const before = state.versionBefore;
  const after = state.versionAfter ?? state.targetVersion;
  if (before !== undefined && after !== undefined && before !== after)
    lines.push(`Versione: ${shortVersion(before)} → ${shortVersion(after)}`);
  else if (after !== undefined)
    lines.push(
      state.phase === 'done'
        ? `Versione: ${shortVersion(after)}`
        : `Versione in arrivo: ${shortVersion(after)}`,
    );
  else if (before !== undefined) lines.push(`Versione: ${shortVersion(before)}`);
  if (state.note !== undefined && state.note !== '') lines.push(state.note);
  if (state.reason !== undefined && state.reason !== '')
    lines.push(`Motivo: ${sanitizeReason(state.reason)}`);
  if (state.remedy !== undefined && state.remedy !== '')
    lines.push(`Rimedio: ${sanitizeReason(state.remedy)}`);
  return lines.join('\n');
}

export type SystemStatusPatch = Partial<
  Pick<
    SystemStatusState,
    'versionBefore' | 'targetVersion' | 'versionAfter' | 'note' | 'reason' | 'remedy'
  >
>;

/**
 * Move the persisted state to a new phase. Returns the new state, or null
 * when the transition must not happen: no state, a different command than
 * the caller expects, or a final state that newer evidence cannot reopen
 * (only `timeout`/`failed` may be upgraded to `done` by a gateway that
 * demonstrably came back inside the resume window).
 */
export function transitionSystemStatus(
  home: string,
  phase: SystemPhase,
  patch: SystemStatusPatch = {},
  opts: { kind?: SystemCommandKind; targetVersion?: string; now?: number; id?: string } = {},
): SystemStatusState | null {
  const state = readSystemStatus(home);
  if (state === null) return null;
  if (opts.kind !== undefined && state.kind !== opts.kind) return null;
  if (opts.id !== undefined && state.id !== opts.id) return null;
  if (
    opts.targetVersion !== undefined &&
    state.targetVersion !== undefined &&
    state.targetVersion !== opts.targetVersion
  )
    return null;
  const now = opts.now ?? Date.now();
  if (isFinalPhase(state.phase)) {
    const upgradeable =
      phase === 'done' &&
      state.phase !== 'done' &&
      now <= state.deadlineAt + SYSTEM_STATUS_DEADLINE_MS[state.kind];
    if (!upgradeable) return null;
  }
  const next: SystemStatusState = {
    ...state,
    ...patch,
    phase,
    updatedAt: now,
    // A successful transition is always a new text to deliver — including
    // timeout/failed upgraded to done by a gateway that came back late.
    finalDelivered: undefined,
  };
  writeSystemStatus(home, next);
  return next;
}

const DELIVER_LOCK_STALE_MS = 30_000;

/**
 * Owns delivery of the one message: initial send, throttled edits while
 * the gateway lives, final edit (or one declared fallback message when
 * editing is impossible), resume after the restart, and the honest
 * timeout when the deadline passes with nobody back.
 */
export class SystemStatusReporter {
  private lastText = '';
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly home: string,
    private readonly api: SystemStatusApi | null,
    private readonly opts: {
      now?: () => number;
      throttleMs?: number;
      pollMs?: number;
      /**
       * Live owner binding. When provided, delivery happens only while it
       * still resolves to the state's chat: `undefined` (binding gone or
       * refused) blocks delivery, it never bypasses the check.
       */
      ownerChat?: () => number | undefined;
    } = {},
  ) {}

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private chatStillOwner(state: SystemStatusState): boolean {
    if (this.opts.ownerChat === undefined) return true;
    return this.opts.ownerChat() === state.chatId;
  }

  /**
   * Persist state + inflight synchronously, before any network, then send
   * the one message. A live command is never overwritten: `refused:true`
   * means the caller must not spawn a second one. `sent:false` (without
   * refusal) means the caller declares that the final outcome will arrive
   * as a new message instead of live edits.
   */
  async begin(
    kind: SystemCommandKind,
    chatId: number,
    patch: SystemStatusPatch = {},
  ): Promise<{ sent: boolean; refused?: boolean }> {
    const now = this.now();
    if (systemCommandBusy(this.home, now)) return { sent: false, refused: true };
    const state: SystemStatusState = {
      v: 1,
      id: randomUUID(),
      kind,
      phase: 'checking',
      startedAt: now,
      updatedAt: now,
      deadlineAt: now + SYSTEM_STATUS_DEADLINE_MS[kind],
      chatId,
      messageId: null,
      ...patch,
    };
    writeSystemStatus(this.home, state);
    // Interlock before the network: a second confirmation racing the send
    // sees busy state/inflight and is refused, never a second spawn.
    writeFileSync(systemInflightPath(this.home), String(now), { mode: 0o600 });
    if (this.api === null || !this.chatStillOwner(state)) return { sent: false };
    try {
      const text = renderSystemStatus(state, now);
      const sent = await this.api.sendMessage(chatId, escapeHtml(text));
      // Merge onto the current state: phases may have moved while the
      // send was in flight; never resurrect the begin-time snapshot.
      const current = readSystemStatus(this.home);
      if (current === null || current.id !== state.id) return { sent: false };
      writeSystemStatus(this.home, {
        ...current,
        messageId: sent.message_id,
        lastEditAt: this.now(),
      });
      this.lastText = text;
      return { sent: true };
    } catch {
      return { sent: false };
    }
  }

  /** Phase transition + delivery attempt (throttled unless final). */
  async advance(
    phase: SystemPhase,
    patch: SystemStatusPatch = {},
    opts: { kind?: SystemCommandKind; targetVersion?: string; id?: string } = {},
  ): Promise<SystemStatusState | null> {
    const next = transitionSystemStatus(this.home, phase, patch, { ...opts, now: this.now() });
    if (next !== null) await this.deliver(next, isFinalPhase(phase));
    return next;
  }

  /**
   * One watcher tick: enforce the deadline, then edit if the text changed
   * and the throttle allows. Called by the interval in production and
   * directly in tests.
   */
  async tick(): Promise<void> {
    let state = readSystemStatus(this.home);
    if (state === null) return;
    const now = this.now();
    if (!isFinalPhase(state.phase) && now > state.deadlineAt) {
      state =
        transitionSystemStatus(
          this.home,
          'timeout',
          {
            reason:
              state.kind === 'restart'
                ? 'il gateway non è tornato entro il tempo atteso'
                : 'l’aggiornamento non è finito entro il tempo atteso',
            remedy:
              'controlla sul computer con `muffin gateway status`; se torna, aggiorno questo messaggio',
          },
          { now },
        ) ?? state;
    }
    await this.deliver(state, isFinalPhase(state.phase));
  }

  /**
   * The new gateway is up. For a restart, the boot itself is the evidence
   * and closes the message. For an update, boot alone proves nothing
   * about which build came back: it closes `pronto` only when the running
   * build is exactly the target version (`versionAfter === target`);
   * unknown or different version leaves the state untouched. A state
   * older than the resume window is history, not resumed.
   */
  async resumeOnBoot(versionAfter?: string): Promise<boolean> {
    const state = readSystemStatus(this.home);
    if (state === null) return false;
    const now = this.now();
    if (now > state.deadlineAt + SYSTEM_STATUS_DEADLINE_MS[state.kind]) return false;
    if (state.phase === 'done') {
      await this.deliver(state, true);
      return true;
    }
    // Only a state that had reached the restart (or timed out/failed
    // waiting for it) can be closed by a boot; a boot during
    // download/install is the old gateway still serving.
    if (
      state.phase !== 'restarting' &&
      state.phase !== 'verifying' &&
      state.phase !== 'timeout' &&
      state.phase !== 'failed'
    ) {
      await this.deliver(state, false);
      return false;
    }
    if (
      state.kind === 'update' &&
      (versionAfter === undefined ||
        state.targetVersion === undefined ||
        versionAfter !== state.targetVersion)
    ) {
      // Not evidence the update landed: show the current state as-is.
      await this.deliver(state, isFinalPhase(state.phase));
      return false;
    }
    const verifying = transitionSystemStatus(this.home, 'verifying', {}, { now });
    if (verifying !== null)
      // Forced edit: `verifico` is a real, observable phase on this path,
      // not a transition nobody ever sees.
      await this.deliver(verifying, false, true);
    const done = transitionSystemStatus(
      this.home,
      'done',
      {
        ...(versionAfter === undefined ? {} : { versionAfter }),
        note:
          state.phase === 'timeout' || state.phase === 'failed'
            ? 'è tornato dopo l’attesa: ora risponde.'
            : 'il gateway è tornato e risponde.',
        reason: undefined,
        remedy: undefined,
      },
      { now: this.now() },
    );
    if (done !== null) await this.deliver(done, true);
    return done !== null;
  }

  startWatching(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      void this.tick().catch(() => {});
    }, this.opts.pollMs ?? 2_000);
    this.timer.unref?.();
  }

  stopWatching(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Cross-process delivery lock with ownership token. Final delivery
   * waits for the lock (a stale non-final edit may hold it briefly);
   * non-final delivery skips instead of queueing spam. A lock older than
   * the stale window is stolen; release only removes our own lock.
   */
  private async acquireDeliverLock(waitMs: number): Promise<string | null> {
    const lock = join(this.home, 'system-command-status.deliver.lock');
    const token = randomUUID();
    const deadline = Date.now() + waitMs;
    for (;;) {
      try {
        const fd = openSync(lock, 'wx', 0o600);
        writeFileSync(fd, `${token} ${process.pid} ${Date.now()}\n`);
        closeSync(fd);
        return token;
      } catch {
        try {
          if (Date.now() - statSync(lock).mtimeMs > DELIVER_LOCK_STALE_MS) {
            rmSync(lock, { force: true });
            continue;
          }
        } catch {
          continue; // lock vanished: retry immediately
        }
        if (Date.now() >= deadline) return null;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  }

  private releaseDeliverLock(token: string): void {
    const lock = join(this.home, 'system-command-status.deliver.lock');
    try {
      if (readFileSync(lock, 'utf8').startsWith(token)) rmSync(lock, { force: true });
    } catch {
      /* already gone or stolen after the stale window */
    }
  }

  /** Merge delivery bookkeeping onto the current state, never a snapshot. */
  private mergeDelivery(
    id: string,
    patch: Partial<Pick<SystemStatusState, 'lastEditAt' | 'editFailed' | 'finalDelivered'>>,
    onlyIfPhase?: SystemPhase,
  ): void {
    const current = readSystemStatus(this.home);
    if (current === null || current.id !== id) return;
    if (onlyIfPhase !== undefined && current.phase !== onlyIfPhase) {
      // Phase moved while we were on the network: keep the newer state,
      // record only the edit time; the newer final stays undelivered and
      // its deliverer (or the watcher tick) will land it after us.
      if (patch.lastEditAt !== undefined)
        writeSystemStatus(this.home, { ...current, lastEditAt: patch.lastEditAt });
      return;
    }
    writeSystemStatus(this.home, { ...current, ...patch });
  }

  private async deliver(state: SystemStatusState, final: boolean, force = false): Promise<void> {
    if (this.api === null) return;
    // Every delivery is serialized: a slow non-final edit can never land
    // after (and overwrite) the final text, because the final deliverer
    // waits for the same lock and then re-reads the newest state.
    const token = await this.acquireDeliverLock(final ? 10_000 : 0);
    if (token === null) return;
    try {
      const fresh = readSystemStatus(this.home);
      if (fresh === null || fresh.id !== state.id) return;
      if (!this.chatStillOwner(fresh)) return;
      // The persisted phase decides, not the caller's snapshot: a stale
      // non-final caller delivers the final text, never resurrects it.
      const effectiveFinal = isFinalPhase(fresh.phase);
      if (effectiveFinal && fresh.finalDelivered === true) return;
      const now = this.now();
      const text = renderSystemStatus(fresh, now);
      if (!effectiveFinal && !force) {
        if (fresh.messageId === null || fresh.editFailed === true) return;
        if (text === this.lastText) return;
        if (now - (fresh.lastEditAt ?? 0) < (this.opts.throttleMs ?? 4_000)) return;
      }
      if (fresh.messageId !== null) {
        try {
          await this.api.editMessageText(fresh.chatId, fresh.messageId, escapeHtml(text));
          this.lastText = text;
          this.mergeDelivery(
            fresh.id,
            {
              lastEditAt: this.now(),
              ...(effectiveFinal ? { finalDelivered: true } : {}),
            },
            fresh.phase,
          );
          return;
        } catch (error) {
          if (error instanceof Error && /not modified/i.test(error.message)) {
            this.lastText = text;
            this.mergeDelivery(
              fresh.id,
              {
                lastEditAt: this.now(),
                ...(effectiveFinal ? { finalDelivered: true } : {}),
              },
              fresh.phase,
            );
            return;
          }
          this.mergeDelivery(fresh.id, { editFailed: true });
          if (!effectiveFinal) return;
          // If the phase moved during the failed edit, the fallback text
          // would be stale: leave the newer final to its deliverer/tick.
          const current = readSystemStatus(this.home);
          if (current === null || current.id !== fresh.id || current.phase !== fresh.phase) return;
        }
      }
      if (!effectiveFinal) return;
      // Declared fallback: exactly one new message, only for the final
      // outcome, saying why it is a new message.
      const prefix =
        fresh.messageId === null
          ? 'Non sono riuscito a mandare il messaggio di stato: ecco l’esito.\n'
          : 'Non riesco più ad aggiornare il messaggio di stato qui sopra: ecco l’esito.\n';
      try {
        await this.api.sendMessage(fresh.chatId, escapeHtml(prefix + text));
        this.mergeDelivery(
          fresh.id,
          { editFailed: true, finalDelivered: true, lastEditAt: this.now() },
          fresh.phase,
        );
      } catch {
        /* stays undelivered: the next boot/watcher retries the final once */
      }
    } finally {
      this.releaseDeliverLock(token);
    }
  }
}

/**
 * Reporter for a detached process (updater / gateway restart), which may
 * outlive the gateway and therefore owns final delivery when the gateway
 * cannot. Token/apiBase are read by the caller; absence means state-only
 * (the living gateway's watcher or the next boot delivers).
 */
export function detachedSystemStatusReporter(home: string): SystemStatusReporter {
  // The token is read from the home's secret store and never logged; if
  // Telegram is not configured the reporter is state-only and the living
  // gateway's watcher (or the next boot) delivers the final outcome.
  // The owner binding is re-read live from the sealed owner (legacy
  // config only when the seal says nothing): a detached process delivers
  // only while the state's chat is still the owner's private DM.
  const ownerChat = (): number | undefined => {
    try {
      const owner = telegramOwner(loadSealedOwner(home), loadConfig(home).surfaces.telegram);
      return owner.userId !== undefined &&
        Number.isSafeInteger(owner.userId) &&
        owner.userId > 0 &&
        (owner.chatId ?? owner.userId) === owner.userId
        ? owner.userId
        : undefined;
    } catch {
      return undefined;
    }
  };
  try {
    const token = readSecret('secret://telegram_token', home);
    const apiBase = loadConfig(home).surfaces.telegram?.apiBase;
    const api = new TelegramApi(token, apiBase, (chatId) => ownerChat() === chatId);
    return new SystemStatusReporter(home, api, { ownerChat });
  } catch {
    return new SystemStatusReporter(home, null, { ownerChat });
  }
}
