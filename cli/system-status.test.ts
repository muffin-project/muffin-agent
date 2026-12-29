import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  readSystemStatus,
  renderSystemStatus,
  type SystemStatusApi,
  SystemStatusReporter,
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
        reason: `fetch https://user:secret@github.com/x fallito, bot123456:AAEabcdefghijklmnopqrstuvwxyz012345`,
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
