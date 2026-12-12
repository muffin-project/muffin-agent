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
              message_thread_id: topic,
            },
          },
        };
      }
      const detailsStart = telegram.sent().length;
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

      await gateway.stop();
      expect(
        await pty.ask('/stato status-cli', 'Dettaglio del lavoro non disponibile qui.'),
      ).toContain('Dettaglio del lavoro non disponibile qui.');
    } finally {
      await pty?.close();
      await inst.cleanup();
      await telegram.close();
    }
  },
  60_000,
);
