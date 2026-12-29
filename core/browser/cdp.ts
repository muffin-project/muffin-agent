import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserDriver, BrowserElement, PageSnapshot } from './session.js';
import { browserUrl } from './session.js';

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
 * (Fetch interception), and new targets/popups outside it are closed —
 * so a click, redirect or popup cannot drift the driven page outside
 * the task allowlist between the session's checks. Actions wait for
 * the navigation lifecycle (load event) instead of a fixed sleep.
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
};

class Cdp {
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private handlers = new Map<string, Set<(params: never) => void>>();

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
            handler(message.params as never);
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

  on(method: string, handler: (params: never) => void): () => void {
    const set = this.handlers.get(method) ?? new Set();
    set.add(handler);
    this.handlers.set(method, set);
    return () => set.delete(handler);
  }

  call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.socket.send(JSON.stringify({ id, method, params }));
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
  return [el.type, el.autocomplete, el.name, el.id, el.placeholder, el.ariaLabel, el.label]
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
        label: label(el), type: type || undefined,
        autocomplete: (el.getAttribute('autocomplete') || '').toLowerCase() || undefined,
        name: el.name || undefined, id: el.id || undefined,
        placeholder: el.placeholder || undefined,
        ariaLabel: el.getAttribute('aria-label') || undefined,
        inputMode: (el.getAttribute('inputmode') || '').toLowerCase() || undefined,
        maxLength: typeof el.maxLength === 'number' && el.maxLength > 0 ? el.maxLength : undefined,
      });
    }
  };
  collect(document);
  for (const frame of document.querySelectorAll('iframe')) {
    iframes.push({ src: frame.src || '', title: frame.title || '' });
    try {
      if (frame.contentDocument) collect(frame.contentDocument);
    } catch { /* cross-origin: src/title signal only */ }
  }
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

const FIND_REF_SCRIPT = (ref: string, action: string) => `(() => {
  const selector = ${JSON.stringify(`[data-muffin-ref="${ref}"]`)};
  const find = (doc) => doc.querySelector(selector);
  let el = find(document);
  if (!el) {
    for (const frame of document.querySelectorAll('iframe')) {
      try { if (frame.contentDocument) el = find(frame.contentDocument); } catch {}
      if (el) break;
    }
  }
  if (!el) return false;
  ${action}
})()`;

/** What to do with a new target while a guard is installed. */
export function popupDecision(
  url: string,
  guard: ((url: string) => boolean) | null,
): 'allow' | 'close' | 'watch' {
  if (guard === null) return 'allow';
  if (url === 'about:blank' || url === '') return 'watch';
  return guard(url) ? 'allow' : 'close';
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
  try {
    const targets = (await fetchJson(`http://127.0.0.1:${port}/json/list`, 2_000)) as Array<{
      type: string;
      webSocketDebuggerUrl?: string;
    }>;
    const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl !== undefined);
    if (page?.webSocketDebuggerUrl === undefined) {
      kill();
      return { blocked: 'Il browser è partito ma senza una pagina controllabile: mi fermo qui.' };
    }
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
  const watchedTargets = new Set<string>();

  try {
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
  // Popups/new targets: outside the guard they are closed, blank ones
  // are watched until they navigate somewhere decidable. Allowed
  // popups stay visible for the owner; the session keeps driving the
  // original page and never types into a popup.
  const onTarget = (info: { targetId?: string; type?: string; url?: string }): void => {
    if (info.type !== 'page' || info.targetId === undefined) return;
    const decision = popupDecision(info.url ?? '', guard);
    if (decision === 'close') {
      watchedTargets.delete(info.targetId);
      void browserCdp.call('Target.closeTarget', { targetId: info.targetId }).catch(() => {});
    } else if (decision === 'watch') {
      watchedTargets.add(info.targetId);
    } else {
      watchedTargets.delete(info.targetId);
    }
  };
  browserCdp.on('Target.targetCreated', (params: { targetInfo?: never }) =>
    onTarget(params.targetInfo ?? {}),
  );
  browserCdp.on('Target.targetInfoChanged', (params: { targetInfo?: never }) => {
    const info = (params.targetInfo ?? {}) as { targetId?: string };
    if (info.targetId !== undefined && watchedTargets.has(info.targetId)) {
      onTarget(params.targetInfo ?? {});
    }
  });
  await browserCdp.call('Target.setDiscoverTargets', { discover: true }).catch(() => {});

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
      guard = next;
      if (next === null) {
        await cdp.call('Fetch.disable').catch(() => {});
      } else {
        await cdp.call('Fetch.enable', {
          patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }],
        });
      }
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
        const ok = await evaluate(
          FIND_REF_SCRIPT(ref, `el.scrollIntoView({block:'center'}); el.click(); return true;`),
        );
        if (ok !== true) throw new Error(`element ${ref} not clickable`);
      });
    },
    async type(ref, text) {
      await actAndSettle(async () => {
        const ok = await evaluate(
          FIND_REF_SCRIPT(
            ref,
            `el.focus(); document.execCommand('selectAll', false); ` +
              `document.execCommand('insertText', false, ${JSON.stringify(text)}); ` +
              `el.dispatchEvent(new Event('input', {bubbles:true})); ` +
              `el.dispatchEvent(new Event('change', {bubbles:true})); return true;`,
          ),
        );
        if (ok !== true) throw new Error(`element ${ref} not typeable`);
      });
    },
    async press(key) {
      await actAndSettle(async () => {
        await cdp.call('Input.dispatchKeyEvent', { type: 'keyDown', key });
        await cdp.call('Input.dispatchKeyEvent', { type: 'keyUp', key });
      });
    },
    async upload(ref, filePath) {
      const doc = (await cdp.call('DOM.getDocument')) as { root: { nodeId: number } };
      const found = (await cdp.call('DOM.querySelector', {
        nodeId: doc.root.nodeId,
        selector: `[data-muffin-ref="${ref}"]`,
      })) as { nodeId: number };
      if (found.nodeId === 0) throw new Error(`element ${ref} not found for upload`);
      await actAndSettle(async () => {
        await cdp.call('DOM.setFileInputFiles', { nodeId: found.nodeId, files: [filePath] });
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
  return { driver };
}
