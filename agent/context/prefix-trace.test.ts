import { describe, expect, it } from 'vitest';
import type { Message } from '../providers/types.js';
import { PrefixTrace } from './prefix-trace.js';
import { estimateTokens } from './tokens.js';

const text = (value: string) => ({ type: 'text' as const, text: value });
const message = (value: string): Message => ({ role: 'user', content: [text(value)] });
const tool = { name: 'lookup', description: 'search', inputSchema: {} };
const call = {
  model: 'test',
  tools: [tool],
  system: [text('instructions')],
  messages: [message('private input'), message('last')],
};
const expected = 'muffin.chat_call.expected_prefix_tokens';
const cost = (item: unknown) => estimateTokens(JSON.stringify(item));

describe('logical prompt overlap', () => {
  it('counts only the contiguous matching pieces and isolates segment changes', () => {
    const trace = new PrefixTrace();
    const first = trace.observe(call);
    const appended = trace.observe({ ...call, messages: [...call.messages, message('more')] });
    const base = cost(tool) + cost(call.system[0]);
    expect(appended[expected]).toBe(base + cost(call.messages[0]) + cost(call.messages[1]));
    const edited = trace.observe({ ...call, messages: [message('edited'), message('last')] });
    expect(edited[expected]).toBe(base);
    const changed = trace.observe({ ...call, system: [text('new')] });
    expect(changed[expected]).toBe(cost(tool));
    expect(changed['muffin.chat_call.system_hash']).not.toBe(first['muffin.chat_call.system_hash']);
    expect(changed['muffin.chat_call.history_hash']).toBe(first['muffin.chat_call.history_hash']);
    expect(trace.observe({ ...call, tools: [] })[expected]).toBe(0);
    expect(trace.observe({ ...call, model: 'other', tools: [] })[expected]).toBe(0);
  });

  it('ignores moving breakpoints and checkpoint fields without linking sessions', () => {
    const trace = new PrefixTrace();
    const first = trace.observe(call);
    const next = trace.observe({
      ...call,
      system: [{ ...text('instructions'), cache: 'stable' }],
      messages: call.messages.map((m) => ({ ...m, authoredText: 'private input' })),
    });
    expect(next).toMatchObject(first);
    expect(JSON.stringify(next)).not.toContain('private input');
    expect(new PrefixTrace().observe(call)).not.toEqual(first);
  });

  it('drops an unserializable sample and its baseline without blocking the next call', () => {
    const trace = new PrefixTrace();
    trace.observe(call);
    expect(trace.observe({ ...call, tools: [{ ...tool, inputSchema: { bad: 1n } }] })).toEqual({});
    expect(trace.observe(call)[expected]).toBeUndefined();
  });

  it('does not count base64 as tokens or miss changed media', () => {
    const trace = new PrefixTrace();
    const image = (data: string): Message => ({
      role: 'user',
      content: [{ type: 'image', mediaType: 'image/png', data }],
    });
    const request = { ...call, messages: [image('AAAA'.repeat(1000))] };
    const first = trace.observe(request);
    expect(trace.observe(request)[expected]).toBe(cost(tool) + cost(call.system[0]));
    const changed = trace.observe({ ...call, messages: [image('BBBB')] });
    expect(changed['muffin.chat_call.history_hash']).not.toBe(
      first['muffin.chat_call.history_hash'],
    );
  });
});
