import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import DatabaseCtor from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildRuntime } from '../agent/runtime.js';
import { enqueueSoftwareUpdateSummary } from '../agent/software-update.js';
import { loadConfig, paths, saveConfig } from '../core/config/config.js';
import {
  markSoftwareUpdateActivated,
  prepareSoftwareUpdate,
  readSoftwareUpdateIntent,
  softwareUpdateTurnId,
} from '../core/gateway/software-update.js';
import { TurnStore } from '../core/turns/store.js';
import { cmdFallback } from './fallback.js';
import { runInit } from './init.js';
import { cmdModel } from './model.js';
import { channelOf, cmdStatus, type StatusReport } from './status.js';

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function freshHome(): string {
  const root = mkdtempSync(join(tmpdir(), 'muffin-status-'));
  roots.push(root);
  vi.stubEnv('XDG_CONFIG_HOME', join(root, 'xdg'));
  const home = join(root, 'home');
  runInit({ home, apiKey: 'sk-ant-fixture-never-called' });
  return home;
}

function status(home: string, argv: string[] = []): { code: number; lines: string[] } {
  const lines: string[] = [];
  const code = cmdStatus(home, argv, {
    out: (l) => lines.push(l),
    version: '0.0.0 (fixture)',
    channel: () => 'dev',
  });
  return { code, lines };
}

const row = (lines: string[], label: string) => lines.find((l) => l.startsWith(label));

describe('muffin status', () => {
  it('una casa nuova: poche righe leggibili, una per argomento, e il rimando a doctor', () => {
    const home = freshHome();
    const { code, lines } = status(home);
    expect(code).toBe(0);
    expect(row(lines, 'versione')).toContain('0.0.0 (fixture) · canale dev');
    expect(row(lines, 'gateway')).toContain('spento');
    expect(row(lines, 'modelli')).toMatch(/^modelli\s+1\. /);
    expect(row(lines, 'identità')).toContain('fondazione dal prodotto · nessun user.md');
    expect(row(lines, 'ricerca')).toContain('spenta');
    expect(row(lines, 'embedding')).toContain('ollama');
    expect(row(lines, 'memoria')).toBeDefined();
    expect(lines.at(-1)).toContain('muffin doctor');
    expect(lines.length).toBeLessThanOrEqual(15);
  });

  it('embedding spenti con `muffin model embed off` si leggono come spenti', async () => {
    const home = freshHome();
    expect(await cmdModel(home, ['embed', 'off'], { out: () => {} })).toBe(0);
    expect(row(status(home).lines, 'embedding')).toContain('spenti · ricerca testuale attiva');
  });

  it('la catena mostra tutti gli anelli in ordine, e quello senza credenziale lo dice', () => {
    const home = freshHome();
    expect(cmdFallback(home, ['add', 'xai', 'grok-4.7'], { out: () => {} })).toBe(0);
    expect(cmdFallback(home, ['add', 'openrouter', 'openrouter/free'], { out: () => {} })).toBe(0);
    const { lines } = status(home);
    const i = lines.findIndex((l) => l.startsWith('modelli'));
    expect(lines[i]).toContain('1. ');
    expect(lines[i + 1]?.trim()).toMatch(
      /^2\. .*grok-4\.7.*credenziale mancante → muffin auth login xai \(oppure muffin secret set xai_api_key\)/,
    );
    expect(lines[i + 2]?.trim()).toMatch(/^3\. .*openrouter\/free/);
  });

  it('identità: un patto riscritto resta attivo e richiede una scelta', () => {
    const home = freshHome();
    writeFileSync(
      join(paths(home).rot, 'identity.md'),
      '# Identità\n\nPatto scritto a mano (fixture).\n',
    );
    expect(row(status(home).lines, 'identità')).toContain('patto personalizzato conservato');
    writeFileSync(paths(home).user, 'Rispondi breve (fixture).\n');
    expect(row(status(home).lines, 'identità')).toMatch(/user\.md \(\d+\/1000 token\)/);
  });

  it('gateway fermato di proposito lo dice, con il comando per riaccenderlo', () => {
    const home = freshHome();
    writeFileSync(paths(home).gatewayStopped, '');
    expect(row(status(home).lines, 'gateway')).toContain('muffin gateway start');
  });

  it('--json dà lo stesso rapporto per uno script', () => {
    const home = freshHome();
    const { code, lines } = status(home, ['--json']);
    expect(code).toBe(0);
    const report = JSON.parse(lines.join('\n')) as StatusReport;
    expect(report.home).toBe(home);
    expect(Array.isArray(report.modelli)).toBe(true);
  });

  it('shows an activated update awaiting a private destination without writing or claiming delivery', async () => {
    const home = freshHome();
    const config = loadConfig(home);
    config.surfaces = { ...config.surfaces, default: 'cli', enabled: ['cli'] };
    saveConfig(config, home);
    const workspace = mkdtempSync(join(tmpdir(), 'muffin-status-update-workspace-'));
    roots.push(workspace);
    const runtime = buildRuntime(home, workspace);
    const previous = 'a'.repeat(40);
    const current = 'b'.repeat(40);
    const now = new Date('2026-12-02T15:00:00Z');
    try {
      prepareSoftwareUpdate(home, {
        previous,
        current,
        channel: 'dev',
        count: null,
        subjects: null,
      });
      expect(row(status(home).lines, 'aggiornamento')).toBeUndefined();
      const intent = readSoftwareUpdateIntent(home, previous, current);
      if (intent === null) throw new Error('test intent missing');
      const activated = markSoftwareUpdateActivated(home, intent, now);
      const path = join(home, 'software-updates', `${previous}-${current}.json`);
      const before = readFileSync(path);

      expect(row(status(home).lines, 'aggiornamento')).toContain(
        'build bbbbbbb avviata · avviso in attesa di consegna privata',
      );
      const report = JSON.parse(status(home, ['--json']).lines.join('\n')) as StatusReport;
      expect(report.aggiornamento).toEqual({
        sha: current,
        activatedAt: now.toISOString(),
        delivery: 'pending-private-delivery',
      });
      expect(readFileSync(path)).toEqual(before);

      config.surfaces = { ...config.surfaces, default: 'telegram', enabled: ['cli', 'telegram'] };
      saveConfig(config, home);
      expect(row(status(home).lines, 'aggiornamento')).toContain('in attesa di consegna privata');

      const id = softwareUpdateTurnId(activated);
      expect(runtime.deps.turns.get(id)).toBeNull();
      expect(
        await enqueueSoftwareUpdateSummary(activated, 'telegram', () => true, runtime.deps),
      ).toBe('queued');
      runtime.deps.turns.delivered(id, 'possibly_sent');
      expect(row(status(home).lines, 'aggiornamento')).toBeUndefined();
      expect(readFileSync(path)).toEqual(before);
    } finally {
      runtime.close();
    }
  });

  it('senza configurazione rimanda a init, exit 78, senza creare niente', () => {
    const root = mkdtempSync(join(tmpdir(), 'muffin-status-empty-'));
    roots.push(root);
    const writes = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(status(join(root, 'nessuna-home')).code).toBe(78);
      expect(String(writes.mock.calls[0]?.[0])).toContain('muffin init');
    } finally {
      writes.mockRestore();
    }
  });

  it('--json senza configurazione emette JSON strutturato e non testo libero su stderr', () => {
    const root = mkdtempSync(join(tmpdir(), 'muffin-status-empty-json-'));
    roots.push(root);
    const writes = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const { code, lines } = status(join(root, 'nessuna-home'), ['--json']);
      expect(code).toBe(78);
      const report = JSON.parse(lines.join('\n')) as {
        ok: boolean;
        error: string;
        hint: string;
      };
      expect(report.ok).toBe(false);
      expect(report.error).toBe('uninitialized');
      expect(report.hint).toBe('muffin init');
      expect(writes.mock.calls.map((c) => String(c[0])).join('')).not.toContain(
        'Muffin non è ancora configurato',
      );
    } finally {
      writes.mockRestore();
    }
  });

  it('un flag sconosciuto è un errore d’uso', () => {
    const writes = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(status(freshHome(), ['--bogus']).code).toBe(78);
    } finally {
      writes.mockRestore();
    }
  });
});

describe('channelOf', () => {
  const git = (ancestorOf: string | null) => (args: string[]) => {
    if (args[0] === 'worktree') return { status: 0, stdout: 'worktree /repo\n', stderr: '' };
    if (args[0] === 'log')
      return { status: 0, stdout: `${'a'.repeat(40)} 2026-11-26\n`, stderr: '' };
    if (args[0] === 'status') return { status: 0, stdout: '', stderr: '' };
    if (args[0] === 'merge-base') {
      return {
        status: ancestorOf !== null && args[3]?.endsWith(`/${ancestorOf}`) ? 0 : 1,
        stdout: '',
        stderr: '',
      };
    }
    return { status: 1, stdout: '', stderr: '' };
  };

  it('main quando la build è già su origin/main', () => {
    expect(channelOf('/repo/cli', git('main'))).toBe('main');
  });
  it('dev quando è solo su origin/dev', () => {
    expect(channelOf('/repo/cli', git('dev'))).toContain('dev (non ancora promosso su main)');
  });
  it('build locale quando non è su nessuno dei due', () => {
    expect(channelOf('/repo/cli', git(null))).toContain('build locale');
  });

  it('con del lavoro in corso aggiunge una riga «attività» che rimanda a /stato', () => {
    const home = freshHome();
    const db = new DatabaseCtor(paths(home).db);
    const turns = new TurnStore(db, () => new Date());
    turns.create(
      {
        id: 't1',
        principal: { kind: 'owner', connector: 'cli', externalId: 'local' },
        tenant: 'host',
        surface: 'cli',
        sessionId: 's',
        model: 'm',
        messages: [],
        taint: 0,
        counters: {
          iterations: 0,
          recoveriesUsed: 0,
          transportRetriesLeft: 2,
          truncationsUsed: 0,
          toolCallsMade: 0,
          nudgedForCompletion: false,
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          spentUsd: 0,
          resumes: 0,
          contextBuilt: false,
        },
      },
      1,
    );
    db.close();
    expect(row(status(home).lines, 'attività')).toContain('1 in corso → /stato');
  });
});
