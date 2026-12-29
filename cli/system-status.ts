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
    const s = raw as Partial<SystemStatusState> | null;
    if (
      s === null ||
      s.v !== 1 ||
      typeof s.id !== 'string' ||
      (s.kind !== 'restart' && s.kind !== 'update') ||
      !isPhase(s.phase) ||
      typeof s.startedAt !== 'number' ||
      typeof s.updatedAt !== 'number' ||
      typeof s.deadlineAt !== 'number' ||
      typeof s.chatId !== 'number' ||
      !Number.isSafeInteger(s.chatId) ||
      s.chatId <= 0 ||
      !(s.messageId === null || (typeof s.messageId === 'number' && s.messageId > 0))
    )
      return null;
    return s as SystemStatusState;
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
  // A final state releases the one-at-a-time interlock the old gateway may
  // no longer be alive to release itself.
  if (isFinalPhase(state.phase)) rmSync(join(home, 'system-command.inflight'), { force: true });
}

/** Strip anything secret-shaped and keep the reason short enough to read. */
export function sanitizeReason(text: string): string {
  const cleaned = text
    .replace(/(?:bot)?\d{6,}:[A-Za-z0-9_-]{20,}/g, '[nascosto]')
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
  private lastEditAt = 0;
  private lastText = '';
  private timer: ReturnType<typeof setInterval> | null = null;
  private delivering = false;

  constructor(
    private readonly home: string,
    private readonly api: SystemStatusApi | null,
    private readonly opts: {
      now?: () => number;
      throttleMs?: number;
      pollMs?: number;
      /** Live owner binding: delivery only to the chat that is still the owner's DM. */
      ownerChat?: () => number | undefined;
    } = {},
  ) {}

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private chatStillOwner(state: SystemStatusState): boolean {
    const owner = this.opts.ownerChat?.();
    return owner === undefined || owner === state.chatId;
  }

  /**
   * Persist first, then send the one message. `sent:false` means the
   * caller must tell the owner in its reply that live edits are not
   * available and the final outcome will arrive as a new message.
   */
  async begin(
    kind: SystemCommandKind,
    chatId: number,
    patch: SystemStatusPatch = {},
  ): Promise<{ sent: boolean }> {
    const now = this.now();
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
    if (this.api === null || !this.chatStillOwner(state)) return { sent: false };
    try {
      const text = renderSystemStatus(state, now);
      const sent = await this.api.sendMessage(chatId, escapeHtml(text));
      writeSystemStatus(this.home, { ...state, messageId: sent.message_id, lastEditAt: now });
      this.lastEditAt = now;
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
   * The new gateway is up: that is the real signal the restart/update
   * landed. Resume the same message and close it — or, if it already
   * closed as timeout/failed inside the window, correct it to pronto.
   * A state older than the window is history, not resumed.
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
    // Only a state that had reached the restart (or timed out waiting for
    // it) is closed by a boot; a boot during download/install is the old
    // gateway still serving, not evidence the update landed.
    if (
      state.phase !== 'restarting' &&
      state.phase !== 'verifying' &&
      state.phase !== 'timeout' &&
      state.phase !== 'failed'
    ) {
      await this.deliver(state, false);
      return false;
    }
    const verifying = transitionSystemStatus(this.home, 'verifying', {}, { now });
    if (verifying !== null && state.phase !== 'failed' && state.phase !== 'timeout')
      await this.deliver(verifying, false);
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

  private acquireDeliverLock(): boolean {
    const lock = join(this.home, 'system-command-status.deliver.lock');
    try {
      const fd = openSync(lock, 'wx', 0o600);
      writeFileSync(fd, `${process.pid}\n`);
      closeSync(fd);
      return true;
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs > DELIVER_LOCK_STALE_MS) {
          rmSync(lock, { force: true });
          return this.acquireDeliverLock();
        }
      } catch {
        /* lock vanished: another deliverer finished */
      }
      return false;
    }
  }

  private releaseDeliverLock(): void {
    rmSync(join(this.home, 'system-command-status.deliver.lock'), { force: true });
  }

  private async deliver(state: SystemStatusState, final: boolean): Promise<void> {
    if (this.api === null || this.delivering) return;
    if (!this.chatStillOwner(state)) return;
    if (final && state.finalDelivered === true) return;
    const now = this.now();
    const text = renderSystemStatus(state, now);
    if (!final) {
      if (state.messageId === null || state.editFailed === true) return;
      if (text === this.lastText) return;
      if (now - Math.max(this.lastEditAt, state.lastEditAt ?? 0) < (this.opts.throttleMs ?? 4_000))
        return;
    }
    if (final && !this.acquireDeliverLock()) return;
    this.delivering = true;
    try {
      // Re-read under the lock: another process may have delivered, or a
      // newer phase may have superseded the text we were about to send.
      const fresh = readSystemStatus(this.home) ?? state;
      if (fresh.id !== state.id) return;
      if (final && fresh.finalDelivered === true) return;
      const freshText = renderSystemStatus(fresh, this.now());
      // Final delivery retries the edit once even after an earlier edit
      // failure: the failure may have been the network, not the message.
      if (fresh.messageId !== null) {
        try {
          await this.api.editMessageText(fresh.chatId, fresh.messageId, escapeHtml(freshText));
          this.lastEditAt = this.now();
          this.lastText = freshText;
          writeSystemStatus(this.home, {
            ...fresh,
            lastEditAt: this.lastEditAt,
            ...(final ? { finalDelivered: true } : {}),
          });
          return;
        } catch (error) {
          if (error instanceof Error && /not modified/i.test(error.message)) {
            this.lastText = freshText;
            if (final) writeSystemStatus(this.home, { ...fresh, finalDelivered: true });
            return;
          }
          writeSystemStatus(this.home, { ...fresh, editFailed: true });
          if (!final) return;
        }
      }
      if (!final) return;
      // Declared fallback: exactly one new message, only for the final
      // outcome, saying why it is a new message.
      const prefix =
        fresh.messageId === null
          ? 'Non sono riuscito a mandare il messaggio di stato: ecco l’esito.\n'
          : 'Non riesco più ad aggiornare il messaggio di stato qui sopra: ecco l’esito.\n';
      try {
        await this.api.sendMessage(fresh.chatId, escapeHtml(prefix + freshText));
        const after = readSystemStatus(this.home) ?? fresh;
        writeSystemStatus(this.home, { ...after, editFailed: true, finalDelivered: true });
      } catch {
        /* stays undelivered: the next boot/watcher retries the final once */
      }
    } finally {
      this.delivering = false;
      if (final) this.releaseDeliverLock();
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
  try {
    const token = readSecret('secret://telegram_token', home);
    const apiBase = loadConfig(home).surfaces.telegram?.apiBase;
    return new SystemStatusReporter(home, new TelegramApi(token, apiBase));
  } catch {
    return new SystemStatusReporter(home, null);
  }
}
