import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { cmdEffects } from '../cli/effects.js';
import { runInit } from '../cli/init.js';
import { paths } from '../core/config/config.js';
import { ProjectRegistry } from '../core/projects/registry.js';
import { runTurn } from './loop.js';
import type { ChatCall, ChatResult, Provider } from './providers/types.js';
import { buildRuntime } from './runtime.js';

const owner = { kind: 'owner', connector: 'cli', externalId: 'local' } as const;
const sessionId = 'artifact-fixture';
const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };

function scripted(...toolCalls: ChatResult['toolCalls'][]): Provider & { seen: ChatCall[] } {
  const seen: ChatCall[] = [];
  return {
    kind: 'openai-compat',
    seen,
    async chat(call) {
      seen.push(call);
      const calls = toolCalls.shift();
      return calls === undefined
        ? { text: 'Done.', toolCalls: [], stopReason: 'end', usage, model: 'fixture' }
        : { text: null, toolCalls: calls, stopReason: 'tool_use', usage, model: 'fixture' };
    },
  };
}

it('records declared files for the same private Work origin across runtime restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'muffin-artifact-fixture-'));
  const home = join(root, '.muffin');
  const workspace = join(root, 'workspace');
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
  projects.add({ path: project, name: 'fixture-project', access: 'write' });
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('Fixture network disabled'));
  vi.stubEnv('MUFFIN_HOME', home);
  vi.stubEnv('MUFFIN_WORKSPACE', '');
  const render = (id: string, session: string, cwd = workspace) => {
    const currentDirectory = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const code = cmdEffects(['--artifacts', '--turn', id, '--session', session]);
      return { code, out: out.mock.calls.map(([data]) => data).join('') };
    } finally {
      out.mockRestore();
      err.mockRestore();
      currentDirectory.mockRestore();
    }
  };
  let runtime: ReturnType<typeof buildRuntime> | undefined;
  try {
    runtime = buildRuntime(home, workspace);
    const text = 'Contenuto fittizio, π.\n';
    const artifact = 'outputs/report.txt';
    const secretPath = 'sk-synthetic-000000000000000000.txt';
    const provider = scripted(
      [
        {
          id: 'declared',
          name: 'fs_write',
          args: { path: artifact, content: text, artifact: true },
        },
      ],
      [{ id: 'scratch', name: 'fs_write', args: { path: 'scratch.txt', content: 'scratch' } }],
      [
        {
          id: 'wrong-project',
          name: 'fs_write',
          args: { path: 'project/elsewhere.txt', content: text, artifact: true },
        },
      ],
      [
        {
          id: 'redacted',
          name: 'fs_write',
          args: { path: secretPath, content: text, artifact: true },
        },
      ],
    );
    const input = { principal: owner, tenant: 'host', surface: 'cli', text: 'Write a fixture.' };
    const deps = { ...runtime.deps, provider };
    const source = await runTurn(deps, {
      ...input,
      session: deps.sessions.open(sessionId),
      contentTaint: 3,
    });
    expect(readFileSync(join(workspace, artifact), 'utf8')).toBe(text);
    expect(existsSync(join(workspace, 'scratch.txt'))).toBe(true);
    expect(existsSync(join(project, 'elsewhere.txt'))).toBe(false);
    expect(existsSync(join(workspace, secretPath))).toBe(false);
    const digest = createHash('sha256').update(text).digest('hex');
    const receiptBytes = `${Buffer.byteLength(text)} bytes`;
    const output = runtime.deps.turns.recordedOutcomes(source.turnId).get('declared');
    expect(output?.content).toContain('File written and private receipt recorded.');
    const journal = runtime.deps.turns.effects({ turnId: source.turnId }).calls;
    expect(journal.find((call) => call.callId === 'declared')?.resource).toBeNull();
    expect(journal.find((call) => call.callId === 'scratch')?.resource).toContain('scratch.txt');

    const shared = JSON.stringify({
      session: deps.sessions.read(deps.sessions.open(sessionId)),
      checkpoint: deps.turns.get(source.turnId)?.providerLease.checkpoint,
      calls: provider.seen,
    });
    expect(shared).not.toContain(digest);
    expect(shared).not.toContain(receiptBytes);
    expect(shared).not.toContain('Work artifact receipt v1');
    runtime.close();
    runtime = undefined;

    writeFileSync(join(workspace, artifact), 'Later replacement');
    runtime = buildRuntime(home, workspace);
    const receipt = render(source.turnId, sessionId);
    expect(receipt.code).toBe(0);
    expect(receipt.out).toContain(artifact);
    expect(receipt.out).toContain(digest);
    expect(receipt.out).toContain(receiptBytes);
    expect(render(source.turnId, sessionId, configured)).toEqual({ code: 1, out: '' });
    for (const hidden of [
      text,
      'Later replacement',
      root,
      'scratch.txt',
      'elsewhere.txt',
      secretPath,
    ])
      expect(receipt.out).not.toContain(hidden);

    const report = [{ id: 'report-effects', name: 'sys_effects', args: { scope: 'today' } }];
    for (const origin of [
      { principal: owner, surface: 'cli' },
      { principal: { ...owner, connector: 'telegram', externalId: '123' }, surface: 'telegram' },
    ]) {
      const nextProvider = scripted(report);
      const nextDeps = { ...runtime.deps, provider: nextProvider };
      const next = await runTurn(nextDeps, {
        ...input,
        ...origin,
        session: nextDeps.sessions.open('other-work'),
      });
      const returned = nextDeps.turns.recordedOutcomes(next.turnId).get('report-effects');
      expect(returned?.isError).toBe(false);
      const projected = JSON.stringify({ returned, calls: nextProvider.seen });
      for (const field of [artifact, digest, receiptBytes]) expect(projected).not.toContain(field);
      expect(render(next.turnId, sessionId)).toEqual({ code: 1, out: '' });
    }
    expect(render(source.turnId, 'other-work')).toEqual({ code: 1, out: '' });

    runtime.deps.turns.markUndone(source.turnId, ['declared']);
    expect(render(source.turnId, sessionId)).toEqual({ code: 1, out: '' });
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    runtime?.close();
    fetch.mockRestore();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
