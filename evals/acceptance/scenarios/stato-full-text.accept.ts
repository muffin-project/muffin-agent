import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { TELEGRAM_MAX } from '../../../connectors/telegram/render.js';
import { ApprovalStore } from '../../../core/approvals/store.js';
import { seal } from '../../../core/rot/verify.js';
import { OWNER_SESSION_KEY, telegramChannel } from '../../../core/surface/types.js';
import { redactText } from '../../../core/tracing/redact.js';
import { type NewTurn, TurnStore } from '../../../core/turns/store.js';
import { type Install, install, until } from '../harness.js';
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

function openTerminal(inst: Install) {
  const cli = fileURLToPath(new URL('../../../dist/cli/main.js', import.meta.url));
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const child = spawn(
    'script',
    [
      '-qefc',
      `stty rows 30 cols 160 && exec ${quote(process.execPath)} ${quote(cli)} repl`,
      '/dev/null',
    ],
    {
      cwd: inst.workspace,
      env: {
        ...process.env,
        HOME: dirname(inst.home),
        XDG_CONFIG_HOME: inst.xdg,
        MUFFIN_HOME: inst.home,
        MUFFIN_EXEC_LOCAL: '',
        NO_COLOR: '1',
        TERM: 'xterm',
      },
    },
  );
  let raw = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (part: string) => {
      raw += part;
    });
  }
  const text = (from: number) => stripVTControlCharacters(raw.slice(from)).replaceAll('\r', '');
  const prompt = 'invio spedisce';
  return {
    ready: () => until(() => text(0).includes(prompt)),
    async ask(input: string, expected: string) {
      const from = raw.length;
      child.stdin.write(`${input}\r`);
      await until(() => {
        const received = text(from);
        const marker = received.indexOf(expected);
        return marker >= 0 && received.indexOf(prompt, marker + expected.length) >= 0;
      }).catch((error: unknown) => {
        throw new Error(
          `PTY did not show ${JSON.stringify(expected)}. Output: ${text(from).slice(-1800)}`,
          { cause: error },
        );
      });
      return text(from);
    },
    async close() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise<void>((done) => child.once('exit', () => done()));
      child.kill('SIGTERM');
      await exited;
    },
  };
}

const ptyIt = it.skipIf(process.platform !== 'linux');

ptyIt(
  'opens scoped Work through compiled Telegram and PTY',
  async () => {
    const statusTool = { tool: { name: 'sys_inspect', args: { activity: true } } };
    const inst = await install({
      compiled: true,
      env: { MUFFIN_EXEC_LOCAL: '' },
      main: [
        statusTool,
        { text: 'Il terminale ha un lavoro in corso.' },
        statusTool,
        { text: 'Aspetto una conferma.' },
      ],
    });
    const telegram = await startFakeTelegram();
    let pty: ReturnType<typeof openTerminal> | undefined;
    try {
      const owner = { id: 424242 };
      const threadId = 37;
      const request = (id: number, text = '/stato') => {
        const update = privateMessage(owner, text);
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
      const journal = (id: number) =>
        inst.db(
          (db) =>
            db
              .prepare(
                'SELECT status, attempt_id, html, telegram_message_id FROM telegram_delivery_parts WHERE turn_id = ?',
              )
              .get(`activity-update:${id}`) as
              | {
                  status: string;
                  attempt_id: string;
                  html: string;
                  telegram_message_id: number | null;
                }
              | undefined,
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
      const shared = `TG-START ${'& '.repeat(80)}`;
      const telegramText = `${shared}${'&'.repeat(2600)}  🙂 e\u0301 <letterale>\n**testo letterale** ${syntheticToken}\n\n  TG-END  `;
      const db = new Database(join(inst.home, 'muffin.db'), { fileMustExist: true });
      try {
        const turns = new TurnStore(db);
        const create = (
          id: string,
          connector: 'cli' | 'telegram',
          externalId: string,
          text: string,
          topic = threadId,
          scope = `telegram:${owner.id}`,
          chatId = owner.id,
        ) =>
          turns.create(
            {
              id,
              tenant: 'host',
              surface: connector,
              sessionId: OWNER_SESSION_KEY,
              model: 'fixture',
              ...(connector === 'telegram'
                ? { replyTo: { chatId, threadId: topic, channel: telegramChannel(chatId, topic) } }
                : {}),
              principal: { kind: 'owner', connector, externalId },
              inputText: 'INTERNAL-COMPOSED-CONTEXT',
              providerLease: {
                model: 'fixture',
                checkpoint: [
                  {
                    role: 'user',
                    origin: 'owner',
                    authoredText: text,
                    privateHistoryAdmission: scope,
                  },
                ],
              },
              counters,
              taint: 0,
            },
            pid,
          );
        create('status-cli', 'cli', 'local', cliText);
        create(
          'status-other-binding',
          'cli',
          'local',
          'WRONG-BINDING-CLI',
          threadId,
          'telegram:424243',
        );
        create(
          'wrong-chat-same-principal',
          'telegram',
          String(owner.id),
          'WRONG-CHAT-BODY',
          threadId,
          `telegram:${owner.id}`,
          424243,
        );
        create('status-telegram', 'telegram', String(owner.id), telegramText);
        create('status-resumable', 'telegram', String(owner.id), `${shared}${resumableText}`);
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

      const headless = await inst.muffin(['repl'], '/stato\n/stato status-cli\n');
      expect(headless.code, headless.err).toBe(0);
      expect(headless.out + headless.err).toContain('status-cli');
      expect(headless.out + headless.err).toContain('Dettaglio del lavoro non disponibile qui.');
      expect(headless.out + headless.err).not.toMatch(
        /CLI-START|TG-START|WRONG-BINDING-CLI|INTERNAL-/,
      );

      pty = openTerminal(inst);
      await pty.ready();
      const available = await pty.ask('/stato', 'in corso (1):');
      expect(available).toContain('status-cli');
      expect(available).not.toMatch(/CLI-START|TG-START|status-other-binding/);
      const selected = await pty.ask('/stato status-cli', 'CLI-END');
      expect(selected).toContain(cliText);
      expect(selected).not.toMatch(/TG-START|INTERNAL-|WRONG-BINDING-CLI/);
      for (const id of ['status-other-binding', 'status-telegram']) {
        const denied = await pty.ask(`/stato ${id}`, 'Dettaglio del lavoro non disponibile qui.');
        expect(denied).toContain('Dettaglio del lavoro non disponibile qui.');
        expect(denied).not.toMatch(/CLI-START|TG-START|WRONG-BINDING-CLI/);
      }
      const conversation = await pty.ask(
        'Mi aggiorni sui lavori rimasti aperti?',
        'ID disponibili: status-cli.',
      );
      expect(conversation).toContain('Il terminale ha un lavoro in corso.');
      expect(conversation).toContain('ID disponibili: status-cli.');
      const cliToolResult = inst.provider
        .main()[1]
        ?.messages.findLast(({ role }) => role === 'tool');
      expect(JSON.stringify(cliToolResult)).toContain('status-cli');
      expect(JSON.stringify(cliToolResult)).not.toMatch(/CLI-START|TG-START|status-other-binding/);

      const deliveries = (from: number) =>
        telegram
          .sent()
          .slice(from)
          .filter(({ method }) => method === 'sendMessage' || method === 'sendDocument');
      const first = telegram.sent().length;
      telegram.deliver(request(91));
      await until(() => processed(91));
      const [overview, ...additional] = deliveries(first);
      expect(additional).toEqual([]);
      expect(overview?.method).toBe('sendMessage');
      const overviewText = decodeMessage(String(overview?.payload.text));
      expect(overviewText).toContain('aspetto te');
      expect(overviewText).toContain('ripresa su richiesta (1):');
      expect(overviewText).toContain('status-resumable');
      expect(JSON.stringify(overview?.payload)).not.toMatch(
        /CLI-START|TG-START|TG-END|RESUME-END|INTERNAL-|WRONG-CHAT|wrong-chat-same-principal/,
      );
      const keyboard = overview?.payload.reply_markup as {
        inline_keyboard: { callback_data: string }[][];
      };
      const callbacks = keyboard.inline_keyboard.flat().map(({ callback_data }) => callback_data);
      expect(callbacks).toEqual(
        expect.arrayContaining(['work:status-telegram', 'work:status-resumable']),
      );
      expect(telegram.documents()).toEqual([]);

      function click(
        updateId: number,
        data: string,
        topic = threadId,
        fromId = owner.id,
        messageId = overview?.messageId,
        topicFlag = true,
      ) {
        return {
          update_id: updateId,
          callback_query: {
            id: `click-${updateId}`,
            from: { id: fromId, is_bot: false, first_name: 'Fixture' },
            data,
            chat_instance: 'fixture',
            message: {
              chat: { id: owner.id, type: 'private' },
              date: 100,
              message_id: messageId,
              is_topic_message: topicFlag,
              message_thread_id: topic,
            },
          },
        };
      }
      const detailsStart = telegram.sent().length;
      let uploadAttempt: ReturnType<typeof journal>;
      telegram.beforeNextResponse('sendDocument', () => {
        uploadAttempt = journal(92);
      });
      telegram.deliver(click(92, 'work:status-telegram'));
      await until(() => processed(92));
      const [detail, ...duplicates] = deliveries(detailsStart);
      expect(duplicates).toEqual([]);
      expect(detail?.method).toBe('sendDocument');
      expect(detail?.payload).toMatchObject({
        chat_id: String(owner.id),
        message_thread_id: String(threadId),
        reply_parameters: JSON.stringify({ message_id: overview?.messageId }),
      });
      expect(detail?.files?.document?.filename).toBe('work-detail.txt');
      expect(uploadAttempt).toMatchObject({
        status: 'attempting',
        html: 'activity detail status-telegram',
      });
      expect(journal(92)?.status).toBe('sent');
      const bytes = detail?.files?.document?.body.toString('utf8') ?? '';
      expect(bytes.slice(bytes.indexOf('\n\n') + 2)).toBe(redactText(telegramText));
      expect(bytes).not.toMatch(
        /RESUME-END|OLD-CHAT-TEXT|OTHER-TOPIC-TEXT|INTERNAL-|ghp_syntheticfixture/,
      );

      for (const [id, update] of [
        [93, click(93, 'work:status-telegram', threadId + 1)],
        [94, click(94, 'work:status-telegram', threadId, owner.id + 1)],
        [95, click(95, 'work:wrong-chat-same-principal')],
      ] as const) {
        const before = telegram.sent().length;
        telegram.deliver(update);
        await until(() => processed(id));
        const serialized = JSON.stringify(deliveries(before));
        expect(serialized).not.toMatch(/TG-START|TG-END|WRONG-CHAT-BODY|sendDocument/);
      }

      // Bot API accepts the detail but its acknowledgement is lost. Replaying
      // the same update must never deliver a second body, including after polling.
      telegram.failNextAcceptedSendResponse();
      const uncertainStart = telegram.sent().length;
      const uncertain = click(96, 'work:status-resumable');
      telegram.deliver(uncertain);
      telegram.deliver(uncertain);
      await until(() => processed(96));
      telegram.deliver(click(97, 'work:wrong-chat-same-principal'));
      await until(() => processed(97));
      const attempts = deliveries(uncertainStart).filter(({ payload }) =>
        String(payload.text).includes('RESUME-END'),
      );
      expect(attempts).toHaveLength(1);
      expect(decodeMessage(String(attempts[0]?.payload.text))).toContain(
        `${shared}${resumableText}`,
      );
      expect(journal(96)?.status).toBe('possibly_sent');

      const conversationalStart = telegram.sent().length;
      telegram.deliver(request(98, 'Ti resta ancora qualcosa da fare?'));
      await until(() => processed(98));
      const conversationalWire = telegram.sent().slice(conversationalStart);
      expect(JSON.stringify(conversationalWire)).toContain('Aspetto una conferma.');
      const detailsMenu = conversationalWire.find(
        ({ method }) => method === 'editMessageReplyMarkup',
      );
      expect(JSON.stringify(detailsMenu?.payload)).toContain('work:status-telegram');
      expect(JSON.stringify(conversationalWire)).not.toMatch(
        /TG-START|TG-END|RESUME-END|CLI-START/,
      );
      const tgToolResult = inst.provider
        .main()[3]
        ?.messages.findLast(({ role }) => role === 'tool');
      expect(JSON.stringify(tgToolResult)).toContain('status-telegram');
      expect(JSON.stringify(tgToolResult)).not.toMatch(
        /TG-START|TG-END|RESUME-END|status-cli|wrong-chat-same-principal/,
      );
      expect(inst.provider.main()).toHaveLength(4);

      // Only the fixture completes this Work. An old button is an exact ID,
      // so reopening it reads the new state rather than the summary's state.
      const finishDb = new Database(join(inst.home, 'muffin.db'), { fileMustExist: true });
      try {
        finishDb
          .prepare("UPDATE turns SET status = 'done', turn_outcome = 'answered' WHERE id = ?")
          .run('status-telegram');
      } finally {
        finishDb.close();
      }
      const completedStart = telegram.sent().length;
      telegram.deliver(
        click(
          99,
          'work:status-telegram',
          threadId,
          owner.id,
          Number(detailsMenu?.payload.message_id),
        ),
      );
      await until(() => processed(99));
      const completed = deliveries(completedStart);
      expect(completed).toHaveLength(1);
      expect(completed[0]?.files?.document?.body.toString('utf8')).toContain('· fatto\n\n');
      const afterCompletion = telegram.sent().length;
      telegram.deliver(request(100));
      await until(() => processed(100));
      expect(JSON.stringify(deliveries(afterCompletion))).not.toContain('status-telegram');

      const malformedStart = telegram.sent().length;
      const unmarked = click(
        101,
        'work:status-resumable',
        threadId,
        owner.id,
        overview?.messageId,
        false,
      );
      const incomplete = click(102, 'work:status-resumable');
      const { message_thread_id: _, ...withoutThread } = incomplete.callback_query.message;
      telegram.deliver(unmarked);
      telegram.deliver({
        ...incomplete,
        callback_query: { ...incomplete.callback_query, message: withoutThread },
      });
      const invalidCommand = request(103, '/stato status-resumable');
      telegram.deliver({
        ...invalidCommand,
        message: { ...invalidCommand.message, is_topic_message: false },
      });
      await until(() => [101, 102, 103].every(processed));
      expect(deliveries(malformedStart)).toEqual([]);
      for (const id of [101, 102, 103]) expect(journal(id)).toBeUndefined();

      const limitedStart = telegram.sent().length;
      const limited = click(104, 'work:status-resumable');
      telegram.guasta('sendMessage', 429, 'fixture: rate limited before acceptance');
      telegram.deliver(limited);
      await until(() => processed(104));
      expect(deliveries(limitedStart)).toHaveLength(2);
      expect(journal(104)?.status).toBe('sent');
      telegram.deliver(limited);

      const crashStart = telegram.sent().length;
      const lost = click(105, 'work:status-resumable');
      telegram.withholdNextSendResponse();
      telegram.deliver(lost);
      await until(() => deliveries(crashStart).length === 1);
      expect(journal(105)).toMatchObject({
        status: 'attempting',
        html: 'activity detail status-resumable',
      });
      expect(processed(105)).toBe(false);
      await gateway.kill();
      expect(
        await pty.ask('/stato status-cli', 'Dettaglio del lavoro non disponibile qui.'),
      ).toContain('Dettaglio del lavoro non disponibile qui.');
      const restarted = await inst.gateway();
      await restarted.waitFor(/telegram: conness/);
      telegram.deliver(lost);
      await until(() => processed(105));
      telegram.deliver(request(106));
      await until(() => processed(106));
      const afterCrash = deliveries(crashStart).filter(({ payload }) =>
        String(payload.text).includes('RESUME-END'),
      );
      expect(afterCrash).toHaveLength(1);
      expect(decodeMessage(String(afterCrash[0]?.payload.text))).toContain(
        `${shared}${resumableText}`,
      );
      expect(journal(105)?.status).toBe('possibly_sent');

      const receipt = {
        message_id: 6789,
        chat: { id: owner.id, type: 'private' },
        document: { file_id: 'synthetic-file' },
        message_thread_id: threadId,
      };
      for (const [index, method, id, marker] of [
        [0, 'sendDocument', 'status-telegram', 'TG-END'],
        [1, 'sendMessage', 'status-resumable', 'RESUME-END'],
      ] as const) {
        const firstId = 110 + index * 24;
        const retry = click(firstId, `work:${id}`);
        const attemptsFrom = telegram.sent().length;
        let waited = 0;
        telegram.beforeNextResponse(method, () => {
          const rejectedAt = Date.now();
          telegram.beforeNextResponse(method, () => {
            waited = Date.now() - rejectedAt;
          });
        });
        telegram.respondOnce(method, 429, {
          ok: false,
          error_code: 429,
          description: 'Fixture flood control',
          parameters: { retry_after: 2 },
        });
        telegram.deliver(retry);
        await until(() => processed(firstId));
        const sends = deliveries(attemptsFrom);
        expect(sends.map((send) => send.method)).toEqual([method, method]);
        expect(waited).toBeGreaterThanOrEqual(2800);
        expect(journal(firstId)).toMatchObject({
          status: 'sent',
          telegram_message_id: sends[1]?.messageId,
        });
        const contents =
          sends[1]?.files?.document?.body.toString('utf8') ?? String(sends[1]?.payload.text);
        expect(contents).toContain(marker);

        const uncertains: [number, unknown][] = [
          [200, { ok: true, result: { ...receipt, message_thread_id: undefined } }],
          [200, { ok: true, result: {} }],
          [200, { ok: true, result: { ...receipt, message_id: 0 } }],
          [200, { ok: true, result: { ...receipt, chat: { id: owner.id + 1, type: 'private' } } }],
          [200, { ok: true, result: { ...receipt, message_thread_id: threadId + 1 } }],
          [200, { ok: true, result: { ...receipt, is_topic_message: false } }],
          [200, { ok: true, result: receipt, error_code: 429 }],
          [200, { ok: true, result: receipt, parameters: { retry_after: 1 } }],
          [429, { ok: false, error_code: 400, description: 'Fixture code mismatch' }],
          [
            429,
            {
              ok: false,
              error_code: 429,
              description: 'Fixture contradictory envelope',
              result: receipt,
            },
          ],
          [
            429,
            {
              ok: false,
              error_code: 429,
              description: 'Fixture malformed parameters',
              parameters: { retry_after: '1' },
            },
          ],
          [
            429,
            {
              ok: false,
              error_code: 429,
              description: 'Fixture unrepresentable delay',
              parameters: { retry_after: 3_000_000 },
            },
          ],
          [400, { ok: false, error_code: 403, description: 'Fixture code mismatch' }],
          [403, { ok: true, result: receipt }],
          [200, undefined],
          [502, { ok: false, error_code: 502, description: 'Fixture receipt missing' }],
        ];
        if (method === 'sendDocument')
          uncertains.push([200, { ok: true, result: { ...receipt, document: undefined } }]);
        const ambiguousFrom = telegram.sent().length;
        for (const [offset, [status, body]] of uncertains.entries()) {
          const updateId = firstId + offset + 1;
          const update = click(updateId, `work:${id}`);
          telegram.respondOnce(method, status, body);
          telegram.deliver(update);
          await until(() => processed(updateId));
          expect(journal(updateId), `${method} with HTTP ${status}`).toMatchObject({
            status: 'possibly_sent',
            telegram_message_id: null,
          });
          telegram.deliver(update);
        }
        const barrier = firstId + uncertains.length + 1;
        telegram.deliver(click(barrier, 'work:status-resumable', threadId + 1, owner.id + 1));
        await until(() => processed(barrier));
        expect(deliveries(ambiguousFrom).map((send) => send.method)).toEqual(
          uncertains.map(() => method),
        );

        const rejectedId = barrier + 1;
        const rejected = click(rejectedId, `work:${id}`);
        const rejectedFrom = telegram.sent().length;
        telegram.guasta(method, 400, 'Fixture explicit rejection');
        telegram.deliver(rejected);
        await until(() => processed(rejectedId));
        telegram.deliver(rejected);
        telegram.deliver(click(rejectedId + 1, `work:${id}`, threadId + 1, owner.id + 1));
        await until(() => processed(rejectedId + 1));
        expect(deliveries(rejectedFrom).map((send) => send.method)).toEqual([method]);
        expect(journal(rejectedId)).toMatchObject({
          status: 'rejected',
          telegram_message_id: null,
        });
      }

      const overviewFrom = telegram.sent().length;
      telegram.respondOnce('sendMessage', 200, {
        ok: true,
        result: { ...receipt, message_thread_id: undefined },
      });
      telegram.deliver(request(160));
      await until(() => processed(160));
      telegram.deliver(request(160));
      telegram.deliver(request(161));
      await until(() => processed(161));
      expect(deliveries(overviewFrom)).toHaveLength(2);
      expect(journal(160)).toMatchObject({ status: 'possibly_sent', telegram_message_id: null });
      expect(journal(161)).toMatchObject({
        status: 'sent',
        telegram_message_id: deliveries(overviewFrom)[1]?.messageId,
      });
      const directFrom = telegram.sent().length;
      telegram.respondOnce('sendMessage', 200, { ok: true, result: receipt });
      telegram.deliver({ ...privateMessage(owner, '/stato'), update_id: 162 });
      await until(() => processed(162));
      telegram.deliver({ ...privateMessage(owner, '/stato'), update_id: 163 });
      await until(() => processed(163));
      expect(deliveries(directFrom)).toHaveLength(2);
      expect(journal(162)).toMatchObject({ status: 'possibly_sent', telegram_message_id: null });
      expect(journal(163)).toMatchObject({
        status: 'sent',
        telegram_message_id: deliveries(directFrom)[1]?.messageId,
      });
      await restarted.stop();
    } finally {
      await pty?.close();
      await inst.cleanup();
      await telegram.close();
    }
  },
  75_000,
);
