import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { createDecide } from '../core/policy/decide.js';
import { POLICY_FLOOR } from '../core/policy/matrix.js';
import type { CapabilityDecl, Principal } from '../core/policy/types.js';
import { SessionStore } from '../core/session/store.js';
import { JsonlExporter, SimpleTracer } from '../core/tracing/tracer.js';
import { TurnStore } from '../core/turns/store.js';
import { TodoStore } from '../core/turns/todo.js';
import { type LoopDeps, runTurn } from './loop.js';
import { CONSERVATIVE } from './profiles/profile.js';
import type { ChatCall, ChatResult, Provider } from './providers/types.js';

const owner: Principal = { kind: 'owner', connector: 'cli', externalId: 'local' };
const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };

describe('history window past MAX_HISTORY_TURNS', () => {
  it('the announcement has no counter and the first kept message moves in steps, not every turn', async () => {
    const home = mkdtempSync(join(tmpdir(), 'muffin-history-step-'));
    const db = new DatabaseCtor(':memory:');
    const seen: ChatCall[] = [];
    const provider: Provider = {
      kind: 'openai-compat',
      chat: async (call): Promise<ChatResult> => {
        seen.push(call);
        return {
          text: `r${seen.length}`,
          toolCalls: [],
          stopReason: 'end',
          usage,
          model: 'test-model',
        };
      },
    };
    const capabilities = new Map<string, CapabilityDecl>();
    const sessions = new SessionStore(home);
    const deps: LoopDeps = {
      provider,
      profile: { ...CONSERVATIVE, recovery: [] },
      model: 'test-model',
      tools: [],
      capabilities,
      decide: createDecide({
        matrix: POLICY_FLOOR,
        capabilities,
        budgetExhausted: () => false,
        hardened: true,
      }),
      tracer: new SimpleTracer(new JsonlExporter(home)),
      sessions,
      turns: new TurnStore(db),
      todos: new TodoStore(db),
      budgetExhausted: () => false,
      systemPrompts: { owner: 'Sei Muffin.', group: 'Sei Muffin, ospite.' },
    };
    const session = sessions.open('history-step');
    for (let t = 1; t <= 45; t++) {
      await runTurn(deps, {
        principal: owner,
        tenant: 'host',
        surface: 'cli',
        session,
        text: `messaggio ${t}`,
      });
    }
    const text = (c: ChatCall, i: number) => JSON.stringify(c.messages[i]?.content ?? '');
    const withCut = seen.filter((c) => text(c, 0).includes('non sono nel contesto'));
    expect(withCut.length).toBeGreaterThan(20);
    // Same bytes on every request: no count that grows.
    expect(new Set(withCut.map((c) => text(c, 0))).size).toBe(1);
    expect(text(withCut[0]!, 0)).not.toMatch(/\d/);
    // The message right after it changes at most once per step (20 messages = 10 turns).
    expect(new Set(withCut.map((c) => text(c, 1))).size).toBeLessThanOrEqual(3);
  });
});
