import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { type SessionMessage, SessionStore } from '../../../core/session/store.js';
import { install } from '../harness.js';

it('starts trimmed history at a user request and dates a later day', async () => {
  const inst = await install({
    compiled: true,
    env: { TZ: 'UTC' },
    main: [{ text: 'first follow-up reply' }, { text: 'second follow-up reply' }],
  });
  try {
    const sessions = new SessionStore(inst.home);
    const owner = sessions.open('owner');
    const append = (
      role: SessionMessage['role'],
      content: string,
      tier: 0 | 2 | 3 = 0,
      createdAt = '2026-12-01T12:00:00.000Z',
    ) =>
      sessions.append(owner, {
        role,
        content,
        tier,
        surface: 'cli',
        createdAt,
      });

    for (let i = 0; i < 9; i++) {
      append('user', `earlier question ${i}`);
      append('assistant', `earlier reply ${i}`);
    }
    append('user', 'evicted question');
    append('assistant', 'first part of evicted answer', 3);
    append('assistant', 'unanchored answer fragment', 3);
    append('tool', 'raw tool payload', 3);
    append('assistant', 'last part of evicted answer', 3);
    append('user', 'first retained question');
    append('assistant', 'retained answer', 2);
    for (let i = 0; i < 8; i++) {
      append('user', `recent question ${i}`, 0, '2026-12-02T12:00:00.000Z');
      append('assistant', `recent reply ${i}`, 0, '2026-12-02T12:01:00.000Z');
    }
    append('user', 'recent request without an answer yet', 0, '2026-12-02T16:00:00.000Z');
    const originalHistory = readFileSync(owner.file, 'utf8');

    const result = await inst.muffin(['repl'], 'first follow-up\nsecond follow-up\n/exit\n');
    expect(result.code, result.err).toBe(0);
    const requests = inst.provider.main();
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.transcript).toContain('first retained question');
      expect(request.transcript).toContain('retained answer');
      expect(request.transcript).not.toContain('unanchored answer fragment');
      expect(request.transcript).not.toContain('last part of evicted answer');
      expect(request.transcript).not.toContain('raw tool payload');
      const date = '[Data della conversazione: 2 dicembre 2026.]';
      expect(request.transcript.split(date)).toHaveLength(2);
      expect(request.transcript.indexOf(date)).toBeLessThan(
        request.transcript.indexOf('recent question 0'),
      );
    }
    expect(readFileSync(owner.file, 'utf8').startsWith(originalHistory)).toBe(true);
    const taints = inst.db((db) =>
      db.prepare('SELECT taint FROM turns WHERE session_id = ? ORDER BY created_at').all('owner'),
    );
    expect(taints).toEqual([{ taint: 2 }, { taint: 2 }]);
  } finally {
    await inst.cleanup();
  }
}, 120_000);
