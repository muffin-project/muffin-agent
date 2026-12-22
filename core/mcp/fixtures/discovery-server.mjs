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
        capabilities: { tools: {} },
        serverInfo: { name: 'local-fixture', version: '1' },
      },
    });
    return;
  }
  if (request.method !== 'tools/list') {
    send({ error: { code: -32601, message: 'Method not found' } });
    return;
  }
  if (mode === 'broken' || (mode === 'credential' && process.env.FIXTURE_KEY !== 'selected-home')) {
    send({ error: { code: -32603, message: 'private-error-from-peer' } });
    return;
  }
  const cursor = request.params?.cursor;
  if (mode === 'stuck' && cursor) return;
  const name = cursor && mode !== 'duplicate' ? 'second' : 'first';
  send({
    result: {
      tools: [{ name, description: name, inputSchema: { type: 'object' } }],
      ...(cursor ? {} : { nextCursor: 'another' }),
    },
  });
});
