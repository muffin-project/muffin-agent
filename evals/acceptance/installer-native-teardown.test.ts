import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { cleanupInstaller, finishInstallerFixture } from './installer-native-adapter.js';

const stock = 'muffin-gateway.service';

function fixture(
  root: string,
  mode: 'ok' | 'stop-failed' | 'unverified' | 'still-active' | 'link-remains',
) {
  const a = join(root, 'a');
  const b = join(root, 'b');
  const bin = join(root, 'bin');
  const units = join(root, 'units');
  const wants = join(units, 'default.target.wants');
  const unitA = join(units, stock);
  const linkA = join(wants, stock);
  const id = 'a'.repeat(32);
  const nameB = `muffin-gateway-${id}.service`;
  const unitB = join(units, nameB);
  const launcher = join(bin, 'launcher');
  for (const dir of [a, b, bin, wants]) mkdirSync(dir, { recursive: true });
  for (const path of [unitA, unitB, launcher]) writeFileSync(path, path);
  const hasLink = mode === 'ok' || mode === 'link-remains';
  if (hasLink) symlinkSync(unitA, linkA);
  writeFileSync(
    join(b, 'gateway-service.json'),
    JSON.stringify({
      version: 2,
      id,
      home: b,
      phase: 'committed',
      unitPath: unitB,
      digest: createHash('sha256').update(unitB).digest('hex'),
    }),
    { mode: 0o600 },
  );

  let active = true;
  let loaded = true;
  const control = vi.fn((...args: string[]) => {
    if (args[0] === 'daemon-reload') {
      loaded = false;
      return '';
    }
    if (mode === 'stop-failed') throw new Error('stop failed');
    if (mode !== 'link-remains' && hasLink) rmSync(linkA);
    if (mode !== 'still-active') active = false;
    return '';
  });
  const show = vi.fn((name: string, prop: string) => {
    if (prop === 'LoadState') return name === stock && loaded ? 'loaded' : 'not-found';
    if (prop === 'FragmentPath') return unitA;
    if (prop === 'MainPID') return active ? '42' : '0';
    if (prop === 'ControlPID') return '0';
    if (prop === 'ActiveState') return active ? 'active' : 'inactive';
    if (prop === 'ControlGroup') return `/fixture-teardown-simulation/${stock}`;
    throw new Error(`unexpected readback: ${name} ${prop}`);
  });
  const manager: Parameters<typeof cleanupInstaller>[0] = {
    units,
    unitA,
    wants,
    linkA,
    hadUnits: false,
    hadWants: false,
    owned: (path) => {
      if (mode === 'unverified' && path === unitB) throw new Error('ownership unknown');
      return lstatSync(path);
    },
    show,
    control,
    scoped: () => readdirSync(units).filter((name) => name.startsWith('muffin-gateway')),
  };
  const cleanup = vi.fn(async () => {
    for (const dir of [a, b]) rmSync(dir, { recursive: true });
  });
  const close = vi.fn(async () => {});
  const finish = () =>
    finishInstallerFixture(
      () => cleanupInstaller(manager, a, b, unitA, lstatSync(unitA).ino),
      { home: a, workspace: b, cleanup, provider: { close } },
      bin,
    );
  return { a, b, bin, launcher, units, unitA, unitB, linkA, control, cleanup, close, finish };
}

it('removes the fixture only after its runtime unit, link and processes are gone', async () => {
  const root = mkdtempSync(join(tmpdir(), 'muffin-teardown-'));
  try {
    const f = fixture(root, 'ok');
    await f.finish();
    expect(f.control.mock.calls).toEqual([
      ['--runtime', 'disable', '--now', '--', stock],
      ['daemon-reload'],
    ]);
    expect(f.cleanup).toHaveBeenCalledOnce();
    for (const path of [f.a, f.b, f.bin, f.units]) expect(existsSync(path)).toBe(false);
  } finally {
    rmSync(root, { recursive: true });
  }
});

it.each(['stop-failed', 'unverified', 'still-active', 'link-remains'] as const)(
  'retains fixture resources when teardown is %s',
  async (mode) => {
    const root = mkdtempSync(join(tmpdir(), 'muffin-teardown-'));
    try {
      const f = fixture(root, mode);
      await expect(f.finish()).rejects.toThrow('preserved fixture');
      expect(f.cleanup).not.toHaveBeenCalled();
      expect(f.close).toHaveBeenCalledOnce();
      if (mode === 'unverified') expect(f.control).not.toHaveBeenCalled();
      else
        expect(f.control.mock.calls).toEqual(
          mode === 'link-remains'
            ? [['--runtime', 'disable', '--now', '--', stock]]
            : [['stop', '--', stock]],
        );
      for (const path of [f.a, f.b, f.launcher, f.unitA, f.unitB])
        expect(existsSync(path)).toBe(true);
      if (mode === 'link-remains') expect(existsSync(f.linkA)).toBe(true);
    } finally {
      rmSync(root, { recursive: true });
    }
  },
);
