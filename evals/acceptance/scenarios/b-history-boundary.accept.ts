import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { type SessionMessage, SessionStore } from '../../../core/session/store.js';
import { install, until } from '../harness.js';

it('keeps complete retained turns when a fresh gateway resumes the checkpoint', async () => {
  const input = 'continue with the station notes';
  const laterInput = 'new session entry while the Work waits';
  const foreign = 'fixture note from a prior private binding';
  const inst = await install({
    compiled: true,
    env: { TZ: 'UTC', MUFFIN_GATEWAY_TICK_MS: '200' },
    main: [
      { tool: { name: 'wait', args: { seconds: 3600, why: 'waiting for the fixture' } } },
      { text: 'finished the station notes' },
    ],
  });
  try {
    const sessions = new SessionStore(inst.home);
    const session = sessions.open('owner');
    const append = (
      role: SessionMessage['role'],
      content: string,
      row: Partial<SessionMessage> = {},
    ) =>
      sessions.append(session, {
        role,
        content,
        surface: 'cli',
        createdAt: '2026-12-02T12:00:00.000Z',
        tier: 0,
        ...row,
      });
    for (let i = 0; i < 9; i++) {
      append('user', `evicted request ${i}`);
      append('assistant', `evicted reply ${i}`);
    }
    append('user', 'request outside the nominal window');
    append('assistant', 'initial reply outside the nominal window');
    append('assistant', 'orphaned interim reply', { tier: 3 });
    append('tool', 'raw tool payload from the transcript', { tier: 3 });
    append('assistant', 'orphaned final reply', { tier: 3 });
    append('user', foreign, { traceId: 'old-binding', privateHistoryScope: 'telegram:4242' });
    append('assistant', 'reply from a prior private binding', { traceId: 'old-binding' });

    const retained: Array<[SessionMessage['role'], string]> = [
      ['user', 'first retained request'],
      ['assistant', 'retained interim reply'],
      ['assistant', 'retained final reply'],
    ];
    for (let i = 0; i < 8; i++) {
      retained.push(['user', `retained request ${i}`], ['assistant', `retained reply ${i}`]);
    }
    for (const [role, content] of retained) append(role, content);
    const original = readFileSync(session.file);

    const first = await inst.muffin(['run', '--session', 'owner', '--timeout', '40', input]);
    expect(first.code, first.err).toBe(6);
    const turn = () =>
      inst.db(
        (db) =>
          db
            .prepare(
              'SELECT id, status, turn_outcome, taint, messages FROM turns WHERE input_text = ?',
            )
            .get(input) as
            | {
                id: string;
                status: string;
                turn_outcome: string | null;
                taint: number;
                messages: string;
              }
            | undefined,
      );
    const paused = turn();
    expect(paused).toMatchObject({ status: 'waiting', turn_outcome: null, taint: 3 });
    if (paused === undefined) throw new Error('missing suspended Work');

    // New transcript rows cannot affect the context already saved for this Work.
    append('user', laterInput);
    const beforeResume = readFileSync(session.file);
    const db = new Database(join(inst.home, 'muffin.db'));
    try {
      // Make the isolated fixture's timer due without imposing a one-hour wait.
      db.prepare('UPDATE turns SET wake_at = ? WHERE id = ? AND status = ?').run(
        new Date(Date.now() - 1000).toISOString(),
        paused.id,
        'waiting',
      );
    } finally {
      db.close();
    }
    const gw = await inst.gateway();
    try {
      await until(() => turn()?.status === 'done', 30_000);
    } finally {
      await gw.stop();
    }

    const finished = turn();
    expect(finished).toMatchObject({
      id: paused.id,
      status: 'done',
      turn_outcome: 'answered',
      taint: 3,
    });
    expect(finished?.messages.startsWith(paused.messages.slice(0, -1))).toBe(true);
    const requests = inst.provider.main();
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      const messages = request.messages.flatMap(({ role, content }) =>
        typeof content === 'string' ? [[role, content]] : [],
      );
      const start = messages.findIndex(([, content]) => content === retained[0]?.[1]);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(messages.slice(start, start + retained.length)).toEqual(retained);
      for (const absent of [
        'request outside the nominal window',
        'orphaned interim reply',
        'orphaned final reply',
        'raw tool payload from the transcript',
        foreign,
        laterInput,
      ]) {
        expect(request.transcript).not.toContain(absent);
      }
    }
    expect(requests[1]?.messages.some(({ role }) => role === 'tool')).toBe(true);
    const after = readFileSync(session.file);
    expect(after.subarray(0, original.length)).toEqual(original);
    expect(after.subarray(0, beforeResume.length)).toEqual(beforeResume);
  } finally {
    await inst.cleanup();
  }
}, 120_000);
