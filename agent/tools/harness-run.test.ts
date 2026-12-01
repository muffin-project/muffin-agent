import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  type CodingHarness,
  claudeHarness,
  codexHarness,
  type HarnessExec,
  type HarnessHost,
  HarnessRegistry,
} from '../../core/harness/index.js';
import { ProjectRegistry } from '../../core/projects/registry.js';
import { toolContext } from '../fixtures/tool-context.js';
import { harnessRunSpec, makeHarnessRunTool } from './harness-run.js';

function world(net: string[] = []) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'muffin-hrun-unit-')));
  const project = join(base, 'proj');
  mkdirSync(project);
  const registry = ProjectRegistry.forHome(join(base, 'muffin'), base);
  registry.add({ path: project, access: 'write', exec: 'sandboxed', net });
  return { base, project, registry };
}

const host = (installed: Record<string, 'ok' | 'missing'>): HarnessHost => ({
  platform: 'linux',
  env: {},
  home: mkdtempSync(join(tmpdir(), 'muffin-hrun-home-')),
  which: (b) => (b in installed ? `/usr/bin/${b}` : undefined),
  exec: async (b, a) => ({
    code: a[0] === 'login' || a[0] === 'auth' ? (installed[b] === 'ok' ? 0 : 1) : 0,
    stdout: '1.0',
    stderr: '',
  }),
  exists: () => true,
});

function fake(out: string, code = 0) {
  const seen: Parameters<HarnessExec['run']>[0][] = [];
  const executor: HarnessExec = {
    run: async (req) => {
      seen.push(req);
      req.onStdout?.(out);
      return { code, stdout: '', stderr: '', truncated: false, timedOut: false, durationMs: 2000 };
    },
  };
  return { seen, executor };
}

const OK =
  '{"type":"thread.started","thread_id":"0199a213-81c0"}\n{"type":"item.completed","item":{"type":"agent_message","text":"fatto"}}\n{"type":"turn.completed"}\n';

const args = (cwd: string, extra: Record<string, unknown> = {}) => ({
  brief: 'fai X',
  cwd,
  description: 'prova',
  ...extra,
});

describe('harness_run', () => {
  it('descrizione: dice quando usarlo e quando no (guardia dei tool)', () => {
    expect(harnessRunSpec.description).toMatch(/Use it when/);
    expect(harnessRunSpec.description).toMatch(/Not for/);
  });

  it('predefinito: read-only → il progetto non è scrivibile; rete = provider + dominî del progetto', async () => {
    const w = world(['registry.npmjs.org']);
    const { seen, executor } = fake(OK);
    const tool = makeHarnessRunTool(executor, w.registry, {
      registry: new HarnessRegistry([codexHarness]),
      host: host({ codex: 'ok' }),
    });
    const r = await tool.handler(args(w.project), toolContext());
    expect(r.isError).not.toBe(true);
    expect(r.tier).toBe(3);
    expect(r.content).toContain('DATO NON FIDATO');
    expect(r.content).toContain('fatto');
    expect(seen[0]?.writeScope).toHaveLength(1);
    expect(seen[0]?.writeScope).not.toContain(w.project);
    expect(seen[0]?.allowedDomains).toEqual(
      expect.arrayContaining(['api.openai.com', 'registry.npmjs.org']),
    );
  });

  it('edit: scrive nel progetto e lo dice (verifica, /annulla)', async () => {
    const w = world();
    const { seen, executor } = fake(OK);
    const tool = makeHarnessRunTool(executor, w.registry, {
      registry: new HarnessRegistry([codexHarness]),
      host: host({ codex: 'ok' }),
    });
    const r = await tool.handler(args(w.project, { mode: 'edit' }), toolContext());
    expect(seen[0]?.writeScope).toContain(w.project);
    expect(r.content).toMatch(/\/annulla/);
  });

  it('senza `harness` sceglie il primo installato e con login; salta quello senza login', async () => {
    const w = world();
    const { seen, executor } = fake(OK);
    const tool = makeHarnessRunTool(executor, w.registry, {
      registry: new HarnessRegistry([codexHarness, claudeHarness]),
      host: host({ codex: 'missing', claude: 'ok' }),
    });
    await tool.handler(args(w.project), toolContext());
    expect(seen[0]?.command).toContain('claude');
  });

  it('nessun agente pronto: dice perché, non parte', async () => {
    const w = world();
    const { seen, executor } = fake(OK);
    const tool = makeHarnessRunTool(executor, w.registry, {
      registry: new HarnessRegistry([codexHarness]),
      host: host({}),
    });
    const r = await tool.handler(args(w.project), toolContext());
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/Nessun agente/);
    expect(seen).toEqual([]);
  });

  it('un agente che non conosce: lo dice con l’elenco', async () => {
    const w = world();
    const { executor } = fake(OK);
    const tool = makeHarnessRunTool(executor, w.registry, {
      registry: new HarnessRegistry([codexHarness]),
      host: host({ codex: 'ok' }),
    });
    const r = await tool.handler(args(w.project, { harness: 'gemini' }), toolContext());
    expect(r.isError).toBe(true);
    expect(r.content).toContain('codex');
  });

  it('un errore dell’agente torna come errore con l’indicazione giusta (limite d’uso)', async () => {
    const w = world();
    const { executor } = fake(
      '{"type":"turn.failed","error":{"message":"You have hit your usage limit"}}\n',
      1,
    );
    const tool = makeHarnessRunTool(executor, w.registry, {
      registry: new HarnessRegistry([codexHarness]),
      host: host({ codex: 'ok' }),
    });
    const r = await tool.handler(args(w.project, { mode: 'edit' }), toolContext());
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/rate_limit/);
    expect(r.content).toMatch(/project_run|annulla/); // in edit può aver cambiato qualcosa
  });

  it('cwd fuori da un progetto concesso: non parte', async () => {
    const w = world();
    const { seen, executor } = fake(OK);
    const tool = makeHarnessRunTool(executor, w.registry, {
      registry: new HarnessRegistry([codexHarness]),
      host: host({ codex: 'ok' }),
    });
    const r = await tool.handler(args(w.base), toolContext());
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/not inside/);
    expect(seen).toEqual([]);
  });

  it('il confine del taint: da NET_ASK_FROM_TAINT in su chiede; sotto no', () => {
    const w = world();
    const { executor } = fake(OK);
    const tool = makeHarnessRunTool(executor, w.registry, {
      registry: new HarnessRegistry([codexHarness]),
      host: host({ codex: 'ok' }),
    });
    expect(
      tool.autoAllowBlocker?.(args(w.project), toolContext({ taint: () => 0 })),
    ).toBeUndefined();
    expect(tool.autoAllowBlocker?.(args(w.project), toolContext({ taint: () => 2 }))).toMatch(
      /non fidato/,
    );
  });

  it('macOS senza blocco AF_UNIX: chiede', () => {
    const w = world();
    const { executor } = fake(OK);
    const tool = makeHarnessRunTool(executor, w.registry, {
      registry: new HarnessRegistry([codexHarness]),
      host: host({ codex: 'ok' }),
      platform: 'darwin',
    });
    expect(tool.autoAllowBlocker?.(args(w.project), toolContext())).toMatch(/AF_UNIX/);
  });

  it('la card porta il brief, la cartella, la modalità e la rete', () => {
    const w = world(['registry.npmjs.org']);
    const { executor } = fake(OK);
    const tool = makeHarnessRunTool(executor, w.registry, {
      registry: new HarnessRegistry([codexHarness]),
      host: host({ codex: 'ok' }),
    });
    const card =
      tool.approvalObject?.(args(w.project, { mode: 'edit', brief: 'rifai la UI' })) ?? '';
    expect(card).toContain('rifai la UI');
    expect(card).toContain('modalità edit');
    expect(card).toContain(w.project);
    expect(card).toContain('registry.npmjs.org');
  });

  it('un harness sostituibile: un adapter scritto altrove passa dallo stesso confine', async () => {
    const w = world();
    const mio: CodingHarness = {
      ...codexHarness,
      id: 'mio',
      label: 'Mio',
      invocation: () => ({ argv: ['mio-cli', 'x'], env: {}, domains: ['api.mio.example'] }),
    };
    const { seen, executor } = fake(OK);
    const tool = makeHarnessRunTool(executor, w.registry, {
      registry: new HarnessRegistry([mio]),
      host: host({ 'mio-cli': 'ok', codex: 'ok' }),
    });
    await tool.handler(args(w.project, { harness: 'mio' }), toolContext());
    expect(seen[0]?.allowedDomains).toEqual(['api.mio.example']);
  });
});
