import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { registerSystemdIdentity, resolveSystemdIdentity } from './systemd-identity.js';

const missing = { kind: 'missing' } as const;
const filename = 'gateway-service.json';
let root: string;
let a: string;
let b: string;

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
    const rollback = vi.fn();
    const result = registerSystemdIdentity(a, missing, () => {
      other = registerSystemdIdentity(a, missing);
      return rollback;
    });
    expect(result).toEqual(other);
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(resolveSystemdIdentity(a, missing)).toEqual(result);
    expect(readdirSync(a)).toEqual([filename]);
  },
);

it.runIf(process.platform === 'linux')('does not borrow a copied or symlinked registration', () => {
  const original = registerSystemdIdentity(a, missing);
  const file = join(b, filename);
  copyFileSync(join(a, filename), file);
  expect(() => resolveSystemdIdentity(b, missing)).toThrow('Invalid gateway registration');
  rmSync(file);
  symlinkSync(join(a, filename), file);
  expect(() => registerSystemdIdentity(b, missing)).toThrow();
  expect(resolveSystemdIdentity(a, missing)).toEqual(original);
});

it.runIf(process.platform === 'linux')('leaves an unverified legacy Home unregistered', () => {
  const binding = { kind: 'unverified' } as const;
  expect(resolveSystemdIdentity(a, binding).kind).toBe('unverified');
  expect(() => registerSystemdIdentity(a, binding)).toThrow('unverified');
  expect(readdirSync(a)).toEqual([]);
});
