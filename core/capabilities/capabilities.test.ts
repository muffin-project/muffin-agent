import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SHIPPED_CATALOG } from './catalog.js';
import { assessCapabilities, renderFindingsPlain } from './doctor.js';
import {
  disableCapability,
  enableCapability,
  type FetchArtifact,
  installCapability,
  removeCapability,
  verifyInstalledFiles,
} from './installer.js';
import { consentFor, type Manifest, parseCatalog, parseManifest, proposalFor } from './manifest.js';
import { capabilityPaths, readReceipts, readState } from './store.js';

/**
 * L1 (#1323 slice 1): fake catalog, local fixture artifacts served by an
 * injected fetcher, temporary home. No network, no real Piper, no invented
 * checksums — the fixture hashes are computed from the fixture bytes here.
 */

const homes: string[] = [];
function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'muffin-cap-'));
  homes.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

const BIN_BYTES = Buffer.from('#!/bin/sh\necho fixture-ok\n');
const DATA_BYTES = Buffer.from('fixture data v1\n');

function fixtureManifest(overrides: Partial<Manifest> = {}): Manifest {
  const manifest: Manifest = {
    schemaVersion: 1,
    id: 'fixture-voice',
    version: '1.0.0',
    title: 'Voce di prova',
    summary: 'Una capacità finta per i test.',
    status: 'installable',
    platform: { os: 'any', arch: 'any' },
    license: { name: 'MIT', redistribution: 'allowed' },
    artifacts: [
      {
        path: 'bin/fixture-voice',
        url: 'https://fixtures.example.test/fixture-voice-1.0.0',
        sha256: sha(BIN_BYTES),
        bytes: BIN_BYTES.byteLength,
        executable: true,
      },
      {
        path: 'data/voice.bin',
        url: 'https://fixtures.example.test/voice-1.0.0.bin',
        sha256: sha(DATA_BYTES),
        bytes: DATA_BYTES.byteLength,
      },
    ],
    permissions: {
      networkHosts: ['fixtures.example.test'],
      diskBytes: 1024 * 1024,
      authority: ['exec-local-binary'],
    },
    smoke: { kind: 'run', path: 'bin/fixture-voice', args: ['--version'] },
    ...overrides,
  };
  const parsed = parseManifest(manifest);
  if (!parsed.ok) throw new Error(`fixture manifest invalid: ${parsed.issues.join('; ')}`);
  return parsed.manifest;
}

function fixtureFetcher(
  files: Record<string, Buffer> = {
    'https://fixtures.example.test/fixture-voice-1.0.0': BIN_BYTES,
    'https://fixtures.example.test/voice-1.0.0.bin': DATA_BYTES,
  },
): { fetchArtifact: FetchArtifact; calls: string[] } {
  const calls: string[] = [];
  const fetchArtifact: FetchArtifact = async (url, allowedHosts) => {
    calls.push(url);
    const host = new URL(url).hostname;
    if (!allowedHosts.includes(host)) throw new Error(`undeclared host ${host}`);
    const bytes = files[url];
    if (bytes === undefined) throw new Error(`no fixture for ${url}`);
    return (async function* () {
      yield bytes;
    })();
  };
  return { fetchArtifact, calls };
}

describe('manifest validation', () => {
  it('rejects undeclared hosts, traversal paths, http, and installable-without-license', () => {
    const base = fixtureManifest();
    const cases: unknown[] = [
      { ...base, permissions: { ...base.permissions, networkHosts: ['other.example.test'] } },
      {
        ...base,
        artifacts: [{ ...base.artifacts[0], path: '../escape' }, base.artifacts[1]],
      },
      {
        ...base,
        artifacts: [
          { ...base.artifacts[0], url: 'http://fixtures.example.test/x' },
          base.artifacts[1],
        ],
      },
      { ...base, license: { name: 'GPL-3.0', redistribution: 'owner-decision' } },
      { ...base, artifacts: [] },
      { ...base, smoke: { kind: 'run', path: 'bin/not-an-artifact', args: [] } },
    ];
    for (const raw of cases) expect(parseManifest(raw).ok).toBe(false);
  });

  it('shipped catalog is valid and Piper is blocked with no invented artifacts', () => {
    expect(parseCatalog(SHIPPED_CATALOG).ok).toBe(true);
    const piper = SHIPPED_CATALOG.find((m) => m.id === 'piper-voice');
    expect(piper?.status).toBe('blocked');
    expect(piper?.artifacts).toEqual([]);
    expect(piper?.license.redistribution).toBe('owner-decision');
    expect(piper?.blockedReason).toMatch(/decisione/);
  });
});

describe('state hardening', () => {
  it('a hand-edited state with traversal version/path reads as corrupt, never as paths', () => {
    const dir = home();
    const paths = capabilityPaths(dir);
    mkdirSync(paths.root, { recursive: true });
    writeFileSync(
      paths.state,
      JSON.stringify({
        schemaVersion: 1,
        plugins: {
          'fixture-voice': {
            version: '../../etc',
            proposalHash: 'a'.repeat(64),
            enabled: true,
            installedAt: '2026-12-29T00:00:00.000Z',
            consentedAuthority: [],
            artifacts: [{ path: '../secret', sha256: 'b'.repeat(64), bytes: 1 }],
          },
        },
      }),
    );
    expect(readState(dir)).toMatchObject({ ok: false, code: 'state-corrupt' });
  });
});

describe('install consent gate', () => {
  it('no consent => nothing: no fetch, no files, no state, no receipt', async () => {
    const dir = home();
    const catalog = [fixtureManifest()];
    const { fetchArtifact, calls } = fixtureFetcher();
    const result = await installCapability(dir, catalog, 'fixture-voice', null, { fetchArtifact });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('consent-required');
    expect(calls).toEqual([]);
    expect(existsSync(capabilityPaths(dir).root)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('consent for a different proposal is refused before any write', async () => {
    const dir = home();
    const catalog = [fixtureManifest()];
    const other = proposalFor(fixtureManifest({ version: '9.9.9' }));
    const { fetchArtifact, calls } = fixtureFetcher();
    const result = await installCapability(
      dir,
      catalog,
      'fixture-voice',
      consentFor(other, 'test'),
      { fetchArtifact },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('consent-mismatch');
    expect(calls).toEqual([]);
    expect(existsSync(capabilityPaths(dir).root)).toBe(false);
  });

  it('blocked Piper refuses even with consent-shaped input, and downloads nothing', async () => {
    const dir = home();
    const { fetchArtifact, calls } = fixtureFetcher();
    const result = await installCapability(dir, SHIPPED_CATALOG, 'piper-voice', null, {
      fetchArtifact,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('blocked');
      expect(result.plain).toMatch(/decisione/);
    }
    expect(calls).toEqual([]);
    expect(existsSync(capabilityPaths(dir).root)).toBe(false);
  });
});

describe('install / smoke / toggle / remove', () => {
  it('installs atomically with consent, smokes the real fixture binary, receipts without content', async () => {
    const dir = home();
    const manifest = fixtureManifest();
    const catalog = [manifest];
    const { fetchArtifact } = fixtureFetcher();
    const proposal = proposalFor(manifest);
    const result = await installCapability(
      dir,
      catalog,
      'fixture-voice',
      consentFor(proposal, 'test'),
      {
        fetchArtifact,
      },
    );
    expect(result).toMatchObject({ ok: true, action: 'installed' });

    const read = readState(dir);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const installed = read.state.plugins['fixture-voice'];
    expect(installed).toMatchObject({ version: '1.0.0', enabled: true });
    expect(installed && verifyInstalledFiles(dir, 'fixture-voice', installed)).toEqual({
      ok: true,
    });
    const versionDir = capabilityPaths(dir).versionDir(
      'fixture-voice',
      '1.0.0',
      proposal.proposalHash,
    );
    expect(readFileSync(join(versionDir, 'data/voice.bin'))).toEqual(DATA_BYTES);
    // No staging left behind.
    expect(readdirSync(capabilityPaths(dir).pluginDir('fixture-voice'))).toEqual([
      `1.0.0-${proposal.proposalHash.slice(0, 8)}`,
    ]);

    const receipts = readReceipts(dir);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      action: 'install',
      result: 'ok',
      hosts: ['fixtures.example.test'],
    });
    expect(JSON.stringify(receipts)).not.toContain('fixture data');
    expect(JSON.stringify(receipts)).not.toContain('https://');
  });

  it('checksum mismatch refuses, leaves no plugin files, and receipts the failure code', async () => {
    const dir = home();
    const manifest = fixtureManifest();
    const tampered = Buffer.from(DATA_BYTES);
    tampered[0] = 0x58;
    const { fetchArtifact } = fixtureFetcher({
      'https://fixtures.example.test/fixture-voice-1.0.0': BIN_BYTES,
      'https://fixtures.example.test/voice-1.0.0.bin': tampered,
    });
    const result = await installCapability(
      dir,
      [manifest],
      'fixture-voice',
      consentFor(proposalFor(manifest), 'test'),
      { fetchArtifact },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('checksum-mismatch');
    expect(readState(dir)).toMatchObject({ ok: true, state: { plugins: {} } });
    expect(readdirSync(capabilityPaths(dir).pluginDir('fixture-voice'))).toEqual([]);
    expect(readReceipts(dir)[0]).toMatchObject({ result: 'failed', code: 'checksum-mismatch' });
  });

  it('oversize stream is cut at the declared cap', async () => {
    const dir = home();
    const manifest = fixtureManifest();
    const { fetchArtifact } = fixtureFetcher({
      'https://fixtures.example.test/fixture-voice-1.0.0': Buffer.alloc(BIN_BYTES.byteLength + 10),
      'https://fixtures.example.test/voice-1.0.0.bin': DATA_BYTES,
    });
    const result = await installCapability(
      dir,
      [manifest],
      'fixture-voice',
      consentFor(proposalFor(manifest), 'test'),
      { fetchArtifact },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('size-mismatch');
  });

  it('enable/disable/remove move state and receipts; remove deletes the files', async () => {
    const dir = home();
    const manifest = fixtureManifest();
    const catalog = [manifest];
    const { fetchArtifact } = fixtureFetcher();
    await installCapability(
      dir,
      catalog,
      'fixture-voice',
      consentFor(proposalFor(manifest), 'test'),
      {
        fetchArtifact,
      },
    );
    expect(disableCapability(dir, catalog, 'fixture-voice')).toEqual({ ok: true });
    let read = readState(dir);
    expect(read.ok && read.state.plugins['fixture-voice']?.enabled).toBe(false);
    expect(enableCapability(dir, catalog, 'fixture-voice')).toEqual({ ok: true });
    read = readState(dir);
    expect(read.ok && read.state.plugins['fixture-voice']?.enabled).toBe(true);
    expect(removeCapability(dir, catalog, 'fixture-voice')).toEqual({ ok: true });
    read = readState(dir);
    expect(read.ok && read.state.plugins['fixture-voice']).toBeUndefined();
    expect(existsSync(capabilityPaths(dir).pluginDir('fixture-voice'))).toBe(false);
    expect(readReceipts(dir).map((r) => r.action)).toEqual([
      'install',
      'disable',
      'enable',
      'remove',
    ]);
  });
});

describe('update', () => {
  it('update needs fresh consent, flags expanded authority, keeps the old version dir', async () => {
    const dir = home();
    const v1 = fixtureManifest();
    const { fetchArtifact } = fixtureFetcher();
    await installCapability(dir, [v1], 'fixture-voice', consentFor(proposalFor(v1), 'test'), {
      fetchArtifact,
    });

    const v2Bytes = Buffer.from('fixture data v2\n');
    const v2 = fixtureManifest({
      version: '2.0.0',
      artifacts: [
        v1.artifacts[0] as Manifest['artifacts'][number],
        {
          path: 'data/voice.bin',
          url: 'https://fixtures.example.test/voice-2.0.0.bin',
          sha256: sha(v2Bytes),
          bytes: v2Bytes.byteLength,
        },
      ],
      permissions: {
        networkHosts: ['fixtures.example.test'],
        diskBytes: 1024 * 1024,
        authority: ['exec-local-binary', 'network-runtime'],
      },
    });
    const proposal = proposalFor(v2, { consentedAuthority: ['exec-local-binary'], updating: true });
    expect(proposal.expandedAuthority).toEqual(['network-runtime']);
    expect(proposal.plainLines.join('\n')).toMatch(/permesso nuovo/);

    // Old consent does not authorize the update.
    const refused = await installCapability(
      dir,
      [v2],
      'fixture-voice',
      consentFor(proposalFor(v1), 'test'),
      {
        fetchArtifact,
      },
    );
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.code).toBe('consent-mismatch');

    const v2Fetcher = fixtureFetcher({
      'https://fixtures.example.test/fixture-voice-1.0.0': BIN_BYTES,
      'https://fixtures.example.test/voice-2.0.0.bin': v2Bytes,
    });
    const updated = await installCapability(
      dir,
      [v2],
      'fixture-voice',
      consentFor(proposal, 'test'),
      {
        fetchArtifact: v2Fetcher.fetchArtifact,
      },
    );
    expect(updated).toMatchObject({ ok: true, action: 'updated' });
    const read = readState(dir);
    expect(read.ok && read.state.plugins['fixture-voice']?.version).toBe('2.0.0');
    expect(read.ok && read.state.plugins['fixture-voice']?.consentedAuthority).toContain(
      'network-runtime',
    );
    // Rollback material: both version directories exist.
    expect(readdirSync(capabilityPaths(dir).pluginDir('fixture-voice')).sort()).toHaveLength(2);
    expect(readReceipts(dir).map((r) => `${r.action}:${r.result}`)).toContain('update:ok');
  });

  it('failed update smoke leaves the previous version installed and enabled', async () => {
    const dir = home();
    const v1 = fixtureManifest();
    const { fetchArtifact } = fixtureFetcher();
    await installCapability(dir, [v1], 'fixture-voice', consentFor(proposalFor(v1), 'test'), {
      fetchArtifact,
    });
    const badBin = Buffer.from('#!/bin/sh\nexit 3\n');
    const v2 = fixtureManifest({
      version: '2.0.0',
      artifacts: [
        {
          path: 'bin/fixture-voice',
          url: 'https://fixtures.example.test/fixture-voice-2.0.0',
          sha256: sha(badBin),
          bytes: badBin.byteLength,
          executable: true,
        },
        v1.artifacts[1] as Manifest['artifacts'][number],
      ],
    });
    const v2Fetcher = fixtureFetcher({
      'https://fixtures.example.test/fixture-voice-2.0.0': badBin,
      'https://fixtures.example.test/voice-1.0.0.bin': DATA_BYTES,
    });
    const result = await installCapability(
      dir,
      [v2],
      'fixture-voice',
      consentFor(proposalFor(v2, { updating: true }), 'test'),
      { fetchArtifact: v2Fetcher.fetchArtifact },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('smoke-failed');
    const read = readState(dir);
    expect(read.ok && read.state.plugins['fixture-voice']).toMatchObject({
      version: '1.0.0',
      enabled: true,
    });
  });
});

describe('doctor assessment', () => {
  it('reflects ready / can-fix / needs-owner and renders plain, jargon-free lines', async () => {
    const dir = home();
    const manifest = fixtureManifest();
    const catalog = [manifest, ...SHIPPED_CATALOG];

    // Wanted but not installed: can-fix with a tappable install action.
    let findings = assessCapabilities({
      catalog,
      state: { schemaVersion: 1, plugins: {} },
      wantedIds: ['fixture-voice', 'piper-voice'],
    });
    const fixture = findings.find((f) => f.id === 'capability:fixture-voice');
    const piper = findings.find((f) => f.id === 'capability:piper-voice');
    expect(fixture?.state).toBe('can-fix');
    expect(fixture?.action).toMatchObject({ kind: 'install', requiresConsent: true });
    expect(Buffer.byteLength(fixture?.action?.id ?? '')).toBeLessThanOrEqual(64);
    expect(piper?.state).toBe('needs-owner');
    expect(piper?.action?.kind).toBe('owner-decision');

    const plain = renderFindingsPlain(findings);
    expect(plain).toContain('Posso sistemarlo io:');
    expect(plain).toContain('Serve te:');
    expect(plain).not.toMatch(/sha256|https?:\/\/|\/home\/|pip install|curl/);

    // Installed + enabled + current: ready. Disabled: can-fix enable.
    const { fetchArtifact } = fixtureFetcher();
    await installCapability(
      dir,
      catalog,
      'fixture-voice',
      consentFor(proposalFor(manifest), 'test'),
      {
        fetchArtifact,
      },
    );
    let read = readState(dir);
    if (!read.ok) throw new Error('state');
    findings = assessCapabilities({ catalog, state: read.state, wantedIds: ['fixture-voice'] });
    expect(findings[0]?.state).toBe('ready');

    disableCapability(dir, catalog, 'fixture-voice');
    read = readState(dir);
    if (!read.ok) throw new Error('state');
    findings = assessCapabilities({ catalog, state: read.state, wantedIds: ['fixture-voice'] });
    expect(findings[0]?.state).toBe('can-fix');
    expect(findings[0]?.action?.kind).toBe('enable');

    // Broken files: can-fix reinstall, not a technical remedy for the owner.
    enableCapability(dir, catalog, 'fixture-voice');
    const installed = read.state.plugins['fixture-voice'];
    if (installed === undefined) throw new Error('installed');
    const versionDir = capabilityPaths(dir).versionDir(
      'fixture-voice',
      installed.version,
      installed.proposalHash,
    );
    writeFileSync(join(versionDir, 'data/voice.bin'), 'tampered');
    expect(verifyInstalledFiles(dir, 'fixture-voice', installed).ok).toBe(false);
    findings = assessCapabilities({
      catalog,
      state: read.state,
      wantedIds: ['fixture-voice'],
      brokenIds: ['fixture-voice'],
    });
    expect(findings[0]?.state).toBe('can-fix');
    expect(findings[0]?.plain).toMatch(/riscaricarla/);
  });

  it('unwanted, uninstalled capabilities stay silent', () => {
    const findings = assessCapabilities({
      catalog: SHIPPED_CATALOG,
      state: { schemaVersion: 1, plugins: {} },
      wantedIds: [],
    });
    expect(findings).toEqual([]);
    expect(renderFindingsPlain(findings)).toMatch(/tutto a posto/);
  });
});
