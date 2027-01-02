import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runInit } from '../../cli/init.js';
import { loadConfig } from '../../core/config/config.js';
import { providerChain } from './chain.js';
import { connectionProvider } from './configured.js';
import { type ChatCall, type Message, ProviderError, type StreamEvent } from './types.js';
import { XAI_REASONING_PROVIDER, XaiResponsesProvider } from './xai-responses.js';

/**
 * The xAI adapter on the Responses API (A10). Wire facts, each from docs.x.ai
 * (Reasoning · Best practices · Troubleshooting reasoning · Prompt caching):
 * stateless means `store: false` + `include: ["reasoning.encrypted_content"]`,
 * every reasoning item goes back unchanged and ahead of what it came with, and
 * a follow-up that loses one still returns 200 — so only the request body can
 * prove it, and these tests read the body.
 */

const MODEL = 'grok-4.7';
const READ = {
  name: 'read_file',
  description: 'Read a file',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
};
const CALL: ChatCall = {
  model: MODEL,
  maxOutputTokens: 321,
  stream: false,
  system: [{ type: 'text', text: 'Sei Muffin.' }],
  tools: [READ],
  conversation: 'telegram:42',
  messages: [
    { role: 'user', origin: 'owner', content: [{ type: 'text', text: 'Leggi il file.' }] },
  ],
};

// Real-shaped items: every field xAI sends travels back, not just the ones we know.
const REASONING = {
  type: 'reasoning',
  id: 'rs_9f2c',
  summary: [],
  encrypted_content: 'Hfq+g7jQ/kb0Z3v1==',
  status: 'completed',
};
const CALL_ITEM = {
  type: 'function_call',
  id: 'fc_1',
  call_id: 'call-5faadddf-0',
  name: 'read_file',
  arguments: '{"path":"a.txt"}',
  status: 'completed',
};
const MESSAGE = {
  type: 'message',
  id: 'msg_1',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text: 'Fatto.', annotations: [] }],
};

function responseObject(output: unknown[], overrides: Record<string, unknown> = {}) {
  return {
    id: 'resp_1',
    object: 'response',
    status: 'completed',
    model: MODEL,
    output,
    usage: {
      input_tokens: 3000,
      input_tokens_details: { cached_tokens: 2800 },
      output_tokens: 40,
      output_tokens_details: { reasoning_tokens: 25 },
    },
    ...overrides,
  };
}

const event = (type: string, fields: Record<string, unknown> = {}) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: 1, ...fields })}\n\n`;
const completed = (output: unknown[], overrides?: Record<string, unknown>) =>
  event('response.completed', { response: responseObject(output, overrides) });
const sse = (events: string[]) =>
  new Response(events.join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });

function harness(replies: Array<() => Response>) {
  const requests: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const provider = new XaiResponsesProvider(
    'xai-test-key',
    undefined,
    {},
    {
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        requests.push({
          url: String(input),
          headers: new Headers(init?.headers),
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        });
        const next = replies.shift();
        if (!next) throw new Error('unexpected request');
        return next();
      }) as typeof fetch,
    },
  );
  return { provider, requests };
}

async function collect(events: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}

const inputOf = (body: unknown): Array<Record<string, unknown>> =>
  (body as { input: Array<Record<string, unknown>> }).input;

const key = (conversation: string) =>
  createHash('sha256').update(conversation).digest('hex').slice(0, 32);

describe('the request', () => {
  it('is stateless and asks for the ciphertext, on /responses, with the cache routing', async () => {
    const { provider, requests } = harness([() => sse([completed([MESSAGE])])]);
    await provider.chat(CALL);
    const [request] = requests;
    expect(request?.url).toBe('https://api.x.ai/v1/responses');
    expect(request?.body).toMatchObject({
      model: MODEL,
      store: false,
      stream: true,
      include: ['reasoning.encrypted_content'],
      max_output_tokens: 321,
      prompt_cache_key: key('telegram:42'),
      tool_choice: 'auto',
    });
    expect(request?.body).not.toHaveProperty('previous_response_id');
    expect(request?.headers.get('x-grok-conv-id')).toBe(key('telegram:42'));
    expect(request?.headers.get('authorization')).toBe('Bearer xai-test-key');
  });

  it('puts the system text first, tools flat, and the default effort at low on grok-4.7', async () => {
    const { provider, requests } = harness([() => sse([completed([MESSAGE])])]);
    await provider.chat(CALL);
    const body = requests[0]?.body as {
      input: Array<Record<string, unknown>>;
      tools: Array<Record<string, unknown>>;
      reasoning?: { effort?: string };
    };
    expect(body.input[0]).toEqual({ role: 'system', content: 'Sei Muffin.' });
    expect(body.input[1]).toMatchObject({ role: 'user' });
    expect(body.tools[0]).toMatchObject({ type: 'function', name: 'read_file' });
    expect(body.tools[0]).not.toHaveProperty('namespace');
    // xAI's own default on grok-4.7 is `high`: omitting the field would be the silent cost.
    expect(body.reasoning).toEqual({ effort: 'low' });
  });

  it('sends no conversation key when there is no conversation', async () => {
    const { provider, requests } = harness([() => sse([completed([MESSAGE])])]);
    const { conversation: _none, ...bare } = CALL;
    await provider.chat(bare);
    expect(requests[0]?.body).not.toHaveProperty('prompt_cache_key');
    expect(requests[0]?.headers.get('x-grok-conv-id')).toBeNull();
  });
});

describe('the reasoning round trip', () => {
  it('stores every reasoning item exactly as received', async () => {
    const { provider } = harness([() => sse([completed([REASONING, CALL_ITEM])])]);
    const result = await provider.chat(CALL);
    expect(result.toolCalls).toEqual([
      { id: 'call-5faadddf-0', name: 'read_file', args: { path: 'a.txt' } },
    ]);
    expect(result.stopReason).toBe('tool_use');
    expect(result.providerMetadata?.reasoning).toEqual({
      provider: XAI_REASONING_PROVIDER,
      details: [REASONING],
    });
    expect(result.usage).toMatchObject({
      inputTokens: 3000,
      cacheReadTokens: 2800,
      reasoningTokens: 25,
    });
  });

  it('hands the reasoning back ahead of the call it came with, matched to its result', async () => {
    const first = harness([() => sse([completed([REASONING, CALL_ITEM])])]);
    const step = await first.provider.chat(CALL);
    const second = harness([() => sse([completed([MESSAGE])])]);
    const messages: Message[] = [
      ...CALL.messages,
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'call-5faadddf-0', name: 'read_file', input: { path: 'a.txt' } },
        ],
        providerMetadata: step.providerMetadata as NonNullable<typeof step.providerMetadata>,
      },
      {
        role: 'user',
        origin: 'tool',
        content: [{ type: 'tool_result', toolCallId: 'call-5faadddf-0', content: 'ciao' }],
      },
    ];
    await second.provider.chat({ ...CALL, messages });
    const input = inputOf(second.requests[0]?.body);
    expect(input.map((item) => item.type ?? item.role)).toEqual([
      'system',
      'user',
      'reasoning',
      'function_call',
      'function_call_output',
    ]);
    // Unchanged, down to the fields we never read.
    expect(input[2]).toEqual(REASONING);
    expect(input[3]).toMatchObject({ call_id: 'call-5faadddf-0', name: 'read_file' });
    expect(input[4]).toEqual({
      type: 'function_call_output',
      call_id: 'call-5faadddf-0',
      output: 'ciao',
    });
  });

  it('replays a previous turn’s reasoning before its answer', async () => {
    const { provider, requests } = harness([() => sse([completed([MESSAGE])])]);
    const messages: Message[] = [
      { role: 'user', origin: 'owner', content: [{ type: 'text', text: 'Primo.' }] },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'Fatto.' }],
        providerMetadata: { reasoning: { provider: XAI_REASONING_PROVIDER, details: [REASONING] } },
      },
      { role: 'user', origin: 'owner', content: [{ type: 'text', text: 'Secondo.' }] },
    ];
    await provider.chat({ ...CALL, messages });
    const input = inputOf(requests[0]?.body);
    expect(input.map((item) => item.type ?? item.role)).toEqual([
      'system',
      'user',
      'reasoning',
      'assistant',
      'user',
    ]);
  });

  it('never sends another provider’s reasoning', async () => {
    const { provider, requests } = harness([() => sse([completed([MESSAGE])])]);
    const messages: Message[] = [
      { role: 'user', origin: 'owner', content: [{ type: 'text', text: 'Primo.' }] },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'Fatto.' }],
        providerMetadata: {
          reasoning: { provider: 'openai-chatgpt', details: [{ type: 'reasoning', id: 'rs_x' }] },
        },
      },
    ];
    await provider.chat({ ...CALL, messages });
    const input = inputOf(requests[0]?.body);
    expect(input.some((item) => item.type === 'reasoning')).toBe(false);
  });

  it('is dropped by the chain when another link serves the call (another team, ADR-0110)', async () => {
    const seen: Message[][] = [];
    const link = (id: string) => ({
      id,
      label: id,
      kind: 'openai-compat' as const,
      create: () => ({
        kind: 'openai-compat' as const,
        chat: async (call: ChatCall) => {
          seen.push([...call.messages]);
          return {
            text: 'ok',
            toolCalls: [],
            stopReason: 'end' as const,
            usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
            model: id,
          };
        },
      }),
    });
    const chain = providerChain([link('xai-key-a'), link('xai-key-b')], { lane: 'main' });
    const history: Message[] = [
      { role: 'user', origin: 'owner', content: [{ type: 'text', text: 'Primo.' }] },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'Fatto.' }],
        providerMetadata: {
          link: 'xai-key-b',
          reasoning: { provider: XAI_REASONING_PROVIDER, details: [REASONING] },
        },
      },
    ];
    await chain.chat({ ...CALL, messages: history });
    // Link a is first and serves; the reasoning belongs to link b, so it is gone.
    expect(seen[0]?.[1]?.providerMetadata?.reasoning).toBeUndefined();
  });
});

describe('streaming', () => {
  it('yields text and tool-call deltas and ends with the same result chat() returns', async () => {
    const events = [
      event('response.output_item.added', {
        output_index: 1,
        item: { type: 'function_call', call_id: 'call-1', name: 'read_file', arguments: '' },
      }),
      event('response.function_call_arguments.delta', { output_index: 1, delta: '{"path":' }),
      event('response.function_call_arguments.delta', { output_index: 1, delta: '"a.txt"}' }),
      event('response.output_text.delta', { output_index: 2, delta: 'Ec' }),
      event('response.output_text.delta', { output_index: 2, delta: 'co' }),
      completed([
        REASONING,
        { ...CALL_ITEM, call_id: 'call-1' },
        { ...MESSAGE, content: [{ type: 'output_text', text: 'Ecco', annotations: [] }] },
      ]),
    ];
    const streamed = harness([() => sse(events)]);
    const out = await collect(streamed.provider.chatStream({ ...CALL, stream: true }));
    expect(out.filter((e) => e.type === 'text_delta')).toEqual([
      { type: 'text_delta', text: 'Ec' },
      { type: 'text_delta', text: 'co' },
    ]);
    expect(out.filter((e) => e.type === 'tool_call_delta')).toEqual([
      { type: 'tool_call_delta', index: 1, id: 'call-1', name: 'read_file' },
      { type: 'tool_call_delta', index: 1, argsDelta: '{"path":' },
      { type: 'tool_call_delta', index: 1, argsDelta: '"a.txt"}' },
    ]);
    const last = out.at(-1);
    expect(last?.type).toBe('done');
    const plain = harness([() => sse(events)]);
    const result = await plain.provider.chat(CALL);
    expect(last?.type === 'done' ? { ...last.result, firstTextMs: undefined } : null).toEqual({
      ...result,
      firstTextMs: undefined,
    });
  });

  it('fills the answer from output_item.done when the terminal envelope is empty', async () => {
    const { provider } = harness([
      () =>
        sse([
          event('response.output_item.done', { output_index: 0, item: REASONING }),
          event('response.output_item.done', { output_index: 1, item: MESSAGE }),
          completed([]),
        ]),
    ]);
    const result = await provider.chat(CALL);
    expect(result.text).toBe('Fatto.');
    expect(result.providerMetadata?.reasoning?.details).toEqual([REASONING]);
  });
});

describe('endings and failures', () => {
  it('reads a cut-off answer as max_tokens, and a cut-off tool call as an output error', async () => {
    const incomplete = {
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
    };
    const cut = harness([
      () =>
        sse([event('response.incomplete', { response: responseObject([MESSAGE], incomplete) })]),
    ]);
    const result = await cut.provider.chat(CALL);
    expect(result).toMatchObject({ stopReason: 'max_tokens', finishReason: 'length' });
    const badCall = { ...CALL_ITEM, arguments: '{"path":"a.t' };
    const cutCall = harness([
      () =>
        sse([event('response.incomplete', { response: responseObject([badCall], incomplete) })]),
    ]);
    const error = await cutCall.provider.chat(CALL).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).source).toBe('output');
  });

  it('classifies an HTTP 429 as a retryable transport error with its status', async () => {
    const { provider } = harness([
      () =>
        new Response(JSON.stringify({ error: { message: 'slow down' } }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '3' },
        }),
    ]);
    const error = (await provider.chat(CALL).catch((caught: unknown) => caught)) as ProviderError;
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.status).toBe(429);
    expect(error.retryable).toBe(true);
  });

  it('classifies an xAI 403 as credentials unavailable, so the chain can fail over (#1342)', async () => {
    const { provider } = harness([
      () =>
        new Response(JSON.stringify({ error: { message: 'not entitled' } }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }),
    ]);
    const error = (await provider.chat(CALL).catch((caught: unknown) => caught)) as ProviderError;
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.status).toBe(403);
    expect(error.retryable).toBe(false);
    expect(error.details).toMatchObject({ credentials: 'unavailable' });
  });

  it('turns an in-band response.failed into a provider error, not an empty answer', async () => {
    const { provider } = harness([
      () =>
        sse([
          event('response.failed', {
            response: responseObject([], {
              status: 'failed',
              error: { code: 'server_error', message: 'boom' },
            }),
          }),
        ]),
    ]);
    const error = (await provider.chat(CALL).catch((caught: unknown) => caught)) as ProviderError;
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.message).toContain('boom');
  });

  it('a stream that ends without a terminal event is a retryable provider error on chat()', async () => {
    const { provider } = harness([
      () => sse([event('response.output_text.delta', { output_index: 0, delta: 'Ec' })]),
    ]);
    const error = (await provider.chat(CALL).catch((caught: unknown) => caught)) as ProviderError;
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.retryable).toBe(true);
  });
});

describe('which adapter an xAI connection gets', () => {
  const urls = async (baseUrl: string): Promise<string[]> => {
    const home = mkdtempSync(join(tmpdir(), 'muffin-xai-adapter-'));
    runInit({ home, provider: 'openai-compat', apiKey: 'synthetic-key', baseUrl });
    const seen: string[] = [];
    const fetch = (async (input: string | URL | Request) => {
      seen.push(String(input));
      return new Response('{}', { status: 500 });
    }) as typeof globalThis.fetch;
    const provider = connectionProvider(loadConfig(home).provider, home, fetch);
    await provider.chat(CALL).catch(() => undefined);
    return seen;
  };

  it('talks Responses to api.x.ai, and Chat Completions to a lookalike host', async () => {
    expect(await urls('https://api.x.ai/v1')).toEqual(['https://api.x.ai/v1/responses']);
    expect(await urls('https://api.x.ai.evil.example/v1')).toEqual([
      'https://api.x.ai.evil.example/v1/chat/completions',
    ]);
    expect(await urls('https://openrouter.ai/api/v1')).toEqual([
      'https://openrouter.ai/api/v1/chat/completions',
    ]);
  });
});
