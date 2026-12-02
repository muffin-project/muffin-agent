import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runInit } from '../cli/init.js';
import { type LoopDeps, runTurn } from './loop.js';
import type { ChatCall, ChatResult, Message, Provider } from './providers/types.js';
import { buildRuntime } from './runtime.js';

/**
 * The model's encrypted reasoning survives from one turn to the next, through
 * the production assembly: the answer's reasoning is written with its session
 * row (verbatim) and comes back on the assistant message of the next turn.
 *
 * Without this wiring `providerMetadata` lives only inside a turn, and an
 * adapter that replays reasoning (xAI Responses, A10) would do it between tool
 * steps and never between turns — green adapter tests, no effect in production.
 */

// A ciphertext shape no redaction would touch, with the characters real ones carry.
const REASONING = {
  type: 'reasoning',
  id: 'rs_1',
  summary: [],
  encrypted_content: 'Hfq+g7jQ/kb0Z3v1AAAA==',
};

class Scripted implements Provider {
  readonly kind = 'openai-compat' as const;
  readonly calls: Message[][] = [];
  async chat(call: ChatCall): Promise<ChatResult> {
    this.calls.push(call.messages.map((m) => ({ ...m })));
    return {
      text: `risposta ${this.calls.length}`,
      toolCalls: [],
      stopReason: 'end',
      usage: { inputTokens: 3, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
      model: 'grok-4.7',
      providerMetadata: { reasoning: { provider: 'xai-responses', details: [REASONING] } },
    };
  }
}

describe('reasoning between turns', () => {
  it('is persisted with the answer and handed back on the next turn', async () => {
    const home = mkdtempSync(join(tmpdir(), 'muffin-reasoning-turns-'));
    runInit({ home, apiKey: 'sk-never-called' });
    const runtime = buildRuntime(home, mkdtempSync(join(tmpdir(), 'muffin-reasoning-ws-')));
    const provider = new Scripted();
    const deps: LoopDeps = { ...runtime.deps, provider };
    const session = runtime.deps.sessions.open('reasoning-turns');
    const turn = (text: string) =>
      runTurn(deps, {
        principal: { kind: 'owner', connector: 'cli', externalId: 'local' },
        tenant: 'host',
        surface: 'cli',
        session,
        text,
      });
    await turn('primo');
    await turn('secondo');
    runtime.close();

    // On disk, byte for byte.
    const rows = readFileSync(session.file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { role: string; providerMetadata?: unknown });
    const answer = rows.find((row) => row.role === 'assistant');
    expect(answer?.providerMetadata).toEqual({
      reasoning: { provider: 'xai-responses', details: [REASONING] },
    });

    // And back on the wire of the second turn, on the assistant message it belongs to.
    const second = provider.calls[1] ?? [];
    const history = second.find(
      (m) =>
        m.role === 'assistant' &&
        m.content.some((b) => b.type === 'text' && b.text === 'risposta 1'),
    );
    expect(history?.providerMetadata?.reasoning).toEqual({
      provider: 'xai-responses',
      details: [REASONING],
    });
    // The first turn had nothing to hand back.
    expect(provider.calls[0]?.some((m) => m.providerMetadata?.reasoning !== undefined)).toBe(false);
  });
});
