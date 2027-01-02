import { describe, expect, it, vi } from 'vitest';
import type { AuthReconnectStatus } from '../../core/connections/auth-reconnect.js';
import type {
  CalendarConnectOutcome,
  PreparedCalendarConnect,
} from '../../core/connections/calendar-connect.js';
import type { PreparedConnect } from '../../core/connections/prepared-connect.js';
import { ConnectionConnects } from './connection-connect.js';
import {
  authReconnectCommandArg,
  authReconnectProvider,
  authReconnectView,
  connectionView,
} from './connection-views.js';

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
  it.each(['debug', 'selection'] as const)(
    'Calendar %s failure keeps its Riprova button, as before the shared contract',
    async (kind) => {
      const f = setup();
      const failed = prepared({
        state: 'failed',
        kind,
        text: `Google Calendar non collegato (${kind}). Tocca Riprova.`,
      });
      const retry = prepared(connected);
      const data = f.issue(failed, f.ownerReceipt);
      f.tap(data, 1, 10, retry);
      await f.connects.drain();
      expect(f.sent.at(-1)?.button).toBe('Riprova');
    },
  );

  it('busy answer is provider-generic and does not consume the ticket', async () => {
    const f = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first: PreparedConnect & { run: ReturnType<typeof vi.fn> } = {
      provider: 'chatgpt',
      current: () => true,
      run: vi.fn(async () => {
        await gate;
        return { state: 'connected' as const, text: 'Ricevuta · ChatGPT ricollegato' };
      }),
    };
    const second: PreparedConnect & { run: ReturnType<typeof vi.fn> } = {
      provider: 'xai',
      current: () => true,
      run: vi.fn(async () => ({ state: 'connected' as const, text: 'Ricevuta · xAI' })),
    };
    const firstCard = f.connects.prepare(1, first);
    firstCard.confirm(f.ownerReceipt);
    expect(
      f.connects.tap(
        firstCard.button.callback_data as string,
        1,
        10,
        new AbortController().signal,
        () => true,
        f.send,
        () => null,
      ),
    ).toContain('Apro la schermata ChatGPT');
    const secondCard = f.connects.prepare(1, second);
    secondCard.confirm({ message_id: 11, chat: { id: 1, type: 'private' } });
    const busy = f.connects.tap(
      secondCard.button.callback_data as string,
      1,
      11,
      new AbortController().signal,
      () => true,
      f.send,
      () => null,
    );
    expect(busy).toContain('schermata aperta sul computer di Muffin');
    expect(busy).not.toContain('schermata xAI');
    expect(second.run).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() =>
      expect(f.sent.map((entry) => entry.text)).toContain('Ricevuta · ChatGPT ricollegato'),
    );
    // Same ticket, tapped again after the running consent ended.
    expect(
      f.connects.tap(
        secondCard.button.callback_data as string,
        1,
        11,
        new AbortController().signal,
        () => true,
        f.send,
        () => null,
      ),
    ).toContain('Apro la schermata xAI');
    await f.connects.drain();
    expect(second.run).toHaveBeenCalledOnce();
  });
});

describe('ChatGPT/xAI reconnect button (#1342)', () => {
  function authPrepared(
    provider: 'chatgpt' | 'xai',
    outcome: { state: 'connected'; text: string } | { state: 'failed'; kind: string; text: string },
  ): PreparedConnect & { run: ReturnType<typeof vi.fn> } {
    return {
      provider,
      current: () => true,
      run: vi.fn(async (_signal: AbortSignal, browserOpened: () => void) => {
        browserOpened();
        return outcome;
      }),
    };
  }

  it('tap runs xai, callback is opaque, receipt sent; retry mints same provider', async () => {
    const f = setup();
    const failed = authPrepared('xai', {
      state: 'failed',
      kind: 'cancelled',
      text: 'xAI non ricollegato: schermata scaduta. Tocca Riprova.',
    });
    const retry = authPrepared('xai', { state: 'connected', text: 'Ricevuta · xAI ricollegato' });
    const retryProviders: string[] = [];
    const card = f.connects.prepare(1, failed);
    expect(card.button.text).toBe('Ricollega xAI');
    expect(card.button.callback_data).toMatch(/^conn:[0-9a-f]{32}$/);
    expect(card.button.callback_data).not.toContain('xai');
    card.confirm(f.ownerReceipt);
    const answer = f.connects.tap(
      card.button.callback_data as string,
      1,
      10,
      new AbortController().signal,
      () => true,
      f.send,
      (provider) => {
        retryProviders.push(provider);
        return retry;
      },
    );
    expect(answer).toContain('Apro la schermata xAI');
    await f.connects.drain();
    expect(retryProviders).toEqual(['xai']);
    expect(f.sent.map((entry) => entry.text)).toEqual([
      'Ho aperto la schermata xAI sul computer di Muffin: dì sì lì.',
      'xAI non ricollegato: schermata scaduta. Tocca Riprova.',
    ]);
    expect(f.sent.at(-1)?.button).toBe('Riprova');
    const retryData = f.send.mock.calls.at(-1)?.[1]?.callback_data as string;
    expect(retryData).not.toContain('xai');
    expect(
      f.connects.tap(
        retryData,
        1,
        22,
        new AbortController().signal,
        () => true,
        f.send,
        () => null,
      ),
    ).toContain('Apro la schermata xAI');
    await f.connects.drain();
    expect(retry.run).toHaveBeenCalledOnce();
    expect(f.sent.at(-1)?.text).toContain('Ricevuta · xAI');
  });

  it('canary: group/thread/other-chat receipts and taps run no auth flow', async () => {
    for (const receipt of [
      { message_id: 10, chat: { id: -100, type: 'group' } },
      { message_id: 10, chat: { id: 1, type: 'private' }, message_thread_id: 7 },
      { message_id: 10, chat: { id: 2, type: 'private' } },
    ]) {
      const f = setup();
      const connect = authPrepared('chatgpt', { state: 'connected', text: 'Ricevuta' });
      const card = f.connects.prepare(1, connect);
      expect(card.button.text).toBe('Ricollega ChatGPT');
      card.confirm(receipt);
      expect(
        f.connects.tap(
          card.button.callback_data as string,
          1,
          10,
          new AbortController().signal,
          () => true,
          f.send,
          () => null,
        ),
      ).toContain('scaduta');
      await f.connects.drain();
      expect(connect.run).not.toHaveBeenCalled();
    }
    const f = setup();
    const connect = authPrepared('chatgpt', { state: 'connected', text: 'Ricevuta' });
    const card = f.connects.prepare(1, connect);
    card.confirm(f.ownerReceipt);
    expect(
      f.connects.tap(
        card.button.callback_data as string,
        2,
        10,
        new AbortController().signal,
        () => true,
        f.send,
        () => null,
      ),
    ).toContain('scaduta');
    await f.connects.drain();
    expect(connect.run).not.toHaveBeenCalled();
  });

  it('verify failure goes back to the auth card, not Riprova', async () => {
    const f = setup();
    const connect = authPrepared('chatgpt', {
      state: 'failed',
      kind: 'verify',
      text: 'ChatGPT ricollegato e salvato, ma la verifica non è riuscita.',
    });
    const card = f.connects.prepare(1, connect);
    card.confirm(f.ownerReceipt);
    f.connects.tap(
      card.button.callback_data as string,
      1,
      10,
      new AbortController().signal,
      () => true,
      f.send,
      () => {
        throw new Error('retry must not be minted');
      },
    );
    await f.connects.drain();
    expect(f.sent.at(-1)?.button).toBe('Apri scheda');
    expect(f.send.mock.calls.at(-1)?.[1]?.callback_data).toBe('view:auth:chatgpt');
  });

  it('auth card: button only for needs-login, hosts declared, honest states', () => {
    const status = (state: AuthReconnectStatus['state']): AuthReconnectStatus => ({
      provider: 'chatgpt',
      state,
      hosts: ['auth.openai.com', 'api.openai.com'],
    });
    const button = { text: 'Ricollega ChatGPT', callback_data: 'conn:x' };
    const needs = authReconnectView(status('needs-login'), 'chatgpt', button);
    expect(JSON.stringify(needs.keyboard)).toContain('Ricollega ChatGPT');
    expect(needs.text).toContain('auth.openai.com e api.openai.com');
    expect(needs.text).not.toMatch(/terminale|muffin chatgpt|@/i);
    for (const state of ['usable', 'renewable', 'plan-limited', 'invalid'] as const) {
      const view = authReconnectView(status(state), 'chatgpt', button);
      expect(JSON.stringify(view.keyboard), state).not.toContain('Ricollega ChatGPT');
      expect(view.text, state).not.toMatch(/terminale|muffin chatgpt/i);
    }
    expect(authReconnectView(status('plan-limited'), 'chatgpt').text).toContain('non lo sblocca');
  });

  it('/connetti argument and card callback parse only chatgpt/xai', () => {
    expect(authReconnectCommandArg('/connetti chatgpt')).toBe('chatgpt');
    expect(authReconnectCommandArg('/connetti xai')).toBe('xai');
    expect(authReconnectCommandArg('/connetti@bot XAI')).toBe('xai');
    expect(authReconnectCommandArg('/connetti')).toBeUndefined();
    expect(authReconnectCommandArg('/connetti gmail')).toBeUndefined();
    expect(authReconnectProvider('view:auth:chatgpt')).toBe('chatgpt');
    expect(authReconnectProvider('view:auth:gmail')).toBeUndefined();
    expect(authReconnectProvider('view:calendar')).toBeUndefined();
  });

  it('list rows carry ChatGPT/xAI beside the catalog, catalog unchanged', () => {
    const status = () =>
      ({ provider: 'calendar', state: 'disconnected', reason: 'disconnected' }) as const;
    const view = connectionView(status, undefined, undefined, undefined, undefined, [
      { provider: 'chatgpt', state: 'needs-login', hosts: [] },
      { provider: 'xai', state: 'usable', hosts: [] },
    ]);
    const labels = view.keyboard.flat().map((entry) => entry.text);
    expect(labels).toContain('ChatGPT · Da ricollegare');
    expect(labels).toContain('xAI · Attivo');
    expect(
      view.keyboard.flat().map((entry) => ('callback_data' in entry ? entry.callback_data : '')),
    ).toContain('view:auth:xai');
    // Catalog rows still exactly the four services.
    expect(labels.filter((label) => /GitHub|Gmail|Google Calendar|MCP/.test(label))).toHaveLength(
      4,
    );
  });
});
