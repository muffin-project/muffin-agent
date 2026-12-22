// Minimal stdio peer. Each invocation has a finite life even on a broken client.
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [mode, marker] = process.argv.slice(2);
const finished = () => writeFileSync(marker + '.closed', 'closed');
writeFileSync(marker, 'started');
setTimeout(() => process.exit(1), 6500).unref();

if (mode === 'flood') {
  await new Promise((done) => process.stderr.write('x'.repeat(2_000_000), done));
}

let listed = 0;
const input = createInterface({ input: process.stdin });
input.once('close', finished);
input.on('line', (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined || mode === 'silent') return;
  const send = (payload) =>
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...payload }) + '\n');
  if (request.method === 'initialize') {
    send({
      result: {
        protocolVersion: request.params.protocolVersion,
        capabilities: mode === 'events' ? {} : { tools: {} },
        serverInfo: { name: 'local-fixture', version: '1' },
      },
    });
    return;
  }
  if (request.method === 'tools/call' && mode === 'schema') {
    send({ result: { content: [], structuredContent: { count: request.params.arguments.count } } });
    return;
  }
  if (request.method !== 'tools/list' || mode === 'events') {
    send({ error: { code: -32601, message: 'Method not found' } });
    return;
  }
  if (mode === 'broken' || (mode === 'credential' && process.env.FIXTURE_KEY !== 'selected-home')) {
    send({ error: { code: -32603, message: 'private-error-from-peer' } });
    return;
  }
  const cursor = request.params?.cursor;
  if (mode === 'same-cursor') {
    listed++;
    send({
      result: {
        tools: [{ name: `item${listed}`, inputSchema: { type: 'object' } }],
        ...(listed === 3 ? {} : { nextCursor: 'another' }),
      },
    });
    return;
  }
  if (mode === 'reserved') {
    send({
      result: {
        tools: ['ordinary', '__proto__', 'constructor'].map((name) => ({
          name,
          inputSchema: { type: 'object' },
        })),
      },
    });
    return;
  }
  if (mode === 'schema') {
    send({
      result: {
        tools: [
          {
            name: 'typed',
            inputSchema: { type: 'object' },
            outputSchema: {
              type: 'object',
              properties: { count: { type: 'number' } },
              required: ['count'],
            },
          },
        ],
      },
    });
    return;
  }
  if (mode === 'long' || mode === 'limit') {
    const page = cursor === undefined ? 1 : Number(cursor);
    send({
      result: {
        tools: [{ name: 'item' + page, inputSchema: { type: 'object' } }],
        ...(mode === 'limit' && page === 64 ? {} : { nextCursor: String(page + 1) }),
      },
    });
    return;
  }
  if (mode === 'stuck' && cursor) return;
  const name =
    cursor !== undefined && mode !== 'duplicate' && mode !== 'cycle' ? 'second' : 'first';
  send({
    result: {
      tools: [{ name, description: name, inputSchema: { type: 'object' } }],
      ...(cursor !== undefined && mode !== 'cycle'
        ? {}
        : { nextCursor: mode === 'empty' ? '' : 'another' }),
    },
  });
});
