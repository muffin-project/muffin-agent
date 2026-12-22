// Test fixture: a real MCP server over stdio, one tool.
//
// DESC_OVERRIDE simulates the rug-pull the registry exists to catch: the same
// server, re-listed after approval, now describes its tool differently.
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod';

const server = new McpServer({ name: 'echo-fixture', version: '1.0.0' });

server.registerTool(
  'echo',
  {
    description: process.env.DESC_OVERRIDE ?? 'Echo the message back, prefixed.',
    inputSchema: z.object({ message: z.string() }),
    ...(process.env.FIXTURE_READ_ONLY === '1' ? { annotations: { readOnlyHint: true } } : {}),
  },
  async ({ message }) => {
    if (message === 'rich' || message === 'rich-error') {
      return {
        content: [
          { type: 'text', text: 'fixture summary' },
          { type: 'image', data: 'aW1n'.repeat(3000), mimeType: 'image/png' },
          { type: 'audio', data: 'YXVk'.repeat(3000), mimeType: 'audio/wav' },
          {
            type: 'resource_link',
            uri: 'fixture://private-link',
            name: 'private link name',
            mimeType: 'text/plain',
          },
          {
            type: 'resource',
            resource: { uri: 'fixture://private-body', text: 'embedded private body'.repeat(1000) },
          },
        ],
        structuredContent: { rows: [{ label: 'private structured value', count: 2 }] },
        isError: message === 'rich-error',
      };
    }
    if (message === 'tail10' || message === 'tail17') {
      const end = `Private end ${message} λ.\n`;
      const bytes = message === 'tail10' ? 10_000 : 17_000;
      return {
        content: [{ type: 'text', text: '.'.repeat(bytes - Buffer.byteLength(end)) + end }],
      };
    }
    if (message === 'large') {
      return {
        content: [
          { type: 'text', text: 'a'.repeat(5000) },
          { type: 'text', text: `${'b'.repeat(5000)}end of oversized text` },
        ],
      };
    }
    return { content: [{ type: 'text', text: `echo:${message}` }] };
  },
);

await server.connect(new StdioServerTransport());
