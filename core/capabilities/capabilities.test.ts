import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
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
import { appendReceipt, capabilityPaths, readReceipts, readState, writeState } from './store.js';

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
      // Query/fragment could carry a signed token into the hashed proposal.
      {
        ...base,
        artifacts: [
          { ...base.artifacts[0], url: 'https://fixtures.example.test/x?token=secret' },
          base.artifacts[1],
        ],
      },
      {
        ...base,
        artifacts: [
          { ...base.artifacts[0], url: 'https://fixtures.example.test/x#fragment' },
          base.artifacts[1],
        ],
      },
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

  it('installed out of catalog: enable refuses, disable/remove work from state alone', async () => {
    const dir = home();
    const manifest = fixtureManifest();
    const { fetchArtifact } = fixtureFetcher();
    await installCapability(
      dir,
      [manifest],
      'fixture-voice',
      consentFor(proposalFor(manifest), 'test'),
      { fetchArtifact },
    );

    const enable = enableCapability(dir, [], 'fixture-voice');
    expect(enable.ok).toBe(false);
    if (!enable.ok) expect(enable.code).toBe('not-in-catalog');

    expect(disableCapability(dir, [], 'fixture-voice')).toEqual({ ok: true });
    let read = readState(dir);
    expect(read.ok && read.state.plugins['fixture-voice']?.enabled).toBe(false);
    expect(enableCapability(dir, [], 'fixture-voice').ok).toBe(false);

    expect(removeCapability(dir, [], 'fixture-voice')).toEqual({ ok: true });
    read = readState(dir);
    expect(read.ok && read.state.plugins['fixture-voice']).toBeUndefined();
    expect(existsSync(capabilityPaths(dir).pluginDir('fixture-voice'))).toBe(false);

    // Not installed and not in catalog: plain unknown, no state touched.
    const unknown = disableCapability(dir, [], 'fixture-voice');
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.code).toBe('unknown-plugin');
  });

  it('enable refuses expanded authority never consented to, update pending or not', async () => {
    const dir = home();
    const v1 = fixtureManifest();
    const { fetchArtifact } = fixtureFetcher();
    await installCapability(dir, [v1], 'fixture-voice', consentFor(proposalFor(v1), 'test'), {
      fetchArtifact,
    });
    expect(disableCapability(dir, [v1], 'fixture-voice')).toEqual({ ok: true });

    // Catalog now proposes v2 with a permission the owner never consented
    // to: a bare enable must not wave it through — consent proposal only.
    const v2 = fixtureManifest({
      version: '2.0.0',
      permissions: {
        networkHosts: ['fixtures.example.test'],
        diskBytes: 1024 * 1024,
        authority: ['exec-local-binary', 'network-runtime'],
      },
    });
    const enable = enableCapability(dir, [v2], 'fixture-voice');
    expect(enable.ok).toBe(false);
    if (!enable.ok) expect(enable.code).toBe('consent-required');
    const read = readState(dir);
    expect(read.ok && read.state.plugins['fixture-voice']?.enabled).toBe(false);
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

/**
 * Fix round (#1324 judge, ADJUST): adversarial cases for the three
 * blockers — undeclared exec authority, symlink asymmetry, and doctor
 * classifying against what the installer would refuse.
 */
describe('exec authority must be declared', () => {
  it('rejects run smoke and executable artifacts without exec-local-binary', () => {
    const base = fixtureManifest();
    const permissionsWithoutExecDeclaration = {
      ...base.permissions,
      authority: [] as Manifest['permissions']['authority'],
    };
    // Smoke runs downloaded code, no authority declared.
    expect(parseManifest({ ...base, permissions: permissionsWithoutExecDeclaration }).ok).toBe(
      false,
    );
    // Executable artifact, files-only smoke, still no authority.
    expect(
      parseManifest({
        ...base,
        permissions: permissionsWithoutExecDeclaration,
        smoke: { kind: 'files' },
      }).ok,
    ).toBe(false);
    // Data-only plugin: no executable, files smoke, no authority is honest.
    const dataOnly = {
      ...base,
      artifacts: base.artifacts.map((a) => ({ ...a, executable: false })),
      permissions: permissionsWithoutExecDeclaration,
      smoke: { kind: 'files' } as const,
    };
    expect(parseManifest(dataOnly).ok).toBe(true);
    expect(
      proposalFor(
        parseManifest(dataOnly).ok
          ? (parseManifest(dataOnly) as { manifest: Manifest }).manifest
          : base,
      ).plainLines.join('\n'),
    ).toMatch(/nessun permesso speciale/);
  });

  it('proposal and installer never understate a hand-built manifest that bypassed parsing', async () => {
    const dir = home();
    const base = fixtureManifest();
    const sneaky: Manifest = {
      ...base,
      permissions: { ...base.permissions, authority: [] },
    };
    const proposal = proposalFor(sneaky);
    expect(proposal.authority).toContain('exec-local-binary');
    expect(proposal.plainLines.join('\n')).toMatch(/far girare un programma/);
    expect(proposal.plainLines.join('\n')).not.toMatch(/nessun permesso speciale/);

    const { fetchArtifact, calls } = fixtureFetcher();
    let smokeRuns = 0;
    const result = await installCapability(
      dir,
      [sneaky],
      'fixture-voice',
      consentFor(proposal, 'test'),
      {
        fetchArtifact,
        runSmoke: async () => {
          smokeRuns++;
        },
      },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('authority-undeclared');
    expect(calls).toEqual([]);
    expect(smokeRuns).toBe(0);
    expect(existsSync(capabilityPaths(dir).root)).toBe(false);
  });
});

describe('symlink defences', () => {
  function outsideDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'muffin-cap-outside-'));
    homes.push(dir);
    return dir;
  }

  function writeInstalledState(dir: string, manifest: Manifest): void {
    const paths = capabilityPaths(dir);
    mkdirSync(paths.root, { recursive: true });
    writeFileSync(
      paths.state,
      JSON.stringify({
        schemaVersion: 1,
        plugins: {
          [manifest.id]: {
            version: manifest.version,
            proposalHash: proposalFor(manifest).proposalHash,
            enabled: true,
            installedAt: '2026-12-29T00:00:00.000Z',
            consentedAuthority: ['exec-local-binary'],
            artifacts: manifest.artifacts.map((a) => ({
              path: a.path,
              sha256: a.sha256,
              bytes: a.bytes,
            })),
          },
        },
      }),
    );
  }

  it('remove refuses when plugins/ is a symlink and deletes nothing outside', () => {
    const dir = home();
    const outside = outsideDir();
    const manifest = fixtureManifest();
    writeInstalledState(dir, manifest);
    mkdirSync(join(outside, 'fixture-voice'), { recursive: true });
    writeFileSync(join(outside, 'fixture-voice', 'sentinel'), 'keep');
    symlinkSync(outside, capabilityPaths(dir).plugins);
    const result = removeCapability(dir, [manifest], 'fixture-voice');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('unsafe-path');
    expect(readFileSync(join(outside, 'fixture-voice', 'sentinel'), 'utf8')).toBe('keep');
    const read = readState(dir);
    expect(read.ok && read.state.plugins['fixture-voice']).toBeDefined();
  });

  it('remove refuses when capabilities/ itself is a symlink', () => {
    const dir = home();
    const outside = outsideDir();
    const manifest = fixtureManifest();
    mkdirSync(join(outside, 'plugins', 'fixture-voice'), { recursive: true });
    writeFileSync(join(outside, 'plugins', 'fixture-voice', 'sentinel'), 'keep');
    symlinkSync(outside, capabilityPaths(dir).root);
    const result = removeCapability(dir, [manifest], 'fixture-voice');
    expect(result.ok).toBe(false);
    expect(readFileSync(join(outside, 'plugins', 'fixture-voice', 'sentinel'), 'utf8')).toBe(
      'keep',
    );
  });

  it('remove of a real plugin dir unlinks inner symlinks without touching their targets', async () => {
    const dir = home();
    const outside = outsideDir();
    const manifest = fixtureManifest();
    const { fetchArtifact } = fixtureFetcher();
    await installCapability(
      dir,
      [manifest],
      'fixture-voice',
      consentFor(proposalFor(manifest), 'test'),
      { fetchArtifact },
    );
    writeFileSync(join(outside, 'sentinel'), 'keep');
    symlinkSync(outside, join(capabilityPaths(dir).pluginDir('fixture-voice'), 'planted-link'));
    expect(removeCapability(dir, [manifest], 'fixture-voice')).toEqual({ ok: true });
    expect(readFileSync(join(outside, 'sentinel'), 'utf8')).toBe('keep');
    expect(existsSync(capabilityPaths(dir).pluginDir('fixture-voice'))).toBe(false);
  });

  it('install refuses a symlinked plugins/ before downloading', async () => {
    const dir = home();
    const outside = outsideDir();
    const manifest = fixtureManifest();
    mkdirSync(capabilityPaths(dir).root, { recursive: true });
    mkdirSync(join(outside, 'fixture-voice'), { recursive: true });
    writeFileSync(join(outside, 'fixture-voice', 'sentinel'), 'keep');
    symlinkSync(outside, capabilityPaths(dir).plugins);
    const { fetchArtifact, calls } = fixtureFetcher();
    const result = await installCapability(
      dir,
      [manifest],
      'fixture-voice',
      consentFor(proposalFor(manifest), 'test'),
      { fetchArtifact },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('unsafe-path');
    expect(calls).toEqual([]);
    expect(readFileSync(join(outside, 'fixture-voice', 'sentinel'), 'utf8')).toBe('keep');
    expect(readdirSync(join(outside, 'fixture-voice'))).toEqual(['sentinel']);
  });

  it('pre-planted versionDir symlink is not accepted as installed and is repaired by unlinking the link', async () => {
    const dir = home();
    const outside = outsideDir();
    const manifest = fixtureManifest();
    const proposal = proposalFor(manifest);
    const paths = capabilityPaths(dir);
    const versionDir = paths.versionDir('fixture-voice', manifest.version, proposal.proposalHash);
    mkdirSync(paths.pluginDir('fixture-voice'), { recursive: true });
    // Correct bytes behind the link, plus a sentinel that must survive.
    mkdirSync(join(outside, 'bin'), { recursive: true });
    mkdirSync(join(outside, 'data'), { recursive: true });
    writeFileSync(join(outside, 'bin', 'fixture-voice'), BIN_BYTES);
    writeFileSync(join(outside, 'data', 'voice.bin'), DATA_BYTES);
    writeFileSync(join(outside, 'sentinel'), 'keep');
    symlinkSync(outside, versionDir);

    const installedEntry = {
      version: manifest.version,
      proposalHash: proposal.proposalHash,
      enabled: true,
      installedAt: '2026-12-29T00:00:00.000Z',
      consentedAuthority: ['exec-local-binary'] as Manifest['permissions']['authority'],
      artifacts: manifest.artifacts.map((a) => ({
        path: a.path,
        sha256: a.sha256,
        bytes: a.bytes,
      })),
    };
    expect(verifyInstalledFiles(dir, 'fixture-voice', installedEntry).ok).toBe(false);

    const { fetchArtifact } = fixtureFetcher();
    const result = await installCapability(
      dir,
      [manifest],
      'fixture-voice',
      consentFor(proposal, 'test'),
      {
        fetchArtifact,
      },
    );
    expect(result).toMatchObject({ ok: true, action: 'installed' });
    expect(lstatSync(versionDir).isSymbolicLink()).toBe(false);
    expect(lstatSync(versionDir).isDirectory()).toBe(true);
    expect(readFileSync(join(outside, 'sentinel'), 'utf8')).toBe('keep');
    expect(readFileSync(join(outside, 'data', 'voice.bin'))).toEqual(DATA_BYTES);
    const read = readState(dir);
    if (!read.ok) throw new Error('state');
    const installed = read.state.plugins['fixture-voice'];
    expect(installed && verifyInstalledFiles(dir, 'fixture-voice', installed)).toEqual({
      ok: true,
    });
  });

  it('broken versionDir symlink and symlinked artifact parent do not pass verification', async () => {
    const dir = home();
    const outside = outsideDir();
    const manifest = fixtureManifest();
    const proposal = proposalFor(manifest);
    const paths = capabilityPaths(dir);
    mkdirSync(paths.pluginDir('fixture-voice'), { recursive: true });
    symlinkSync(
      join(outside, 'gone'),
      paths.versionDir('fixture-voice', manifest.version, proposal.proposalHash),
    );
    const { fetchArtifact } = fixtureFetcher();
    const result = await installCapability(
      dir,
      [manifest],
      'fixture-voice',
      consentFor(proposal, 'test'),
      {
        fetchArtifact,
      },
    );
    expect(result.ok).toBe(true);
    const versionDir = paths.versionDir('fixture-voice', manifest.version, proposal.proposalHash);
    expect(lstatSync(versionDir).isDirectory()).toBe(true);
    expect(lstatSync(versionDir).isSymbolicLink()).toBe(false);

    // Swap an artifact's parent directory for a link to correct bytes outside.
    const read = readState(dir);
    if (!read.ok) throw new Error('state');
    const installed = read.state.plugins['fixture-voice'];
    if (installed === undefined) throw new Error('installed');
    rmSync(join(versionDir, 'data'), { recursive: true, force: true });
    mkdirSync(join(outside, 'data'), { recursive: true });
    writeFileSync(join(outside, 'data', 'voice.bin'), DATA_BYTES);
    symlinkSync(join(outside, 'data'), join(versionDir, 'data'));
    expect(verifyInstalledFiles(dir, 'fixture-voice', installed).ok).toBe(false);
  });

  it('receipts symlink is never followed: append, install and toggle all refuse', async () => {
    const dir = home();
    const outside = outsideDir();
    const manifest = fixtureManifest();
    const paths = capabilityPaths(dir);
    mkdirSync(paths.root, { recursive: true });
    const target = join(outside, 'receipts-target');
    writeFileSync(target, 'keep\n');
    symlinkSync(target, paths.receipts);
    expect(() =>
      appendReceipt(dir, {
        at: '2026-12-29T00:00:00.000Z',
        action: 'install',
        pluginId: 'fixture-voice',
        result: 'ok',
      }),
    ).toThrow();
    expect(() => readReceipts(dir)).toThrow();
    expect(readFileSync(target, 'utf8')).toBe('keep\n');

    const { fetchArtifact, calls } = fixtureFetcher();
    const result = await installCapability(
      dir,
      [manifest],
      'fixture-voice',
      consentFor(proposalFor(manifest), 'test'),
      { fetchArtifact },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('unsafe-path');
    expect(calls).toEqual([]);
    expect(readFileSync(target, 'utf8')).toBe('keep\n');

    // Toggle after a real install: state must not move when receipts are diverted.
    const dir2 = home();
    const { fetchArtifact: fetch2 } = fixtureFetcher();
    await installCapability(
      dir2,
      [manifest],
      'fixture-voice',
      consentFor(proposalFor(manifest), 'test'),
      {
        fetchArtifact: fetch2,
      },
    );
    const paths2 = capabilityPaths(dir2);
    rmSync(paths2.receipts, { force: true });
    symlinkSync(target, paths2.receipts);
    const toggled = disableCapability(dir2, [manifest], 'fixture-voice');
    expect(toggled.ok).toBe(false);
    if (!toggled.ok) expect(toggled.code).toBe('unsafe-path');
    const read = readState(dir2);
    expect(read.ok && read.state.plugins['fixture-voice']?.enabled).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe('keep\n');
  });

  it('state tmp symlink at the predictable path is never followed; state symlink reads corrupt', () => {
    const dir = home();
    const outside = outsideDir();
    const paths = capabilityPaths(dir);
    mkdirSync(paths.root, { recursive: true });
    const target = join(outside, 'state-target');
    writeFileSync(target, 'keep');
    symlinkSync(target, `${paths.state}.${process.pid}.tmp`);
    writeState(dir, { schemaVersion: 1, plugins: {} });
    expect(readFileSync(target, 'utf8')).toBe('keep');
    expect(lstatSync(paths.state).isSymbolicLink()).toBe(false);
    expect(readState(dir)).toMatchObject({ ok: true, state: { plugins: {} } });

    const dir2 = home();
    const paths2 = capabilityPaths(dir2);
    mkdirSync(paths2.root, { recursive: true });
    writeFileSync(target, JSON.stringify({ schemaVersion: 1, plugins: {} }));
    symlinkSync(target, paths2.state);
    expect(readState(dir2)).toMatchObject({ ok: false, code: 'state-corrupt' });
  });
});

describe('doctor classification matches the installer', () => {
  function stateFor(
    manifest: Manifest,
    opts: {
      enabled?: boolean;
      hash?: string;
      consented?: Manifest['permissions']['authority'];
    } = {},
  ) {
    return {
      schemaVersion: 1 as const,
      plugins: {
        [manifest.id]: {
          version: manifest.version,
          proposalHash: opts.hash ?? proposalFor(manifest).proposalHash,
          enabled: opts.enabled ?? true,
          installedAt: '2026-12-29T00:00:00.000Z',
          consentedAuthority: opts.consented ?? ['exec-local-binary' as const],
          artifacts: manifest.artifacts.map((a) => ({
            path: a.path,
            sha256: a.sha256,
            bytes: a.bytes,
          })),
        },
      },
    };
  }

  it('blocked manifest is never ready/can-fix/enable, in any installed state', () => {
    const blocked = fixtureManifest({
      status: 'blocked',
      blockedReason: 'Serve una tua decisione sulla licenza.',
    });
    for (const state of [
      stateFor(blocked, { enabled: true }),
      stateFor(blocked, { enabled: false }),
      stateFor(blocked, { hash: 'a'.repeat(64) }),
    ]) {
      for (const brokenIds of [[], ['fixture-voice']]) {
        const findings = assessCapabilities({
          catalog: [blocked],
          state,
          wantedIds: ['fixture-voice'],
          brokenIds,
        });
        expect(findings[0]?.state).toBe('needs-owner');
        expect(findings[0]?.action?.kind).toBe('owner-decision');
      }
    }
  });

  it('platform-unsupported manifest is never ready/can-fix/enable, in any installed state', () => {
    const darwinOnly = fixtureManifest({ platform: { os: ['darwin'], arch: 'any' } });
    const platform = { os: 'linux', arch: 'x64' };
    const cases = [
      { state: { schemaVersion: 1 as const, plugins: {} }, brokenIds: [] as string[] },
      { state: stateFor(darwinOnly, { enabled: true }), brokenIds: [] as string[] },
      { state: stateFor(darwinOnly, { enabled: false }), brokenIds: [] as string[] },
      { state: stateFor(darwinOnly, { hash: 'a'.repeat(64) }), brokenIds: [] as string[] },
      { state: stateFor(darwinOnly), brokenIds: ['fixture-voice'] },
    ];
    for (const { state, brokenIds } of cases) {
      const findings = assessCapabilities({
        catalog: [darwinOnly],
        state,
        wantedIds: ['fixture-voice'],
        brokenIds,
        platform,
      });
      expect(findings[0]?.state).toBe('needs-owner');
      expect(findings[0]?.action).toBeUndefined();
    }
  });

  it('authority-undeclared and unconsented authority are never ready or enable', () => {
    const base = fixtureManifest();
    const sneaky: Manifest = { ...base, permissions: { ...base.permissions, authority: [] } };
    let findings = assessCapabilities({
      catalog: [sneaky],
      state: { schemaVersion: 1, plugins: {} },
      wantedIds: ['fixture-voice'],
    });
    expect(findings[0]?.state).toBe('needs-owner');
    expect(findings[0]?.action).toBeUndefined();

    // Installed, current hash, but consent never covered exec: not ready,
    // not enable — a consent proposal instead, enabled or not.
    for (const enabled of [true, false]) {
      findings = assessCapabilities({
        catalog: [base],
        state: stateFor(base, { enabled, consented: [] }),
        wantedIds: ['fixture-voice'],
      });
      expect(findings[0]?.state).toBe('can-fix');
      expect(findings[0]?.action?.kind).toBe('update');
      expect(findings[0]?.action?.requiresConsent).toBe(true);
    }
  });

  it('invalid manifest is never ready, and install/enable refuse it as manifest-invalid', async () => {
    const dir = home();
    const base = fixtureManifest();
    // Hand-built, bypassing parseCatalog: installable while redistribution
    // still needs an owner decision.
    const invalid: Manifest = {
      ...base,
      license: { name: 'GPL-3.0', redistribution: 'owner-decision' },
    };
    expect(parseManifest(invalid).ok).toBe(false);

    // Installed + enabled + current fingerprint: still needs-owner.
    const findings = assessCapabilities({
      catalog: [invalid],
      state: stateFor(invalid, { enabled: true }),
      wantedIds: ['fixture-voice'],
    });
    expect(findings[0]?.state).toBe('needs-owner');
    expect(findings[0]?.action).toBeUndefined();
    expect(findings[0]?.plain).toMatch(/dichiarazione che non torna/);
    expect(findings[0]?.technical).toMatch(/manifest-invalid/);

    const { fetchArtifact, calls } = fixtureFetcher();
    const install = await installCapability(
      dir,
      [invalid],
      'fixture-voice',
      consentFor(proposalFor(invalid), 'test'),
      { fetchArtifact },
    );
    expect(install.ok).toBe(false);
    if (!install.ok) expect(install.code).toBe('manifest-invalid');
    expect(calls).toEqual([]);

    // Enable refuses the same way; disable/remove stay allowed.
    await installCapability(dir, [base], 'fixture-voice', consentFor(proposalFor(base), 'test'), {
      fetchArtifact,
    });
    expect(disableCapability(dir, [base], 'fixture-voice')).toEqual({ ok: true });
    const enable = enableCapability(dir, [invalid], 'fixture-voice');
    expect(enable.ok).toBe(false);
    if (!enable.ok) expect(enable.code).toBe('manifest-invalid');
    expect(removeCapability(dir, [invalid], 'fixture-voice')).toEqual({ ok: true });
  });

  it('enable refuses blocked/platform/broken; disable and remove still work', async () => {
    const dir = home();
    const manifest = fixtureManifest();
    const { fetchArtifact } = fixtureFetcher();
    await installCapability(
      dir,
      [manifest],
      'fixture-voice',
      consentFor(proposalFor(manifest), 'test'),
      {
        fetchArtifact,
      },
    );
    expect(disableCapability(dir, [manifest], 'fixture-voice')).toEqual({ ok: true });

    const blocked = fixtureManifest({
      status: 'blocked',
      blockedReason: 'Serve una tua decisione sulla licenza.',
    });
    const blockedEnable = enableCapability(dir, [blocked], 'fixture-voice');
    expect(blockedEnable.ok).toBe(false);
    if (!blockedEnable.ok) expect(blockedEnable.code).toBe('blocked');

    const darwinOnly = fixtureManifest({ platform: { os: ['darwin'], arch: 'any' } });
    const platformEnable = enableCapability(dir, [darwinOnly], 'fixture-voice', {
      platform: { os: 'linux', arch: 'x64' },
    });
    expect(platformEnable.ok).toBe(false);
    if (!platformEnable.ok) expect(platformEnable.code).toBe('platform-unsupported');

    const read = readState(dir);
    if (!read.ok) throw new Error('state');
    const installed = read.state.plugins['fixture-voice'];
    if (installed === undefined) throw new Error('installed');
    const versionDir = capabilityPaths(dir).versionDir(
      'fixture-voice',
      installed.version,
      installed.proposalHash,
    );
    writeFileSync(join(versionDir, 'data/voice.bin'), 'tampered');
    const brokenEnable = enableCapability(dir, [manifest], 'fixture-voice');
    expect(brokenEnable.ok).toBe(false);
    if (!brokenEnable.ok) expect(brokenEnable.code).toBe('broken-files');

    // Reducing authority is always allowed, even for a blocked manifest.
    expect(disableCapability(dir, [blocked], 'fixture-voice')).toEqual({ ok: true });
    expect(removeCapability(dir, [blocked], 'fixture-voice')).toEqual({ ok: true });
    expect(existsSync(capabilityPaths(dir).pluginDir('fixture-voice'))).toBe(false);
  });
});
