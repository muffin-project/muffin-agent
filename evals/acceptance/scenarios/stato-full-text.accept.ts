import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { TELEGRAM_MAX } from '../../../connectors/telegram/render.js';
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
      ) =>
        turns.create(
          {
            id,
            tenant: 'host',
            surface: connector,
            sessionId: OWNER_SESSION_KEY,
            model: 'fixture',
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

    telegram.deliver(privateMessage(owner, '/stato'));
    const messages = () =>
      telegram
        .sent()
        .filter(({ method }) => method === 'sendMessage')
        .map(({ payload }) => String(payload.text ?? ''));
    await until(() =>
      ['RESUME-END', 'TG-END'].every((end) => messages().some((text) => text.includes(end))),
    );
    expect(messages().length).toBeGreaterThan(1);
    const reply = messages().map(decodeMessage).join('');
    const start = reply.indexOf('«TG-START ') + 1;
    expect(start).toBeGreaterThan(0);
    expect(reply.slice(start, reply.indexOf('», da ', start))).toBe(redactText(telegramText));
    expect(reply).not.toContain(syntheticToken);
    expect(reply).toContain('aspetto te');
    expect(reply).toContain(`in sfondo (continuable) — «${resumableText}»`);
    expect(reply).not.toMatch(/CLI-START|INTERNAL-|OLD-CHAT-TEXT/);
    expect(inst.provider.main()).toHaveLength(0);
    await gateway.stop();
  } finally {
    await inst.cleanup();
    await telegram.close();
  }
}, 60_000);
