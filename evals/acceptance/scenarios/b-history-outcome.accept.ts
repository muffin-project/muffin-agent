import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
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

it('replays the outcome only for the same private owner binding', async () => {
  const tg = await startFakeTelegram();
  const providerPayload = 'private-upstream-fixture-details';
  const failedRequest = 'purple compass at the observatory';
  const strangerRequest = 'different account calling itself Owner';
  const groupRequest = 'copper telescope delivery';
  const groupFollowUp = 'telescope follow-up in the group';
  const followUp = 'Did you see my last request?';
  const inst = await install({
    compiled: true,
    failMain: [
      { status: 402, body: { error: { message: providerPayload } } },
      { status: 402, body: { error: { message: providerPayload } } },
    ],
    main: [{ text: 'group reply' }, { text: 'owner follow-up' }, { text: 'new owner reply' }],
    env: { MUFFIN_GATEWAY_TICK_MS: '200' },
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

    const repl = await inst.muffin(['repl'], `${followUp}\n/exit\n`);
    expect(repl.code, repl.err).toBe(0);
    expect(repl.out).toContain('owner follow-up');
    const requests = inst.provider.main();
    expect(requests).toHaveLength(4);
    expect(requests.every((request) => !request.transcript.includes(strangerRequest))).toBe(true);

    const [, , group, owner] = requests;
    if (!group || !owner) throw new Error('missing group or owner request');
    expect(group.transcript).toContain(groupRequest);
    expect(group.transcript).toContain(groupFollowUp);
    expect(group.transcript).not.toContain(failedRequest);
    expect(group.transcript).not.toContain('Esito del turno');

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
    const transcriptPath = join(inst.home, 'sessions', 'owner.jsonl');
    const originalHistory = readFileSync(transcriptPath, 'utf8');
    const telegramRows = originalHistory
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
    for (const absent of [failedRequest, followUp, 'Esito del turno', providerPayload]) {
      expect(afterRebind).not.toContain(absent);
    }
    expect(readFileSync(transcriptPath, 'utf8').startsWith(originalHistory)).toBe(true);
  } finally {
    await inst.cleanup();
    await tg.close();
  }
}, 240_000);
