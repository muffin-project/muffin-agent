import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, cpus, release, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { makeCheckpointer } from '../core/checkpoint/checkpointer.js';
import { CheckpointStore, DEFAULT_LIMITS } from '../core/checkpoint/shadow.js';

const cases = [
  { name: 'empty', files: 0, bytesPerFile: 0 },
  { name: 'many-files', files: 50_000, bytesPerFile: 1024 },
  { name: 'more-bytes', files: 256, bytesPerFile: 1024 * 1024 },
];
const repeats = 3;

function diskUsage(root: string) {
  const usage = { files: 0, fileBytes: 0, allocatedBytes: 0 };
  function visit(path: string) {
    const stats = lstatSync(path);
    usage.allocatedBytes += stats.blocks * 512;
    if (stats.isDirectory()) {
      for (const name of readdirSync(path)) visit(join(path, name));
    } else {
      usage.files += 1;
      usage.fileBytes += stats.size;
    }
  }
  if (existsSync(root)) visit(root);
  return usage;
}

function payload(seed: string, bytes: number) {
  return createHash('shake256', { outputLength: bytes }).update(seed).digest();
}

function git(args: string[]) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trimEnd();
}

async function runCase(trial: string, fixture: (typeof cases)[number], repeat: number) {
  const root = join(trial, 'workspace');
  mkdirSync(root, { recursive: true });
  const bucket = (i: number) => join(root, `bucket-${Math.floor(i / 250)}`);
  const file = (i: number) => join(bucket(i), `file-${i}.bin`);
  for (let i = 0; i < fixture.files; i += 1) {
    if (i % 250 === 0) mkdirSync(bucket(i));
    writeFileSync(file(i), payload(`${fixture.name}:${i}`, fixture.bytesPerFile));
  }
  const workspace = diskUsage(root);
  assert.equal(workspace.files, fixture.files);
  assert.equal(workspace.fileBytes, fixture.files * fixture.bytesPerFile);

  const store = new CheckpointStore(join(trial, 'checkpoints'), root);
  const checkpointer = makeCheckpointer(store);
  const capability = 'fs.edit';
  assert(checkpointer.covers(capability));
  let previous = diskUsage(store.dir);
  let previousSha: string | undefined;
  async function measure(phase: string, turnId: string, mayStartTurn: boolean, created: boolean) {
    const start = performance.now();
    const result = await checkpointer.before({ capability, turnId, callId: phase, mayStartTurn });
    const elapsedMs = performance.now() - start;
    assert(result.ok, result.ok ? undefined : `${result.reason}: ${result.detail}`);
    assert.equal(result.skipped.length, 0);
    assert.equal(result.created, created);
    assert.equal(result.sha !== previousSha, created);
    previousSha = result.sha;
    const tree = git([
      '--git-dir',
      join(store.dir, 'git'),
      'ls-tree',
      '-r',
      '--name-only',
      result.sha,
    ]);
    const treeFiles = tree ? tree.split('\n').length : 0;
    assert.equal(treeFiles, workspace.files);
    const shadow = diskUsage(store.dir);
    console.log(
      JSON.stringify({
        case: fixture.name,
        repeat,
        phase,
        elapsedMs,
        workspace,
        treeFiles,
        created: result.created,
        skippedFiles: result.skipped.length,
        shadow,
        deltaFileBytes: shadow.fileBytes - previous.fileBytes,
        deltaAllocatedBytes: shadow.allocatedBytes - previous.allocatedBytes,
      }),
    );
    previous = shadow;
  }

  await measure('first', 'first-turn', true, true);
  await measure('same-turn', 'first-turn', false, false);
  await measure('unchanged-next-turn', 'next-turn', true, false);
  if (fixture.files > 0) {
    writeFileSync(file(0), payload(`${fixture.name}:edited`, fixture.bytesPerFile));
    await measure('one-file-edited', 'edit-turn', true, true);
  }
}

const scratch = mkdtempSync(join(tmpdir(), 'muffin-checkpoint-cost-'));
try {
  const fs = statfsSync(scratch);
  console.log(
    JSON.stringify({
      revision: git(['rev-parse', 'HEAD']),
      measuredAtUtc: new Date().toISOString(),
      node: process.version,
      git: git(['--version']),
      platform: process.platform,
      kernel: release(),
      arch: process.arch,
      cpuModel: cpus()[0]?.model,
      availableParallelism: availableParallelism(),
      hostMemoryBytes: totalmem(),
      processMemoryLimitBytes: process.constrainedMemory() || null,
      fsTypeHex: `0x${fs.type.toString(16)}`,
      fsBlockBytes: fs.bsize,
      fsAvailableBytes: fs.bavail * fs.bsize,
      limits: DEFAULT_LIMITS,
      repeats,
      cases,
    }),
  );
  for (let repeat = 1; repeat <= repeats; repeat += 1) {
    for (const fixture of cases) {
      const trial = join(scratch, `${fixture.name}-${repeat}`);
      try {
        await runCase(trial, fixture, repeat);
      } finally {
        rmSync(trial, { recursive: true, force: true });
      }
      assert(!existsSync(trial));
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
  assert(!existsSync(scratch));
  console.log(JSON.stringify({ scratchRemoved: true }));
}
