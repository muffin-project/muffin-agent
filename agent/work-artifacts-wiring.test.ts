import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { runInit } from '../cli/init.js';
import { paths } from '../core/config/config.js';
import { ProjectRegistry } from '../core/projects/registry.js';
import { toolContext } from './fixtures/tool-context.js';
import { runTurn } from './loop.js';
import type { ChatResult, Provider } from './providers/types.js';
import { buildRuntime } from './runtime.js';

const owner = { kind: 'owner', connector: 'cli', externalId: 'local' } as const;
const sessionId = 'artifact-fixture';
const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };

function scripted(...toolCalls: ChatResult['toolCalls'][]): Provider {
  return {
    kind: 'openai-compat',
    async chat() {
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
  const project = join(workspace, 'project');
  mkdirSync(project, { recursive: true });
  runInit({ home, apiKey: 'sk-never-called' });
  const configPath = paths(home).config;
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  config.embedder = { kind: 'ollama', enabled: false };
  writeFileSync(configPath, JSON.stringify(config));
  const projects = ProjectRegistry.forHome(home);
  const grant = projects.add({ path: project, name: 'fixture-project', access: 'write' });
  const projectSelection = projects.select(grant.id);
  if (projectSelection === undefined) throw new Error('Fixture project could not be selected');
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('Fixture network disabled'));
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
    runtime.close();
    runtime = undefined;

    writeFileSync(join(workspace, artifact), 'Later replacement');
    runtime = buildRuntime(home, workspace);
    const args = { scope: 'artifacts', work_id: source.turnId };
    const nextDeps = {
      ...runtime.deps,
      provider: scripted([{ id: 'list-receipts', name: 'sys_effects', args }]),
    };
    const current = await runTurn(nextDeps, {
      ...input,
      session: nextDeps.sessions.open(sessionId),
    });
    const ctx = toolContext({ turnId: current.turnId, sessionId });
    const receipt = runtime.deps.turns.recordedOutcomes(current.turnId).get('list-receipts');
    if (receipt === undefined) throw new Error('The live loop did not record the artifact listing');
    expect(receipt.isError).toBe(false);
    expect(receipt.tier).toBe(3);
    expect(receipt.content).toContain(artifact);
    expect(receipt.content).toContain(createHash('sha256').update(text).digest('hex'));
    expect(receipt.content).toContain(`${Buffer.byteLength(text)} bytes`);
    for (const hidden of [
      text,
      'Later replacement',
      root,
      'scratch.txt',
      'elsewhere.txt',
      secretPath,
    ]) {
      expect(receipt.content).not.toContain(hidden);
    }

    const otherDeps = { ...runtime.deps, provider: scripted() };
    const otherWork = await runTurn(otherDeps, {
      ...input,
      session: otherDeps.sessions.open('different-session'),
    });
    const projectWork = await runTurn(otherDeps, {
      ...input,
      session: otherDeps.sessions.open(sessionId),
      projectSelection,
    });
    const effects = runtime.deps.tools.find((tool) => tool.spec.name === 'sys_effects');
    if (effects === undefined) throw new Error('sys_effects is missing from the runtime');
    const otherPrincipal = toolContext({ ...ctx, principal: { ...owner, externalId: 'other' } });
    const otherSession = toolContext({ turnId: otherWork.turnId, sessionId: 'different-session' });
    const projectRequester = toolContext({ turnId: projectWork.turnId, sessionId });
    for (const requester of [otherPrincipal, otherSession, projectRequester]) {
      const result = await effects.handler(args, requester);
      expect(result.isError).toBe(true);
      expect(result.content).not.toContain(artifact);
    }
    const noReceipt = await effects.handler({ scope: 'artifacts' }, ctx);
    expect(noReceipt.content).not.toContain(artifact);
    const projectSource = await effects.handler({ ...args, work_id: projectWork.turnId }, ctx);
    expect(projectSource.isError).toBe(true);

    runtime.deps.turns.markUndone(source.turnId, ['declared']);
    const undone = await effects.handler(args, ctx);
    expect(undone.content).toBe('No visible Work artifact receipts.');
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    runtime?.close();
    fetch.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
