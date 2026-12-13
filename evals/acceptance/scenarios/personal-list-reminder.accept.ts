import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { seal } from '../../../core/rot/verify.js';
import { install, until } from '../harness.js';
import type { ScriptedReply } from '../provider.js';
import { callbackQuery, privateMessage, startFakeTelegram } from '../telegram.js';

const owner = { id: 424242 };
const items = ['Ritirare la cornice', 'Restituire il libro', 'Comprare carta'];
const at = '2030-03-04T12:00:00+01:00';
const due = new Date(at).toISOString();

it('recovers the personal list and delivers only the selected, uncancelled reminder across restarts', async () => {
  // Never call a hidden tool by guessing its name. Script the choice, then
  // check the real menu, tool evidence, persisted rows and outbound sends.
  const replies: ScriptedReply[] = [];
  const inst = await install({
    compiled: true,
    env: { TZ: 'Europe/Rome', MUFFIN_GATEWAY_TICK_MS: '250' },
    main(request) {
      const reply = replies.shift();
      if (!reply || (reply.tool && !request.tools.includes(reply.tool.name))) {
        return { text: 'Unavailable fixture action' };
      }
      return reply;
    },
  });
  const telegram = await startFakeTelegram();
  try {
    mkdirSync(join(inst.home, 'models'), { recursive: true });
    writeFileSync(join(inst.home, 'models', 'ggml-base.bin'), 'unused');
    expect((await inst.muffin(['secret', 'set', 'telegram_token'], '123:fixture-only')).code).toBe(
      0,
    );
    const enabled = await inst.muffin([
      'surface',
      'enable',
      'telegram',
      '--api-base',
      telegram.url,
      '--owner',
      String(owner.id),
    ]);
    expect(enabled.code, enabled.err).toBe(0);
    expect((await inst.muffin(['surface', 'default', 'telegram'])).code).toBe(0);
    seal(inst.home, '1', new Date());

    const clock = join(inst.workspace, 'clock.mjs');
    writeFileSync(
      clock,
      `
      import { mock } from 'node:test';
      mock.timers.enable({ apis: ['Date'], now: Date.parse(process.env.FIXTURE_NOW) });
    `,
    );
    async function start(now: string) {
      const child = await inst.gateway({
        NODE_OPTIONS: `--import=${pathToFileURL(clock).href}`,
        FIXTURE_NOW: now,
      });
      await child.waitFor(/telegram: connesso/, 15_000);
      return child;
    }
    const rows = () =>
      inst.db((db) => db.prepare('SELECT text, state, due_at FROM todos ORDER BY seq').all());
    const discover = (query: string) => ({
      tool: { name: 'capability_search', args: { query, max_results: 1 } },
    });
    const todo = (args: Record<string, unknown>) => ({ tool: { name: 'todo', args } });
    async function turn(
      text: string,
      choice: { step: number; item: string; allow: boolean } | null,
      ...steps: ScriptedReply[]
    ) {
      const before = telegram.sent().length;
      const offset = inst.provider.main().length;
      const end = `Fixture round ${offset}`;
      replies.push(...steps, { text: end });
      telegram.deliver(privateMessage(owner, text));
      if (choice) {
        const prefix = choice.allow ? 'ok:' : 'no:';
        const card = () =>
          telegram
            .sent()
            .slice(before)
            .find((c) => JSON.stringify(c.payload['reply_markup'] ?? {}).includes(prefix));
        await until(() => !!card() || telegram.messages().some((m) => m.text.includes(end)), 15000);
        const ask = card();
        if (!ask)
          throw new Error(
            `Expected confirmation before setting a reminder: ${JSON.stringify(rows())}`,
          );
        expect(rows()[choice.step - 1]).toMatchObject({ text: choice.item, due_at: null });
        const displayed = String(
          ask.payload['text'] ?? JSON.stringify(ask.payload['rich_message']),
        );
        expect(displayed).toContain(choice.item);
        expect(displayed).toContain(at);
        const keyboard = ask.payload['reply_markup'] as {
          inline_keyboard: { callback_data: string }[][];
        };
        const button = keyboard.inline_keyboard
          .flat()
          .find((b) => b.callback_data.startsWith(prefix));
        const messageId = ask.messageId ?? Number(ask.payload['message_id']);
        if (!button || !messageId) throw new Error('Approval button missing');
        await until(() =>
          inst.db((db) => !!db.prepare("select 1 from turns where status='waiting'").get()),
        );
        telegram.deliver(
          callbackQuery(owner, button.callback_data, {
            messageId,
            chatId: owner.id,
            text: displayed,
          }),
        );
      }
      // A resumed answer can edit its approval card in place.
      await until(
        () =>
          telegram
            .sent()
            .slice(before)
            .some(
              (c) =>
                ['sendMessage', 'editMessageText', 'editMessageRich'].includes(c.method) &&
                JSON.stringify(c.payload).includes(end),
            ),
        15_000,
      );
      const wire = inst.provider.main().slice(offset);
      expect(wire.at(-1)?.tools, String(wire.at(-1)?.messages.at(-1)?.content)).toContain('todo');
      expect(replies).toHaveLength(0);
      return wire.map((r) => r.messages.findLast((m) => m.role === 'tool')?.content);
    }

    const first = await start('2030-03-04T09:00:00Z');
    await turn(
      `Segna nella lista personale, senza avvisi: ${items.join(', ')}`,
      null,
      discover('lista personale'),
      todo({ action: 'plan', items }),
    );
    const plain = items.map((text) => ({ text, state: 'pending', due_at: null }));
    expect(rows()).toEqual(plain);
    await first.stop();

    const next = await start('2030-03-04T10:00:00Z');
    const results = await turn(
      'Ricordami la seconda voce oggi a mezzogiorno.',
      { step: 2, item: 'Restituire il libro', allow: true },
      discover('promemoria'),
      todo({ action: 'list' }),
      todo({ action: 'due', step: 2, at }),
    );
    expect(results.at(-2)).toContain('2. [pending] Restituire il libro');
    expect(results.at(-1)).toContain(due);
    // One owner request plus confirmation of the exact item and time.
    const fourth = 'Ritirare il pacco';
    const added = await turn(
      `Aggiungi ${fourth} e ricordami questa voce oggi alle 12.`,
      { step: 4, item: fourth, allow: true },
      todo({ action: 'plan', items: [...items, fourth] }),
      todo({ action: 'due', step: 4, at }),
    );
    expect(added.at(-1)).toContain(`4. [pending] ${fourth} (entro ${due})`);
    expect(rows()[3]).toMatchObject({ due_at: due });
    // Even an attempted tool call must not silently normalize an impossible day.
    const refused = await turn(
      'Sposta il quarto avviso al 30 febbraio 2031 a mezzogiorno.',
      null,
      todo({ action: 'due', step: 4, at: '2031-02-30T12:00:00+01:00' }),
    );
    expect(refused.at(-1)).toContain('non è un istante reale');
    expect(rows()[3]).toMatchObject({ due_at: due });
    await turn(
      'Togli solo il quarto avviso, lascia la voce.',
      null,
      todo({ action: 'due', step: 4, at: null }),
    );
    const expected = [
      plain[0],
      { ...plain[1], due_at: due },
      plain[2],
      { text: fourth, state: 'pending', due_at: null },
    ];
    expect(rows()).toEqual(expected);
    await next.stop();
    const reminders = () => telegram.messages().filter((m) => m.text.includes('Promemoria:'));
    expect(reminders()).toEqual([]);

    const check = await start('2030-03-04T10:30:00Z');
    const recovered = await turn(
      'Quali voci della mia lista hanno ancora un promemoria?',
      null,
      discover('one-time reminder'),
      todo({ action: 'list' }),
    );
    expect(recovered.at(-1)).toContain(`2. [pending] Restituire il libro (entro ${due})`);
    expect(recovered.at(-1)).toContain(`4. [pending] ${fourth}`);
    expect(recovered.at(-1)).not.toContain(`${fourth} (entro`);
    expect(rows()).toEqual(expected);
    await turn(
      'Mostra la terza voce senza impostare alcun avviso.',
      { step: 3, item: 'Comprare carta', allow: false },
      todo({ action: 'due', step: 3, at }),
    );
    expect(rows()).toEqual(expected);
    const decisions = inst.db((db) =>
      db
        .prepare(
          "SELECT decision FROM approvals WHERE capability='turn.todo' AND tool_call_id IS NOT NULL AND consumed_at IS NOT NULL ORDER BY rowid",
        )
        .pluck()
        .all(),
    );
    expect(decisions).toEqual(['allow', 'allow', 'deny']);
    await check.stop();

    const calls = inst.provider.main().length;
    const sent = telegram.messages().length;
    const last = await start('2030-03-04T11:01:00Z');
    await until(
      () =>
        inst.db(
          (db) =>
            !!db
              .prepare(
                "SELECT 1 FROM proactive_decisions WHERE source='commitments' AND reason='already_fired'",
              )
              .get(),
        ),
      15_000,
    );
    await last.stop();
    expect(inst.provider.main()).toHaveLength(calls);
    expect(telegram.messages().slice(sent)).toEqual([
      { chatId: owner.id, text: expect.stringContaining('Promemoria: Restituire il libro') },
    ]);
    expect(reminders()).toHaveLength(1);
    expect(rows()).toEqual(expected);
    expect(inst.db((db) => db.prepare('SELECT count(*) FROM jobs').pluck().get())).toBe(0);
  } finally {
    await inst.cleanup();
    await telegram.close();
  }
}, 60_000);
