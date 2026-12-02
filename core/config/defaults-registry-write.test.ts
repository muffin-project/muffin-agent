import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { paths } from './config.js';
import { recordCopied, recordSeeded } from './defaults-drift.js';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    renameSync: vi.fn(fs.renameSync),
    writeFileSync: vi.fn(fs.writeFileSync),
  };
});

const homes: string[] = [];
afterEach(() => {
  vi.mocked(renameSync).mockReset();
  vi.mocked(writeFileSync).mockReset();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function existingRegistry(): { home: string; file: string; before: Buffer; entries: string[] } {
  const home = mkdtempSync(join(tmpdir(), 'muffin-registry-write-'));
  homes.push(home);
  recordCopied(home, [{ path: 'persona.md', content: Buffer.from('original\n') }]);
  const file = paths(home).defaultsManifest;
  const registry = JSON.parse(readFileSync(file, 'utf8'));
  registry.files.push({ unknown: 'legacy entry' });
  writeFileSync(file, `${JSON.stringify(registry, null, 2)}\n`);
  return { home, file, before: readFileSync(file), entries: readdirSync(home).sort() };
}

function recordCopy(home: string): void {
  recordCopied(home, [{ path: 'voice.md', content: Buffer.from('new default\n') }]);
}

function recordSeed(home: string): void {
  recordSeeded(home, 'persona.md', Buffer.from('seeded\n'), 'fixture');
}

describe('defaults manifest publication', () => {
  it.each([
    ['copy', recordCopy],
    ['seed', recordSeed],
  ] as const)(
    'leaves prior %s records intact when staging writes only part and fails',
    async (_label, write) => {
      const { home, file, before, entries } = existingRegistry();
      const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
      vi.mocked(writeFileSync).mockImplementationOnce((target) => {
        fs.writeFileSync(target, '{"partial":');
        throw new Error('fixture interrupted write');
      });

      expect(() => write(home)).toThrow('fixture interrupted write');
      expect(readFileSync(file)).toEqual(before);
      expect(readdirSync(home).sort()).toEqual(entries);
    },
  );

  it('refuses to publish a staged file with incomplete bytes', async () => {
    const { home, file, before, entries } = existingRegistry();
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.mocked(renameSync).mockClear();
    vi.mocked(writeFileSync).mockImplementationOnce((target) => {
      fs.writeFileSync(target, '{"partial":');
    });

    expect(() => recordCopy(home)).toThrow(/non corrisponde/);
    expect(vi.mocked(renameSync)).not.toHaveBeenCalled();
    expect(readFileSync(file)).toEqual(before);
    expect(readdirSync(home).sort()).toEqual(entries);
  });

  it('leaves the live manifest intact if the verified replacement cannot be published', () => {
    const { home, file, before, entries } = existingRegistry();
    vi.mocked(renameSync).mockImplementationOnce((staged, destination) => {
      expect(destination).toBe(file);
      expect(JSON.parse(readFileSync(staged, 'utf8')).files).toContainEqual({
        unknown: 'legacy entry',
      });
      expect(readFileSync(file)).toEqual(before);
      throw new Error('fixture rename failure');
    });

    expect(() => recordSeed(home)).toThrow('fixture rename failure');
    expect(readFileSync(file)).toEqual(before);
    expect(readdirSync(home).sort()).toEqual(entries);
  });
});
