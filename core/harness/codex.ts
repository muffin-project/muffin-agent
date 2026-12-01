import { join } from 'node:path';
import { classifyError, clip } from './classify.js';
import type {
  CodingHarness,
  HarnessEvent,
  HarnessHost,
  HarnessJob,
  HarnessParser,
  HarnessProbe,
} from './types.js';

/**
 * Codex CLI (`codex exec --json`), ADR-0117 D-6/D-7.
 *
 * Flag letti da `codex exec --help` (0.171.0) e dalla documentazione ufficiale
 * (developers.openai.com/codex/noninteractive), non dedotti:
 *
 *  - `--json`: JSONL su stdout (`thread.started`, `turn.started|completed|failed`,
 *    `item.started|updated|completed`, `error`).
 *  - `--sandbox danger-full-access`: la **nostra** sandbox è il confine; due sandbox
 *    non si annidano (bwrap dentro bwrap fallisce, Seatbelt non applica due profili).
 *    La modalità `read-only` di Muffin si ottiene togliendo la scrittura nel progetto
 *    alla *nostra* sandbox, non chiedendo a Codex di fidarsi di sé.
 *  - `-c approval_policy="never"`: nessuna domanda, nessuno che risponda.
 *  - `--ignore-user-config --ignore-rules`: né config né regole dell'owner (l'auth
 *    resta in `CODEX_HOME`, che qui è `stateDir`). Il progetto non è «trusted»: non
 *    passiamo mai `--trust`, quindi la sua config e i suoi MCP non si caricano.
 *  - `--skip-git-repo-check`: il progetto concesso può non essere un repo; il
 *    checkpoint (git ombra) è nostro.
 *  - Niente `--ephemeral`: `resume` ha bisogno della sessione sul disco, nello
 *    `stateDir` (fuori da casa e dal progetto).
 */

export const CODEX_DOMAINS = ['chatgpt.com', 'auth.openai.com', 'api.openai.com'] as const;

/** Un riquadro di testo del modello nel risultato: abbastanza per capire, non per riempire il contesto. */
const SUMMARY_MAX = 4_000;

type Item = {
  id?: string;
  type?: string;
  text?: string;
  command?: string;
  exit_code?: number | null;
  status?: string;
  changes?: { path?: string; kind?: string }[];
  server?: string;
  tool?: string;
  query?: string;
  message?: string;
};

type Raw = {
  type?: string;
  thread_id?: string;
  item?: Item;
  message?: string;
  error?: { message?: string };
};

export function parseCodexLine(state: CodexState, raw: string): HarnessEvent[] {
  const text = raw.trim();
  if (text === '' || !text.startsWith('{')) return [];
  let msg: Raw;
  try {
    msg = JSON.parse(text) as Raw;
  } catch {
    return []; // una riga che non è JSON non è un evento: la CLI può stampare altro
  }
  const out: HarnessEvent[] = [];
  switch (msg.type) {
    case 'thread.started':
      if (typeof msg.thread_id === 'string') state.sessionId = msg.thread_id;
      return out;
    case 'item.started': {
      const item = msg.item;
      if (item?.type === 'command_execution' && item.command !== undefined) {
        state.steps += 1;
        out.push({ t: 'tool', name: 'command', summary: clip(item.command, 200) });
      } else if (item?.type === 'mcp_tool_call') {
        state.steps += 1;
        out.push({
          t: 'tool',
          name: 'mcp',
          summary: clip(`${item.server ?? '?'}/${item.tool ?? '?'}`, 200),
        });
      } else if (item?.type === 'web_search') {
        out.push({ t: 'tool', name: 'web_search', summary: clip(item.query ?? '', 200) });
      }
      return out;
    }
    case 'item.completed': {
      const item = msg.item;
      if (item === undefined) return out;
      if (item.type === 'agent_message' && typeof item.text === 'string') {
        state.lastMessage = item.text;
        out.push({ t: 'progress', text: clip(item.text, 400) });
      } else if (item.type === 'file_change') {
        state.steps += 1;
        for (const change of item.changes ?? []) {
          if (typeof change.path === 'string') state.changed.add(change.path);
        }
        out.push({
          t: 'tool',
          name: 'file_change',
          summary: clip((item.changes ?? []).map((c) => c.path ?? '?').join(', '), 200),
        });
      } else if (item.type === 'error' && typeof item.message === 'string') {
        // Un item `error` può essere solo un avviso (config, modello): non chiude il lavoro.
        out.push({ t: 'progress', text: clip(item.message, 300) });
      }
      return out;
    }
    case 'turn.completed':
      state.completed = true;
      return out;
    case 'turn.failed':
      state.failed = msg.error?.message ?? 'turn failed';
      return out;
    case 'error':
      if (typeof msg.message === 'string') state.lastError = msg.message;
      return out;
    default:
      return out;
  }
}

export type CodexState = {
  sessionId?: string;
  lastMessage?: string;
  lastError?: string;
  failed?: string;
  completed: boolean;
  steps: number;
  changed: Set<string>;
};

export function codexParser(): HarnessParser & { state: CodexState } {
  const state: CodexState = { completed: false, steps: 0, changed: new Set() };
  return {
    state,
    line: (raw) => parseCodexLine(state, raw),
    steps: () => state.steps,
    end(): HarnessEvent[] {
      const failure = state.failed ?? (state.completed ? undefined : state.lastError);
      if (failure !== undefined) {
        return [{ t: 'error', kind: classifyError(failure), detail: clip(failure) }];
      }
      if (!state.completed) {
        return [
          {
            t: 'error',
            kind: 'crash',
            detail: 'Codex è finito senza chiudere il turno (nessun `turn.completed`).',
          },
        ];
      }
      return [
        {
          t: 'result',
          ok: true,
          summary: clip(state.lastMessage ?? '(nessun messaggio finale)', SUMMARY_MAX),
          ...(state.sessionId === undefined ? {} : { sessionId: state.sessionId }),
          changed: [...state.changed],
          denied: [],
        },
      ];
    },
  };
}

function codexHome(host: HarnessHost): string {
  const set = host.env.CODEX_HOME;
  return set !== undefined && set !== '' ? set : join(host.home, '.codex');
}

export const codexHarness: CodingHarness = {
  id: 'codex',
  label: 'Codex CLI',

  async probe(host): Promise<HarnessProbe> {
    const bin = host.which('codex');
    if (bin === undefined) {
      return {
        installed: false,
        auth: 'unknown',
        hint: 'Codex CLI non è installato (`npm i -g @openai/codex`).',
      };
    }
    const version = await host.exec('codex', ['--version']).catch(() => undefined);
    const login = await host.exec('codex', ['login', 'status']).catch(() => undefined);
    const base = {
      installed: true,
      ...(version?.code === 0 ? { version: version.stdout.trim() } : {}),
    };
    if (login === undefined) return { ...base, auth: 'unknown' };
    return login.code === 0
      ? { ...base, auth: 'ok' }
      : { ...base, auth: 'missing', hint: 'Esegui `codex login` nel tuo terminale.' };
  },

  invocation(job: HarnessJob, ctx) {
    const argv = [
      'codex',
      'exec',
      ...(job.resume === undefined ? [] : ['resume']),
      '--json',
      '--skip-git-repo-check',
      '--ignore-user-config',
      '--ignore-rules',
      '--sandbox',
      'danger-full-access',
      '-c',
      'approval_policy="never"',
      ...(job.model === undefined ? [] : ['-m', job.model]),
      '-C',
      job.cwd,
      // `resume <id> <prompt>` o `<prompt>`: il brief è l'ultimo argomento, dopo `--`
      // (un brief che inizia con `-` non deve diventare un flag).
      '--',
      ...(job.resume === undefined ? [] : [job.resume]),
      job.brief,
    ];
    return { argv, env: { CODEX_HOME: ctx.stateDir }, domains: [...CODEX_DOMAINS] };
  },

  parser: codexParser,

  authLink(host) {
    // Il login ChatGPT sta in `auth.json`. Non lo apriamo: lo colleghiamo, e la CLI
    // lo legge da sé. Un login con chiave API sta nello stesso file (è dell'owner).
    return { source: join(codexHome(host), 'auth.json'), target: 'auth.json' };
  },
};
