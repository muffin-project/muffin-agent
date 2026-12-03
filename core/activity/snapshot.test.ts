import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { ApprovalStore } from '../approvals/store.js';
import type { Principal } from '../policy/types.js';
import { JobStore } from '../scheduler/jobs.js';
import { type NewTurn, type TurnCounters, TurnStore } from '../turns/store.js';
import {
  type ActivityState,
  activityLine,
  collectActivity,
  footerCounter,
  formatActivity,
  stateOfTurn,
} from './snapshot.js';

/**
 * ADR-0118 U1: the activity answer, over rows written by the production stores.
 *
 * Nothing here is a hand-built row except the one falsifier that flips a status
 * (the observation under test). The state is a function of the rows, so the
 * same rows must give the same text from every surface.
 */

const NOW = new Date('2026-12-01T20:00:00.000Z');
const owner: Principal = { kind: 'owner', connector: 'telegram', externalId: '1' };

const counters = (): TurnCounters => ({
  iterations: 0,
  recoveriesUsed: 0,
  transportRetriesLeft: 2,
  truncationsUsed: 0,
  toolCallsMade: 0,
  nudgedForCompletion: false,
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  spentUsd: 0,
  resumes: 0,
  contextBuilt: false,
});

const spec = (id: string, over: Partial<NewTurn> = {}): NewTurn => ({
  id,
  principal: owner,
  tenant: 'host',
  surface: 'telegram',
  sessionId: 's1',
  inputText: `richiesta ${id}`,
  model: 'm',
  messages: [],
  taint: 0,
  counters: counters(),
  ...over,
});

function harness() {
  const db = new DatabaseCtor(':memory:');
  return {
    db,
    turns: new TurnStore(db, () => NOW),
    approvals: new ApprovalStore(db),
    jobs: new JobStore(db, () => NOW),
  };
}

const states = (db: DatabaseCtor.Database): Record<string, ActivityState> =>
  Object.fromEntries(collectActivity(db, NOW).items.map((i) => [i.turnId, i.state]));

describe('stateOfTurn: la mappa fatti → stato', () => {
  const none = { openQuestion: false, openCall: false };
  const row = (
    status: string,
    turn_outcome: string | null = null,
    delivery: string | null = null,
  ) => ({
    status,
    turn_outcome,
    delivery,
  });
  it('ha una riga per caso e nessuna dipende dal testo', () => {
    expect(stateOfTurn(row('runnable'), none)).toBe('received');
    expect(stateOfTurn(row('running'), none)).toBe('thinking');
    expect(stateOfTurn(row('running'), { ...none, openCall: true })).toBe('tool');
    expect(stateOfTurn(row('running'), { ...none, openQuestion: true })).toBe('waiting_approval');
    for (const s of ['waiting', 'continuable', 'interrupted']) {
      expect(stateOfTurn(row(s), none)).toBe('background');
    }
    expect(stateOfTurn(row('done', 'answered', 'sent'), none)).toBe('done');
    for (const o of ['error', 'cap', 'budget', 'aborted']) {
      expect(stateOfTurn(row('done', o, 'sent'), none)).toBe('failed');
    }
    expect(stateOfTurn(row('done', 'answered', 'failed:429'), none)).toBe('failed');
    expect(stateOfTurn(row('done', 'answered', 'undeliverable'), none)).toBe('failed');
  });
});

describe('collectActivity su righe vere', () => {
  it('a vuoto non ha voci e il testo lo dice', () => {
    const h = harness();
    const snap = collectActivity(h.db, NOW);
    expect(snap.items).toEqual([]);
    expect(formatActivity(snap, NOW)).toBe('niente in corso.');
    expect(activityLine(snap)).toBe('niente in corso');
    expect(footerCounter(snap)).toBe('');
  });

  it('una home senza tabelle si legge come niente, non come un errore', () => {
    const db = new DatabaseCtor(':memory:');
    expect(collectActivity(db, NOW)).toEqual({ items: [], nextJob: null });
  });

  it('distingue ricevuto, pensiero, strumento in volo, sfondo e domanda aperta', () => {
    const h = harness();
    h.turns.enqueue(spec('t-coda'));
    const think = h.turns.create(spec('t-pensa'), 1);
    h.turns.create(spec('t-tool'), 2);
    h.turns.startToolCall('t-tool', {
      callId: 'c1',
      tool: 'shell_run',
      capability: 'sys.shell',
      rerunnable: false,
      args: {},
      effect: { row: 'host', reversible: 'no', resource: null, decision: 'allow' },
    });
    const wait = h.turns.create(spec('t-attesa'), 3);
    h.turns.suspend(
      't-attesa',
      {
        messages: [],
        taint: 0,
        counters: counters(),
        wakeAt: '2026-12-01T22:00:00.000Z',
        waitFor: null,
      },
      wait.claimToken,
    );
    h.turns.create(spec('t-domanda'), 4);
    h.approvals.ask(
      {
        turnId: 't-domanda',
        capability: 'sys.shell',
        prompt: 'Posso eseguire npm test?',
        taint: 0,
      },
      NOW,
    );
    expect(think.id).toBe('t-pensa');
    expect(states(h.db)).toEqual({
      't-coda': 'received',
      't-pensa': 'thinking',
      't-tool': 'tool',
      't-attesa': 'background',
      't-domanda': 'waiting_approval',
    });
    const text = formatActivity(collectActivity(h.db, NOW), NOW);
    expect(text).toContain('in corso (5):');
    expect(text).toContain('sto usando uno strumento (shell_run)');
    expect(text).toContain('aspetto te — «Posso eseguire npm test?»');
    expect(text).toContain('in sfondo');
    expect(text).toContain('Per sbloccare');
    expect(activityLine(collectActivity(h.db, NOW))).toBe('5 in corso · 1 aspetta te → /stato');
    expect(footerCounter(collectActivity(h.db, NOW))).toBe('5 in corso · 1 aspetta te');
  });

  it("un turno chiuso bene sparisce, uno chiuso male resta per un'ora e poi sparisce", () => {
    const h = harness();
    const ok = h.turns.create(spec('t-ok'), 1);
    h.turns.finish(
      't-ok',
      { outcome: 'answered', messages: [], taint: 0, counters: counters() },
      ok.claimToken,
    );
    const ko = h.turns.create(spec('t-ko'), 2);
    h.turns.finish(
      't-ko',
      { outcome: 'error', messages: [], taint: 0, counters: counters() },
      ko.claimToken,
    );
    expect(states(h.db)).toEqual({ 't-ko': 'failed' });
    expect(formatActivity(collectActivity(h.db, NOW), NOW)).toContain(
      "andati male nell'ultima ora (1):",
    );
    const later = new Date(NOW.getTime() + 2 * 60 * 60 * 1000);
    expect(collectActivity(h.db, later).items).toEqual([]);
  });

  it('un job in esecuzione porta il suo obiettivo e il prossimo è detto con il tempo che manca', () => {
    const h = harness();
    const job = h.jobs.add({
      cron: '0 8 * * *',
      timezone: 'Europe/Rome',
      channel: 'cli',
      kind: 'goal',
      goal: 'rassegna del mattino',
    });
    h.turns.create(spec('t-job', { surface: 'cli', jobId: job.id, inputText: undefined }), 1);
    const snap = collectActivity(h.db, NOW);
    expect(snap.items[0]).toMatchObject({ state: 'thinking', origin: 'job rassegna del mattino' });
    expect(snap.nextJob?.label).toBe('rassegna del mattino');
    expect(formatActivity(snap, NOW)).toMatch(/prossimo job: «rassegna del mattino» tra \d+ h\./);
  });

  it('ritira la domanda e lo stato torna a quello del turno (falsificatore)', () => {
    const h = harness();
    h.turns.create(spec('t-q'), 1);
    h.approvals.ask({ turnId: 't-q', capability: 'sys.shell', prompt: 'ok?', taint: 0 }, NOW);
    expect(states(h.db)).toEqual({ 't-q': 'waiting_approval' });
    h.db.prepare(`UPDATE approvals SET withdrawn_at = ?`).run(NOW.toISOString());
    expect(states(h.db)).toEqual({ 't-q': 'thinking' });
  });

  it('un altro tenant non entra', () => {
    const h = harness();
    h.turns.create(spec('t-altro', { tenant: 'altro' }), 1);
    expect(collectActivity(h.db, NOW).items).toEqual([]);
  });

  it('keeps the owner request whole in its conversation, including while awaiting approval', () => {
    const h = harness();
    const safeText = `Richiesta precisa: ${'dettagli sintetici '.repeat(12)}\nfine della richiesta`;
    const token = 'ghp_syntheticfixture0000000000000';
    h.turns.create(
      spec('visible', {
        inputText: 'Internal composed context',
        providerLease: {
          model: 'm',
          checkpoint: [{ role: 'user', origin: 'owner', authoredText: `${safeText}\n${token}` }],
        },
      }),
      1,
    );
    h.approvals.ask(
      { turnId: 'visible', capability: 'sys.shell', prompt: 'Internal approval prompt', taint: 0 },
      NOW,
    );
    h.turns.create(spec('other-session', { sessionId: 's2' }), 2);
    h.turns.create(spec('former-owner', { principal: { ...owner, externalId: '2' } }), 3);
    h.turns.create(spec('other-surface', { principal: { ...owner, connector: 'cli' } }), 4);
    h.turns.create(spec('other-tenant', { tenant: 'another' }), 5);
    const job = h.jobs.add({
      cron: '0 8 * * *',
      timezone: 'Europe/Rome',
      channel: 'cli',
      kind: 'goal',
      goal: 'Internal scheduled prompt',
    });
    h.turns.create(spec('job', { jobId: job.id }), 6);

    const detailed = collectActivity(h.db, NOW, 'host', { sessionId: 's1', owner });
    expect(detailed.items.map(({ turnId, state }) => ({ turnId, state }))).toEqual([
      { turnId: 'visible', state: 'waiting_approval' },
    ]);
    const rendered = formatActivity(detailed, NOW);
    expect(rendered).toContain(safeText);
    expect(rendered).not.toMatch(/Internal|ghp_syntheticfixture/);
    expect(detailed.nextJob).toBeNull();
    expect(footerCounter(collectActivity(h.db, NOW))).toBe('5 in corso · 1 aspetta te');
  });
});
