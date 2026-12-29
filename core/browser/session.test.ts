import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { discoverChromium, NO_CHROMIUM_PLAIN } from './cdp.js';
import { type BrowserDriver, BrowserSessions, hostAllowed, type PageSnapshot } from './session.js';

function fakeDriver(pages: Record<string, Partial<PageSnapshot>>) {
  let url = 'about:blank';
  const typed: Array<{ ref: string; text: string }> = [];
  const driver: BrowserDriver = {
    async navigate(next) {
      url = next;
    },
    async snapshot() {
      const page = pages[url] ?? {};
      return {
        url,
        title: page.title ?? 'pagina',
        text: page.text ?? 'contenuto',
        elements: page.elements ?? [
          { ref: 'e1', tag: 'button', label: 'Continua' },
          { ref: 'e2', tag: 'input', kind: 'text', label: 'Nome' },
        ],
        signals: page.signals ?? { passwordField: false, captcha: false },
      };
    },
    async click() {
      url = pages[url]?.text === 'vai-altrove' ? 'https://evil.example/phish' : url;
    },
    async type(ref, text) {
      typed.push({ ref, text });
    },
    async press() {},
    async upload() {},
    async downloads() {
      return [];
    },
    async currentUrl() {
      return url;
    },
    async close() {},
  };
  return { driver, typed, setUrl: (u: string) => (url = u) };
}

function sessions(driver: BrowserDriver, statuses: string[] = []) {
  const home = mkdtempSync(join(tmpdir(), 'muffin-browser-'));
  return {
    home,
    manager: new BrowserSessions({
      home,
      launch: async () => ({ driver }),
      onStatus: (s) => statuses.push(s.plain),
    }),
  };
}

describe('allowlist', () => {
  it('covers declared domain and subdomains, nothing else', () => {
    expect(hostAllowed('accounts.google.com', ['google.com'])).toBe(true);
    expect(hostAllowed('google.com.evil.example', ['google.com'])).toBe(false);
    expect(hostAllowed('notgoogle.com', ['google.com'])).toBe(false);
  });
});

describe('interactive browser session', () => {
  it('opens, acts, receipts without typed text or query secrets', async () => {
    const { driver, typed } = fakeDriver({});
    const statuses: string[] = [];
    const { home, manager } = sessions(driver, statuses);
    const opened = await manager.open({
      task: 'compila il form',
      url: 'https://example.com/form?token=segreto',
      allowedDomains: ['example.com'],
    });
    expect(opened.ok).toBe(true);
    const typedResult = await manager.act({ kind: 'type', ref: 'e2', text: 'Giusto' });
    expect(typedResult.ok).toBe(true);
    expect(typed).toEqual([{ ref: 'e2', text: 'Giusto' }]);
    const receipts = readFileSync(join(home, 'browser', 'receipts.jsonl'), 'utf8');
    expect(receipts).not.toContain('Giusto');
    expect(receipts).not.toContain('segreto');
    expect(statuses.length).toBeGreaterThan(1);
  });

  it('refuses navigation outside the task allowlist', async () => {
    const { driver } = fakeDriver({});
    const { manager } = sessions(driver);
    await manager.open({ task: 't', url: 'https://example.com/', allowedDomains: ['example.com'] });
    const result = await manager.act({ kind: 'navigate', url: 'https://evil.example/' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.plain).toContain('Fuori dai domini');
  });

  it('pauses and notifies when a click lands outside the allowlist', async () => {
    const { driver } = fakeDriver({ 'https://example.com/': { text: 'vai-altrove' } });
    const statuses: string[] = [];
    const { manager } = sessions(driver, statuses);
    await manager.open({ task: 't', url: 'https://example.com/', allowedDomains: ['example.com'] });
    const result = await manager.act({ kind: 'click', ref: 'e1' });
    expect(result.ok).toBe(false);
    expect(manager.status().state).toBe('paused');
    expect(statuses.join(' ')).toContain('fuori dai domini');
  });

  it('hands login/CAPTCHA to the owner and blocks actions until /browser vai', async () => {
    const { driver } = fakeDriver({
      'https://example.com/login': {
        elements: [
          { ref: 'e1', tag: 'input', kind: 'password', label: 'Password', sensitive: true },
        ],
        signals: { passwordField: true, captcha: false },
      },
    });
    const { manager } = sessions(driver);
    const opened = await manager.open({
      task: 'login',
      url: 'https://example.com/login',
      allowedDomains: ['example.com'],
    });
    expect(opened.ok).toBe(true);
    expect(manager.status().state).toBe('waiting-owner');
    const blocked = await manager.act({ kind: 'type', ref: 'e1', text: 'mai' });
    expect(blocked.ok).toBe(false);
    await manager.control('vai');
    const stillSensitive = await manager.act({ kind: 'type', ref: 'e1', text: 'mai' });
    expect(stillSensitive.ok).toBe(false);
    expect(manager.status().state).toBe('waiting-owner');
  });

  it('pause / take-control / stop are owner-deterministic', async () => {
    const { driver } = fakeDriver({});
    const { manager } = sessions(driver);
    await manager.open({ task: 't', url: 'https://example.com/', allowedDomains: ['example.com'] });
    await manager.control('pausa');
    expect((await manager.act({ kind: 'snapshot' })).ok).toBe(false);
    await manager.control('controllo');
    expect(manager.status().state).toBe('owner-control');
    await manager.control('vai');
    expect((await manager.act({ kind: 'snapshot' })).ok).toBe(true);
    const stopped = await manager.control('stop');
    expect(stopped.state).toBe('stopped');
  });

  it('driver failure checkpoints and resume relaunches at last URL', async () => {
    const { driver } = fakeDriver({});
    let launches = 0;
    const home = mkdtempSync(join(tmpdir(), 'muffin-browser-'));
    const manager = new BrowserSessions({
      home,
      launch: async () => {
        launches += 1;
        return { driver };
      },
    });
    await manager.open({
      task: 't',
      url: 'https://example.com/a',
      allowedDomains: ['example.com'],
    });
    driver.click = async () => {
      throw new Error('browser morto');
    };
    const failed = await manager.act({ kind: 'click', ref: 'e1' });
    expect(failed.ok).toBe(false);
    expect(manager.status().state).toBe('failed');
    const resumed = await manager.control('riprendi');
    expect(resumed.state).toBe('running');
    expect(launches).toBe(2);
  });

  it('no Chromium: honest block, no silent download', async () => {
    const home = mkdtempSync(join(tmpdir(), 'muffin-browser-'));
    const manager = new BrowserSessions({
      home,
      launch: async () => ({ blocked: NO_CHROMIUM_PLAIN }),
    });
    const result = await manager.open({
      task: 't',
      url: 'https://example.com/',
      allowedDomains: ['example.com'],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.plain).toContain('non scarico niente');
    expect(discoverChromium({}, 'linux', () => false)).toBeNull();
    expect(discoverChromium({ MUFFIN_CHROMIUM_PATH: '/opt/chrome' }, 'linux', () => true)).toBe(
      '/opt/chrome',
    );
  });
});
