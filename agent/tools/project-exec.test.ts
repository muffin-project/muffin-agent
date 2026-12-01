import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ProjectRegistry } from '../../core/projects/registry.js';
import { SandboxExecutor } from '../../core/sandbox/executor.js';
import { capability, withReason } from '../../test-support/requires.js';
import { toolContext } from '../fixtures/tool-context.js';
import { makeProjectRunTool, NET_ASK_FROM_TAINT, projectForExec } from './project-exec.js';

/**
 * `project_run` con il **sandbox vero** (non una finta): un comando dentro un
 * progetto concesso scrive nel progetto e solo lì, e non ha rete. La parte che
 * non richiede il sandbox — la scelta del progetto — gira sempre.
 */
const sandboxCap = capability('sandbox');

function world() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'muffin-pexec-unit-')));
  const muffinHome = join(base, 'muffin');
  const project = join(base, 'proj');
  const altro = join(base, 'altro');
  for (const d of [muffinHome, project, altro]) mkdirSync(d);
  writeFileSync(join(altro, 'segreto.txt'), 'NON DEVE USCIRE\n');
  const registry = ProjectRegistry.forHome(muffinHome, base);
  registry.add({ path: project, access: 'write', exec: 'sandboxed' });
  return { base, project, altro, registry };
}

describe('project_run: quale progetto', () => {
  it('serve cwd assoluto dentro un progetto con scrittura e comandi', () => {
    const w = world();
    expect(projectForExec(w.registry, { command: 'ls', cwd: w.project }).path).toBe(w.project);
    expect(() => projectForExec(w.registry, { command: 'ls', cwd: w.altro })).toThrow(/not inside/);
    expect(() => projectForExec(w.registry, { command: 'ls', cwd: 'relativo' })).toThrow(
      /absolute/,
    );
    expect(() => projectForExec(w.registry, { command: '', cwd: w.project })).toThrow(/invalid/);
  });

  it('un progetto in sola lettura, o senza comandi, non basta', () => {
    const w = world();
    const r2 = ProjectRegistry.forHome(join(w.base, 'muffin'), w.base);
    r2.revoke('proj');
    r2.add({ path: w.project, access: 'read', exec: 'sandboxed' });
    expect(() => projectForExec(r2, { command: 'ls', cwd: w.project })).toThrow(/no project/);
    r2.add({ path: w.project, access: 'write', exec: 'none' });
    expect(() => projectForExec(r2, { command: 'ls', cwd: w.project })).toThrow(/no project/);
  });
});

describe('project_run: rete per progetto (F4, senza sandbox: un esecutore finto vede la richiesta)', () => {
  function spia() {
    const visti: { allowedDomains?: readonly string[]; writeScope: readonly string[] }[] = [];
    const executor = {
      run: async (req: { allowedDomains?: readonly string[]; writeScope: readonly string[] }) => {
        visti.push(req);
        return {
          code: 0,
          stdout: 'ok',
          stderr: '',
          truncated: false,
          timedOut: false,
          durationMs: 1,
        };
      },
    };
    return { visti, executor };
  }
  function conRete(domini: string[]) {
    const w = world();
    w.registry.add({ path: w.project, access: 'write', exec: 'sandboxed', net: domini });
    return w;
  }

  it("di default niente rete: nessuna lista passata all'esecutore", async () => {
    const w = conRete(['registry.npmjs.org']);
    const { visti, executor } = spia();
    const tool = makeProjectRunTool(executor, w.registry);
    await tool.handler({ command: 'ls', cwd: w.project, description: 'x' }, toolContext());
    expect(visti[0]?.allowedDomains).toBeUndefined();
  });

  it('network:true passa SOLO i domini del grant', async () => {
    const w = conRete(['registry.npmjs.org', '*.githubusercontent.com']);
    const { visti, executor } = spia();
    const tool = makeProjectRunTool(executor, w.registry);
    const r = await tool.handler(
      { command: 'npm ci', cwd: w.project, description: 'x', network: true },
      toolContext(),
    );
    expect(r.isError).not.toBe(true);
    expect(visti[0]?.allowedDomains).toEqual(['registry.npmjs.org', '*.githubusercontent.com']);
  });

  it('network:true senza domini concessi non esegue e dice come concederli', async () => {
    const w = conRete([]);
    const { visti, executor } = spia();
    const tool = makeProjectRunTool(executor, w.registry);
    const r = await tool.handler(
      { command: 'npm ci', cwd: w.project, description: 'x', network: true },
      toolContext(),
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain('--rete');
    expect(visti).toEqual([]);
  });

  it('dopo contenuto non fidato, network:true chiede; senza network no; turno pulito no', () => {
    const w = conRete(['registry.npmjs.org']);
    const { executor } = spia();
    const tool = makeProjectRunTool(executor, w.registry, 'linux');
    const args = { command: 'npm ci', cwd: w.project, description: 'x' };
    const sporco = toolContext({ taint: () => NET_ASK_FROM_TAINT });
    expect(tool.autoAllowBlocker?.({ ...args, network: true }, sporco)).toContain(
      'registry.npmjs.org',
    );
    expect(tool.autoAllowBlocker?.(args, sporco)).toBeUndefined();
    expect(tool.autoAllowBlocker?.({ ...args, network: true }, toolContext())).toBeUndefined();
    const meno = toolContext({ taint: () => (NET_ASK_FROM_TAINT - 1) as 0 | 1 | 2 | 3 });
    expect(tool.autoAllowBlocker?.({ ...args, network: true }, meno)).toBeUndefined();
  });
});

describe.runIf(sandboxCap.ok)(withReason('project_run nel sandbox vero', sandboxCap), () => {
  const executor = new SandboxExecutor({ denyWrite: [], denyRead: [] });
  afterAll(async () => {
    await executor.close();
  });

  it('scrive nel progetto, non fuori, e non ha rete', async () => {
    const w = world();
    const tool = makeProjectRunTool(executor, w.registry);
    const ctx = toolContext();
    const ok = await tool.handler(
      {
        command: 'echo ciao > fuori.txt && echo dentro > "$PWD/dentro.txt"',
        cwd: w.project,
        description: 'prova',
      },
      ctx,
    );
    expect(ok.isError, ok.content).not.toBe(true);
    expect(readFileSync(join(w.project, 'dentro.txt'), 'utf8')).toBe('dentro\n');

    const fuori = await tool.handler(
      { command: `echo x > ${join(w.altro, 'scritto.txt')}`, cwd: w.project, description: 'prova' },
      ctx,
    );
    expect(fuori.isError).toBe(true);
    expect(existsSync(join(w.altro, 'scritto.txt'))).toBe(false);

    const rete = await tool.handler(
      {
        command: 'curl -sS --max-time 5 https://example.com || echo NORETE',
        cwd: w.project,
        description: 'prova',
      },
      ctx,
    );
    expect(rete.content).toContain('NORETE');
  });
});
