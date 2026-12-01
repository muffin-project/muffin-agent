import { realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { z } from 'zod';
import type { CapabilityDecl } from '../../core/policy/types.js';
import type { Project, ProjectRegistry } from '../../core/projects/registry.js';
import { EXEC_MAX_TIMEOUT_MS, type SandboxExecutor } from '../../core/sandbox/executor.js';
import type { RegisteredTool, ToolContext } from '../loop.js';
import type { ToolSpec } from '../providers/types.js';
import { formatExecOutcome, sandboxAssente, shellInvocation } from './shell.js';

/**
 * `project_run` — un comando dentro un **progetto concesso** (ADR-0117, F3, D-3).
 *
 * Qui nasce l'unico rilassamento di un `ask` di questa slice, e per questo è
 * stretto su ogni lato:
 *
 *  - **Dove**: solo con `cwd` dentro un progetto che l'owner ha concesso con
 *    `--scrittura --comandi` (`muffin progetto`). Fuori da lì il tool risponde
 *    che non c'è, e `shell_run`/`shell_run_write` restano come sono (ADR-0091).
 *  - **Come**: la stessa sandbox di `shell_run_write` (`executor.run`), con la
 *    **sola** cartella del progetto scrivibile, rete spenta (i domini per
 *    progetto sono F4), e nessun retry non contenuto.
 *  - **Con quale rete di sicurezza**: `reversible: 'undoable'` + `checkpointRoot`.
 *    Il loop prende il git ombra del progetto **prima** di eseguire; se non ci
 *    riesce — o se su questo host il confine non tiene (`autoAllowBlocker`) —
 *    **chiede** all'owner con una card che dice perché (senza canale interattivo
 *    il comando non parte). È il patto del journal — *senza copia, niente auto-
 *    allow* — portato da un file a una cartella. `/annulla` lo disfa.
 *  - **Per chi**: il kernel lo giudica come ogni `draft`; un principal
 *    `system`/`agent` (routine, job) resta `ask` in coda perché `risk: 'high'`
 *    (`core/policy/decide.ts`, ADR-0074). Nessuna routine esegue da sola.
 *
 * Non copre — e lo dice all'owner, non lo nasconde — ciò che un comando può fare
 * **fuori** dall'albero e dalla rete: segnali ai processi dello stesso utente e
 * consumo di CPU. Sono i residui di ADR-0018, già dichiarati per le due corsie
 * shell, e non sono peggiori qui.
 */
export const projectExecCapability: CapabilityDecl = {
  id: 'sys.project.exec',
  effect: 'host',
  risk: 'high',
  // `undoable` è una promessa, e il loop la mantiene: senza checkpoint il
  // comando non parte (vedi sopra). Se questa riga diventasse `'yes'` il kernel
  // direbbe `allow` e la promessa non sarebbe più verificata da nessuno.
  reversible: 'undoable',
  rerunnable: false,
  resourceKind: 'none',
  policyArgs: ['command'],
  hostOnly: true,
  timeoutMs: EXEC_MAX_TIMEOUT_MS,
};

export const projectRunSpec: ToolSpec = {
  name: 'project_run',
  description:
    'Run a non-interactive shell command INSIDE a project the owner granted for commands. Use it when you work ' +
    'in such a project: tests, build, lint, codegen, git read-only. Not for anything outside one (use shell_run ' +
    'or shell_run_write there, which ask), nor for editing a single file (fs_edit / fs_write), nor for the ' +
    'network unless the command needs it (see `network`). It runs without asking when a checkpoint can be taken (otherwise the owner is asked): it is sandboxed, writes only inside that project, has no ' +
    'network, and every call takes a checkpoint first so the owner can undo it with /annulla. `cwd` is required ' +
    'and must be an absolute path inside such a project. A pipeline fails if any stage fails and a ' +
    'sequence stops at the first failing command. The working directory does not persist between calls. ' +
    'Network is OFF by default. Set `network: true` only for a command that needs it (install dependencies, git ' +
    'fetch): it then reaches ONLY the hosts the owner granted to that project, nothing else (the error names them if ' +
    'none). After this turn has read untrusted content the owner is asked first. ' +
    'Returns the exit code, stdout and stderr (long output is cut head-and-tail).',
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The command line, run with bash -c.' },
      cwd: {
        type: 'string',
        description: 'Absolute path of the directory to run in, inside a granted project.',
      },
      timeout_ms: {
        type: 'integer',
        description: `Kill after this many ms (max ${EXEC_MAX_TIMEOUT_MS}).`,
      },
      network: {
        type: 'boolean',
        description:
          "true: let this command reach the owner's granted hosts for this project (and no others). Default false.",
      },
      description: { type: 'string', description: 'One short line: what this command is for.' },
    },
    required: ['command', 'cwd', 'description'],
  },
};

const argsSchema = z.object({
  command: z.string().min(1),
  cwd: z.string().min(1),
  timeout_ms: z.number().int().min(1_000).max(EXEC_MAX_TIMEOUT_MS).optional(),
  description: z.string().optional(),
  network: z.boolean().optional(),
});

type WriteExec = Pick<SandboxExecutor, 'run'>;

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

/**
 * Il progetto che consente comandi per questo `cwd`, sul percorso **reale** (un
 * symlink dentro il progetto che punta fuori non porta fuori il grant), o un
 * errore che spiega cosa serve.
 */
export function projectForExec(registry: ProjectRegistry, args: unknown): Project {
  const parsed = argsSchema.safeParse(args);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`invalid arguments: ${issue?.path.join('.') ?? '?'} — ${issue?.message ?? ''}`);
  }
  return projectForCwd(registry, parsed.data.cwd);
}

/** Lo stesso, per un tool che ha un `cwd` ma non un `command` (`harness_run`). */
export function projectForCwd(registry: ProjectRegistry, cwd: string): Project {
  if (!isAbsolute(cwd)) {
    throw new Error('cwd must be an absolute path inside a granted project');
  }
  let real: string;
  try {
    real = realpathSync(cwd);
  } catch {
    throw new Error(`cwd does not exist: ${cwd}`);
  }
  const live = new Set(registry.scopeRoots().map((r) => r.id));
  const eligible = registry
    .active()
    .filter((p) => live.has(p.id) && p.access === 'write' && p.exec === 'sandboxed');
  const hit = eligible.find((p) => inside(p.path, real));
  if (hit === undefined) {
    const lista = eligible.map((p) => p.path);
    throw new Error(
      lista.length === 0
        ? 'no project is granted for commands. The owner can grant one with `muffin progetto aggiungi <dir> --scrittura --comandi`.'
        : `${cwd} is not inside a project granted for commands (${lista.join(', ')}).`,
    );
  }
  return hit;
}

/**
 * Dove il confine non tiene ancora, `project_run` chiede invece di partire.
 * Su Linux il sandbox nega `socket(AF_UNIX, …)` con un filtro seccomp verificato
 * dall'autotest; su macOS Seatbelt oggi non lo fa, e un comando che raggiunge un
 * socket locale (il gateway di Muffin, il demone di un altro progetto) esce dal
 * recinto che l'auto-allow presuppone. Quando il blocco esiste anche lì, questa
 * è l'**unica** riga da cambiare (ADR-0117, rischi residui).
 */
export function afUnixBlockMissing(
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  return platform === 'linux'
    ? undefined
    : `su ${platform === 'darwin' ? 'macOS' : platform} il sandbox non blocca ancora i socket locali (AF_UNIX): un comando potrebbe uscire dal recinto`;
}

/**
 * Da questo tier in su il turno ha letto qualcosa che non è parola dell'owner
 * (disco = 2, web/MCP = 3: ADR-0044). Una `project_run` con `network: true` e un
 * grant di domini **chiede** invece di partire: github.com e un registry
 * accettano dati, e un file di un repo ostile può chiedere al modello di
 * mandarglieli. Senza `network` non c'è nessuna domanda (F3), e un turno
 * dell'owner pulito (tier < 2) apre la rete del grant da solo. Stessa soglia di
 * `paramsMaxTaint` del kernel (`core/policy/matrix.ts`): una sola idea di
 * «abbastanza non fidato da chiedere».
 */
export const NET_ASK_FROM_TAINT = 2;

function networkAfterUntrusted(
  registry: ProjectRegistry,
  args: Record<string, unknown>,
  ctx: ToolContext,
): string | undefined {
  if (args.network !== true) return undefined;
  const project = projectForExec(registry, args);
  if (project.net.length === 0) return undefined; // niente da aprire: lo dice l'handler
  if (ctx.taint() < NET_ASK_FROM_TAINT) return undefined;
  return `chiede la rete verso ${project.net.join(', ')} dopo che questo turno ha letto contenuto non fidato (un file o una pagina potrebbe averlo scritto per far uscire dati)`;
}

export function makeProjectRunTool(
  executor: WriteExec,
  registry: ProjectRegistry,
  platform: NodeJS.Platform = process.platform,
): RegisteredTool {
  return {
    autoAllowBlocker: (args, ctx) =>
      afUnixBlockMissing(platform) ?? networkAfterUntrusted(registry, args, ctx),
    capability: projectExecCapability.id,
    spec: projectRunSpec,
    throwTier: 0,
    checkpointRoot: (args) => projectForExec(registry, args).path,
    approvalScope: (args) => {
      const project = projectForExec(registry, args);
      return shellInvocation(project.path, { command: 'x', cwd: (args as { cwd: string }).cwd })
        .scope;
    },
    handler: async (args, ctx) => {
      let project: Project;
      let invocation: ReturnType<typeof shellInvocation>;
      try {
        project = projectForExec(registry, args);
        invocation = shellInvocation(project.path, args);
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
          tier: 0,
        };
      }
      const parsed = argsSchema.safeParse(args);
      const vuoleRete = parsed.success && parsed.data.network === true;
      if (vuoleRete && project.net.length === 0) {
        return {
          content:
            `Questo progetto non ha domini concessi: la rete resta spenta. L'owner può concederli con ` +
            `\`muffin progetto aggiungi ${project.path} --scrittura --comandi --rete registry.npmjs.org,github.com\`. ` +
            `Non ho eseguito il comando.`,
          isError: true,
          tier: 0,
        };
      }
      const approvedScope = ctx.approvedScope;
      const { command, timeoutMs } = invocation;
      try {
        const result = await executor.run({
          command,
          cwd: invocation.cwdResolved,
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          writeScope: [invocation.rootResolved],
          ...(vuoleRete ? { allowedDomains: project.net } : {}),
          ...(approvedScope === undefined
            ? {}
            : {
                validateScope: () => {
                  if (shellInvocation(project.path, args).scope !== approvedScope) {
                    throw new Error(
                      'La cartella approvata è cambiata. Non ho eseguito il comando.',
                    );
                  }
                },
              }),
        });
        return formatExecOutcome(command, result);
      } catch (error) {
        return { content: sandboxAssente(projectRunSpec.name, error), isError: true, tier: 0 };
      }
    },
  };
}
