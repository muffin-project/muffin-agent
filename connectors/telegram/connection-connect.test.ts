import { describe, expect, it, vi } from 'vitest';
import type {
  CalendarConnectOutcome,
  PreparedCalendarConnect,
} from '../../core/connections/calendar-connect.js';
import { ConnectionConnects } from './connection-connect.js';
import { connectionView } from './connection-views.js';

function prepared(outcome: CalendarConnectOutcome): PreparedCalendarConnect & {
  run: ReturnType<typeof vi.fn>;
} {
  return {
    provider: 'calendar',
    current: () => true,
    run: vi.fn(async (_signal: AbortSignal, browserOpened: () => void) => {
      browserOpened();
      return outcome;
    }),
  };
}

const connected: CalendarConnectOutcome = {
  state: 'connected',
  text: 'Ricevuta · Google Calendar collegato',
};

function setup(outcome: CalendarConnectOutcome = connected) {
  let now = 0;
  const connects = new ConnectionConnects(() => now);
  const sent: { text: string; button?: string | undefined }[] = [];
  const send = vi.fn(
    async (
      text: string,
      button?: { text: string; callback_data?: string },
      confirmReceipt?: (receipt: unknown) => void,
    ) => {
      sent.push({ text, button: button?.text });
      confirmReceipt?.({ message_id: 20 + sent.length, chat: { id: 1, type: 'private' } });
    },
  );
  const issue = (connect: PreparedCalendarConnect, receipt: unknown) => {
    const card = connects.prepare(1, connect);
    card.confirm(receipt);
    return card.button.callback_data as string;
  };
  const ownerReceipt = { message_id: 10, chat: { id: 1, type: 'private' } };
  return {
    connects,
    sent,
    send,
    issue,
    ownerReceipt,
    advance: () => {
      now += 5 * 60_000;
    },
    tap: (data: string, chat = 1, message = 10, retry: PreparedCalendarConnect | null = null) =>
      connects.tap(
        data,
        chat,
        message,
        new AbortController().signal,
        () => true,
        send,
        () => retry,
      ),
    outcome,
  };
}

describe('Calendar one-tap connect button', () => {
  it('tap runs the flow once, announces the Google screen, and sends the receipt', async () => {
    const f = setup();
    const connect = prepared(connected);
    const data = f.issue(connect, f.ownerReceipt);
    expect(f.tap(data)).toContain('Apro la schermata Google');
    // Double tap on the consumed ticket never starts a second flow.
    expect(f.tap(data)).toContain('scaduta');
    await f.connects.drain();
    expect(connect.run).toHaveBeenCalledOnce();
    expect(f.sent.map((entry) => entry.text)).toEqual([
      'Ho aperto la schermata Google sul computer di Muffin: dì sì lì.',
      'Ricevuta · Google Calendar collegato',
    ]);
  });

  it('canary: group, thread, other-chat and unconfirmed receipts never bind a ticket', async () => {
    for (const receipt of [
      { message_id: 10, chat: { id: -100, type: 'group' } },
      { message_id: 10, chat: { id: 1, type: 'private' }, message_thread_id: 7 },
      { message_id: 10, chat: { id: 2, type: 'private' } },
      true,
      undefined,
    ]) {
      const f = setup();
      const connect = prepared(connected);
      const data = f.issue(connect, receipt);
      expect(f.tap(data)).toContain('scaduta');
      await f.connects.drain();
      expect(connect.run).not.toHaveBeenCalled();
    }
  });

  it('canary: a tap from another chat or message, or after expiry, runs nothing', async () => {
    const f = setup();
    const connect = prepared(connected);
    const data = f.issue(connect, f.ownerReceipt);
    expect(f.tap(data, 2, 10)).toContain('scaduta');
    const f2 = setup();
    const connect2 = prepared(connected);
    const data2 = f2.issue(connect2, f2.ownerReceipt);
    expect(f2.tap(data2, 1, 11)).toContain('scaduta');
    const f3 = setup();
    const connect3 = prepared(connected);
    const data3 = f3.issue(connect3, f3.ownerReceipt);
    f3.advance();
    expect(f3.tap(data3)).toContain('scaduta');
    await Promise.all([f.connects.drain(), f2.connects.drain(), f3.connects.drain()]);
    expect(connect.run).not.toHaveBeenCalled();
    expect(connect2.run).not.toHaveBeenCalled();
    expect(connect3.run).not.toHaveBeenCalled();
  });

  it('failure sends a tappable Riprova bound to its own message', async () => {
    const f = setup();
    const failed = prepared({
      state: 'failed',
      kind: 'cancelled',
      text: 'Google Calendar non collegato: schermata scaduta. Tocca Riprova.',
    });
    const retry = prepared(connected);
    const data = f.issue(failed, f.ownerReceipt);
    f.tap(data, 1, 10, retry);
    await f.connects.drain();
    const failure = f.sent.at(-1);
    expect(failure?.button).toBe('Riprova');
    // The retry ticket was bound by the send receipt (message 22: the
    // browser message was 21, the failure message 22).
    const retryData = f.send.mock.calls.at(-1)?.[1]?.callback_data as string;
    expect(f.tap(retryData, 1, 22)).toContain('Apro la schermata Google');
    await f.connects.drain();
    expect(retry.run).toHaveBeenCalledOnce();
    expect(f.sent.at(-1)?.text).toContain('Ricevuta');
  });

  it('disconnected Calendar card: one button and exact hosts, or one blocked line', () => {
    const status = () =>
      ({ provider: 'calendar', state: 'disconnected', reason: 'disconnected' }) as const;
    const ready = connectionView(status, 'calendar', undefined, undefined, {
      button: { text: 'Collega Google Calendar', callback_data: 'conn:x' },
    });
    expect(JSON.stringify(ready.keyboard)).toContain('Collega Google Calendar');
    expect(ready.text).toContain('www.googleapis.com e oauth2.googleapis.com');
    expect(ready.text).toContain('calendario primario, in sola lettura');
    expect(ready.text).not.toMatch(/Passo ancora manuale|console|terminale/i);
    expect(JSON.stringify(ready.keyboard)).not.toContain('console.cloud.google.com');

    const blocked = connectionView(status, 'calendar', undefined, undefined, { blocked: true });
    expect(JSON.stringify(blocked.keyboard)).not.toContain('Collega Google Calendar');
    expect(blocked.text).toContain('www.googleapis.com e oauth2.googleapis.com');
    expect(blocked.text).toContain(
      'Collegamento in un tap non ancora disponibile: Muffin non ha ancora un suo client ' +
        'Google registrato e verificato',
    );
    expect(blocked.text).not.toMatch(/Passo ancora manuale|console|terminale/i);
  });

  it('egress-rollback failure sends a tappable Riprova, not just text', async () => {
    const f = setup();
    const failed = prepared({
      state: 'failed',
      kind: 'egress-rollback',
      text: 'Google Calendar non collegato e non sono riuscito a togliere dalla rete gli host aggiunti da questo tap (www.googleapis.com): potrebbero restare consentiti. Tocca Riprova per riprovare il collegamento.',
    });
    const retry = prepared(connected);
    const data = f.issue(failed, f.ownerReceipt);
    f.tap(data, 1, 10, retry);
    await f.connects.drain();
    expect(f.sent.at(-1)?.button).toBe('Riprova');
    expect(f.sent.at(-1)?.text).toContain('potrebbero restare consentiti');
  });
});
