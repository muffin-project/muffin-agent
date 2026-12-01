import { createHash } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { classifyError, clip } from './classify.js';
import type {
  CodingHarness,
  HarnessEvent,
  HarnessHost,
  HarnessJob,
  HarnessProbe,
} from './types.js';

/**
 * Il confine comune a ogni harness (ADR-0117 D-6/D-7). Un adapter dice *cosa* lanciare;
 * qui si decide *dove* e *con quali limiti*:
 *
 *  1. **Dentro la sandbox di Muffin** (`executor.run`), con scrittura solo nel progetto
 *     (modalità `edit`) e nello `stateDir` della CLI; in `read-only` il progetto non è
 *     scrivibile affatto, e non è la CLI a promettere di non scriverci.
 *  2. **Rete**: i soli host del provider della CLI più quelli che l'owner ha concesso
 *     al progetto. Tutto il resto è chiuso dal proxy della sandbox.
 *  3. **Credenziali**: Muffin non le legge né le copia né le passa. Collega il file di
 *     login della CLI dentro `stateDir` (symlink) e lo rende leggibile — lui solo,
 *     in sola lettura — alla sandbox. Se la CLI deve rinnovare il token, la scrittura
 *     fallisce e il lavoro dice `auth`: l'owner rifà il login dal suo terminale.
 *  4. **Budget**: turni (la CLI o noi), secondi, byte; superati, il processo è ucciso.
 *  5. **Un solo input ostile in meno**: ambiente ricostruito (nessuna chiave API), niente
 *     config/hook/MCP del progetto (flag dell'adapter), brief dopo `--`.
 */

/** Un argomento di `execve` non supera 128 KiB su Linux: oltre, il lavoro non parte nemmeno. */
export const BRIEF_MAX_CHARS = 100_000;
/** Eventi tenuti in memoria per lavoro (i più recenti): un harness loquace non riempie il processo. */
const EVENTS_KEPT = 200;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{7,127}$/;

export type HarnessExec = {
  run(req: {
    command: string;
    cwd: string;
    writeScope: readonly string[];
    timeoutMs?: number;
    signal?: AbortSignal;
    allowedDomains?: readonly string[];
    readAllow?: readonly string[];
    onStdout?: (chunk: string) => void;
    validateScope?: () => void;
  }): Promise<{
    code: number | null;
    stdout: string;
    stderr: string;
    truncated: boolean;
    timedOut: boolean;
    durationMs: number;
  }>;
};

export type HarnessRunDeps = {
  executor: HarnessExec;
  host: HarnessHost;
  /** Dove tenere gli `stateDir`. Predefinito: una cartella 0700 sotto il tmp dell'utente. */
  stateRoot?: string;
};

export type HarnessRunOptions = {
  /** La radice del progetto concesso (ciò che `edit` rende scrivibile e il checkpoint copre). */
  projectRoot: string;
  /** Domini che l'owner ha concesso al progetto (F4). */
  grantDomains?: readonly string[];
  signal?: AbortSignal;
  onEvent?: (event: HarnessEvent) => void;
  /** Rivalida l'identità della cartella approvata subito prima di lanciare (come `project_run`). */
  validateScope?: () => void;
};

export type HarnessOutcome = {
  events: HarnessEvent[];
  /** L'ultimo evento: `result` o `error`. */
  final: Extract<HarnessEvent, { t: 'result' | 'error' }>;
  durationMs: number;
  harness: string;
  probe: HarnessProbe;
};

export function defaultStateRoot(uid: number | undefined = process.getuid?.()): string {
  return join(tmpdir(), `muffin-harness-${uid ?? 'u'}`);
}

function shq(word: string): string {
  return `'${word.replaceAll("'", `'"'"'`)}'`;
}

function validateJob(job: HarnessJob): string | undefined {
  if (job.brief.trim() === '') return 'il brief è vuoto';
  if (job.brief.length > BRIEF_MAX_CHARS) return `il brief supera ${BRIEF_MAX_CHARS} caratteri`;
  if (job.brief.includes('\0')) return 'il brief contiene un byte nullo';
  if (!isAbsolute(job.cwd)) return 'cwd deve essere un percorso assoluto';
  if (job.mode !== 'read-only' && job.mode !== 'edit') return 'modalità sconosciuta';
  const b = job.budget;
  for (const [name, v] of Object.entries(b)) {
    if (!Number.isInteger(v) || v < 1) return `il budget ${name} dev'essere un intero positivo`;
  }
  if (job.resume !== undefined && !SESSION_ID.test(job.resume)) {
    return 'id di sessione non valido';
  }
  if (job.model !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,80}$/.test(job.model)) {
    return 'nome di modello non valido';
  }
  return undefined;
}

/**
 * Cartella di stato della CLI per **questo progetto**: `<stateRoot>/<harness>/<hash>`.
 * L'hash è del percorso reale della radice, così due progetti non condividono sessioni
 * e `resume` ritrova solo lavori dello stesso progetto.
 */
export function stateDirFor(stateRoot: string, harnessId: string, projectRoot: string): string {
  const key = createHash('sha256').update(realpathSync(projectRoot)).digest('hex').slice(0, 16);
  return join(stateRoot, harnessId, key);
}

function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

/** Collega (non copia, non legge) il login della CLI dentro `stateDir`. */
function linkAuth(stateDir: string, link: { source: string; target: string }): void {
  const at = join(stateDir, link.target);
  try {
    const st = lstatSync(at);
    if (!st.isSymbolicLink()) return; // un file vero lo ha messo la CLI: non lo tocchiamo
    if (readlinkSync(at) === link.source) return;
    unlinkSync(at);
  } catch {
    // non c'è ancora
  }
  symlinkSync(link.source, at);
}

/** Radici di sola lettura che servono a far partire l'eseguibile dentro la sandbox. */
export function binaryReadRoots(bin: string, node: string | undefined): string[] {
  const roots = new Set<string>([dirname(bin)]);
  const marker = `${sep}node_modules${sep}`;
  const i = bin.indexOf(marker);
  if (i >= 0) {
    // …/node_modules/<pkg> o …/node_modules/@scope/<pkg>: tutto il pacchetto.
    const rest = bin.slice(i + marker.length).split(sep);
    const depth = rest[0]?.startsWith('@') ? 2 : 1;
    roots.add(bin.slice(0, i + marker.length) + rest.slice(0, depth).join(sep));
    // Uno script Node ha bisogno di Node (e della sua libreria accanto).
    if (node !== undefined) roots.add(dirname(dirname(node)));
  }
  return [...roots];
}

function pushEvent(
  kept: HarnessEvent[],
  on: ((e: HarnessEvent) => void) | undefined,
  e: HarnessEvent,
) {
  kept.push(e);
  if (kept.length > EVENTS_KEPT) kept.shift();
  try {
    on?.(e);
  } catch {
    // chi ascolta non fa fallire il lavoro
  }
}

function fail(
  harness: CodingHarness,
  probe: HarnessProbe,
  kind: Extract<HarnessEvent, { t: 'error' }>['kind'],
  detail: string,
  events: HarnessEvent[] = [],
  durationMs = 0,
): HarnessOutcome {
  return {
    events,
    final: { t: 'error', kind, detail },
    durationMs,
    harness: harness.id,
    probe,
  };
}

export async function runHarness(
  harness: CodingHarness,
  job: HarnessJob,
  deps: HarnessRunDeps,
  opts: HarnessRunOptions,
): Promise<HarnessOutcome> {
  const none: HarnessProbe = { installed: false, auth: 'unknown' };
  const invalid = validateJob(job);
  if (invalid !== undefined) return fail(harness, none, 'policy', invalid);

  const probe = await harness.probe(deps.host);
  if (!probe.installed) {
    return fail(harness, probe, 'unavailable', probe.hint ?? `${harness.label} non è installato.`);
  }
  if (probe.auth === 'missing') {
    return fail(harness, probe, 'auth', probe.hint ?? `${harness.label}: login mancante.`);
  }

  const stateRoot = deps.stateRoot ?? defaultStateRoot();
  const stateDir = stateDirFor(stateRoot, harness.id, opts.projectRoot);
  ensurePrivateDir(stateRoot);
  ensurePrivateDir(dirname(stateDir));
  ensurePrivateDir(stateDir);
  const link = harness.authLink(deps.host);
  if (link !== undefined) {
    if (!deps.host.exists(link.source)) {
      return fail(
        harness,
        probe,
        'auth',
        `${harness.label}: non trovo il login. ${probe.hint ?? ''}`.trim(),
      );
    }
    linkAuth(stateDir, link);
  }

  const inv = harness.invocation(job, { stateDir });
  const [name = '', ...args] = inv.argv;
  const bin = deps.host.which(name);
  if (bin === undefined) {
    return fail(
      harness,
      probe,
      'unavailable',
      `${harness.label}: l'eseguibile \`${name}\` non è sul PATH.`,
    );
  }
  const command =
    'exec env ' +
    [...Object.entries(inv.env).map(([k, v]) => `${k}=${shq(v)}`), shq(bin), ...args.map(shq)].join(
      ' ',
    );

  const domains = [...new Set([...inv.domains, ...(opts.grantDomains ?? [])])];
  const writeScope = job.mode === 'edit' ? [opts.projectRoot, stateDir] : [stateDir];
  const readAllow = [
    ...binaryReadRoots(bin, deps.host.which('node')),
    ...(link === undefined ? [] : [link.source]),
  ];

  // Budget: un solo AbortController per tutto ciò che può fermare il lavoro.
  const controller = new AbortController();
  const onOuter = (): void => controller.abort();
  opts.signal?.addEventListener('abort', onOuter, { once: true });
  if (opts.signal?.aborted) controller.abort();
  let overBudget: string | undefined;
  const stop = (why: string): void => {
    if (overBudget === undefined) overBudget = why;
    controller.abort();
  };

  const parser = harness.parser();
  const events: HarnessEvent[] = [];
  let bytes = 0;
  let buffer = '';
  const feed = (line: string): void => {
    for (const e of parser.line(line)) pushEvent(events, opts.onEvent, e);
    if (parser.steps() > job.budget.maxTurns) {
      stop(`tetto di ${job.budget.maxTurns} passi raggiunto`);
    }
  };
  const onStdout = (chunk: string): void => {
    bytes += Buffer.byteLength(chunk);
    if (bytes > job.budget.maxOutputBytes) {
      stop(`tetto di ${job.budget.maxOutputBytes} byte di output raggiunto`);
      return;
    }
    buffer += chunk;
    let nl = buffer.indexOf('\n');
    while (nl >= 0) {
      feed(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf('\n');
    }
    // Una riga senza fine che cresce oltre il tetto non è JSONL: la si ferma qui.
    if (buffer.length > job.budget.maxOutputBytes) stop('riga di output senza fine');
  };

  const started = Date.now();
  let exec: Awaited<ReturnType<HarnessExec['run']>> | undefined;
  try {
    exec = await deps.executor.run({
      command,
      cwd: job.cwd,
      writeScope,
      timeoutMs: job.budget.timeoutMs,
      signal: controller.signal,
      allowedDomains: domains,
      readAllow,
      onStdout,
      ...(opts.validateScope === undefined ? {} : { validateScope: opts.validateScope }),
    });
  } catch (error) {
    if (overBudget === undefined && !controller.signal.aborted) throw error;
    // abortito da noi (budget) o dall'esterno: l'esito sotto lo dice
  } finally {
    opts.signal?.removeEventListener('abort', onOuter);
  }
  if (buffer.trim() !== '' && overBudget === undefined) feed(buffer);
  const durationMs = Date.now() - started;

  if (overBudget !== undefined) {
    return fail(harness, probe, 'budget', overBudget, events, durationMs);
  }
  if (exec === undefined) {
    return fail(harness, probe, 'crash', 'Il lavoro è stato interrotto.', events, durationMs);
  }
  if (exec.timedOut) {
    return fail(
      harness,
      probe,
      'timeout',
      `nessun risultato entro ${Math.round(job.budget.timeoutMs / 1000)} s`,
      events,
      durationMs,
    );
  }
  for (const e of parser.end()) pushEvent(events, opts.onEvent, e);
  const last = events.at(-1);
  const stderrTail = clip(exec.stderr.slice(-2_000));
  if (last?.t === 'result' && exec.code === 0) {
    return { events, final: last, durationMs, harness: harness.id, probe };
  }
  if (last?.t === 'error') {
    // Se la CLI non ha detto perché, lo stderr può: più preciso di «crash».
    const detail =
      last.kind === 'crash' && stderrTail !== '' ? `${last.detail} ${stderrTail}` : last.detail;
    const kind = last.kind === 'crash' && stderrTail !== '' ? classifyError(stderrTail) : last.kind;
    return fail(harness, probe, kind, detail, events, durationMs);
  }
  return fail(
    harness,
    probe,
    stderrTail === '' ? 'crash' : classifyError(stderrTail),
    `${harness.label} è uscito con codice ${exec.code ?? '?'}. ${stderrTail}`.trim(),
    events,
    durationMs,
  );
}
