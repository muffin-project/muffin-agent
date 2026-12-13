import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { cmdEffects } from '../cli/effects.js';
import { runInit } from '../cli/init.js';
import { paths } from '../core/config/config.js';
import { ProjectRegistry } from '../core/projects/registry.js';
import { compareBoundWorkArtifact } from '../core/turns/compare-work-artifact.js';
import { runTurn } from './loop.js';
import type { ChatCall, Provider } from './providers/types.js';
import { buildRuntime } from './runtime.js';

vi.mock('../core/turns/compare-work-artifact.js', { spy: true });

it('keeps a local receipt bound to its original Work and REPL workspace across restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'muffin-artifact-fixture-'));
  const home = join(root, '.muffin');
  const workspace = join(root, 'repl-workspace');
  const configured = join(root, 'configured-workspace');
  const project = join(workspace, 'project');
  mkdirSync(project, { recursive: true });
  mkdirSync(join(configured, 'outputs'), { recursive: true });
  writeFileSync(join(configured, 'outputs', 'report.txt'), 'Unrelated file with the same name.');
  runInit({ home, apiKey: 'sk-never-called' });
  const configPath = paths(home).config;
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  config.embedder = { kind: 'ollama', enabled: false };
  config.workspace = configured;
  writeFileSync(configPath, JSON.stringify(config));
  const projects = ProjectRegistry.forHome(home);
  const granted = projects.add({ path: project, name: 'fixture-project', access: 'write' });
  const projectSelection = projects.select(granted.id);
  if (projectSelection === undefined) throw new Error('Fixture project could not be selected');
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('Fixture network disabled'));
  vi.stubEnv('MUFFIN_HOME', home);
  vi.stubEnv('MUFFIN_WORKSPACE', '');
  const command = (id: string, session: string, file?: string, cwd = workspace) => {
    const currentDirectory = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const args = ['--artifacts', '--turn', id, '--session', session];
      if (file !== undefined) args.push('--record', file);
      return { code: cmdEffects(args), out: out.mock.calls.map(([data]) => data).join('') };
    } finally {
      out.mockRestore();
      err.mockRestore();
      currentDirectory.mockRestore();
    }
  };
  const seen: ChatCall[] = [];
  const provider: Provider = {
    kind: 'openai-compat',
    async chat(call) {
      seen.push(call);
      return {
        text: 'Ordinary synthetic reply.',
        toolCalls: [],
        stopReason: 'end',
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        model: 'fixture',
      };
    },
  };
  let runtime: ReturnType<typeof buildRuntime> | undefined;
  try {
    runtime = buildRuntime(home, workspace);
    const deps = { ...runtime.deps, provider };
    for (const name of ['fs_write', 'sys_effects']) {
      const tool = deps.tools.find(({ spec }) => spec.name === name);
      expect(tool).toBeDefined();
      expect(JSON.stringify(tool?.spec.inputSchema)).not.toContain('artifact');
    }
    const owner = { kind: 'owner', connector: 'cli', externalId: 'local' } as const;
    const input = {
      principal: owner,
      tenant: 'host',
      surface: 'cli',
      text: 'Finish synthetic Work.',
    };
    const session = 'receipt-fixture';
    const source = await runTurn(deps, { ...input, session: deps.sessions.open(session) });
    const projectWork = await runTurn(deps, {
      ...input,
      session: deps.sessions.open(session),
      projectSelection,
    });
    const otherSurface = await runTurn(deps, {
      ...input,
      principal: { ...owner, connector: 'telegram', externalId: '123' },
      surface: 'telegram',
      session: deps.sessions.open('fixture-other-surface'),
    });

    const artifact = 'outputs/report.txt';
    const body = 'Synthetic output, π.\n';
    const digest = createHash('sha256').update(body).digest('hex');
    mkdirSync(join(workspace, 'outputs'));
    writeFileSync(join(workspace, artifact), body);
    writeFileSync(join(project, 'report.txt'), body);
    const calls = seen.length;
    expect(command(source.turnId, session, artifact, configured)).toEqual({ code: 1, out: '' });
    expect(command(source.turnId, 'other-session', artifact)).toEqual({ code: 1, out: '' });
    expect(command(source.turnId, session, 'project/report.txt')).toEqual({ code: 1, out: '' });
    expect(command(projectWork.turnId, session, artifact)).toEqual({ code: 1, out: '' });
    expect(command(otherSurface.turnId, 'fixture-other-surface', artifact)).toEqual({
      code: 1,
      out: '',
    });
    expect(command(source.turnId, session, artifact)).toEqual({
      code: 0,
      out: 'Private Work receipt recorded.\n',
    });
    expect(seen).toHaveLength(calls);
    runtime.close();
    runtime = undefined;

    writeFileSync(join(workspace, artifact), 'Later replacement.');
    runtime = buildRuntime(home, workspace);
    const read = command(source.turnId, session);
    expect(read.code).toBe(0);
    expect(read.out).toContain(artifact);
    expect(read.out).toContain(digest);
    expect(read.out).toContain(`${Buffer.byteLength(body)} bytes`);
    expect(read.out).not.toContain(body);
    expect(read.out).not.toContain('Later replacement');
    writeFileSync(join(workspace, artifact), body);
    const backend = await vi.importActual<typeof import('../core/turns/compare-work-artifact.js')>(
      '../core/turns/compare-work-artifact.js',
    );
    const compare = vi.mocked(compareBoundWorkArtifact);
    compare.mockClear();
    compare.mockImplementationOnce((saved) =>
      // The real backend sees an identity that it cannot attest, without moving files.
      backend.compareBoundWorkArtifact({ ...saved, ino: '0' }),
    );
    const unavailable = command(source.turnId, session);
    expect(compare).toHaveBeenCalledOnce();
    expect(unavailable).toEqual({
      code: 0,
      out: `Private Work receipt (digest at recording time)\n"${artifact}" · ${Buffer.byteLength(body)} bytes · SHA-256 ${digest}\nCurrent workspace file could not be checked.\n`,
    });
    expect(command(source.turnId, session, undefined, configured)).toEqual({ code: 1, out: '' });
    expect(command(source.turnId, 'other-session')).toEqual({ code: 1, out: '' });
    const later = { ...runtime.deps, provider };
    await runTurn(later, { ...input, session: later.sessions.open('another-work') });
    const transcript = JSON.stringify(later.sessions.read(later.sessions.open(session)));
    const memory = runtime.db
      .prepare("SELECT content FROM episodes WHERE tenant_id = 'host'")
      .all();
    expect(JSON.stringify(memory)).toContain('Ordinary synthetic reply.');
    for (const field of [artifact, digest]) {
      expect(JSON.stringify(seen)).not.toContain(field);
      expect(transcript).not.toContain(field);
      expect(JSON.stringify(memory)).not.toContain(field);
    }
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    runtime?.close();
    fetch.mockRestore();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
