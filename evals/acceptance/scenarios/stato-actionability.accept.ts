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
