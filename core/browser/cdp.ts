import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserDriver, PageSnapshot } from './session.js';

/**
 * The production driver: a real, visible Chromium over the DevTools
 * protocol, with no new dependency (Node's global WebSocket speaks CDP).
 *
 * Headed, always: the owner watches the same window Muffin drives, takes
 * it over for login/MFA/CAPTCHA, and sees exactly what happens. A hidden
 * headless browser holding the owner's sessions is the opposite of the
 * product. The profile is a dedicated directory inside the Muffin home —
 * never the owner's everyday Chrome profile, never shared across tasks
 * unless the owner names the same profile again.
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

  constructor(private readonly socket: WebSocket) {
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as CdpMessage;
      if (message.id === undefined) return;
      const waiter = this.pending.get(message.id);
      if (waiter === undefined) return;
      this.pending.delete(message.id);
      if (message.error !== undefined) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    });
  }

  call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP timeout: ${method}`));
      }, 30_000).unref?.();
    });
  }
}

const SNAPSHOT_SCRIPT = `(() => {
  const els = [];
  const seen = new Set();
  const label = (el) => String(el.getAttribute('aria-label') || el.innerText || el.placeholder || el.name || el.id || '').trim().replace(/\\s+/g, ' ').slice(0, 120);
  const nodes = document.querySelectorAll('a[href], button, input, select, textarea, [role="button"], [role="link"], [contenteditable="true"]');
  let n = 0;
  for (const el of nodes) {
    if (n >= 120) break;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    const ref = 'e' + (++n);
    el.setAttribute('data-muffin-ref', ref);
    const type = (el.getAttribute('type') || '').toLowerCase();
    const autocomplete = (el.getAttribute('autocomplete') || '').toLowerCase();
    const sensitive = type === 'password' || autocomplete.includes('one-time-code') || autocomplete.includes('current-password') || autocomplete.includes('new-password');
    els.push({ ref, tag: el.tagName.toLowerCase(), kind: type || el.getAttribute('role') || undefined, label: sensitive ? (el.placeholder || el.name || 'campo sensibile') : label(el), sensitive: sensitive || undefined });
  }
  const html = document.documentElement.innerHTML.slice(0, 200000).toLowerCase();
  const captcha = html.includes('recaptcha') || html.includes('hcaptcha') || html.includes('cf-turnstile') || html.includes('are you a robot') || html.includes('verify you are human');
  return {
    url: location.href,
    title: document.title.slice(0, 200),
    text: (document.body ? document.body.innerText : '').slice(0, 12000),
    elements: els,
    signals: { passwordField: els.some((e) => e.sensitive), captcha },
  };
})()`;

export async function launchChromium(input: {
  profileDir: string;
  downloadDir: string;
  executable?: string | null;
}): Promise<{ driver: BrowserDriver } | { blocked: string }> {
  const executable = input.executable === undefined ? discoverChromium() : input.executable;
  if (executable === null) return { blocked: NO_CHROMIUM_PLAIN };

  const child: ChildProcess = spawn(
    executable,
    [
      `--user-data-dir=${input.profileDir}`,
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate',
      'about:blank',
    ],
    { stdio: 'ignore', detached: false },
  );
  const portFile = join(input.profileDir, 'DevToolsActivePort');
  let port: number | null = null;
  for (let attempt = 0; attempt < 100 && port === null; attempt++) {
    if (child.exitCode !== null) break;
    try {
      const [first] = readFileSync(portFile, 'utf8').split('\n');
      const parsed = Number(first);
      if (Number.isInteger(parsed) && parsed > 0) port = parsed;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  if (port === null) {
    child.kill();
    return {
      blocked:
        'Il browser non è partito (nessuna porta di controllo). Non insisto: controlla che Chrome/Chromium si apra a mano, poi riprova.',
    };
  }
  const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{
    type: string;
    webSocketDebuggerUrl?: string;
  }>;
  const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl !== undefined);
  if (page?.webSocketDebuggerUrl === undefined) {
    child.kill();
    return { blocked: 'Il browser è partito ma senza una pagina controllabile: mi fermo qui.' };
  }
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error('CDP socket error')), { once: true });
  });
  const cdp = new Cdp(socket);
  await cdp.call('Page.enable');
  await cdp.call('Runtime.enable');
  await cdp.call('DOM.enable');
  await cdp
    .call('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: input.downloadDir,
      eventsEnabled: true,
    })
    .catch(() =>
      cdp.call('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: input.downloadDir }),
    );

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
  const settle = async (): Promise<void> => {
    await new Promise((r) => setTimeout(r, 600));
  };
  const seenDownloads = new Set<string>(
    existsSync(input.downloadDir) ? readdirSync(input.downloadDir) : [],
  );

  const driver: BrowserDriver = {
    async navigate(url) {
      await cdp.call('Page.navigate', { url });
      await settle();
    },
    async snapshot() {
      return (await evaluate(SNAPSHOT_SCRIPT)) as PageSnapshot;
    },
    async click(ref) {
      const ok = await evaluate(
        `(() => { const el = document.querySelector('[data-muffin-ref="${ref}"]'); if (!el) return false; el.scrollIntoView({block:'center'}); el.click(); return true; })()`,
      );
      if (ok !== true) throw new Error(`element ${ref} not clickable`);
      await settle();
    },
    async type(ref, text) {
      const ok = await evaluate(
        `(() => { const el = document.querySelector('[data-muffin-ref="${ref}"]'); if (!el) return false; el.focus(); document.execCommand('selectAll', false); document.execCommand('insertText', false, ${JSON.stringify(text)}); el.dispatchEvent(new Event('input', {bubbles:true})); el.dispatchEvent(new Event('change', {bubbles:true})); return true; })()`,
      );
      if (ok !== true) throw new Error(`element ${ref} not typeable`);
      await settle();
    },
    async press(key) {
      await cdp.call('Input.dispatchKeyEvent', { type: 'keyDown', key });
      await cdp.call('Input.dispatchKeyEvent', { type: 'keyUp', key });
      await settle();
    },
    async upload(ref, filePath) {
      const doc = (await cdp.call('DOM.getDocument')) as { root: { nodeId: number } };
      const found = (await cdp.call('DOM.querySelector', {
        nodeId: doc.root.nodeId,
        selector: `[data-muffin-ref="${ref}"]`,
      })) as { nodeId: number };
      if (found.nodeId === 0) throw new Error(`element ${ref} not found for upload`);
      await cdp.call('DOM.setFileInputFiles', { nodeId: found.nodeId, files: [filePath] });
      await settle();
    },
    async downloads() {
      const out: Array<{ name: string; bytes: number }> = [];
      for (const name of readdirSync(input.downloadDir)) {
        if (seenDownloads.has(name) || name.endsWith('.crdownload')) continue;
        seenDownloads.add(name);
        out.push({ name, bytes: statSync(join(input.downloadDir, name)).size });
      }
      return out;
    },
    async currentUrl() {
      return String(await evaluate('location.href'));
    },
    async close() {
      socket.close();
      child.kill();
    },
  };
  return { driver };
}
