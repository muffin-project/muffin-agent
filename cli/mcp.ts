import { connectServer, mcpStartupMessage } from '../core/mcp/connect.js';
import {
  loadMcpRegistry,
  McpConfigError,
  type McpServerEntry,
  pinTools,
  saveMcpRegistry,
  verifyTools,
} from '../core/mcp/registry.js';
import { type EgressWidenDeps, widenEgressForCapability } from '../core/rot/egress-writer.js';
import { looksLikeSecretValue } from '../core/tracing/redact.js';

/**
 * Operator verbs over the MCP allowlist — the audit surface the threat model
 * names (`muffin mcp list --verify`, §c-bis).
 *
 * `add` is also the re-approval path: approving means READING what the tools
 * say they do and pinning it. So `add` prints every description before it
 * pins — the owner approves text they have seen, not a count. Re-running
 * `add <name>` with no command reconnects the stored entry and re-pins:
 * that is what "rivedi e ri-approva" resolves to.
 *
 * **`--host` is the second door of the same lock (ADR-0058).** A local MCP
 * server is already part of the trusted computing base — `docs/architecture/SECURITY.md`
 * §10 says so plainly, nothing here contains what it can reach — so `--host`
 * is not a containment claim. It is the declaration `rot/egress.json` already
 * promises to be honest about ("everywhere muffin can reach", comment in
 * `agent/tools/search.ts`): naming the destinations this server needs, in the
 * same sealed file `sys.http`/`sys.search` are gated by, through the same
 * `widenEgressForCapability` that `muffin search` uses — one confirmation
 * naming every host, never inferred from the command or its arguments.
 */

export const MCP_USAGE = `usage:
  muffin mcp list                    i server approvati, nessun avvio
  muffin mcp list --verify [name]    avvia e verifica un server, tutti se ometti il nome
  muffin mcp add <name> [--env K=V]... [--host HOST]... -- <command> [args...]
  muffin mcp add <name>               ri-approva un server esistente (ripinna i tool)
  muffin mcp remove <name>

  --host HOST  ripetibile: un host che questo server deve poter raggiungere.
                Viene aggiunto a rot/egress.json (stessa allowlist di
                sys.http/sys.search) dopo una conferma esplicita a terminale.
  credenziali: muffin secret set + --env K=secret://nome, se il server legge da env.
  La rilevazione di valori sensibili letterali copre formati noti, non ogni token:
  non passare segreti direttamente con --env o negli argomenti del comando.
`;

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export async function cmdMcpAdd(
  home: string,
  name: string,
  command: string | undefined,
  args: string[],
  env: Record<string, string>,
  hosts: readonly string[] = [],
  egressDeps: EgressWidenDeps = { out: (l) => process.stdout.write(`${l}\n`) },
): Promise<number> {
  if (!NAME_RE.test(name)) {
    process.stderr.write(`nome non valido: "${name}" (minuscole, cifre, - e _, max 32)\n`);
    return 78;
  }
  if ([command, ...args].some((value) => value !== undefined && looksLikeSecretValue(value))) {
    process.stderr.write(
      'un valore con forma di credenziale è già passato nella command line di Muffin; server non avviato né registrato.\n' +
        'Se era un segreto reale, revocalo. Registralo con `muffin secret set` e passa solo `secret://nome` via `--env` se il server legge credenziali da env.\n',
    );
    return 78;
  }
  const registry = loadMcpRegistry(home);
  const existing = Object.hasOwn(registry.servers, name) ? registry.servers[name] : undefined;

  let entry: McpServerEntry;
  if (command) {
    entry = { command, args, env, approvedAt: new Date().toISOString(), tools: {} };
  } else if (existing) {
    entry = { ...existing, approvedAt: new Date().toISOString() };
  } else {
    process.stderr.write(`"${name}" non esiste: serve il comando.\n${MCP_USAGE}`);
    return 78;
  }

  let connection: Awaited<ReturnType<typeof connectServer>>;
  try {
    connection = await connectServer(entry, { home });
  } catch (error) {
    process.stderr.write(`connessione fallita: ${mcpStartupMessage(error)}\n`);
    return 1;
  }

  try {
    if (connection.tools.length === 0) {
      process.stderr.write(`${name} non espone alcun tool: niente da approvare.\n`);
      return 1;
    }
    const lines: string[] = [];
    try {
      entry.tools = pinTools(connection.tools);
      for (const tool of connection.tools) {
        const pin = entry.tools[tool.name];
        if (typeof pin !== 'string') throw new Error('Missing MCP pin');
        const oneLine = tool.description.replace(/\s+/g, ' ').slice(0, 100);
        lines.push(`  ${tool.name}  [${pin.slice(0, 12)}]\n    ${oneLine}\n`);
      }
    } catch {
      process.stderr.write('MCP tool verification failed. No changes were saved.\n');
      return 1;
    }
    // The owner approves text they have seen. This listing IS the approval act.
    process.stdout.write(`${name} espone ${connection.tools.length} tool:\n\n`);
    for (const line of lines) process.stdout.write(line);
    registry.servers[name] = entry;
    saveMcpRegistry(registry, home);
    process.stdout.write(
      `\n${Object.keys(entry.tools).length} tool pinnati. Ogni variazione futura sospende il server.\n`,
    );

    // Stessa porta di `muffin search`: l'owner nomina gli host con --host, e
    // solo quelli — mai dedotti dal comando o dagli argomenti del server.
    // Un fallimento qui (nessun terminale, l'owner ha detto no, un host non
    // valido, il risigillo negato) non disfa l'approvazione appena scritta —
    // il server resta registrato. Ma un `--host` nominato e non aggiunto è
    // un esito diverso da "tutto fatto", e lo status di uscita deve dirlo: uno
    // script che lancia `mcp add --host "$X"` e guarda solo l'exit code (mai
    // l'output, che è per un terminale) altrimenti non ha modo di accorgersi
    // che l'egress non si è allargato — la stessa convenzione che `mcp list
    // --verify` usa già qui sotto (pulito → 0, qualcosa da rivedere → 1), non
    // una seconda inventata per questo verbo.
    if (hosts.length > 0) {
      const esito = await widenEgressForCapability(
        home,
        hosts,
        `il server MCP «${name}»`,
        egressDeps,
      );
      if (!esito.ok) return 1;
    }
    return 0;
  } finally {
    await connection.close().catch(() => {});
  }
}

export async function cmdMcpList(
  home: string,
  verify: boolean,
  requested?: string,
): Promise<number> {
  if (requested !== undefined && (!verify || !NAME_RE.test(requested))) {
    process.stderr.write(MCP_USAGE);
    return 78;
  }
  let registry: ReturnType<typeof loadMcpRegistry>;
  try {
    registry = loadMcpRegistry(home);
  } catch (error) {
    if (error instanceof McpConfigError) {
      process.stderr.write(`${error.message}\n→ ${error.remedy}\n`);
      return 1;
    }
    throw error;
  }
  const entries = Object.entries(registry.servers).filter(
    ([name]) => requested === undefined || name === requested,
  );
  if (requested !== undefined && entries.length === 0) {
    process.stderr.write(`Server MCP "${requested}" assente. Controlla muffin mcp list.\n`);
    return 1;
  }
  if (entries.length === 0) {
    process.stdout.write('nessun server MCP approvato. `muffin mcp add` per iniziare.\n');
    return 0;
  }

  let drifted = false;
  for (const [name, entry] of entries) {
    const head = `${name.padEnd(16)} ${Object.keys(entry.tools).length} tool · approvato ${entry.approvedAt.slice(0, 10)} · ${entry.command}`;
    if (!verify) {
      process.stdout.write(`${head}\n`);
      continue;
    }
    try {
      const connection = await connectServer(entry, { home });
      let verdict: ReturnType<typeof verifyTools>;
      try {
        verdict = verifyTools(connection.tools, entry.tools);
      } finally {
        await connection.close().catch(() => {});
      }
      if (verdict.ok) {
        process.stdout.write(`${head} · PIN OK\n`);
      } else {
        drifted = true;
        const what = [
          verdict.changed.length > 0 ? `cambiati: ${verdict.changed.join(',')}` : null,
          verdict.added.length > 0 ? `nuovi: ${verdict.added.join(',')}` : null,
          verdict.removed.length > 0 ? `spariti: ${verdict.removed.join(',')}` : null,
        ]
          .filter(Boolean)
          .join(' · ');
        process.stdout.write(`${head} · DRIFT (${what}) — sospeso finché non ri-approvi\n`);
      }
    } catch (error) {
      drifted = true;
      process.stdout.write(`${head} · CONNESSIONE FALLITA (${mcpStartupMessage(error)})\n`);
    }
  }
  // Scriptable: a clean audit exits 0, anything suspicious does not.
  return drifted ? 1 : 0;
}

export function cmdMcpRemove(home: string, name: string): number {
  const registry = loadMcpRegistry(home);
  if (!Object.hasOwn(registry.servers, name)) {
    process.stderr.write(`"${name}" non è nel registro.\n`);
    return 1;
  }
  delete registry.servers[name];
  saveMcpRegistry(registry, home);
  process.stdout.write(`${name} rimosso. I suoi tool spariscono al prossimo avvio.\n`);
  return 0;
}
