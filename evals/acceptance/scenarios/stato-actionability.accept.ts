import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { APPROVAL_WINDOW_MS, ApprovalStore } from '../../../core/approvals/store.js';
import { seal } from '../../../core/rot/verify.js';
import { OWNER_SESSION_KEY } from '../../../core/surface/types.js';
import { type NewTurn, TurnStore } from '../../../core/turns/store.js';
import { encodeWaitFor } from '../../../core/turns/wait.js';
import { install, until } from '../harness.js';
import { privateMessage, startFakeTelegram } from '../telegram.js';

const counters: NewTurn['counters'] = {
  iterations: 1,
  recoveriesUsed: 0,
  transportRetriesLeft: 0,
  truncationsUsed: 0,
  toolCallsMade: 0,
  nudgedForCompletion: false,
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  spentUsd: 0,
  resumes: 0,
  contextBuilt: true,
};

it('separates old work and orphaned confirmations from live activity in compiled Telegram /stato', async () => {
  const inst = await install({ compiled: true, env: { MUFFIN_EXEC_LOCAL: '' }, main: [] });
  const telegram = await startFakeTelegram();
  try {
    const owner = { id: 424242 };
    const threadId = 37;
    const token = await inst.muffin(['secret', 'set', 'telegram_token'], '123:fixture-only');
    expect(token.code, token.err).toBe(0);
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
    seal(inst.home, '1', new Date());
    const gateway = await inst.gateway();
    const banner = await gateway.waitFor(/muffin gateway · pid \d+/);
    await gateway.waitFor(/telegram: conness/);
    const pid = Number(banner.split(' ').at(-1));
    const db = new Database(join(inst.home, 'muffin.db'), { fileMustExist: true });
    try {
      const approvals = new ApprovalStore(db);
      const spec = (id: string, authoredText?: string, topic = threadId): NewTurn => ({
        id,
        tenant: 'host',
        sessionId: OWNER_SESSION_KEY,
        surface: 'telegram',
        principal: { kind: 'owner', connector: 'telegram', externalId: String(owner.id) },
        replyTo: { chatId: owner.id, threadId: topic },
        inputText: 'INTERNAL COMPOSED TEXT',
        providerLease: {
          model: 'fixture',
          checkpoint: [{ role: 'user', origin: 'owner', authoredText }],
        },
        counters,
        taint: 0,
      });
      const now = new Date();
      const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);
      for (let i = 0; i < 23; i += 1) {
        const old = daysAgo(i === 22 ? 64 : 42 + Math.floor((34 * i) / 21));
        const id = `saved-${i}`;
        const history = new TurnStore(db, () => old);
        const row = history.create(spec(id), pid);
        if (i === 22) {
          approvals.ask(
            {
              turnId: id,
              capability: 'sys.shell',
              prompt: 'INTERNAL HISTORIC CONFIRMATION',
              taint: 0,
            },
            old,
          );
        }
        expect(
          history.releaseContinuable(
            id,
            {
              messages: [{ role: 'user', origin: 'owner' }],
              counters,
              taint: 0,
              reason: {
                class: 'provider_empty',
                lease: 0,
                at: old.toISOString(),
                requestIds: ['INTERNAL PROVIDER REQUEST ID'],
              },
            },
            row.claimToken,
          ),
        ).toBe(true);
      }

      db.prepare('UPDATE turns SET continuable_reason = NULL WHERE id = ?').run('saved-1');
      db.prepare('UPDATE turns SET created_at = ?, continuable_reason = ? WHERE id = ?').run(
        'INTERNAL INVALID DATE',
        JSON.stringify({ class: 'INTERNAL UNKNOWN CLASS' }),
        'saved-2',
      );

      const status = async (id: number, command = '/stato'): Promise<string> => {
        const before = telegram.sent().length;
        const update = privateMessage(owner, command);
        telegram.deliver({
          ...update,
          update_id: id,
          message: {
            ...(update.message as Record<string, unknown>),
            message_id: id,
            is_topic_message: true,
            message_thread_id: threadId,
          },
        });
        await until(
          () =>
            inst.db((read) =>
              read
                .prepare(
                  'SELECT 1 FROM telegram_updates WHERE update_id = ? AND processed_at IS NOT NULL',
                )
                .get(id),
            ) !== undefined,
        );
        const attempts = telegram
          .sent()
          .slice(before)
          .filter(({ method }) => method === 'sendMessage' || method === 'sendDocument');
        expect(attempts.length).toBeGreaterThan(0);
        expect(
          attempts.every(({ payload }) => Number(payload.message_thread_id) === threadId),
        ).toBe(true);
        const document = attempts.find(({ method }) => method === 'sendDocument');
        if (document !== undefined) {
          expect(attempts).toHaveLength(1);
          expect(document.files?.document?.filename).toBe('stato.txt');
          return document.files?.document?.body.toString('utf8') ?? '';
        }
        return attempts.map(({ payload }) => String(payload.text)).join('');
      };
      const staleOnly = await status(94);
      expect(staleOnly).toContain('niente in corso.');
      expect(staleOnly).toContain('ripresa su richiesta (23):');
      expect(staleOnly).toContain('Mostrati 8 di 23 lavori.');
      expect(staleOnly.match(/saved-\d+/g)).toHaveLength(8);
      expect(staleOnly).not.toMatch(/originale|aspetto te|conferma|in sfondo|INTERNAL/);
      const started = (days: number) =>
        daysAgo(days).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
      const legacy = await status(96, '/stato saved-0');
      expect(legacy).toContain(
        `turno saved-0 · avviato ${started(42)} · risposta vuota del modello`,
      );
      expect(legacy).toContain('Testo originale non disponibile.');
      expect(legacy).not.toMatch(/INTERNAL|saved-1/);
      const withoutReason = await status(97, '/stato saved-1');
      expect(withoutReason).toContain(`turno saved-1 · avviato ${started(43)} · lavoro salvato`);
      const invalidMetadata = await status(98, '/stato saved-2');
      expect(invalidMetadata).toContain('turno saved-2 · lavoro salvato');
      expect(invalidMetadata).not.toMatch(/INTERNAL|avviato/);

      const turns = new TurnStore(db, () => now);
      const waiter = turns.create(spec('confirmed', 'LIVE AUTHOR REQUEST'), pid);
      const question = approvals.ask(
        {
          turnId: waiter.id,
          capability: 'sys.shell',
          prompt: 'INTERNAL FRESH CONFIRMATION',
          taint: 0,
          invocation: { callId: 'call-fresh', digest: 'fixture' },
        },
        now,
      );
      approvals.noteQuestionMessage(question, 80);
      expect(
        turns.suspend(
          waiter.id,
          {
            messages: [{ role: 'user', origin: 'owner', authoredText: 'LIVE AUTHOR REQUEST' }],
            taint: 0,
            counters,
            wakeAt: new Date(now.getTime() + APPROVAL_WINDOW_MS).toISOString(),
            waitFor: encodeWaitFor({ kind: 'approval', id: question }),
          },
          waiter.claimToken,
        ),
      ).toBe(true);
      turns.create(spec('other-topic', 'PRIVATE OTHER TOPIC', threadId + 1), pid);
      const readState = () => ({
        turns: db
          .prepare(
            'SELECT id, status, messages, input_text, continuable_reason, created_at, lease_index, wake_at FROM turns ORDER BY id',
          )
          .all(),
        approvals: db
          .prepare('SELECT id, decision, consumed_at, withdrawn_at FROM approvals ORDER BY id')
          .all(),
      });
      const before = readState();
      const mixed = await status(99);
      expect(mixed).toContain('in corso (1):');
      expect(mixed).toContain('aspetto te');
      expect(mixed).not.toContain('LIVE AUTHOR REQUEST');
      expect(mixed).toContain('usa i pulsanti nel messaggio di conferma');
      expect(mixed).toContain('ripresa su richiesta (23):');
      expect(mixed).not.toMatch(/INTERNAL|PRIVATE OTHER TOPIC/);
      expect(readState()).toEqual(before);
      expect(inst.provider.main()).toHaveLength(0);
    } finally {
      db.close();
    }
    await gateway.stop();
  } finally {
    await inst.cleanup();
    await telegram.close();
  }
}, 60_000);

it('reports owner activity before an in-flight Telegram turn can finish', async () => {
  let releaseTurn = () => {};
  const turn = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });
  const inst = await install({
    compiled: true,
    env: { MUFFIN_EXEC_LOCAL: '' },
    main: [{ text: 'SYNTHETIC TURN COMPLETE', waitUntil: turn }, { text: 'QUEUE DRAINED' }],
  });
  const telegram = await startFakeTelegram();
  const owner = { id: 424242 };
  try {
    const token = await inst.muffin(['secret', 'set', 'telegram_token'], '123:fixture-only');
    expect(token.code, token.err).toBe(0);
    const enabled = await inst.muffin([
      'surface',
      'enable',
      'telegram',
      '--api-base',
      telegram.url,
    ]);
    expect(enabled.code, enabled.err).toBe(0);
    const code = /\n\s{6}([A-Z0-9-]{4,})\n/.exec(enabled.err)?.[1];
    if (!code) throw new Error('pairing code not displayed');
    const gateway = await inst.gateway();
    await gateway.waitFor(/telegram: conness/);
    telegram.deliver(privateMessage(owner, code));
    await until(() => telegram.messages().some((m) => m.text.includes('Sei tu.')), 12_000);
    telegram.deliver(privateMessage(owner, 'SYNTHETIC STATUS WORK'));
    await until(() => inst.provider.main().length === 1, 10_000);
    const row = () =>
      inst.db((db) =>
        db
          .prepare(
            "SELECT id, session_id, status, lease_index FROM turns WHERE input_text LIKE '%SYNTHETIC STATUS WORK%'",
          )
          .get(),
      );
    const active = row() as { id: string };
    expect(active).toMatchObject({ status: 'running' });
    const request = (text: string, id: number) => {
      const update = privateMessage(owner, text);
      return {
        ...update,
        update_id: id,
        message: { ...(update.message as Record<string, unknown>), message_id: id },
      };
    };
    const externalReplies = (id: number) =>
      telegram
        .sent()
        .filter(
          ({ method, payload }) =>
            (method === 'sendMessage' || method === 'sendDocument') &&
            (payload.reply_parameters as { message_id?: number } | undefined)?.message_id === id,
        );
    const receipt = (id: number) =>
      inst.db(
        (db) =>
          db
            .prepare(
              `SELECT p.status, p.telegram_message_id, u.processed_at
             FROM telegram_updates u JOIN telegram_delivery_parts p
             ON p.turn_id = 'activity-update:' || u.update_id WHERE u.update_id = ?`,
            )
            .get(id) as { status: string; processed_at: string | null } | undefined,
      );

    // Ordinary input waits. The read must report the original live Work before
    // the provider barrier opens, without quoting either private message.
    telegram.deliver(request('SYNTHETIC QUEUED REQUEST', 7299));
    await until(() => telegram.messages().some((m) => m.text.includes('in coda')), 4_000);
    const readStatus = request('/stato', 7300);
    telegram.deliver(readStatus);
    telegram.deliver(readStatus);
    await until(() => externalReplies(7300).length > 0, 4_000);
    const overview = externalReplies(7300)[0];
    expect(overview?.method).toBe('sendMessage');
    expect(overview?.payload.text).toContain('in corso (1)');
    expect(overview?.payload.text).toContain(active.id);
    expect(JSON.stringify(overview?.payload.reply_markup)).toContain(`work:${active.id}`);
    expect(String(overview?.payload.text).split('\n')).toHaveLength(2);
    await until(() => Boolean(receipt(7300)?.processed_at));
    expect(receipt(7300)).toMatchObject({
      status: 'sent',
      telegram_message_id: overview?.messageId,
      processed_at: expect.any(String),
    });
    expect(row()).toEqual(active);
    expect(inst.provider.main()).toHaveLength(1);
    telegram.deliver(readStatus);

    // The first replay is in the same batch and the second is in a later poll.
    telegram.failNextAcceptedSendResponse();
    const uncertain = request('/stato@muffin_test_bot', 7301);
    telegram.deliver(uncertain);
    telegram.deliver(uncertain);
    await until(() => Boolean(receipt(7301)?.processed_at));
    expect(receipt(7301)).toMatchObject({
      status: 'possibly_sent',
      telegram_message_id: null,
      processed_at: expect.any(String),
    });
    telegram.deliver(uncertain);

    telegram.withholdNextSendResponse();
    telegram.deliver(request('/stato', 7302));
    await until(() => externalReplies(7302).length === 1, 4_000);
    expect(receipt(7302)).toMatchObject({ status: 'attempting', processed_at: null });
    expect(row()).toEqual(active);
    telegram.deliver(request('/stop', 7303));
    await until(() => externalReplies(7303).length === 1, 4_000);
    expect(JSON.stringify(externalReplies(7303))).toContain('fermato');
    expect(telegram.messages().filter((m) => m.text.includes('in coda'))).toHaveLength(1);
    for (const id of [7300, 7301, 7302]) {
      expect(externalReplies(id)).toHaveLength(1);
      expect(JSON.stringify(externalReplies(id))).not.toContain('SYNTHETIC');
    }
    releaseTurn();
    await until(() => telegram.messages().some((m) => m.text.includes('QUEUE DRAINED')), 10_000);
    expect(inst.provider.main()).toHaveLength(2);
    expect(inst.provider.main()[1]?.transcript).toContain('SYNTHETIC QUEUED REQUEST');
    expect(telegram.messages().some((m) => m.text.includes('SYNTHETIC TURN COMPLETE'))).toBe(false);
    expect(externalReplies(7301)).toHaveLength(1);

    // A crash between the send and its receipt must not turn the pending
    // inbox entry into a second overview on startup.
    expect(receipt(7302)).toMatchObject({ status: 'attempting', processed_at: null });
    await gateway.kill();
    const restarted = await inst.gateway();
    await restarted.waitFor(/telegram: conness/);
    telegram.deliver(request('/stato', 7302));
    telegram.deliver(request('/stato', 7304));
    await until(() => receipt(7304)?.status === 'sent');
    expect(receipt(7302)).toMatchObject({
      status: 'possibly_sent',
      telegram_message_id: null,
      processed_at: expect.any(String),
    });
    expect(externalReplies(7302)).toHaveLength(1);
    expect(inst.provider.main()).toHaveLength(2);
    await restarted.stop();
  } finally {
    releaseTurn();
    await inst.cleanup();
    await telegram.close();
  }
}, 60_000);
