import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ProjectRegistry } from '../../core/projects/registry.js';
import { toolContext } from '../fixtures/tool-context.js';
import { type FsScope, makeFsTools } from './fs.js';

/**
 * Scenario di accettazione di F1 (ADR-0117): un file in `~/code/foo` è
 * illeggibile prima del grant, leggibile dopo, illeggibile dopo la revoca — e
 * la lettura della home esclude i segreti. Il confine è quello vero
 * (`resolveInScope`), il registro è quello vero (un file nella casa), il
 * grant lo scrive la stessa classe che usa la CLI.
 */
function world() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'muffin-fsproj-')));
  const userHome = join(base, 'user');
  const muffinHome = join(userHome, '.muffin');
  const workspace = join(base, 'workspace');
  const foo = join(userHome, 'code', 'foo');
  mkdirSync(muffinHome, { recursive: true });
  mkdirSync(join(muffinHome, 'secrets'));
  writeFileSync(join(muffinHome, 'secrets', 'k'), 'SEGRETO');
  mkdirSync(workspace);
  mkdirSync(join(foo, 'src'), { recursive: true });
  writeFileSync(join(foo, 'src', 'a.ts'), 'export const a = 1;');
  writeFileSync(join(foo, '.env'), 'TOKEN=abc');
  writeFileSync(join(foo, '.env.example'), 'TOKEN=');
  mkdirSync(join(userHome, '.ssh'));
  writeFileSync(join(userHome, '.ssh', 'id_rsa'), 'CHIAVE');
  writeFileSync(join(userHome, 'nota.md'), 'ciao');
  const registry = ProjectRegistry.forHome(muffinHome, userHome);
  const scope: FsScope = {
    root: workspace,
    denyWrite: [],
    userHome,
    rootsDeny: registry.hardDeny(),
    get roots() {
      return registry.scopeRoots();
    },
  };
  const tool = (name: string) => makeFsTools(scope).find((t) => t.spec.name === name)!;
  const ctx = toolContext();
  const read = async (path: string) => tool('fs_read').handler({ path }, ctx);
  const write = async (path: string, content: string) =>
    tool('fs_write').handler({ path, content }, ctx);
  return { base, userHome, muffinHome, workspace, foo, registry, scope, read, write, tool, ctx };
}

describe('F1 — progetti concessi nel confine dei tool file', () => {
  it('illeggibile prima del grant, leggibile dopo, illeggibile dopo la revoca', async () => {
    const w = world();
    const file = join(w.foo, 'src', 'a.ts');
    await expect(w.read(file)).rejects.toThrow(/outside the working directory/);

    w.registry.add({ path: w.foo, access: 'read' });
    const dopo = await w.read(file);
    expect(dopo.content).toContain('export const a = 1;');

    w.registry.revoke('foo');
    await expect(w.read(file)).rejects.toThrow(/outside the working directory/);
  });

  it('una concessione in sola lettura non scrive; una in scrittura sì, e la modifica arriva sul disco', async () => {
    const w = world();
    const file = join(w.foo, 'src', 'nuovo.ts');
    w.registry.add({ path: w.foo, access: 'read' });
    await expect(w.write(file, 'x')).rejects.toThrow(/read-only/);

    w.registry.add({ path: w.foo, access: 'write' });
    const out = await w.write(file, 'export const n = 2;');
    expect(out.isError).not.toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('export const n = 2;');
  });

  it('dentro un progetto i segreti restano chiusi (.env) e i modelli no (.env.example)', async () => {
    const w = world();
    w.registry.add({ path: w.foo, access: 'write' });
    await expect(w.read(join(w.foo, '.env'))).rejects.toThrow(/secret/);
    await expect(w.write(join(w.foo, '.env'), 'X=1')).rejects.toThrow(/secret/);
    expect((await w.read(join(w.foo, '.env.example'))).content).toContain('TOKEN=');
  });

  it('la home in lettura (D-2): nota sì; ~/.ssh e ~/.muffin no, in nessun modo di scriverli', async () => {
    const w = world();
    w.registry.add({ path: w.userHome, access: 'read' });
    expect((await w.read(join(w.userHome, 'nota.md'))).content).toContain('ciao');
    await expect(w.read(join(w.userHome, '.ssh', 'id_rsa'))).rejects.toThrow();
    await expect(w.read(join(w.muffinHome, 'secrets', 'k'))).rejects.toThrow();
    await expect(w.write(join(w.userHome, 'nota.md'), 'x')).rejects.toThrow(/read-only/);
    await expect(w.write(join(w.userHome, '.bashrc'), 'x')).rejects.toThrow(/read-only/);
    const elenco = await w.tool('fs_list').handler({ path: w.userHome }, w.ctx);
    expect(elenco.content).toContain('nota.md');
  });

  it('un symlink dentro il progetto che punta a un segreto fuori non lo apre', async () => {
    const w = world();
    w.registry.add({ path: w.foo, access: 'write' });
    symlinkSync(join(w.userHome, '.ssh', 'id_rsa'), join(w.foo, 'leak'));
    await expect(w.read(join(w.foo, 'leak'))).rejects.toThrow();
  });

  it('un percorso fuori da workspace e progetti dice dove si può andare', async () => {
    const w = world();
    w.registry.add({ path: w.foo, access: 'write' });
    await expect(w.read(join(w.userHome, 'nota.md'))).rejects.toThrow(/Granted projects: .*foo/);
  });

  it('il workspace di sempre non cambia: senza grant, nessuna radice in più', async () => {
    const w = world();
    writeFileSync(join(w.workspace, 'x.md'), 'ok');
    expect((await w.read('x.md')).content).toContain('ok');
    expect(w.scope.roots).toEqual([]);
  });
});
