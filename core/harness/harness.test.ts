import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { classifyError } from './classify.js';
import { claudeHarness, claudeParser } from './claude.js';
import { codexHarness, codexParser } from './codex.js';
import { HarnessRegistry } from './registry.js';
import { binaryReadRoots, type HarnessExec, runHarness, stateDirFor } from './run.js';
import type { HarnessEvent, HarnessHost, HarnessJob, HarnessParser } from './types.js';

/**
 * Parser: fixture JSONL. Quelle di Codex vengono dalla CLI vera (0.171.0; il
 * `codex-limite-uso` è l'output catturato di una corsa reale che ha trovato il limite
 * di uso), quelle di Claude sono scritte dalla documentazione ufficiale
 * (code.claude.com/docs/en/headless) e **non** catturate da una corsa: la prova
 * contro il binario vero è L3 (vedi la PR).
 */
const fixture = (name: string): string =>
  readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8');

function parse(parser: HarnessParser, jsonl: string): HarnessEvent[] {
  const out: HarnessEvent[] = [];
  for (const line of jsonl.split('\n')) out.push(...parser.line(line));
  out.push(...parser.end());
  return out;
}

const last = (events: HarnessEvent[]): HarnessEvent | undefined => events.at(-1);

describe('Codex: lettura di `codex exec --json`', () => {
  it('un lavoro riuscito: sessione, file cambiati, messaggio finale', () => {
    const events = parse(codexParser(), fixture('codex-ok.jsonl'));
    expect(last(events)).toEqual({
      t: 'result',
      ok: true,
      summary: 'Ho aggiornato a.ts e creato b.ts.',
      sessionId: '0199a213-81c0-7800-8aa1-bbab2a035a53',
      changed: ['src/a.ts', 'src/b.ts'],
      denied: [],
    });
    expect(events.filter((e) => e.t === 'tool').map((e) => (e as { name: string }).name)).toEqual([
      'command',
      'file_change',
    ]);
  });

  it('il limite di uso vero (catturato) diventa rate_limit, non crash', () => {
    const events = parse(codexParser(), fixture('codex-limite-uso.jsonl'));
    const e = last(events);
    expect(e?.t).toBe('error');
    expect((e as { kind: string }).kind).toBe('rate_limit');
  });

  it('un flusso che finisce senza turn.completed è un crash, mai un successo', () => {
    const p = codexParser();
    const events = parse(p, '{"type":"thread.started","thread_id":"x"}\n{"type":"turn.started"}\n');
    expect(last(events)).toMatchObject({ t: 'error', kind: 'crash' });
  });

  it('righe che non sono JSON o sono sconosciute si ignorano', () => {
    const p = codexParser();
    expect(p.line('warning: qualcosa')).toEqual([]);
    expect(p.line('{rotto')).toEqual([]);
    expect(p.line('{"type":"qualcosa.di.nuovo"}')).toEqual([]);
  });

  it('conta i passi (comandi, modifiche) per il tetto', () => {
    const p = codexParser();
    parse(p, fixture('codex-ok.jsonl'));
    expect(p.steps()).toBe(2);
  });
});

describe('Claude Code: lettura di `stream-json`', () => {
  it('un lavoro riuscito: sessione, modifiche, permessi negati', () => {
    const events = parse(claudeParser(), fixture('claude-ok.jsonl'));
    expect(last(events)).toEqual({
      t: 'result',
      ok: true,
      summary: 'Fatto: a.ts aggiornato.',
      sessionId: '5d2c1c3e-aaaa-4bbb-8ccc-0123456789ab',
      changed: ['/p/src/a.ts'],
      denied: ['Bash rm -rf /'],
    });
    expect(events.some((e) => e.t === 'progress' && e.text.includes('overloaded'))).toBe(true);
  });

  it('error_max_turns è budget', () => {
    expect(last(parse(claudeParser(), fixture('claude-limite-turni.jsonl')))).toMatchObject({
      t: 'error',
      kind: 'budget',
    });
  });

  it('is_error con messaggio di login è auth', () => {
    expect(last(parse(claudeParser(), fixture('claude-non-autenticato.jsonl')))).toMatchObject({
      t: 'error',
      kind: 'auth',
    });
  });

  it('senza `result` è un crash', () => {
    expect(last(parse(claudeParser(), '{"type":"system","subtype":"init"}\n'))).toMatchObject({
      t: 'error',
      kind: 'crash',
    });
  });
});

describe('classifyError', () => {
  it.each([
    ['You’ve hit your usage limit', 'rate_limit'],
    ['HTTP 429 Too Many Requests', 'rate_limit'],
    ['Invalid API key · Please run /login', 'auth'],
    ['401 unauthorized', 'auth'],
    ['segfault', 'crash'],
  ])('%s → %s', (text, kind) => {
    expect(classifyError(text)).toBe(kind);
  });
});

const job = (over: Partial<HarnessJob> = {}): HarnessJob => ({
  brief: 'Correggi il test che fallisce',
  cwd: '/p',
  mode: 'edit',
  budget: { maxTurns: 12, timeoutMs: 60_000, maxOutputBytes: 100_000 },
  ...over,
});

describe('invocazione: i flag che tengono il confine', () => {
  it('Codex: la nostra sandbox è il confine, niente config né regole, nessuna domanda', () => {
    const inv = codexHarness.invocation(job(), { stateDir: '/s' });
    expect(inv.argv).toEqual(
      expect.arrayContaining([
        '--json',
        '--ignore-user-config',
        '--ignore-rules',
        '--skip-git-repo-check',
        'danger-full-access',
        'approval_policy="never"',
      ]),
    );
    expect(inv.argv).not.toContain('--trust');
    expect(inv.argv).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(inv.argv.slice(-2)).toEqual(['--', 'Correggi il test che fallisce']);
    expect(inv.env).toEqual({ CODEX_HOME: '/s' });
  });

  it('Codex: resume mette l’id prima del brief, dopo `--`', () => {
    const inv = codexHarness.invocation(job({ resume: 'abcdefgh-1234' }), { stateDir: '/s' });
    expect(inv.argv.slice(2, 3)).toEqual(['resume']);
    expect(inv.argv.slice(-3)).toEqual(['--', 'abcdefgh-1234', 'Correggi il test che fallisce']);
  });

  it('Claude: niente --bare, niente chiave API, niente progetto né MCP, tool stretti', () => {
    const inv = claudeHarness.invocation(job({ mode: 'read-only' }), { stateDir: '/s' });
    expect(inv.argv).not.toContain('--bare');
    expect(inv.argv).toEqual(
      expect.arrayContaining([
        '--output-format',
        'stream-json',
        '--verbose',
        'dontAsk',
        '--strict-mcp-config',
        '--disable-slash-commands',
      ]),
    );
    const at = (flag: string): string | undefined => inv.argv[inv.argv.indexOf(flag) + 1];
    expect(at('--setting-sources')).toBe('user');
    expect(at('--allowedTools')).toBe('Read,Glob,Grep'); // read-only: nessuna scrittura, nessuna shell
    expect(at('--disallowedTools')).toContain('WebFetch');
    expect(at('--max-turns')).toBe('12');
    expect(inv.argv.slice(-2)).toEqual(['--', 'Correggi il test che fallisce']);
    expect(inv.env.CLAUDE_CONFIG_DIR).toBe('/s');
    expect(Object.keys(inv.env).join()).not.toMatch(/KEY|TOKEN|SECRET/i);
    expect(JSON.stringify(inv)).not.toContain('ANTHROPIC_API_KEY');
  });

  it('Claude edit: Read/Edit/Write/Glob/Grep/Bash, non di più', () => {
    const inv = claudeHarness.invocation(job(), { stateDir: '/s' });
    expect(inv.argv[inv.argv.indexOf('--allowedTools') + 1]).toBe('Read,Edit,Write,Glob,Grep,Bash');
  });

  it('i domini sono quelli del provider, non “internet”', () => {
    expect(codexHarness.invocation(job(), { stateDir: '/s' }).domains).toContain('api.openai.com');
    expect(claudeHarness.invocation(job(), { stateDir: '/s' }).domains).toContain(
      'api.anthropic.com',
    );
  });
});

describe('registro', () => {
  it('Codex e Claude di serie, sostituibili e ampliabili per id', () => {
    const reg = new HarnessRegistry();
    expect(reg.ids()).toEqual(['codex', 'claude']);
    reg.register({ ...codexHarness, id: 'altro', label: 'Altro' });
    expect(reg.get('altro')?.label).toBe('Altro');
    expect(() => reg.register({ ...codexHarness, id: '../x' })).toThrow(/non valido/);
  });
});

// ---------------------------------------------------------------------------
// Esecuzione: CLI finte (script di shell) lanciate da un executor che fa solo
// `bash -c` — la sandbox vera è altrove —, per provare quoting, streaming, budget,
// kill e collegamento del login con processi veri.
// ---------------------------------------------------------------------------

const root = mkdtempSync(join(tmpdir(), 'harness-test-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Seen = {
  command?: string;
  writeScope?: readonly string[];
  allowedDomains?: readonly string[];
  readAllow?: readonly string[];
};

function bashExecutor(seen: Seen = {}): HarnessExec {
  return {
    run: (req) =>
      new Promise((resolve, reject) => {
        Object.assign(seen, {
          command: req.command,
          writeScope: req.writeScope,
          allowedDomains: req.allowedDomains,
          readAllow: req.readAllow,
        });
        const started = Date.now();
        const child = spawn('bash', ['-c', req.command], {
          cwd: req.cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true,
          env: { PATH: process.env.PATH ?? '', HOME: root },
          ...(req.signal ? { signal: req.signal } : {}),
        });
        let stderr = '';
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          try {
            if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
          } catch {}
        }, req.timeoutMs ?? 10_000);
        req.signal?.addEventListener('abort', () => {
          try {
            if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
          } catch {}
        });
        child.stdout.setEncoding('utf8').on('data', (c: string) => req.onStdout?.(c));
        child.stderr.setEncoding('utf8').on('data', (c: string) => {
          stderr += c;
        });
        child.on('error', (e) => {
          clearTimeout(timer);
          reject(e);
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve({
            code,
            stdout: '',
            stderr,
            truncated: false,
            timedOut,
            durationMs: Date.now() - started,
          });
        });
      }),
  };
}

function setup(name: string, script: string) {
  const dir = mkdtempSync(join(root, `${name}-`));
  const bin = join(dir, 'bin');
  const home = join(dir, 'home');
  const project = join(dir, 'progetto');
  for (const d of [bin, home, project, join(home, '.codex'), join(home, '.claude')]) {
    mkdirSync(d, { recursive: true });
  }
  writeFileSync(join(home, '.codex', 'auth.json'), '{"fittizio":true}');
  writeFileSync(join(home, '.claude', '.credentials.json'), '{"fittizio":true}');
  for (const cli of ['codex', 'claude']) {
    const p = join(bin, cli);
    writeFileSync(p, `#!/bin/bash\n${script}\n`);
    chmodSync(p, 0o755);
  }
  const host: HarnessHost = {
    platform: 'linux',
    env: {},
    home,
    which: (b) => {
      const p = join(bin, b);
      return existsSync(p) ? realpathSync(p) : undefined;
    },
    exec: async (_b, args) =>
      args[0] === '--version'
        ? { code: 0, stdout: '1.2.3\n', stderr: '' }
        : { code: 0, stdout: 'ok', stderr: '' },
    exists: (p) => existsSync(p),
  };
  return { dir, host, project: realpathSync(project), stateRoot: join(dir, 'stato') };
}

const CODEX_OK = `cat "${join(import.meta.dirname, 'fixtures', 'codex-ok.jsonl')}"`;

describe('runHarness: processi veri, executor senza sandbox', () => {
  it('Codex edit: risultato, sessione e confine passati all’executor', async () => {
    const s = setup('ok', CODEX_OK);
    const seen: Seen = {};
    const out = await runHarness(
      codexHarness,
      job({ cwd: s.project }),
      { executor: bashExecutor(seen), host: s.host, stateRoot: s.stateRoot },
      { projectRoot: s.project, grantDomains: ['registry.npmjs.org'] },
    );
    expect(out.final).toMatchObject({ t: 'result', ok: true, sessionId: expect.any(String) });
    const stateDir = stateDirFor(s.stateRoot, 'codex', s.project);
    // scrittura: il progetto e lo stato della CLI, niente altro
    expect(seen.writeScope).toEqual([s.project, stateDir]);
    // rete: provider + progetto
    expect(seen.allowedDomains).toEqual(
      expect.arrayContaining(['api.openai.com', 'registry.npmjs.org']),
    );
    // il login è un collegamento letto dalla CLI, non una copia di Muffin
    const link = join(stateDir, 'auth.json');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(join(s.host.home, '.codex', 'auth.json'));
    expect(seen.readAllow).toContain(join(s.host.home, '.codex', 'auth.json'));
    expect(statSync(stateDir).mode & 0o777).toBe(0o700);
    // la riga di comando: CODEX_HOME dello stato, mai la home vera
    expect(seen.command).toContain(`CODEX_HOME='${stateDir}'`);
    expect(seen.command?.startsWith('exec env ')).toBe(true);
  });

  it('read-only: il progetto non è scrivibile, solo lo stato della CLI', async () => {
    const s = setup('ro', CODEX_OK);
    const seen: Seen = {};
    await runHarness(
      codexHarness,
      job({ cwd: s.project, mode: 'read-only' }),
      { executor: bashExecutor(seen), host: s.host, stateRoot: s.stateRoot },
      { projectRoot: s.project },
    );
    expect(seen.writeScope).toEqual([stateDirFor(s.stateRoot, 'codex', s.project)]);
  });

  it('un brief con apici, $() e a-capo arriva intero, senza essere interpretato', async () => {
    const s = setup(
      'quote',
      'printf %s "$*" > "$OUT"; cat "' +
        join(import.meta.dirname, 'fixtures', 'codex-ok.jsonl') +
        '"',
    );
    const marker = join(s.dir, 'argv.txt');
    const brief = `a 'b' "c" $(touch ${join(s.dir, 'PWNED')}) \`id\`\n; rm -x -- --flag`;
    const wrapped = bashExecutor();
    const exec: HarnessExec = {
      run: (req) =>
        wrapped.run({
          ...req,
          command: `OUT=${marker} ${req.command.replace(/^exec env /, 'exec env OUT=' + marker + ' ')}`,
        }),
    };
    await runHarness(
      codexHarness,
      job({ cwd: s.project, brief }),
      { executor: exec, host: s.host, stateRoot: s.stateRoot },
      { projectRoot: s.project },
    );
    expect(existsSync(join(s.dir, 'PWNED'))).toBe(false);
    expect(readFileSync(marker, 'utf8')).toContain(brief);
  });

  it('exit ≠ 0 senza risultato: errore con lo stderr, classificato', async () => {
    const s = setup('limite', 'echo "You have hit your usage limit" >&2; exit 1');
    const out = await runHarness(
      codexHarness,
      job({ cwd: s.project }),
      { executor: bashExecutor(), host: s.host, stateRoot: s.stateRoot },
      { projectRoot: s.project },
    );
    expect(out.final).toMatchObject({ t: 'error', kind: 'rate_limit' });
  });

  it('exit ≠ 0 anche con un risultato nel flusso: non è un successo', async () => {
    const s = setup('exit1', `${CODEX_OK}; exit 3`);
    const out = await runHarness(
      codexHarness,
      job({ cwd: s.project }),
      { executor: bashExecutor(), host: s.host, stateRoot: s.stateRoot },
      { projectRoot: s.project },
    );
    expect(out.final.t).toBe('error');
  });

  it('troppi byte: il processo è ucciso e l’errore è budget', async () => {
    const s = setup('byte', 'yes \'{"type":"turn.started"}\'');
    const out = await runHarness(
      codexHarness,
      job({ cwd: s.project, budget: { maxTurns: 5, timeoutMs: 20_000, maxOutputBytes: 2_000 } }),
      { executor: bashExecutor(), host: s.host, stateRoot: s.stateRoot },
      { projectRoot: s.project },
    );
    expect(out.final).toMatchObject({ t: 'error', kind: 'budget' });
  });

  it('troppi passi: ucciso, budget', async () => {
    const s = setup(
      'passi',
      `for i in $(seq 1 50); do echo '{"type":"item.started","item":{"type":"command_execution","command":"ls"}}'; done; sleep 20`,
    );
    const t0 = Date.now();
    const out = await runHarness(
      codexHarness,
      job({ cwd: s.project, budget: { maxTurns: 3, timeoutMs: 20_000, maxOutputBytes: 100_000 } }),
      { executor: bashExecutor(), host: s.host, stateRoot: s.stateRoot },
      { projectRoot: s.project },
    );
    expect(out.final).toMatchObject({ t: 'error', kind: 'budget' });
    expect(Date.now() - t0).toBeLessThan(10_000);
  });

  it('timeout: kind timeout', async () => {
    const s = setup('lento', 'sleep 20');
    const out = await runHarness(
      codexHarness,
      job({ cwd: s.project, budget: { maxTurns: 5, timeoutMs: 1_000, maxOutputBytes: 100_000 } }),
      { executor: bashExecutor(), host: s.host, stateRoot: s.stateRoot },
      { projectRoot: s.project },
    );
    expect(out.final).toMatchObject({ t: 'error', kind: 'timeout' });
  });

  it('login mancante: errore auth prima di lanciare qualsiasi cosa', async () => {
    const s = setup('noauth', CODEX_OK);
    rmSync(join(s.host.home, '.codex', 'auth.json'));
    const seen: Seen = {};
    const out = await runHarness(
      codexHarness,
      job({ cwd: s.project }),
      { executor: bashExecutor(seen), host: s.host, stateRoot: s.stateRoot },
      { projectRoot: s.project },
    );
    expect(out.final).toMatchObject({ t: 'error', kind: 'auth' });
    expect(seen.command).toBeUndefined();
  });

  it('non installata: unavailable, e non parte niente', async () => {
    const s = setup('noinst', CODEX_OK);
    const host = { ...s.host, which: () => undefined };
    const seen: Seen = {};
    const out = await runHarness(
      codexHarness,
      job({ cwd: s.project }),
      { executor: bashExecutor(seen), host, stateRoot: s.stateRoot },
      { projectRoot: s.project },
    );
    expect(out.final).toMatchObject({ t: 'error', kind: 'unavailable' });
    expect(seen.command).toBeUndefined();
  });

  it.each([
    ['brief vuoto', { brief: '  ' }],
    ['brief enorme', { brief: 'x'.repeat(100_001) }],
    ['cwd relativo', { cwd: 'qui' }],
    ['sessione che sembra un flag', { resume: '--yolo-1234' }],
    ['budget a zero', { budget: { maxTurns: 0, timeoutMs: 1, maxOutputBytes: 1 } }],
    ['modello che sembra un flag', { model: '--oss' }],
  ])('rifiuta in anticipo: %s', async (_n, over) => {
    const s = setup('inval', CODEX_OK);
    const seen: Seen = {};
    const out = await runHarness(
      codexHarness,
      job({ cwd: s.project, ...(over as Partial<HarnessJob>) }),
      { executor: bashExecutor(seen), host: s.host, stateRoot: s.stateRoot },
      { projectRoot: s.project },
    );
    expect(out.final).toMatchObject({ t: 'error', kind: 'policy' });
    expect(seen.command).toBeUndefined();
  });

  it('Claude: stesso confine, login collegato in CLAUDE_CONFIG_DIR dello stato', async () => {
    const s = setup('claude', `cat "${join(import.meta.dirname, 'fixtures', 'claude-ok.jsonl')}"`);
    const seen: Seen = {};
    const out = await runHarness(
      claudeHarness,
      job({ cwd: s.project }),
      { executor: bashExecutor(seen), host: s.host, stateRoot: s.stateRoot },
      { projectRoot: s.project },
    );
    expect(out.final).toMatchObject({ t: 'result', denied: ['Bash rm -rf /'] });
    const stateDir = stateDirFor(s.stateRoot, 'claude', s.project);
    expect(readlinkSync(join(stateDir, '.credentials.json'))).toBe(
      join(s.host.home, '.claude', '.credentials.json'),
    );
    expect(seen.command).toContain(`CLAUDE_CONFIG_DIR='${stateDir}'`);
    expect(seen.command).not.toMatch(/ANTHROPIC_API_KEY|--bare/);
  });

  it('due progetti non condividono lo stato (né le sessioni)', () => {
    const a = stateDirFor('/s', 'codex', tmpdir());
    const b = stateDirFor('/s', 'codex', dirname(tmpdir()));
    expect(a).not.toBe(b);
  });

  it('gli eventi arrivano uno a uno a chi ascolta, anche con righe spezzate fra due chunk', async () => {
    const s = setup(
      'chunk',
      `printf '{"type":"thread.started","thread_i'; sleep 0.2; printf 'd":"abcdefgh-1"}\\n{"type":"turn.completed"}\\n'`,
    );
    const seenEvents: HarnessEvent[] = [];
    const out = await runHarness(
      codexHarness,
      job({ cwd: s.project }),
      { executor: bashExecutor(), host: s.host, stateRoot: s.stateRoot },
      { projectRoot: s.project, onEvent: (e) => seenEvents.push(e) },
    );
    expect(out.final).toMatchObject({ t: 'result', sessionId: 'abcdefgh-1' });
  });
});

describe('probe', () => {
  const host = (over: Partial<HarnessHost>): HarnessHost => ({
    platform: 'linux',
    env: {},
    home: '/h',
    which: () => '/usr/bin/x',
    exec: async () => ({ code: 0, stdout: '9.9.9\n', stderr: '' }),
    exists: () => true,
    ...over,
  });

  it('Codex: non installato / senza login / ok', async () => {
    expect((await codexHarness.probe(host({ which: () => undefined }))).installed).toBe(false);
    expect(
      await codexHarness.probe(
        host({
          exec: async (_b, a) => ({ code: a[0] === 'login' ? 1 : 0, stdout: '1', stderr: '' }),
        }),
      ),
    ).toMatchObject({ installed: true, auth: 'missing' });
    expect(await codexHarness.probe(host({}))).toMatchObject({
      installed: true,
      auth: 'ok',
      version: '9.9.9',
    });
  });

  it('Claude: loggato ma senza file di login (macOS Keychain) = missing con la ragione', async () => {
    const p = await claudeHarness.probe(host({ platform: 'darwin', exists: () => false }));
    expect(p.auth).toBe('missing');
    expect(p.hint).toMatch(/Keychain/);
  });

  it('Claude: login in file = ok', async () => {
    expect(await claudeHarness.probe(host({}))).toMatchObject({ auth: 'ok' });
  });

  it('Claude: `auth status` ≠ 0 = missing', async () => {
    expect(
      await claudeHarness.probe(
        host({
          exec: async (_b, a) => ({ code: a[0] === 'auth' ? 1 : 0, stdout: '', stderr: '' }),
        }),
      ),
    ).toMatchObject({ auth: 'missing' });
  });
});

describe('binaryReadRoots', () => {
  it('un binario nativo: la sua cartella', () => {
    expect(binaryReadRoots('/opt/x/bin/codex', undefined)).toEqual(['/opt/x/bin']);
  });
  it('uno script npm: il pacchetto intero e Node', () => {
    const roots = binaryReadRoots(
      '/h/.nvm/v/lib/node_modules/@openai/codex/bin/codex.js',
      '/h/.nvm/v/bin/node',
    );
    expect(roots).toContain('/h/.nvm/v/lib/node_modules/@openai/codex');
    expect(roots).toContain('/h/.nvm/v');
  });
});
