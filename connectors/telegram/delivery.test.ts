import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { TelegramApi, type TelegramApiLike, TelegramError } from './api.js';
import {
  deliverTelegram,
  type TelegramDeliveryPlanPart,
  TelegramDeliveryStore,
} from './delivery.js';
import { UpdateInbox } from './updates.js';

const at = (() => {
  let n = 0;
  return () => `2026-08-25T12:00:${String(n++).padStart(2, '0')}.000Z`;
})();

function sendPart(html: string, index: number): TelegramDeliveryPlanPart {
  return {
    operation: 'send',
    chatId: 42,
    threadId: null,
    replyTo: index === 0 ? 7 : null,
    editMessageId: null,
    html,
  };
}

function apiWith(sendMessage: TelegramApiLike['sendMessage']): TelegramApiLike {
  return { sendMessage } as TelegramApiLike;
}

it('records a guarded Telegram 5xx as uncertain with one outbound request', async () => {
  const db = new DatabaseCtor(':memory:');
  const store = new TelegramDeliveryStore(db);
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(
      Response.json(
        { ok: false, error_code: 503, description: 'unknown delivery result' },
        { status: 503 },
      ),
    );
  try {
    const api = new TelegramApi('fixture', 'https://telegram.invalid', () => true);
    const plan = [sendPart('Muffin si è aggiornato.', 0)];
    expect(await deliverTelegram(store, api, 'one-shot', plan, at, 0, () => true)).toBe(
      'possibly_sent',
    );
    expect(await deliverTelegram(store, api, 'one-shot', plan, at, 0, () => true)).toBe(
      'possibly_sent',
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(store.parts('one-shot')[0]?.status).toBe('possibly_sent');
  } finally {
    fetch.mockRestore();
    db.close();
  }
});

describe('TelegramDeliveryStore — write ahead and crash recovery', () => {
  it('adds its schema to a populated production database without changing the durable inbox', () => {
    const db = new DatabaseCtor(':memory:');
    const inbox = new UpdateInbox(db);
    inbox.accept([{ update_id: 77 }], '2026-08-25T11:59:00.000Z');

    const store = new TelegramDeliveryStore(db);

    expect(inbox.get(77)).toMatchObject({ updateId: 77, turnId: null, settledAt: null });
    expect(store.parts('turn-never-planned')).toEqual([]);
  });

  it('an attempting row becomes possibly_sent after restart, never pending', () => {
    const db = new DatabaseCtor(':memory:');
    const first = new TelegramDeliveryStore(db);
    first.plan('turn-1', [sendPart('answer', 0)], at(), 0);
    expect(first.claim('turn-1', 0, 'attempt-a', at())).toBe(true);

    const afterRestart = new TelegramDeliveryStore(db);

    expect(afterRestart.parts('turn-1')).toMatchObject([
      { status: 'possibly_sent', attemptId: 'attempt-a', html: 'answer' },
    ]);
  });

  it('first writer wins the per-part attempt claim', () => {
    const db = new DatabaseCtor(':memory:');
    const store = new TelegramDeliveryStore(db);
    store.plan('turn-race', [sendPart('answer', 0)], at(), 0);

    expect(store.claim('turn-race', 0, 'winner', at())).toBe(true);
    expect(store.claim('turn-race', 0, 'loser', at())).toBe(false);
    expect(store.parts('turn-race')[0]?.attemptId).toBe('winner');
  });

  it.each([42, 43])('checks the competing plan after a stale empty read (chat %i)', (chatId) => {
    const db = new DatabaseCtor(':memory:');
    try {
      const winner = new TelegramDeliveryStore(db);
      const reader = new TelegramDeliveryStore(db);
      const read = reader.parts.bind(reader);
      vi.spyOn(reader, 'parts').mockImplementationOnce((id, lease) => {
        const empty = read(id, lease);
        winner.plan(id, [sendPart('original', 0), sendPart('suffix', 1)], at(), 1);
        return empty;
      });
      const publish = () =>
        reader.plan('race', [{ ...sendPart('new render', 0), chatId }], at(), 1);
      if (chatId !== 42) expect(publish).toThrow(/altra chat/);
      else expect(publish()).toMatchObject([{ html: 'original' }, { html: 'suffix' }]);
      expect(reader.parts('race')).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it('rolls back a partial first plan before another process can adopt it', () => {
    const db = new DatabaseCtor(':memory:');
    try {
      const store = new TelegramDeliveryStore(db);
      db.exec(`CREATE TEMP TRIGGER omit_last BEFORE INSERT ON telegram_delivery_parts
        WHEN NEW.part_index = 1 BEGIN SELECT RAISE(IGNORE); END`);
      expect(() =>
        store.plan('race', [sendPart('first', 0), sendPart('last', 1)], at(), 0),
      ).toThrow(/piano parziale/);
      expect(store.parts('race')).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('only reconciles a terminal receipt from the current lease', () => {
    const db = new DatabaseCtor(':memory:');
    try {
      const store = new TelegramDeliveryStore(db);
      const id = 'turn-resumed';
      store.plan(id, [sendPart('diagnostic', 0)], at(), 0);
      store.claim(id, 0, 'diagnostic', at());
      store.sent(id, 0, 'diagnostic', 1, at());
      expect(store.recordedOutcome(id, 0)).toBe('sent');
      expect(store.recordedOutcome(id, 1)).toBeUndefined();

      const [first, last] = store.plan(id, [sendPart('first', 0), sendPart('last', 1)], at(), 1);
      if (!first || !last) throw new Error('Expected two parts on the resumed lease');
      store.claim(id, first.partIndex, 'first', at());
      store.sent(id, first.partIndex, 'first', 2, at());
      expect(store.recordedOutcome(id, 1)).toBeUndefined();

      store.claim(id, last.partIndex, 'last', at());
      expect(store.recordedOutcome(id, 1)).toBeUndefined();
      expect(new TelegramDeliveryStore(db).recordedOutcome(id, 1)).toBe('possibly_sent');
    } finally {
      db.close();
    }
  });

  it('recovery keeps the first frozen wire plan byte-for-byte', () => {
    const db = new DatabaseCtor(':memory:');
    const store = new TelegramDeliveryStore(db);
    store.plan('turn-frozen', [sendPart('<b>originale</b>', 0)], at(), 0);

    expect(store.plan('turn-frozen', [sendPart('<i>render nuovo</i>', 0)], at(), 0)).toMatchObject([
      { html: '<b>originale</b>', replyTo: 7, status: 'pending' },
    ]);
  });

  it('a continuation answer on the same turn is a new delivery, not a re-render of the diagnostic', async () => {
    // Un turno continuabile consegna due volte sulla stessa riga: il
    // diagnostico sotto la lease 0, la risposta sotto la lease successiva.
    // Senza la lease nel piano, il secondo invio trovava le parti della
    // prima già `sent`, le saltava e riferiva `sent` senza mandare niente
    // (difetto misurato il 28/09 sulla catena reale «riprendi»).
    const db = new DatabaseCtor(':memory:');
    const store = new TelegramDeliveryStore(db);
    const sendMessage = vi.fn(
      async (_chatId: number, _text: string) => ({ message_id: 7 }) as never,
    );

    await deliverTelegram(
      store,
      apiWith(sendMessage),
      'turn-continuato',
      [sendPart('mi sono fermato qui', 0)],
      at,
      0,
    );
    await expect(
      deliverTelegram(
        store,
        apiWith(sendMessage),
        'turn-continuato',
        [sendPart('ecco la risposta', 0)],
        at,
        1,
      ),
    ).resolves.toBe('sent');

    expect(sendMessage.mock.calls.map((call) => call[1])).toEqual([
      'mi sono fermato qui',
      'ecco la risposta',
    ]);
    expect(store.parts('turn-continuato', 0)).toMatchObject([{ status: 'sent', leaseIndex: 0 }]);
    expect(store.parts('turn-continuato', 1)).toMatchObject([{ status: 'sent', leaseIndex: 1 }]);
  });

  it("recovery replays the lease plan it froze, never the previous lease's message", () => {
    const db = new DatabaseCtor(':memory:');
    const store = new TelegramDeliveryStore(db);
    store.plan('turn-continuato', [sendPart('mi sono fermato qui', 0)], at(), 0);
    store.plan('turn-continuato', [sendPart('ecco la risposta', 0)], at(), 1);

    expect(
      store.plan('turn-continuato', [sendPart('<i>render nuovo</i>', 0)], at(), 1),
    ).toMatchObject([{ html: 'ecco la risposta', leaseIndex: 1, status: 'pending' }]);
  });
});

describe('deliverTelegram — ambiguous effects are terminal', () => {
  it('does not retry when Telegram accepted a message but its response was lost', async () => {
    const db = new DatabaseCtor(':memory:');
    const store = new TelegramDeliveryStore(db);
    let accepted = 0;
    const sendMessage = vi.fn(async () => {
      accepted += 1;
      throw new TypeError('response stream closed');
    });
    const plan = [sendPart('answer', 0)];

    await expect(
      deliverTelegram(store, apiWith(sendMessage), 'turn-unknown', plan, at, 0),
    ).resolves.toBe('possibly_sent');
    await expect(
      deliverTelegram(store, apiWith(sendMessage), 'turn-unknown', plan, at, 0),
    ).resolves.toBe('possibly_sent');

    expect(accepted).toBe(1);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(store.parts('turn-unknown')[0]?.status).toBe('possibly_sent');
  });

  it('an edit Telegram refuses as "not modified" is a delivery, not a failure', async () => {
    // Ogni riavvio del gateway rielabora gli update in sospeso, e l'edit
    // finale riscrive un messaggio identico: la Bot API risponde 400 «message
    // is not modified». Il testo sullo schermo è quello voluto, quindi il
    // pezzo è `sent` con lo stesso message id — non `rejected`, non
    // `possibly_sent`, e senza rilanciare l'errore al chiamante.
    const db = new DatabaseCtor(':memory:');
    const store = new TelegramDeliveryStore(db);
    const editMessageText = vi.fn(async () => {
      throw new TelegramError(
        400,
        'Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message',
      );
    });
    const plan: TelegramDeliveryPlanPart[] = [
      {
        operation: 'edit',
        chatId: 42,
        threadId: null,
        replyTo: null,
        editMessageId: 9001,
        html: 'answer',
      },
    ];

    await expect(
      deliverTelegram(
        store,
        { editMessageText } as unknown as TelegramApiLike,
        'turn-edit-same',
        plan,
        at,
        0,
      ),
    ).resolves.toBe('sent');
    expect(store.parts('turn-edit-same')[0]).toMatchObject({
      status: 'sent',
      telegramMessageId: 9001,
    });

    // Ogni altro 400 resta un rifiuto, come prima.
    const other = vi.fn(async () => {
      throw new TelegramError(400, 'Bad Request: message to edit not found');
    });
    await expect(
      deliverTelegram(
        store,
        { editMessageText: other } as unknown as TelegramApiLike,
        'turn-edit-gone',
        plan,
        at,
        0,
      ),
    ).rejects.toThrow('not found');
    expect(store.parts('turn-edit-gone')[0]?.status).toBe('rejected');
  });

  it('lets one concurrent delivery cross the wire and defers the loser', async () => {
    const db = new DatabaseCtor(':memory:');
    const store = new TelegramDeliveryStore(db);
    let release!: (message: { message_id: number }) => void;
    const sendMessage = vi.fn(
      () =>
        new Promise<{ message_id: number }>((resolve) => {
          release = resolve;
        }) as never,
    );
    const plan = [sendPart('answer', 0)];

    const winner = deliverTelegram(store, apiWith(sendMessage), 'turn-concurrent', plan, at, 0);
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    await expect(
      deliverTelegram(store, apiWith(sendMessage), 'turn-concurrent', plan, at, 0),
    ).resolves.toBe('deferred');
    release({ message_id: 91 });

    await expect(winner).resolves.toBe('sent');
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(store.parts('turn-concurrent')[0]).toMatchObject({
      status: 'sent',
      telegramMessageId: 91,
    });
  });

  it('never replays a confirmed multipart prefix and stops the suffix after an ambiguous part', async () => {
    const db = new DatabaseCtor(':memory:');
    const store = new TelegramDeliveryStore(db);
    const sent: string[] = [];
    const sendMessage = vi.fn(async (_chatId: number, html: string) => {
      sent.push(html);
      if (html === 'part-1') throw new TypeError('accepted, response lost');
      return { message_id: sent.length } as never;
    });
    const plan = ['part-0', 'part-1', 'part-2'].map(sendPart);

    expect(await deliverTelegram(store, apiWith(sendMessage), 'turn-multipart', plan, at, 0)).toBe(
      'possibly_sent',
    );
    expect(await deliverTelegram(store, apiWith(sendMessage), 'turn-multipart', plan, at, 0)).toBe(
      'possibly_sent',
    );

    expect(sent).toEqual(['part-0', 'part-1']);
    expect(store.parts('turn-multipart').map((part) => part.status)).toEqual([
      'sent',
      'possibly_sent',
      'pending',
    ]);
  });

  it('retries only the explicitly rejected part, not an earlier confirmed one', async () => {
    const db = new DatabaseCtor(':memory:');
    const store = new TelegramDeliveryStore(db);
    const sent: string[] = [];
    let rejectOnce = true;
    const sendMessage = vi.fn(async (_chatId: number, html: string) => {
      if (html === 'part-1' && rejectOnce) {
        rejectOnce = false;
        throw new TelegramError(429, 'Too Many Requests', 1);
      }
      sent.push(html);
      return { message_id: sent.length } as never;
    });
    const plan = ['part-0', 'part-1', 'part-2'].map(sendPart);

    await expect(
      deliverTelegram(store, apiWith(sendMessage), 'turn-rejected', plan, at, 0),
    ).rejects.toThrow('429');
    await expect(
      deliverTelegram(store, apiWith(sendMessage), 'turn-rejected', plan, at, 0),
    ).resolves.toBe('sent');

    expect(sent).toEqual(['part-0', 'part-1', 'part-2']);
    expect(sendMessage).toHaveBeenCalledTimes(4);
    expect(store.parts('turn-rejected').map((part) => part.status)).toEqual([
      'sent',
      'sent',
      'sent',
    ]);
  });
});
