import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateDir } from '../config/private-fs.js';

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
 *  - navigation and actions stay inside the task allowlist; landing
 *    outside it (redirect, click) pauses the session and tells the owner;
 *  - login, MFA and CAPTCHA belong to the owner: a password/one-time-code
 *    field or a CAPTCHA marker hands control over and blocks actions
 *    until the owner gives it back. Muffin never types into a sensitive
 *    field, so a secret never transits the model, the receipts or the
 *    checkpoint;
 *  - page content is data. Snapshots leave here as structured elements;
 *    the tool layer fences them as tier-3 untrusted text;
 *  - every action writes a content-free receipt (what, which host+path,
 *    outcome — never typed text, never query strings) and a checkpoint,
 *    so a crash or a dead browser resumes at the last URL instead of
 *    starting the task over or duplicating its effects blindly.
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
  /** Password / one-time-code field: owner-only, never typed into. */
  sensitive?: boolean;
};

export type PageSnapshot = {
  url: string;
  title: string;
  text: string;
  elements: BrowserElement[];
  /** Deterministic handoff signals, not a judgment about the page. */
  signals: { passwordField: boolean; captcha: boolean };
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
  /** Plain words for the owner DM. Never page content, never secrets. */
  plain: string;
  host?: string;
};

type Checkpoint = {
  sessionId: string;
  task: string;
  allowedDomains: string[];
  profile: string;
  state: SessionState;
  lastUrl: string;
  step: number;
  updatedAt: string;
};

export type ActResult =
  | { ok: true; snapshot: PageSnapshot; downloads: Array<{ name: string; bytes: number }> }
  | { ok: false; state: SessionState; plain: string };

const MAX_TEXT = 12_000;
const MAX_ELEMENTS = 120;

/** Host of a URL, or null. Only http(s) ever navigates. */
export function navigableHost(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * A declared domain covers itself and its subdomains (`google.com` covers
 * `accounts.google.com`); nothing else. Declaring is the owner's task
 * boundary, so matching is exact-suffix, never substring.
 */
export function hostAllowed(host: string, allowedDomains: readonly string[]): boolean {
  const h = host.toLowerCase();
  return allowedDomains.some((d) => {
    const domain = d.toLowerCase().replace(/^\*\./, '');
    return h === domain || h.endsWith(`.${domain}`);
  });
}

export function normalizeDomains(domains: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of domains) {
    const host = navigableHost(raw.includes('://') ? raw : `https://${raw}`);
    if (host !== null && host.includes('.')) out.add(host);
  }
  return [...out];
}

/** Receipts and status carry host+path only: query strings can hold secrets. */
function hostPath(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.hostname}${url.pathname}`;
  } catch {
    return '(url illeggibile)';
  }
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

export class BrowserSessions {
  private driver: BrowserDriver | null = null;
  private checkpoint: Checkpoint | null = null;
  private readonly now: () => Date;
  onStatus: ((status: BrowserStatus) => void) | undefined;

  constructor(private readonly deps: BrowserSessionsDeps) {
    this.now = deps.now ?? (() => new Date());
    this.onStatus = deps.onStatus;
  }

  private dir(): string {
    const dir = join(this.deps.home, 'browser');
    ensurePrivateDir(dir);
    return dir;
  }

  private checkpointPath(): string {
    return join(this.dir(), 'session.json');
  }

  private receipt(action: string, detail: string, outcome: string): void {
    const line = JSON.stringify({
      at: this.now().toISOString(),
      session: this.checkpoint?.sessionId ?? null,
      step: this.checkpoint?.step ?? 0,
      action,
      detail,
      outcome,
    });
    appendFileSync(join(this.dir(), 'receipts.jsonl'), `${line}\n`, { mode: 0o600 });
  }

  private persist(): void {
    if (this.checkpoint === null) return;
    this.checkpoint.updatedAt = this.now().toISOString();
    writeFileSync(this.checkpointPath(), JSON.stringify(this.checkpoint, null, 2), {
      mode: 0o600,
    });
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

  status(): { state: SessionState | 'idle'; plain: string } {
    if (this.checkpoint === null) {
      const saved = this.readCheckpoint();
      if (saved !== null && saved.state !== 'done' && saved.state !== 'stopped') {
        return {
          state: saved.state,
          plain: `Sessione browser interrotta su ${hostPath(saved.lastUrl)} (passo ${saved.step}). Puoi riprenderla: /browser riprendi.`,
        };
      }
      return { state: 'idle', plain: 'Nessuna sessione browser attiva.' };
    }
    const c = this.checkpoint;
    return {
      state: c.state,
      plain: `Browser ${c.state} su ${hostPath(c.lastUrl)}, passo ${c.step}. Domini del task: ${c.allowedDomains.join(', ')}. Comandi: /browser pausa · riprendi · controllo · vai · stop.`,
    };
  }

  private readCheckpoint(): Checkpoint | null {
    try {
      const path = this.checkpointPath();
      if (!existsSync(path)) return null;
      return JSON.parse(readFileSync(path, 'utf8')) as Checkpoint;
    } catch {
      return null;
    }
  }

  /**
   * Open a task session. The allowlist is declared here, once, and the
   * opening URL must already be inside it — widening mid-task is a new
   * session and a new owner decision, never a model improvisation.
   */
  async open(input: {
    task: string;
    url: string;
    allowedDomains: string[];
    profile?: string;
  }): Promise<ActResult> {
    const domains = normalizeDomains(input.allowedDomains);
    const host = navigableHost(input.url);
    if (host === null) return { ok: false, state: 'failed', plain: 'URL non navigabile.' };
    if (domains.length === 0 || !hostAllowed(host, domains)) {
      return {
        ok: false,
        state: 'failed',
        plain: `Il dominio ${host} non è nella lista del task (${domains.join(', ') || 'vuota'}): non apro niente.`,
      };
    }
    if (this.driver !== null && this.checkpoint?.state === 'running') {
      return {
        ok: false,
        state: 'running',
        plain: 'C’è già una sessione browser attiva: chiudila o fermala prima (/browser stop).',
      };
    }
    const profile = (input.profile ?? 'default').replace(/[^a-zA-Z0-9_-]/g, '') || 'default';
    const profileDir = join(this.dir(), 'profiles', profile);
    const downloadDir = join(this.dir(), 'downloads');
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    mkdirSync(downloadDir, { recursive: true, mode: 0o700 });
    const launched = await this.deps.launch({ profileDir, downloadDir });
    if ('blocked' in launched) {
      return { ok: false, state: 'failed', plain: launched.blocked };
    }
    this.driver = launched.driver;
    this.checkpoint = {
      sessionId: randomUUID(),
      task: input.task.slice(0, 300),
      allowedDomains: domains,
      profile,
      state: 'running',
      lastUrl: input.url,
      step: 0,
      updatedAt: this.now().toISOString(),
    };
    this.persist();
    this.receipt('open', hostPath(input.url), 'ok');
    this.emit(`Apro il browser su ${host} (profilo isolato, domini: ${domains.join(', ')}).`);
    return this.act({ kind: 'navigate', url: input.url });
  }

  /** Owner control, from the DM. Deterministic, never model-mediated. */
  async control(
    command: 'pausa' | 'riprendi' | 'controllo' | 'vai' | 'stop',
  ): Promise<{ state: SessionState | 'idle'; plain: string }> {
    if (command === 'riprendi' && this.checkpoint === null) return this.resume();
    if (this.checkpoint === null) return this.status();
    if (command === 'riprendi' && this.checkpoint.state === 'failed') {
      // Dead driver: relaunch from the persisted checkpoint, same profile.
      this.persist();
      await this.driver?.close().catch(() => {});
      this.driver = null;
      this.checkpoint = null;
      return this.resume();
    }
    const c = this.checkpoint;
    if (command === 'stop') {
      c.state = 'stopped';
      this.persist();
      this.receipt('stop', hostPath(c.lastUrl), 'owner');
      await this.driver?.close().catch(() => {});
      this.driver = null;
      this.emit('Sessione browser fermata da te. Il profilo resta isolato in casa.');
      const plain = this.status().plain;
      this.checkpoint = null;
      return { state: 'stopped', plain: `Fermata. ${plain}` };
    }
    c.state =
      command === 'pausa' ? 'paused' : command === 'controllo' ? 'owner-control' : 'running';
    this.persist();
    this.receipt(`control:${command}`, hostPath(c.lastUrl), 'owner');
    this.emit(
      command === 'pausa'
        ? 'Browser in pausa: non tocco niente finché non dici /browser vai.'
        : command === 'controllo'
          ? 'Controllo a te: fai pure login o quello che serve, poi /browser vai.'
          : 'Riprendo io il browser.',
    );
    return this.status();
  }

  /** Resume after a crash/restart from the persisted checkpoint. */
  async resume(): Promise<{ state: SessionState | 'idle'; plain: string }> {
    const saved = this.readCheckpoint();
    if (saved === null || saved.state === 'done' || saved.state === 'stopped') {
      return { state: 'idle', plain: 'Niente da riprendere.' };
    }
    const profileDir = join(this.dir(), 'profiles', saved.profile);
    const downloadDir = join(this.dir(), 'downloads');
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    mkdirSync(downloadDir, { recursive: true, mode: 0o700 });
    const launched = await this.deps.launch({ profileDir, downloadDir });
    if ('blocked' in launched) return { state: 'failed', plain: launched.blocked };
    this.driver = launched.driver;
    this.checkpoint = { ...saved, state: 'running' };
    this.persist();
    this.receipt('resume', hostPath(saved.lastUrl), 'ok');
    this.emit(`Riprendo la sessione browser su ${hostPath(saved.lastUrl)} (passo ${saved.step}).`);
    const result = await this.act({ kind: 'navigate', url: saved.lastUrl });
    return result.ok ? this.status() : { state: result.state, plain: result.plain };
  }

  async act(
    action:
      | { kind: 'navigate'; url: string }
      | { kind: 'snapshot' }
      | { kind: 'click'; ref: string }
      | { kind: 'type'; ref: string; text: string }
      | { kind: 'press'; key: string }
      | { kind: 'upload'; ref: string; filePath: string }
      | { kind: 'done' },
  ): Promise<ActResult> {
    const c = this.checkpoint;
    if (c === null || this.driver === null) {
      return { ok: false, state: 'failed', plain: 'Nessuna sessione browser attiva.' };
    }
    if (action.kind === 'done') {
      c.state = 'done';
      this.persist();
      this.receipt('done', hostPath(c.lastUrl), 'ok');
      await this.driver.close().catch(() => {});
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
    if (c.state === 'paused' || c.state === 'owner-control' || c.state === 'waiting-owner') {
      return {
        ok: false,
        state: c.state,
        plain:
          c.state === 'waiting-owner'
            ? 'Sto aspettando te sul browser (login/MFA/CAPTCHA): quando hai fatto, /browser vai.'
            : 'Browser fermo per tua scelta: /browser vai per farmi riprendere.',
      };
    }
    if (action.kind === 'navigate') {
      const host = navigableHost(action.url);
      if (host === null || !hostAllowed(host, c.allowedDomains)) {
        this.receipt('navigate', hostPath(action.url), 'refused-outside-allowlist');
        return {
          ok: false,
          state: c.state,
          plain: `Fuori dai domini del task (${c.allowedDomains.join(', ')}): non navigo lì. Se serve, apri una sessione nuova con quel dominio dichiarato.`,
        };
      }
    }
    try {
      const detail =
        action.kind === 'navigate'
          ? hostPath(action.url)
          : action.kind === 'type'
            ? `ref ${action.ref}, ${action.text.length} caratteri`
            : action.kind === 'upload'
              ? `ref ${action.ref}`
              : action.kind === 'click'
                ? `ref ${action.ref}`
                : action.kind;
      if (action.kind === 'type' || action.kind === 'click' || action.kind === 'upload') {
        // Sensitive-field refusal needs the current page shape: check the
        // element before touching it, every time, not from model memory.
        const before = await this.driver.snapshot();
        const element = before.elements.find((e) => e.ref === action.ref);
        if (element === undefined) {
          this.receipt(action.kind, detail, 'refused-unknown-ref');
          return {
            ok: false,
            state: c.state,
            plain: `Elemento ${action.ref} non c’è più sulla pagina: rifai uno snapshot.`,
          };
        }
        if (action.kind === 'type' && element.sensitive) {
          c.state = 'waiting-owner';
          this.persist();
          this.receipt('type', detail, 'refused-sensitive-owner-handoff');
          this.emit(
            'Serve te: c’è un campo password/codice. Non lo tocco io — scrivilo tu nel browser, poi /browser vai.',
          );
          return {
            ok: false,
            state: 'waiting-owner',
            plain:
              'Campo sensibile (password/codice): lo compila l’owner nel browser, mai io. Controllo consegnato.',
          };
        }
      }
      if (action.kind === 'navigate') await this.driver.navigate(action.url);
      else if (action.kind === 'click') await this.driver.click(action.ref);
      else if (action.kind === 'type') await this.driver.type(action.ref, action.text);
      else if (action.kind === 'press') await this.driver.press(action.key);
      else if (action.kind === 'upload') await this.driver.upload(action.ref, action.filePath);

      const snapshot = await this.driver.snapshot();
      const landedHost = navigableHost(snapshot.url);
      c.step += 1;
      c.lastUrl = snapshot.url;
      if (landedHost === null || !hostAllowed(landedHost, c.allowedDomains)) {
        c.state = 'paused';
        this.persist();
        this.receipt(action.kind, detail, `landed-outside-allowlist:${hostPath(snapshot.url)}`);
        this.emit(
          `Mi sono fermato: la pagina è finita su ${hostPath(snapshot.url)}, fuori dai domini del task. Decidi tu: /browser vai o stop.`,
        );
        return {
          ok: false,
          state: 'paused',
          plain: `Atterrato fuori allowlist (${hostPath(snapshot.url)}): sessione in pausa, owner avvisato.`,
        };
      }
      const downloads = await this.driver.downloads().catch(() => []);
      for (const file of downloads) this.receipt('download', file.name, `${file.bytes} byte`);
      this.receipt(action.kind, detail, 'ok');
      if (snapshot.signals.captcha || snapshot.signals.passwordField) {
        c.state = 'waiting-owner';
        this.persist();
        this.emit(
          snapshot.signals.captcha
            ? 'Serve te: c’è un CAPTCHA. Non lo risolvo io — fallo tu nel browser, poi /browser vai.'
            : 'Serve te: pagina di login. Entra tu nel browser, poi /browser vai.',
        );
      } else {
        this.persist();
        this.emit(`Passo ${c.step}: ${action.kind} su ${hostPath(snapshot.url)} — ok.`);
      }
      return {
        ok: true,
        snapshot: {
          ...snapshot,
          text: snapshot.text.slice(0, MAX_TEXT),
          elements: snapshot.elements.slice(0, MAX_ELEMENTS),
        },
        downloads,
      };
    } catch (error) {
      // Error recovery: checkpoint stays, state says failed, resume
      // relaunches at the last URL. The error text is ours/driver's —
      // never page content — and receipts keep the shape.
      c.state = 'failed';
      this.persist();
      const message = error instanceof Error ? error.message : 'errore browser';
      this.receipt(action.kind, hostPath(c.lastUrl), `failed:${message.slice(0, 120)}`);
      this.emit(
        `Browser in errore al passo ${c.step} su ${hostPath(c.lastUrl)}. Checkpoint salvato: /browser riprendi.`,
      );
      return {
        ok: false,
        state: 'failed',
        plain: `Errore browser (${message.slice(0, 160)}). Checkpoint al passo ${c.step}: riprendi con /browser riprendi o riapri la sessione.`,
      };
    }
  }
}
