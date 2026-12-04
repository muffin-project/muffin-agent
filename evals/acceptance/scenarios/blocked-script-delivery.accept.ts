import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { install, until } from '../harness.js';

it('redelivers a blocked script refusal once through the compiled gateway', async () => {
  const inst = await install({
    compiled: true,
    main: [],
    env: { MUFFIN_EXEC_LOCAL: '', MUFFIN_GATEWAY_TICK_MS: '200' },
  });
  try {
    const marker = 'blocked-result.txt';
    const added = await inst.muffin([
      'jobs',
      'add',
      '--once',
      '--channel',
      'cli',
      '--script',
      `printf fixture > ${marker}`,
    ]);
    expect(added.code, added.err).toBe(0);

    // Use the compiled producer with a synthetic unavailable executor to
    // leave the exact persisted boundary before the first delivery.
    await promisify(execFile)(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import { buildRuntime } from './dist/agent/runtime.js';
      import { makeJobRunner } from './dist/agent/scheduler-run.js';
      import { JobFireStore } from './dist/core/scheduler/job-fires.js';
      import { JobStore } from './dist/core/scheduler/jobs.js';
      const [home, workspace] = process.argv.slice(1);
      const runtime = buildRuntime(home, workspace);
      try {
        const [job] = new JobStore(runtime.db).list();
        const result = await makeJobRunner(runtime.deps, new JobFireStore(runtime.db), null,
          { cwd: workspace })(job);
        if (result.stopped !== 'error') throw new Error('Expected an undelivered refusal');
      } finally {
        runtime.close();
      }
    `,
        inst.home,
        inst.workspace,
      ],
      {
        cwd: new URL('../../../', import.meta.url),
        env: { PATH: process.env.PATH, HOME: dirname(inst.home), XDG_CONFIG_HOME: inst.xdg },
        timeout: 15_000,
      },
    );
    const before = inst.db(
      (db) =>
        db.prepare('SELECT id, status, delivery FROM turns').get() as
          | { id: string; status: string; delivery: string }
          | undefined,
    );
    if (!before) throw new Error('Missing persisted script refusal');
    expect(before).toMatchObject({ status: 'done', delivery: 'pending' });

    const gateway = await inst.gateway();
    try {
      await gateway.waitFor(
        /⏰ (bloccato: isolamento non disponibile|Il turno ha concluso)/,
        15_000,
      );
      await until(
        () =>
          inst.db((db) =>
            db.prepare('SELECT last_run_at FROM jobs WHERE last_run_at IS NOT NULL').get(),
          ) !== undefined,
      );
    } finally {
      await gateway.stop();
    }
    expect(
      gateway
        .stdout()
        .split('\n')
        .filter((line) => line.startsWith('⏰ ')),
    ).toEqual(['⏰ bloccato: isolamento non disponibile']);
    expect(inst.provider.requests).toEqual([]);
    expect(existsSync(join(inst.workspace, marker))).toBe(false);
    expect(inst.db((db) => db.prepare('SELECT id, status, delivery FROM turns').all())).toEqual([
      { ...before, delivery: 'sent' },
    ]);
  } finally {
    await inst.cleanup();
  }
}, 45_000);
