import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { seal } from '../../../core/rot/verify.js';
import { install, until } from '../harness.js';
import { linkedWorktrees } from '../linked-worktrees.js';
import { privateMessage, startFakeTelegram } from '../telegram.js';

it('keeps an explicitly selected linked worktree on the same owner Work across a restart', async ({
  onTestFinished,
}) => {
  const { worktree, alias, assertSharedUnchanged } = linkedWorktrees(onTestFinished);
  const owner = { id: 424242, name: 'Fixture owner' };
  const telegram = await startFakeTelegram();
  const inst = await install({
    compiled: true,
    env: { MUFFIN_EXEC_LOCAL: '', MUFFIN_WORKSPACE: '', MUFFIN_GATEWAY_TICK_MS: '200' },
    main: () => ({ text: 'Resoconto parziale della fixture.', finishReason: 'length' }),
  });
  onTestFinished(async () => {
    await inst.cleanup();
    await telegram.close();
  });
  const cli = async (...args: string[]) => {
    const r = await inst.muffin(args);
    expect(r.code, r.err).toBe(0);
  };
  await cli('progetto', 'aggiungi', alias, '--scrittura', '--nome', 'fixture');
  const fallback = 'the Telegram project fixture uses the green label';
  writeFileSync(join(worktree, 'CLAUDE.md'), `${fallback}\n`);
  await cli('model', 'embed', 'off');
  mkdirSync(join(inst.home, 'models'), { recursive: true });
  writeFileSync(join(inst.home, 'models', 'ggml-base.bin'), 'unused text-only fixture');
  const secret = await inst.muffin(['secret', 'set', 'telegram_token'], '123:fixture-only');
  expect(secret.code, secret.err).toBe(0);
  await cli(
    'surface',
    'enable',
    'telegram',
    '--api-base',
    telegram.url,
    '--owner',
    String(owner.id),
  );
  seal(inst.home, '1', new Date());

  const work = () =>
    inst.db(
      (db) =>
        db
          .prepare(
            "SELECT id, status, delivery, lease_index, input_text, project_selection FROM turns WHERE surface='telegram'",
          )
          .all() as {
          id: string;
          status: string;
          delivery: string;
          lease_index: number;
          input_text: string;
          project_selection: string;
        }[],
    );
  const send = (text: string) => telegram.deliver(privateMessage(owner, text));
  const messages = () => telegram.messages().filter((m) => m.chatId === owner.id);
  const count = (pattern: string) => messages().filter((m) => m.text.includes(pattern)).length;
  let gateway = await inst.gateway();
  const observed = async (label: string, check: () => boolean) => {
    try {
      await until(check, 8_000);
    } catch (cause) {
      const sent = messages();
      throw new Error(
        `${label}
Gateway:
${gateway.stderr()}
Work: ${JSON.stringify(work())}
Telegram: ${JSON.stringify(sent)}`,
        { cause },
      );
    }
  };
  await gateway.waitFor(/telegram: connesso/, 20_000);

  send('/progetto assente Descrivi la fixture.');
  await observed(
    'Unknown-project response',
    () => count('Il progetto scelto non è più disponibile') === 1,
  );
  expect(work()).toEqual([]);
  expect(inst.provider.main()).toHaveLength(0);

  const goal = 'Descrivi il lavoro da fare senza modificare file.';
  send(`/progetto fixture ${goal}`);
  await observed(
    'First Work and delivery',
    () => work()[0]?.status === 'continuable' && work()[0]?.delivery === 'sent',
  );
  await observed('First Work receipt', () => count('Progetto associato: fixture') === 1);
  expect(work()).toHaveLength(1);
  const [first] = work();
  if (first === undefined) throw new Error('Missing first Work');
  expect(first.input_text).toBe(goal);
  expect(first.lease_index).toBe(0);
  expect(JSON.parse(first.project_selection)).toMatchObject({
    id: 'fixture',
    path: worktree,
    version: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(
    messages()
      .map((m) => m.text)
      .join('\n'),
  ).toContain(worktree);
  expect(inst.provider.main()[0]?.transcript).not.toContain('/progetto fixture');
  expect(inst.provider.main()[0]?.transcript).not.toContain(worktree);

  await gateway.stop();
  gateway = await inst.gateway();
  await gateway.waitFor(/telegram: connesso/, 20_000);
  expect(work()).toEqual([first]);
  send('riprendi');
  await observed(
    'Resumed Work',
    () => work()[0]?.lease_index === 1 && work()[0]?.status === 'continuable',
  );
  await observed('Resumed Work receipt', () => count('Progetto associato: fixture') === 2);
  const calls = inst.provider.main().length;
  expect(inst.provider.main()[0]?.transcript).toContain('AGENTS.md or CLAUDE.md');
  expect(inst.provider.main()[0]?.transcript).not.toContain(fallback);
  expect(inst.provider.main().at(-1)?.transcript).not.toContain(fallback);
  expect(work()).toHaveLength(1);
  const [resumed] = work();
  if (resumed === undefined) throw new Error('Missing resumed Work');
  expect(resumed.id).toBe(first.id);
  expect(resumed.project_selection).toBe(first.project_selection);
  expect(inst.provider.main().every((request) => request.tools.length === 0)).toBe(true);

  const parked = `${worktree}-parked`;
  renameSync(worktree, parked);
  mkdirSync(worktree);
  writeFileSync(join(worktree, 'note.txt'), 'distinct directory at the old path');
  send('riprendi');
  await observed(
    'Moved root refusal',
    () => count('Il progetto scelto non è più disponibile') === 2,
  );
  expect(readFileSync(join(worktree, 'note.txt'), 'utf8')).toBe(
    'distinct directory at the old path',
  );
  rmSync(worktree, { recursive: true });
  renameSync(parked, worktree);
  await cli('progetto', 'revoca', 'fixture');
  telegram.guasta('sendMessage', 400, 'fixture definitive refusal');
  send('riprendi');
  await gateway.waitFor(/update \d+ fallito.*fixture definitive refusal/);
  await gateway.stop();
  gateway = await inst.gateway();
  await gateway.waitFor(/telegram: connesso/, 20_000);
  await observed(
    'Refusal retried after restart',
    () =>
      inst.db(
        (db) =>
          db
            .prepare(
              "SELECT count(*) AS count FROM telegram_delivery_parts WHERE turn_id LIKE 'project-reply:%' AND status='sent'",
            )
            .get() as { count: number },
      ).count === 3,
  );
  expect(work()).toEqual([resumed]);
  expect(inst.provider.main()).toHaveLength(calls);
  expect(inst.db((db) => db.prepare('SELECT capability FROM turn_tool_calls').all())).toEqual([]);
  expect(readFileSync(join(worktree, 'note.txt'), 'utf8')).toBe('fixture original\n');
  expect(readFileSync(join(worktree, 'CLAUDE.md'), 'utf8')).toBe(`${fallback}\n`);
  assertSharedUnchanged();
  await gateway.stop();
}, 90_000);
