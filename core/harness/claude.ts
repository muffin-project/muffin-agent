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
 * Claude Code (`claude -p --output-format stream-json`), ADR-0117 D-6/D-7.
 *
 * **Chi è l'harness.** Solo il binario `claude` **dell'owner, installato e non
 * modificato**, col **login personale dell'owner**. Nessuna via con chiave API,
 * nessun SDK, nessun token che passi per Muffin: il login è un file che Muffin
 * *collega* senza leggerlo (`authLink`), e l'ambiente della CLI non contiene
 * `ANTHROPIC_API_KEY` perché la sandbox ricostruisce l'ambiente da una lista corta.
 * Rispettare i termini d'uso di Anthropic è responsabilità dell'owner
 * (code.claude.com/docs/en/legal-and-compliance).
 *
 * Flag letti da code.claude.com/docs/en/cli-reference e /headless (2026-12-01):
 *
 *  - `--output-format stream-json --verbose`: un JSON per riga (`system/init` con
 *    `session_id`, `assistant`, `user`, `system/api_retry`, `result` con
 *    `permission_denials`).
 *  - `--permission-mode dontAsk` + `--allowedTools`: ciò che non è nell'elenco è
 *    negato, senza domande. `--permission-prompts none`: nessuno risponde.
 *  - `--setting-sources user`: **non** carica le impostazioni di progetto né locali
 *    (gli hook del progetto sono input ostile, e `-p` li eseguirebbe). `user` qui è
 *    `stateDir` (`CLAUDE_CONFIG_DIR`): vuoto, mai `~/.claude`.
 *  - `--strict-mcp-config` senza `--mcp-config`: nessun server MCP.
 *  - `--disable-slash-commands`: né skill né comandi.
 *  - NIENTE `--bare`: non legge il login OAuth/keychain, quindi con il login
 *    personale non parte. Le tre righe sopra ne fanno le veci.
 *  - `--max-turns`: tetto dei turni, lo applica la CLI.
 */

export const CLAUDE_DOMAINS = [
  'api.anthropic.com',
  'platform.claude.com',
  'console.anthropic.com',
] as const;

const SUMMARY_MAX = 4_000;
const EDIT_TOOLS = ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash'] as const;
const READ_TOOLS = ['Read', 'Glob', 'Grep'] as const;
/** Mai: la rete aperta della CLI sarebbe un secondo canale, e un agente nell'agente un secondo livello. */
const NEVER_TOOLS = ['WebFetch', 'WebSearch', 'Agent', 'Task'] as const;
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

type Block = {
  type?: string;
  text?: string;
  name?: string;
  input?: Record<string, unknown>;
};
type Raw = {
  type?: string;
  subtype?: string;
  session_id?: string;
  message?: { content?: Block[] | string };
  is_error?: boolean;
  result?: string;
  error?: string;
  error_status?: number | null;
  permission_denials?: { tool_name?: string; tool_input?: Record<string, unknown> }[];
};

export type ClaudeState = {
  sessionId?: string;
  turns: number;
  changed: Set<string>;
  result?: Raw;
};

function describeInput(input: Record<string, unknown> | undefined): string {
  if (input === undefined) return '';
  for (const key of ['command', 'file_path', 'path', 'pattern', 'url']) {
    const value = input[key];
    if (typeof value === 'string') return clip(value, 200);
  }
  return '';
}

export function parseClaudeLine(state: ClaudeState, raw: string): HarnessEvent[] {
  const text = raw.trim();
  if (text === '' || !text.startsWith('{')) return [];
  let msg: Raw;
  try {
    msg = JSON.parse(text) as Raw;
  } catch {
    return [];
  }
  if (typeof msg.session_id === 'string') state.sessionId = msg.session_id;
  const out: HarnessEvent[] = [];
  if (msg.type === 'assistant') {
    state.turns += 1;
    const content = msg.message?.content;
    for (const block of Array.isArray(content) ? content : []) {
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
        out.push({ t: 'progress', text: clip(block.text, 400) });
      } else if (block.type === 'tool_use' && typeof block.name === 'string') {
        if (WRITE_TOOLS.has(block.name)) {
          const file = block.input?.file_path ?? block.input?.notebook_path;
          if (typeof file === 'string') state.changed.add(file);
        }
        out.push({ t: 'tool', name: block.name, summary: describeInput(block.input) });
      }
    }
  } else if (msg.type === 'system' && msg.subtype === 'api_retry') {
    const why = msg.error ?? 'unknown';
    out.push({
      t: 'progress',
      text: `Claude Code riprova (${why}${msg.error_status != null ? `, HTTP ${msg.error_status}` : ''}).`,
    });
  } else if (msg.type === 'result') {
    state.result = msg;
  }
  return out;
}

export function claudeParser(): HarnessParser & { state: ClaudeState } {
  const state: ClaudeState = { turns: 0, changed: new Set() };
  return {
    state,
    line: (raw) => parseClaudeLine(state, raw),
    steps: () => state.turns,
    end(): HarnessEvent[] {
      const r = state.result;
      if (r === undefined) {
        return [
          {
            t: 'error',
            kind: 'crash',
            detail: 'Claude Code è finito senza un messaggio `result`.',
          },
        ];
      }
      const text = typeof r.result === 'string' ? r.result : '';
      if (r.subtype === 'error_max_turns') {
        return [{ t: 'error', kind: 'budget', detail: 'Tetto di turni raggiunto.' }];
      }
      if (r.is_error === true || (r.subtype !== undefined && r.subtype !== 'success')) {
        const why = text !== '' ? text : (r.subtype ?? 'errore');
        return [{ t: 'error', kind: classifyError(why), detail: clip(why) }];
      }
      return [
        {
          t: 'result',
          ok: true,
          summary: clip(text === '' ? '(nessun messaggio finale)' : text, SUMMARY_MAX),
          ...(state.sessionId === undefined ? {} : { sessionId: state.sessionId }),
          changed: [...state.changed],
          denied: (r.permission_denials ?? []).map((d) =>
            clip(`${d.tool_name ?? '?'} ${describeInput(d.tool_input)}`.trim(), 160),
          ),
        },
      ];
    },
  };
}

function configDir(host: HarnessHost): string {
  const set = host.env.CLAUDE_CONFIG_DIR;
  return set !== undefined && set !== '' ? set : join(host.home, '.claude');
}

const CREDENTIALS = '.credentials.json';

export const claudeHarness: CodingHarness = {
  id: 'claude',
  label: 'Claude Code',

  async probe(host): Promise<HarnessProbe> {
    const bin = host.which('claude');
    if (bin === undefined) {
      return {
        installed: false,
        auth: 'unknown',
        hint: 'Claude Code non è installato (code.claude.com/docs/en/setup).',
      };
    }
    const version = await host.exec('claude', ['--version']).catch(() => undefined);
    const status = await host.exec('claude', ['auth', 'status']).catch(() => undefined);
    const base = {
      installed: true,
      ...(version?.code === 0 ? { version: version.stdout.trim() } : {}),
    };
    if (status === undefined) return { ...base, auth: 'unknown' };
    if (status.code !== 0) {
      return { ...base, auth: 'missing', hint: 'Esegui `claude auth login` nel tuo terminale.' };
    }
    // Loggato, ma il login deve stare in un file per entrare nella sandbox: su macOS
    // di norma sta nel Keychain, che la sandbox non raggiunge e che è legato alla
    // cartella di configurazione. Lo diciamo, invece di fallire a metà lavoro.
    if (!host.exists(join(configDir(host), CREDENTIALS))) {
      return {
        ...base,
        auth: 'missing',
        hint:
          host.platform === 'darwin'
            ? 'Il login di Claude Code è nel Keychain di macOS, che la sandbox di Muffin non raggiunge: oggi Claude Code come harness funziona solo con il login salvato in un file.'
            : `Manca ${join(configDir(host), CREDENTIALS)}: rifai \`claude auth login\`.`,
      };
    }
    return { ...base, auth: 'ok' };
  },

  invocation(job: HarnessJob, ctx) {
    const tools = job.mode === 'edit' ? EDIT_TOOLS : READ_TOOLS;
    const argv = [
      'claude',
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      'dontAsk',
      '--permission-prompts',
      'none',
      '--allowedTools',
      tools.join(','),
      '--disallowedTools',
      NEVER_TOOLS.join(','),
      '--setting-sources',
      'user',
      '--strict-mcp-config',
      '--disable-slash-commands',
      '--max-turns',
      String(job.budget.maxTurns),
      ...(job.model === undefined ? [] : ['--model', job.model]),
      ...(job.resume === undefined ? [] : ['--resume', job.resume]),
      // `--allowedTools` è variadico e un brief che inizia con `-` sarebbe un flag:
      // il brief sta sempre dopo `--`.
      '--',
      job.brief,
    ];
    return {
      argv,
      env: {
        CLAUDE_CONFIG_DIR: ctx.stateDir,
        // Niente telemetria, niente aggiornamenti automatici dentro il lavoro: ogni
        // host in più sarebbe un dominio in più da concedere.
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
      },
      domains: [...CLAUDE_DOMAINS],
    };
  },

  parser: claudeParser,

  authLink(host) {
    return { source: join(configDir(host), CREDENTIALS), target: CREDENTIALS };
  },
};
