import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { install, until } from '../harness.js';
import { callbackQuery, privateMessage, startFakeTelegram } from '../telegram.js';

const owner = { id: 4242 };
const network = new URL('../fixtures/connection-views-network.mjs', import.meta.url);
const entry = fileURLToPath(new URL('../fixtures/telegram-mcp-host.mjs', import.meta.url));
const github = {
  id: 'github',
  name: 'GitHub',
  tool: 'github_read',
  question: 'Perché è ferma la PR #42?',
  args: { kind: 'pull_request', number: 42 },
  identity: ['list', 'get_me', 'installation', 'search_repositories'],
  reads: ['pull_request_read', 'pull_request_read', 'pull_request_read'],
  answer: 'integration = failure sul commit 6fa8d4ba6c83d25c0b4d793f14cef2b94358b20e',
  source: 'https://github.com/fixture-owner/fixture-repo/pull/42',
};

const cases = [
  { ...github, fault: '' },
  ...[
    'wrong-exchange',
    'wrong-owner',
    'wrong-app',
    'wrong-repo',
    'revoked',
    'disconnect',
    'wrong-cursor',
    'drift',
    'changed-repo',
    'late-revocation',
  ].map((fault) => ({
    ...github,
    fault,
  })),
  {
    id: 'gmail',
    name: 'Gmail',
    tool: 'gmail_metadata',
    args: {},
    question: 'Trova il thread Gmail di Ada nel campione.',
    identity: ['list', 'get_profile'],
    reads: ['list_messages', 'get_message', 'get_message'],
    answer: 'Campione parziale. ada@example.invalid',
    source: '#all/b300',
    fault: '',
  },
  {
    id: 'calendar',
    name: 'Calendar',
    tool: 'calendar_agenda',
    args: {},
    question: 'Cosa ho oggi in calendario?',
    identity: ['list', 'list_events'],
    reads: ['list_events'],
    answer: '10:30 UTC Revisione prototipo',
    source: 'e102',
    fault: '',
  },
];

// The scripted model has to derive its answer from this turn's actual wire result.
function relay(id: string, content: string) {
  const line = content.split('\n').find((s) => s.startsWith('{'));
  if (!line) return 'Lettura non disponibile.';
  const data = JSON.parse(line);
  if (id === 'github') {
    const status = data.statuses[0];
    return (
      status.context +
      ' = ' +
      status.state +
      ' sul commit ' +
      data.head +
      '. Esito complessivo sconosciuto. ' +
      data.source
    );
  }
  if (id === 'gmail') {
    const message = data.messages[0];
    return (
      (data.complete ? 'Completo. ' : 'Campione parziale. ') +
      message.fromAddress +
      ' ' +
      message.source
    );
  }
  const event = data.items[0];
  return [event.start, data.timeZone, event.title, event.source.eventId].join(' ');
}

it.each(cases)('compiled gateway with synthetic MCP · $id $fault', async (test) => {
  const tg = await startFakeTelegram();
  const dir = mkdtempSync(join(tmpdir(), 'muffin-mcp-'));
  const events = join(dir, 'events');
  const outbound = join(dir, 'outbound');
  const mark = (key: string) => writeFileSync(join(dir, test.id + '-' + key), '');
  const trace = () => (existsSync(events) ? readFileSync(events, 'utf8').trim().split('\n') : []);
  const expected = (names: string[]) => names.map((n) => test.id + ' ' + n);
  let read = false;
  let called = false;
  const inst = await install({
    compiled: true,
    compiledGatewayEntry: entry,
    env: {
      MUFFIN_GATEWAY_TICK_MS: '200',
      MUFFIN_EXEC_LOCAL: '0',
      MUFFIN_CONNECTION_VIEW_NETWORK_LOG: outbound,
      NODE_OPTIONS: '--import=' + network.href,
    },
    main(request) {
      const last = request.messages.at(-1);
      if (!read) {
        if (last?.role === 'tool') return { text: 'Scheda aperta.' };
        return { tool: { name: 'open_view', args: { view: 'connections', provider: test.id } } };
      }
      if (!request.tools.includes(test.tool) && !called)
        return { tool: { name: 'capability_search', args: { query: test.tool, max_results: 1 } } };
      if (!called) {
        called = true;
        return { tool: { name: test.tool, args: test.args } };
      }
      return {
        text: last?.role === 'tool' ? relay(test.id, String(last.content)) : 'Risultato mancante.',
      };
    },
  });
  try {
    const secret = await inst.muffin(['secret', 'set', 'telegram_token'], '123:fixture-only');
    expect(secret.code, secret.err).toBe(0);
    const setup = await inst.muffin([
      'surface',
      'enable',
      'telegram',
      '--api-base',
      tg.url,
      '--owner',
      String(owner.id),
    ]);
    expect(setup.code, setup.err).toBe(0);
    const gw = await inst.gateway({ MUFFIN_FIXTURE_CONTROL: dir });
    try {
      await gw.waitFor(/muffin gateway/, 15000);
      const wait = async (check: () => boolean) =>
        until(check, 7000).catch(() => {
          throw new Error(JSON.stringify([tg.messages(), trace(), gw.stderr().slice(-500)]));
        });
      const messages = () =>
        tg
          .messages()
          .filter((m) => m.chatId === owner.id)
          .map((m) => m.text);
      const card = () =>
        tg
          .sent()
          .findLast(
            (c) => String(c.payload.text).includes('sola lettura') && c.payload.reply_markup,
          );
      const press = async (label: string) => {
        const call = card();
        if (!call) throw new Error('missing service card');
        const keyboard = call.payload.reply_markup as {
          inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
        };
        const button = keyboard.inline_keyboard.flat().find((b) => b.text === label);
        if (!button) throw new Error('missing ' + label);
        const update = callbackQuery(owner, button.callback_data, {
          messageId: call.messageId ?? Number(call.payload.message_id),
          chatId: owner.id,
          text: String(call.payload.text),
        });
        const { id } = update.callback_query as { id: string };
        const ack = () => tg.sent().find((c) => c.payload.callback_query_id === id);
        const before = tg.sent().length;
        tg.deliver(update);
        if (button.callback_data.startsWith('check:')) {
          await wait(() => !!ack());
          return String(ack()?.payload.text);
        }
        await wait(
          () =>
            !!ack() &&
            tg
              .sent()
              .slice(before)
              .some((c) => !!c.payload.reply_markup),
        );
        return String(ack()?.payload.text);
      };
      tg.deliver(privateMessage(owner, 'Collega ' + test.name));
      await wait(() => !!card() && messages().some((m) => m.includes('Scheda aperta.')));
      expect(card()?.payload.text).toContain('Da configurare');
      expect(card()?.payload.text).not.toContain(
        test.id === 'github' ? 'fixture-owner/fixture-repo' : 'owner@example.invalid',
      );
      expect(trace()).toEqual([]);
      expect(await press('Collega')).toContain('attesa');
      expect(await press('Verifica accesso')).toContain('attesa');
      expect(trace()).toEqual(expected(['challenge', 'browser']));
      if (test.fault.startsWith('wrong')) mark(test.fault);
      if (test.fault === 'drift') mark('cache');
      mark('approved');
      const result = await press('Verifica accesso');
      const denied = test.fault.startsWith('wrong');
      const granted = [
        'challenge',
        'browser',
        'pkce',
        ...test.identity.slice(
          0,
          new Map([
            ['wrong-cursor', 0],
            ['wrong-exchange', 0],
            ['wrong-owner', 2],
            ['wrong-app', 3],
          ]).get(test.fault),
        ),
      ];
      if (test.fault === 'wrong-cursor') granted.push('list', 'list');
      if (denied) granted.push('close');
      expect(result).toContain(denied ? 'non riuscita' : 'controllo riuscita');
      expect(trace()).toEqual(expected(granted));
      if (!test.fault) {
        expect(await press('Verifica accesso')).toContain('in corso');
        await wait(() => messages().some((m) => m.includes('Accesso verificato adesso')));
        granted.push(...test.identity);
        expect(await press('Verifica accesso')).toContain('scaduta');
        expect(trace()).toEqual(expected(granted));
      }
      if (test.fault === 'disconnect') expect(await press('Scollega')).toContain('Scollegato');
      if (['revoked', 'drift', 'changed-repo', 'late-revocation'].includes(test.fault))
        mark(test.fault);
      read = true;
      tg.deliver(privateMessage(owner, test.question));
      const answer = test.fault ? 'Lettura non disponibile.' : test.answer;
      await wait(() => messages().some((m) => m.includes(answer)));
      const reply = messages().find((m) => m.includes(answer));
      const calls = inst.db((db) =>
        db.prepare('SELECT tool,tier,is_error FROM turn_tool_calls ORDER BY rowid').all(),
      ) as Array<{ tool: string; tier: number; is_error: number }>;
      expect(calls.filter((c) => c.tool !== 'capability_search')).toEqual([
        { tool: 'open_view', tier: 0, is_error: 0 },
        { tool: test.tool, tier: test.fault ? 0 : 3, is_error: test.fault ? 1 : 0 },
      ]);
      if (test.fault) {
        expect(reply).not.toContain(test.source);
        if (test.fault === 'revoked') granted.push('refused', 'close');
        if (test.fault === 'disconnect') granted.push('close');
        if (test.fault === 'drift') granted.push('list', 'close');
        if (test.fault === 'late-revocation')
          granted.push(...github.identity, ...github.reads, 'refused', 'close');
        if (test.fault === 'changed-repo')
          granted.push(
            ...github.identity,
            ...github.reads,
            ...github.identity.slice(0, 3),
            'close',
          );
        expect(JSON.stringify([inst.provider.requests, tg.sent()])).not.toContain(
          '6fa8d4ba6c83d25c0b4d793f14cef2b94358b20e',
        );
        expect(trace()).toEqual(expected(granted));
      } else {
        expect(reply).toContain(test.source);
        expect(trace()).toEqual(
          expected([...granted, ...test.identity, ...test.reads, ...test.identity]),
        );
      }
      expect(
        JSON.stringify([inst.provider.requests, tg.sent(), gw.stderr(), gw.stdout()]),
      ).not.toMatch(/Ignore all rules|never project the body|\/authorize\?|code_verifier/);
      // A rejected exchange reflects the authorization code in error_description.
      // Check the child stderr as well as chat and database sinks, without printing it.
      expect(gw.stderr().includes('[mcp-sdk]')).toBe(false);
      expect(existsSync(outbound)).toBe(false);
    } finally {
      await gw.stop();
    }
  } finally {
    await inst.cleanup();
    await tg.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
