import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Runtime } from '../agent/runtime.js';
import { comandiPerTelegram, startSystemStatusOnBoot } from './surface.js';
import { readSystemStatus, type SystemStatusApi, SystemStatusReporter } from './system-status.js';
import { cmdUpdate } from './update.js';

/**
 * Wiring falsification (#1333 judge): removing the surface begin/spawn
 * order, the boot resume/watch call, or the updater phase hooks must
 * turn these red — unit tests of the reporter alone would not notice.
 */

const CHAT = 555001;
const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});
function home(): string {
  const h = mkdtempSync(join(tmpdir(), 'muffin-syswiring-'));
  homes.push(h);
  return h;
}

function fakeRuntime(): Runtime {
  return {
    config: {},
    deps: { profile: { name: 'test', thinking: 'off' } },
    budget: {
      status: () => ({ monthUsd: 0, monthlyCapUsd: 1, exhausted: false }),
      tenantTodayUsd: () => 0,
    },
  } as unknown as Runtime;
}

const controlli = {
  vivo: () => false,
  stop: () => false,
  steer: () => false,
  pausa: { attiva: () => false, metti: () => {}, togli: () => {} },
};

describe('surface wiring: begin before spawn, refused never spawns', () => {
  it('/riavvia conferma opens the status message, then spawns; second is blocked', async () => {
    const h = home();
    const sent: string[] = [];
    const api: SystemStatusApi = {
      sendMessage: async (_chat, text) => {
        sent.push(text);
        return { message_id: 100 };
      },
      editMessageText: async () => true,
    };
    const reporter = new SystemStatusReporter(h, api, { ownerChat: () => CHAT });
    const spawns: { args: string[]; stateAtSpawn: string | undefined; inflight: boolean }[] = [];
    const comandi = comandiPerTelegram(fakeRuntime(), h, reporter, (_home, args) => {
      spawns.push({
        args,
        stateAtSpawn: readSystemStatus(h)?.phase,
        inflight: existsSync(join(h, 'system-command.inflight')),
      });
    });
    const owner = { kind: 'owner' } as never;
    await comandi('/riavvia', 'owner', controlli, owner, undefined, CHAT);
    const esito = await comandi('/riavvia conferma', 'owner', controlli, owner, undefined, CHAT);
    expect(esito?.testo).toBe('');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('Riavvio in corso');
    expect(spawns).toEqual([
      { args: ['gateway', 'restart'], stateAtSpawn: 'checking', inflight: true },
    ]);
    // Second confirmation while live: blocked, no second spawn/message.
    await comandi('/riavvia', 'owner', controlli, owner, undefined, CHAT);
    const second = await comandi('/riavvia conferma', 'owner', controlli, owner, undefined, CHAT);
    expect(second?.testo).toContain('già in corso');
    expect(spawns).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it('boot helper resumes+watches only in the gateway process', async () => {
    const calls: string[] = [];
    const reporter = {
      resumeOnBoot: async (v?: string) => {
        calls.push(`resume:${v}`);
        return true;
      },
      startWatching: () => calls.push('watch'),
    };
    startSystemStatusOnBoot(reporter, false, 'b'.repeat(40));
    expect(calls).toEqual([]);
    startSystemStatusOnBoot(reporter, true, 'b'.repeat(40));
    expect(calls).toEqual([`resume:${'b'.repeat(40)}`, 'watch']);
  });
});

describe('updater producer wiring: cmdUpdate drives the persisted phases', () => {
  it('fetch/release/npm-ci/flip phases land in state, verified restart closes done', async () => {
    const h = home();
    const api: SystemStatusApi = {
      sendMessage: async () => ({ message_id: 100 }),
      editMessageText: async () => true,
    };
    const reporter = new SystemStatusReporter(h, api, { ownerChat: () => CHAT });
    await reporter.begin('update', CHAT, { targetVersion: 'b'.repeat(40) });
    const phases: (string | undefined)[] = [];
    const code = await cmdUpdate(['--channel', 'dev', '--expect-sha', 'b'.repeat(40), '--yes'], {
      home: h,
      runUpdateFn: (deps) => {
        for (const step of ['fetch', 'release', 'npm ci']) {
          deps?.onBegin?.(step);
          phases.push(readSystemStatus(h)?.phase);
        }
        deps?.onStep?.({ name: 'flip', done: true, detail: 'ok' });
        phases.push(readSystemStatus(h)?.phase);
        return { steps: [], code: 0, installedSha: 'b'.repeat(40), activated: true };
      },
      offerRestartFn: async () => {
        phases.push(readSystemStatus(h)?.phase);
        return {
          outcome: 'verified',
          verdict: { restarted: true, line: 'ok' },
        } as never;
      },
    });
    expect(code).toBe(0);
    expect(phases).toEqual(['downloading', 'installing', 'installing', 'installing', 'restarting']);
    expect(readSystemStatus(h)?.phase).toBe('done');
    expect(readSystemStatus(h)?.versionAfter).toBe('b'.repeat(40));
  });

  it('a failed updater step closes the state failed with reason and remedy', async () => {
    const h = home();
    const api: SystemStatusApi = {
      sendMessage: async () => ({ message_id: 100 }),
      editMessageText: async () => true,
    };
    const reporter = new SystemStatusReporter(h, api, { ownerChat: () => CHAT });
    await reporter.begin('update', CHAT, { targetVersion: 'b'.repeat(40) });
    const code = await cmdUpdate(['--channel', 'dev', '--expect-sha', 'b'.repeat(40), '--yes'], {
      home: h,
      runUpdateFn: (deps) => {
        deps?.onBegin?.('fetch');
        deps?.onStep?.({ name: 'fetch', done: false, detail: 'git fetch fallito: rete giù' });
        return { steps: [], code: 1 };
      },
    });
    expect(code).toBe(1);
    const state = readSystemStatus(h);
    expect(state?.phase).toBe('failed');
    expect(state?.reason).toContain('fetch');
    expect(state?.remedy).toContain('/aggiorna');
  });
});
