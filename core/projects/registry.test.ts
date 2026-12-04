import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ProjectError, ProjectRegistry } from './registry.js';

function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'muffin-proj-')));
  const muffinHome = join(base, 'user', '.muffin');
  const userHome = join(base, 'user');
  mkdirSync(muffinHome, { recursive: true });
  const code = join(userHome, 'code', 'foo');
  mkdirSync(code, { recursive: true });
  return {
    base,
    muffinHome,
    userHome,
    code,
    registry: ProjectRegistry.forHome(muffinHome, userHome),
  };
}

describe('il registro dei progetti concessi', () => {
  it('refuses a .git directory with an unrecognized HEAD even when metadata entries exist', ({
    onTestFinished,
  }) => {
    const { registry, code, base } = fixture();
    onTestFinished(() => rmSync(base, { recursive: true, force: true }));
    mkdirSync(join(code, '.git', 'refs'), { recursive: true });
    writeFileSync(join(code, '.git', 'HEAD'), 'fixture note\n');
    const grant = registry.add({ path: code, access: 'read' });
    expect(registry.select(grant.id)).toBeUndefined();
  });

  it('keeps a grant active while refusing an unrecognized .git marker for a Work', ({
    onTestFinished,
  }) => {
    const { registry, code, base } = fixture();
    onTestFinished(() => rmSync(base, { recursive: true, force: true }));
    writeFileSync(join(code, '.git'), 'fixture note\n');
    const grant = registry.add({ path: code, access: 'read' });
    expect(registry.select(grant.id)).toBeUndefined();
    expect(registry.scopeRoots()).toEqual([{ id: grant.id, path: code, access: 'read' }]);
  });

  it('keeps a non-Git directory selectable when its file names resemble Git metadata', ({
    onTestFinished,
  }) => {
    const { registry, code, base } = fixture();
    onTestFinished(() => rmSync(base, { recursive: true, force: true }));
    writeFileSync(join(code, 'HEAD'), 'Catalog header\n');
    writeFileSync(join(code, 'config'), 'Catalog settings\n');
    mkdirSync(join(code, 'objects'));
    mkdirSync(join(code, 'refs'));
    const grant = registry.add({ path: code, access: 'read' });
    expect(registry.select(grant.id)).toMatchObject({ id: grant.id, path: code });
  });

  it('concede, rilegge dal disco e revoca', () => {
    const { registry, code, muffinHome, userHome } = fixture();
    const p = registry.add({ path: code, access: 'write' });
    expect(p).toMatchObject({
      id: 'foo',
      path: code,
      access: 'write',
      exec: 'none',
      origin: 'owner_cli',
    });

    // Un'altra istanza (un altro processo: la CLI scrive, il gateway legge) lo vede.
    const altro = ProjectRegistry.forHome(muffinHome, userHome);
    expect(altro.scopeRoots()).toEqual([{ path: code, access: 'write', id: 'foo' }]);

    registry.revoke('foo');
    expect(altro.scopeRoots()).toEqual([]);
    expect(altro.all()[0]?.revokedAt).toBeDefined();
  });

  it('rifiuta la casa di Muffin, le cartelle di sistema e la home in scrittura', () => {
    const { registry, muffinHome, userHome } = fixture();
    expect(() => registry.add({ path: muffinHome, access: 'read' })).toThrow(ProjectError);
    expect(() => registry.add({ path: join(muffinHome, 'rot'), access: 'read' })).toThrow();
    expect(() => registry.add({ path: '/usr', access: 'read' })).toThrow(/sistema/);
    expect(() => registry.add({ path: '/', access: 'read' })).toThrow(/sistema/);
    expect(() => registry.add({ path: userHome, access: 'write' })).toThrow(/home intera/);
    // La home in lettura sì: è la decisione D-2.
    expect(registry.add({ path: userHome, access: 'read' })).toMatchObject({ id: 'home' });
  });

  it('una cartella che contiene la casa di Muffin non si concede in scrittura', () => {
    const { registry, base } = fixture();
    expect(() => registry.add({ path: base, access: 'write' })).toThrow(/installazione/);
  });

  it('un file corrotto o scritto da altri non concede niente (fail-closed)', () => {
    const { registry, code, muffinHome, userHome } = fixture();
    registry.add({ path: code, access: 'write' });
    writeFileSync(
      join(muffinHome, 'projects.json'),
      '{"schemaVersion":1,"projects":[{"id":"x","path":"/","access":"write","extra":1}]}',
    );
    expect(ProjectRegistry.forHome(muffinHome, userHome).scopeRoots()).toEqual([]);
    writeFileSync(join(muffinHome, 'projects.json'), 'non json');
    expect(ProjectRegistry.forHome(muffinHome, userHome).scopeRoots()).toEqual([]);
  });

  it('una cartella sostituita da un symlink dopo la concessione non allarga il grant', () => {
    const { registry, code, base } = fixture();
    registry.add({ path: code, access: 'write' });
    const altrove = join(base, 'altrove');
    mkdirSync(altrove);
    // sostituisce la cartella con un link a un'altra
    const { rmSync } = require('node:fs') as typeof import('node:fs');
    rmSync(code, { recursive: true });
    symlinkSync(altrove, code);
    expect(registry.scopeRoots()).toEqual([]);
  });

  it('valida i domini e dà un id unico per due cartelle con lo stesso nome', () => {
    const { registry, code, userHome } = fixture();
    expect(() => registry.add({ path: code, access: 'read', net: ['*'] })).toThrow(/dominio/);
    expect(() => registry.add({ path: code, access: 'read', net: ['http://x.it/a'] })).toThrow(
      /dominio/,
    );
    const altra = join(userHome, 'altro', 'foo');
    mkdirSync(altra, { recursive: true });
    const a = registry.add({ path: code, access: 'read', net: ['registry.npmjs.org'] });
    const b = registry.add({ path: altra, access: 'read' });
    expect(a.net).toEqual(['registry.npmjs.org']);
    expect(new Set([a.id, b.id]).size).toBe(2);
  });
});
