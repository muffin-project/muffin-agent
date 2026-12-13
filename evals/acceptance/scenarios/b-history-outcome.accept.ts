import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SessionStore } from '../../../core/session/store.js';
import { install, until } from '../harness.js';
import { privateMessage, startFakeTelegram } from '../telegram.js';

const OWNER_ID = 4242;

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block: unknown) =>
      block && typeof block === 'object' && 'text' in block ? String(block.text) : '',
    )
    .join('\n');
}

it('replays calendar boundaries and the outcome with the original history scope', async () => {
  const tg = await startFakeTelegram();
  const providerPayload = 'private-upstream-fixture-details';
  const failedRequest = 'purple compass at the observatory';
  const strangerRequest = 'different account calling itself Owner';
  const groupRequest = 'copper telescope delivery';
  const groupFollowUp = 'telescope follow-up in the group';
  const followUp = 'Did you see my last request?';
  const earlier = 'last note before local midnight';
  const later = 'first note after local midnight';
  const sameDay = 'second note after local midnight';
  const legacy = 'older transcript note with unverified date';
  const privateDays = [
    '[Data della conversazione: 11 ottobre 2026, 23:30.]',
    '[Data della conversazione: 12 ottobre 2026, 00:30.]',
  ] as const;
  const inst = await install({
    compiled: true,
    failMain: [
      { status: 402, body: { error: { message: providerPayload } } },
      { status: 402, body: { error: { message: providerPayload } } },
    ],
    main: [{ text: 'group reply' }, { text: 'owner follow-up' }, { text: 'new owner reply' }],
    env: { MUFFIN_GATEWAY_TICK_MS: '200', TZ: 'Europe/Rome' },
  });
  try {
    const token = await inst.muffin(['secret', 'set', 'telegram_token'], '123456:fake-history');
    expect(token.code, token.err).toBe(0);
    const enabled = await inst.muffin(['surface', 'enable', 'telegram', '--api-base', tg.url]);
    expect(enabled.code, enabled.err).toBe(0);
    const pairingCode = /\n\s{6}([A-Z0-9-]{4,})\n/.exec(enabled.err)?.[1];
    if (!pairingCode) throw new Error('missing Telegram pairing code');

    const gw = await inst.gateway();
    try {
      await gw.waitFor(/muffin gateway/, 20_000);
      tg.deliver(privateMessage({ id: OWNER_ID }, pairingCode));
      await until(() => {
        const config = JSON.parse(readFileSync(join(inst.home, 'config.json'), 'utf8'));
        return config.surfaces?.telegram?.ownerUserId === OWNER_ID;
      }, 20_000);
      const sessions = new SessionStore(inst.home);
      const ownerSession = sessions.open('owner');
      for (const [id, content, createdAt] of [
        ['calendar-anchor', earlier, '2026-10-11T21:30:00.000Z'],
        ['calendar-boundary', later, '2026-10-11T22:30:00.000Z'],
        ['calendar-same-day', sameDay, '2026-10-11T23:00:00.000Z'],
      ] as const) {
        sessions.append(ownerSession, {
          role: 'user',
          content,
          createdAt,
          surface: 'cli',
          tier: 0,
          traceId: id,
          privateHistoryScope: `telegram:${OWNER_ID}`,
        });
      }
      sessions.append(ownerSession, {
        role: 'user',
        content: legacy,
        createdAt: '2002-05-02T12:00:00.000Z',
        surface: 'cli',
        tier: 0,
      });
      const groupSession = sessions.open('telegram:-100501');
      for (const [content, createdAt] of [
        ['first group calendar note', '2026-10-11T21:30:00.000Z'],
        ['second group calendar note', '2026-10-11T22:30:00.000Z'],
      ] as const) {
        sessions.append(groupSession, {
          role: 'user',
          content,
          createdAt,
          surface: 'telegram',
          tier: 2,
        });
      }
      tg.deliver(privateMessage({ id: OWNER_ID, name: 'Owner' }, failedRequest));
      await until(() => tg.messages().some((m) => m.text.includes('HTTP 402')), 30_000);
      tg.deliver(privateMessage({ id: OWNER_ID + 1, name: 'Owner' }, strangerRequest));
      const tellGroup = (id: number, text: string) =>
        tg.deliver({
          message: {
            message_id: id,
            date: Math.floor(Date.now() / 1000),
            chat: { id: -100_501, type: 'supergroup', title: 'fixture group' },
            from: { id: OWNER_ID, is_bot: false, first_name: 'Owner' },
            text: `@muffin_test_bot ${text}`,
          },
        });
      tellGroup(9002, groupRequest);
      await until(
        () => tg.messages().filter((m) => m.text.includes('HTTP 402')).length === 2,
        30_000,
      );
      tellGroup(9003, groupFollowUp);
      await until(() => tg.messages().some((m) => m.text.includes('group reply')), 30_000);
    } finally {
      await gw.stop();
    }

    const outcomeRow = () =>
      inst.db((db) =>
        db
          .prepare('SELECT * FROM turns WHERE session_id = ? AND input_text = ?')
          .get('owner', failedRequest),
      );
    const originalOutcome = outcomeRow();
    expect(originalOutcome).toMatchObject({ status: 'done', turn_outcome: 'error' });
    const transcriptPath = join(inst.home, 'sessions', 'owner.jsonl');
    const originalHistory = readFileSync(transcriptPath);

    const repl = await inst.muffin(['repl'], `${followUp}\n/exit\n`);
    expect(repl.code, repl.err).toBe(0);
    expect(repl.out).toContain('owner follow-up');
    const requests = inst.provider.main();
    expect(requests).toHaveLength(4);
    expect(requests.every((request) => !request.transcript.includes(strangerRequest))).toBe(true);

    const [telegramOwner, , group, owner] = requests;
    if (!telegramOwner || !group || !owner) throw new Error('missing group or owner request');
    expect(group.transcript).toContain(groupRequest);
    expect(group.transcript).toContain(groupFollowUp);
    expect(group.transcript).not.toContain(failedRequest);
    expect(group.transcript).not.toContain('Esito del turno');
    expect(group.transcript).toContain('[Data della conversazione: 11 ottobre 2026, 21:30.]');
    expect(group.transcript).not.toContain('[Data della conversazione: 11 ottobre 2026, 22:30.]');
    expect(group.transcript).not.toContain(earlier);
    for (const [marker, text] of [
      [privateDays[0], earlier],
      [privateDays[1], later],
    ] as const) {
      expect(owner.transcript.split(marker)).toHaveLength(2);
      expect(telegramOwner.transcript.split(marker)).toHaveLength(2);
      expect(owner.transcript.indexOf(marker)).toBeLessThan(owner.transcript.indexOf(text));
      expect(group.transcript).not.toContain(marker);
    }
    expect(owner.transcript).toContain(sameDay);
    expect(owner.transcript).not.toContain('[Data della conversazione: 12 ottobre 2026, 01:00.]');
    expect(owner.transcript).toContain(legacy);
    expect(owner.transcript).not.toContain('2 maggio 2002');

    const requestIndex = owner.messages.findIndex(
      (m) => m.role === 'user' && messageText(m.content).includes(`[telegram] ${failedRequest}`),
    );
    expect(requestIndex).toBeGreaterThanOrEqual(0);
    const outcome = owner.messages[requestIndex + 1];
    expect(outcome?.role).toBe('user');
    expect(messageText(outcome?.content)).toMatch(
      /Esito del turno \(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\): errore\./,
    );
    for (const absent of [providerPayload, 'HTTP 402', groupRequest]) {
      expect(owner.transcript).not.toContain(absent);
    }
    const telegramRows = originalHistory
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as { surface: string })
      .filter((row) => row.surface === 'telegram');
    expect(telegramRows).toMatchObject([{ role: 'user', content: failedRequest }]);

    const nextOwner = OWNER_ID + 1;
    const rebound = await inst.muffin([
      'surface',
      'enable',
      'telegram',
      '--owner',
      String(nextOwner),
    ]);
    expect(rebound.code, rebound.err).toBe(0);
    const newGateway = await inst.gateway();
    try {
      await newGateway.waitFor(/muffin gateway/, 20_000);
      tg.deliver(privateMessage({ id: nextOwner }, 'Any notes about a purple compass?'));
      await until(() => tg.messages().some((m) => m.text.includes('new owner reply')), 30_000);
    } finally {
      await newGateway.stop();
    }
    const afterRebind = inst.provider.main().at(-1)?.transcript;
    expect(afterRebind).toContain('Any notes about a purple compass?');
    for (const absent of [
      failedRequest,
      followUp,
      'Esito del turno',
      providerPayload,
      ...privateDays,
    ]) {
      expect(afterRebind).not.toContain(absent);
    }
    expect(readFileSync(transcriptPath).subarray(0, originalHistory.length)).toEqual(
      originalHistory,
    );
    expect(outcomeRow()).toEqual(originalOutcome);
  } finally {
    await inst.cleanup();
    await tg.close();
  }
}, 240_000);
