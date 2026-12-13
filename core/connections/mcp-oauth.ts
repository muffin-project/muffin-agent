import {
  Client,
  type OAuthClientProvider,
  StreamableHTTPClientTransport,
  type StreamableHTTPClientTransportOptions,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import { normalizzaAnnotazioni } from '../mcp/connect.js';
import type { Authorization } from './mcp-read.js';

/**
 * One SDK authorization attempt. Only a trusted host can supply these dependencies.
 * It owns the registered OAuth client, redirect validation, scope, egress policy and
 * secret lifetime. Never derive any of them from the Telegram update or model.
 */
export function mcpAuthorization(host: {
  endpoint: URL;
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
  const transport = () =>
    new StreamableHTTPClientTransport(host.endpoint, {
      authProvider: host.authProvider,
      async fetch(url, init) {
        const response = await host.fetch(url, init);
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
        async list() {
          const { tools, nextCursor } = await client.listTools({});
          if (nextCursor !== undefined) throw new Error('Incomplete MCP catalogue');
          return tools.map(({ name, description, inputSchema, annotations: raw }) => {
            const annotations = normalizzaAnnotazioni(raw);
            return {
              name,
              description: description ?? '',
              inputSchema,
              ...(annotations ? { annotations } : {}),
            };
          });
        },
        async call(name, args) {
          if (closed) throw new Error('Closed MCP session');
          const result = await client.callTool({ name, arguments: args });
          if (result.isError || !result.structuredContent) throw new Error('MCP read failed');
          host.assertPublic(result.structuredContent);
          return { content: [], structuredContent: result.structuredContent, isError: false };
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
