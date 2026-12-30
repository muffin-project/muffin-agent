import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { isIP } from 'node:net';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { ensurePrivateDir } from '../config/private-fs.js';
import { hostAllowed as egressHostAllowed } from '../net/egress.js';

/**
 * Interactive browser sessions (#1336): the general hands, before any
 * connector recipe.
 *
 * One session = one task = one visible Chromium with an isolated profile
 * and a domain allowlist declared when the session opens. The model
 * decides what to do on the page; this module decides only authority,
 * privacy and safety — deterministically, because those are the parts a
 * poisoned page must not be able to talk its way around:
 *
 *  - the approval that opens a session binds the WHOLE normalized domain
 *    list (`browserOpenBinding`, wired as the tool's `approvalScope`), so
 *    a replay with a changed list cannot consume it;
 *  - only https on public domain names ever navigates: http, IP literals
 *    (private, loopback, metadata, public), localhost and non-default
 *    ports are refused before launch, and host matching reuses the egress
 *    policy's `hostAllowed` — one matching logic, not two;
 *  - every action re-checks the CURRENT page host before touching
 *    anything; landing or drifting outside the allowlist pauses the
 *    session, and the owner's `/browser vai` from outside requires the
 *    owner to navigate back inside (or stop) — it never just resumes;
 *  - login, MFA and CAPTCHA belong to the owner: a password/one-time-code
 *    field, a password-visibility toggle, a sensitive cross-origin frame
 *    or a CAPTCHA marker hands control over and blocks mutating actions
 *    until the owner gives it back. Muffin never types into a sensitive
 *    field, so a secret never transits the model, the receipts or the
 *    checkpoint;
 *  - page content is data. Snapshots leave here as structured elements;
 *    the tool layer fences them as tier-3 untrusted text, downloads
 *    included, with sanitized names;
 *  - every action writes a content-free receipt (what, which HOST only,
 *    outcome — never typed text, never paths, never query strings) and
 *    an atomic, schema-validated checkpoint whose URL carries no query
 *    or fragment. A mutating action records intent before it runs: if
 *    the process or driver dies mid-action the checkpoint says
 *    "possibly done" and resume waits for the owner to check before
 *    anything is redone;
 *  - open/act/control/resume are serialized: an owner pause can never
 *    interleave with a model action halfway through its checks;
 *  - a possibly-done action is closed only by the owner (`/browser vai`
 *    after checking, or `/browser stop`): the model's `done` is refused
 *    while a pending action exists, in any state, so it can never erase
 *    the uncertainty by declaring the task finished;
 *  - a saved non-terminal checkpoint on disk is a live session even
 *    after a restart: `open` refuses to replace it (the file is left
 *    untouched) and the approval context tells the owner it exists
 *    before they decide (`openNotice`). A checkpoint claiming a
 *    terminal state (`done`/`stopped`) while still carrying a pending
 *    possibly-done action is incoherent and invalid: it is never
 *    resumed and the owner is told, instead of the uncertainty being
 *    silently erased by the terminal label;
 *  - the navigation guard is fail-closed: if installing it fails the
 *    session pauses (or the open fails) and the owner is notified —
 *    it never runs unguarded because an install error was swallowed.
 *    While the guard is active the driver closes every popup/new tab
 *    before it can load (see `cdp.ts`); popups the owner opens while
 *    holding the window (pause/owner-control/waiting) are theirs.
 *
 * The driver is an interface: production is the CDP driver in `cdp.ts`
 * (headed Chromium, no new dependency), tests drive a fake. When no
 * Chromium exists on the machine the session refuses honestly and points
 * at the capability/doctor path — nothing is downloaded silently.
 */

export type BrowserElement = {
  ref: string;
  tag: string;
  /** input type / ARIA role when present. */
  kind?: string;
  label: string;
  /** Password / one-time-code field or toggle: owner-only, never touched. */
  sensitive?: boolean;
};

export type PageSnapshot = {
  url: string;
  title: string;
  text: string;
  elements: BrowserElement[];
  /** Deterministic handoff signals, not a judgment about the page. */
  signals: {
    passwordField: boolean;
    captcha: boolean;
    otpField?: boolean;
    sensitiveFrame?: boolean;
  };
};

export interface BrowserDriver {
  navigate(url: string): Promise<void>;
  snapshot(): Promise<PageSnapshot>;
  click(ref: string): Promise<void>;
  type(ref: string, text: string): Promise<void>;
  press(key: string): Promise<void>;
  upload(ref: string, filePath: string): Promise<void>;
  /** Files that landed in the session download dir since the last call. */
  downloads(): Promise<Array<{ name: string; bytes: number }>>;
  currentUrl(): Promise<string>;
  close(): Promise<void>;
  /**
   * Navigation guard, installed while the session is running and removed
   * while the owner holds the window. The driver blocks main-frame
   * document navigations the guard refuses (clicks, redirects, popups),
   * so the page cannot drift outside the allowlist between the session's
   * pre-action check and the action itself. Optional: a driver without
   * it still gets the session's pre/post host checks.
   */
  setGuard?(guard: ((url: string) => boolean) | null): Promise<void>;
  /**
   * The driver closed a popup/new tab before it loaded (guard active).
   * Wired by the session to notify the owner; host only, never a URL.
   */
  onPopupClosed?: (host: string | null) => void;
}

export type SessionState =
  | 'running'
  | 'paused'
  | 'owner-control'
  | 'waiting-owner'
  | 'failed'
  | 'stopped'
  | 'done';

export type BrowserStatus = {
  sessionId: string;
  state: SessionState;
  /** Plain words for the owner DM. Host only, never page content/secrets. */
  plain: string;
  host?: string;
};

type PendingAction = {
  kind: 'navigate' | 'click' | 'type' | 'press' | 'upload';
  step: number;
  at: string;
};

type Checkpoint = {
  sessionId: string;
  task: string;
  /** Egress-style patterns: `example.com` and `*.example.com`. */
  allowedDomains: string[];
  profile: string;
  state: SessionState;
  /** https URL with query and fragment stripped. */
  lastUrl: string;
  step: number;
  updatedAt: string;
  /** A mutating action that may already have happened. */
  pending?: PendingAction;
  /** After a possibly-done confirmation, snapshot before any mutation. */
  needsSnapshot?: boolean;
};

export type ActResult =
  | { ok: true; snapshot: PageSnapshot; downloads: Array<{ name: string; bytes: number }> }
  | { ok: false; state: SessionState; plain: string };

/**
 * The driver refused a ref BEFORE touching anything (planted/duplicate
 * ref, hidden element, sensitive field re-verified in-page): the action
 * provably did not happen, so the session clears the pending intent
 * instead of leaving a possibly-done behind. Any other driver error
 * keeps the pending intent — it may have happened.
 */
export class BrowserRefRefused extends Error {
  constructor(
    readonly reason:
      | 'sensitive'
      | 'ambiguous'
      | 'hidden'
      | 'not-found'
      | 'wrong-kind'
      | 'disabled'
      | 'read-only'
      | 'not-focused',
  ) {
    super(`ref refused: ${reason}`);
    this.name = 'BrowserRefRefused';
  }
}

const MAX_TEXT = 12_000;
const MAX_ELEMENTS = 120;

/** Keys `press` may send: named control keys only, never characters. */
const PRESS_KEYS = new Set([
  'Enter',
  'Tab',
  'Escape',
  'Backspace',
  'Delete',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  ' ',
]);

const NON_PUBLIC_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.invalid'];

/**
 * A public domain name the browser may ever reach: dotted, label-valid,
 * never an IP literal (private, loopback, metadata or public — a task
 * declares domains, and an IP in the list is how a local service gets
 * named), never localhost or a non-public suffix.
 */
export function isPublicDomain(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  if (!h.includes('.') || h.length > 253) return false;
  if (isIP(h) !== 0) return false; // IP literal, forbidden or not: domains only
  if (h === 'localhost' || NON_PUBLIC_SUFFIXES.some((s) => h.endsWith(s))) return false;
  const labels = h.split('.');
  if (labels.some((l) => !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(l) || l.length > 63)) return false;
  // A numeric TLD is an obfuscated IP spelling, not a domain.
  if (/^[0-9]+$/.test(labels[labels.length - 1] ?? '')) return false;
  return true;
}

export type BrowserUrl = { host: string; stripped: string };

/**
 * The only URLs that ever navigate: https, public domain, no userinfo
 * (credentials in a URL are secrets in a checkpoint), default port only
 * (another port is another service on the same host). `stripped` drops
 * query and fragment — where tokens live — for checkpoint/snapshot use.
 */
export function browserUrl(raw: string): BrowserUrl | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return null;
    if (url.username !== '' || url.password !== '') return null;
    if (url.port !== '' && url.port !== '443') return null;
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (!isPublicDomain(host)) return null;
    return { host, stripped: `https://${host}${url.pathname}` };
  } catch {
    return null;
  }
}

/** Host of a navigable URL, or null. */
export function navigableHost(raw: string): string | null {
  return browserUrl(raw)?.host ?? null;
}

/**
 * Host matching is the egress policy's, reused verbatim: a pattern is an
 * exact host or `*.domain` covering exactly one extra label. Declaring
 * `example.com` normalizes to both patterns (itself + one label of
 * subdomain); deeper subdomains are declared by name, so every widening
 * is a line the owner approved.
 */
export function hostAllowed(host: string, patterns: readonly string[]): boolean {
  return egressHostAllowed(host, { allow: patterns });
}

/**
 * Normalize the declared list to egress patterns, sorted and deduped —
 * or null if ANY entry is invalid. Silently dropping a bad entry would
 * let the approved list and the enforced list diverge; refusing the
 * whole open keeps them identical.
 */
export function normalizeDomains(domains: readonly string[]): string[] | null {
  if (domains.length === 0 || domains.length > 10) return null;
  const out = new Set<string>();
  for (const rawEntry of domains) {
    let entry = rawEntry.trim().toLowerCase();
    if (entry === '') return null;
    let wildcard = false;
    if (entry.startsWith('*.')) {
      wildcard = true;
      entry = entry.slice(2);
    }
    if (entry.includes('://')) {
      const parsed = browserUrl(entry);
      if (parsed === null) return null;
      entry = parsed.host;
    } else if (/[/:?#@\s]/.test(entry)) {
      return null;
    }
    const host = entry.replace(/\.$/, '');
    if (!isPublicDomain(host)) return null;
    if (wildcard) {
      out.add(`*.${host}`);
    } else {
      out.add(host);
      out.add(`*.${host}`);
    }
  }
  return [...out].sort();
}

export function sanitizeProfile(raw: string | undefined): string {
  return (raw ?? 'default').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'default';
}

/**
 * What the owner's approval binds: the entire normalized domain list,
 * the opening host and the profile. Wired as the tool's
 * `approvalScope`, so the approval row is invocation-bound — a replay
 * with a changed list matches nothing and consumes nothing — and the
 * context shows the owner every domain before they decide.
 */
export function browserOpenBinding(input: {
  url: string;
  allowedDomains: readonly string[];
  profile?: string;
}): { binding: string; context: string; domains: string[] } | null {
  const domains = normalizeDomains(input.allowedDomains);
  const url = browserUrl(input.url);
  if (domains === null || url === null || !hostAllowed(url.host, domains)) return null;
  const profile = sanitizeProfile(input.profile);
  return {
    binding: JSON.stringify({ domains, host: url.host, profile }),
    context:
      `Domini del task (fuori da questi non navigo e mi fermo): ${domains.join(', ')}\n` +
      `Apro su: ${url.host} · profilo isolato: ${profile}`,
    domains,
  };
}

/** Download names are page-chosen bytes: basename, no controls, capped. */
export function sanitizeDownloadName(name: string): string {
  const base = basename(name.replace(/\\/g, '/'));
  const clean = [...base]
    .filter((ch) => (ch.codePointAt(0) ?? 0) >= 0x20 && ch.codePointAt(0) !== 0x7f)
    .join('')
    .trim()
    .slice(0, 120);
  return clean === '' || clean === '.' || clean === '..' ? 'file-scaricato' : clean;
}

/** Error text for receipts/plain: no URLs (query secrets), capped. */
function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : 'errore browser';
  return message
    .replace(/https?:\/\/[^\s'")]+/gi, '(url)')
    .replace(/\s+/g, ' ')
    .slice(0, 120);
}

const CheckpointSchema = z.object({
  sessionId: z.string().min(1).max(128),
  task: z.string().max(300),
  allowedDomains: z.array(z.string().min(1).max(253)).min(1).max(20),
  profile: z.string().max(128),
  state: z.enum([
    'running',
    'paused',
    'owner-control',
    'waiting-owner',
    'failed',
    'stopped',
    'done',
  ]),
  lastUrl: z.string().max(2048),
  step: z.number().int().min(0).max(1_000_000),
  updatedAt: z.string().max(64),
  pending: z
    .object({
      kind: z.enum(['navigate', 'click', 'type', 'press', 'upload']),
      step: z.number().int().min(0).max(1_000_000),
      at: z.string().max(64),
    })
    .optional(),
  needsSnapshot: z.boolean().optional(),
});

/**
 * A checkpoint read back from disk is untrusted input (hand-edited,
 * half-written by an older version, planted): schema first, then the
 * same semantic rules as a fresh open — patterns revalidated, profile
 * re-sanitized so it can never escape the profiles dir, URL re-stripped.
 */
function validateCheckpoint(raw: unknown): Checkpoint | null {
  const parsed = CheckpointSchema.safeParse(raw);
  if (!parsed.success) return null;
  const c = parsed.data;
  const patterns = new Set<string>();
  for (const pattern of c.allowedDomains) {
    const host = pattern.startsWith('*.') ? pattern.slice(2) : pattern;
    if (host !== host.toLowerCase() || !isPublicDomain(host)) return null;
    patterns.add(pattern);
  }
  const url = browserUrl(c.lastUrl);
  if (url === null) return null;
  // Terminal + pending is incoherent: a possibly-done action can only
  // be closed by the owner (vai/stop), never by a done/stopped label
  // appearing next to it in the file. Invalid, with notice — the
  // uncertainty must not be erased by treating the file as finished.
  if (c.pending !== undefined && (c.state === 'done' || c.state === 'stopped')) return null;
  return {
    sessionId: c.sessionId,
    task: c.task,
    allowedDomains: [...patterns].sort(),
    profile: sanitizeProfile(c.profile),
    state: c.state,
    lastUrl: url.stripped,
    step: c.step,
    updatedAt: c.updatedAt,
    ...(c.pending === undefined ? {} : { pending: c.pending }),
    ...(c.needsSnapshot === undefined ? {} : { needsSnapshot: c.needsSnapshot }),
  };
}

export type BrowserSessionsDeps = {
  home: string;
  /** Builds a driver for a profile, or explains why it cannot (no Chromium). */
  launch: (input: {
    profileDir: string;
    downloadDir: string;
  }) => Promise<{ driver: BrowserDriver } | { blocked: string }>;
  /** Real-time status to the owner DM. Wired by the surface; absent = silent. */
  onStatus?: (status: BrowserStatus) => void;
  now?: () => Date;
};

type Action =
  | { kind: 'navigate'; url: string }
  | { kind: 'snapshot' }
  | { kind: 'click'; ref: string }
  | { kind: 'type'; ref: string; text: string }
  | { kind: 'press'; key: string }
  | { kind: 'upload'; ref: string; filePath: string }
  | { kind: 'done' };

export class BrowserSessions {
  private driver: BrowserDriver | null = null;
  private checkpoint: Checkpoint | null = null;
  private readonly now: () => Date;
  /** Serialization chain: open/act/control/resume never interleave. */
  private queue: Promise<unknown> = Promise.resolve();
  onStatus: ((status: BrowserStatus) => void) | undefined;

  constructor(private readonly deps: BrowserSessionsDeps) {
    this.now = deps.now ?? (() => new Date());
    this.onStatus = deps.onStatus;
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private dir(): string {
    const dir = join(this.deps.home, 'browser');
    ensurePrivateDir(dir);
    return dir;
  }

  private checkpointPath(): string {
    return join(this.dir(), 'session.json');
  }

  private receipt(action: string, host: string, outcome: string): void {
    const line = JSON.stringify({
      at: this.now().toISOString(),
      session: this.checkpoint?.sessionId ?? null,
      step: this.checkpoint?.step ?? 0,
      action,
      host,
      outcome,
    });
    appendFileSync(join(this.dir(), 'receipts.jsonl'), `${line}\n`, { mode: 0o600 });
  }

  /** Atomic: temp file in the same dir, then rename over the checkpoint. */
  private persist(): void {
    if (this.checkpoint === null) return;
    this.checkpoint.updatedAt = this.now().toISOString();
    const path = this.checkpointPath();
    const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
    try {
      writeFileSync(tmp, JSON.stringify(this.checkpoint, null, 2), { mode: 0o600 });
      renameSync(tmp, path);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
  }

  private emit(plain: string): void {
    if (this.checkpoint === null) return;
    const host = navigableHost(this.checkpoint.lastUrl) ?? undefined;
    this.onStatus?.({
      sessionId: this.checkpoint.sessionId,
      state: this.checkpoint.state,
      plain,
      ...(host === undefined ? {} : { host }),
    });
  }

  private guardFor(domains: readonly string[]): (url: string) => boolean {
    return (raw) => {
      if (raw === 'about:blank') return true;
      const url = browserUrl(raw);
      return url !== null && hostAllowed(url.host, domains);
    };
  }

  /**
   * Install/remove the driver navigation guard for the current state.
   * Returns the error instead of throwing/swallowing: installing the
   * guard is what makes `running` safe, so a failure there must pause
   * the session and notify the owner — never fail open into running.
   */
  private async applyGuard(): Promise<Error | null> {
    if (this.driver?.setGuard === undefined || this.checkpoint === null) return null;
    const running = this.checkpoint.state === 'running';
    try {
      await this.driver.setGuard(running ? this.guardFor(this.checkpoint.allowedDomains) : null);
      return null;
    } catch (error) {
      return error instanceof Error ? error : new Error('guard install failed');
    }
  }

  /**
   * Guard update for a non-running transition (pause/handoff/failed):
   * the session is already stopped, so a removal failure cannot fail
   * open — but the owner is still told the window may stay guarded.
   */
  private async applyGuardWarn(): Promise<void> {
    const error = await this.applyGuard();
    if (error !== null) {
      this.emit(
        `Attenzione: non sono riuscito ad aggiornare la guardia del browser (${safeError(error)}). ` +
          'Resto fermo: /browser vai per riprovare o /browser stop.',
      );
    }
  }

  /**
   * Installing the guard failed on the way into `running`: pause,
   * persist, notify. The pending possibly-done intent, if any, stays
   * exactly as it was — the owner confirms again on the next vai.
   */
  private guardInstallFailed(error: Error): { state: SessionState; plain: string } {
    const c = this.checkpoint;
    if (c === null) return { state: 'failed', plain: 'Nessuna sessione browser attiva.' };
    c.state = 'paused';
    this.persist();
    const host = navigableHost(c.lastUrl) ?? '-';
    this.receipt('guard', host, `install-failed:${safeError(error)}`);
    const plain =
      `Non riprendo: la guardia di navigazione non si è installata (${safeError(error)}), ` +
      'quindi resto in pausa invece di guidare senza protezione. /browser vai per riprovare o /browser stop.';
    this.emit(plain);
    return { state: 'paused', plain };
  }

  status(): { state: SessionState | 'idle'; plain: string } {
    if (this.checkpoint === null) {
      const saved = this.readCheckpoint();
      if (saved === 'invalid') {
        return {
          state: 'failed',
          plain:
            'Il checkpoint della sessione browser è illeggibile, non valido o incoerente (per esempio chiuso ma con un’azione forse già avvenuta): non riprendo niente e non lo tratto come finito. Puoi aprire una sessione nuova.',
        };
      }
      if (saved !== null && saved.state !== 'done' && saved.state !== 'stopped') {
        const host = navigableHost(saved.lastUrl) ?? 'host sconosciuto';
        return {
          state: saved.state,
          plain:
            `Sessione browser interrotta su ${host} (passo ${saved.step}, stato ${saved.state})` +
            `${saved.pending === undefined ? '' : `, azione ${saved.pending.kind} forse già avvenuta`}. ` +
            'Puoi riprenderla: /browser riprendi, o fermarla: /browser stop.',
        };
      }
      return { state: 'idle', plain: 'Nessuna sessione browser attiva.' };
    }
    const c = this.checkpoint;
    const host = navigableHost(c.lastUrl) ?? 'host sconosciuto';
    return {
      state: c.state,
      plain:
        `Browser ${c.state} su ${host}, passo ${c.step}. Domini del task: ${c.allowedDomains.join(', ')}. ` +
        'Comandi: /browser pausa · riprendi · controllo · vai · stop.',
    };
  }

  private readCheckpoint(): Checkpoint | 'invalid' | null {
    const path = this.checkpointPath();
    if (!existsSync(path)) return null;
    try {
      return validateCheckpoint(JSON.parse(readFileSync(path, 'utf8'))) ?? 'invalid';
    } catch {
      return 'invalid';
    }
  }

  private sessionDirs(profile: string): { profileDir: string; downloadDir: string } {
    const profileDir = join(this.dir(), 'profiles', sanitizeProfile(profile));
    const downloadDir = join(this.dir(), 'downloads');
    const uploadDir = join(this.dir(), 'uploads');
    for (const dir of [profileDir, downloadDir, uploadDir]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      ensurePrivateDir(dir);
    }
    return { profileDir, downloadDir };
  }

  private async launchDriver(
    profile: string,
  ): Promise<{ driver: BrowserDriver } | { blocked: string }> {
    try {
      const launched = await this.deps.launch(this.sessionDirs(profile));
      if ('driver' in launched) {
        // Popup closed before loading while the guard is active: the
        // owner hears about it in DM (host only), with a receipt.
        launched.driver.onPopupClosed = (host) => {
          if (this.checkpoint === null || this.checkpoint.state !== 'running') return;
          this.receipt('popup', host ?? '-', 'closed-before-load');
          this.emit(
            `Ho chiuso una finestra popup${host === null ? '' : ` verso ${host}`} prima che caricasse: ` +
              'finché guido io non si aprono nuove finestre. Se ti serve, /browser controllo e aprila tu.',
          );
        };
      }
      return launched;
    } catch (error) {
      return { blocked: `Il browser non è partito: ${safeError(error)}. Non insisto.` };
    }
  }

  /**
   * What the owner must know before approving a new open: a session
   * already exists (live in memory, or saved non-terminal on disk after
   * a restart) and the open will be refused until they resume or stop
   * it. Wired into the tool's approval context, so the approval is
   * informed — never a silent replacement the owner learns about after.
   * Host/state/step/pending-kind only, like every other surface.
   */
  openNotice(): string | null {
    const existing =
      this.checkpoint !== null &&
      this.checkpoint.state !== 'done' &&
      this.checkpoint.state !== 'stopped'
        ? this.checkpoint
        : null;
    const saved = existing === null && this.checkpoint === null ? this.readCheckpoint() : null;
    if (saved === 'invalid') {
      return 'Attenzione: il checkpoint della sessione browser precedente è illeggibile o incoerente (per esempio chiuso ma con un’azione forse già avvenuta) e verrà sostituito da questa apertura: approva solo se hai già verificato tu quell’azione.';
    }
    const c =
      existing ??
      (saved !== null && saved.state !== 'done' && saved.state !== 'stopped' ? saved : null);
    if (c === null) return null;
    const host = navigableHost(c.lastUrl) ?? 'host sconosciuto';
    return (
      `Attenzione: c’è già una sessione browser non chiusa su ${host} (stato ${c.state}, passo ${c.step}` +
      `${c.pending === undefined ? '' : `, azione ${c.pending.kind} forse già avvenuta`}). ` +
      'Questa apertura verrà rifiutata e la sessione salvata resta intatta: prima /browser riprendi o /browser stop.'
    );
  }

  /**
   * Open a task session. The allowlist is declared here, once, and the
   * opening URL must already be inside it — widening mid-task is a new
   * session and a new owner decision, never a model improvisation. A
   * refused open (bad list, session already live, no Chromium) never
   * disturbs a non-terminal session or leaks its driver.
   */
  open(input: {
    task: string;
    url: string;
    allowedDomains: string[];
    profile?: string;
  }): Promise<ActResult> {
    return this.serialize(() => this.openImpl(input));
  }

  private async openImpl(input: {
    task: string;
    url: string;
    allowedDomains: string[];
    profile?: string;
  }): Promise<ActResult> {
    const bound = browserOpenBinding(input);
    if (bound === null) {
      return {
        ok: false,
        state: this.checkpoint?.state ?? 'failed',
        plain:
          'Non apro niente: serve un URL https su un dominio pubblico, dentro la lista dichiarata, ' +
          'e ogni dominio della lista deve essere un dominio pubblico valido (niente http, IP, localhost).',
      };
    }
    const existing = this.checkpoint;
    if (existing !== null && existing.state !== 'done' && existing.state !== 'stopped') {
      return {
        ok: false,
        state: existing.state,
        plain:
          `C’è già una sessione browser (${existing.state}): non la sostituisco. ` +
          'Chiudila con /browser stop, poi apri la nuova.',
      };
    }
    if (existing === null) {
      // After a restart the session lives only in the checkpoint file:
      // a saved non-terminal session (possibly-done included) is still
      // the owner's to resume or stop. Refuse without touching the
      // file, launching anything, or writing a receipt over it.
      const saved = this.readCheckpoint();
      if (
        saved !== null &&
        saved !== 'invalid' &&
        saved.state !== 'done' &&
        saved.state !== 'stopped'
      ) {
        const host = navigableHost(saved.lastUrl) ?? 'host sconosciuto';
        return {
          ok: false,
          state: saved.state,
          plain:
            `C’è già una sessione browser salvata su ${host} (stato ${saved.state}, passo ${saved.step}` +
            `${saved.pending === undefined ? '' : `, azione ${saved.pending.kind} forse già avvenuta`}): ` +
            'non la sostituisco e il checkpoint resta intatto. Riprendila con /browser riprendi o chiudila con /browser stop, poi apri la nuova.',
        };
      }
    }
    if (this.driver !== null) {
      // Terminal session with a lingering driver: close it before launch,
      // never leak a window holding the old profile.
      await this.driver.close().catch(() => {});
      this.driver = null;
      this.checkpoint = null;
    }
    const profile = sanitizeProfile(input.profile);
    const launched = await this.launchDriver(profile);
    if ('blocked' in launched) {
      return { ok: false, state: 'failed', plain: launched.blocked };
    }
    const url = browserUrl(input.url);
    if (url === null) return { ok: false, state: 'failed', plain: 'URL non navigabile.' };
    this.driver = launched.driver;
    this.checkpoint = {
      sessionId: randomUUID(),
      task: input.task.slice(0, 300),
      allowedDomains: bound.domains,
      profile,
      state: 'running',
      lastUrl: url.stripped,
      step: 0,
      updatedAt: this.now().toISOString(),
    };
    try {
      this.persist();
      const guardError = await this.applyGuard();
      if (guardError !== null) throw guardError;
    } catch (error) {
      // Never running unguarded, and no half-open checkpoint left on
      // disk claiming a running session that never started.
      this.checkpoint.state = 'failed';
      this.receipt('open', url.host, `guard-install-failed:${safeError(error)}`);
      this.emit(
        `Browser non avviato: la guardia di navigazione non si è installata (${safeError(error)}). Non guido senza protezione.`,
      );
      await this.driver.close().catch(() => {});
      this.driver = null;
      this.checkpoint = null;
      rmSync(this.checkpointPath(), { force: true });
      return {
        ok: false,
        state: 'failed',
        plain: `Browser non avviato: guardia di navigazione non installata (${safeError(error)}). Non guido senza protezione.`,
      };
    }
    this.receipt('open', url.host, 'ok');
    this.emit(
      `Apro il browser su ${url.host} (profilo isolato, domini: ${bound.domains.join(', ')}).`,
    );
    return this.actImpl({ kind: 'navigate', url: input.url });
  }

  /** Owner control, from the DM. Deterministic, never model-mediated. */
  control(
    command: 'pausa' | 'riprendi' | 'controllo' | 'vai' | 'stop',
  ): Promise<{ state: SessionState | 'idle'; plain: string }> {
    return this.serialize(() => this.controlImpl(command));
  }

  private async controlImpl(
    command: 'pausa' | 'riprendi' | 'controllo' | 'vai' | 'stop',
  ): Promise<{ state: SessionState | 'idle'; plain: string }> {
    if (this.checkpoint === null) {
      if (command === 'riprendi') return this.resumeImpl();
      if (command === 'stop') {
        // A saved session can always be stopped, driver or no driver.
        const saved = this.readCheckpoint();
        if (
          saved !== null &&
          saved !== 'invalid' &&
          saved.state !== 'done' &&
          saved.state !== 'stopped'
        ) {
          this.checkpoint = { ...saved, state: 'stopped' };
          delete this.checkpoint.pending;
          this.persist();
          this.receipt('stop', navigableHost(saved.lastUrl) ?? '-', 'owner-saved');
          this.checkpoint = null;
          return { state: 'stopped', plain: 'Fermata. Nessuna sessione browser attiva.' };
        }
      }
      return this.status();
    }
    const c = this.checkpoint;
    if (command === 'stop') {
      c.state = 'stopped';
      delete c.pending;
      this.persist();
      this.receipt('stop', navigableHost(c.lastUrl) ?? '-', 'owner');
      await this.driver?.setGuard?.(null).catch(() => {});
      await this.driver?.close().catch(() => {});
      this.driver = null;
      this.emit('Sessione browser fermata da te. Il profilo resta isolato in casa.');
      this.checkpoint = null;
      return { state: 'stopped', plain: 'Fermata. Nessuna sessione browser attiva.' };
    }
    if (command === 'pausa' || command === 'controllo') {
      if (c.state === 'done' || c.state === 'stopped') return this.status();
      c.state = command === 'pausa' ? 'paused' : 'owner-control';
      this.persist();
      await this.applyGuardWarn();
      this.receipt(`control:${command}`, navigableHost(c.lastUrl) ?? '-', 'owner');
      this.emit(
        command === 'pausa'
          ? 'Browser in pausa: non tocco niente finché non dici /browser vai.'
          : 'Controllo a te: fai pure login o quello che serve, poi /browser vai.',
      );
      return this.status();
    }
    // vai / riprendi: hand control back only from inside the allowlist.
    if (c.state === 'running') return this.status();
    if (c.state === 'done' || c.state === 'stopped') return this.status();
    if (c.state === 'failed' || this.driver === null) {
      this.persist();
      await this.driver?.close().catch(() => {});
      this.driver = null;
      this.checkpoint = null;
      return this.resumeImpl();
    }
    let current: string;
    try {
      current = await this.driver.currentUrl();
    } catch (error) {
      c.state = 'failed';
      this.persist();
      return {
        state: 'failed',
        plain: `Browser non risponde (${safeError(error)}). Checkpoint salvato: /browser riprendi.`,
      };
    }
    const currentUrl = browserUrl(current);
    if (current === 'about:blank') {
      // Restored window that never navigated (paused resume): entering
      // the checkpoint URL is the rientro, inside the allowlist by
      // construction of the checkpoint.
      const target = browserUrl(c.lastUrl);
      if (target === null || !hostAllowed(target.host, c.allowedDomains)) {
        return { state: c.state, plain: 'Checkpoint fuori dai domini del task: /browser stop.' };
      }
      const possiblyDone = c.pending !== undefined;
      c.state = 'running';
      this.persist();
      const guardError = await this.applyGuard();
      if (guardError !== null) return this.guardInstallFailed(guardError);
      delete c.pending;
      this.persist();
      const result = await this.actImpl({ kind: 'navigate', url: c.lastUrl });
      if (result.ok && possiblyDone) {
        // Owner confirmed after checking: snapshot before any mutation.
        c.needsSnapshot = true;
        this.persist();
      }
      return result.ok ? this.status() : { state: result.state, plain: result.plain };
    }
    if (currentUrl === null || !hostAllowed(currentUrl.host, c.allowedDomains)) {
      // Outside the task domains: /browser vai is not a pardon. The
      // owner navigates back inside in the window, or stops.
      c.state = 'paused';
      this.persist();
      await this.applyGuardWarn();
      const host = currentUrl?.host ?? 'una pagina non https';
      this.emit(
        `Non riprendo: il browser è su ${host}, fuori dai domini del task. ` +
          'Rientra tu nella finestra su un dominio del task e ridì /browser vai, oppure /browser stop.',
      );
      return {
        state: 'paused',
        plain:
          `Il browser è fuori dai domini del task (${host}): non riprendo. ` +
          'Rientra nella finestra su un dominio del task, poi /browser vai — oppure /browser stop.',
      };
    }
    const possiblyDone = c.pending !== undefined;
    c.state = 'running';
    c.lastUrl = currentUrl.stripped;
    this.persist();
    const guardError = await this.applyGuard();
    if (guardError !== null) return this.guardInstallFailed(guardError);
    if (possiblyDone) {
      // The owner's vai after checking the page is the confirmation:
      // the pending action is NOT redone, and the model must snapshot
      // before mutating anything else. Consumed only once the guard
      // is really installed, so a failed install keeps the uncertainty.
      delete c.pending;
      c.needsSnapshot = true;
      this.persist();
    }
    this.receipt(
      'control:vai',
      currentUrl.host,
      possiblyDone ? 'owner-confirmed-possibly-done' : 'owner',
    );
    this.emit(
      possiblyDone
        ? 'Ok, hai controllato tu: non ripeto l’azione incerta, riparto da uno snapshot.'
        : 'Riprendo io il browser.',
    );
    return this.status();
  }

  /** Resume after a crash/restart from the persisted checkpoint. */
  resume(): Promise<{ state: SessionState | 'idle'; plain: string }> {
    return this.serialize(() => this.resumeImpl());
  }

  private async resumeImpl(): Promise<{ state: SessionState | 'idle'; plain: string }> {
    if (this.checkpoint !== null) return this.status();
    const saved = this.readCheckpoint();
    if (saved === 'invalid') {
      return {
        state: 'failed',
        plain:
          'Checkpoint browser non valido o incoerente (per esempio chiuso ma con un’azione forse già avvenuta): non riprendo niente e non lo tratto come finito. Apri una sessione nuova solo dopo aver verificato tu.',
      };
    }
    if (saved === null || saved.state === 'done' || saved.state === 'stopped') {
      return { state: 'idle', plain: 'Niente da riprendere.' };
    }
    const launched = await this.launchDriver(saved.profile);
    if ('blocked' in launched) return { state: 'failed', plain: launched.blocked };
    this.driver = launched.driver;
    this.checkpoint = { ...saved };
    const c = this.checkpoint;
    const host = navigableHost(c.lastUrl) ?? '-';
    this.receipt('resume', host, `state:${saved.state}`);
    if (c.pending !== undefined) {
      // Possibly-done: restore the page for the owner to check (unless
      // the uncertain action was the navigation itself), wait for their
      // confirmation, redo nothing.
      c.state = 'waiting-owner';
      this.persist();
      await this.applyGuardWarn();
      if (c.pending.kind !== 'navigate') {
        await this.driver.navigate(c.lastUrl).catch(() => {});
      }
      this.emit(
        `Sessione ripresa su ${host}, ma l’ultima azione (${c.pending.kind}, passo ${c.pending.step}) ` +
          'potrebbe essere già avvenuta: controlla tu nella finestra, poi /browser vai. Non la ripeto.',
      );
      return {
        state: 'waiting-owner',
        plain:
          `Ripresa in attesa: l’azione ${c.pending.kind} al passo ${c.pending.step} potrebbe essere già avvenuta. ` +
          'Controlla nella finestra, poi /browser vai (non la ripeto) o /browser stop.',
      };
    }
    if (saved.state === 'running' || saved.state === 'failed') {
      c.state = 'running';
      this.persist();
      const guardError = await this.applyGuard();
      if (guardError !== null) return this.guardInstallFailed(guardError);
      this.emit(`Riprendo la sessione browser su ${host} (passo ${c.step}).`);
      const result = await this.actImpl({ kind: 'navigate', url: c.lastUrl });
      return result.ok ? this.status() : { state: result.state, plain: result.plain };
    }
    // Paused / owner-control / waiting-owner resume as exactly that:
    // the window reopens, nothing navigates or acts until /browser vai.
    c.state = saved.state;
    this.persist();
    await this.applyGuardWarn();
    this.emit(
      `Sessione browser riaperta su ${host} in stato ${c.state}: non tocco niente finché non dici /browser vai.`,
    );
    return {
      state: c.state,
      plain: `Sessione riaperta in stato ${c.state} su ${host}. /browser vai per farmi riprendere, /browser stop per chiudere.`,
    };
  }

  act(action: Action): Promise<ActResult> {
    return this.serialize(() => this.actImpl(action));
  }

  private async actImpl(action: Action): Promise<ActResult> {
    const c = this.checkpoint;
    if (c === null || this.driver === null) {
      return { ok: false, state: 'failed', plain: 'Nessuna sessione browser attiva.' };
    }
    const driver = this.driver;
    if (action.kind === 'done') {
      // A pending action may already have happened: only the owner
      // closes that uncertainty — /browser vai after checking the page,
      // or /browser stop. The model's done is refused in ANY state
      // (failed included) and the pending intent stays exactly as saved.
      if (c.pending !== undefined) {
        this.receipt('done', navigableHost(c.lastUrl) ?? '-', 'refused-possibly-done');
        return {
          ok: false,
          state: c.state,
          plain:
            `Non chiudo: l’azione ${c.pending.kind} al passo ${c.pending.step} potrebbe essere già avvenuta ` +
            'e la verifica è dell’owner — controlla nella finestra, poi /browser vai (non la ripeto) o /browser stop. ' +
            'Il done del modello non cancella un’azione incerta.',
        };
      }
      // Done is a model claim, subject to the owner's pause/control:
      // while the owner holds the window, only the owner ends it.
      if (c.state === 'paused' || c.state === 'owner-control' || c.state === 'waiting-owner') {
        return {
          ok: false,
          state: c.state,
          plain:
            'Browser fermo per tua scelta: il task lo chiudi tu con /browser stop, o ridammi il controllo con /browser vai.',
        };
      }
      if (c.state === 'done' || c.state === 'stopped') {
        return { ok: false, state: c.state, plain: 'Sessione già chiusa.' };
      }
      c.state = 'done';
      delete c.pending;
      this.persist();
      this.receipt('done', navigableHost(c.lastUrl) ?? '-', 'ok');
      await driver.setGuard?.(null).catch(() => {});
      await driver.close().catch(() => {});
      this.driver = null;
      this.emit('Task browser finito, browser chiuso.');
      const snapshot: PageSnapshot = {
        url: c.lastUrl,
        title: '',
        text: '',
        elements: [],
        signals: { passwordField: false, captcha: false },
      };
      this.checkpoint = null;
      return { ok: true, snapshot, downloads: [] };
    }
    if (c.state !== 'running') {
      return {
        ok: false,
        state: c.state,
        plain:
          c.state === 'waiting-owner'
            ? 'Sto aspettando te sul browser (login/MFA/CAPTCHA o azione da verificare): quando hai fatto, /browser vai.'
            : c.state === 'failed'
              ? 'Browser in errore: checkpoint salvato, /browser riprendi.'
              : 'Browser fermo per tua scelta: /browser vai per farmi riprendere.',
      };
    }
    if (c.needsSnapshot === true && action.kind !== 'snapshot') {
      return {
        ok: false,
        state: c.state,
        plain: 'Prima uno snapshot: dopo un’azione incerta non agisco alla cieca.',
      };
    }
    // Pre-action host check, every kind: the page may have drifted
    // (redirect, popup, owner navigation, timer) since the last step.
    // Nothing — not even a snapshot read or a type — happens on a host
    // outside the task allowlist.
    let current: string;
    try {
      current = await driver.currentUrl();
    } catch (error) {
      return this.failAction(action.kind, error);
    }
    const currentUrl = browserUrl(current);
    // The one blank-page exception: the opening/resume navigation from
    // about:blank to a validated inside-allowlist target.
    const openingNavigate = current === 'about:blank' && action.kind === 'navigate';
    if (
      !openingNavigate &&
      (currentUrl === null || !hostAllowed(currentUrl.host, c.allowedDomains))
    ) {
      c.state = 'paused';
      this.persist();
      await this.applyGuardWarn();
      const host = currentUrl?.host ?? 'una pagina non https';
      this.receipt(action.kind, currentUrl?.host ?? '-', 'refused-current-outside-allowlist');
      this.emit(
        `Mi sono fermato: il browser è su ${host}, fuori dai domini del task. ` +
          'Rientra tu nella finestra o /browser stop.',
      );
      return {
        ok: false,
        state: 'paused',
        plain: `Pagina corrente fuori allowlist (${host}): non agisco, sessione in pausa, owner avvisato.`,
      };
    }
    if (action.kind === 'navigate') {
      const target = browserUrl(action.url);
      if (target === null || !hostAllowed(target.host, c.allowedDomains)) {
        this.receipt('navigate', target?.host ?? '-', 'refused-outside-allowlist');
        return {
          ok: false,
          state: c.state,
          plain: `Fuori dai domini del task (${c.allowedDomains.join(', ')}): non navigo lì. Se serve, apri una sessione nuova con quel dominio dichiarato.`,
        };
      }
    }
    if (action.kind === 'press' && !PRESS_KEYS.has(action.key)) {
      return {
        ok: false,
        state: c.state,
        plain: `Tasto non consentito (${action.key.slice(0, 32)}): solo tasti di controllo nominati, mai caratteri.`,
      };
    }
    if (
      (action.kind === 'click' || action.kind === 'type' || action.kind === 'upload') &&
      !/^[a-zA-Z0-9_-]{1,32}$/.test(action.ref)
    ) {
      return {
        ok: false,
        state: c.state,
        plain: 'Riferimento elemento non valido: rifai uno snapshot.',
      };
    }
    try {
      if (action.kind !== 'snapshot' && action.kind !== 'navigate') {
        // Sensitive-field refusal needs the current page shape: check
        // before touching anything, every time, not from model memory.
        const before = await driver.snapshot();
        const beforeUrl = browserUrl(before.url);
        if (beforeUrl === null || !hostAllowed(beforeUrl.host, c.allowedDomains)) {
          c.state = 'paused';
          this.persist();
          await this.applyGuardWarn();
          this.receipt(action.kind, beforeUrl?.host ?? '-', 'refused-current-outside-allowlist');
          this.emit(
            'Mi sono fermato: la pagina è fuori dai domini del task. Rientra tu o /browser stop.',
          );
          return {
            ok: false,
            state: 'paused',
            plain: 'Pagina corrente fuori allowlist: non agisco, sessione in pausa.',
          };
        }
        if (before.signals.captcha || before.signals.passwordField || before.signals.otpField) {
          return this.handoff(action.kind, before.signals, beforeUrl.host);
        }
        if (action.kind === 'click' || action.kind === 'type' || action.kind === 'upload') {
          const element = before.elements.find((e) => e.ref === action.ref);
          if (element === undefined) {
            this.receipt(action.kind, beforeUrl.host, 'refused-unknown-ref');
            return {
              ok: false,
              state: c.state,
              plain: `Elemento ${action.ref} non c’è più sulla pagina: rifai uno snapshot.`,
            };
          }
          if (element.sensitive === true || element.kind === 'password') {
            return this.handoff(
              action.kind,
              { passwordField: true, captcha: false },
              beforeUrl.host,
            );
          }
        }
      }
      // Intent before effect: from here a crash leaves "possibly done".
      if (action.kind !== 'snapshot') {
        c.pending = { kind: action.kind, step: c.step + 1, at: this.now().toISOString() };
        this.persist();
      }
      if (action.kind === 'navigate') await driver.navigate(action.url);
      else if (action.kind === 'click') await driver.click(action.ref);
      else if (action.kind === 'type') await driver.type(action.ref, action.text.slice(0, 10_000));
      else if (action.kind === 'press') await driver.press(action.key);
      else if (action.kind === 'upload') await driver.upload(action.ref, action.filePath);

      const snapshot = await driver.snapshot();
      const landed = browserUrl(snapshot.url);
      c.step += 1;
      delete c.pending;
      if (action.kind === 'snapshot') delete c.needsSnapshot;
      if (landed === null || !hostAllowed(landed.host, c.allowedDomains)) {
        c.state = 'paused';
        if (landed !== null) c.lastUrl = landed.stripped;
        this.persist();
        await this.applyGuardWarn();
        this.receipt(action.kind, landed?.host ?? '-', 'landed-outside-allowlist');
        this.emit(
          `Mi sono fermato: la pagina è finita su ${landed?.host ?? 'una pagina non https'}, fuori dai domini del task. ` +
            'Rientra tu nella finestra e ridì /browser vai, oppure /browser stop.',
        );
        return {
          ok: false,
          state: 'paused',
          plain: `Atterrato fuori allowlist (${landed?.host ?? 'non https'}): sessione in pausa, owner avvisato.`,
        };
      }
      c.lastUrl = landed.stripped;
      const rawDownloads = await driver.downloads().catch(() => []);
      const downloads = rawDownloads.map((file) => ({
        name: sanitizeDownloadName(file.name),
        bytes: Math.max(0, Math.floor(file.bytes) || 0),
      }));
      for (const file of downloads)
        this.receipt('download', landed.host, `${file.name} ${file.bytes} byte`);
      this.receipt(action.kind, landed.host, 'ok');
      if (snapshot.signals.captcha || snapshot.signals.passwordField || snapshot.signals.otpField) {
        c.state = 'waiting-owner';
        this.persist();
        await this.applyGuardWarn();
        this.emit(this.handoffPlain(snapshot.signals));
      } else {
        this.persist();
        this.emit(`Passo ${c.step}: ${action.kind} su ${landed.host} — ok.`);
      }
      return {
        ok: true,
        snapshot: {
          url: landed.stripped,
          title: snapshot.title.slice(0, 200),
          text: snapshot.text.slice(0, MAX_TEXT),
          elements: snapshot.elements.slice(0, MAX_ELEMENTS).map((e) => ({
            ...e,
            label: e.label.slice(0, 120),
          })),
          signals: snapshot.signals,
        },
        downloads,
      };
    } catch (error) {
      if (error instanceof BrowserRefRefused) {
        // Refused in-page before any effect (forged/duplicate/hidden/
        // sensitive ref): nothing happened, so no possibly-done. A
        // sensitive target is an owner handoff, like the pre-check.
        delete c.pending;
        const host = navigableHost(c.lastUrl) ?? '-';
        if (error.reason === 'sensitive') {
          return this.handoff(action.kind, { passwordField: true, captcha: false }, host);
        }
        this.persist();
        this.receipt(action.kind, host, `refused-ref-${error.reason}`);
        return {
          ok: false,
          state: c.state,
          plain:
            error.reason === 'disabled' || error.reason === 'read-only'
              ? 'Elemento disabilitato o di sola lettura: non ho toccato niente e non lo conto come fatto. Rifai uno snapshot o aspetta che si abiliti.'
              : error.reason === 'not-focused'
                ? 'Il campo non ha preso il focus: non ho scritto niente e non lo conto come fatto. Rifai uno snapshot.'
                : 'Elemento non più affidabile sulla pagina (riferimento duplicato, nascosto o sparito): ' +
                  'non ho toccato niente. Rifai uno snapshot.',
        };
      }
      return this.failAction(action.kind, error);
    }
  }

  private handoffPlain(signals: PageSnapshot['signals']): string {
    if (signals.captcha) {
      return 'Serve te: c’è un CAPTCHA. Non lo risolvo io — fallo tu nel browser, poi /browser vai.';
    }
    if (signals.otpField) {
      return 'Serve te: c’è un campo codice (OTP). Non lo tocco io — scrivilo tu nel browser, poi /browser vai.';
    }
    if (signals.sensitiveFrame) {
      return 'Serve te: c’è un riquadro di login/pagamento di un altro sito. Gestiscilo tu nel browser, poi /browser vai.';
    }
    return 'Serve te: pagina di login. Entra tu nel browser, poi /browser vai.';
  }

  private async handoff(
    kind: string,
    signals: PageSnapshot['signals'],
    host: string,
  ): Promise<ActResult> {
    const c = this.checkpoint;
    if (c === null)
      return { ok: false, state: 'failed', plain: 'Nessuna sessione browser attiva.' };
    c.state = 'waiting-owner';
    this.persist();
    await this.applyGuardWarn();
    this.receipt(kind, host, 'refused-sensitive-owner-handoff');
    this.emit(this.handoffPlain(signals));
    return {
      ok: false,
      state: 'waiting-owner',
      plain:
        'Campo sensibile (password/codice/CAPTCHA): lo compila l’owner nel browser, mai io. Controllo consegnato.',
    };
  }

  private async failAction(kind: string, error: unknown): Promise<ActResult> {
    const c = this.checkpoint;
    if (c === null)
      return { ok: false, state: 'failed', plain: 'Nessuna sessione browser attiva.' };
    // Pending intent, if recorded, stays: the action may have happened.
    c.state = 'failed';
    this.persist();
    await this.applyGuardWarn();
    const host = navigableHost(c.lastUrl) ?? '-';
    this.receipt(kind, host, `failed:${safeError(error)}`);
    this.emit(
      `Browser in errore al passo ${c.step} su ${host}. Checkpoint salvato: /browser riprendi.`,
    );
    return {
      ok: false,
      state: 'failed',
      plain:
        `Errore browser (${safeError(error)}). Checkpoint al passo ${c.step}` +
        `${c.pending === undefined ? '' : `, azione ${c.pending.kind} forse già avvenuta`}: ` +
        'riprendi con /browser riprendi.',
    };
  }
}
