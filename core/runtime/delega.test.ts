import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { ApprovalStore } from '../approvals/store.js';
import type { Principal } from '../policy/types.js';
import { JobStore } from '../scheduler/jobs.js';
import type { NewTurn } from '../turns/store.js';
import { TurnStore } from '../turns/store.js';
import { Delega } from './delega.js';

const owner: Principal = { kind: 'owner', connector: 'telegram', externalId: '4242' };

const riga = (over: Partial<NewTurn> = {}): NewTurn => ({
  id: 'turn-1',
  principal: owner,
  tenant: 'host',
  surface: 'telegram',
  sessionId: 'telegram:4242',
  model: 'm',
  messages: [],
  taint: 0,
  counters: {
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
  },
  ...over,
});

function banchi() {
  const db = new DatabaseCtor(':memory:');
  return { db, delega: new Delega(db), approvals: new ApprovalStore(db), turns: new TurnStore(db) };
}

describe('Delega: la modalità è del lavoro', () => {
  it('assente è manual: il verso che chiede, non quello che esegue', () => {
    const { delega } = banchi();
    expect(delega.modo('mai-visto')).toBe('manual');
    expect(delega.da('mai-visto')).toBeNull();
  });

  it('l ultima scrittura vince, e la storia resta', () => {
    const { db, delega } = banchi();
    delega.metti('t1', 'yolo', 'owner', new Date('2026-10-01T10:00:00Z'));
    delega.metti('t1', 'manual', 'owner', new Date('2026-10-01T10:05:00Z'));
    expect(delega.modo('t1')).toBe('manual');
    expect(delega.da('t1')).toBe('2026-10-01T10:05:00.000Z');
    const righe = db
      .prepare(`SELECT mode FROM delegation_modes WHERE turn_id = ? ORDER BY id`)
      .all('t1') as {
      mode: string;
    }[];
    expect(righe.map((r) => r.mode)).toEqual(['yolo', 'manual']);
  });

  it('un lavoro non legge la delega di un altro', () => {
    const { delega } = banchi();
    delega.metti('t1', 'yolo', 'owner', new Date());
    expect(delega.modo('t2')).toBe('manual');
  });
});

describe('latestActiveOfSession: il lavoro a cui legarsi', () => {
  it('trova quello vivo e ignora quello finito', () => {
    const { turns } = banchi();
    turns.create(riga({ id: 'vecchio', sessionId: 's' }));
    turns.finish(
      'vecchio',
      { outcome: 'answered', messages: [], taint: 0, counters: riga().counters },
      turns.get('vecchio')!.claimToken,
    );
    expect(turns.latestActiveOfSession('s')).toBeNull();
    turns.enqueue(riga({ id: 'nuovo', sessionId: 's' }));
    expect(turns.latestActiveOfSession('s')?.id).toBe('nuovo');
  });

  it('fra due attivi vince l ultimo creato', () => {
    const { turns } = banchi();
    turns.enqueue(riga({ id: 'primo', sessionId: 's' }));
    turns.enqueue(riga({ id: 'secondo', sessionId: 's' }));
    expect(turns.latestActiveOfSession('s')?.id).toBe('secondo');
  });

  it('non attraversa le sessioni', () => {
    const { turns } = banchi();
    turns.enqueue(riga({ id: 't1', sessionId: 'altra' }));
    expect(turns.latestActiveOfSession('s')).toBeNull();
  });
});

describe('approvals: chi ha deciso resta scritto', () => {
  it('il default è owner; la delega si nomina', () => {
    const { approvals } = banchi();
    const a = approvals.ask({ turnId: 't', capability: 'c', prompt: 'p', taint: 0 }, new Date());
    expect(approvals.decide(a, 'allow', new Date())).toBe('ok');
    expect(approvals.get(a)?.decidedBy).toBe('owner');
    const d = approvals.ask({ turnId: 't', capability: 'c2', prompt: 'p', taint: 0 }, new Date());
    expect(approvals.decide(d, 'allow', new Date(), 'delegation')).toBe('ok');
    expect(approvals.get(d)?.decidedBy).toBe('delegation');
  });

  it('openRows elenca tutte le aperte, dalla più vecchia', () => {
    const { approvals } = banchi();
    const a = approvals.ask(
      { turnId: 't', capability: 'c', resource: 'x', prompt: 'p', taint: 0 },
      new Date(),
    );
    const c = approvals.ask(
      { turnId: 't', capability: 'c', resource: 'y', prompt: 'p', taint: 0 },
      new Date(),
    );
    expect(approvals.openRows('t').map((r) => r.id)).toEqual([a, c]);
    expect(approvals.openRows('altro')).toEqual([]);
  });

  it('keeps decisions from before the provenance column unattributed', () => {
    const { db, approvals } = banchi();
    const a = approvals.ask({ turnId: 't', capability: 'c', prompt: 'p', taint: 0 }, new Date());
    db.prepare(
      `UPDATE approvals SET decided_by = NULL, decision = 'allow', decided_at = ? WHERE id = ?`,
    ).run(new Date().toISOString(), a);
    expect(approvals.get(a)?.decidedBy).toBeNull();
  });
});

describe('Historical job modes', () => {
  it('a fire without a per-turn choice uses the ordinary policy', () => {
    const db = new DatabaseCtor(':memory:');
    try {
      const delega = new Delega(db);
      const turns = new TurnStore(db);
      const jobs = new JobStore(db, () => new Date('2026-06-15T05:00:00Z'));

      const yolo = jobs.addOnce({
        timezone: 'Europe/Rome',
        channel: 'cli',
        goal: 'una sola',
        delegation: 'yolo',
      });
      const manuale = jobs.addOnce({ timezone: 'Europe/Rome', channel: 'cli', goal: 'una sola' });
      const auto = jobs.addOnce({
        timezone: 'Europe/Rome',
        channel: 'cli',
        goal: 'una sola',
        delegation: 'auto',
      });

      turns.create(riga({ id: 'fire-yolo', sessionId: 'job-sess', jobId: yolo.id }));
      turns.create(riga({ id: 'fire-manuale', sessionId: 'job-sess', jobId: manuale.id }));
      turns.create(riga({ id: 'fire-auto', sessionId: 'job-sess', jobId: auto.id }));
      turns.create(riga({ id: 'senza-job', sessionId: 'job-sess' }));

      expect(delega.modo('fire-yolo')).toBe('manual');
      expect(delega.modo('fire-manuale')).toBe('manual');
      expect(delega.modo('fire-auto')).toBe('manual');
      expect(delega.modo('senza-job')).toBe('manual');
      expect(delega.modo('mai-visto')).toBe('manual');
    } finally {
      db.close();
    }
  });

  it('an independent per-turn choice is still recorded and revocable', () => {
    const db = new DatabaseCtor(':memory:');
    try {
      const delega = new Delega(db);
      const turns = new TurnStore(db);
      const jobs = new JobStore(db, () => new Date('2026-06-15T05:00:00Z'));
      const job = jobs.addOnce({
        timezone: 'Europe/Rome',
        channel: 'cli',
        goal: 'una sola',
        delegation: 'yolo',
      });
      turns.create(riga({ id: 'fire', sessionId: 'job-sess', jobId: job.id }));
      expect(delega.modo('fire')).toBe('manual');
      delega.metti('fire', 'auto', 'owner', new Date());
      expect(delega.modo('fire')).toBe('auto');
      delega.metti('fire', 'manual', 'owner', new Date());
      expect(delega.modo('fire')).toBe('manual');
    } finally {
      db.close();
    }
  });
});
