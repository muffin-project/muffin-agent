import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { escapeHtml, TELEGRAM_MAX } from '../../../connectors/telegram/render.js';
import { ApprovalStore } from '../../../core/approvals/store.js';
import { seal } from '../../../core/rot/verify.js';
import { OWNER_SESSION_KEY } from '../../../core/surface/types.js';
import { redactText } from '../../../core/tracing/redact.js';
import { type NewTurn, TurnStore } from '../../../core/turns/store.js';
import { install, until } from '../harness.js';
import { privateMessage, startFakeTelegram } from '../telegram.js';

const counters: NewTurn['counters'] = {
  iterations: 0,
  recoveriesUsed: 0,
  transportRetriesLeft: 2,
  truncationsUsed: 0,
  toolCallsMade: 0,
  nudgedForCompletion: false,
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  spentUsd: 0,
  resumes: 0,
  contextBuilt: false,
};

function decodeMessage(html: string): string {
  expect(html.length).toBeLessThanOrEqual(TELEGRAM_MAX);
  expect(html.replace(/&(?:amp|lt|gt);/g, '')).not.toMatch(/[&<>\uD800-\uDFFF]/u);
  return html.replace(/&(amp|lt|gt);/g, (_, entity) =>
    entity === 'amp' ? '&' : entity === 'lt' ? '<' : '>',
  );
}

it('shows complete authored /stato text on the compiled CLI and Telegram without other chat details', async () => {
  const inst = await install({ compiled: true, env: { MUFFIN_EXEC_LOCAL: '' }, main: [] });
  const telegram = await startFakeTelegram();
  try {
    const owner = { id: 424242 };
    const threadId = 37;
    const request = (id: number) => {
      const update = privateMessage(owner, '/stato');
      return {
        ...update,
        update_id: id,
        message: {
          ...(update.message as Record<string, unknown>),
          message_id: id,
          is_topic_message: true,
          message_thread_id: threadId,
        },
      };
    };
    const processed = (id: number) =>
      inst.db(
        (db) =>
          db
            .prepare(
              'SELECT 1 FROM telegram_updates WHERE update_id = ? AND processed_at IS NOT NULL',
            )
            .get(id) !== undefined,
      );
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
    const cliText = `CLI-START ${'testo sintetico '.repeat(16)} CLI-END`;
    const resumableText = `TG-RESUMABLE ${'lavoro sintetico '.repeat(12)} RESUME-END`;
    const syntheticToken = 'ghp_syntheticfixture0000000000000';
    const telegramText =
      `TG-START ${'&'.repeat(2600)}  🙂 e\u0301 <letterale>  \n` +
      `**testo letterale** ${syntheticToken}\n\n  TG-END  `;
    const db = new Database(join(inst.home, 'muffin.db'), { fileMustExist: true });
    try {
      const turns = new TurnStore(db);
      const create = (
        id: string,
        connector: 'cli' | 'telegram',
        externalId: string,
        text: string,
        topic = threadId,
      ) =>
        turns.create(
          {
            id,
            tenant: 'host',
            surface: connector,
            sessionId: OWNER_SESSION_KEY,
            model: 'fixture',
            ...(connector === 'telegram' ? { replyTo: { chatId: owner.id, threadId: topic } } : {}),
            principal: { kind: 'owner', connector, externalId },
            inputText: 'INTERNAL-COMPOSED-CONTEXT',
            providerLease: {
              model: 'fixture',
              checkpoint: [{ role: 'user', origin: 'owner', authoredText: text }],
            },
            counters,
            taint: 0,
          },
          pid,
        );
      create('status-cli', 'cli', 'local', cliText);
      create('status-telegram', 'telegram', String(owner.id), telegramText);
      create('status-resumable', 'telegram', String(owner.id), resumableText);
      db.prepare("UPDATE turns SET status = 'continuable' WHERE id = ?").run('status-resumable');
      create('status-old-owner', 'telegram', '424243', 'OLD-CHAT-TEXT');
      create('other-topic', 'telegram', String(owner.id), 'OTHER-TOPIC-TEXT', threadId + 1);
      new ApprovalStore(db).ask(
        {
          turnId: 'status-telegram',
          capability: 'sys.shell',
          prompt: 'INTERNAL-APPROVAL-PROMPT',
          taint: 0,
        },
        new Date(),
      );
    } finally {
      db.close();
    }

    const terminal = await inst.muffin(['repl'], '/stato\n');
    expect(terminal.code, terminal.err).toBe(0);
    expect(terminal.out + terminal.err).toContain(cliText);
    expect(terminal.out + terminal.err).not.toMatch(/TG-START|INTERNAL-|OLD-CHAT-TEXT/);

    telegram.deliver(request(91));
    const messages = () =>
      telegram
        .sent()
        .filter(({ method }) => method === 'sendMessage')
        .map(({ payload }) => String(payload.text ?? ''));
    await until(() => processed(91));
    expect(messages().length).toBeGreaterThan(1);
    const reply = messages().map(decodeMessage).join('');
    const start = reply.indexOf('«TG-START ') + 1;
    expect(start).toBeGreaterThan(0);
    expect(reply.slice(start, reply.indexOf('», da ', start))).toBe(redactText(telegramText));
    expect(reply).not.toContain(syntheticToken);
    expect(reply).toContain('aspetto te');
    expect(reply).toContain('ripresa su richiesta (1):');
    expect(reply).toContain(`lavoro salvato (turno status-resumable) — «${resumableText}»`);
    expect(reply).not.toMatch(/CLI-START|INTERNAL-|OLD-CHAT-TEXT/);
    expect(telegram.documents()).toEqual([]);

    // Place 250 spaces on either side of the old cut. Model TDLib edge trim
    // independently on every chat message, after decoding its HTML.
    const labelEnd = reply.indexOf('», da ', start);
    const lead = 'DOC-START ';
    const budget = TELEGRAM_MAX - escapeHtml(reply.slice(0, start) + lead).length - 250;
    const lossy =
      lead +
      '&'.repeat(Math.floor(budget / 5)) +
      'A'.repeat(budget % 5) +
      ' '.repeat(500) +
      `DOC-END 🙂 e\u0301 <testo> ${syntheticToken}\n  `;
    const expected = reply.slice(0, start) + redactText(lossy) + reply.slice(labelEnd);
    const updateDb = new Database(join(inst.home, 'muffin.db'), { fileMustExist: true });
    try {
      updateDb
        .prepare('UPDATE turns SET messages = ? WHERE id = ?')
        .run(
          JSON.stringify([{ role: 'user', origin: 'owner', authoredText: lossy }]),
          'status-telegram',
        );
    } finally {
      updateDb.close();
    }
    const deliveries = (from: number) =>
      telegram
        .sent()
        .slice(from)
        .filter(({ method }) => method === 'sendMessage' || method === 'sendDocument');
    const first = telegram.sent().length;
    telegram.deliver(request(92));
    await until(() => processed(92));
    const [delivery, ...duplicates] = deliveries(first);
    if (delivery?.method !== 'sendDocument') {
      const normalized = deliveries(first)
        .map(({ payload }) => decodeMessage(String(payload.text)).replace(/^[ \n]+|[ \n]+$/g, ''))
        .join('');
      expect(normalized.length, 'text length after modeled TDLib edge trimming').toBe(
        expected.length,
      );
    }
    expect(duplicates).toEqual([]);
    expect(delivery?.method).toBe('sendDocument');
    expect(delivery?.payload).toMatchObject({
      chat_id: String(owner.id),
      message_thread_id: String(threadId),
      reply_parameters: JSON.stringify({ message_id: 92 }),
      caption: 'Testo completo di /stato.',
    });
    const document = delivery?.files?.document;
    expect(document?.filename).toBe('stato.txt');
    expect(document?.body).toEqual(Buffer.from(expected, 'utf8'));
    expect(expected).not.toMatch(/OTHER-TOPIC-TEXT|OLD-CHAT-TEXT|INTERNAL-|ghp_syntheticfixture/);

    telegram.guasta('sendDocument', 400, 'fixture: upload rejected');
    const rejected = telegram.sent().length;
    telegram.deliver(request(93));
    await until(() => processed(93));
    expect(deliveries(rejected).map(({ method }) => method)).toEqual([
      'sendDocument',
      'sendMessage',
    ]);
    expect(deliveries(rejected)[1]?.payload).toMatchObject({
      chat_id: owner.id,
      message_thread_id: threadId,
      reply_parameters: { message_id: 93 },
      text: 'Invio del testo completo di /stato non confermato.',
    });
    expect(inst.provider.main()).toHaveLength(0);
    await gateway.stop();
  } finally {
    await inst.cleanup();
    await telegram.close();
  }
}, 60_000);
