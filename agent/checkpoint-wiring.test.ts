import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runInit } from '../cli/init.js';
import { cmdUndoAll } from '../cli/undo.js';
import { type Checkpointer, makeCheckpointer } from '../core/checkpoint/checkpointer.js';
import { CheckpointStore } from '../core/checkpoint/shadow.js';
import { loadConfig, paths } from '../core/config/config.js';
import type { Principal } from '../core/policy/types.js';
import { annulla } from '../core/undo/annulla.js';
import { aiuto, type ContestoComandi, eseguiComando } from './comandi.js';
import { type LoopDeps, resumeTurn, runTurn } from './loop.js';
import type { ChatCall, ChatResult, Provider } from './providers/types.js';
import { buildRuntime } from './runtime.js';

/**
 * Il git ombra attraversa il loop: un comando che cancella file, `/annulla` che
 * li riporta, e un checkpoint che non si riesce a prendere.
 *
 * Il probe è una fixture di registrazione: indica un confine disponibile.
 * Il **comando** è finto — l'handler di `shell_run_write` è sostituito da uno che
 * cancella con `fs` — perché la cucitura da provare è quella fra il verdetto del
 * kernel, il loop e il checkpoint, non il sandbox (che ha i suoi test, e su
 * certe macchine non esiste). Il resto è reale: `buildRuntime`, `runTurn`, il
 * git ombra vero, `eseguiComando('/annulla')`.
 */
vi.mock('../core/sandbox/probe.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../core/sandbox/probe.js')>();
  return { ...mod, probeSandbox: () => ({ available: true, mechanism: 'seatbelt' }) };
});

class Scripted implements Provider {
  readonly kind = 'openai-compat' as const;
  readonly calls: ChatCall[] = [];
  private i = 0;
  constructor(private readonly script: ChatResult[]) {}
  async chat(call: ChatCall): Promise<ChatResult> {
    this.calls.push(call);
    return (
      this.script[this.i++] ?? {
        text: 'fine',
        toolCalls: [],
        stopReason: 'end',
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        model: 't',
      }
    );
  }
}

const owner: Principal = { kind: 'owner', connector: 'cli', externalId: 'local' };
const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
const call = (id: string, name: string, args: Record<string, unknown>): ChatResult => ({
  text: null,
  toolCalls: [{ id, name, args }],
  stopReason: 'tool_use',
  usage,
  model: 't',
});

function ctx(home: string): ContestoComandi {
  return {
    home,
    config: loadConfig(home),
    profilo: { name: 'test', thinking: 'unset' },
    budget: {
      status: () => ({ monthUsd: 0, monthlyCapUsd: 1, exhausted: false }),
      tenantTodayUsd: () => 0,
    },
    sessionId: 's',
    verbosity: 'normale',
    puoiUscire: false,
    model: async () => undefined,
  };
}

function world() {
  const home = mkdtempSync(join(tmpdir(), 'muffin-cpwire-'));
  runInit({ home, apiKey: 'sk-never-called' });
  const workspace = mkdtempSync(join(tmpdir(), 'muffin-cpwire-ws-'));
  for (const f of ['a.txt', 'b.txt', 'c.txt']) writeFileSync(join(workspace, f), `${f}\n`);
  const runtime = buildRuntime(home, workspace);
  // Il "comando": cancella a, b, c e ne crea uno.
  const ran: string[] = [];
  const tools = runtime.deps.tools.map((t) =>
    t.spec.name === 'shell_run_write'
      ? {
          ...t,
          handler: () => {
            for (const f of ['a.txt', 'b.txt', 'c.txt']) rmSync(join(workspace, f));
            writeFileSync(join(workspace, 'nato-dal-comando.txt'), 'x\n');
            ran.push('exec');
            return { content: 'exit 0', tier: 0 as const };
          },
        }
      : t,
  );
  return { home, workspace, runtime, tools, ran };
}

async function turn(deps: LoopDeps, name: string, script: ChatResult[], text: string) {
  const provider = new Scripted(script);
  const d: LoopDeps = { ...deps, provider, approve: async () => 'allow' };
  const result = await runTurn(d, {
    principal: owner,
    tenant: 'host',
    surface: 'cli',
    session: d.sessions.open(name),
    text,
  });
  return { result, provider };
}

function failFirstCheckpoint(w: ReturnType<typeof world>) {
  let initFailed = false;
  const store = new CheckpointStore(paths(w.home).checkpoints, w.workspace, {
    git: async (args, opts) => {
      if (!initFailed && args.includes('init')) {
        initFailed = true;
        return { code: 1, stdout: '', stderr: 'synthetic init failure' };
      }
      const result = spawnSync('git', args, { ...opts, encoding: 'utf8' });
      return { code: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
    },
  });
  return {
    store,
    deps: { ...w.runtime.deps, tools: w.tools, checkpoints: makeCheckpointer(store) },
  };
}

describe('git ombra: attraversa il loop', () => {
  it('uses the earliest per-file image when a second write follows a failed first checkpoint', async () => {
    const w = world();
    const { deps, store } = failFirstCheckpoint(w);
    const { result } = await turn(
      deps,
      'cp-file-first-failure',
      [
        call('z-first', 'fs_write', { path: 'a.txt', content: 'first edit\n' }),
        call('a-second', 'fs_write', { path: 'a.txt', content: 'second edit\n' }),
      ],
      'scrivi due volte',
    );
    const file = join(w.workspace, 'a.txt');
    expect(readFileSync(file, 'utf8')).toBe('second edit\n');
    expect(store.has(result.turnId)).toBe(false);
    expect(deps.turns.recordedOutcomes(result.turnId).get('a-second')?.content).toContain(
      'manca il checkpoint prima del primo effetto',
    );
    expect((await annulla(w.home, { turnId: result.turnId, yes: true })).code).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe('a.txt\n');
  });

  it('lets an approved shell run but refuses to report a full undo without its before-image', async () => {
    const w = world();
    const { deps, store } = failFirstCheckpoint(w);
    const { result } = await turn(
      deps,
      'cp-shell-first-failure',
      [
        call('x1', 'shell_run_write', { command: 'rm a b c' }),
        call('w1', 'fs_write', { path: 'a.txt', content: 'changed\n' }),
      ],
      'pulisci e riscrivi',
    );
    expect(w.ran).toEqual(['exec']);
    expect(store.has(result.turnId)).toBe(false);
    expect(deps.undo?.read(result.turnId)).not.toBeNull();
    const done = await annulla(w.home, { turnId: result.turnId, yes: true });
    expect(done).toMatchObject({ code: 1 });
    expect(done.lines.map((l) => l.text).join('')).toContain('mancano copie per sys.shell.write');
    expect(deps.undo?.read(result.turnId)).not.toBeNull();
    expect(
      deps.turns.effects({ turnId: result.turnId }).calls.every((r) => r.undoneAt === null),
    ).toBe(true);
    expect(readFileSync(join(w.workspace, 'a.txt'), 'utf8')).toBe('changed\n');
    expect(existsSync(join(w.workspace, 'b.txt'))).toBe(false);
  });

  it('cannot create a first snapshot while replaying the only uncertain invocation', async () => {
    const w = world();
    const { deps, store } = failFirstCheckpoint(w);
    const turnId = 'uncertain-file-write';
    const args = { path: 'a.txt', content: 'changed\n' };
    deps.turns.enqueue({
      id: turnId,
      principal: owner,
      tenant: 'host',
      surface: 'cli',
      sessionId: deps.sessions.open('cp-uncertain').id,
      providerLease: {
        model: deps.model,
        checkpoint: [
          { role: 'user', content: [{ type: 'text', text: 'scrivi' }] },
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'w1', name: 'fs_write', input: args }],
          },
        ],
      },
      taint: 0,
      counters: {
        contextBuilt: true,
        iterations: 1,
        recoveriesUsed: 0,
        transportRetriesLeft: 2,
        truncationsUsed: 0,
        toolCallsMade: 1,
        nudgedForCompletion: false,
        usage,
        spentUsd: 0,
        resumes: 0,
      },
    });
    const file = join(w.workspace, 'a.txt');
    deps.undo?.take(turnId, { callId: 'w1', capability: 'fs.write', path: file });
    expect(
      deps.turns.startToolCall(turnId, {
        callId: 'w1',
        tool: 'fs_write',
        capability: 'fs.write',
        rerunnable: true,
        args,
        effect: { row: 'host', reversible: 'undoable', resource: file, decision: 'draft' },
      }),
    ).toBe(true);
    const missing = await store.before({
      turnId,
      callId: 'w1',
      cause: 'pre-turn',
      mayStartTurn: true,
    });
    expect(missing).toMatchObject({ ok: false, detail: 'synthetic init failure' });
    writeFileSync(file, args.content);

    expect(await resumeTurn({ ...deps, provider: new Scripted([]) }, turnId)).toMatchObject({
      stopped: 'answered',
    });
    expect(deps.turns.recordedOutcomes(turnId).get('w1')?.content).toContain(
      'manca il checkpoint prima del primo effetto',
    );
    expect(store.has(turnId)).toBe(false);
    expect((await annulla(w.home, { turnId, yes: true })).code).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe('a.txt\n');
  });

  it('un exec che cancella 3 file → /annulla li riporta (anteprima, poi conferma)', async () => {
    const w = world();
    const deps: LoopDeps = { ...w.runtime.deps, tools: w.tools };
    const { result } = await turn(
      deps,
      'cp-1',
      [call('x1', 'shell_run_write', { command: 'rm a b c' })],
      'pulisci',
    );
    expect(w.ran).toEqual(['exec']);
    expect(existsSync(join(w.workspace, 'a.txt'))).toBe(false);

    const comandi = ctx(w.home);
    const anteprima = await eseguiComando('/annulla', comandi);
    expect(anteprima.testo).toContain('rimesso: a.txt');
    expect(anteprima.testo).toContain('tolto: nato-dal-comando.txt');
    expect(anteprima.testo).toContain(`/annulla conferma ${result.turnId}`);
    // L'anteprima non tocca niente.
    expect(existsSync(join(w.workspace, 'a.txt'))).toBe(false);

    const fatto = await eseguiComando(`/annulla conferma ${result.turnId}`, comandi);
    expect(fatto.testo).toContain('disfatto');
    for (const f of ['a.txt', 'b.txt', 'c.txt'])
      expect(readFileSync(join(w.workspace, f), 'utf8')).toBe(`${f}\n`);
    expect(existsSync(join(w.workspace, 'nato-dal-comando.txt'))).toBe(false);
    // E dopo, non c'è più niente da disfare per quel turno: resta solo il ritorno indietro.
    const ancora = await eseguiComando('/annulla', comandi);
    expect(ancora.testo).toContain(`annulla-${result.turnId}`);
  });

  it('`muffin undo` (CLI) vede lo stesso turno e lo disfa', async () => {
    const w = world();
    const deps: LoopDeps = { ...w.runtime.deps, tools: w.tools };
    const { result } = await turn(
      deps,
      'cp-2',
      [call('x1', 'shell_run_write', { command: 'rm' })],
      'pulisci',
    );
    const scritto: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((c: string | Uint8Array) => (
      scritto.push(String(c)), true
    )) as typeof process.stdout.write;
    let code: number;
    try {
      expect(await cmdUndoAll([], w.home)).toBe(0);
      code = await cmdUndoAll([result.turnId, '--yes'], w.home);
    } finally {
      process.stdout.write = orig;
    }
    expect(scritto.join('')).toContain(result.turnId);
    expect(code).toBe(0);
    expect(readFileSync(join(w.workspace, 'b.txt'), 'utf8')).toBe('b.txt\n');
  });

  it('un checkpoint che non si riesce a prendere: il comando (già approvato) parte, e il risultato lo dice', async () => {
    const w = world();
    const rotto: Checkpointer = {
      covers: () => true,
      before: async () => ({ ok: false, reason: 'git_failed', detail: 'disco pieno' }),
    };
    const deps: LoopDeps = { ...w.runtime.deps, tools: w.tools, checkpoints: rotto };
    const { provider } = await turn(
      deps,
      'cp-3',
      [call('x1', 'shell_run_write', { command: 'rm' })],
      'pulisci',
    );
    expect(w.ran).toEqual(['exec']);
    const risultati = provider.calls
      .flatMap((c) => c.messages)
      .flatMap((m) => m.content)
      .filter((b) => b.type === 'tool_result')
      .map((b) => b.content)
      .join('\n');
    expect(risultati).toContain('nessun checkpoint');
    expect(risultati).toContain('disco pieno');
  });

  it('una scrittura di file nello stesso turno riusa il checkpoint pre-turno, e /annulla riporta il prima', async () => {
    const w = world();
    const deps: LoopDeps = { ...w.runtime.deps, tools: w.tools };
    const { result } = await turn(
      deps,
      'cp-4',
      [
        call('w1', 'fs_write', { path: 'a.txt', content: 'cambiato\n' }),
        call('w2', 'fs_write', { path: 'b.txt', content: 'cambiato\n' }),
      ],
      'scrivi',
    );
    expect(readFileSync(join(w.workspace, 'b.txt'), 'utf8')).toBe('cambiato\n');
    const fatto = await eseguiComando(`/annulla conferma ${result.turnId}`, ctx(w.home));
    expect(fatto.testo).toContain('disfatto');
    expect(readFileSync(join(w.workspace, 'a.txt'), 'utf8')).toBe('a.txt\n');
    expect(readFileSync(join(w.workspace, 'b.txt'), 'utf8')).toBe('b.txt\n');
    const redo = await eseguiComando(`/annulla conferma annulla-${result.turnId}`, ctx(w.home));
    expect(redo.testo).toContain('disfatto');
    expect(readFileSync(join(w.workspace, 'a.txt'), 'utf8')).toBe('cambiato\n');
    expect(readFileSync(join(w.workspace, 'b.txt'), 'utf8')).toBe('cambiato\n');
  });

  it('restores and reapplies a turn where shell and file tools changed the same path', async () => {
    const w = world();
    const { result } = await turn(
      { ...w.runtime.deps, tools: w.tools },
      'cp-overlap',
      [
        call('x1', 'shell_run_write', { command: 'rm a b c' }),
        call('w1', 'fs_write', { path: 'a.txt', content: 'cambiato\n' }),
      ],
      'pulisci e ricrea a',
    );
    const file = join(w.workspace, 'a.txt');
    expect(readFileSync(file, 'utf8')).toBe('cambiato\n');
    const undo = await eseguiComando(`/annulla conferma ${result.turnId}`, ctx(w.home));
    expect(undo.testo).toContain('disfatto');
    expect(readFileSync(file, 'utf8')).toBe('a.txt\n');
    const redo = await eseguiComando(`/annulla conferma annulla-${result.turnId}`, ctx(w.home));
    expect(redo.testo).toContain('disfatto');
    expect(readFileSync(file, 'utf8')).toBe('cambiato\n');
  });

  it('/annulla è nel menu, e senza niente da disfare lo dice', async () => {
    const w = world();
    expect(aiuto(false)).toContain('/annulla');
    expect((await eseguiComando('/annulla', ctx(w.home))).testo).toBe('niente da disfare.');
    mkdirSync(join(w.workspace, 'sub'));
  });
});
