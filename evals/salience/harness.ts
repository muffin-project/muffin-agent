import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import DatabaseCtor from 'better-sqlite3';
import type { LoopDeps } from '../../agent/loop.js';
import { CONSERVATIVE } from '../../agent/profiles/profile.js';
import type { ChatCall, ChatResult, Provider } from '../../agent/providers/types.js';
import { makeJobRunner } from '../../agent/scheduler-run.js';
import { MemoryStore } from '../../core/memory/store.js';
import { createDecide } from '../../core/policy/decide.js';
import { POLICY_FLOOR } from '../../core/policy/matrix.js';
import { JobFireStore } from '../../core/scheduler/job-fires.js';
import { JobStore, type NewJob } from '../../core/scheduler/jobs.js';
import { RoutineJudgmentStore } from '../../core/scheduler/routine-judgment.js';
import { SessionStore } from '../../core/session/store.js';
import { JsonlExporter, SimpleTracer } from '../../core/tracing/tracer.js';
import { TurnStore } from '../../core/turns/store.js';
import { TodoStore } from '../../core/turns/todo.js';
import { MORNING, ROUTINE_GOAL } from './fixtures.js';

/**
 * Il banco comune delle prove sulla salienza delle routine: **il motore di
 * produzione** (`makeJobRunner` → `runTurn` → recall → contesto) su una memoria
 * `:memory:` inventata. Lo usano il test deterministico (`routine.test.ts`, il
 * modello è un finto che registra la richiesta) e la prova dal vivo (`live.ts`,
 * il modello è vero).
 */

export class Capture implements Provider {
  readonly kind = 'openai-compat' as const;
  readonly calls: ChatCall[] = [];
  async chat(call: ChatCall): Promise<ChatResult> {
    this.calls.push(call);
    return {
      text: 'ok',
      toolCalls: [],
      stopReason: 'end',
      usage: { inputTokens: 3, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
      model: 'test',
    };
  }
  /** Tutto il testo che il modello ha ricevuto nell'unica chiamata. */
  seen(): string {
    const call = this.calls[0];
    if (!call) throw new Error('il modello non è stato chiamato');
    return JSON.stringify([call.system, call.messages]);
  }
}

export type Setup = (store: MemoryStore) => unknown;

export type RoutineSpec = {
  channel: string;
  origin?: NewJob['origin'];
  createdAt?: Date;
  deviationPolicy?: NewJob['deviationPolicy'];
  routineFamily?: NewJob['routineFamily'];
  briefSources?: LoopDeps['briefSources'];
  perJobUsd?: number;
};

export function buildRoutine<P extends Provider>(
  setup: Setup,
  spec: RoutineSpec,
  provider: P,
  extra: Partial<LoopDeps> = {},
  goal: string = ROUTINE_GOAL,
) {
  const home = mkdtempSync(join(tmpdir(), 'muffin-salience-'));
  const db = new DatabaseCtor(':memory:');
  const store = new MemoryStore(db);
  const { channel, createdAt, origin } = spec;
  const judgment = new RoutineJudgmentStore(db, () => MORNING);
  const clock = createdAt === undefined ? undefined : () => createdAt;
  const jobs = new JobStore(db, clock);
  setup(store);
  const deps: LoopDeps = {
    provider,
    profile: CONSERVATIVE,
    model: 'test-model',
    tools: [],
    decide: createDecide({
      matrix: POLICY_FLOOR,
      capabilities: new Map(),
      budgetExhausted: () => false,
      hardened: true,
    }),
    capabilities: new Map(),
    tracer: new SimpleTracer(new JsonlExporter(home)),
    sessions: new SessionStore(home),
    turns: new TurnStore(db, clock),
    jobs,
    todos: new TodoStore(db),
    budgetExhausted: () => false,
    systemPrompts: { owner: 'Sei Muffin.', group: 'Sei Muffin, ospite in un gruppo.' },
    memory: { store, recall: { store } },
    timeZone: 'Europe/Rome',
    now: () => MORNING,
    workMessageOwner: () => ({ userId: 111, chatId: 111 }),
    routineJudgment: judgment,
    ...(spec.briefSources === undefined ? {} : { briefSources: spec.briefSources }),
    ...extra,
  };
  const job = jobs.add({
    cron: '30 7 * * *',
    timezone: 'Europe/Rome',
    goal,
    channel,
    ...(origin === undefined ? {} : { origin }),
    ...(spec.deviationPolicy === undefined ? {} : { deviationPolicy: spec.deviationPolicy }),
    ...(spec.routineFamily === undefined ? {} : { routineFamily: spec.routineFamily }),
    ...(spec.routineFamily === 'morning_brief' ? { oncePerLocalDay: true } : {}),
    ...(spec.perJobUsd === undefined ? {} : { perJobUsd: spec.perJobUsd }),
  });
  return {
    db,
    deps,
    provider,
    store,
    judgment,
    job,
    go: () =>
      makeJobRunner(deps, new JobFireStore(db), null, null, { jobMonthUsd: () => 999 })(
        job,
        undefined,
      ),
  };
}
