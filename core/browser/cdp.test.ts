import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  enrichSnapshot,
  launchChromium,
  minimalChromiumEnv,
  PopupGuard,
  popupDecision,
  probeChromium,
  type RawSnapshot,
  refActionScript,
  SNAPSHOT_SCRIPT,
} from './cdp.js';
import { assessBrowser } from './doctor.js';

function raw(partial: Partial<RawSnapshot>): RawSnapshot {
  return {
    url: 'https://example.com/',
    title: 't',
    text: '',
    elements: [],
    iframes: [],
    captcha: false,
    ...partial,
  };
}

describe('sensitive detection (blocker 4)', () => {
  it('catches OTP by autocomplete, naming, numeric shape and split boxes', () => {
    const snapshot = enrichSnapshot(
      raw({
        elements: [
          { ref: 'e1', tag: 'input', kind: 'text', label: 'Codice', autocomplete: 'one-time-code' },
          { ref: 'e2', tag: 'input', kind: 'text', label: 'OTP', name: 'otp_code' },
          {
            ref: 'e3',
            tag: 'input',
            kind: 'text',
            label: 'PIN',
            inputMode: 'numeric',
            maxLength: 6,
          },
          { ref: 'e4', tag: 'input', kind: 'text', label: 'Nome', name: 'nome' },
        ],
      }),
    );
    expect(snapshot.signals.otpField).toBe(true);
    expect(snapshot.elements.filter((e) => e.sensitive).map((e) => e.ref)).toEqual([
      'e1',
      'e2',
      'e3',
    ]);
    const split = enrichSnapshot(
      raw({
        elements: [1, 2, 3, 4, 5, 6].map((i) => ({
          ref: `e${i}`,
          tag: 'input',
          kind: 'text',
          label: '',
          inputMode: 'numeric',
          maxLength: 1,
        })),
      }),
    );
    expect(split.elements.every((e) => e.sensitive)).toBe(true);
  });

  it('catches toggled-visible password fields and the toggle itself', () => {
    const snapshot = enrichSnapshot(
      raw({
        elements: [
          // Owner clicked "show": type flipped to text, name still says it.
          { ref: 'e1', tag: 'input', kind: 'text', label: 'Password', name: 'password' },
          { ref: 'e2', tag: 'button', label: 'Mostra password' },
          { ref: 'e3', tag: 'button', label: 'Show password' },
          {
            ref: 'e4',
            tag: 'input',
            kind: 'password',
            label: 'x',
            autocomplete: 'current-password',
          },
        ],
      }),
    );
    expect(snapshot.signals.passwordField).toBe(true);
    expect(snapshot.elements.every((e) => e.sensitive)).toBe(true);
    expect(snapshot.elements.every((e) => e.label === 'campo sensibile (owner)')).toBe(true);
  });

  it('cross-origin login/payment/CAPTCHA frames raise handoff signals', () => {
    const login = enrichSnapshot(
      raw({ iframes: [{ src: 'https://accounts.google.com/o/oauth2/auth', title: '' }] }),
    );
    expect(login.signals.sensitiveFrame).toBe(true);
    expect(login.signals.passwordField).toBe(true);
    const payment = enrichSnapshot(
      raw({ iframes: [{ src: 'https://js.stripe.com/v3/elements-inner', title: 'payment' }] }),
    );
    expect(payment.signals.sensitiveFrame).toBe(true);
    const captcha = enrichSnapshot(
      raw({ iframes: [{ src: 'https://www.google.com/recaptcha/api2/anchor', title: '' }] }),
    );
    expect(captcha.signals.captcha).toBe(true);
    const benign = enrichSnapshot(
      raw({ iframes: [{ src: 'https://www.youtube.com/embed/x', title: 'video' }] }),
    );
    expect(benign.signals).toEqual({ passwordField: false, captcha: false });
  });

  it('snapshot script scans same-origin iframes and never reads values', () => {
    expect(SNAPSHOT_SCRIPT).toContain('contentDocument');
    expect(SNAPSHOT_SCRIPT).not.toContain('.value');
  });
});

describe('launch honesty (blocker 5)', () => {
  function fakeChild(behavior: 'hang' | 'error' | 'exit') {
    const child = new EventEmitter() as EventEmitter & {
      exitCode: number | null;
      kill: () => void;
      killed: boolean;
    };
    child.exitCode = behavior === 'exit' ? 1 : null;
    child.killed = false;
    child.kill = () => {
      child.killed = true;
    };
    if (behavior === 'error') {
      setTimeout(() => child.emit('error', new Error('spawn ENOENT')), 10);
    }
    return child;
  }

  it('deletes a stale DevToolsActivePort and times out honestly', async () => {
    const profileDir = mkdtempSync(join(tmpdir(), 'muffin-cdp-'));
    const downloadDir = mkdtempSync(join(tmpdir(), 'muffin-cdp-dl-'));
    writeFileSync(join(profileDir, 'DevToolsActivePort'), '12345\n/devtools/browser/stale');
    const child = fakeChild('hang');
    const result = await launchChromium({
      profileDir,
      downloadDir,
      executable: '/fake/chrome',
      // biome-ignore lint/suspicious/noExplicitAny: minimal child double
      spawnFn: (() => child) as any,
      launchTimeoutMs: 300,
    });
    expect('blocked' in result && result.blocked).toContain('tempo limite');
    expect(existsSync(join(profileDir, 'DevToolsActivePort'))).toBe(false);
    expect(child.killed).toBe(true);
  });

  it('spawn error and early exit are blocked with the reason', async () => {
    const profileDir = mkdtempSync(join(tmpdir(), 'muffin-cdp-'));
    const downloadDir = mkdtempSync(join(tmpdir(), 'muffin-cdp-dl-'));
    mkdirSync(profileDir, { recursive: true });
    const errored = await launchChromium({
      profileDir,
      downloadDir,
      executable: '/fake/chrome',
      // biome-ignore lint/suspicious/noExplicitAny: minimal child double
      spawnFn: (() => fakeChild('error')) as any,
      launchTimeoutMs: 2_000,
    });
    expect('blocked' in errored && errored.blocked).toContain('ENOENT');
    const exited = await launchChromium({
      profileDir,
      downloadDir,
      executable: '/fake/chrome',
      // biome-ignore lint/suspicious/noExplicitAny: minimal child double
      spawnFn: (() => fakeChild('exit')) as any,
      launchTimeoutMs: 2_000,
    });
    expect('blocked' in exited && exited.blocked).toContain('chiuso subito');
  });

  it('doctor is ready only with proof the executable runs', () => {
    expect(assessBrowser(null).state).toBe('needs-owner');
    expect(assessBrowser('/fake/chrome', () => ({ ok: false, detail: 'ENOENT' })).state).toBe(
      'needs-owner',
    );
    expect(
      assessBrowser('/fake/chrome', () => ({ ok: true, detail: 'Google Chrome 140' })).state,
    ).toBe('ready');
    const notBrowser = probeChromium('/fake/chrome', (() => ({
      status: 0,
      stdout: 'hello world',
      stderr: '',
    })) as never);
    expect(notBrowser.ok).toBe(false);
    const browser = probeChromium('/fake/chrome', (() => ({
      status: 0,
      stdout: 'Chromium 140.0',
      stderr: '',
    })) as never);
    expect(browser.ok).toBe(true);
  });

  it('chromium env is minimal: no agent secrets leak to the child', () => {
    const env = minimalChromiumEnv({
      PATH: '/usr/bin',
      DISPLAY: ':0',
      ANTHROPIC_API_KEY: 'segreto',
      OPENAI_API_KEY: 'segreto',
      TELEGRAM_TOKEN: 'segreto',
    });
    expect(env).toEqual({ PATH: '/usr/bin', DISPLAY: ':0' });
  });

  it('popup decision closes outside-guard targets, watches blank and allowed ones', () => {
    const guard = (url: string) => {
      try {
        const parsed = new URL(url);
        return parsed.protocol === 'https:' && parsed.hostname === 'example.com';
      } catch {
        return false;
      }
    };
    expect(popupDecision('https://evil.example/', guard)).toBe('close');
    // Inside the allowlist is not a final verdict: it stays watched so
    // a later redirect outside is caught on the target change.
    expect(popupDecision('https://example.com/pay', guard)).toBe('watch');
    expect(popupDecision('about:blank', guard)).toBe('watch');
    expect(popupDecision('https://evil.example/', null)).toBe('allow');
  });

  it('popup allowed inside then redirecting outside is closed; main page never is', () => {
    const guard = (url: string) => {
      try {
        const parsed = new URL(url);
        return parsed.protocol === 'https:' && parsed.hostname === 'example.com';
      } catch {
        return false;
      }
    };
    const watchdog = new PopupGuard('main-target');
    watchdog.setGuard(guard);
    // Opened inside the allowlist: watched, not grandfathered.
    expect(watchdog.handle({ targetId: 'pop', type: 'page', url: 'https://example.com/pay' })).toBe(
      'watch',
    );
    expect(watchdog.isWatched('pop')).toBe(true);
    // Redirect outside (targetInfoChanged): closed.
    expect(
      watchdog.handle({ targetId: 'pop', type: 'page', url: 'https://evil.example/phish' }),
    ).toBe('close');
    expect(watchdog.isWatched('pop')).toBe(false);
    // Blank popup that navigates outside: closed too.
    expect(watchdog.handle({ targetId: 'pop2', type: 'page', url: 'about:blank' })).toBe('watch');
    expect(watchdog.handle({ targetId: 'pop2', type: 'page', url: 'https://evil.example/' })).toBe(
      'close',
    );
    // The driven main page landing outside is the session's pause, not
    // a popup close: the owner navigates back in that window.
    expect(
      watchdog.handle({ targetId: 'main-target', type: 'page', url: 'https://evil.example/' }),
    ).toBe('ignore');
    // Owner holds the window (guard off): popups roam unwatched...
    watchdog.setGuard(null);
    expect(watchdog.handle({ targetId: 'pop3', type: 'page', url: 'https://evil.example/' })).toBe(
      'allow',
    );
    // ...but reinstalling the guard re-judges existing targets.
    watchdog.setGuard(guard);
    expect(watchdog.handle({ targetId: 'pop3', type: 'page', url: 'https://evil.example/' })).toBe(
      'close',
    );
    expect(watchdog.handle({ targetId: 'pop4', type: 'page', url: 'https://example.com/ok' })).toBe(
      'watch',
    );
  });
});

describe('ref forgery (planted data-muffin-ref)', () => {
  // Minimal DOM double that executes the real in-page scripts: the
  // claim is about what the scripts do to a hostile page, so the test
  // runs them, not a TS mirror of them.
  type FakeEl = {
    tagName: string;
    attrs: Map<string, string>;
    name: string;
    id: string;
    placeholder: string;
    innerText: string;
    maxLength: number;
    rect: { width: number; height: number };
    style: { display: string; visibility: string; opacity: string };
    clicked: boolean;
    focused: boolean;
    getAttribute: (k: string) => string | null;
    setAttribute: (k: string, v: string) => void;
    removeAttribute: (k: string) => void;
    getBoundingClientRect: () => { width: number; height: number };
    scrollIntoView: () => void;
    click: () => void;
    focus: () => void;
    dispatchEvent: () => boolean;
  };

  function fakePage(specs: Array<Record<string, unknown>>) {
    const elements: FakeEl[] = [];
    const execLog: Array<{ cmd: string; text?: string; target: FakeEl | null }> = [];
    const doc = {
      title: 'pagina',
      body: { innerText: 'contenuto' },
      documentElement: { innerHTML: '<html></html>' },
      activeElement: null as FakeEl | null,
      execCommand: (cmd: string, _ui: boolean, text?: string) => {
        execLog.push({ cmd, ...(text === undefined ? {} : { text }), target: doc.activeElement });
        return true;
      },
      querySelectorAll: (selector: string): FakeEl[] => {
        if (selector === '[data-muffin-ref]')
          return elements.filter((el) => el.attrs.has('data-muffin-ref'));
        if (selector === 'iframe') return elements.filter((el) => el.tagName === 'IFRAME');
        if (selector === 'input') return elements.filter((el) => el.tagName === 'INPUT');
        // The collect selector.
        return elements.filter(
          (el) =>
            (el.tagName === 'A' && el.attrs.has('href')) ||
            ['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName) ||
            el.attrs.get('role') === 'button' ||
            el.attrs.get('role') === 'link' ||
            el.attrs.get('contenteditable') === 'true',
        );
      },
    };
    for (const spec of specs) {
      const el: FakeEl = {
        tagName: String(spec.tag).toUpperCase(),
        attrs: new Map(Object.entries((spec.attrs as Record<string, string>) ?? {})),
        name: String(spec.name ?? ''),
        id: String(spec.id ?? ''),
        placeholder: String(spec.placeholder ?? ''),
        innerText: String(spec.innerText ?? ''),
        maxLength: typeof spec.maxLength === 'number' ? spec.maxLength : -1,
        rect: spec.hidden === true ? { width: 0, height: 0 } : { width: 100, height: 20 },
        style: {
          display: spec.hidden === true ? 'none' : 'block',
          visibility: 'visible',
          opacity: '1',
        },
        clicked: false,
        focused: false,
        getAttribute: (k) => el.attrs.get(k) ?? null,
        setAttribute: (k, v) => void el.attrs.set(k, v),
        removeAttribute: (k) => void el.attrs.delete(k),
        getBoundingClientRect: () => el.rect,
        scrollIntoView: () => {},
        click: () => {
          el.clicked = true;
        },
        focus: () => {
          el.focused = true;
          doc.activeElement = el;
        },
        dispatchEvent: () => true,
      };
      elements.push(el);
    }
    const run = (script: string): unknown => {
      class FakeEvent {
        constructor(readonly type: string) {}
      }
      const fn = new Function(
        'document',
        'location',
        'getComputedStyle',
        'Event',
        `return (${script})`,
      );
      return fn(doc, { href: 'https://example.com/' }, (el: FakeEl) => el.style, FakeEvent);
    };
    return { elements, execLog, run };
  }

  it('snapshot strips a planted hidden ref; type lands only on the real element', () => {
    const page = fakePage([
      // Planted first in DOM order, hidden password, forged ref e2:
      // exactly what a naive querySelector('[data-muffin-ref="e2"]')
      // would have typed the secret into.
      {
        tag: 'input',
        hidden: true,
        attrs: { type: 'password', 'data-muffin-ref': 'e2' },
        name: 'password',
      },
      { tag: 'button', innerText: 'Continua' },
      { tag: 'input', attrs: { type: 'text' }, name: 'nome', placeholder: 'Nome' },
    ]);
    const [planted, button, textInput] = page.elements as [FakeEl, FakeEl, FakeEl];
    const snapshot = page.run(SNAPSHOT_SCRIPT) as RawSnapshot;
    expect(planted.getAttribute('data-muffin-ref')).toBeNull();
    expect(snapshot.elements.map((e) => e.ref)).toEqual(['e1', 'e2']);
    expect(button.getAttribute('data-muffin-ref')).toBe('e1');
    expect(textInput.getAttribute('data-muffin-ref')).toBe('e2');

    expect(page.run(refActionScript('e2', 'type', 'Giusto'))).toBe('ok');
    expect(page.execLog.filter((e) => e.cmd === 'insertText')).toEqual([
      { cmd: 'insertText', text: 'Giusto', target: textInput },
    ]);
    expect(planted.focused).toBe(false);
    expect(planted.clicked).toBe(false);
  });

  it('a ref re-planted after the snapshot is ambiguous and never acted on', () => {
    const page = fakePage([
      { tag: 'input', hidden: true, attrs: { type: 'password' }, name: 'password' },
      { tag: 'input', attrs: { type: 'text' }, name: 'nome' },
    ]);
    const [planted, textInput] = page.elements as [FakeEl, FakeEl];
    page.run(SNAPSHOT_SCRIPT);
    expect(textInput.getAttribute('data-muffin-ref')).toBe('e1');
    // Page script races the action and duplicates the ref onto the
    // hidden password field.
    planted.setAttribute('data-muffin-ref', 'e1');
    expect(page.run(refActionScript('e1', 'type', 'segreto'))).toBe('ambiguous');
    expect(page.run(refActionScript('e1', 'click'))).toBe('ambiguous');
    expect(page.execLog).toEqual([]);
    expect(planted.focused).toBe(false);
    expect(planted.clicked).toBe(false);
    expect(textInput.focused).toBe(false);
  });

  it('sole hidden or sensitive ref targets are refused in-page, never acted on', () => {
    const page = fakePage([
      {
        tag: 'input',
        hidden: true,
        attrs: { type: 'password', 'data-muffin-ref': 'e9' },
        name: 'password',
      },
      { tag: 'input', attrs: { type: 'password', 'data-muffin-ref': 'e10' }, name: 'password' },
      { tag: 'button', attrs: { 'data-muffin-ref': 'e11' }, innerText: 'Mostra password' },
      {
        tag: 'input',
        attrs: { type: 'text', 'data-muffin-ref': 'e12' },
        name: 'codice',
        placeholder: 'Codice OTP',
      },
      { tag: 'input', attrs: { type: 'file', 'data-muffin-ref': 'e13' }, name: 'allegato' },
    ]);
    const [hidden, password, toggle, otp, file] = page.elements as [
      FakeEl,
      FakeEl,
      FakeEl,
      FakeEl,
      FakeEl,
    ];
    expect(page.run(refActionScript('e9', 'click'))).toBe('hidden');
    expect(page.run(refActionScript('e9', 'type', 'segreto'))).toBe('hidden');
    expect(page.run(refActionScript('e10', 'type', 'segreto'))).toBe('sensitive');
    expect(page.run(refActionScript('e11', 'click'))).toBe('sensitive');
    expect(page.run(refActionScript('e12', 'type', '123456'))).toBe('sensitive');
    expect(page.run(refActionScript('e13', 'type', 'x'))).toBe('wrong-kind');
    expect(page.run(refActionScript('e13', 'upload'))).toBe('ok');
    expect(page.run(refActionScript('e99', 'click'))).toBe('not-found');
    for (const el of [hidden, password, toggle, otp, file]) {
      expect(el.clicked).toBe(false);
      expect(el.focused).toBe(false);
    }
    expect(page.execLog).toEqual([]);
  });
});
