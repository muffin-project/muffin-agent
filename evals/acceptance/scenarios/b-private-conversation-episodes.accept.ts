import { copyFileSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { migrate, SchemaAheadError, schemaVersionOf } from '../../../core/db/migrate.js';
import { TurnStore } from '../../../core/turns/store.js';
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

it.each([
  'upgrade historical Home',
  'archive via DM',
  'reply to A',
  'reply to A after re-pair',
  'generic within window',
  'generic after window',
] as const)(
  'characterizes Telegram continuation with two paused Work rows: %s',
  async (variant) => {
    const owner = { id: 4242 };
    const taskA = 'Prepare fixture index A';
    const taskB = 'Prepare fixture index B';
    const phrase = 'Riprendi da dove eravamo rimasti';
    const reply = 'Risposta sintetica ricevuta.';
    let answer = false;
    const telegram = await startFakeTelegram();
    const inst = await install({
      compiled: true,
      main: () => (answer ? { text: reply } : {}),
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
      await pair(owner.id);
      const start = async () => {
        const ready = await inst.gateway();
        await ready.waitFor(/telegram: connesso/, 20_000);
        return ready;
      };
      const rows = () =>
        inst.db(
          (db) =>
            db
              .prepare(
                'SELECT id, input_text, status, lease_index, delivery, updated_at, continuation_candidates FROM turns ORDER BY rowid',
              )
              .all() as {
              id: string;
              input_text: string;
              status: string;
              lease_index: number;
              delivery: string;
              updated_at: string;
              continuation_candidates: string | null;
            }[],
        );
      const toolCalls = () =>
        inst.db(
          (db) =>
            (db.prepare('SELECT COUNT(*) AS count FROM turn_tool_calls').get() as { count: number })
              .count,
        );
      const request = (text: string) => telegram.deliver(privateMessage(owner, text));
      const prepare = async (task: string) => {
        request(task);
        await until(
          () =>
            rows().some(
              (r) => r.input_text === task && r.status === 'continuable' && r.delivery === 'sent',
            ),
          30_000,
        );
        const row = rows().find((r) => r.input_text === task);
        if (!row) throw new Error('Missing paused fixture Work');
        return row;
      };

      gateway = await start();
      const a = await prepare(taskA);
      const invitation = telegram
        .sent()
        .find(
          (call) =>
            call.method === 'sendMessage' &&
            Number(call.payload.chat_id) === owner.id &&
            String(call.payload.text).includes(a.id.slice(0, 12)) &&
            String(call.payload.text).includes('scrivi "riprendi"'),
        );
      if (invitation?.messageId === undefined) throw new Error('Missing A invitation in the DM');
      const invitationId = invitation.messageId;
      const invitationText = String(invitation.payload.text);
      let replyMessageId = 200_000;
      const invitationReply = (
        senderId: number,
        chat = { id: senderId, type: 'private' },
        quotedId = invitationId,
      ) => {
        const date = Math.floor(Date.now() / 1000);
        return {
          message: {
            message_id: replyMessageId++,
            date,
            chat,
            from: { id: senderId, is_bot: false, first_name: 'Synthetic owner' },
            text: phrase,
            reply_to_message: {
              message_id: quotedId,
              date,
              chat,
              from: { id: 42, is_bot: true, first_name: 'Muffin' },
              text: invitationText,
            },
          },
        };
      };
      const replyToInvitation = (...args: Parameters<typeof invitationReply>) =>
        telegram.deliver(invitationReply(...args));
      const b = await prepare(taskB);
      expect(Date.parse(b.updated_at)).toBeGreaterThan(Date.parse(a.updated_at));

      await gateway?.stop();
      gateway = undefined;
      if (variant === 'upgrade historical Home') {
        // Recreate the v14 schema on this stopped disposable Home only.
        const legacy = new Database(join(inst.home, 'muffin.db'), { fileMustExist: true });
        const history = (db: Database.Database) =>
          ['turns', 'turn_leases', 'turn_tool_calls', 'approvals', 'telegram_delivery_parts'].map(
            (table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
          );
        const before = history(legacy);
        try {
          expect(schemaVersionOf(legacy)).toBe(15);
          legacy.exec('DROP TABLE turn_visibility; DELETE FROM schema_version WHERE version=15');
          expect(schemaVersionOf(legacy)).toBe(14);
        } finally {
          legacy.close();
        }
        gateway = await start();
        expect(inst.db(schemaVersionOf)).toBe(15);
        expect(inst.db(history)).toEqual(before);
        await gateway.stop();
        const backups = join(inst.home, 'backups');
        const snapshots = () =>
          readdirSync(backups).filter((f) => f.startsWith('pre-migrate-v14-'));
        expect(snapshots()).toHaveLength(1);
        const snap = snapshots()[0];
        if (!snap) throw Error('Missing pre-upgrade snapshot');
        const copy = join(inst.home, 'rollback-copy.db');
        copyFileSync(join(backups, snap), copy);
        const restored = new Database(copy, { fileMustExist: true });
        const current = new Database(join(inst.home, 'muffin.db'), { fileMustExist: true });
        const v14 = {
          backupDir: backups,
          migrations: [{ version: 14, description: 'old writer', up: () => {} }],
        };
        try {
          expect(() => migrate(current, v14)).toThrow(SchemaAheadError);
          expect(migrate(restored, v14).applied).toEqual([]);
          expect(restored.pragma('integrity_check', { simple: true })).toBe('ok');
          expect(history(restored)).toEqual(before);
          expect(schemaVersionOf(restored)).toBe(14);
        } finally {
          current.close();
          restored.close();
        }
        gateway = await start();
        expect(snapshots()).toHaveLength(1);
        expect(inst.db(history)).toEqual(before);
        return;
      }
      if (variant === 'generic after window') {
        // Only age these two synthetic rows. Both stay within the 24-hour eligibility window.
        const db = new Database(join(inst.home, 'muffin.db'), { fileMustExist: true });
        try {
          const age = db.prepare('UPDATE turns SET updated_at = ? WHERE id = ?');
          age.run(new Date(Date.now() - 4 * 3600_000).toISOString(), a.id);
          age.run(new Date(Date.now() - 3 * 3600_000).toISOString(), b.id);
        } finally {
          db.close();
        }
      }
      gateway = await start();
      answer = true;
      if (variant === 'archive via DM') {
        const history = () =>
          inst.db((db) => [
            ...['turns', 'turn_leases', 'turn_tool_calls', 'approvals'].map((table) =>
              db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
            ),
            db
              .prepare(
                'SELECT * FROM telegram_delivery_parts WHERE turn_id IN (?,?) ORDER BY rowid',
              )
              .all(a.id, b.id),
          ]);
        const original = history();
        const requests = inst.provider.main().length;
        const dm = async (
          text: string,
          quote?: { id: number; text: string },
          sender = owner.id,
        ) => {
          const n = telegram.sent().length;
          const base = invitationReply(sender, undefined, quote?.id).message;
          telegram.deliver({
            message: {
              ...base,
              text,
              reply_to_message: quote ? { ...base.reply_to_message, text: quote.text } : undefined,
            },
          });
          const find = () =>
            telegram
              .sent()
              .slice(n)
              .find((c) => c.method === 'sendMessage' && Number(c.payload.chat_id) === sender);
          await until(() => !!find(), 12000);
          const call = find();
          if (!call?.messageId) throw Error('missing receipt');
          expect(history()).toEqual(original);
          expect(inst.provider.main()).toHaveLength(requests);
          return { id: call.messageId, text: String(call.payload.text) };
        };
        expect((await dm('Cosa posso archiviare?')).text).toContain(a.id);
        expect((await dm('archivia ' + a.id + ' ' + b.id)).text).toContain('non disponibile');
        const preview = await dm('archivia ' + a.id);
        expect((await dm('conferma', { ...preview, id: preview.id + 70000 })).text).toContain(
          'non disponibile',
        );
        expect(preview.text).toContain('conferma');
        expect((await dm('conferma', preview)).text).toContain('Archiviato');
        expect(
          inst.db((db) =>
            new TurnStore(db, undefined, undefined, { readOnly: true })
              .continuableFor(
                'owner',
                { kind: 'owner', connector: 'telegram', externalId: String(owner.id) },
                '2000-01-01',
                'host',
              )
              .map((row) => row.id),
          ),
        ).toEqual([b.id]);
        const status = await dm('/stato');
        expect(status.text).not.toContain(a.id);
        expect(status.text).toContain(b.id);
        expect((await dm('/stato ' + a.id)).text).toContain(a.id);
        const old = { id: invitationId, text: invitationText };
        expect((await dm(phrase, old)).text).toContain('Invito');
        const restore = await dm('ripristina ' + a.id);
        await gateway.stop();
        await pair(owner.id + 1);
        gateway = await start();
        // Consume the old owner's real reply while the binding belongs to another DM.
        const revoked = invitationReply(owner.id, undefined, restore.id).message;
        const beforeSent = telegram.messages().length;
        const nextId = inst.db(
          (db) =>
            (
              db.prepare('SELECT MAX(update_id)+1 AS id FROM telegram_updates').get() as {
                id: number;
              }
            ).id,
        );
        telegram.deliver({
          update_id: nextId,
          message: {
            ...revoked,
            text: 'conferma',
            reply_to_message: { ...revoked.reply_to_message, text: restore.text },
          },
        });
        await until(
          () =>
            inst.db(
              (db) =>
                !!db
                  .prepare(
                    'SELECT 1 FROM telegram_updates WHERE update_id=? AND processed_at IS NOT NULL',
                  )
                  .get(nextId),
            ),
          12000,
        );
        expect(telegram.messages()).toHaveLength(beforeSent);
        expect(inst.db((db) => db.prepare('SELECT action FROM turn_visibility').all())).toEqual([
          { action: 'archive' },
        ]);
        expect((await dm('Cosa posso ripristinare?', undefined, owner.id + 1)).text).not.toContain(
          a.id,
        );
        expect((await dm('conferma', restore, owner.id + 1)).text).toContain('non disponibile');
        await gateway.stop();
        await pair(owner.id);
        gateway = await start();
        expect((await dm('conferma', restore)).text).toContain('Ripristinato');
        expect((await dm('conferma', preview)).text).toContain('non disponibile');
        expect((await dm(phrase, old)).text).toContain('Invito');
        expect((await dm('/stato')).text).toContain(a.id);
        expect(
          inst.db((db) =>
            db.prepare('SELECT turn_id,action FROM turn_visibility ORDER BY seq').all(),
          ),
        ).toEqual([
          { turn_id: a.id, action: 'archive' },
          { turn_id: a.id, action: 'restore' },
        ]);
        return;
      }
      if (variant === 'reply to A') {
        const expectPaused = () => {
          expect(rows().find((row) => row.id === a.id)).toMatchObject({
            status: 'continuable',
            lease_index: a.lease_index,
          });
          expect(rows().find((row) => row.id === b.id)).toMatchObject({
            status: 'continuable',
            lease_index: b.lease_index,
          });
          expect(toolCalls()).toBe(0);
        };
        const processed = () =>
          inst.db(
            (db) =>
              (
                db
                  .prepare(
                    'SELECT COUNT(*) AS count FROM telegram_updates WHERE processed_at IS NOT NULL',
                  )
                  .get() as { count: number }
              ).count,
          );
        const ignored = async (sender: number) => {
          const beforeProcessed = processed();
          const beforeRequests = inst.provider.main().length;
          const beforeRows = rows();
          const beforeReplies = telegram.messages().length;
          replyToInvitation(sender);
          await until(() => processed() > beforeProcessed, 30_000);
          expect(inst.provider.main()).toHaveLength(beforeRequests);
          expect(telegram.messages()).toHaveLength(beforeReplies);
          expect(rows()).toEqual(beforeRows);
          expectPaused();
        };
        const ordinary = async (
          sender: number,
          chat: { id: number; type: string },
          quotedId = invitationId,
        ) => {
          const beforeReplies = telegram.messages().length;
          const beforeRows = rows().length;
          replyToInvitation(sender, chat, quotedId);
          await until(
            () =>
              telegram
                .messages()
                .slice(beforeReplies)
                .some((message) => message.text.includes(reply)),
            30_000,
          );
          expect(rows()).toHaveLength(beforeRows + 1);
          expectPaused();
        };

        await ignored(owner.id + 2);
        await ordinary(owner.id, { id: -100_501, type: 'supergroup' });
        expect(inst.provider.main().at(-1)?.transcript).not.toContain(taskA);
        expect(inst.provider.main().at(-1)?.transcript).not.toContain(taskB);
        await ordinary(owner.id, { id: owner.id, type: 'private' }, invitationId + 200_000);

        await gateway?.stop();
        gateway = undefined;
        const nextOwner = owner.id + 1;
        await pair(nextOwner);
        gateway = await start();
        await ignored(owner.id);
        await ordinary(nextOwner, { id: nextOwner, type: 'private' });
        expect(inst.provider.main().at(-1)?.transcript).not.toContain(taskA);
        expect(inst.provider.main().at(-1)?.transcript).not.toContain(taskB);

        await gateway?.stop();
        gateway = undefined;
        await pair(owner.id);
        gateway = await start();
      }
      const before = rows();
      const beforeTools = toolCalls();
      const beforeModel = inst.provider.main().length;
      const beforeMessages = telegram.messages().length;
      const beforeCalls = telegram.sent().length;
      const afterMessages = () =>
        telegram
          .messages()
          .slice(beforeMessages)
          .map((m) => m.text);
      if (variant === 'reply to A' || variant === 'reply to A after re-pair') {
        await gateway?.stop();
        gateway = undefined;
        const updateId = inst.db(
          (db) =>
            (
              db.prepare('SELECT MAX(update_id) AS latest FROM telegram_updates').get() as {
                latest: number;
              }
            ).latest + 1,
        );
        const event = { update_id: updateId, ...invitationReply(owner.id) };
        const incoming = (id: number) =>
          inst.db(
            (db) =>
              db
                .prepare(
                  `SELECT u.processed_at, u.settled_at, u.payload, c.work_id
           FROM telegram_updates u JOIN telegram_compositions c USING (composition_id)
           WHERE u.update_id = ?`,
                )
                .get(id) as
                | {
                    processed_at: string | null;
                    settled_at: string | null;
                    payload: string;
                    work_id: string | null;
                  }
                | undefined,
          );
        const victim = await inst.gateway({
          MUFFIN_TELEGRAM_INBOUND_STALL_AFTER_BIND_MS: '60000',
        });
        try {
          await victim.waitFor(/telegram: connesso/, 20_000);
          telegram.deliver(event);
          await until(() => incoming(updateId)?.work_id != null, 20_000);
          expect(incoming(updateId)).toMatchObject({
            processed_at: null,
            settled_at: null,
            work_id: a.id,
          });
          expect(rows()).toEqual(before);
          expect(inst.provider.main()).toHaveLength(beforeModel);
        } catch (error) {
          throw new Error(
            `Fixture reply bind failed: ${JSON.stringify(incoming(updateId))}\n${victim.stderr()}`,
            { cause: error },
          );
        } finally {
          await victim.kill();
        }
        const changedPairing = variant === 'reply to A after re-pair';
        if (changedPairing) await pair(owner.id + 1);
        telegram.deliver(event);
        gateway = await start();
        await until(() => incoming(updateId)?.processed_at != null, 20_000);
        // A second native replay, followed by an unrelated DM as a drain barrier.
        telegram.deliver(event);
        telegram.deliver({
          update_id: updateId + 1,
          ...privateMessage({ id: owner.id + 2 }, 'Fixture barrier'),
        });
        await until(
          () =>
            inst.db((db) =>
              db
                .prepare(
                  'SELECT 1 FROM telegram_updates WHERE update_id = ? AND processed_at IS NOT NULL',
                )
                .get(updateId + 1),
            ) !== undefined,
          20_000,
        );
        if (changedPairing) {
          expect(incoming(updateId)).toMatchObject({
            work_id: a.id,
            settled_at: null,
            payload: '{}',
          });
          expect(afterMessages()).toEqual([]);
          expect(rows()).toEqual(before);
          expect(inst.provider.main()).toHaveLength(beforeModel);
          expect(toolCalls()).toBe(beforeTools);
          return;
        }
        expect(incoming(updateId)?.settled_at).not.toBeNull();
        expect(afterMessages()).toEqual([reply]);
      } else request(phrase);

      const clarification = /Ho trovato 2 lavori/;
      await until(
        () => afterMessages().some((text) => text.includes(reply) || clarification.test(text)),
        30_000,
      );
      const after = rows();
      const toolDelta = toolCalls() - beforeTools;
      const clarified = afterMessages().some((text) => clarification.test(text));
      const aAfter = after.find((r) => r.id === a.id);
      const bAfter = after.find((r) => r.id === b.id);
      const newRows = after.filter((r) => !before.some((previous) => previous.id === r.id));
      console.info(
        JSON.stringify({
          variant,
          a: [a.id, a.status, aAfter?.status, a.lease_index, aAfter?.lease_index],
          b: [b.id, b.status, bAfter?.status, b.lease_index, bAfter?.lease_index],
          clarified,
          tools: [beforeTools, beforeTools + toolDelta],
          modelCalls: inst.provider.main().length - beforeModel,
          newRows: newRows.map(({ id, status }) => ({ id, status })),
        }),
      );
      expect(beforeTools).toBe(0);
      expect(toolDelta).toBe(0);
      if (variant === 'reply to A') {
        expect(aAfter).toMatchObject({ status: 'done', lease_index: a.lease_index + 1 });
        expect(bAfter).toMatchObject({ status: 'continuable', lease_index: b.lease_index });
        expect(newRows).toHaveLength(0);
        expect(clarified).toBe(false);
        expect(inst.provider.main()).toHaveLength(beforeModel + 1);
        const grant = JSON.stringify(inst.provider.main().at(-1)?.messages.at(-1)?.content);
        expect(grant).toContain(phrase);
        expect(grant).not.toContain('Mi sono fermato qui');
        return;
      }
      expect(aAfter).toMatchObject({ status: 'continuable', lease_index: a.lease_index });
      if (variant === 'generic within window') {
        expect(bAfter).toMatchObject({ status: 'done', lease_index: b.lease_index + 1 });
        expect(newRows).toHaveLength(0);
        expect(clarified).toBe(false);
      } else {
        expect(bAfter).toMatchObject({ status: 'continuable', lease_index: b.lease_index });
        expect(newRows).toHaveLength(1);
        expect(clarified).toBe(true);
        expect(inst.provider.main()).toHaveLength(beforeModel);
        expect(newRows[0]?.continuation_candidates).toBe(JSON.stringify({ ids: [b.id, a.id] }));
        // The mock's plain-text projection omits the ordered rich list.
        const wire = JSON.stringify(
          telegram
            .sent()
            .slice(beforeCalls)
            .filter((call) => call.method === 'sendMessage'),
        );
        expect(wire).toContain(a.id.slice(0, 12));
        expect(wire).toContain(b.id.slice(0, 12));
      }
    } finally {
      await gateway?.stop();
      await inst.cleanup();
      await telegram.close();
    }
  },
  150_000,
);
