import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { sessionHistoryForOwner } from '../../../agent/loop/private-history.js';
import { loadConfig, saveConfig } from '../../../core/config/config.js';
import { SessionStore } from '../../../core/session/store.js';
import { install } from '../harness.js';
import { startFakeProvider } from '../provider.js';
import { startFakeTelegram } from '../telegram.js';

it('keeps the served provider receipt across restart within the original pairing', async () => {
  const originalOwner = '4242';
  const nextOwner = '4343';
  const firstInput = 'Domanda privata con marcatore INDACO-137.';
  const fallbackAnswer = 'Risposta sintetica del ripiego CALCE-138.';
  const primaryAnswer = 'Risposta sintetica del primario.';
  const fallbackModel = 'fixture-a2-fallback';
  const numericModelInput = 'Controllo con un modello numerico nella risposta.';
  const telegram = await startFakeTelegram();
  const fallback = await startFakeProvider({ main: () => ({ text: fallbackAnswer }) });
  const inst = await install({
    compiled: true,
    env: { MUFFIN_EXEC_LOCAL: '0' },
    failMain: [{ status: 503 }],
    main: (request) =>
      request.transcript.includes(numericModelInput)
        ? { text: primaryAnswer, reportedModel: 123 }
        : { text: primaryAnswer },
  });
  let gateway: Awaited<ReturnType<typeof inst.gateway>> | undefined;
  try {
    const muffin = async (args: string[], input?: string) => {
      const result = await inst.muffin(args, input);
      expect(result.code, [result.out, result.err].join('\n')).toBe(0);
      return result;
    };
    const pairing = (id: string) =>
      muffin(['surface', 'enable', 'telegram', '--api-base', telegram.url, '--owner', id]);
    const start = async () => {
      gateway = await inst.gateway();
      await gateway.waitFor(/telegram: connesso/, 20_000);
    };
    const stop = async () => {
      await gateway?.stop();
      gateway = undefined;
    };
    const ask = async (text: string, answer: string) => {
      const result = await muffin(['repl', '--no-stream'], `${text}\n/exit\n`);
      expect(result.err).not.toContain('hatch MUFFIN_EXEC_LOCAL=1');
      expect(result.out).toContain(answer);
    };
    const read = () => {
      const sessions = new SessionStore(inst.home);
      return sessions.read(sessions.open('owner'));
    };
    const answerFrom = (binding: string) =>
      sessionHistoryForOwner(read(), binding).visible.find(
        (row) => row.role === 'assistant' && row.content === fallbackAnswer,
      );
    const transcript = join(inst.home, 'sessions', 'owner.jsonl');

    await muffin(['model', 'embed', 'off']);
    await muffin(['fallback', 'add', 'local', fallbackModel, '--url', fallback.baseUrl]);
    await muffin(['secret', 'set', 'telegram_token'], '123456:fixture-only');
    const config = loadConfig(inst.home);
    saveConfig(
      {
        ...config,
        auxiliary: { compaction: 'off', extraction: 'off', rerank: 'off', judge: 'off' },
      },
      inst.home,
    );
    await pairing(originalOwner);

    await start();
    await ask(firstInput, fallbackAnswer);
    await stop();
    expect(inst.provider.main()).toHaveLength(1);
    expect(fallback.main()).toHaveLength(1);
    expect(fallback.main()[0]?.model).toBe(fallbackModel);

    const originalBinding = `telegram:${originalOwner}`;
    const originalAnswer = answerFrom(originalBinding);
    expect(originalAnswer?.content).toBe(fallbackAnswer);
    expect
      .soft(originalAnswer, 'the final reply has a durable receipt for the route that served it')
      .toMatchObject({
        providerReceipt: {
          kind: 'openai-compat',
          linkFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
          requestedModel: fallbackModel,
          reportedModel: fallbackModel,
        },
      });
    if (originalAnswer !== undefined) {
      const [orphaned] = sessionHistoryForOwner([originalAnswer], originalBinding).visible;
      expect(orphaned).not.toHaveProperty('providerReceipt');
    }
    const prefix = readFileSync(transcript);
    expect(prefix.toString()).not.toContain(fallback.baseUrl);

    await muffin(['fallback', 'reset']);
    await start();
    await ask('Seconda richiesta dopo il riavvio.', primaryAnswer);
    const samePairing = inst.provider.main().at(-1)?.transcript ?? '';
    expect(samePairing).toContain(firstInput);
    expect(samePairing).toContain(fallbackAnswer);
    expect(samePairing).not.toContain(fallbackModel);
    expect(fallback.main()).toHaveLength(1);
    expect(answerFrom(originalBinding)).toEqual(originalAnswer);

    await stop();
    await pairing(nextOwner);
    await start();
    await ask('Prima richiesta con una nuova associazione.', primaryAnswer);
    const changedPairing = inst.provider.main().at(-1)?.transcript ?? '';
    expect(changedPairing).not.toContain(firstInput);
    expect(changedPairing).not.toContain(fallbackAnswer);
    expect(changedPairing).not.toContain(fallbackModel);
    expect(answerFrom(`telegram:${nextOwner}`)).toBeUndefined();
    expect(answerFrom(originalBinding)).toEqual(originalAnswer);
    expect(readFileSync(transcript).subarray(0, prefix.length)).toEqual(prefix);
    // The compatible server echoes the requested model id. A misconfigured
    // id must not turn an endpoint string into durable receipt metadata.
    await stop();
    const endpointShapedModel = 'https://fixture.invalid/v1';
    const currentConfig = loadConfig(inst.home);
    saveConfig(
      {
        ...currentConfig,
        models: { ...currentConfig.models, main: endpointShapedModel },
      },
      inst.home,
    );
    await start();
    const malformedInput = 'Controllo con identificatore di modello non valido.';
    await ask(malformedInput, primaryAnswer);
    expect(inst.provider.main().at(-1)?.model).toBe(endpointShapedModel);
    const rows = read();
    const ingress = rows.find((row) => row.role === 'user' && row.content === malformedInput);
    expect(ingress?.traceId).toBeDefined();
    const malformedReply = rows.find(
      (row) => row.role === 'assistant' && row.traceId === ingress?.traceId,
    );
    expect(malformedReply?.content).toBe(primaryAnswer);
    expect(malformedReply).not.toHaveProperty('providerReceipt');
    await stop();
    const numericConfig = loadConfig(inst.home);
    // Keep this fixture unmetered so billing stays out of receipt validation.
    saveConfig(
      {
        ...numericConfig,
        provider: {
          ...numericConfig.provider,
          baseUrl: inst.provider.baseUrl.replace('[::1]', 'localhost'),
        },
        models: { ...numericConfig.models, main: fallbackModel },
      },
      inst.home,
    );
    await start();
    await ask(numericModelInput, primaryAnswer);
    const numericRows = read();
    const numericIngress = numericRows.find(
      (row) => row.role === 'user' && row.content === numericModelInput,
    );
    expect(numericIngress?.traceId).toBeDefined();
    const numericReply = numericRows.find(
      (row) => row.role === 'assistant' && row.traceId === numericIngress?.traceId,
    );
    expect(numericReply?.content).toBe(primaryAnswer);
    expect(numericReply).not.toHaveProperty('providerReceipt');
    expect(telegram.messages()).toHaveLength(0);
  } finally {
    await gateway?.stop();
    await inst.cleanup();
    await fallback.close();
    await telegram.close();
  }
}, 100_000);
