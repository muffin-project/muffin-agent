import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FetchArtifact } from '../core/capabilities/installer.js';
import type { Manifest } from '../core/capabilities/manifest.js';
import { capabilityPaths, readState } from '../core/capabilities/store.js';
import { loadConfig, saveConfig } from '../core/config/config.js';
import { cmdCapability } from './capability.js';
import { formatReport, runDoctor } from './doctor.js';
import { runInit } from './init.js';

/**
 * L1 wiring (#1323 slice 1): the CLI surface and `muffin doctor` must reach
 * the capability core — a core that only its own tests call is the failure
 * pattern this repo keeps paying for. Removing the doctor findings or the
 * CLI dispatch turns these red.
 */

const homes: string[] = [];
function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'muffin-cap-cli-'));
  homes.push(dir);
  vi.stubEnv('XDG_CONFIG_HOME', join(dir, 'xdg'));
  runInit({ home: dir, apiKey: 'sk-never-called' });
  return dir;
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const BYTES = Buffer.from('fixture capability\n');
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
      path: 'data.bin',
      url: 'https://fixtures.example.test/data-1.0.0.bin',
      sha256: createHash('sha256').update(BYTES).digest('hex'),
      bytes: BYTES.byteLength,
    },
  ],
  permissions: { networkHosts: ['fixtures.example.test'], diskBytes: 4096, authority: [] },
  smoke: { kind: 'files' },
};
const fetchArtifact: FetchArtifact = async () =>
  (async function* () {
    yield BYTES;
  })();

describe('muffin capability', () => {
  it('install without --yes shows the proposal and downloads nothing; --yes installs', async () => {
    const dir = home();
    const lines: string[] = [];
    const deps = { out: (l: string) => lines.push(l), catalog: [manifest], fetchArtifact };

    expect(await cmdCapability(dir, ['install', 'fixture-voice'], deps)).toBe(0);
    expect(lines.join('\n')).toMatch(/Senza il tuo sì non scarico niente/);
    expect(existsSync(capabilityPaths(dir).root)).toBe(false);

    lines.length = 0;
    expect(await cmdCapability(dir, ['install', 'fixture-voice', '--yes'], deps)).toBe(0);
    expect(lines.join('\n')).toMatch(/installata e pronta/);
    const read = readState(dir);
    expect(read.ok && read.state.plugins['fixture-voice']?.enabled).toBe(true);

    lines.length = 0;
    expect(await cmdCapability(dir, ['status'], deps)).toBe(0);
    expect(lines.join('\n')).toContain('Pronto:');
    expect(lines.join('\n')).not.toMatch(/sha256|https?:\/\//);
  });

  it('installed and enabled but manifest blocked/invalid: list never says ready, status says Serve te', async () => {
    const dir = home();
    const lines: string[] = [];
    const healthy = { out: (l: string) => lines.push(l), catalog: [manifest], fetchArtifact };
    expect(await cmdCapability(dir, ['install', 'fixture-voice', '--yes'], healthy)).toBe(0);

    // Control: with the healthy manifest, list honestly says ready.
    lines.length = 0;
    expect(await cmdCapability(dir, ['list'], healthy)).toBe(0);
    expect(lines.join('\n')).toMatch(/pronta \(versione 1\.0\.0\)/);

    // The declaration then stops being installable — blocked, invalid, or
    // under-declaring exec — while state still says installed + enabled.
    // List must agree with status/doctor (Serve te), never «pronta».
    const variants: Manifest[] = [
      { ...manifest, status: 'blocked', blockedReason: 'Serve una tua decisione sulla licenza.' },
      { ...manifest, license: { name: 'GPL-3.0', redistribution: 'owner-decision' } },
      {
        ...manifest,
        artifacts: manifest.artifacts.map((a) => ({ ...a, executable: true })),
      },
    ];
    for (const variant of variants) {
      const deps = { out: (l: string) => lines.push(l), catalog: [variant], fetchArtifact };
      lines.length = 0;
      expect(await cmdCapability(dir, ['list'], deps)).toBe(0);
      const listed = lines.join('\n');
      expect(listed).not.toMatch(/pronta \(versione/);
      expect(listed).toMatch(/non è pronta: serve te/);

      lines.length = 0;
      expect(await cmdCapability(dir, ['status'], deps)).toBe(1);
      const status = lines.join('\n');
      expect(status).toContain('Serve te:');
      expect(status).not.toContain('Pronto:');
    }
  });

  it('installed but out of catalog: list shows it needs-owner, enable refuses, disable/remove work', async () => {
    const dir = home();
    const lines: string[] = [];
    const healthy = { out: (l: string) => lines.push(l), catalog: [manifest], fetchArtifact };
    expect(await cmdCapability(dir, ['install', 'fixture-voice', '--yes'], healthy)).toBe(0);

    // The catalog no longer knows it (removed/renamed upstream): list must
    // not hide it, status puts it under Serve te, and the owner is never
    // stuck with an enabled plugin they cannot turn off or remove.
    const orphan = { out: (l: string) => lines.push(l), catalog: [], fetchArtifact };
    lines.length = 0;
    expect(await cmdCapability(dir, ['list'], orphan)).toBe(0);
    const listed = lines.join('\n');
    expect(listed).toContain('fixture-voice');
    expect(listed).toMatch(/non è pronta: serve te/);
    expect(listed).not.toMatch(/pronta \(versione/);

    lines.length = 0;
    expect(await cmdCapability(dir, ['status'], orphan)).toBe(1);
    expect(lines.join('\n')).toContain('Serve te:');
    expect(lines.join('\n')).not.toContain('Pronto:');

    lines.length = 0;
    expect(await cmdCapability(dir, ['enable', 'fixture-voice'], orphan)).toBe(1);
    expect(lines.join('\n')).toMatch(/non è più nel catalogo: non la accendo/);

    lines.length = 0;
    expect(await cmdCapability(dir, ['disable', 'fixture-voice'], orphan)).toBe(0);
    expect(lines.join('\n')).toMatch(/è spenta/);
    expect(lines.join('\n')).toMatch(/non posso riaccenderla/);
    let read = readState(dir);
    expect(read.ok && read.state.plugins['fixture-voice']?.enabled).toBe(false);

    // Still cannot be enabled while out of catalog, and stays off.
    expect(await cmdCapability(dir, ['enable', 'fixture-voice'], orphan)).toBe(1);
    read = readState(dir);
    expect(read.ok && read.state.plugins['fixture-voice']?.enabled).toBe(false);

    lines.length = 0;
    expect(await cmdCapability(dir, ['remove', 'fixture-voice'], orphan)).toBe(0);
    expect(lines.join('\n')).toMatch(/è rimossa/);
    read = readState(dir);
    expect(read.ok && read.state.plugins['fixture-voice']).toBeUndefined();
    expect(existsSync(capabilityPaths(dir).pluginDir('fixture-voice'))).toBe(false);

    // Once gone, it is simply unknown again.
    expect(await cmdCapability(dir, ['disable', 'fixture-voice'], orphan)).toBe(1);
    expect(lines.join('\n')).toMatch(/Non conosco nessuna capacità/);
  });

  it('shipped catalog: list names the Piper decision, install refuses plainly', async () => {
    const dir = home();
    const lines: string[] = [];
    const deps = { out: (l: string) => lines.push(l) };
    expect(await cmdCapability(dir, ['list'], deps)).toBe(0);
    expect(lines.join('\n')).toMatch(/Voce locale/);
    expect(lines.join('\n')).toMatch(/serve una tua decisione/);
    lines.length = 0;
    expect(await cmdCapability(dir, ['install', 'piper-voice', '--yes'], deps)).toBe(1);
    expect(lines.join('\n')).toMatch(/decisione/);
    expect(existsSync(capabilityPaths(dir).root)).toBe(false);
  });
});

describe('doctor plain-words wiring', () => {
  it('voice out declared => needs-owner finding for Piper, rendered in parole semplici', async () => {
    const dir = home();
    const config = loadConfig(dir);
    saveConfig(
      {
        ...config,
        surfaces: { ...config.surfaces, enabled: ['cli', 'telegram'] },
        audio: { tts: { piperModel: join(dir, 'models', 'voce.onnx') } },
      },
      dir,
    );
    const report = await runDoctor(dir, {
      voce: { accettaAudio: async () => false, path: join(dir, 'vuota') },
    });
    const finding = report.findings?.find((f) => f.id === 'capability:piper-voice');
    expect(finding?.state).toBe('needs-owner');
    expect(finding?.action?.kind).toBe('owner-decision');
    const rendered = formatReport(report);
    expect(rendered).toContain('In parole semplici');
    expect(rendered).toContain('Serve te:');
    const check = report.checks.find((c) => c.name === 'capacità');
    expect(check?.level).toBe('warn');
    expect(check?.detail).toMatch(/decisione/);
  });

  it('nothing wanted, nothing installed => only the browser finding, no capability noise', async () => {
    const dir = home();
    const report = await runDoctor(dir);
    // The interactive-browser finding is always assessed (#1336); its
    // state depends on this machine's Chromium, ready only with proof.
    expect(report.findings?.map((f) => f.id)).toEqual(['browser:interactive']);
    expect(['ready', 'needs-owner']).toContain(report.findings?.[0]?.state);
    const check = report.checks.find((c) => c.name === 'capacità');
    expect(check?.level).toBe(report.findings?.[0]?.state === 'ready' ? 'ok' : 'warn');
  });
});
