import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  enrichSnapshot,
  launchChromium,
  minimalChromiumEnv,
  popupDecision,
  probeChromium,
  type RawSnapshot,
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

  it('popup decision closes outside-guard targets, watches blank ones', () => {
    const guard = (url: string) => {
      try {
        const parsed = new URL(url);
        return parsed.protocol === 'https:' && parsed.hostname === 'example.com';
      } catch {
        return false;
      }
    };
    expect(popupDecision('https://evil.example/', guard)).toBe('close');
    expect(popupDecision('https://example.com/pay', guard)).toBe('allow');
    expect(popupDecision('about:blank', guard)).toBe('watch');
    expect(popupDecision('https://evil.example/', null)).toBe('allow');
  });
});
