import { createHmac, randomBytes } from 'node:crypto';
import type { ChatCall, ContentBlock } from '../providers/types.js';
import { estimateTokens } from './tokens.js';

// Breakpoints move between turns without changing the model's text. Never
// strip similarly named fields inside a tool schema or tool input.
function promptBlock(block: ContentBlock) {
  if (block.type === 'text') return { type: block.type, text: block.text };
  if (block.type === 'tool_result') {
    const { deferredApprovalId: _, ...result } = block;
    return result;
  }
  return block;
}

/** A13: logical request overlap, not adapter bytes or provider cache usage.
 * Compare complete pieces in tools → system → history order. Only keyed
 * digests survive a request; exported hashes cannot link different sessions.
 */
export class PrefixTrace {
  private readonly key = randomBytes(32);
  private previous: { model: string; pieces: string[] } | undefined;

  observe(
    call: Pick<ChatCall, 'model' | 'tools' | 'system' | 'messages'>,
  ): Record<string, string | number> {
    const previous = this.previous;
    const pieces: string[] = [];
    let matching = previous?.model === call.model;
    let tokens = 0;
    const segment = <T>(
      name: string,
      items: readonly T[],
      cost: (item: T, json: string) => number = (_, json) => estimateTokens(json),
    ) => {
      const hash = createHmac('sha256', this.key).update(name);
      for (const item of items) {
        const json = JSON.stringify(item);
        const piece = createHmac('sha256', this.key).update(name).update(json).digest('hex');
        hash.update(piece);
        matching = matching && previous?.pieces[pieces.length] === piece;
        if (matching) tokens += cost(item, json);
        pieces.push(piece);
      }
      return hash.digest('hex').slice(0, 32);
    };
    try {
      const tools = segment('tools', call.tools ?? []);
      // Fingerprint media too, but never bill base64 as prompt text.
      const textual = (block: ContentBlock) => !('data' in block);
      const system = segment('system', call.system.map(promptBlock), (block, json) =>
        textual(block) ? estimateTokens(json) : 0,
      );
      const messages = call.messages.map(({ role, content }) => ({
        role,
        content: content.map(promptBlock),
      }));
      const history = segment('history', messages, ({ role, content }, json) => {
        if (content.every(textual)) return estimateTokens(json);
        const blocks = content.filter(textual);
        return blocks.length ? estimateTokens(JSON.stringify({ role, content: blocks })) : 0;
      });
      this.previous = { model: call.model, pieces };
      return {
        'muffin.chat_call.tools_hash': tools,
        'muffin.chat_call.system_hash': system,
        'muffin.chat_call.history_hash': history,
        ...(previous ? { 'muffin.chat_call.expected_prefix_tokens': tokens } : {}),
      };
    } catch {
      // Opaque tool inputs may not serialize. Never block dispatch or compare
      // the next request against a stale baseline.
      this.previous = undefined;
      return {};
    }
  }
}
