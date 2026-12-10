import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { SessionStore } from '../../../core/session/store.js';
import { install } from '../harness.js';

it('projects a paused Work beside its request until that Work finishes', async () => {
  const request = 'Prepare the blue binder index';
  const sameSessionCheck = 'What happened to the prior request?';
  const separateSessionCheck = 'Give me a status in this separate session';
  const completedCheck = 'Check our earlier work again';
  let explicitGrant = false;
  const inst = await install({
    compiled: true,
    main: ({ transcript }) => {
      if (
        [sameSessionCheck, separateSessionCheck, completedCheck].some((text) =>
          transcript.includes(text),
        )
      ) {
        return { text: 'Status checked' };
      }
      return explicitGrant ? { text: 'The index is finished' } : {};
    },
  });
  try {
    const run = (session: string, text: string) =>
      inst.muffin(['run', '--session', session, '--timeout', '40', text]);
    const result = await run('owner', request);
    expect(result.code, result.err).toBe(7);
    const work = () =>
      inst.db(
        (db) =>
          db
            .prepare('SELECT * FROM turns WHERE session_id = ? AND input_text = ?')
            .get('owner', request) as
            | { id: string; status: string; continuable_reason: string }
            | undefined,
      );
    const paused = work();
    expect(paused).toMatchObject({ status: 'continuable' });
    if (paused === undefined) throw new Error('missing paused Work');
    expect(JSON.parse(paused.continuable_reason)).toMatchObject({ class: 'recovery_exhausted' });

    const sessions = new SessionStore(inst.home);
    const session = sessions.open('owner');
    const original = readFileSync(session.file);
    const opening = sessions
      .read(session)
      .find((row) => row.role === 'user' && row.traceId === paused.id);
    expect(opening).toMatchObject({ content: request, privateHistoryScope: 'local' });
    const notice = `[Esito del turno (${opening?.createdAt}): in pausa.]`;

    const followup = await run('owner', sameSessionCheck);
    expect(followup.code, followup.err).toBe(0);
    const ownerCall = inst.provider.main().at(-1);
    const index =
      ownerCall?.messages.findIndex(
        (message) => message.role === 'user' && message.content === request,
      ) ?? -1;
    expect(index).toBeGreaterThanOrEqual(0);
    expect(ownerCall?.messages[index + 1]).toMatchObject({ role: 'user', content: notice });
    expect(ownerCall?.transcript).not.toContain('recovery_exhausted');
    expect(work()).toEqual(paused);

    const separate = await run('fixture-separate', separateSessionCheck);
    expect(separate.code, separate.err).toBe(0);
    expect(inst.provider.main().at(-1)?.transcript).not.toContain(notice);
    expect(work()).toEqual(paused);

    explicitGrant = true;
    const resumed = await inst.muffin(['resume', paused.id]);
    expect(resumed.code, resumed.err).toBe(0);
    expect(work()).toMatchObject({ id: paused.id, status: 'done' });
    const completed = await run('owner', completedCheck);
    expect(completed.code, completed.err).toBe(0);
    const doneContext = inst.provider.main().at(-1)?.transcript;
    expect(doneContext).toContain(request);
    expect(doneContext).toContain('The index is finished');
    expect(doneContext).not.toContain(notice);
    expect(readFileSync(session.file).subarray(0, original.length)).toEqual(original);
    expect(readFileSync(session.file, 'utf8')).not.toContain(notice);
  } finally {
    await inst.cleanup();
  }
}, 120_000);
