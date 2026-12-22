import { type CallToolResult, Client } from '@modelcontextprotocol/client';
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

  // One deadline for negotiation AND all tools/list pages. The SDK aggregates
  // pages and enforces a page limit. Keep the deadline off subsequent tool calls.
  const timeout = options.startupTimeoutMs ?? 30_000;
  const signal = AbortSignal.timeout(timeout);
  const tools: McpToolDef[] = [];
  let connected = false;
  try {
    await client.connect(transport, { signal, timeout });
    connected = true;
    const listed = await client.listTools(undefined, { signal, timeout });
    signal.throwIfAborted();
    const seen = new Set<string>();
    for (const t of listed.tools) {
      // The registry can pin only one definition per name.
      if (seen.has(t.name)) throw new Error('Duplicate MCP tool');
      seen.add(t.name);
      const annotations = normalizzaAnnotazioni(t.annotations);
      tools.push({
        name: t.name,
        description: t.description ?? '',
        inputSchema: (t.inputSchema ?? { type: 'object' }) as Record<string, unknown>,
        // Only reviewed fields reach the pin and the reversible flag (ADR-0074).
        ...(annotations !== undefined ? { annotations } : {}),
      });
    }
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
      const { content, structuredContent, isError } = await client.callTool({
        name,
        arguments: args,
      });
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
