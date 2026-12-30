import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, saveConfig, writeSecret } from '../core/config/config.js';
import { runInit } from './init.js';
import {
  detachedSystemStatusReporter,
  readSystemStatus,
  renderSystemStatus,
  type SystemStatusApi,
  SystemStatusReporter,
  sanitizeReason,
  systemCommandBusy,
  transitionSystemStatus,
} from './system-status.js';

/**
 * #1333: one live status message for /riavvia and /aggiorna.
 * Producer (detached process writing phases) → consumer (gateway watcher
 * editing, new gateway resuming) → failure (edit fallback, timeout).
 */

const CHAT = 555001;
const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});
function home(): string {
  const h = mkdtempSync(join(tmpdir(), 'muffin-sysstatus-'));
  homes.push(h);
  return h;
}

function fakeApi(opts: { failSend?: boolean; failEdit?: boolean } = {}) {
  const calls: { method: string; chatId: number; messageId?: number; text: string }[] = [];
  let nextId = 100;
  const api: SystemStatusApi = {
    sendMessage: async (chatId, text) => {
      calls.push({ method: 'send', chatId, text });
      if (opts.failSend === true) throw new Error('rete giù');
      return { message_id: nextId++ };
    },
    editMessageText: async (chatId, messageId, text) => {
      calls.push({ method: 'edit', chatId, messageId, text });
      if (opts.failEdit === true) throw new Error('message to edit not found');
      return true;
    },
  };
  return { api, calls };
}

describe('live status message (#1333)', () => {
  it('one message, edited through the real phases with elapsed and versions', async () => {
    const h = home();
    let now = 1_000_000;
    const { api, calls } = fakeApi();
    const reporter = new SystemStatusReporter(h, api, { now: () => now, throttleMs: 1_000 });

    const begun = await reporter.begin('update', CHAT, {
      versionBefore: 'a'.repeat(40),
      targetVersion: 'b'.repeat(40),
    });
    expect(begun.sent).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toContain('Aggiornamento in corso');
    expect(calls[0]?.text).toContain('▶ controllo');
    expect(calls[0]?.text).not.toContain(String(CHAT));

    // Producer: the detached updater writes phases; consumer: watcher edits.
    now += 5_000;
    transitionSystemStatus(h, 'downloading', {}, { kind: 'update', now });
    await reporter.tick();
    now += 30_000;
    transitionSystemStatus(h, 'installing', {}, { kind: 'update', now });
    await reporter.tick();
    now += 10_000;
    await reporter.advance('restarting', {}, { kind: 'update' });
    now += 8_000;
    await reporter.advance(
      'done',
      { versionAfter: 'b'.repeat(40), note: 'il gateway è tornato e risponde.' },
      { kind: 'update' },
    );

    expect(calls.filter((c) => c.method === 'send')).toHaveLength(1);
    const edits = calls.filter((c) => c.method === 'edit');
    expect(edits.every((c) => c.messageId === 100)).toBe(true);
    expect(edits.map((c) => c.text).join('\n')).toContain('scarico la versione nuova');
    expect(edits.map((c) => c.text).join('\n')).toContain('installo');
    const final = edits.at(-1)?.text ?? '';
    expect(final).toContain('pronto');
    expect(final).toContain('Tempo: 53s');
    expect(final).toContain(`${'a'.repeat(12)} → ${'b'.repeat(12)}`);
    expect(readSystemStatus(h)?.phase).toBe('done');
    expect(readSystemStatus(h)?.finalDelivered).toBe(true);
  });

  it('throttle: rapid phase writes do not spam edits, final bypasses', async () => {
    const h = home();
    let now = 2_000_000;
    const { api, calls } = fakeApi();
    const reporter = new SystemStatusReporter(h, api, { now: () => now, throttleMs: 4_000 });
    await reporter.begin('restart', CHAT);
    now += 500;
    transitionSystemStatus(h, 'restarting', {}, { now });
    await reporter.tick();
    now += 500;
    await reporter.tick();
    expect(calls.filter((c) => c.method === 'edit')).toHaveLength(0);
    now += 4_000;
    await reporter.tick();
    expect(calls.filter((c) => c.method === 'edit')).toHaveLength(1);
    // Final lands immediately even inside the throttle window.
    now += 100;
    await reporter.advance('done', {}, { kind: 'restart' });
    expect(calls.filter((c) => c.method === 'edit')).toHaveLength(2);
    expect(calls.at(-1)?.text).toContain('pronto');
  });

  it('persisted state survives the gateway: new gateway resumes the same message', async () => {
    const h = home();
    let now = 3_000_000;
    const { api, calls } = fakeApi();
    const oldGateway = new SystemStatusReporter(h, api, { now: () => now });
    await oldGateway.begin('restart', CHAT, { versionBefore: 'c'.repeat(40) });
    now += 2_000;
    transitionSystemStatus(h, 'restarting', {}, { now });
    // Gateway dies here. A brand-new reporter (the new gateway) resumes.
    now += 6_000;
    const newGateway = new SystemStatusReporter(h, api, { now: () => now });
    expect(await newGateway.resumeOnBoot('c'.repeat(40))).toBe(true);
    const edits = calls.filter((c) => c.method === 'edit');
    expect(edits.at(-1)?.messageId).toBe(100);
    expect(edits.at(-1)?.text).toContain('pronto');
    expect(calls.filter((c) => c.method === 'send')).toHaveLength(1);
    // State file is private: it carries the chat id.
    expect(statSync(join(h, 'system-command-status.json')).mode & 0o777).toBe(0o600);
  });

  it('resume does not close an update still downloading (old gateway boot is not evidence)', async () => {
    const h = home();
    let now = 4_000_000;
    const { api } = fakeApi();
    const reporter = new SystemStatusReporter(h, api, { now: () => now });
    await reporter.begin('update', CHAT, { targetVersion: 'b'.repeat(40) });
    now += 5_000;
    transitionSystemStatus(h, 'downloading', {}, { now });
    expect(await reporter.resumeOnBoot()).toBe(false);
    expect(readSystemStatus(h)?.phase).toBe('downloading');
  });

  it('edit failure: no spam during the run, one declared fallback message at the end', async () => {
    const h = home();
    let now = 5_000_000;
    const { api, calls } = fakeApi({ failEdit: true });
    const reporter = new SystemStatusReporter(h, api, { now: () => now, throttleMs: 1_000 });
    await reporter.begin('update', CHAT, { targetVersion: 'b'.repeat(40) });
    now += 5_000;
    transitionSystemStatus(h, 'installing', {}, { now });
    await reporter.tick();
    now += 5_000;
    await reporter.tick();
    // One failed edit attempt, then silence until the final.
    expect(calls.filter((c) => c.method === 'edit')).toHaveLength(1);
    expect(calls.filter((c) => c.method === 'send')).toHaveLength(1);
    await reporter.advance(
      'failed',
      { reason: 'npm ci: build fallita', remedy: 'riprova con /aggiorna' },
      { kind: 'update' },
    );
    const sends = calls.filter((c) => c.method === 'send');
    expect(sends).toHaveLength(2);
    expect(sends.at(-1)?.text).toContain('Non riesco più ad aggiornare');
    expect(sends.at(-1)?.text).toContain('fallito');
    expect(sends.at(-1)?.text).toContain('Motivo: npm ci: build fallita');
    expect(sends.at(-1)?.text).toContain('Rimedio: riprova con /aggiorna');
    expect(readSystemStatus(h)?.finalDelivered).toBe(true);
  });

  it('initial send failure: state persists and the final arrives as one new message', async () => {
    const h = home();
    const now = 6_000_000;
    const failing = fakeApi({ failSend: true });
    const reporter = new SystemStatusReporter(h, failing.api, { now: () => now });
    expect((await reporter.begin('restart', CHAT)).sent).toBe(false);
    expect(readSystemStatus(h)?.messageId).toBeNull();
    const working = fakeApi();
    const detached = new SystemStatusReporter(h, working.api, { now: () => now + 9_000 });
    await detached.advance('done', {}, { kind: 'restart' });
    expect(working.calls).toHaveLength(1);
    expect(working.calls[0]?.method).toBe('send');
    expect(working.calls[0]?.text).toContain('Non sono riuscito a mandare il messaggio di stato');
    expect(working.calls[0]?.text).toContain('pronto');
  });

  it('timeout is honest, and a late return corrects the same message to pronto', async () => {
    const h = home();
    let now = 7_000_000;
    const { api, calls } = fakeApi();
    const reporter = new SystemStatusReporter(h, api, { now: () => now });
    await reporter.begin('restart', CHAT);
    transitionSystemStatus(h, 'restarting', {}, { now });
    now += 6 * 60_000; // past the 5-minute restart deadline
    await reporter.tick();
    expect(readSystemStatus(h)?.phase).toBe('timeout');
    expect(calls.at(-1)?.text).toContain('non è tornato in tempo');
    expect(calls.at(-1)?.text).toContain('Rimedio:');
    // The gateway finally boots inside the resume window.
    now += 60_000;
    const newGateway = new SystemStatusReporter(h, api, { now: () => now });
    expect(await newGateway.resumeOnBoot()).toBe(true);
    expect(readSystemStatus(h)?.phase).toBe('done');
    expect(calls.at(-1)?.method).toBe('edit');
    expect(calls.at(-1)?.messageId).toBe(100);
    expect(calls.at(-1)?.text).toContain('pronto');
    expect(calls.filter((c) => c.method === 'send')).toHaveLength(1);
  });

  it('failed reason is sanitized: no token, no chat id in the message', async () => {
    const h = home();
    const now = 8_000_000;
    const { api, calls } = fakeApi();
    const reporter = new SystemStatusReporter(h, api, { now: () => now });
    await reporter.begin('update', CHAT, { targetVersion: 'b'.repeat(40) });
    await reporter.advance(
      'failed',
      {
        reason: `fetch https://user:secret@example.com/x fallito, bot123456:AAEabcdefghijklmnopqrstuvwxyz012345`,
        remedy: 'controlla la deploy key',
      },
      { kind: 'update' },
    );
    const text = calls.at(-1)?.text ?? '';
    expect(text).not.toContain('AAEabcdefghijklmnopqrstuvwxyz');
    expect(text).not.toContain('user:secret');
    expect(text).toContain('[nascosto]');
    expect(text).toContain('Rimedio: controlla la deploy key');
  });

  it('delivery stops if the chat is no longer the owner DM', async () => {
    const h = home();
    let now = 9_000_000;
    const { api, calls } = fakeApi();
    let owner: number | undefined = CHAT;
    const reporter = new SystemStatusReporter(h, api, {
      now: () => now,
      ownerChat: () => owner,
    });
    await reporter.begin('restart', CHAT);
    owner = 999999;
    now += 10_000;
    await reporter.advance('done', {}, { kind: 'restart' });
    expect(calls).toHaveLength(1); // only the initial send
  });

  it('transitions are guarded: wrong kind/id/target and final done cannot be overwritten', async () => {
    const h = home();
    const now = 10_000_000;
    const { api } = fakeApi();
    const reporter = new SystemStatusReporter(h, api, { now: () => now });
    await reporter.begin('update', CHAT, { targetVersion: 'b'.repeat(40) });
    const id = readSystemStatus(h)?.id ?? 'manca';
    expect(transitionSystemStatus(h, 'installing', {}, { kind: 'restart', now })).toBeNull();
    expect(transitionSystemStatus(h, 'installing', {}, { id: 'altro', now })).toBeNull();
    expect(
      transitionSystemStatus(h, 'installing', {}, { targetVersion: 'd'.repeat(40), now }),
    ).toBeNull();
    expect(transitionSystemStatus(h, 'done', {}, { id, now })?.phase).toBe('done');
    expect(transitionSystemStatus(h, 'failed', {}, { id, now })).toBeNull();
    expect(readSystemStatus(h)?.phase).toBe('done');
  });

  it('final state releases the inflight interlock', async () => {
    const h = home();
    const now = 11_000_000;
    const { api } = fakeApi();
    const reporter = new SystemStatusReporter(h, api, { now: () => now });
    await reporter.begin('restart', CHAT);
    writeFileSync(join(h, 'system-command.inflight'), String(now));
    await reporter.advance('done', {}, { kind: 'restart' });
    expect(() => statSync(join(h, 'system-command.inflight'))).toThrow();
  });

  it('render: restart never shows download/install phases', async () => {
    const h = home();
    const now = 12_000_000;
    const { api } = fakeApi();
    const reporter = new SystemStatusReporter(h, api, { now: () => now });
    await reporter.begin('restart', CHAT);
    const state = readSystemStatus(h);
    if (state === null) throw new Error('stato mancante');
    const text = renderSystemStatus(state, now + 3_000);
    expect(text).toContain('controllo');
    expect(text).toContain('riavvio');
    expect(text).not.toContain('scarico');
    expect(text).not.toContain('installo');
    expect(text).toContain('Tempo: 3s');
  });
});

describe('judge probes: stale edits, begin race, resume version gate (#1333)', () => {
  it('a slow non-final edit cannot overwrite the final text', async () => {
    const h = home();
    let now = 20_000_000;
    const calls: string[] = [];
    const releaseEdit: { fn: (() => void) | null } = { fn: null };
    const api: SystemStatusApi = {
      sendMessage: async () => ({ message_id: 100 }),
      editMessageText: async (_chat, _id, text) => {
        calls.push(text);
        if (calls.length === 1)
          await new Promise<void>((resolve) => {
            releaseEdit.fn = resolve;
          });
        return true;
      },
    };
    const watcher = new SystemStatusReporter(h, api, { now: () => now, throttleMs: 1_000 });
    await watcher.begin('update', CHAT, { targetVersion: 'b'.repeat(40) });
    now += 5_000;
    transitionSystemStatus(h, 'installing', {}, { now });
    const staleTick = watcher.tick(); // edit in flight, hanging
    await new Promise((r) => setTimeout(r, 20));
    // Producer finishes while the stale edit is on the network.
    transitionSystemStatus(h, 'done', { versionAfter: 'b'.repeat(40) }, { now });
    const detached = new SystemStatusReporter(h, api, { now: () => now });
    const finalTick = detached.tick(); // must wait for the lock, then land last
    await new Promise((r) => setTimeout(r, 20));
    releaseEdit.fn?.();
    await staleTick;
    await finalTick;
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain('installo');
    expect(calls[1]).toContain('pronto');
    expect(readSystemStatus(h)?.phase).toBe('done');
    expect(readSystemStatus(h)?.finalDelivered).toBe(true);
  });

  it('a stale non-final caller delivers the final text, never resurrects it', async () => {
    const h = home();
    let now = 21_000_000;
    const { api, calls } = fakeApi();
    const reporter = new SystemStatusReporter(h, api, { now: () => now });
    await reporter.begin('restart', CHAT);
    transitionSystemStatus(h, 'done', {}, { now });
    now += 5_000;
    await reporter.tick();
    expect(calls.at(-1)?.text).toContain('pronto');
    expect(readSystemStatus(h)?.phase).toBe('done');
  });

  it('begin writes state+inflight before the network and refuses a second live command', async () => {
    const h = home();
    const now = 22_000_000;
    const releaseSend: { fn: (() => void) | null } = { fn: null };
    const api: SystemStatusApi = {
      sendMessage: async () => {
        await new Promise<void>((resolve) => {
          releaseSend.fn = resolve;
        });
        return { message_id: 100 };
      },
      editMessageText: async () => true,
    };
    const reporter = new SystemStatusReporter(h, api, { now: () => now });
    const first = reporter.begin('restart', CHAT);
    // Synchronously, before the send resolves: state and interlock exist.
    expect(readSystemStatus(h)?.phase).toBe('checking');
    expect(existsSync(join(h, 'system-command.inflight'))).toBe(true);
    expect(systemCommandBusy(h, now)).toBe(true);
    const second = await reporter.begin('update', CHAT, { targetVersion: 'b'.repeat(40) });
    expect(second.refused).toBe(true);
    expect(readSystemStatus(h)?.kind).toBe('restart');
    releaseSend.fn?.();
    expect((await first).sent).toBe(true);
    expect(readSystemStatus(h)?.messageId).toBe(100);
  });

  it('resume update closes pronto only when the running build is the target', async () => {
    const h = home();
    let now = 23_000_000;
    const { api, calls } = fakeApi();
    const reporter = new SystemStatusReporter(h, api, { now: () => now });
    await reporter.begin('update', CHAT, { targetVersion: 'b'.repeat(40) });
    transitionSystemStatus(h, 'restarting', {}, { now });
    now += 5_000;
    const boot = new SystemStatusReporter(h, api, { now: () => now });
    expect(await boot.resumeOnBoot(undefined)).toBe(false);
    expect(readSystemStatus(h)?.phase).toBe('restarting');
    expect(await boot.resumeOnBoot('a'.repeat(40))).toBe(false);
    expect(readSystemStatus(h)?.phase).toBe('restarting');
    expect(await boot.resumeOnBoot('b'.repeat(40))).toBe(true);
    expect(readSystemStatus(h)?.phase).toBe('done');
    // `verifico` is observable on the boot path, before pronto.
    const texts = calls.filter((c) => c.method === 'edit').map((c) => c.text);
    expect(texts.some((t) => t.includes('▶ verifico'))).toBe(true);
    expect(texts.at(-1)).toContain('pronto');
  });

  it('timeout/failed update is not corrected to pronto without the target build; restart boot is evidence', async () => {
    const h = home();
    const now = 24_000_000;
    const { api } = fakeApi();
    const reporter = new SystemStatusReporter(h, api, { now: () => now });
    await reporter.begin('update', CHAT, { targetVersion: 'b'.repeat(40) });
    transitionSystemStatus(h, 'timeout', { reason: 'x', remedy: 'y' }, { now });
    const boot = new SystemStatusReporter(h, api, { now: () => now });
    expect(await boot.resumeOnBoot(undefined)).toBe(false);
    expect(readSystemStatus(h)?.phase).toBe('timeout');
    expect(await boot.resumeOnBoot('b'.repeat(40))).toBe(true);
    expect(readSystemStatus(h)?.phase).toBe('done');

    const h2 = home();
    const r2 = new SystemStatusReporter(h2, api, { now: () => now });
    await r2.begin('restart', CHAT);
    transitionSystemStatus(h2, 'failed', { reason: 'x', remedy: 'y' }, { now });
    expect(await new SystemStatusReporter(h2, api, { now: () => now }).resumeOnBoot()).toBe(true);
    expect(readSystemStatus(h2)?.phase).toBe('done');
  });

  it('watcher timeout keeps the inflight interlock while the producer may be alive', async () => {
    const h = home();
    let now = 25_000_000;
    const { api } = fakeApi();
    const reporter = new SystemStatusReporter(h, api, { now: () => now });
    await reporter.begin('update', CHAT, { targetVersion: 'b'.repeat(40) });
    transitionSystemStatus(h, 'installing', {}, { now });
    now += 21 * 60_000;
    await reporter.tick();
    expect(readSystemStatus(h)?.phase).toBe('timeout');
    expect(existsSync(join(h, 'system-command.inflight'))).toBe(true);
    expect(systemCommandBusy(h, now)).toBe(true);
    expect((await reporter.begin('restart', CHAT)).refused).toBe(true);
    // Producer finally lands on target / gateway returns: released.
    expect(await reporter.resumeOnBoot('b'.repeat(40))).toBe(true);
    expect(existsSync(join(h, 'system-command.inflight'))).toBe(false);
  });

  it('sanitize covers Bearer, ghp/sk tokens and password/token/auth assignments', () => {
    const out = sanitizeReason(
      'Authorization: Bearer abcdefghij.klmnop ghp_abcdefghijklmnopqrstuvwxyz012345 ' +
        'sk-abcdefghijklmnopqrstuvwxyz password=hunter2 token: abc123 ' +
        'https://x.test/?token=zzz&ok=1 auth=qqq api_key=www',
    );
    for (const secret of ['abcdefghij', 'ghp_', 'sk-abc', 'hunter2', 'abc123', 'zzz', 'qqq', 'www'])
      expect(out).not.toContain(secret);
    expect(out).toContain('[nascosto]');
  });

  it('corrupt state types read as null and never throw', async () => {
    const h = home();
    const { api, calls } = fakeApi();
    const reporter = new SystemStatusReporter(h, api, { now: () => 26_000_000 });
    await reporter.begin('restart', CHAT);
    const good = readSystemStatus(h);
    for (const corrupt of [
      { ...good, versionBefore: 42 },
      { ...good, note: { x: 1 } },
      { ...good, lastEditAt: 'ieri' },
      { ...good, messageId: 1.5 },
      { ...good, startedAt: 'ora' },
      { ...good, editFailed: 'sì' },
    ]) {
      writeFileSync(join(h, 'system-command-status.json'), JSON.stringify(corrupt));
      expect(readSystemStatus(h)).toBeNull();
      await reporter.tick(); // no throw, no delivery
    }
    expect(calls.filter((c) => c.method === 'edit')).toHaveLength(0);
  });

  it('concurrent watchers edit once: lock + persisted throttle', async () => {
    const h = home();
    let now = 27_000_000;
    const edits: string[] = [];
    const api: SystemStatusApi = {
      sendMessage: async () => ({ message_id: 100 }),
      editMessageText: async (_c, _i, text) => {
        edits.push(text);
        await new Promise((r) => setTimeout(r, 30));
        return true;
      },
    };
    const a = new SystemStatusReporter(h, api, { now: () => now, throttleMs: 4_000 });
    await a.begin('update', CHAT, { targetVersion: 'b'.repeat(40) });
    now += 10_000;
    transitionSystemStatus(h, 'installing', {}, { now });
    const b = new SystemStatusReporter(h, api, { now: () => now, throttleMs: 4_000 });
    await Promise.all([a.tick(), b.tick()]);
    expect(edits).toHaveLength(1);
  });

  it('deliver lock: stale lock is stolen, release never removes another owner lock', async () => {
    const h = home();
    const now = 28_000_000;
    const lock = join(h, 'system-command-status.deliver.lock');
    const { api } = fakeApi();
    const reporter = new SystemStatusReporter(h, api, { now: () => now });
    await reporter.begin('restart', CHAT);
    // Stale lock from a dead process: final delivery still lands.
    writeFileSync(lock, 'dead-token 999 1\n');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    await reporter.advance('done', {}, { kind: 'restart' });
    expect(readSystemStatus(h)?.finalDelivered).toBe(true);
    expect(existsSync(lock)).toBe(false);

    // Lock replaced mid-edit by another owner: our release must not remove it.
    const h2 = home();
    const lock2 = join(h2, 'system-command-status.deliver.lock');
    const api2: SystemStatusApi = {
      sendMessage: async () => ({ message_id: 100 }),
      editMessageText: async () => {
        writeFileSync(lock2, 'other-token 123 1\n');
        return true;
      },
    };
    const r2 = new SystemStatusReporter(h2, api2, { now: () => now });
    await r2.begin('restart', CHAT);
    await r2.advance('done', {}, { kind: 'restart' });
    expect(readFileSync(lock2, 'utf8')).toContain('other-token');
  });

  it('detached reporter delivers only while the sealed owner binding still matches', async () => {
    const h = home();
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(req.url ?? '');
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, result: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('no port');
      runInit({ home: h, apiKey: 'test-key' });
      const config = loadConfig(h);
      config.surfaces.enabled = ['telegram'];
      config.surfaces.telegram = {
        ownerUserId: CHAT,
        ownerChatId: CHAT,
        apiBase: `http://127.0.0.1:${address.port}`,
      };
      saveConfig(config, h);
      writeSecret('telegram_token', '123456:test-token-value', h);
      const { api } = fakeApi();
      const begin = new SystemStatusReporter(h, api, { now: () => Date.now() });
      await begin.begin('restart', CHAT);
      transitionSystemStatus(h, 'restarting', {}, {});
      const detached = detachedSystemStatusReporter(h);
      await detached.advance('done', {}, { kind: 'restart' });
      expect(hits.some((u) => u.includes('editMessageText'))).toBe(true);
      expect(readSystemStatus(h)?.finalDelivered).toBe(true);

      // Binding changes under the seal: a new command's final must not deliver.
      const h2 = home();
      runInit({ home: h2, apiKey: 'test-key' });
      const config2 = loadConfig(h2);
      config2.surfaces.enabled = ['telegram'];
      config2.surfaces.telegram = {
        ownerUserId: CHAT,
        ownerChatId: CHAT,
        apiBase: `http://127.0.0.1:${address.port}`,
      };
      saveConfig(config2, h2);
      writeSecret('telegram_token', '123456:test-token-value', h2);
      mkdirSync(join(h2, 'rot'), { recursive: true });
      writeFileSync(
        join(h2, 'rot', 'owner.json'),
        JSON.stringify({
          schemaVersion: 1,
          telegram: { userId: 999999, chatId: 999999 },
        }),
      );
      const begin2 = new SystemStatusReporter(h2, api, { now: () => Date.now() });
      await begin2.begin('restart', CHAT);
      const before = hits.length;
      await detachedSystemStatusReporter(h2).advance('done', {}, { kind: 'restart' });
      expect(hits).toHaveLength(before);
      expect(readSystemStatus(h2)?.finalDelivered).not.toBe(true);
    } finally {
      server.close();
    }
  });
});
