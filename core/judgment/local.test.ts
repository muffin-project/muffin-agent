import { describe, expect, it, vi } from 'vitest';
import { confidenceOf, judgeSchema, LocalJudgePort } from './local.js';
import { JudgmentError, type JudgmentQuestion, type ScoreQuestion } from './port.js';

const noul: JudgmentQuestion = {
  id: 'secret-id-never-sent',
  kind: 'noul',
  question: 'Is it heavy?',
  yes: 'a death',
  no: 'a bar',
};
const choice: JudgmentQuestion = {
  id: 'kind',
  kind: 'choice',
  question: 'Which?',
  options: { loss: 'a loss', leisure: 'fun' },
};
const score: ScoreQuestion = {
  id: 'rubric-id-never-sent',
  kind: 'score',
  question: 'How much weight does this carry?',
  rubric: ['neutral', 'mentionable', 'significant'],
};

type Seen = { url: string; headers: Headers; body: Record<string, any> };

function server(reply: unknown, status = 200) {
  const seen: Seen[] = [];
  const fetch = (async (input: unknown, init?: RequestInit) => {
    const req = new Request(input as string | Request, init);
    seen.push({ url: req.url, headers: req.headers, body: (await req.json()) as Seen['body'] });
    return status === 200
      ? Response.json({
          model: 'served-model',
          choices: [
            { message: { content: typeof reply === 'string' ? reply : JSON.stringify(reply) } },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 9 },
        })
      : new Response('boom', { status });
  }) as typeof globalThis.fetch;
  return { seen, fetch };
}

const port = (
  fetch: typeof globalThis.fetch,
  over: Partial<ConstructorParameters<typeof LocalJudgePort>[0]> = {},
) =>
  new LocalJudgePort({
    baseUrl: 'http://127.0.0.1:11434/v1/',
    model: 'm',
    apiKey: null,
    fetch,
    ...over,
  });

describe('LocalJudgePort', () => {
  it.each([
    ['userinfo', 'http://fixture:synthetic-url-marker@127.0.0.1:11434/v1'],
    ['unsupported scheme', 'file:///tmp/synthetic-judge-endpoint'],
  ])('refuses %s before an HTTP request', (_label, baseUrl) => {
    const fetch = vi.fn(async () => new Response(null, { status: 500 }));
    expect(() => port(fetch, { baseUrl })).toThrow(/HTTP\(S\) endpoint without credentials/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps transport and response diagnostics free of raw error text', async () => {
    const state = {};
    const questions = [noul];
    const rejects = async () => {
      throw new Error('synthetic transport marker');
    };
    const malformed = async () => new Response('synthetic response marker');
    await expect(port(rejects).judge({ state, questions })).rejects.toMatchObject({
      failure: { kind: 'connection', detail: 'could not connect to the configured endpoint' },
    });
    await expect(port(malformed).judge({ state, questions })).rejects.toMatchObject({
      failure: { kind: 'unknown', detail: 'could not read the configured endpoint response' },
    });
  });

  it('refuses an already cancelled request before calling fetch', async () => {
    const fetch = vi.fn(server({ q1: { yes_percent: 10 } }).fetch);
    const signal = AbortSignal.abort(new Error('synthetic cancellation detail'));
    await expect(port(fetch).judge({ state: {}, questions: [noul], signal })).rejects.toMatchObject(
      {
        failure: { kind: 'abort', detail: 'request aborted' },
      },
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['abort', 'timeout'] as const)('settles a stalled HTTP body on %s', async (kind) => {
    vi.useFakeTimers();
    let closeBody: (() => void) | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        closeBody = () => controller.close();
      },
    });
    const response = new Response(body);
    const read = vi.spyOn(response, 'json');
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => response);
    const caller = new AbortController();
    const outcome = port(fetch, { timeoutMs: 20 })
      .judge({ state: {}, questions: [noul], signal: caller.signal })
      .catch((error: unknown) => error);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledOnce();
      if (kind === 'abort') caller.abort(new Error('synthetic cancellation detail'));
      await vi.advanceTimersByTimeAsync(kind === 'timeout' ? 20 : 0);
      expect(await Promise.race([outcome, Promise.resolve('body still pending')])).toMatchObject({
        failure: {
          kind,
          detail: kind === 'abort' ? 'request aborted' : 'no answer within 20ms',
        },
      });
      expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    } finally {
      closeBody?.();
      await outcome;
      vi.useRealTimers();
    }
  });

  it('sends one schema-constrained request, no Authorization, no question id', async () => {
    const s = server({
      q1: { yes_percent: 90 },
      q2: { option_percent: { loss: 80, leisure: 20 } },
      q3: { option_percent: { level_0: 10, level_1: 0, level_2: 30 } },
    });
    const questions = [noul, choice, score];
    const verdict = await port(s.fetch).judge({ state: { event: 'x' }, questions });
    expect(s.seen).toHaveLength(1);
    const req = s.seen[0];
    expect(req?.url).toBe('http://127.0.0.1:11434/v1/chat/completions');
    expect(req?.headers.get('authorization')).toBeNull();
    expect(req?.body['response_format']).toMatchObject({
      type: 'json_schema',
      json_schema: {
        strict: true,
        schema: {
          required: ['q1', 'q2', 'q3'],
          properties: {
            q3: {
              required: ['option_percent'],
              properties: {
                option_percent: { required: ['level_0', 'level_1', 'level_2'] },
              },
            },
          },
        },
      },
    });
    expect(req?.body['temperature']).toBe(0);
    expect(JSON.stringify(req?.body)).not.toContain('secret-id-never-sent');
    expect(JSON.stringify(req?.body)).not.toContain(score.id);
    expect(req?.body['messages'][1].content).toContain('{"event":"x"}');
    expect(req?.body['messages'][1].content).toContain(
      'level_0: neutral\n  level_1: mentionable\n  level_2: significant',
    );
    expect(verdict.answers['secret-id-never-sent']).toEqual({ kind: 'noul', probability: 0.9 });
    expect(verdict.answers['kind']).toMatchObject({ kind: 'choice', choice: 'loss' });
    const weight = verdict.answers[score.id];
    expect(weight?.kind === 'score' && weight.score).toBeCloseTo(1.5, 10);
    expect(weight?.kind === 'score' && weight.confidence).toBeCloseTo(
      1 + (0.25 * Math.log(0.25) + 0.75 * Math.log(0.75)) / Math.log(3),
      10,
    );
    expect(verdict).toMatchObject({
      provider: 'openai-compat',
      model: 'm',
      usage: { inputTokens: 120, outputTokens: 9 },
    });
  });

  it('uses the rubric midpoint for all-zero mass and rejects a missing level', async () => {
    const allZero = server({
      q1: { option_percent: { level_0: 0, level_1: 0, level_2: 0 } },
    });
    const verdict = await port(allZero.fetch).judge({ state: {}, questions: [score] });
    expect(verdict.answers[score.id]).toMatchObject({ kind: 'score', score: 1 });
    const weight = verdict.answers[score.id];
    expect(weight?.kind === 'score' && weight.confidence).toBeCloseTo(0, 10);

    const incomplete = server({ q1: { option_percent: { level_0: 50, level_1: 50 } } });
    await expect(
      port(incomplete.fetch).judge({ state: {}, questions: [score] }),
    ).rejects.toMatchObject({ failure: { kind: 'api', detail: 'score answer missing an option' } });
  });

  it('sends a bearer only when it has a key, and merges extraBody last', async () => {
    const s = server({ q1: { yes_percent: 10 } });
    await port(s.fetch, { apiKey: 'k-1', extraBody: { reasoning_effort: 'none' } }).judge({
      state: {},
      questions: [noul],
    });
    expect(s.seen[0]?.headers.get('authorization')).toBe('Bearer k-1');
    expect(s.seen[0]?.body['reasoning_effort']).toBe('none');
  });

  it('normalises a choice distribution and clamps percentages', async () => {
    const s = server({
      q1: { yes_percent: 250 },
      q2: { option_percent: { loss: 30, leisure: 10 } },
    });
    const v = await port(s.fetch).judge({ state: {}, questions: [noul, choice] });
    expect(v.answers['secret-id-never-sent']).toEqual({ kind: 'noul', probability: 1 });
    const c = v.answers['kind'];
    expect(c?.kind === 'choice' && c.probabilities['loss']).toBeCloseTo(0.75, 10);
    expect(c?.kind === 'choice' && c.probabilities['leisure']).toBeCloseTo(0.25, 10);
  });

  it('turns every failure into a typed JudgmentError, never a repaired answer', async () => {
    const q = [noul];
    await expect(
      port(server('not json').fetch).judge({ state: {}, questions: q }),
    ).rejects.toMatchObject({
      failure: { kind: 'api' },
    });
    await expect(
      port(server({ q1: {} }).fetch).judge({ state: {}, questions: q }),
    ).rejects.toMatchObject({
      failure: { kind: 'api' },
    });
    await expect(
      port(server({}, 500).fetch).judge({ state: {}, questions: q }),
    ).rejects.toMatchObject({
      failure: { kind: 'api', detail: 'HTTP 500' },
    });
    const refused = (async () => {
      throw new Error('ECONNREFUSED');
    }) as typeof globalThis.fetch;
    await expect(port(refused).judge({ state: {}, questions: q })).rejects.toMatchObject({
      failure: { kind: 'connection' },
    });
    const hang = ((_u: unknown, init?: RequestInit) =>
      new Promise((_r, rej) => {
        init?.signal?.addEventListener('abort', () => rej(new Error('aborted')));
      })) as typeof globalThis.fetch;
    const err = await port(hang, { timeoutMs: 20 })
      .judge({ state: {}, questions: q })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JudgmentError);
    expect((err as JudgmentError).failure.kind).toBe('timeout');
  });
});

describe('judgeSchema', () => {
  it('uses only keywords llama.cpp compiles: integers, enums-by-property, required, no additionalProperties:true', () => {
    const text = JSON.stringify(judgeSchema([noul, choice, score]));
    for (const unsupported of ['pattern', 'oneOf', 'anyOf', '$ref', 'format', '"number"'])
      expect(text).not.toContain(unsupported);
    expect(text).not.toContain('"additionalProperties":true');
  });
});

describe('confidenceOf', () => {
  it('is 1 on a single peak and 0 when flat', () => {
    expect(confidenceOf({ a: 1, b: 0 })).toBe(1);
    expect(confidenceOf({ a: 0.5, b: 0.5 })).toBeCloseTo(0, 10);
    expect(confidenceOf({ a: 0.9, b: 0.1 })).toBeGreaterThan(0.4);
  });
});
