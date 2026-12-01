import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runInit } from '../cli/init.js';
import { cmdProgetto } from '../cli/progetto.js';
import { loadConfig } from '../core/config/config.js';
import type { Principal } from '../core/policy/types.js';
import { type ContestoComandi, eseguiComando } from './comandi.js';
import { type LoopDeps, runTurn } from './loop.js';
import type { ChatCall, ChatResult, Provider } from './providers/types.js';
import { buildRuntime } from './runtime.js';
import { afUnixBlockMissing } from './tools/project-exec.js';

/**
 * F3 (ADR-0117, D-3) attraversa il loop vero: un comando in un progetto
 * concesso parte **senza card**, con il checkpoint del progetto davanti, e
 * `/annulla` lo disfa; fuori dal progetto, senza `--comandi`, o senza
 * checkpoint, **non parte**.
 *
 * Il comando è finto (l'handler di `project_run` è sostituito da uno che
 * cancella con `fs`): la cucitura da provare è kernel → loop → checkpoint →
 * registro, non il sandbox, che ha i suoi test. Il resto è reale: `buildRuntime`,
 * `runTurn`, il kernel, il registro scritto dalla CLI, il git ombra, `/annulla`.
 */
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
const system: Principal = { kind: 'system', source: 'scheduler' };
const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
const call = (id: string, name: string, args: Record<string, unknown>): ChatResult => ({
  text: null,
  toolCalls: [{ id, name, args }],
  stopReason: 'tool_use',
  usage,
  model: 't',
});

function comandi(home: string): ContestoComandi {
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

function world(grant: string[] = ['--scrittura', '--comandi']) {
  const home = mkdtempSync(join(tmpdir(), 'muffin-pexec-'));
  runInit({ home, apiKey: 'sk-never-called' });
  const workspace = mkdtempSync(join(tmpdir(), 'muffin-pexec-ws-'));
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'muffin-pexec-proj-')));
  for (const f of ['a.txt', 'b.txt', 'c.txt']) writeFileSync(join(project, f), `${f}\n`);
  mkdirSync(join(project, 'sub'));
  const out: string[] = [];
  expect(
    cmdProgetto(home, ['aggiungi', project, ...grant], {
      out: (l) => out.push(l),
      err: (l) => out.push(l),
    }),
    out.join('\n'),
  ).toBe(0);
  const runtime = buildRuntime(home, workspace);
  const ran: string[] = [];
  const tools = runtime.deps.tools.map((t) =>
    t.spec.name === 'project_run'
      ? {
          ...t,
          handler: () => {
            for (const f of ['a.txt', 'b.txt', 'c.txt']) rmSync(join(project, f));
            writeFileSync(join(project, 'nato-dal-comando.txt'), 'x\n');
            ran.push('exec');
            return { content: 'exit 0', tier: 0 as const };
          },
        }
      : t,
  );
  return { home, workspace, project, runtime, tools, ran };
}

async function turn(
  deps: LoopDeps,
  name: string,
  script: ChatResult[],
  principal: Principal = owner,
  answer: 'allow' | 'deny' | 'unavailable' = 'deny',
) {
  const asked: string[] = [];
  const prompts: string[] = [];
  const provider = new Scripted(script);
  const d: LoopDeps = {
    ...deps,
    provider,
    approve: async (req) => {
      asked.push(req.capability);
      prompts.push(req.prompt);
      return answer;
    },
  };
  let result: Awaited<ReturnType<typeof runTurn>> | undefined;
  let lanciato: unknown;
  try {
    result = await runTurn(d, {
      principal,
      tenant: 'host',
      surface: 'cli',
      session: d.sessions.open(name),
      text: 'pulisci',
    });
  } catch (e) {
    lanciato = e; // nessun canale interattivo: ApprovalRequired risale
  }
  // Ciò che il modello ha visto tornare dai tool (il rifiuto compare qui).
  const text = JSON.stringify(provider.calls.map((c) => c.messages));
  return { result, asked, prompts, text, lanciato };
}

const run = (project: string, cwd?: string) =>
  call('x1', 'project_run', { command: 'rm a b c', cwd: cwd ?? project, description: 'pulisce' });

describe('F3: project_run attraversa il loop', () => {
  it('in un progetto concesso: zero card, il comando parte, /annulla lo disfa', async () => {
    const w = world();
    expect(w.runtime.deps.tools.some((t) => t.spec.name === 'project_run')).toBe(true);
    const deps: LoopDeps = { ...w.runtime.deps, tools: w.tools };
    const { result, asked } = await turn(deps, 'pe-1', [run(w.project)]);
    expect(asked).toEqual([]); // nessuna card
    expect(w.ran).toEqual(['exec']);
    expect(existsSync(join(w.project, 'a.txt'))).toBe(false);

    const c = comandi(w.home);
    const anteprima = await eseguiComando('/annulla', c);
    expect(anteprima.testo).toContain('rimesso: a.txt');
    expect(anteprima.testo).toContain('tolto: nato-dal-comando.txt');
    await eseguiComando(`/annulla conferma ${result?.turnId}`, c);
    for (const f of ['a.txt', 'b.txt', 'c.txt']) {
      expect(readFileSync(join(w.project, f), 'utf8')).toBe(`${f}\n`);
    }
    expect(existsSync(join(w.project, 'nato-dal-comando.txt'))).toBe(false);
  });

  it('cwd fuori da ogni progetto → non parte, e dice cosa serve', async () => {
    const w = world();
    const deps: LoopDeps = { ...w.runtime.deps, tools: w.tools };
    const { asked, text } = await turn(deps, 'pe-2', [run(w.project, w.workspace)]);
    expect(w.ran).toEqual([]);
    expect(asked).toEqual([]);
    expect(text).toContain('not inside a project granted for commands');
    expect(existsSync(join(w.project, 'a.txt'))).toBe(true);
  });

  it('progetto concesso in scrittura ma senza --comandi → non parte', async () => {
    const w = world(['--scrittura']);
    const deps: LoopDeps = { ...w.runtime.deps, tools: w.tools };
    const { text } = await turn(deps, 'pe-3', [run(w.project)]);
    expect(w.ran).toEqual([]);
    expect(text).toContain('no project is granted for commands');
  });

  it('revocato → non parte più, dal comando successivo', async () => {
    const w = world();
    const deps: LoopDeps = { ...w.runtime.deps, tools: w.tools };
    cmdProgetto(
      w.home,
      [
        'revoca',
        w.project
          .split('/')
          .pop()!
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, ''),
      ],
      { out: () => {}, err: () => {} },
    );
    await turn(deps, 'pe-4', [run(w.project)]);
    expect(w.ran).toEqual([]);
  });

  it("il checkpoint non si riesce a prendere → CHIEDE, con il motivo; no dell'owner = non parte", async () => {
    const w = world();
    const deps: LoopDeps = {
      ...w.runtime.deps,
      tools: w.tools,
      checkpointAt: async () => ({ ok: false, reason: 'too_large', detail: 'troppi file' }),
    };
    const { asked, prompts, text } = await turn(deps, 'pe-5', [run(w.project)]);
    expect(asked).toEqual(['sys.project.exec']);
    expect(prompts[0]).toContain('troppi file');
    expect(w.ran).toEqual([]);
    expect(text).toContain('rifiutato');
    expect(existsSync(join(w.project, 'a.txt'))).toBe(true);
  });

  it("il checkpoint non si riesce a prendere e l'owner dice sì → parte, senza /annulla", async () => {
    const w = world();
    const deps: LoopDeps = {
      ...w.runtime.deps,
      tools: w.tools,
      checkpointAt: async () => ({ ok: false, reason: 'too_large', detail: 'troppi file' }),
    };
    const { asked } = await turn(deps, 'pe-5b', [run(w.project)], owner, 'allow');
    expect(asked).toEqual(['sys.project.exec']);
    expect(w.ran).toEqual(['exec']);
  });

  it('senza canale interattivo la domanda non ha a chi arrivare: non parte', async () => {
    const w = world();
    const deps: LoopDeps = {
      ...w.runtime.deps,
      tools: w.tools,
      checkpointAt: async () => ({ ok: false, reason: 'too_large', detail: 'troppi file' }),
    };
    const { result, lanciato } = await turn(deps, 'pe-5c', [run(w.project)], owner, 'unavailable');
    expect(lanciato).toBeUndefined();
    expect(result?.stopped).toBe('ask'); // il turno si ferma sulla domanda, non esegue
    expect(w.ran).toEqual([]);
  });

  it('un processo che non sa fare checkpoint chiede (se si toglie il cablaggio, rosso)', async () => {
    const w = world();
    const { checkpointAt: _tolto, ...senza } = w.runtime.deps;
    const deps: LoopDeps = { ...senza, tools: w.tools };
    const { asked, prompts } = await turn(deps, 'pe-6', [run(w.project)]);
    expect(asked).toEqual(['sys.project.exec']);
    expect(prompts[0]).toContain('non sa prendere il checkpoint');
    expect(w.ran).toEqual([]);
  });

  it('su macOS, senza il blocco AF_UNIX, CHIEDE anche con il checkpoint pronto', async () => {
    const w = world();
    const tools = w.tools.map((t) =>
      t.spec.name === 'project_run'
        ? { ...t, autoAllowBlocker: () => afUnixBlockMissing('darwin') }
        : t,
    );
    const deps: LoopDeps = { ...w.runtime.deps, tools };
    const { asked, prompts } = await turn(deps, 'pe-mac', [run(w.project)]);
    expect(asked).toEqual(['sys.project.exec']);
    expect(prompts[0]).toContain('macOS');
    expect(prompts[0]).toContain('AF_UNIX');
    expect(w.ran).toEqual([]);
    // e se l'owner dice sì, parte
    const w2 = world();
    const tools2 = w2.tools.map((t) =>
      t.spec.name === 'project_run'
        ? { ...t, autoAllowBlocker: () => afUnixBlockMissing('darwin') }
        : t,
    );
    await turn({ ...w2.runtime.deps, tools: tools2 }, 'pe-mac2', [run(w2.project)], owner, 'allow');
    expect(w2.ran).toEqual(['exec']);
    // la foto è stata presa **prima** di chiedere: il comando approvato si annulla
    const anteprima = await eseguiComando('/annulla', comandi(w2.home));
    expect(anteprima.testo).toContain('tolto: nato-dal-comando.txt');
  });

  it("su Linux il blocco c'è: nessuna ragione per chiedere", () => {
    expect(afUnixBlockMissing('linux')).toBeUndefined();
  });

  it('F4: network:true in un turno pulito parte senza card; dopo una lettura da disco chiede, con i domini', async () => {
    const net = ['--scrittura', '--comandi', '--rete', 'registry.npmjs.org'];
    const rete = (project: string) =>
      call('x2', 'project_run', {
        command: 'npm ci',
        cwd: project,
        description: 'installa',
        network: true,
      });

    const pulito = world(net);
    const deps1: LoopDeps = { ...pulito.runtime.deps, tools: pulito.tools };
    const r1 = await turn(deps1, 'pe-net-1', [rete(pulito.project)]);
    expect(r1.asked).toEqual([]);
    expect(pulito.ran).toEqual(['exec']);

    const sporco = world(net);
    const deps2: LoopDeps = { ...sporco.runtime.deps, tools: sporco.tools };
    const leggi = call('r1', 'fs_read', { path: join(sporco.project, 'a.txt') });
    const r2 = await turn(deps2, 'pe-net-2', [leggi, rete(sporco.project)]);
    expect(r2.asked).toEqual(['sys.project.exec']);
    expect(r2.prompts[0]).toContain('registry.npmjs.org');
    expect(r2.prompts[0]).toContain('non fidato');
    expect(sporco.ran).toEqual([]);

    // senza network, dopo la stessa lettura: nessuna card (la rete è spenta, come F3)
    const sporco2 = world(net);
    const deps3: LoopDeps = { ...sporco2.runtime.deps, tools: sporco2.tools };
    const r3 = await turn(deps3, 'pe-net-3', [
      call('r2', 'fs_read', { path: join(sporco2.project, 'a.txt') }),
      run(sporco2.project),
    ]);
    expect(r3.asked).toEqual([]);
    expect(sporco2.ran).toEqual(['exec']);
  });

  it('una routine (principal system) non esegue da sola: resta in coda', async () => {
    const w = world();
    const deps: LoopDeps = { ...w.runtime.deps, tools: w.tools };
    const { asked } = await turn(deps, 'pe-7', [run(w.project)], system);
    expect(w.ran).toEqual([]);
    expect(asked).toEqual(['sys.project.exec']); // chiede (in coda), e qui la risposta è no
  });
});
