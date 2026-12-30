import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserDriver, BrowserElement, PageSnapshot } from './session.js';
import { BrowserRefRefused, browserUrl } from './session.js';

/**
 * The production driver: a real, visible Chromium over the DevTools
 * protocol, with no new dependency (Node's global WebSocket speaks CDP).
 *
 * Headed, always: the owner watches the same window Muffin drives, takes
 * it over for login/MFA/CAPTCHA, and sees exactly what happens. A hidden
 * headless browser holding the owner's sessions is the opposite of the
 * product. The profile is a dedicated directory inside the Muffin home —
 * never the owner's everyday Chrome profile, never shared across tasks
 * unless the owner names the same profile again. The child process gets
 * a minimal environment (display + locale, never the agent's API keys).
 *
 * Launch is honest about failure: a stale `DevToolsActivePort` from a
 * previous run is deleted before spawn and the port is only trusted
 * once the endpoint answers as a browser while OUR child is alive;
 * spawn errors, early exit and timeouts all return `blocked` with the
 * reason, never a hang and never a half-open driver. Doctor readiness
 * likewise requires proof the executable runs (`probeChromium`).
 *
 * While a session runs, the session installs a navigation guard: main-
 * frame document requests outside it are failed at the network layer
 * (Fetch interception on the driven page), and popups/new tabs cannot
 * load at all. Judging a popup on `targetCreated` is too late — its
 * first request may already be on the wire before the close lands —
 * so the browser session auto-attaches to every new target with
 * `waitForDebuggerOnStart`: a popup is paused before navigation, and
 * while the guard is active it is closed from that paused state,
 * never released. Inside-allowlist popups are closed too: the session
 * drives one page, and a second window it does not drive is exactly
 * where a redirect outside would hide. Only while the owner holds
 * the window (guard removed: pause/owner-control/waiting) are new
 * targets released and allowed to roam; reinstalling the guard
 * re-judges and closes whatever already exists. Installing any part
 * of this (auto-attach, discovery, Fetch, re-judging) failing is
 * fail-closed: launch is blocked or the session pauses, never
 * running unguarded. Subresources and iframe documents still load
 * normally — the allowlist governs main-frame navigation, actions
 * and popups, not CDN assets; sensitive frames hand off to the owner.
 * Actions wait for the navigation lifecycle (load event) instead of a
 * fixed sleep.
 *
 * Snapshot refs are not page-forgeable authority: collection first
 * strips every `data-muffin-ref` the page planted (hidden elements
 * included), then assigns its own; and every click/type/upload
 * re-verifies in-page, in the same evaluation as the action, that the
 * ref resolves to exactly one visible, non-sensitive, enabled (and
 * for typing, writable) element of the right kind. Sensitive wording
 * is judged on the element's full text, never a 120-char prefix a
 * page can pad past. Typing verifies focus actually landed and
 * `insertText` actually changed the field to the intended text: a
 * disabled/read-only field or a swallowed insert is never a false
 * `ok`. A planted, duplicated or moved ref is refused before
 * anything is touched (`BrowserRefRefused`).
 *
 * If no Chromium/Chrome exists on the machine this refuses honestly and
 * names the capability path; downloading a browser silently is never an
 * option (capability plugins install only with owner consent, #1324).
 */

const CANDIDATES: Record<string, string[]> = {
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ],
  linux: [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/brave-browser',
    '/snap/bin/chromium',
  ],
  win32: [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ],
};

export function discoverChromium(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  exists: (path: string) => boolean = existsSync,
): string | null {
  const override = env.MUFFIN_CHROMIUM_PATH;
  if (override !== undefined && override !== '' && exists(override)) return override;
  for (const candidate of CANDIDATES[platform] ?? CANDIDATES.linux ?? []) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

export const NO_CHROMIUM_PLAIN =
  'Non trovo un browser Chromium/Chrome su questo computer, quindi non apro niente e non scarico niente da solo. ' +
  'Installa Chrome o Chromium, oppure aspetta la capacità browser verificata: in doctor la trovi come «Browser interattivo», serve il tuo sì prima di qualsiasi download.';

/** Only what a headed browser needs to open a window. No agent secrets. */
export function minimalChromiumEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const keep = [
    'PATH',
    'HOME',
    'DISPLAY',
    'XAUTHORITY',
    'WAYLAND_DISPLAY',
    'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
    'LANG',
    'LC_ALL',
    'TMPDIR',
    'SystemRoot',
    'windir',
    'USERPROFILE',
    'LOCALAPPDATA',
  ];
  const out: NodeJS.ProcessEnv = {};
  for (const key of keep) {
    if (env[key] !== undefined) out[key] = env[key];
  }
  return out;
}

export type ChromiumProbe = { ok: boolean; detail: string };

/**
 * Proof, not presence: the executable must run and identify as a
 * Chromium-family browser. A stale path, a broken install or a random
 * binary at the override path is not "ready".
 */
export function probeChromium(
  executable: string,
  run: typeof spawnSync = spawnSync,
): ChromiumProbe {
  try {
    const result = run(executable, ['--version'], {
      timeout: 3_000,
      encoding: 'utf8',
      env: minimalChromiumEnv(),
    });
    const output = `${result.stdout ?? ''} ${result.stderr ?? ''}`.trim();
    if (result.error !== undefined) return { ok: false, detail: result.error.message };
    if (result.status !== 0)
      return { ok: false, detail: `exit ${result.status}: ${output.slice(0, 120)}` };
    if (!/chrome|chromium|brave|edge/i.test(output)) {
      return { ok: false, detail: `unrecognized version output: ${output.slice(0, 120)}` };
    }
    return { ok: true, detail: output.slice(0, 120) };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : 'probe failed' };
  }
}

type CdpMessage = {
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { message: string };
  /** Flattened auto-attach session (popup/worker targets). */
  sessionId?: string;
};

/** The slice of a CDP connection the popup interception needs. */
export type CdpEndpoint = {
  on: (method: string, handler: (params: never, sessionId?: string) => void) => () => void;
  call: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<unknown>;
};

class Cdp {
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private handlers = new Map<string, Set<(params: never, sessionId?: string) => void>>();

  constructor(private readonly socket: WebSocket) {
    socket.addEventListener('message', (event) => {
      let message: CdpMessage;
      try {
        message = JSON.parse(String(event.data)) as CdpMessage;
      } catch {
        return;
      }
      if (message.id !== undefined) {
        const waiter = this.pending.get(message.id);
        if (waiter === undefined) return;
        this.pending.delete(message.id);
        if (message.error !== undefined) waiter.reject(new Error(message.error.message));
        else waiter.resolve(message.result);
        return;
      }
      if (message.method !== undefined) {
        for (const handler of this.handlers.get(message.method) ?? []) {
          try {
            handler(message.params as never, message.sessionId);
          } catch {
            // An event handler must never kill the socket listener.
          }
        }
      }
    });
    socket.addEventListener('close', () => {
      for (const waiter of this.pending.values()) waiter.reject(new Error('CDP socket closed'));
      this.pending.clear();
    });
  }

  on(method: string, handler: (params: never, sessionId?: string) => void): () => void {
    const set = this.handlers.get(method) ?? new Set();
    set.add(handler);
    this.handlers.set(method, set);
    return () => set.delete(handler);
  }

  call(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.socket.send(
          JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }),
        );
      } catch (error) {
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error('CDP send failed'));
        return;
      }
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP timeout: ${method}`));
      }, 30_000).unref?.();
    });
  }

  /** Wait for an event matching `match`; resolves false on timeout. */
  waitFor(method: string, match: (params: never) => boolean, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        off();
        resolve(false);
      }, timeoutMs);
      timer.unref?.();
      const off = this.on(method, (params) => {
        if (!match(params)) return;
        clearTimeout(timer);
        off();
        resolve(true);
      });
    });
  }
}

/** Raw element as collected in-page; classification happens in TS. */
export type RawElement = {
  ref: string;
  tag: string;
  kind?: string;
  label: string;
  /** Full element text for sensitive classification (label is display-truncated). */
  text?: string;
  type?: string;
  autocomplete?: string;
  name?: string;
  id?: string;
  placeholder?: string;
  ariaLabel?: string;
  inputMode?: string;
  maxLength?: number;
};

export type RawSnapshot = {
  url: string;
  title: string;
  text: string;
  elements: RawElement[];
  iframes: Array<{ src: string; title: string }>;
  captcha: boolean;
};

const PASSWORD_WORD = /(password|passwd|passwort|contraseña|(^|[^a-z])pwd([^a-z]|$))/;
const OTP_WORD =
  /(one[- ]?time|otp|totp|2fa|mfa|verification code|security code|authenticator|codice (di )?(verifica|sicurezza|autenticazione)|codice monouso)/;
const TOGGLE_WORD =
  /((show|hide|mostra|nascondi|visualizza|reveal).{0,24}(password|pwd)|(password|pwd).{0,24}(show|hide|mostra|nascondi|visibility|visibilità))/;
const CAPTCHA_FRAME = /(recaptcha|hcaptcha|turnstile|challenges\.cloudflare|captcha)/;
const SENSITIVE_FRAME =
  /(accounts\.|login|sign[- ]?in|oauth|authorize|auth\.|stripe|paypal|checkout|payment|3dsecure|secure\.)/;

function elementText(el: RawElement): string {
  return [el.type, el.autocomplete, el.name, el.id, el.placeholder, el.ariaLabel, el.label, el.text]
    .filter((v) => v !== undefined)
    .join(' ')
    .toLowerCase();
}

/**
 * Sensitive classification, widened beyond `type=password`: a toggled-
 * visible password field (type flipped to text, name still says
 * password), one-time-code boxes (autocomplete, naming, numeric code
 * shape, split single-char boxes), and the show/hide-password toggle
 * itself (clicking it would reveal what the owner typed).
 */
export function classifySensitive(elements: readonly RawElement[]): Set<string> {
  const sensitive = new Set<string>();
  const splitBoxes = elements.filter(
    (el) =>
      el.tag === 'input' &&
      el.maxLength === 1 &&
      (el.inputMode === 'numeric' || el.type === 'tel' || el.type === 'text'),
  );
  for (const el of elements) {
    const text = elementText(el);
    const autocomplete = (el.autocomplete ?? '').toLowerCase();
    const isPassword =
      el.type === 'password' ||
      autocomplete.includes('current-password') ||
      autocomplete.includes('new-password') ||
      ((el.tag === 'input' || el.tag === 'textarea') && PASSWORD_WORD.test(text));
    const isOtp =
      autocomplete.includes('one-time-code') ||
      OTP_WORD.test(text) ||
      (el.inputMode === 'numeric' &&
        el.maxLength !== undefined &&
        el.maxLength >= 4 &&
        el.maxLength <= 8 &&
        /(code|codice|pin|token)/.test(text)) ||
      (splitBoxes.length >= 4 && splitBoxes.includes(el));
    const isToggle =
      (el.tag === 'button' || el.tag === 'a' || el.kind === 'button') && TOGGLE_WORD.test(text);
    if (isPassword || isOtp || isToggle) sensitive.add(el.ref);
  }
  return sensitive;
}

/**
 * Turn the in-page raw snapshot into the session snapshot: sensitive
 * elements lose their label (placeholders can echo account hints),
 * cross-origin frames that smell of login/payment/CAPTCHA raise the
 * handoff signals even though their fields are invisible to us.
 */
export function enrichSnapshot(raw: RawSnapshot): PageSnapshot {
  const sensitive = classifySensitive(raw.elements);
  const elements: BrowserElement[] = raw.elements.map((el) => ({
    ref: el.ref,
    tag: el.tag,
    ...(el.kind === undefined ? {} : { kind: el.kind }),
    label: sensitive.has(el.ref) ? 'campo sensibile (owner)' : el.label,
    ...(sensitive.has(el.ref) ? { sensitive: true } : {}),
  }));
  let captcha = raw.captcha;
  let sensitiveFrame = false;
  for (const frame of raw.iframes) {
    const probe = `${frame.src} ${frame.title}`.toLowerCase();
    if (CAPTCHA_FRAME.test(probe)) captcha = true;
    else if (SENSITIVE_FRAME.test(probe)) sensitiveFrame = true;
  }
  const otpField = raw.elements.some(
    (el) => sensitive.has(el.ref) && OTP_WORD.test(elementText(el)),
  );
  const passwordField =
    sensitiveFrame ||
    raw.elements.some((el) => sensitive.has(el.ref) && !OTP_WORD.test(elementText(el)));
  return {
    url: raw.url,
    title: raw.title,
    text: raw.text,
    elements,
    signals: {
      passwordField,
      captcha,
      ...(otpField ? { otpField: true } : {}),
      ...(sensitiveFrame ? { sensitiveFrame: true } : {}),
    },
  };
}

/**
 * In-page collection: main document plus same-origin iframes (their
 * fields are real fields the model could otherwise type into blind);
 * cross-origin frames contribute only src/title for signal detection.
 * Values are never read.
 */
export const SNAPSHOT_SCRIPT = `(() => {
  const els = [];
  const iframes = [];
  let n = 0;
  const label = (el) => String(el.getAttribute('aria-label') || el.innerText || el.placeholder || el.name || el.id || '').trim().replace(/\\s+/g, ' ').slice(0, 120);
  const docs = [document];
  for (const frame of document.querySelectorAll('iframe')) {
    iframes.push({ src: frame.src || '', title: frame.title || '' });
    try {
      if (frame.contentDocument) docs.push(frame.contentDocument);
    } catch { /* cross-origin: src/title signal only */ }
  }
  // Ref forgery defense, part 1: strip every ref the page planted —
  // hidden elements included — before assigning our own. A planted
  // data-muffin-ref on a hidden password field must never survive into
  // the action lookup, where querySelector would find it first.
  for (const doc of docs) {
    for (const el of doc.querySelectorAll('[data-muffin-ref]')) {
      el.removeAttribute('data-muffin-ref');
    }
  }
  const collect = (doc) => {
    const nodes = doc.querySelectorAll('a[href], button, input, select, textarea, [role="button"], [role="link"], [contenteditable="true"]');
    for (const el of nodes) {
      if (n >= 120) return;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      const ref = 'e' + (++n);
      el.setAttribute('data-muffin-ref', ref);
      const type = (el.getAttribute('type') || '').toLowerCase();
      els.push({
        ref, tag: el.tagName.toLowerCase(),
        kind: type || el.getAttribute('role') || undefined,
        label: label(el),
        // Full text, not the 120-char display label: sensitive wording
        // padded past char 120 must still classify (bounded for size).
        text: String(el.innerText || '').slice(0, 20000) || undefined,
        type: type || undefined,
        autocomplete: (el.getAttribute('autocomplete') || '').toLowerCase() || undefined,
        name: el.name || undefined, id: el.id || undefined,
        placeholder: el.placeholder || undefined,
        ariaLabel: el.getAttribute('aria-label') || undefined,
        inputMode: (el.getAttribute('inputmode') || '').toLowerCase() || undefined,
        maxLength: typeof el.maxLength === 'number' && el.maxLength > 0 ? el.maxLength : undefined,
      });
    }
  };
  for (const doc of docs) collect(doc);
  const html = document.documentElement.innerHTML.slice(0, 200000).toLowerCase();
  const captcha = html.includes('recaptcha') || html.includes('hcaptcha') || html.includes('cf-turnstile') || html.includes('are you a robot') || html.includes('verify you are human');
  return {
    url: location.href,
    title: document.title.slice(0, 200),
    text: (document.body ? document.body.innerText : '').slice(0, 12000),
    elements: els,
    iframes,
    captcha,
  };
})()`;

/**
 * Ref forgery defense, part 2: the action script re-verifies its
 * target in-page, atomically with the action. The ref must resolve to
 * exactly one element across the document and same-origin frames
 * (a duplicate is a forgery or a moved ref — refuse, never pick the
 * first), that element must be visible, must not be sensitive by the
 * same signals `classifySensitive` uses (password/OTP naming,
 * autocomplete, toggle wording, split code boxes — judged on the
 * FULL innerText, never a 120-char prefix), must be the right kind
 * for the action, and must be enabled (typing: also writable).
 * Typing then verifies focus really landed on the element and that
 * `insertText` really produced the intended value; a swallowed
 * insert returns 'insert-failed', never a false 'ok'. Refusals touch
 * nothing; 'insert-failed' may have partially happened, so the
 * driver surfaces it as a plain failure (possibly-done), not a
 * ref refusal.
 */
export function refActionScript(
  ref: string,
  action: 'click' | 'type' | 'upload',
  text?: string,
): string {
  const act =
    action === 'click'
      ? `el.scrollIntoView({block:'center'}); el.click();`
      : action === 'type'
        ? `const doc = el.ownerDocument || document;
  el.focus();
  if (doc.activeElement !== el) return 'not-focused';
  const intended = ${JSON.stringify(text ?? '')};
  const selected = doc.execCommand('selectAll', false);
  const inserted = doc.execCommand('insertText', false, intended);
  if (selected !== true || inserted !== true) return 'insert-failed';
  if (tag === 'input' || tag === 'textarea') {
    if (el.value !== intended) return 'insert-failed';
  } else {
    const got = String(el.innerText || el.textContent || '');
    if (got !== intended && !got.includes(intended)) return 'insert-failed';
  }
  el.dispatchEvent(new Event('input', {bubbles:true}));
  el.dispatchEvent(new Event('change', {bubbles:true}));`
        : `/* upload: verification only, files are set over CDP */`;
  return `(() => {
  const docs = [document];
  for (const frame of document.querySelectorAll('iframe')) {
    try { if (frame.contentDocument) docs.push(frame.contentDocument); } catch {}
  }
  const matches = [];
  for (const doc of docs) {
    for (const el of doc.querySelectorAll('[data-muffin-ref]')) {
      if (el.getAttribute('data-muffin-ref') === ${JSON.stringify(ref)}) matches.push(el);
    }
  }
  if (matches.length === 0) return 'not-found';
  if (matches.length > 1) return 'ambiguous';
  const el = matches[0];
  const rect = el.getBoundingClientRect();
  const style = getComputedStyle(el);
  if (!(rect.width > 0 && rect.height > 0) || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return 'hidden';
  const type = (el.getAttribute('type') || '').toLowerCase();
  const autocomplete = (el.getAttribute('autocomplete') || '').toLowerCase();
  // Full innerText: a page padding 120 chars before "mostra password"
  // must not walk the toggle past the sensitive check.
  const words = [type, autocomplete, el.name || '', el.id || '', el.placeholder || '',
    el.getAttribute('aria-label') || '', String(el.innerText || '')]
    .join(' ').toLowerCase();
  const splitBoxes = [];
  for (const doc of docs) {
    for (const input of doc.querySelectorAll('input')) {
      const t = (input.getAttribute('type') || '').toLowerCase();
      const mode = (input.getAttribute('inputmode') || '').toLowerCase();
      if (input.maxLength === 1 && (mode === 'numeric' || t === 'tel' || t === 'text')) splitBoxes.push(input);
    }
  }
  const sensitive =
    type === 'password' ||
    autocomplete.includes('current-password') || autocomplete.includes('new-password') ||
    autocomplete.includes('one-time-code') ||
    /(password|passwd|passwort|contraseña|(^|[^a-z])pwd([^a-z]|$))/.test(words) ||
    /(one[- ]?time|otp|totp|2fa|mfa|verification code|security code|authenticator|codice (di )?(verifica|sicurezza|autenticazione)|codice monouso)/.test(words) ||
    /((show|hide|mostra|nascondi|visualizza|reveal).{0,24}(password|pwd)|(password|pwd).{0,24}(show|hide|mostra|nascondi|visibility|visibilità))/.test(words) ||
    ((el.getAttribute('inputmode') || '').toLowerCase() === 'numeric' &&
      el.maxLength >= 4 && el.maxLength <= 8 && /(code|codice|pin|token)/.test(words)) ||
    (splitBoxes.length >= 4 && splitBoxes.includes(el));
  if (sensitive) return 'sensitive';
  const tag = el.tagName.toLowerCase();
  if (${JSON.stringify(action)} === 'type') {
    const editable = tag === 'textarea' || el.getAttribute('contenteditable') === 'true' ||
      (tag === 'input' && !['button','submit','reset','checkbox','radio','file','hidden','image','range','color'].includes(type));
    if (!editable) return 'wrong-kind';
  }
  if (${JSON.stringify(action)} === 'upload' && !(tag === 'input' && type === 'file')) return 'wrong-kind';
  // A disabled/read-only target silently swallows click()/insertText:
  // acting anyway and returning 'ok' would be a false success.
  const disabled = el.disabled === true || el.getAttribute('aria-disabled') === 'true' ||
    (typeof el.closest === 'function' && el.closest('fieldset[disabled]') !== null);
  if (disabled) return 'disabled';
  if (${JSON.stringify(action)} === 'type') {
    const readOnly = el.readOnly === true || el.getAttribute('aria-readonly') === 'true' ||
      (tag !== 'input' && tag !== 'textarea' && el.isContentEditable === false);
    if (readOnly) return 'read-only';
  }
  ${act}
  return 'ok';
})()`;
}

/**
 * What to do with a popup/new-tab target. While the guard is active
 * EVERY popup is closed — outside the allowlist, inside it, or still
 * `about:blank` on its way somewhere: the session drives one page,
 * and judging a popup's first URL is exactly the race that lets an
 * outside request leave before the close (or a redirect slip past a
 * watched-but-open window). Only the owner holding the window
 * (guard removed) lets popups roam.
 */
export function popupDecision(
  _url: string,
  guard: ((url: string) => boolean) | null,
): 'allow' | 'close' {
  return guard === null ? 'allow' : 'close';
}

export type PopupTargetInfo = { targetId?: string; type?: string; url?: string };

/**
 * Popup decision state. The driven main page is never a popup; if its
 * id is unknown (`mainTargetId === null`) nothing can be proven to be
 * the main page, so while the guard is active every page target is
 * closed — fail-closed, never "probably the main one, let it load".
 * (Launch also refuses to start without a main target id.)
 */
export class PopupGuard {
  private guard: ((url: string) => boolean) | null = null;

  constructor(private readonly mainTargetId: string | null) {}

  setGuard(guard: ((url: string) => boolean) | null): void {
    this.guard = guard;
  }

  /** 'close' = close this target now; anything else leaves it alone. */
  handle(info: PopupTargetInfo): 'close' | 'allow' | 'ignore' {
    if (info.type !== 'page' || info.targetId === undefined) return 'ignore';
    if (this.mainTargetId !== null && info.targetId === this.mainTargetId) return 'ignore';
    return popupDecision(info.url ?? '', this.guard);
  }
}

/**
 * Pre-navigation popup interception over the browser CDP session.
 *
 * `Target.setAutoAttach` with `waitForDebuggerOnStart` pauses every
 * new target before it navigates or runs script. A popup that
 * arrives while the guard is active is closed from that paused
 * state and never released (`Runtime.runIfWaitingForDebugger` is
 * simply never sent), so its first request — inside or outside the
 * allowlist — never leaves: hit count zero, by construction, not by
 * winning a race against `targetCreated`. While the owner holds the
 * window (guard removed) popups are released and roam; non-page
 * targets (workers, OOPIF frames) are always released — subresources
 * and iframe documents load normally, the guard governs main-frame
 * navigation, actions and popups. `targetCreated`/`targetInfoChanged`
 * stay wired as the second net for targets that already existed when
 * the guard resumed (re-judged in `rejudgeExisting`, where a close
 * failure fails the guard install instead of being swallowed).
 */
export class PopupInterception {
  private readonly guardState: PopupGuard;
  private guard: ((url: string) => boolean) | null = null;
  private readonly notifiedClosed = new Set<string>();
  onPopupClosed: ((host: string | null) => void) | undefined;

  constructor(
    private readonly mainTargetId: string | null,
    private readonly browser: CdpEndpoint,
  ) {
    this.guardState = new PopupGuard(mainTargetId);
  }

  /**
   * Wire the events, then turn on discovery + auto-attach. Any
   * failure throws: a driver without pre-navigation interception
   * must not launch as if it had it.
   */
  async install(): Promise<void> {
    this.browser.on('Target.targetCreated', (params: { targetInfo?: PopupTargetInfo }) =>
      this.onTarget(params.targetInfo ?? {}),
    );
    this.browser.on('Target.targetInfoChanged', (params: { targetInfo?: PopupTargetInfo }) =>
      this.onTarget(params.targetInfo ?? {}),
    );
    this.browser.on(
      'Target.attachedToTarget',
      (params: {
        sessionId?: string;
        targetInfo?: PopupTargetInfo;
        waitingForDebugger?: boolean;
      }) => this.onAttached(params),
    );
    await this.browser.call('Target.setDiscoverTargets', { discover: true });
    await this.browser.call('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    });
  }

  setGuard(guard: ((url: string) => boolean) | null): void {
    this.guard = guard;
    this.guardState.setGuard(guard);
  }

  /**
   * Close page targets that already exist as the guard resumes (a
   * popup opened under owner control cannot smuggle itself past).
   * Awaited: if listing or closing fails, the guard install fails
   * and the session pauses instead of running half-guarded.
   */
  async rejudgeExisting(): Promise<void> {
    const existing = (await this.browser.call('Target.getTargets')) as {
      targetInfos?: PopupTargetInfo[];
    };
    for (const info of existing.targetInfos ?? []) {
      if (this.guardState.handle(info) === 'close' && info.targetId !== undefined) {
        await this.closeTarget(info);
      }
    }
  }

  private onTarget(info: PopupTargetInfo): void {
    if (this.guardState.handle(info) === 'close' && info.targetId !== undefined) {
      // Event path: a failed close of a paused target still leaves it
      // paused (never released), so swallowing here stays fail-closed.
      void this.closeTarget(info).catch(() => {});
    }
  }

  private onAttached(params: {
    sessionId?: string;
    targetInfo?: PopupTargetInfo;
    waitingForDebugger?: boolean;
  }): void {
    if (params.waitingForDebugger !== true) return;
    const info = params.targetInfo ?? {};
    const isMain =
      this.mainTargetId !== null &&
      info.targetId !== undefined &&
      info.targetId === this.mainTargetId;
    const isPopup = info.type === 'page' && !isMain;
    if (isPopup && this.guard !== null) {
      // Paused before navigation: close, never release. Without a
      // target id there is nothing to close — leaving it paused is
      // the fail-closed outcome, so still no release.
      if (info.targetId !== undefined) void this.closeTarget(info).catch(() => {});
      return;
    }
    // Owner-held popup, the main page, workers and frames: release.
    if (params.sessionId !== undefined) {
      void this.browser
        .call('Runtime.runIfWaitingForDebugger', {}, params.sessionId)
        .catch(() => {});
    }
  }

  private async closeTarget(info: PopupTargetInfo): Promise<void> {
    try {
      await this.browser.call('Target.closeTarget', { targetId: info.targetId });
    } catch (error) {
      // Already gone (the attached/targetCreated nets race each other
      // to close the same popup): that is the desired end state, not
      // a guard-install failure. Anything else still throws.
      const message = error instanceof Error ? error.message : '';
      if (!/no target|not found|already closed/i.test(message)) throw error;
      return;
    }
    if (info.targetId !== undefined && !this.notifiedClosed.has(info.targetId)) {
      if (this.notifiedClosed.size > 200) this.notifiedClosed.clear();
      this.notifiedClosed.add(info.targetId);
      this.onPopupClosed?.(browserUrl(info.url ?? '')?.host ?? null);
    }
  }
}

async function fetchJson(url: string, timeoutMs: number): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function openSocket(url: string, timeoutMs: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error('CDP socket timeout'));
    }, timeoutMs);
    timer.unref?.();
    socket.addEventListener(
      'open',
      () => {
        clearTimeout(timer);
        resolve(socket);
      },
      { once: true },
    );
    socket.addEventListener(
      'error',
      () => {
        clearTimeout(timer);
        reject(new Error('CDP socket error'));
      },
      { once: true },
    );
  });
}

/** Map an in-page ref verdict to the typed refusal the session knows. */
function refRefusal(verdict: unknown): BrowserRefRefused {
  return new BrowserRefRefused(
    verdict === 'sensitive' ||
      verdict === 'ambiguous' ||
      verdict === 'hidden' ||
      verdict === 'wrong-kind' ||
      verdict === 'disabled' ||
      verdict === 'read-only' ||
      verdict === 'not-focused'
      ? verdict
      : 'not-found',
  );
}

export async function launchChromium(input: {
  profileDir: string;
  downloadDir: string;
  executable?: string | null;
  /** Test seams: spawn and launch deadline. */
  spawnFn?: typeof spawn;
  launchTimeoutMs?: number;
}): Promise<{ driver: BrowserDriver } | { blocked: string }> {
  const executable = input.executable === undefined ? discoverChromium() : input.executable;
  if (executable === null) return { blocked: NO_CHROMIUM_PLAIN };
  const timeoutMs = input.launchTimeoutMs ?? 10_000;
  const portFile = join(input.profileDir, 'DevToolsActivePort');
  // A stale port file from a dead run must never be trusted: it can
  // point at another process entirely. Delete before spawn; only a
  // file our child writes, whose endpoint answers while the child is
  // alive, counts.
  rmSync(portFile, { force: true });

  let child: ChildProcess;
  try {
    child = (input.spawnFn ?? spawn)(
      executable,
      [
        `--user-data-dir=${input.profileDir}`,
        '--remote-debugging-port=0',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-features=Translate',
        'about:blank',
      ],
      { stdio: 'ignore', detached: false, env: minimalChromiumEnv() },
    );
  } catch (error) {
    return {
      blocked: `Il browser non è partito (${error instanceof Error ? error.message : 'spawn fallito'}). Non insisto.`,
    };
  }
  let spawnError: Error | null = null;
  child.on('error', (error) => {
    spawnError = error;
  });
  const kill = (): void => {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already gone.
    }
  };

  let port: number | null = null;
  let browserWsUrl: string | null = null;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && browserWsUrl === null) {
    const failedSpawn = spawnError as Error | null;
    if (failedSpawn !== null) {
      return {
        blocked: `Il browser non è partito (${failedSpawn.message}). Controlla che Chrome/Chromium si apra a mano, poi riprova.`,
      };
    }
    if (child.exitCode !== null) {
      return {
        blocked: `Il browser si è chiuso subito (codice ${child.exitCode}). Non insisto: controlla che Chrome/Chromium si apra a mano, poi riprova.`,
      };
    }
    if (port === null) {
      try {
        const [first] = readFileSync(portFile, 'utf8').split('\n');
        const parsed = Number(first);
        if (Number.isInteger(parsed) && parsed > 0 && parsed < 65_536) port = parsed;
      } catch {
        // Not written yet.
      }
    }
    if (port !== null) {
      try {
        const version = (await fetchJson(`http://127.0.0.1:${port}/json/version`, 500)) as {
          Browser?: string;
          webSocketDebuggerUrl?: string;
        };
        // Verify the endpoint is a browser AND our child is still the
        // process that could have written the port file.
        if (
          typeof version.Browser === 'string' &&
          typeof version.webSocketDebuggerUrl === 'string' &&
          child.exitCode === null &&
          failedSpawn === null
        ) {
          browserWsUrl = version.webSocketDebuggerUrl;
        }
      } catch {
        // Endpoint not answering yet.
      }
    }
    if (browserWsUrl === null) await new Promise((r) => setTimeout(r, 100));
  }
  if (port === null || browserWsUrl === null) {
    kill();
    return {
      blocked:
        'Il browser non è partito entro il tempo limite (nessuna porta di controllo verificata). ' +
        'Non insisto: controlla che Chrome/Chromium si apra a mano, poi riprova.',
    };
  }

  let socket: WebSocket;
  let browserSocket: WebSocket;
  let mainTargetId: string | null = null;
  try {
    const targets = (await fetchJson(`http://127.0.0.1:${port}/json/list`, 2_000)) as Array<{
      id?: string;
      type: string;
      webSocketDebuggerUrl?: string;
    }>;
    const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl !== undefined);
    if (page?.webSocketDebuggerUrl === undefined) {
      kill();
      return { blocked: 'Il browser è partito ma senza una pagina controllabile: mi fermo qui.' };
    }
    // The driven page is never a "popup": interception must not close
    // it when it lands outside (the session pauses and the owner
    // navigates back in that very window). Without its id nothing can
    // be proven to be the main page — fail closed, do not launch.
    if (page.id === undefined || page.id === '') {
      kill();
      return {
        blocked:
          'Il browser è partito ma senza un’identità verificabile per la pagina principale: mi fermo qui, non guido senza poter distinguere i popup.',
      };
    }
    mainTargetId = page.id;
    socket = await openSocket(page.webSocketDebuggerUrl, 5_000);
    browserSocket = await openSocket(browserWsUrl, 5_000);
  } catch (error) {
    kill();
    return {
      blocked: `Il browser è partito ma non riesco a controllarlo (${error instanceof Error ? error.message : 'errore CDP'}): mi fermo qui.`,
    };
  }
  const cdp = new Cdp(socket);
  const browserCdp = new Cdp(browserSocket);
  let guard: ((url: string) => boolean) | null = null;
  let mainFrameId: string | null = null;
  const popupInterception = new PopupInterception(mainTargetId, browserCdp);

  try {
    // Pre-navigation popup interception first: if auto-attach or
    // discovery fails, launch is blocked — never a driver that only
    // looks guarded.
    await popupInterception.install();
    await cdp.call('Page.enable');
    await cdp.call('Runtime.enable');
    await cdp.call('DOM.enable');
    await cdp.call('Page.setLifecycleEventsEnabled', { enabled: true }).catch(() => {});
    const tree = (await cdp.call('Page.getFrameTree')) as {
      frameTree?: { frame?: { id?: string } };
    };
    mainFrameId = tree.frameTree?.frame?.id ?? null;
    await cdp
      .call('Browser.setDownloadBehavior', {
        behavior: 'allow',
        downloadPath: input.downloadDir,
        eventsEnabled: true,
      })
      .catch(() =>
        cdp.call('Page.setDownloadBehavior', {
          behavior: 'allow',
          downloadPath: input.downloadDir,
        }),
      );
  } catch (error) {
    socket.close();
    browserSocket.close();
    kill();
    return {
      blocked: `Il browser è partito ma non riesco a controllarlo (${error instanceof Error ? error.message : 'errore CDP'}): mi fermo qui.`,
    };
  }

  cdp.on('Page.frameNavigated', (params: { frame?: { id?: string; parentId?: string } }) => {
    if (params.frame?.parentId === undefined && params.frame?.id !== undefined) {
      mainFrameId = params.frame.id;
    }
  });
  // Navigation guard at the network layer: main-frame document
  // requests outside the guard fail before they leave. Iframe
  // documents still load (CAPTCHA/payment frames are detected and
  // handed to the owner, not silently broken).
  cdp.on(
    'Fetch.requestPaused',
    (params: { requestId: string; frameId?: string; request?: { url?: string } }) => {
      const url = params.request?.url ?? '';
      const isMain = params.frameId === undefined || params.frameId === mainFrameId;
      if (guard !== null && isMain && !guard(url)) {
        void cdp
          .call('Fetch.failRequest', {
            requestId: params.requestId,
            errorReason: 'BlockedByClient',
          })
          .catch(() => {});
      } else {
        void cdp.call('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {});
      }
    },
  );
  // Popups/new tabs are handled by PopupInterception (installed
  // above): paused by auto-attach before navigation, closed while
  // the guard is active, released only while the owner holds the
  // window. The session drives the original page and never types
  // into a popup.

  const evaluate = async (expression: string): Promise<unknown> => {
    const result = (await cdp.call('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as { result?: { value?: unknown }; exceptionDetails?: { text?: string } };
    if (result.exceptionDetails !== undefined) {
      throw new Error(`page evaluation failed: ${result.exceptionDetails.text ?? 'unknown'}`);
    }
    return result.result?.value;
  };
  /** Wait for the load lifecycle; false on timeout. */
  const waitLoad = (timeoutMs: number): Promise<boolean> =>
    Promise.race([
      cdp.waitFor('Page.loadEventFired', () => true, timeoutMs),
      cdp.waitFor(
        'Page.lifecycleEvent',
        (params: { name?: string }) => params.name === 'load' || params.name === 'DOMContentLoaded',
        timeoutMs,
      ),
    ]);
  /**
   * After a click/type/press: if a navigation starts, wait for its
   * load; if none starts within a short window, the action settled
   * in-page. No fixed sleep pretending to be synchronization.
   */
  const actAndSettle = async (act: () => Promise<void>): Promise<void> => {
    // Waiters registered BEFORE the action: a navigation that starts
    // and loads during the action must not be missed.
    const navigated = cdp.waitFor(
      'Page.frameNavigated',
      (params: { frame?: { parentId?: string } }) => params.frame?.parentId === undefined,
      15_000,
    );
    const loaded = waitLoad(15_000);
    await act();
    const started = await Promise.race([
      navigated,
      new Promise<boolean>((r) => setTimeout(() => r(false), 800)),
    ]);
    if (started) {
      await Promise.race([loaded, new Promise<boolean>((r) => setTimeout(() => r(false), 10_000))]);
    }
  };
  const seenDownloads = new Set<string>(
    existsSync(input.downloadDir) ? readdirSync(input.downloadDir) : [],
  );

  const driver: BrowserDriver = {
    async setGuard(next) {
      if (next === null) {
        // Remove the network guard first; if that fails the popup
        // guard stays installed too (fail-closed) and the error
        // reaches the session, which pauses and notifies the owner.
        await cdp.call('Fetch.disable');
        guard = null;
        popupInterception.setGuard(null);
        return;
      }
      // Popup guard first, so a popup arriving mid-install is already
      // closed from its paused state; then the Fetch guard; then
      // re-judge targets that already exist. Any failure throws with
      // the guards that did install left active — the session pauses
      // instead of running unguarded.
      guard = next;
      popupInterception.setGuard(next);
      await cdp.call('Fetch.enable', {
        patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }],
      });
      await popupInterception.rejudgeExisting();
    },
    async navigate(url) {
      if (browserUrl(url) === null) throw new Error('navigation refused: not https public domain');
      const loaded = waitLoad(15_000);
      const result = (await cdp.call('Page.navigate', { url })) as { errorText?: string };
      if (result.errorText !== undefined && result.errorText !== '') {
        // A guard-blocked redirect lands the page outside the allowlist:
        // return and let the session's post-check pause honestly,
        // instead of failing the action as possibly-done.
        const current = String(await evaluate('location.href').catch(() => ''));
        if (guard !== null && current !== '' && !guard(current)) return;
        throw new Error(`navigation failed: ${result.errorText}`);
      }
      if (!(await loaded)) {
        // Same-document/hash navigations fire no load; a real load that
        // never finishes is an honest failure, not a silent snapshot
        // of a half-loaded page.
        const current = String(await evaluate('location.href').catch(() => ''));
        if (guard !== null && current !== '' && !guard(current)) return;
        if (browserUrl(current)?.stripped !== browserUrl(url)?.stripped) {
          throw new Error('navigation timeout: page did not finish loading');
        }
      }
    },
    async snapshot() {
      return enrichSnapshot((await evaluate(SNAPSHOT_SCRIPT)) as RawSnapshot);
    },
    async click(ref) {
      await actAndSettle(async () => {
        const verdict = await evaluate(refActionScript(ref, 'click'));
        if (verdict !== 'ok') throw refRefusal(verdict);
      });
    },
    async type(ref, text) {
      await actAndSettle(async () => {
        const verdict = await evaluate(refActionScript(ref, 'type', text));
        if (verdict === 'ok') return;
        // insertText was attempted but did not land as intended: it
        // may have partially happened, so this is a plain failure
        // (possibly-done stays), not a before-touching ref refusal.
        if (verdict === 'insert-failed') {
          throw new Error('type verification failed: insertText did not land');
        }
        throw refRefusal(verdict);
      });
    },
    async press(key) {
      await actAndSettle(async () => {
        await cdp.call('Input.dispatchKeyEvent', { type: 'keyDown', key });
        await cdp.call('Input.dispatchKeyEvent', { type: 'keyUp', key });
      });
    },
    async upload(ref, filePath) {
      // Same in-page re-verification as click/type (unique, visible,
      // non-sensitive, a file input), then the DOM lookup must also
      // resolve to exactly one node — never the first of a planted
      // duplicate.
      const verdict = await evaluate(refActionScript(ref, 'upload'));
      if (verdict !== 'ok') throw refRefusal(verdict);
      const doc = (await cdp.call('DOM.getDocument')) as { root: { nodeId: number } };
      const found = (await cdp.call('DOM.querySelectorAll', {
        nodeId: doc.root.nodeId,
        selector: `[data-muffin-ref="${ref}"]`,
      })) as { nodeIds: number[] };
      if (found.nodeIds.length === 0) throw new BrowserRefRefused('not-found');
      if (found.nodeIds.length > 1) throw new BrowserRefRefused('ambiguous');
      const nodeId = found.nodeIds[0] as number;
      await actAndSettle(async () => {
        await cdp.call('DOM.setFileInputFiles', { nodeId, files: [filePath] });
      });
    },
    async downloads() {
      const out: Array<{ name: string; bytes: number }> = [];
      for (const name of readdirSync(input.downloadDir)) {
        if (seenDownloads.has(name) || name.endsWith('.crdownload')) continue;
        const path = join(input.downloadDir, name);
        const stat = statSync(path, { throwIfNoEntry: false });
        if (stat === undefined || !stat.isFile()) continue;
        seenDownloads.add(name);
        out.push({ name, bytes: stat.size });
      }
      return out;
    },
    async currentUrl() {
      return String(await evaluate('location.href'));
    },
    async close() {
      guard = null;
      popupInterception.setGuard(null);
      try {
        socket.close();
      } catch {
        // Already closed.
      }
      try {
        browserSocket.close();
      } catch {
        // Already closed.
      }
      kill();
    },
  };
  Object.defineProperty(driver, 'onPopupClosed', {
    get: () => popupInterception.onPopupClosed,
    set: (handler: ((host: string | null) => void) | undefined) => {
      popupInterception.onPopupClosed = handler;
    },
  });
  return { driver };
}
