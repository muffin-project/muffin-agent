import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  registerSystemdIdentity,
  resolveSystemdIdentity,
  withSystemdIdentity,
} from './systemd-identity.js';

const missing = { kind: 'missing' } as const;
const filename = 'gateway-service.json';
let root: string;
let a: string;
let b: string;
function plan(candidate: { serviceName: string; home: string }) {
  return { path: join(root, candidate.serviceName), text: `WorkingDirectory=${candidate.home}\n` };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'muffin-systemd-identity-'));
  a = join(root, 'a');
  b = join(root, 'b');
  mkdirSync(a, { mode: 0o700 });
  mkdirSync(b, { mode: 0o700 });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

it.runIf(process.platform === 'linux')(
  'keeps the first registration published during a race',
  () => {
    let other: ReturnType<typeof registerSystemdIdentity> | undefined;
    const result = registerSystemdIdentity(a, missing, (candidate) => {
      other ??= registerSystemdIdentity(a, missing, plan);
      return plan(candidate);
    });
    expect(result).toEqual(other);
    expect(readdirSync(root).filter((name) => name.endsWith('.service'))).toEqual([
      result.serviceName,
    ]);
    expect(resolveSystemdIdentity(a, missing)).toEqual(result);
    expect(readdirSync(a)).toEqual([filename]);
  },
);

it.runIf(process.platform === 'linux')('does not borrow a copied or symlinked registration', () => {
  const original = registerSystemdIdentity(a, missing, plan);
  const file = join(b, filename);
  copyFileSync(join(a, filename), file);
  expect(() => resolveSystemdIdentity(b, missing)).toThrow('Invalid gateway registration');
  rmSync(file);
  symlinkSync(join(a, filename), file);
  expect(() => registerSystemdIdentity(b, missing, plan)).toThrow();
  expect(resolveSystemdIdentity(a, missing)).toEqual(original);
});

it.runIf(process.platform === 'linux')('leaves an unverified legacy Home unregistered', () => {
  const binding = { kind: 'unverified' } as const;
  expect(resolveSystemdIdentity(a, binding).kind).toBe('unverified');
  expect(() => registerSystemdIdentity(a, binding, plan)).toThrow('unverified');
  expect(readdirSync(a)).toEqual([]);
});

it.runIf(process.platform === 'linux')('refuses a record without recovery metadata', () => {
  writeFileSync(join(a, filename), JSON.stringify({ version: 1, home: a, id: 'a'.repeat(32) }), {
    mode: 0o600,
  });
  expect(() => registerSystemdIdentity(a, missing, plan)).toThrow('Invalid gateway registration');
  expect(readdirSync(a)).toEqual([filename]);
  expect(readdirSync(root).sort()).toEqual(['a', 'b']);
});

it.runIf(process.platform === 'linux')('leaves an unattributed attempt untouched', () => {
  const oldStage = join(a, '.gateway-registration-unattributed');
  mkdirSync(oldStage);
  expect(() => withSystemdIdentity({ platform: 'linux', home: a, exec: [] })).toThrow(
    'Unverifiable previous gateway registration attempt',
  );
  expect(() => registerSystemdIdentity(a, missing, plan)).toThrow(
    'Unverifiable previous gateway registration attempt',
  );
  expect(readdirSync(a)).toEqual(['.gateway-registration-unattributed']);
  expect(readdirSync(root).sort()).toEqual(['a', 'b']);
});
