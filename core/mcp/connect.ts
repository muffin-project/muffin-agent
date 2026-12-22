import { type CallToolResult, Client, type Tool } from '@modelcontextprotocol/client';
// Node-only transport lives behind a subpath in 2.0.0 stable (the root entry
// is runtime-agnostic) — probed on the installed package, the alpha-era docs
// still show it on the root export.
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { z } from 'zod';
import { readSecret, requireOrdinarySecretName, requireSecretRef } from '../config/config.js';
import type { McpServerEntry, McpToolAnnotations, McpToolDef } from './registry.js';

/**
 * One connection per allowlisted server, over stdio.
 *
 * The transport spawns the server as a child process with the SDK's own env
 * safelist (PATH, HOME, SHELL, …) plus whatever the registry entry names
 * explicitly — verified against the v2 source: the host environment, API key
 * included, does not cross by default. Remote (HTTP) servers are out of v1
 * scope: a local stdio process is auditable and has no session to hijack.
 */

/** Untrusted tool data scoped to the connection and the requested tool name. */
export type McpToolResult = Pick<CallToolResult, 'content' | 'structuredContent'> & {
  isError: boolean;
};

export type McpConnection = {
  tools: McpToolDef[];
  call(name: string, args: Record<string, unknown>): Promise<McpToolResult>;
  /**
   * Generic request access to this already-authenticated host-owned session.
   * Extension consumers (for example MCP Events) reuse it rather than opening
   * a second transport or receiving credentials.
   */
  request?(method: string, params?: unknown): Promise<unknown>;
  getCapabilities?(): unknown;
  close(): Promise<void>;
};

type StartupFailure = 'credential' | 'timeout' | 'startup' | 'discovery';

class McpStartupError extends Error {
  constructor(
    readonly reason: StartupFailure,
    message: string,
  ) {
    super(message);
  }
}

/** Protocol diagnostics can include anything the local program received. */
export function mcpStartupMessage(error: unknown): string {
  return error instanceof McpStartupError ? error.message : 'MCP connection unavailable.';
}

// Keep the SDK's default page bound. Its aggregate listTools() can silently
// truncate a repeated nonterminal page, which is not an approvable inventory.
// request() still decodes each tools/list result against the negotiated schema.
const MAX_TOOL_PAGES = 64;

export async function discoverTools(
  client: Client,
  options: { signal: AbortSignal; timeout: number },
): Promise<Map<string, Tool>> {
  const definitions = new Map<string, Tool>();
  if (!client.getServerCapabilities()?.tools) return definitions;
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let i = 0; i < MAX_TOOL_PAGES; i++) {
    options.signal.throwIfAborted();
    const page = await client.request(
      { method: 'tools/list', ...(cursor === undefined ? {} : { params: { cursor } }) },
      options,
    );
    for (const tool of page.tools) {
      // A Zod record discards __proto__ on parse. Reject a list that could
      // not round-trip through the registry before any of it is approved.
      if (tool.name === '__proto__' || definitions.has(tool.name)) {
        throw new Error('Unrepresentable MCP tool inventory');
      }
      definitions.set(tool.name, tool);
    }
    cursor = page.nextCursor;
    if (cursor === undefined) return definitions;
    if (seen.has(cursor)) throw new Error('Repeated MCP cursor');
    seen.add(cursor);
  }
  throw new Error('Incomplete MCP inventory');
}

/** Only reviewed fields reach the pin and the reversible flag (ADR-0074). */
export function reviewedTool(t: Tool): McpToolDef {
  const annotations = normalizzaAnnotazioni(t.annotations);
  return {
    name: t.name,
    description: t.description ?? '',
    inputSchema: (t.inputSchema ?? { type: 'object' }) as Record<string, unknown>,
    ...(annotations !== undefined ? { annotations } : {}),
  };
}

export async function connectServer(
  entry: McpServerEntry,
  options: { home?: string; startupTimeoutMs?: number } = {},
): Promise<McpConnection> {
  const client = new Client({ name: 'muffin', version: '0.2.0' });
  const transport = new StdioClientTransport({
    command: entry.command,
    args: [...entry.args],
    // Resolve only in this sink. The registry and credential must belong to the same Home.
    env: resolveEnv(entry.env, options.home),
    // A pipe with no consumer stalls a verbose program before it can reply.
    stderr: 'ignore',
  });

  // The SDK starts close() without awaiting it when initialization fails.
  // Share the first close promise, including when a caller awaits cleanup.
  const closeTransport = transport.close.bind(transport);
  let closing: Promise<void> | undefined;
  transport.close = () => (closing ??= closeTransport());

  // One deadline for negotiation and all tools/list pages, independent of later calls.
  const timeout = options.startupTimeoutMs ?? 30_000;
  const signal = AbortSignal.timeout(timeout);
  const tools: McpToolDef[] = [];
  let definitions: Map<string, Tool>;
  let connected = false;
  try {
    await client.connect(transport, { signal, timeout });
    connected = true;
    definitions = await discoverTools(client, { signal, timeout });
    signal.throwIfAborted();
    for (const t of definitions.values()) tools.push(reviewedTool(t));
  } catch {
    const timedOut = signal.aborted;
    // No attachment will be returned to own this transport.
    await transport.close().catch(() => {});
    if (timedOut)
      throw new McpStartupError('timeout', 'MCP startup timed out. Check the program and retry.');
    if (connected)
      throw new McpStartupError(
        'discovery',
        'MCP tool discovery failed. Check the server and its tool list.',
      );
    throw new McpStartupError(
      'startup',
      'MCP startup failed. Check the command and its configuration.',
    );
  }

  return {
    tools,
    async call(name, args) {
      // Page-level requests bypass the SDK's list cache. Supply the original
      // descriptor to keep its tool result / outputSchema validation intact.
      const toolDefinition = definitions.get(name);
      if (!toolDefinition) throw new Error('Unknown MCP tool');
      const { content, structuredContent, isError } = await client.callTool(
        { name, arguments: args },
        { toolDefinition },
      );
      return {
        content,
        ...(structuredContent === undefined ? {} : { structuredContent }),
        isError: isError === true,
      };
    },
    async request(method, params) {
      return client.request(
        { method, ...(params === undefined ? {} : { params }) } as never,
        z.unknown(),
      );
    },
    getCapabilities() {
      return client.getServerCapabilities();
    },
    async close() {
      await client.close();
    },
  };
}

/**
 * `secret://nome` → il valore, tutto il resto invariato.
 *
 * Un riferimento che non si risolve è un errore rumoroso e non una connessione
 * a metà: un server MCP avviato senza la sua chiave fallisce più tardi, in un
 * punto in cui nessuno collega la causa.
 */
function resolveEnv(env: Record<string, string>, home?: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!value.startsWith('secret://')) {
      out[key] = value;
      continue;
    }
    let name: string;
    try {
      name = requireSecretRef(value);
      requireOrdinarySecretName(name);
    } catch {
      throw new McpStartupError('credential', 'Invalid MCP credential reference.');
    }
    try {
      out[key] = readSecret(value, home);
    } catch {
      throw new McpStartupError(
        'credential',
        `missing secret "${name}" or unreadable credential. Check muffin secret set.`,
      );
    }
  }
  return out;
}

/** Solo per il test: la stessa funzione, con una home esplicita. */
export const resolveEnvForTest = resolveEnv;

/**
 * The wire's `annotations` reduced to the five reviewed fields
 * (`McpToolAnnotations`). Unknown keys are dropped — they carry no meaning
 * this build understands and must not reach the pin hash — and a value with
 * no known field set collapses to `undefined`, so an empty object and an
 * absent one hash (and decide) the same.
 */
function normalizzaAnnotazioni(raw: unknown): McpToolAnnotations | undefined {
  if (raw === undefined || raw === null || typeof raw !== 'object') return undefined;
  const obj = raw as { [k: string]: unknown };
  const out: McpToolAnnotations = {};
  if (typeof obj.title === 'string') out.title = obj.title;
  if (typeof obj.readOnlyHint === 'boolean') out.readOnlyHint = obj.readOnlyHint;
  if (typeof obj.destructiveHint === 'boolean') out.destructiveHint = obj.destructiveHint;
  if (typeof obj.idempotentHint === 'boolean') out.idempotentHint = obj.idempotentHint;
  if (typeof obj.openWorldHint === 'boolean') out.openWorldHint = obj.openWorldHint;
  return Object.keys(out).length > 0 ? out : undefined;
}
