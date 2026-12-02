import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatResult, Provider } from '../../agent/providers/types.js';
import { startFakeProvider } from '../acceptance/provider.js';
import { PROBES } from './probes.js';
import { buildJudgePrompt, type ModelTarget, runEval } from './run.js';

const OUT_DIRS: string[] = [];
afterEach(() => {
  for (const dir of OUT_DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratchOutDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'muffin-character-greeting-'));
  OUT_DIRS.push(dir);
  return dir;
}

describe('greeting judge context', () => {
  it('gives the greeting judge each synthetic context without treating seeded replies as responses', () => {
    const first = PROBES.find((probe) => probe.id === 'first-meeting-real');
    const returning = PROBES.find((probe) => probe.id === 'greeting-known-thread');
    if (!first || !returning) throw new Error('greeting probe missing');
    const greeting = 'owner: Ciao\n\nagente: Ciao! Che mi racconti?';
    const empty = buildJudgePrompt(first, greeting);
    const known = buildJudgePrompt(returning, greeting);
    expect(empty.user).toContain('primo incontro, senza ricordi o turni precedenti');
    expect(empty.user).not.toContain('Nebbia e Spillo');
    expect(known.user).toContain(returning.seedTurns?.[0]?.text);
    expect(known.user).toContain(returning.seedTurns?.[1]?.text);
    expect(known.user.split('Trascrizione (')[1]).not.toContain('Nebbia e Spillo');
    expect(known.user).toContain(greeting);
  });
});

it('runs the empty-home greeting first and wires the previous thread into the returning greeting', async () => {
  const fake = await startFakeProvider({
    main: [{ text: 'Ciao.' }, { text: 'Ciao! Il gatto di carta ha trovato un nome?' }],
  });
  const target: ModelTarget = {
    label: 'greeting-fixture',
    provider: 'openai-compat',
    baseUrl: fake.baseUrl,
    model: 'greeting-fixture',
    apiKeyEnv: 'MUFFIN_CHARACTER_GREETING_FIXTURE_KEY',
  };
  const judgeProvider: Provider = {
    kind: 'openai-compat',
    async chat(): Promise<ChatResult> {
      return {
        text: '{"judgements":[{"property":"greeting_opening","verdict":"pass","evidence":"fixture"}]}',
        toolCalls: [],
        stopReason: 'end',
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        model: 'greeting-fixture',
      };
    },
  };
  process.env.MUFFIN_CHARACTER_GREETING_FIXTURE_KEY = 'synthetic-only';
  try {
    const result = await runEval(
      {
        models: [target],
        judge: target,
        dryRun: false,
        // Selection order must not replace the catalog's empty-Home-first order.
        probeIds: ['greeting-known-thread', 'first-meeting-real'],
        outDir: scratchOutDir(),
      },
      { judgeProvider },
    );
    OUT_DIRS.push(...result.homes);
    const requests = fake.main();
    expect(requests).toHaveLength(2);
    expect(requests[0]?.transcript).toContain('questo è il primo scambio del filo');
    expect(requests[0]?.transcript).not.toContain('Nebbia e Spillo');
    expect(requests[1]?.transcript).toContain('Nebbia e Spillo');
    expect(requests[1]?.transcript).not.toContain('questo è il primo scambio del filo');
    expect(result.report).toContain('ripete soltanto il saluto');
  } finally {
    delete process.env.MUFFIN_CHARACTER_GREETING_FIXTURE_KEY;
    await fake.close();
  }
}, 60_000);
