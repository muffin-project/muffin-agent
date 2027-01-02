import OpenAI from 'openai';
import { clientForDispatch, type DispatchOptions } from './dispatch-guard.js';
import {
  conversationCacheKey,
  providerErrorFromWire,
  resolveXaiReasoning,
  wrap,
  xaiReasoningEffortValue,
} from './openai-compat.js';
import { ReasoningConfigurationError, type ReasoningResolution } from './reasoning.js';
import { type ResponsesWireProfile, textOnly, toResponsesInput } from './responses-wire.js';
import {
  type ChatCall,
  type ChatResult,
  type Provider,
  ProviderError,
  type ProviderMessageMetadata,
  ProviderStreamError,
  type StreamEvent,
  type ToolSpec,
} from './types.js';

export const XAI_BASE_URL = 'https://api.x.ai/v1';

/** The `reasoning.provider` tag that owns the encrypted items this adapter stores and replays. */
export const XAI_REASONING_PROVIDER = 'xai-responses';

const XAI_WIRE: ResponsesWireProfile = {
  reasoningProvider: XAI_REASONING_PROVIDER,
  // xAI documents `system` and `user` roles only; the Chat Completions adapter
  // already sends harness control as `user`, so the model reads the same text.
  harnessRole: 'user',
  label: 'xAI Responses',
};

type ResponseOutputItem = OpenAI.Responses.ResponseOutputItem;
type ResponseObject = OpenAI.Responses.Response;

/**
 * xAI's developer API over the Responses API (`POST /v1/responses`).
 *
 * Why this and not Chat Completions: xAI's own guidance is that reasoning
 * models keep their earlier thinking only on this API. It returns the model's
 * reasoning as an encrypted `reasoning` item beside the answer and the function
 * calls; handed back unchanged on the next request, the model resumes with its
 * plan intact — between the steps of a tool loop and between turns. Chat
 * Completions has no field for the ciphertext, so every tool step and every
 * turn on that endpoint starts the reasoning over (docs.x.ai: *Reasoning →
 * Encrypted reasoning content*, *Best practices → Use the Responses API*,
 * *Troubleshooting reasoning*). The same pages are the contract for this file:
 *
 * - Stateless: `store: false` plus `include: ["reasoning.encrypted_content"]`
 *   on every request. The history is ours and each request is self-contained;
 *   nothing is kept on xAI's servers (and `previous_response_id` would 404).
 * - Every `reasoning` item of a response is stored verbatim — never rebuilt,
 *   trimmed or redacted: an altered ciphertext is a 400 ("Could not decrypt
 *   the provided encrypted_content") — and replayed before the answer and
 *   function calls it came with, in the order received.
 * - Reasoning is scoped to the team that created it. A call that moves to
 *   another chain link (another key or account) loses the reasoning at the
 *   chain (`forLink`, ADR-0110): xAI would silently ignore it, and a silent
 *   drop is the failure the troubleshooting page warns about.
 * - Cache: `prompt_cache_key` and `x-grok-conv-id` carry the conversation so
 *   the request lands on the server that holds the prefix, and the replayed
 *   reasoning is part of that prefix.
 *
 * The adapter streams on every call: `chat()` is `chatStream()` drained to its
 * `done` event, so the two cannot disagree about a response.
 */
export class XaiResponsesProvider implements Provider {
  // The config kind: xAI is a connection of the OpenAI-compatible family, and
  // the chain, billing and the doctor key on that, not on the wire dialect.
  readonly kind = 'openai-compat' as const;
  private readonly client: OpenAI;
  private readonly dispatch: DispatchOptions;

  constructor(
    /** A key, or a getter called before every request (the refreshing xAI login, ADR-0113). */
    apiKey: string | (() => Promise<string>),
    baseURL: string = XAI_BASE_URL,
    headers: Record<string, string> = {},
    opts: DispatchOptions = {},
  ) {
    this.dispatch = opts;
    this.client = new OpenAI({
      apiKey,
      baseURL,
      maxRetries: 0,
      defaultHeaders: headers,
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
  }

  async resolveReasoning(call: ChatCall): Promise<ReasoningResolution> {
    return resolveXaiReasoning(call);
  }

  async chat(call: ChatCall): Promise<ChatResult> {
    try {
      for await (const event of this.chatStream(call)) {
        if (event.type === 'done') return event.result;
      }
    } catch (error) {
      // A broken stream must not reach the loop as a stream error: `chat()`
      // is the non-streaming path, and its failures are provider errors.
      if (error instanceof ProviderStreamError)
        throw new ProviderError(
          error.message,
          true,
          undefined,
          'transport',
          undefined,
          false,
          // Broken before any event: an outage the chain may fail over.
          // Broken mid-stream stays unclassified here; bytes already
          // reached the caller on the streaming path.
          error.partial ? undefined : { connection: true, receivedAnyEvent: false },
        );
      throw error;
    }
    throw new ProviderError('xAI Responses ended without a result', true, undefined, 'transport');
  }

  async *chatStream(call: ChatCall): AsyncIterable<StreamEvent> {
    const reasoning = resolveXaiReasoning(call);
    if (reasoning.status === 'unsupported') throw new ReasoningConfigurationError(reasoning);
    if (call.signal?.aborted)
      throw new ProviderError('aborted', false, undefined, 'transport', undefined, false, {
        receivedAnyEvent: false,
      });
    const body = this.requestBody(call, reasoning);
    const key = conversationKey(call);
    let stream: AsyncIterable<OpenAI.Responses.ResponseStreamEvent>;
    const startedAt = performance.now();
    try {
      stream = await clientForDispatch(this.client, call, this.dispatch).responses.create(body, {
        ...(call.signal ? { signal: call.signal } : {}),
        ...(key === undefined ? {} : { headers: { 'x-grok-conv-id': key } }),
      });
    } catch (error) {
      throw classifyXaiError(wrap(error));
    }

    let terminal: ResponseObject | undefined;
    let receivedAnyEvent = false;
    let firstTextMs: number | undefined;
    let refusal = false;
    let bytesReceived = 0;
    const doneItems = new Map<number, ResponseOutputItem>();

    try {
      for await (const event of stream) {
        receivedAnyEvent = true;
        switch (event.type) {
          case 'response.output_text.delta':
          case 'response.refusal.delta':
            if (event.type === 'response.refusal.delta') refusal = true;
            bytesReceived += event.delta.length;
            if (firstTextMs === undefined && event.delta.trim() !== '')
              firstTextMs = Math.round(performance.now() - startedAt);
            if (event.delta !== '') yield { type: 'text_delta', text: event.delta };
            break;
          case 'response.output_item.added':
            if (event.item.type === 'function_call')
              yield {
                type: 'tool_call_delta',
                index: event.output_index,
                ...(event.item.call_id ? { id: event.item.call_id } : {}),
                ...(event.item.name ? { name: event.item.name } : {}),
              };
            break;
          case 'response.function_call_arguments.delta':
            bytesReceived += event.delta.length;
            if (event.delta !== '')
              yield { type: 'tool_call_delta', index: event.output_index, argsDelta: event.delta };
            break;
          case 'response.output_item.done':
            doneItems.set(event.output_index, event.item);
            break;
          case 'response.completed':
          case 'response.incomplete':
            terminal = event.response;
            break;
          case 'response.failed':
            throw failedResponse(event.response);
          case 'error':
            throw classifyXaiError(
              providerErrorFromWire(
                { code: numericCode(event.code), message: event.message },
                call.model,
              ),
            );
          default:
            break;
        }
      }
    } catch (error) {
      // In-band failure: the SDK raises it as an APIError with no HTTP status.
      if (error instanceof OpenAI.APIError && error.status === undefined) {
        const payload = (error as unknown as { error?: unknown }).error;
        throw classifyXaiError(
          providerErrorFromWire(
            payload !== undefined && payload !== null
              ? payload
              : { code: numericCode(error.code), message: error.message },
            call.model,
            error.headers,
          ),
        );
      }
      if (error instanceof ProviderError || error instanceof ReasoningConfigurationError)
        throw error;
      if (error instanceof OpenAI.APIError) throw classifyXaiError(wrap(error));
      throw new ProviderStreamError(
        error instanceof Error ? error.message : String(error),
        receivedAnyEvent,
        error,
      );
    }

    // The SDK ends an aborted SSE iteration cleanly, so an aborted signal with
    // no terminal event is our own deadline, not a success-shaped empty reply.
    if (call.signal?.aborted && terminal === undefined)
      throw new ProviderError('aborted', false, undefined, 'transport', undefined, false, {
        receivedAnyEvent,
        bytesReceived,
        model: call.model,
      });
    if (terminal === undefined)
      throw new ProviderStreamError(
        'xAI Responses stream ended without a terminal event',
        receivedAnyEvent,
      );

    // Some streams carry the final items only on `output_item.done` while the
    // terminal envelope's `output` is empty; the completed event is still the
    // authority, so this only fills a hole.
    const output =
      terminal.output.length === 0 && doneItems.size > 0
        ? [...doneItems.entries()].sort(([a], [b]) => a - b).map(([, item]) => item)
        : terminal.output;
    yield {
      type: 'done',
      result: resultFromResponse(terminal, output, refusal, call.model, firstTextMs),
    };
  }

  private requestBody(
    call: ChatCall,
    reasoning: ReasoningResolution,
  ): OpenAI.Responses.ResponseCreateParamsStreaming {
    const effort = xaiReasoningEffortValue(call.model, reasoning);
    const temperature = call.sampling?.temperature ?? call.temperature;
    const topP = call.sampling?.topP;
    const cacheKey = conversationKey(call);
    const system = call.system
      .map((block) => textOnly(block, 'system instruction', XAI_WIRE.label))
      .join('\n\n');
    return {
      model: call.model,
      input: [{ role: 'system', content: system }, ...toResponsesInput(call.messages, XAI_WIRE)],
      // Stateless, with the ciphertext requested explicitly: `grok-4.7` returns
      // it either way, but an explicit `include` is also what stops xAI from
      // keeping the thinking trace server-side.
      store: false,
      include: ['reasoning.encrypted_content'],
      stream: true,
      ...(call.maxOutputTokens > 0 ? { max_output_tokens: call.maxOutputTokens } : {}),
      ...(temperature === undefined ? {} : { temperature }),
      ...(topP === undefined ? {} : { top_p: topP }),
      ...(effort === undefined ? {} : { reasoning: { effort } }),
      ...(cacheKey === undefined ? {} : { prompt_cache_key: cacheKey }),
      ...(call.tools && call.tools.length > 0
        ? {
            tools: toolsForXai(call.tools),
            tool_choice:
              call.toolChoice === 'none'
                ? ('none' as const)
                : call.toolChoice === 'required'
                  ? ('required' as const)
                  : ('auto' as const),
          }
        : {}),
    };
  }
}

function conversationKey(call: ChatCall): string | undefined {
  return call.conversation === undefined || call.conversation === ''
    ? undefined
    : conversationCacheKey(call.conversation);
}

function toolsForXai(tools: readonly ToolSpec[]): OpenAI.Responses.Tool[] {
  const names = new Set<string>();
  return tools.map((tool) => {
    if (names.has(tool.name)) throw new ProviderError(`duplicate tool name ${tool.name}`, false);
    names.add(tool.name);
    return {
      type: 'function' as const,
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
      strict: false,
    };
  });
}

function numericCode(code: unknown): number | undefined {
  if (typeof code === 'number') return code;
  if (typeof code === 'string' && /^\d{3}$/.test(code)) return Number(code);
  return undefined;
}

function failedResponse(response: ResponseObject): ProviderError {
  const error = response.error;
  return classifyXaiError(
    providerErrorFromWire(
      { code: numericCode(error?.code), message: error?.message ?? 'response failed' },
      response.model,
    ),
  );
}

/**
 * A 403 from xAI's own API is an account problem — the login/key is not
 * entitled to the developer API — not a verdict on the request content.
 * Classifying it here (ADR-0113's known limit, #1342) lets the chain cool
 * this link down as `auth` and reach the link behind it, instead of
 * stopping the turn behind the primary's error. A bare 403 from a router
 * (OpenRouter guardrails/moderation) keeps the opposite meaning and is
 * never classified: that distinction belongs to the adapter that knows
 * whose 403 it is.
 */
function classifyXaiError(error: ProviderError): ProviderError {
  if (error.status !== 403 || error.details?.credentials !== undefined) return error;
  return new ProviderError(error.message, false, 403, 'transport', error.retryAfterMs, false, {
    ...(error.details ?? {}),
    credentials: 'unavailable',
  });
}

function resultFromResponse(
  response: ResponseObject,
  output: readonly ResponseOutputItem[],
  refusalEvent: boolean,
  requestedModel: string,
  firstTextMs: number | undefined,
): ChatResult {
  const incomplete =
    response.status === 'incomplete' ? response.incomplete_details?.reason : undefined;
  const truncated = incomplete === 'max_output_tokens';
  const textParts: string[] = [];
  const reasoning: ResponseOutputItem[] = [];
  const toolCalls: ChatResult['toolCalls'] = [];
  let refusal = refusalEvent;

  for (const item of output) {
    if (item.type === 'reasoning') {
      // Kept as received: the whole item, every field, byte for byte.
      reasoning.push(item);
    } else if (item.type === 'function_call') {
      let args: unknown;
      try {
        args = JSON.parse(item.arguments || '{}');
      } catch {
        // `output`, not transport: the model wrote this and waiting rewrites
        // nothing; a cut-off call is flagged so the loop continues instead.
        throw new ProviderError(
          `malformed tool arguments from ${item.name}`,
          true,
          undefined,
          'output',
          undefined,
          truncated,
        );
      }
      if (!item.call_id)
        throw new ProviderError(
          `function call ${item.name} has no call_id`,
          false,
          undefined,
          'output',
        );
      toolCalls.push({ id: item.call_id, name: item.name, args });
    } else if (item.type === 'message') {
      for (const part of item.content) {
        if (part.type === 'output_text') textParts.push(part.text);
        else if (part.type === 'refusal') {
          refusal = true;
          textParts.push(part.refusal);
        }
      }
    }
  }

  if (toolCalls.length > 0 && truncated)
    throw new ProviderError(
      'response cut off with tool calls pending',
      true,
      undefined,
      'output',
      undefined,
      true,
    );

  const text = textParts.join('').trim();
  const usage = response.usage;
  const providerMetadata: ProviderMessageMetadata | undefined =
    reasoning.length === 0
      ? undefined
      : { reasoning: { provider: XAI_REASONING_PROVIDER, details: reasoning } };
  const stopReason: ChatResult['stopReason'] =
    toolCalls.length > 0
      ? 'tool_use'
      : incomplete === 'content_filter' || refusal
        ? 'refusal'
        : truncated
          ? 'max_tokens'
          : 'end';
  return {
    text: text === '' ? null : text,
    toolCalls,
    thinking: [],
    stopReason,
    finishReason:
      toolCalls.length > 0
        ? 'tool_calls'
        : truncated
          ? 'length'
          : refusal
            ? 'content_filter'
            : 'stop',
    usage: {
      inputTokens: usage?.input_tokens ?? 0,
      outputTokens: usage?.output_tokens ?? 0,
      ...(usage?.output_tokens_details?.reasoning_tokens === undefined
        ? {}
        : { reasoningTokens: usage.output_tokens_details.reasoning_tokens }),
      cacheReadTokens: usage?.input_tokens_details?.cached_tokens ?? 0,
      cacheWriteTokens: 0,
    },
    model: response.model || requestedModel,
    requestId: response.id,
    ...(firstTextMs === undefined ? {} : { firstTextMs }),
    ...(providerMetadata === undefined ? {} : { providerMetadata }),
  };
}
