import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { install, until } from '../harness.js';
import { privateMessage, startFakeTelegram } from '../telegram.js';

it('keeps private conversation replies in the conversation and resumes the same Work', async () => {
  const owner = { id: 4242 };
  const nextOwner = { id: 4343 };
  const detail = 'the fixture uses a lavender folder Z671';
  const task = `Prepare the index: ${detail}`;
  const status = 'A che punto sei?';
  const groupQuestion = 'Stato nel gruppo?';
  const nextQuestion = 'Stato della nuova chat?';
  const reply = `L'indice è in pausa: ${detail}.`;
  const finished = 'Indice completato.';
  let resume = false;
  const telegram = await startFakeTelegram();
  const inst = await install({
    compiled: true,
    main: ({ messages }) => {
      const current = JSON.stringify(messages.at(-1)?.content ?? '');
      if (current.includes(status)) return { text: reply };
      if (current.includes(groupQuestion)) return { text: 'Gruppo verificato.' };
      if (current.includes(nextQuestion)) return { text: 'Nuova chat verificata.' };
      return resume ? { text: finished } : {};
    },
    env: { MUFFIN_GATEWAY_TICK_MS: '200' },
  });
  let gateway: Awaited<ReturnType<typeof inst.gateway>> | undefined;
  try {
    const token = await inst.muffin(['secret', 'set', 'telegram_token'], '123456:fixture-only');
    expect(token.code, token.err).toBe(0);
    const pair = async (id: number) => {
      const result = await inst.muffin([
        'surface',
        'enable',
        'telegram',
        '--api-base',
        telegram.url,
        '--owner',
        String(id),
      ]);
      expect(result.code, result.err).toBe(0);
    };
    const start = async () => {
      gateway = await inst.gateway();
      await gateway.waitFor(/telegram: connesso/, 20_000);
    };
    const send = (text: string) => telegram.deliver(privateMessage(owner, text));
    const saw = (text: string) => telegram.messages().some((m) => m.text.includes(text));
    const work = () =>
      inst.db(
        (db) =>
          db
            .prepare('SELECT id, status, lease_index, delivery FROM turns WHERE input_text = ?')
            .get(task) as
            | { id: string; status: string; lease_index: number; delivery: string }
            | undefined,
      );
    const matchingEpisodes = () =>
      inst.db((db) =>
        db
          .prepare('SELECT role FROM episodes WHERE tenant_id = ? AND content LIKE ? ORDER BY id')
          .all('host', `%${detail}%`)
          .map((row) => (row as { role: string }).role),
      );
    const transcript = join(inst.home, 'sessions', 'owner.jsonl');

    await pair(owner.id);
    await start();
    send(task);
    await until(() => work()?.status === 'continuable' && work()?.delivery === 'sent', 30_000);
    const paused = work();
    if (paused === undefined) throw new Error('Missing fixture Work');
    const startBytes = readFileSync(transcript);
    await gateway?.stop();
    await start();

    send(status);
    await until(() => saw(reply), 30_000);
    const statusCall = inst.provider.main().at(-1);
    expect(statusCall?.transcript).toContain(detail);
    expect(statusCall?.transcript).toContain('in pausa.');
    expect(work()).toEqual(paused);
    expect(matchingEpisodes(), 'private conversation text remains outside shared memory').toEqual(
      [],
    );
    expect(readFileSync(transcript, 'utf8')).toContain(reply);

    resume = true;
    send('Riprendi');
    await until(() => saw(finished), 30_000);
    expect(work()).toMatchObject({
      id: paused.id,
      lease_index: paused.lease_index + 1,
      status: 'done',
    });

    telegram.deliver({
      message: {
        message_id: 9500,
        date: Math.floor(Date.now() / 1000),
        from: { id: owner.id, first_name: 'Fixture owner', is_bot: false },
        chat: { id: -100_504, type: 'supergroup', title: 'Fixture group' },
        text: `@muffin_test_bot ${groupQuestion}`,
      },
    });
    await until(() => saw('Gruppo verificato.'), 30_000);
    expect(inst.provider.main().at(-1)?.transcript).not.toContain(detail);

    await gateway?.stop();
    gateway = undefined;
    await pair(nextOwner.id);
    await start();
    telegram.deliver(privateMessage(nextOwner, nextQuestion));
    await until(() => saw('Nuova chat verificata.'), 30_000);
    expect(inst.provider.main().at(-1)?.transcript).not.toContain(detail);
    expect(matchingEpisodes()).toEqual([]);
    expect(readFileSync(transcript).subarray(0, startBytes.length)).toEqual(startBytes);
  } finally {
    await gateway?.stop();
    await inst.cleanup();
    await telegram.close();
  }
}, 150_000);
