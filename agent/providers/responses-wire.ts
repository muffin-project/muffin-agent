import type OpenAI from 'openai';
import { compileForOpenAI } from './compile.js';
import {
  type ContentBlock,
  type Message,
  ProviderError,
  type ProviderMessageMetadata,
} from './types.js';

/**
 * The Responses wire shared by the adapters that speak it (ChatGPT plan,
 * ADR-0110, and xAI's developer API, A10): the same typed transcript becomes
 * the same input items, and the same provider-owned reasoning items travel
 * back on the next request.
 *
 * What differs between the two is data, not code, so it is a parameter:
 * the `reasoning.provider` tag that owns the opaque items (another provider's
 * ciphertext is never replayed, ADR-0110), the role the harness's control
 * text takes, the namespace the tools live under, and the label an error
 * names.
 */
export type ResponsesWireProfile = {
  /** `providerMetadata.reasoning.provider` that owns the reasoning items this wire may replay. */
  reasoningProvider: string;
  /** Role of harness control text: ChatGPT knows `developer`; xAI documents only `system`/`user`. */
  harnessRole: 'developer' | 'user';
  /** Namespace stamped on replayed function calls (ChatGPT's tool namespace); absent = flat tools. */
  namespace?: string;
  /** Provider name for errors, e.g. `ChatGPT Responses`. */
  label: string;
};

export function textOnly(block: ContentBlock, label: string, profile: string): string {
  if (block.type !== 'text')
    throw new ProviderError(`${profile} does not accept ${block.type} in ${label}`, false);
  return block.text;
}

/**
 * The typed transcript as Responses `input` items.
 *
 * Reasoning items come first within their message, unchanged and in the order
 * they were produced: both providers document that the model must be handed
 * back its own reasoning ahead of the function calls and answer it produced.
 */
export function toResponsesInput(
  messages: readonly Message[],
  profile: ResponsesWireProfile,
): OpenAI.Responses.ResponseInputItem[] {
  const input: OpenAI.Responses.ResponseInputItem[] = [];
  for (const message of compileForOpenAI(messages)) {
    input.push(...reasoningItems(message.providerMetadata, profile.reasoningProvider));
    const content: OpenAI.Responses.ResponseInputMessageContentList = [];
    const flushMessage = () => {
      if (content.length === 0) return;
      if (message.role === 'assistant') {
        const text = content
          .flatMap((part) => (part.type === 'input_text' ? [part.text] : []))
          .join('\n\n');
        if (text) input.push({ role: 'assistant', content: text });
      } else {
        input.push({
          role: message.origin === 'harness' ? profile.harnessRole : 'user',
          content: [...content],
        });
      }
      content.length = 0;
    };

    for (const block of message.content) {
      switch (block.type) {
        case 'text':
          content.push({ type: 'input_text', text: block.text });
          break;
        case 'image':
          if (message.role !== 'user')
            throw new ProviderError(`${profile.label} only accepts images in user messages`, false);
          content.push({
            type: 'input_image',
            image_url: `data:${block.mediaType};base64,${block.data}`,
            detail: 'auto',
          });
          break;
        case 'audio':
          throw new ProviderError(`${profile.label} does not support audio input`, false);
        case 'tool_use':
          if (message.role !== 'assistant')
            throw new ProviderError(`tool_use ${block.id} is not in an assistant message`, false);
          flushMessage();
          input.push({
            type: 'function_call',
            ...(profile.namespace === undefined ? {} : { namespace: profile.namespace }),
            call_id: block.id,
            name: block.name,
            arguments: jsonArguments(block.input, block.name),
          });
          break;
        case 'tool_result':
          if (message.role !== 'user')
            throw new ProviderError(
              `tool_result ${block.toolCallId} is not in a user message`,
              false,
            );
          flushMessage();
          input.push({
            type: 'function_call_output',
            call_id: block.toolCallId,
            output: block.content,
          });
          break;
        case 'thinking':
        case 'redacted_thinking':
          // Provider-owned reasoning is only passed back when it came from
          // this provider; another provider's continuation bytes are invalid.
          break;
      }
    }
    flushMessage();
  }
  return input;
}

export function jsonArguments(input: unknown, name: string): string {
  try {
    const serialized = JSON.stringify(input);
    if (serialized === undefined) throw new Error('not JSON serializable');
    return serialized;
  } catch {
    throw new ProviderError(
      `historical tool arguments for ${name} are not JSON serializable`,
      false,
    );
  }
}

function reasoningItems(
  metadata: ProviderMessageMetadata | undefined,
  provider: string,
): OpenAI.Responses.ResponseInputItem[] {
  if (metadata?.reasoning?.provider !== provider) return [];
  if (!Array.isArray(metadata.reasoning.details)) return [];
  return metadata.reasoning.details.filter(isReasoningItem) as OpenAI.Responses.ResponseInputItem[];
}

function isReasoningItem(value: unknown): value is OpenAI.Responses.ResponseReasoningItem {
  return (
    value !== null &&
    typeof value === 'object' &&
    (value as { type?: unknown }).type === 'reasoning'
  );
}
