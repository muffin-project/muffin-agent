import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { discoverChromium, NO_CHROMIUM_PLAIN } from './cdp.js';
import {
  type BrowserDriver,
  BrowserSessions,
  browserOpenBinding,
  browserUrl,
  hostAllowed,
  normalizeDomains,
  type PageSnapshot,
  sanitizeDownloadName,
} from './session.js';

function fakeDriver(pages: Record<string, Partial<PageSnapshot>> = {}) {
  let url = 'about:blank';
  const typed: Array<{ ref: string; text: string }> = [];
  const clicks: string[] = [];
  const guards: Array<((u: string) => boolean) | null> = [];
  let closed = false;
  let downloadList: Array<{ name: string; bytes: number }> = [];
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
    async click(ref) {
      clicks.push(ref);
      if (pages[url]?.text === 'vai-altrove') url = 'https://evil.example/phish?token=segreto';
    },
    async type(ref, text) {
      typed.push({ ref, text });
    },
    async press() {},
    async upload() {},
    async downloads() {
      const out = downloadList;
      downloadList = [];
      return out;
    },
    async currentUrl() {
      return url;
    },
    async close() {
      closed = true;
    },
    async setGuard(guard) {
      guards.push(guard);
    },
  };
  return {
    driver,
    typed,
    clicks,
    guards,
    setUrl: (u: string) => (url = u),
    getUrl: () => url,
    isClosed: () => closed,
    setDownloads: (d: Array<{ name: string; bytes: number }>) => (downloadList = d),
  };
}

function sessions(driver: BrowserDriver, statuses: string[] = []) {
  const home = mkdtempSync(join(tmpdir(), 'muffin-browser-'));
  let launches = 0;
  const manager = new BrowserSessions({
    home,
    launch: async () => {
      launches += 1;
      return { driver };
    },
    onStatus: (s) => statuses.push(s.plain),
  });
  return { home, manager, launches: () => launches };
}

function writeCheckpoint(home: string, checkpoint: Record<string, unknown>): void {
  mkdirSync(join(home, 'browser'), { recursive: true });
  writeFileSync(join(home, 'browser', 'session.json'), JSON.stringify(checkpoint));
}

const baseCheckpoint = {
  sessionId: 's1',
  task: 't',
  allowedDomains: ['example.com', '*.example.com'],
  profile: 'default',
  state: 'paused',
  lastUrl: 'https://example.com/form?token=segreto#frag',
  step: 3,
  updatedAt: '2026-12-29T00:00:00.000Z',
};

describe('allowlist and URL policy (blocker 1)', () => {
  it('reuses egress matching: declared domain covers one subdomain label only', () => {
    const patterns = normalizeDomains(['google.com']);
    expect(patterns).toEqual(['*.google.com', 'google.com']);
    expect(hostAllowed('accounts.google.com', patterns ?? [])).toBe(true);
    expect(hostAllowed('deep.accounts.google.com', patterns ?? [])).toBe(false);
    expect(hostAllowed('google.com.evil.example', patterns ?? [])).toBe(false);
    expect(hostAllowed('notgoogle.com', patterns ?? [])).toBe(false);
    expect(normalizeDomains(['*.example.com'])).toEqual(['*.example.com']);
    expect(normalizeDomains(['EXAMPLE.com.', 'example.com'])).toEqual([
      '*.example.com',
      'example.com',
    ]);
  });

  it('refuses http, IP literals, loopback, localhost and bad ports anywhere', () => {
    for (const url of [
      'http://example.com/',
      'https://127.0.0.1/admin',
      'https://10.0.0.5/',
      'https://192.168.1.1/',
      'https://169.254.169.254/latest/meta-data/',
      'https://[::1]/',
      'https://[::ffff:127.0.0.1]/',
      'https://localhost:8443/',
      'https://example.com:8443/',
      'https://user:pass@example.com/',
      'https://8.8.8.8/',
    ]) {
      expect(browserUrl(url), url).toBeNull();
    }
    for (const domains of [
      ['example.com', '127.0.0.1'],
      ['localhost'],
      ['http://example.com'],
      ['example.com', 'evil'],
      [],
    ]) {
      expect(normalizeDomains(domains), domains.join(',')).toBeNull();
    }
    expect(browserUrl('https://example.com/a?token=x#y')?.stripped).toBe('https://example.com/a');
  });

  it('approval binding covers the whole normalized list, host and profile', () => {
    const a = browserOpenBinding({
      url: 'https://example.com/',
      allowedDomains: ['example.com'],
    });
    const changed = browserOpenBinding({
      url: 'https://example.com/',
      allowedDomains: ['example.com', 'evil.example'],
    });
    const sameNormalized = browserOpenBinding({
      url: 'https://www.example.com/other?x=1',
      allowedDomains: ['EXAMPLE.com.'],
    });
    expect(a).not.toBeNull();
    expect(changed?.binding).not.toBe(a?.binding);
    // Same normalized list + same profile: host differs, so binding differs.
    expect(sameNormalized?.binding).not.toBe(a?.binding);
    expect(a?.context).toContain('*.example.com');
    expect(a?.context).toContain('example.com');
    expect(
      browserOpenBinding({ url: 'https://evil.example/', allowedDomains: ['example.com'] }),
    ).toBeNull();
  });
});

describe('interactive browser session', () => {
  it('opens, acts, receipts/status/checkpoint carry host only, no query secret', async () => {
    const fake = fakeDriver();
    const statuses: string[] = [];
    const { home, manager } = sessions(fake.driver, statuses);
    const opened = await manager.open({
      task: 'compila il form',
      url: 'https://example.com/form?token=segreto',
      allowedDomains: ['example.com'],
    });
    expect(opened.ok).toBe(true);
    if (opened.ok) expect(opened.snapshot.url).toBe('https://example.com/form');
    const typedResult = await manager.act({ kind: 'type', ref: 'e2', text: 'Giusto' });
    expect(typedResult.ok).toBe(true);
    expect(fake.typed).toEqual([{ ref: 'e2', text: 'Giusto' }]);
    const receipts = readFileSync(join(home, 'browser', 'receipts.jsonl'), 'utf8');
    const checkpoint = readFileSync(join(home, 'browser', 'session.json'), 'utf8');
    for (const blob of [receipts, checkpoint, statuses.join(' '), manager.status().plain]) {
      expect(blob).not.toContain('segreto');
      expect(blob).not.toContain('token=');
    }
    // Receipts/status: host only, no path. Checkpoint keeps the path
    // (resume target) but never the query.
    for (const blob of [receipts, statuses.join(' '), manager.status().plain]) {
      expect(blob).not.toContain('/form');
    }
    expect(checkpoint).toContain('https://example.com/form');
    expect(receipts).toContain('"host":"example.com"');
    expect(statuses.length).toBeGreaterThan(1);
    // Guard installed while running, refusing outside URLs.
    const guard = fake.guards.at(-1);
    expect(guard?.('https://example.com/x')).toBe(true);
    expect(guard?.('https://evil.example/')).toBe(false);
    expect(guard?.('http://example.com/')).toBe(false);
  });

  it('refuses navigation outside the task allowlist and to http/private', async () => {
    const fake = fakeDriver();
    const { manager } = sessions(fake.driver);
    await manager.open({ task: 't', url: 'https://example.com/', allowedDomains: ['example.com'] });
    for (const url of ['https://evil.example/', 'http://example.com/', 'https://127.0.0.1/']) {
      const result = await manager.act({ kind: 'navigate', url });
      expect(result.ok, url).toBe(false);
    }
    expect(fake.getUrl()).toBe('https://example.com/');
  });

  it('pre-action host check: no type/click/snapshot/press on an evil current page', async () => {
    const fake = fakeDriver();
    const { manager } = sessions(fake.driver);
    await manager.open({ task: 't', url: 'https://example.com/', allowedDomains: ['example.com'] });
    fake.setUrl('https://evil.example/phish');
    for (const action of [
      { kind: 'type', ref: 'e2', text: 'segreto' },
      { kind: 'click', ref: 'e1' },
      { kind: 'snapshot' },
      { kind: 'press', key: 'Enter' },
      { kind: 'navigate', url: 'https://example.com/' },
    ] as const) {
      const result = await manager.act(action);
      expect(result.ok, action.kind).toBe(false);
      expect(manager.status().state).toBe('paused');
      // Owner vai from outside does not resume.
      const vai = await manager.control('vai');
      expect(vai.state).toBe('paused');
      expect(vai.plain).toContain('fuori dai domini');
    }
    expect(fake.typed).toEqual([]);
    expect(fake.clicks).toEqual([]);
    // Owner navigates back inside in the window: now vai resumes.
    fake.setUrl('https://example.com/');
    expect((await manager.control('vai')).state).toBe('running');
    expect((await manager.act({ kind: 'snapshot' })).ok).toBe(true);
  });

  it('pauses and notifies when a click lands outside the allowlist', async () => {
    const fake = fakeDriver({ 'https://example.com/': { text: 'vai-altrove' } });
    const statuses: string[] = [];
    const { manager } = sessions(fake.driver, statuses);
    await manager.open({ task: 't', url: 'https://example.com/', allowedDomains: ['example.com'] });
    const result = await manager.act({ kind: 'click', ref: 'e1' });
    expect(result.ok).toBe(false);
    expect(manager.status().state).toBe('paused');
    expect(statuses.join(' ')).toContain('fuori dai domini');
    expect(statuses.join(' ')).not.toContain('segreto');
  });

  it('hands login/CAPTCHA/OTP to the owner and blocks mutations until /browser vai', async () => {
    const fake = fakeDriver({
      'https://example.com/login': {
        elements: [
          { ref: 'e1', tag: 'input', kind: 'password', label: 'campo sensibile', sensitive: true },
          { ref: 'e2', tag: 'button', label: 'Entra' },
        ],
        signals: { passwordField: true, captcha: false },
      },
    });
    const { manager } = sessions(fake.driver);
    const opened = await manager.open({
      task: 'login',
      url: 'https://example.com/login',
      allowedDomains: ['example.com'],
    });
    expect(opened.ok).toBe(true);
    expect(manager.status().state).toBe('waiting-owner');
    expect((await manager.act({ kind: 'type', ref: 'e1', text: 'mai' })).ok).toBe(false);
    expect((await manager.act({ kind: 'done' })).ok).toBe(false);
    await manager.control('vai');
    // Still a login page: mutation hands back to the owner, nothing typed.
    expect((await manager.act({ kind: 'click', ref: 'e2' })).ok).toBe(false);
    expect(manager.status().state).toBe('waiting-owner');
    expect(fake.typed).toEqual([]);
    expect(fake.clicks).toEqual([]);
  });

  it('pause / take-control / stop are owner-deterministic; done obeys pause', async () => {
    const fake = fakeDriver();
    const { manager } = sessions(fake.driver);
    await manager.open({ task: 't', url: 'https://example.com/', allowedDomains: ['example.com'] });
    await manager.control('pausa');
    expect((await manager.act({ kind: 'snapshot' })).ok).toBe(false);
    expect((await manager.act({ kind: 'done' })).ok).toBe(false);
    expect(manager.status().state).toBe('paused');
    await manager.control('controllo');
    expect(manager.status().state).toBe('owner-control');
    expect((await manager.act({ kind: 'done' })).ok).toBe(false);
    await manager.control('vai');
    expect((await manager.act({ kind: 'snapshot' })).ok).toBe(true);
    const stopped = await manager.control('stop');
    expect(stopped.state).toBe('stopped');
    expect(fake.isClosed()).toBe(true);
  });

  it('refused open never disturbs a non-terminal session or leaks its driver', async () => {
    const fake = fakeDriver();
    const { manager, launches } = sessions(fake.driver);
    await manager.open({ task: 't', url: 'https://example.com/', allowedDomains: ['example.com'] });
    await manager.control('pausa');
    const refused = await manager.open({
      task: 'altro',
      url: 'https://other.example/',
      allowedDomains: ['other.example'],
    });
    expect(refused.ok).toBe(false);
    expect(refused.ok === false && refused.state).toBe('paused');
    expect(launches()).toBe(1);
    expect(fake.isClosed()).toBe(false);
    // Invalid open also leaves it alone.
    const invalid = await manager.open({
      task: 'x',
      url: 'http://example.com/',
      allowedDomains: ['example.com'],
    });
    expect(invalid.ok).toBe(false);
    expect(manager.status().state).toBe('paused');
    // Session still usable after vai.
    await manager.control('vai');
    expect((await manager.act({ kind: 'snapshot' })).ok).toBe(true);
  });

  it('driver failure is possibly-done: resume waits for owner, never redoes', async () => {
    const fake = fakeDriver();
    const { home, manager, launches } = sessions(fake.driver);
    await manager.open({
      task: 't',
      url: 'https://example.com/a',
      allowedDomains: ['example.com'],
    });
    fake.driver.click = async () => {
      throw new Error('browser morto https://example.com/a?token=segreto');
    };
    const failed = await manager.act({ kind: 'click', ref: 'e1' });
    expect(failed.ok).toBe(false);
    expect(manager.status().state).toBe('failed');
    const checkpoint = readFileSync(join(home, 'browser', 'session.json'), 'utf8');
    expect(checkpoint).toContain('"pending"');
    expect(checkpoint).not.toContain('segreto');
    const resumed = await manager.control('riprendi');
    expect(resumed.state).toBe('waiting-owner');
    expect(resumed.plain).toContain('potrebbe essere già avvenuta');
    expect(launches()).toBe(2);
    // Owner confirms: running, but snapshot before any mutation.
    expect((await manager.control('vai')).state).toBe('running');
    expect((await manager.act({ kind: 'click', ref: 'e1' })).ok).toBe(false);
    expect((await manager.act({ kind: 'snapshot' })).ok).toBe(true);
  });

  it('done is refused while a pending action exists, in any state; only owner vai/stop closes it', async () => {
    const fake = fakeDriver();
    const { home, manager } = sessions(fake.driver);
    await manager.open({
      task: 't',
      url: 'https://example.com/a',
      allowedDomains: ['example.com'],
    });
    fake.driver.click = async () => {
      throw new Error('browser morto');
    };
    expect((await manager.act({ kind: 'click', ref: 'e1' })).ok).toBe(false);
    expect(manager.status().state).toBe('failed');
    const checkpointPath = join(home, 'browser', 'session.json');
    const before = readFileSync(checkpointPath, 'utf8');
    expect(before).toContain('"pending"');
    // failed + pending: the model's done must not erase the uncertainty.
    const refused = await manager.act({ kind: 'done' });
    expect(refused.ok).toBe(false);
    expect(refused.ok === false && refused.state).toBe('failed');
    expect(refused.ok === false && refused.plain).toContain('potrebbe essere già avvenuta');
    expect(readFileSync(checkpointPath, 'utf8')).toContain('"pending"');
    expect(JSON.parse(readFileSync(checkpointPath, 'utf8')).pending).toEqual(
      JSON.parse(before).pending,
    );
    expect(fake.isClosed()).toBe(false);
    // waiting-owner + pending (after resume): still refused.
    expect((await manager.control('riprendi')).state).toBe('waiting-owner');
    expect((await manager.act({ kind: 'done' })).ok).toBe(false);
    expect(readFileSync(checkpointPath, 'utf8')).toContain('"pending"');
    // Owner vai after checking is what closes possibly-done.
    expect((await manager.control('vai')).state).toBe('running');
    expect(readFileSync(checkpointPath, 'utf8')).not.toContain('"pending"');
    expect((await manager.act({ kind: 'snapshot' })).ok).toBe(true);
    expect((await manager.act({ kind: 'done' })).ok).toBe(true);
  });

  it('open refuses a saved non-terminal checkpoint on disk, file intact, approval notice informed', async () => {
    const fake = fakeDriver();
    const home = mkdtempSync(join(tmpdir(), 'muffin-browser-'));
    writeCheckpoint(home, {
      ...baseCheckpoint,
      state: 'failed',
      pending: { kind: 'click', step: 4, at: '2026-12-29T00:00:00.000Z' },
    });
    const checkpointPath = join(home, 'browser', 'session.json');
    const before = readFileSync(checkpointPath, 'utf8');
    let launches = 0;
    const manager = new BrowserSessions({
      home,
      launch: async () => {
        launches += 1;
        return { driver: fake.driver };
      },
    });
    // The approval context is informed before the owner decides.
    const notice = manager.openNotice();
    expect(notice).toContain('già una sessione browser non chiusa');
    expect(notice).toContain('example.com');
    expect(notice).toContain('failed');
    expect(notice).toContain('forse già avvenuta');
    expect(notice).not.toContain('segreto');
    const refused = await manager.open({
      task: 'nuovo task',
      url: 'https://other.example/',
      allowedDomains: ['other.example'],
    });
    expect(refused.ok).toBe(false);
    expect(refused.ok === false && refused.state).toBe('failed');
    expect(refused.ok === false && refused.plain).toContain('checkpoint resta intatto');
    expect(launches).toBe(0);
    expect(readFileSync(checkpointPath, 'utf8')).toBe(before);
    // Owner stop is the way out; then a fresh open works.
    expect((await manager.control('stop')).state).toBe('stopped');
    expect(manager.openNotice()).toBeNull();
    const opened = await manager.open({
      task: 'nuovo task',
      url: 'https://example.com/',
      allowedDomains: ['example.com'],
    });
    expect(opened.ok).toBe(true);
  });

  it('resume respects the saved state and re-sanitizes the profile', async () => {
    const fake = fakeDriver();
    const home = mkdtempSync(join(tmpdir(), 'muffin-browser-'));
    writeCheckpoint(home, { ...baseCheckpoint, profile: '../../fuori', state: 'paused' });
    const launchedDirs: string[] = [];
    const manager = new BrowserSessions({
      home,
      launch: async ({ profileDir }) => {
        launchedDirs.push(profileDir);
        return { driver: fake.driver };
      },
    });
    const resumed = await manager.resume();
    expect(resumed.state).toBe('paused');
    expect(fake.getUrl()).toBe('about:blank');
    expect(launchedDirs[0]).toBe(join(home, 'browser', 'profiles', 'fuori'));
    expect(resumed.plain).not.toContain('segreto');
    // vai enters the stripped checkpoint URL.
    expect((await manager.control('vai')).state).toBe('running');
    expect(fake.getUrl()).toBe('https://example.com/form');
  });

  it('invalid checkpoint resumes nothing; atomic persist leaves no temp files', async () => {
    const fake = fakeDriver();
    const home = mkdtempSync(join(tmpdir(), 'muffin-browser-'));
    writeCheckpoint(home, { ...baseCheckpoint, allowedDomains: ['127.0.0.1'] });
    const manager = new BrowserSessions({ home, launch: async () => ({ driver: fake.driver }) });
    expect((await manager.resume()).state).toBe('failed');
    expect(manager.status().plain).toContain('non valido');
    writeCheckpoint(home, { garbage: true });
    expect((await manager.resume()).state).toBe('failed');

    const ok = sessions(fake.driver);
    await ok.manager.open({
      task: 't',
      url: 'https://example.com/',
      allowedDomains: ['example.com'],
    });
    const files = readFileSync(join(ok.home, 'browser', 'session.json'), 'utf8');
    expect(JSON.parse(files).state).toBe('running');
    expect(existsSync(join(ok.home, 'browser', 'uploads'))).toBe(true);
  });

  it('downloads are sanitized; press refuses character keys', async () => {
    const fake = fakeDriver();
    const { manager } = sessions(fake.driver);
    await manager.open({ task: 't', url: 'https://example.com/', allowedDomains: ['example.com'] });
    fake.setDownloads([{ name: '../../etc/passwd\u0007', bytes: 10 }]);
    const result = await manager.act({ kind: 'snapshot' });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.downloads).toEqual([{ name: 'passwd', bytes: 10 }]);
    expect(sanitizeDownloadName('..\\..\\evil.txt')).toBe('evil.txt');
    expect((await manager.act({ kind: 'press', key: 'a' })).ok).toBe(false);
    expect((await manager.act({ kind: 'press', key: 'Enter' })).ok).toBe(true);
  });

  it('act and control are serialized: pause cannot interleave mid-action', async () => {
    const fake = fakeDriver();
    const { manager } = sessions(fake.driver);
    await manager.open({ task: 't', url: 'https://example.com/', allowedDomains: ['example.com'] });
    const order: string[] = [];
    const originalClick = fake.driver.click.bind(fake.driver);
    fake.driver.click = async (ref) => {
      order.push('click-start');
      await new Promise((r) => setTimeout(r, 30));
      await originalClick(ref);
      order.push('click-end');
    };
    const actPromise = manager.act({ kind: 'click', ref: 'e1' }).then(() => order.push('act-done'));
    const controlPromise = manager
      .control('pausa')
      .then(() => order.push(`paused:${manager.status().state}`));
    await Promise.all([actPromise, controlPromise]);
    expect(order).toEqual(['click-start', 'click-end', 'act-done', 'paused:paused']);
  });

  it('no Chromium: honest block, no silent download, no checkpoint', async () => {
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
    expect(existsSync(join(home, 'browser', 'session.json'))).toBe(false);
    expect(discoverChromium({}, 'linux', () => false)).toBeNull();
    expect(discoverChromium({ MUFFIN_CHROMIUM_PATH: '/opt/chrome' }, 'linux', () => true)).toBe(
      '/opt/chrome',
    );
  });
  it('terminal checkpoint with pending is invalid with notice, both done and stopped', async () => {
    for (const state of ['done', 'stopped'] as const) {
      const fake = fakeDriver();
      const home = mkdtempSync(join(tmpdir(), 'muffin-browser-'));
      writeCheckpoint(home, {
        ...baseCheckpoint,
        state,
        pending: { kind: 'click', step: 4, at: '2026-12-29T00:00:00.000Z' },
      });
      let launches = 0;
      const manager = new BrowserSessions({
        home,
        launch: async () => {
          launches += 1;
          return { driver: fake.driver };
        },
      });
      // Not treated as finished/idle: failed status with the notice.
      expect(manager.status().state, state).toBe('failed');
      expect(manager.status().plain).toContain('incoerente');
      expect(manager.status().plain).toContain('forse già avvenuta');
      expect(manager.status().plain).not.toContain('segreto');
      // Approval context warns before any replacement.
      const notice = manager.openNotice();
      expect(notice, state).toContain('incoerente');
      expect(notice).toContain('forse già avvenuta');
      // Resume refuses; nothing launches.
      const resumed = await manager.resume();
      expect(resumed.state, state).toBe('failed');
      expect(resumed.plain).toContain('incoerente');
      expect(launches).toBe(0);
    }
  });

  it('guard install failure never runs fail-open: open fails, vai/resume pause + notify', async () => {
    // Open: guard install throws -> failed, driver closed, no
    // checkpoint left claiming a running session, owner notified.
    const fakeOpen = fakeDriver();
    fakeOpen.driver.setGuard = async (guard) => {
      if (guard !== null) throw new Error('Fetch.enable refused');
    };
    const openStatuses: string[] = [];
    const openCase = sessions(fakeOpen.driver, openStatuses);
    const opened = await openCase.manager.open({
      task: 't',
      url: 'https://example.com/',
      allowedDomains: ['example.com'],
    });
    expect(opened.ok).toBe(false);
    expect(opened.ok === false && opened.state).toBe('failed');
    expect(opened.ok === false && opened.plain).toContain('guardia');
    expect(fakeOpen.isClosed()).toBe(true);
    expect(existsSync(join(openCase.home, 'browser', 'session.json'))).toBe(false);
    expect(openStatuses.join(' ')).toContain('guardia');

    // Vai: guard install throws on resume-from-pause -> paused, not
    // running, owner notified, actions refused.
    const fake = fakeDriver();
    const statuses: string[] = [];
    const { manager } = sessions(fake.driver, statuses);
    await manager.open({ task: 't', url: 'https://example.com/', allowedDomains: ['example.com'] });
    await manager.control('pausa');
    fake.driver.setGuard = async (guard) => {
      if (guard !== null) throw new Error('Fetch.enable refused');
    };
    const vai = await manager.control('vai');
    expect(vai.state).toBe('paused');
    expect(vai.plain).toContain('guardia');
    expect(manager.status().state).toBe('paused');
    expect(statuses.join(' ')).toContain('resto in pausa');
    expect((await manager.act({ kind: 'snapshot' })).ok).toBe(false);
    expect((await manager.act({ kind: 'click', ref: 'e1' })).ok).toBe(false);
    expect(fake.clicks).toEqual([]);

    // Resume from a saved running checkpoint: same fail-closed pause,
    // no navigation happens unguarded.
    const fakeResume = fakeDriver();
    fakeResume.driver.setGuard = async (guard) => {
      if (guard !== null) throw new Error('auto-attach refused');
    };
    const home = mkdtempSync(join(tmpdir(), 'muffin-browser-'));
    writeCheckpoint(home, { ...baseCheckpoint, state: 'running' });
    const resumeStatuses: string[] = [];
    const resumeManager = new BrowserSessions({
      home,
      launch: async () => ({ driver: fakeResume.driver }),
      onStatus: (status) => resumeStatuses.push(status.plain),
    });
    const resumed = await resumeManager.resume();
    expect(resumed.state).toBe('paused');
    expect(resumed.plain).toContain('guardia');
    expect(resumeManager.status().state).toBe('paused');
    expect(fakeResume.getUrl()).toBe('about:blank');
    expect(resumeStatuses.join(' ')).toContain('resto in pausa');
    expect((await resumeManager.act({ kind: 'snapshot' })).ok).toBe(false);
  });

  it('popup closed before load notifies the owner with host only', async () => {
    const fake = fakeDriver();
    const statuses: string[] = [];
    const { home, manager } = sessions(fake.driver, statuses);
    await manager.open({ task: 't', url: 'https://example.com/', allowedDomains: ['example.com'] });
    fake.driver.onPopupClosed?.('evil.example');
    expect(statuses.join(' ')).toContain('popup');
    expect(statuses.join(' ')).toContain('evil.example');
    expect(statuses.join(' ')).toContain('prima che caricasse');
    const receipts = readFileSync(join(home, 'browser', 'receipts.jsonl'), 'utf8');
    expect(receipts).toContain('"action":"popup"');
    expect(receipts).toContain('closed-before-load');
  });
  it('guard failure on vai does not consume a possibly-done pending action', async () => {
    const fake = fakeDriver();
    const home = mkdtempSync(join(tmpdir(), 'muffin-browser-'));
    writeCheckpoint(home, {
      ...baseCheckpoint,
      state: 'failed',
      pending: { kind: 'click', step: 4, at: '2026-12-29T00:00:00.000Z' },
    });
    const manager = new BrowserSessions({
      home,
      launch: async () => ({ driver: fake.driver }),
    });
    expect((await manager.resume()).state).toBe('waiting-owner');
    fake.setUrl('https://example.com/form');
    fake.driver.setGuard = async (guard) => {
      if (guard !== null) throw new Error('Fetch.enable refused');
    };
    const vai = await manager.control('vai');
    expect(vai.state).toBe('paused');
    const checkpoint = JSON.parse(readFileSync(join(home, 'browser', 'session.json'), 'utf8')) as {
      state: string;
      pending?: unknown;
    };
    expect(checkpoint.state).toBe('paused');
    expect(checkpoint.pending).toEqual({
      kind: 'click',
      step: 4,
      at: '2026-12-29T00:00:00.000Z',
    });
    expect((await manager.act({ kind: 'done' })).ok).toBe(false);
  });
});
