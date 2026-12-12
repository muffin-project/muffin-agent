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

type Readback = {
  absent?: boolean;
  inactive?: boolean;
  afterReload?: boolean;
  unitB?: boolean;
  fail?: boolean;
  fields?: Record<string, string | undefined>;
  duplicate?: boolean;
  linkAfterReload?: boolean;
  linkB?: boolean;
  wrongDigestB?: boolean;
  unitBRemoved?: boolean;
};

function fixture(
  root: string,
  mode: 'ok' | 'stop-failed' | 'unverified' | 'still-active' | 'link-remains',
  readback?: Readback,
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
  if (readback?.absent) rmSync(unitA);
  if (readback?.unitBRemoved) rmSync(unitB);
  const inode = existsSync(unitA) ? lstatSync(unitA).ino : undefined;
  const hasLink = !readback?.absent && (mode === 'ok' || mode === 'link-remains');
  if (hasLink) symlinkSync(unitA, linkA);
  if (readback?.linkB) symlinkSync(unitB, join(wants, nameB));
  writeFileSync(
    join(b, 'gateway-service.json'),
    JSON.stringify({
      version: 2,
      id,
      home: b,
      phase: 'committed',
      unitPath: unitB,
      digest: createHash('sha256')
        .update(readback?.wrongDigestB ? 'unrelated bytes' : unitB)
        .digest('hex'),
    }),
    { mode: 0o600 },
  );

  let active = !readback?.inactive && !readback?.absent;
  let loaded = !readback?.absent;
  let loadedB = true;
  let reloaded = false;
  const control = vi.fn((...args: string[]) => {
    if (args[0] === 'show') {
      const name = args[4];
      const isA = name === stock;
      expect(name).toBe(isA ? stock : nameB);
      const fragment = isA ? (loaded ? unitA : '') : loadedB ? unitB : '';
      const props: Record<string, string | undefined> = {
        Id: name,
        LoadState: fragment ? 'loaded' : 'not-found',
        FragmentPath: fragment,
        ActiveState: isA && active ? 'active' : 'inactive',
        SubState: isA && active ? 'running' : 'dead',
        MainPID: isA && active ? '42' : '0',
        ControlPID: '0',
        Job: '',
        ControlGroup: isA && active ? `/fixture-teardown-simulation/${stock}` : '',
      };
      expect(args).toEqual([
        'show',
        '--all',
        `--property=${Object.keys(props).join(',')}`,
        '--',
        name,
      ]);
      const override =
        !!readback && !!readback.afterReload === reloaded && !!readback.unitB === !isA;
      if (override && readback.fail) throw new Error('readback failed');
      const lines = Object.entries({ ...props, ...(override ? readback.fields : {}) })
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => `${key}=${value}`);
      if (override && readback.duplicate) lines.push('MainPID=0');
      return lines.join('\n');
    }
    if (args[0] === 'daemon-reload') {
      loaded = existsSync(unitA);
      loadedB = existsSync(unitB);
      reloaded = true;
      if (readback?.linkAfterReload) symlinkSync(unitA, linkA);
      return '';
    }
    if (mode === 'stop-failed') throw new Error('stop failed');
    expect(args.at(-1)).toBe(stock);
    if (mode !== 'link-remains' && hasLink) rmSync(linkA);
    if (mode !== 'still-active') active = false;
    return '';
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
    control,
    scoped: () => readdirSync(units).filter((name) => name.startsWith('muffin-gateway')),
  };
  const cleanup = vi.fn(async () => {
    for (const dir of [a, b]) rmSync(dir, { recursive: true });
  });
  const close = vi.fn(async () => {});
  const finish = () =>
    finishInstallerFixture(
      () => cleanupInstaller(manager, a, b, unitA, inode),
      { home: a, workspace: b, cleanup, provider: { close } },
      bin,
    );
  const mutations = () => control.mock.calls.filter(([command]) => command !== 'show');
  return { a, b, bin, launcher, units, unitA, unitB, linkA, mutations, cleanup, close, finish };
}

it('cleans up owned, loaded but inactive B without starting or stopping B', async () => {
  const root = mkdtempSync(join(tmpdir(), 'muffin-teardown-'));
  try {
    const f = fixture(root, 'ok');
    await f.finish();
    expect(f.mutations()).toEqual([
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
      if (mode === 'unverified') expect(f.mutations()).toEqual([]);
      else
        expect(f.mutations()).toEqual(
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

const readbacks: Array<[string, Readback, boolean]> = [
  ['absent, inactive, no process or job', { absent: true }, true],
  ['loaded but inactive, then conclusively absent', { inactive: true }, true],
  [
    'owned B file with an explicitly absent manager definition',
    { unitB: true, fields: { LoadState: 'not-found', FragmentPath: '' } },
    true,
  ],
  [
    'absent definition, but active and running',
    {
      absent: true,
      fields: { ActiveState: 'active', SubState: 'running', MainPID: '42' },
    },
    false,
  ],
  ['absent definition with a main PID', { absent: true, fields: { MainPID: '42' } }, false],
  ['absent definition with a control PID', { absent: true, fields: { ControlPID: '12' } }, false],
  [
    'absent definition without a PID readback',
    { absent: true, fields: { MainPID: undefined } },
    false,
  ],
  ['absent definition with malformed PID', { absent: true, fields: { MainPID: 'unknown' } }, false],
  [
    'absent definition in an activating substate',
    { absent: true, fields: { SubState: 'start' } },
    false,
  ],
  ['absent definition with a queued job', { absent: true, fields: { Job: '17' } }, false],
  ['absent definition without job readback', { absent: true, fields: { Job: undefined } }, false],
  [
    'absent definition with residual control group',
    { absent: true, fields: { ControlGroup: '/fixture/retained' } },
    false,
  ],
  ['absent definition with duplicate PID readback', { absent: true, duplicate: true }, false],
  ['absent definition but readback failed', { absent: true, fail: true }, false],
  [
    'absent B definition with active control PID',
    { unitB: true, fields: { LoadState: 'not-found', FragmentPath: '', ControlPID: '12' } },
    false,
  ],
  [
    'loaded inactive B points to an unrelated definition',
    { unitB: true, fields: { FragmentPath: '/fixture-unrelated/muffin-gateway.service' } },
    false,
  ],
  [
    'loaded inactive B reports a missing fixture definition',
    { unitB: true, unitBRemoved: true },
    false,
  ],
  ['loaded inactive B has unverified file bytes', { wrongDigestB: true }, false],
  ['loaded inactive B has an enablement link', { linkB: true }, false],
  ['loaded inactive B has a queued job', { unitB: true, fields: { Job: '17' } }, false],
  [
    'loaded inactive B has a residual control group',
    { unitB: true, fields: { ControlGroup: '/fixture/retained' } },
    false,
  ],
  [
    'loaded inactive B has a mismatched unit identity',
    { unitB: true, fields: { Id: stock } },
    false,
  ],
  [
    'B definition still loaded after reload',
    { unitB: true, afterReload: true, fields: { LoadState: 'loaded' } },
    false,
  ],
  [
    'definition still present after reload',
    { afterReload: true, fields: { LoadState: 'loaded' } },
    false,
  ],
  [
    'absent after reload with a process remaining',
    { afterReload: true, fields: { MainPID: '42' } },
    false,
  ],
  [
    'absent after reload with incomplete readback',
    { afterReload: true, fields: { ControlPID: undefined } },
    false,
  ],
  ['absent after reload but readback failed', { afterReload: true, fail: true }, false],
  ['absent after reload with a dangling link', { afterReload: true, linkAfterReload: true }, false],
];

it.each(readbacks)('finalization matrix: %s', async (_label, readback, finalized) => {
  const root = mkdtempSync(join(tmpdir(), 'muffin-teardown-'));
  try {
    const f = fixture(root, 'ok', readback);
    if (finalized) {
      await f.finish();
      expect(f.cleanup).toHaveBeenCalledOnce();
      for (const path of [f.a, f.b, f.launcher, f.units]) expect(existsSync(path)).toBe(false);
      if (readback.absent) expect(f.mutations()).toEqual([['daemon-reload']]);
    } else {
      await expect(f.finish()).rejects.toThrow('preserved fixture');
      expect(f.cleanup).not.toHaveBeenCalled();
      expect(f.close).toHaveBeenCalledOnce();
      for (const path of [f.a, f.b, f.launcher]) expect(existsSync(path)).toBe(true);
      if (!readback.afterReload) {
        expect(f.mutations()).toEqual([]);
        expect(existsSync(f.unitB)).toBe(!readback.unitBRemoved);
        expect(existsSync(f.unitA)).toBe(!readback.absent);
      }
      if (readback.linkAfterReload) expect(lstatSync(f.linkA).isSymbolicLink()).toBe(true);
    }
  } finally {
    rmSync(root, { recursive: true });
  }
});
