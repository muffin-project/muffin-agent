import { validateHeaderName } from 'node:http';
import {
  Client,
  type OAuthClientProvider,
  StreamableHTTPClientTransport,
  type StreamableHTTPClientTransportOptions,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import { discoverTools, reviewedTool } from '../mcp/connect.js';
import type { Authorization } from './mcp-read.js';

/**
 * One SDK authorization attempt. Only a trusted host can supply these dependencies.
 * It owns the registered OAuth client, redirect validation, scope, egress policy and
 * secret lifetime. Never derive any of them from the Telegram update or model.
 */
export function mcpAuthorization(host: {
  endpoint: URL;
  binding: AbortSignal;
  authProvider: OAuthClientProvider &
    Required<Pick<OAuthClientProvider, 'saveDiscoveryState' | 'discoveryState'>>;
  fetch: NonNullable<StreamableHTTPClientTransportOptions['fetch']>;
  confirmChallenge(): void;
  browserResult(): 'pending' | 'denied' | { code: string };
  assertPublic(data: unknown): void;
  clear(): void;
}): Authorization {
  if (
    typeof host.fetch !== 'function' ||
    host.endpoint.protocol !== 'https:' ||
    typeof host.authProvider.saveDiscoveryState !== 'function' ||
    typeof host.authProvider.discoveryState !== 'function'
  )
    throw new Error('A trusted MCP transport is required.');
  const { binding } = host;
  const transport = () =>
    new StreamableHTTPClientTransport(host.endpoint, {
      authProvider: host.authProvider,
      async fetch(url, init) {
        // Check again at dispatch, including later pages and SDK retries.
        binding.throwIfAborted();
        if (closed) throw new Error('Closed MCP session');
        const response = await host.fetch(url, init);
        binding.throwIfAborted();
        // The SDK can log OAuth error_description on a failed exchange. The
        // issuer may reflect the code there. Never parse that untrusted body.
        if (!response.ok && new URL(url).href !== host.endpoint.href && init?.method === 'POST') {
          void response.body?.cancel().catch(() => {});
          throw new Error('MCP authorization failed.');
        }
        return response;
      },
      redirectPolicy: 'same-origin',
    });
  const makeClient = () => new Client({ name: 'muffin', version: '0.2.0' });
  const first = transport();
  let client = makeClient();
  let closed = false;
  return {
    binding,
    async start(signal) {
      signal.throwIfAborted();
      try {
        await client.connect(first);
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof UnauthorizedError)) throw error;
        host.confirmChallenge();
        return;
      }
      throw new Error('Expected a fresh consent challenge.');
    },
    async finish(signal) {
      signal.throwIfAborted();
      const decision = host.browserResult();
      if (typeof decision === 'string') return decision;
      await first.finishAuth(decision.code);
      signal.throwIfAborted();
      await client.close();
      signal.throwIfAborted();
      client = makeClient();
      await client.connect(transport());
      signal.throwIfAborted();
      return {
        async discover(signal, timeout) {
          if (closed) throw new Error('Closed MCP session');
          const definitions = await discoverTools(client, { signal, timeout });
          signal.throwIfAborted();
          for (const tool of definitions.values()) assertHeaderSchema(tool.inputSchema);
          // Each verification owns its own descriptors, even across concurrent turns.
          return {
            tools: Array.from(definitions.values(), reviewedTool),
            async call(name, args) {
              signal.throwIfAborted();
              const toolDefinition = definitions.get(name);
              if (closed || !toolDefinition) throw new Error('Unavailable MCP tool');
              const result = await client.callTool(
                { name, arguments: args },
                { toolDefinition, signal, timeout },
              );
              if (result.isError || !result.structuredContent) throw new Error('MCP read failed');
              host.assertPublic(result.structuredContent);
              return { content: [], structuredContent: result.structuredContent, isError: false };
            },
          };
        },
      };
    },
    async close() {
      closed = true;
      host.clear();
      await client.close();
    },
  };
}

// SDK 2.3 filters invalid SEP-2243 declarations only on listTools(), not raw pages.
// Reject the inventory before any call. The SDK still mirrors approved arguments.
function assertHeaderSchema(schema: unknown) {
  const names = new Set<string>();
  function inspect(node: unknown, position: 'root' | 'property' | 'other') {
    if (!node || typeof node !== 'object') return;
    if ('x-mcp-header' in node) {
      const name = node['x-mcp-header'];
      if (
        position !== 'property' ||
        typeof name !== 'string' ||
        names.has(name.toLowerCase()) ||
        !('type' in node) ||
        !['string', 'boolean', 'number', 'integer'].some((t) => t === node.type)
      )
        throw new Error('Invalid MCP header declaration');
      validateHeaderName(name);
      names.add(name.toLowerCase());
    }
    for (const [key, value] of Object.entries(node)) {
      if (position !== 'other' && key === 'properties' && value && typeof value === 'object') {
        for (const child of Object.values(value)) inspect(child, 'property');
      } else inspect(value, 'other');
    }
  }
  inspect(schema, 'root');
}
