import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { expect, it } from 'vitest';
import { CheckpointStore, DEFAULT_LIMITS } from '../../../core/checkpoint/shadow.js';
import { paths } from '../../../core/config/config.js';
import { capability, withReason } from '../../../test-support/requires.js';
import { install } from '../harness.js';
import type { ScriptedReply } from '../provider.js';
import { HEADLESS_TURN_TIMEOUT_SECONDS, headlessTestTimeoutMs } from '../turn-budget.js';

const COVERED = 'covered.txt';
const EXCLUDED = 'excluded.bin';
const BEFORE = 'before\n';
const AFTER = 'after\n';
const OWNER_EDIT = 'owner edit after the checkpoint\n';
const STANDARD_MAC_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const EDIT_COVERED: ScriptedReply[] = [
  {
    tool: {
      name: 'capability_search',
      args: { query: 'edit one exact block of text inside a file', max_results: 1 },
    },
  },
  { tool: { name: 'fs_edit', args: { path: COVERED, oldText: 'before', newText: 'after' } } },
];

async function checkGatewayUndo(producer: 'editor' | 'shell'): Promise<void> {
  const tool = producer === 'shell' ? 'shell_run_write' : 'fs_edit';
  const modified = producer === 'shell' ? BEFORE + AFTER : AFTER;
  const main: ScriptedReply[] =
    producer === 'shell'
      ? [{ tool: { name: tool, args: { cwd: '.', command: "printf 'after\\n' >> covered.txt" } } }]
      : [...EDIT_COVERED];
  main.push({ text: 'Synthetic edit complete.' });

  const inst = await install({ compiled: true, env: { MUFFIN_EXEC_LOCAL: '' }, main });
  try {
    const covered = join(inst.workspace, COVERED);
    const excluded = join(inst.workspace, EXCLUDED);
    const oversized = Buffer.alloc(DEFAULT_LIMITS.maxFileBytes + 1, 65);
    writeFileSync(covered, BEFORE);
    writeFileSync(excluded, oversized);
    // Exercise Apple's shim in the gateway, even when CI itself uses Homebrew Git.
    const standardMac = producer === 'shell' && process.platform === 'darwin';
    const tmp = join(dirname(inst.home), 'gateway-tmp');
    if (standardMac) mkdirSync(tmp, { mode: 0o700 });
    const gatewayEnv = standardMac ? { PATH: STANDARD_MAC_PATH, TMPDIR: tmp } : undefined;
    const gateway = await inst.gateway(gatewayEnv);
    await gateway.waitFor(/muffin gateway/, 20_000);
    const run =
      producer === 'shell'
        ? await inst.muffin(['repl'], 'write the synthetic file\ns\n')
        : await inst.muffin([
            'run',
            '--timeout',
            String(HEADLESS_TURN_TIMEOUT_SECONDS),
            'edit the synthetic file',
          ]);
    expect(run.code, run.err).toBe(0);
    if (producer === 'shell') {
      expect(run.err + run.out).toContain('esecuzione: gateway (pid ');
      expect(run.err).toContain('Vuoi che esegua questo comando?');
      expect(run.err).toContain('comando: consentito');
    } else {
      expect(run.err).toContain('esecuzione sul gateway');
    }
    expect(readFileSync(covered, 'utf8')).toBe(modified);
    const effect = () =>
      inst.db(
        (db) =>
          db
            .prepare(
              `SELECT calls.turn_id AS id, calls.is_error AS error, calls.undone_at AS undoneAt, turns.status
           FROM turn_tool_calls AS calls JOIN turns ON turns.id = calls.turn_id
           WHERE calls.tool = ? AND turns.surface = 'cli'`,
            )
            .all(tool) as Array<{
            id: string;
            error: number;
            undoneAt: string | null;
            status: string;
          }>,
      );
    const effects = effect();
    expect(effects).toEqual([{ id: expect.any(String), error: 0, undoneAt: null, status: 'done' }]);
    const [turn] = effects;
    if (!turn) throw new Error('missing gateway effect');
    if (gatewayEnv !== undefined) {
      const approvals = inst.db((db) =>
        db
          .prepare('SELECT decision, decided_by, consumed_at FROM approvals WHERE turn_id = ?')
          .all(turn.id),
      );
      expect(approvals).toEqual([
        { decision: 'allow', decided_by: 'owner', consumed_at: expect.any(String) },
      ]);
      // Check the active selector after execution so this observation cannot warm its cache first.
      const lookup = {
        encoding: 'utf8',
        env: { ...process.env, ...gatewayEnv, HOME: dirname(inst.home) },
        timeout: 10_000,
      } as const;
      const shim = execFileSync('/usr/bin/which', ['git'], lookup).trim();
      expect(shim).toBe('/usr/bin/git');
      const selected = execFileSync('/usr/bin/xcrun', ['--find', 'git'], lookup).trim();
      expect(isAbsolute(selected)).toBe(true);
      expect(realpathSync(selected)).not.toBe(realpathSync(shim));
      console.info(
        `#1014: PATH=${gatewayEnv.PATH}; shim=${shim}; selected Git=${selected}; approved gateway effects=${effects.length}`,
      );
    }
    const undo = (...flags: string[]) => inst.muffin(['undo', turn.id, ...flags]);
    const catalog = () => inst.muffin(['undo']);
    const undoable = await catalog();
    expect(undoable.code, undoable.err).toBe(0);
    expect(undoable.out).toContain(turn.id);
    expect(undoable.out).toContain('workspace con checkpoint');

    writeFileSync(excluded, OWNER_EDIT);
    const preview = await undo();
    expect(preview.code).toBe(1);
    expect(readFileSync(covered, 'utf8')).toBe(modified);
    expect(readFileSync(excluded, 'utf8')).toBe(OWNER_EDIT);
    const refusal = await undo('--yes');
    expect({ code: refusal.code, preserved: existsSync(excluded) }, refusal.err).toEqual({
      code: 1,
      preserved: true,
    });
    for (const result of [preview, refusal]) {
      expect(result.err).toContain(`il ripristino toccherebbe il percorso escluso ${EXCLUDED}`);
    }
    expect(readFileSync(covered, 'utf8')).toBe(modified);
    expect(readFileSync(excluded, 'utf8')).toBe(OWNER_EDIT);
    expect(effect()).toEqual([turn]);
    expect((await catalog()).out).not.toContain(`annulla-${turn.id}`);

    writeFileSync(excluded, oversized);
    const ordinaryPreview = await undo();
    expect(ordinaryPreview.code).toBe(1);
    expect(ordinaryPreview.out).toContain(`ripristinato: ${COVERED}`);
    expect(readFileSync(covered, 'utf8')).toBe(modified);
    const restored = await undo('--yes');
    expect(restored.code, restored.err).toBe(0);
    expect(readFileSync(covered, 'utf8')).toBe(BEFORE);
    expect(readFileSync(excluded).equals(oversized)).toBe(true);
    expect(effect()[0]?.undoneAt).toEqual(expect.any(String));
    await gateway.stop();
  } finally {
    await inst.cleanup();
  }
}

it(
  'undo follows a real gateway editor checkpoint and preserves an excluded file',
  () => checkGatewayUndo('editor'),
  headlessTestTimeoutMs(1),
);

it(
  'undo reports the covered edit and leaves a nested repository outside shadow coverage',
  async () => {
    const inst = await install({
      compiled: true,
      env: { MUFFIN_EXEC_LOCAL: '' },
      main: [...EDIT_COVERED, { text: 'Synthetic edit complete.' }],
    });
    try {
      const nested = 'nested';
      const nestedRoot = join(inst.workspace, nested);
      const covered = join(inst.workspace, COVERED);
      const tracked = join(nestedRoot, 'tracked.txt');
      const untracked = join(nestedRoot, 'untracked.txt');
      const git = (cwd: string, ...args: string[]) =>
        execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
          cwd,
          encoding: 'utf8',
          env: {
            PATH: process.env.PATH,
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_AUTHOR_NAME: 'Fixture',
            GIT_AUTHOR_EMAIL: 'fixture@checkpoint.invalid',
            GIT_COMMITTER_NAME: 'Fixture',
            GIT_COMMITTER_EMAIL: 'fixture@checkpoint.invalid',
          },
        }).trimEnd();
      mkdirSync(nestedRoot);
      git(nestedRoot, 'init', '--quiet', '--template=');
      writeFileSync(tracked, 'synthetic committed content\n');
      git(nestedRoot, 'add', 'tracked.txt');
      git(nestedRoot, 'commit', '--quiet', '-m', 'Synthetic baseline');
      const head = git(nestedRoot, 'rev-parse', 'HEAD');
      writeFileSync(tracked, 'synthetic uncommitted content before the checkpoint\n');
      writeFileSync(covered, BEFORE);

      const gateway = await inst.gateway();
      await gateway.waitFor(/muffin gateway/, 20_000);
      const run = await inst.muffin([
        'run',
        '--timeout',
        String(HEADLESS_TURN_TIMEOUT_SECONDS),
        'edit the synthetic top-level file',
      ]);
      expect(run.code, run.err).toBe(0);
      expect(run.err).toContain('esecuzione sul gateway');
      expect(readFileSync(covered, 'utf8')).toBe(AFTER);

      const store = new CheckpointStore(paths(inst.home).checkpoints, inst.workspace);
      const [turn] = store.turns();
      expect(store.turns()).toHaveLength(1);
      if (!turn) throw new Error('missing gateway checkpoint');
      const manifest = JSON.parse(readFileSync(join(store.dir, 'manifest.json'), 'utf8')) as {
        turns: Record<string, { first: string; omitted: string[] }>;
      };
      const snapshot = manifest.turns[turn.turnId];
      if (!snapshot) throw new Error('missing gateway checkpoint in manifest');
      expect(snapshot.omitted).toContain(nested);
      const tree = git(
        inst.workspace,
        `--git-dir=${join(store.dir, 'git')}`,
        'ls-tree',
        '-r',
        snapshot.first,
      );
      expect(tree.split('\n')).toEqual([
        expect.stringMatching(/^100644 blob [a-f0-9]+\tcovered\.txt$/),
        `160000 commit ${head}\t${nested}`,
      ]);

      writeFileSync(tracked, OWNER_EDIT);
      writeFileSync(untracked, 'synthetic untracked file\n');
      const pending = git(nestedRoot, 'status', '--porcelain=v1');
      expect(pending).toBe(' M tracked.txt\n?? untracked.txt');

      const preview = await inst.muffin(['undo', turn.turnId]);
      expect(preview.code, preview.err).toBe(1);
      expect(preview.out).toContain(`ripristinato: ${COVERED}`);
      expect(preview.out + preview.err).not.toContain(nested);
      expect(readFileSync(covered, 'utf8')).toBe(AFTER);
      expect(readFileSync(tracked, 'utf8')).toBe(OWNER_EDIT);

      const undo = await inst.muffin(['undo', turn.turnId, '--yes']);
      expect(undo.code, undo.err).toBe(0);
      expect(undo.out).toContain(`ripristinato: ${COVERED}`);
      expect(undo.out + undo.err).not.toContain(nested);
      expect(readFileSync(covered, 'utf8')).toBe(BEFORE);
      expect(readFileSync(tracked, 'utf8')).toBe(OWNER_EDIT);
      expect(readFileSync(untracked, 'utf8')).toBe('synthetic untracked file\n');
      expect(git(nestedRoot, 'rev-parse', 'HEAD')).toBe(head);
      expect(git(nestedRoot, 'status', '--porcelain=v1')).toBe(pending);
      expect(store.has(`annulla-${turn.turnId}`)).toBe(true);
    } finally {
      await inst.cleanup();
    }
  },
  headlessTestTimeoutMs(1),
);

const nativeShell = capability('shell-boundary');
it.skipIf(!nativeShell.ok)(
  withReason(
    process.platform === 'darwin'
      ? '#1014: the compiled gateway runs one approved native shell write with standard macOS PATH and can undo it'
      : 'undo follows a checkpoint before an approved native shell write',
    nativeShell,
  ),
  () => checkGatewayUndo('shell'),
  headlessTestTimeoutMs(1),
);

it(
  'reads a genuine legacy checkpoint and refuses an ambiguous removal',
  async () => {
    const inst = await install({ compiled: true, main: [] });
    try {
      const fixture = JSON.parse(
        readFileSync(new URL('../fixtures/undo-legacy-checkpoint.json', import.meta.url), 'utf8'),
      ) as { turns: Record<string, { omitted?: string[] }>; bundle: string };
      const root = realpathSync(inst.workspace);
      const store = new CheckpointStore(paths(inst.home).checkpoints, root);
      const bundle = join(inst.home, 'synthetic-legacy.bundle');
      // Keep the writer's exact turns and objects. Only the workspace path is local.
      expect(fixture.turns.legacy).toBeDefined();
      expect(fixture.turns.legacy).not.toHaveProperty('omitted');
      mkdirSync(store.dir, { recursive: true });
      writeFileSync(bundle, Buffer.from(fixture.bundle, 'base64'));
      execFileSync('git', ['clone', '--mirror', bundle, join(store.dir, 'git')], {
        cwd: inst.workspace,
        stdio: 'pipe',
      });
      writeFileSync(
        join(store.dir, 'manifest.json'),
        JSON.stringify({ root, turns: fixture.turns }),
      );

      const covered = join(root, COVERED);
      const excluded = join(root, EXCLUDED);
      writeFileSync(covered, AFTER);
      writeFileSync(excluded, OWNER_EDIT);
      for (const flags of [[], ['--yes']]) {
        const result = await inst.muffin(['undo', 'legacy', ...flags]);
        expect(result.code, result.err).toBe(1);
        expect(result.err).toContain(
          'il checkpoint non documenta la copertura di un percorso da rimuovere',
        );
        expect(readFileSync(covered, 'utf8')).toBe(AFTER);
        expect(readFileSync(excluded, 'utf8')).toBe(OWNER_EDIT);
      }
      expect((await inst.muffin(['undo'])).out).not.toContain('annulla-legacy');

      // If the omitted path remains outside coverage, the known modification can be restored.
      const oversized = Buffer.alloc(DEFAULT_LIMITS.maxFileBytes + 1, 65);
      writeFileSync(excluded, oversized);
      const restored = await inst.muffin(['undo', 'legacy', '--yes']);
      expect(restored.code, restored.err).toBe(0);
      expect(readFileSync(covered, 'utf8')).toBe(BEFORE);
      expect(readFileSync(excluded).equals(oversized)).toBe(true);
    } finally {
      await inst.cleanup();
    }
  },
  headlessTestTimeoutMs(1),
);
