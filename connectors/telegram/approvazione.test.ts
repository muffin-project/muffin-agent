import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Update } from '@grammyjs/types';
import DatabaseCtor from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalRequest, LoopDeps } from '../../agent/loop.js';
import { ApprovalStore } from '../../core/approvals/store.js';
import { SessionStore } from '../../core/session/store.js';
import { ModelLane } from '../../core/turns/model-lane.js';
import { TurnStore } from '../../core/turns/store.js';
import { encodeWaitFor } from '../../core/turns/wait.js';
import { type InlineButton, TelegramApi, TelegramError } from './api.js';
import { type ConnectorDeps, rimuoviTastiereOrfane, TelegramConnector } from './connector.js';
import { TelegramDeliveryStore } from './delivery.js';
import { UpdateInbox } from './updates.js';

/**
 * Il dito sul pulsante.
 *
 * L'altra metà della domanda: i pulsanti li manda l'approvatore
 * (`cli/surface.ts`), qui torna la risposta — come un update qualunque, forse
 * a un processo che quel turno non l'ha mai visto.
 *
 * Le cose che devono valere non sono «la decisione viene scritta». Sono che
 * **il pulsante smette sempre di girare** (`answerCallbackQuery` va mandata
 * anche quando la risposta è storta: è il momento in cui l'owner sta
 * guardando per capire se il tocco ha funzionato), e che **la tastiera non
 * risponde a chi non ha fatto la domanda**.
 */

const OWNER = 771001;
const STRANGER = 771002;

function latch(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/**
 * Pump fake timers until `promise` settles.
 *
 * A fixed `advanceTimersByTimeAsync(2_000)` races any backoff scheduled only
 * after fetch/json (or after `stop()`'s first awaits). On a slow runner the
 * advance finishes first, the timeout is then sitting on a clock that is no
 * longer moving, and the 20 s test budget expires. `runAllTimersAsync` is
 * also wrong here: `TelegramApi` arms `AbortSignal.timeout` (~65 s) on every
 * call, and `startPresence` arms a 4 s interval, which would reschedule
 * forever.
 *
 * Advances in small steps, capped, so a short `retry_after` is honoured
 * without jumping to the request timeout.
 */
async function flushUntil<T>(promise: Promise<T>, maxMs = 10_000): Promise<T> {
  let settled = false;
  const tracked = promise.finally(() => {
    settled = true;
  });
  const deadline = Date.now() + maxMs;
  await vi.advanceTimersByTimeAsync(0);
  while (!settled) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`still pending after ${maxMs}ms of fake time`);
    }
    await vi.advanceTimersByTimeAsync(Math.min(25, remaining));
  }
  return tracked;
}

/** Always put the clock and stubs back, even if a hung `stop()` is abandoned. */
async function restoreClock(): Promise<void> {
  try {
    vi.clearAllTimers();
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
}

async function stopStream(stream?: { stop?: () => void | Promise<void> }): Promise<void> {
  const stopping = stream?.stop?.();
  if (stopping === undefined) return;
  try {
    await flushUntil(Promise.resolve(stopping), 10_000);
  } catch {
    // Cleanup must not fail the next case. restoreClock() still runs.
  }
}

const premuto = (
  data: string,
  from = OWNER,
  updateId = 1,
  message?: Record<string, unknown>,
): Update =>
  ({
    update_id: updateId,
    callback_query: {
      id: 'q1',
      from: { id: from, is_bot: false, first_name: 'x' },
      chat_instance: 'ci',
      data,
      message: message ?? {
        message_id: 55,
        date: 0,
        chat: { id: OWNER, type: 'private' },
        text: '⚠ eseguo rm -rf /tmp/x?',
      },
    },
  }) as unknown as Update;

function harness(durable = false) {
  const home = mkdtempSync(join(tmpdir(), 'muffin-appr-tg-'));
  const db = new DatabaseCtor(durable ? join(home, 'muffin.db') : ':memory:');
  const approvals = new ApprovalStore(db);
  const turns = new TurnStore(db);

  const risposte: { id: string; text?: string | undefined }[] = [];
  const spinte: number[] = [];
  const modifiche: { chatId: number; messageId: number; html: string }[] = [];
  /**
   * Ogni chiamata owner-visible del finto Bot API, con la tastiera quando c'è:
   * la trascrizione parla rich, e la domanda deve poter essere letta e
   * ritrovata per messaggio.
   */
  const inviati: {
    method: string;
    chatId?: number;
    messageId?: number;
    text?: string;
    threadId?: unknown;
    keyboard?: unknown;
  }[] = [];
  let nextMessageId = 700;
  const testoDi = (rich: { html?: string; blocks?: unknown[] }): string =>
    typeof rich.html === 'string' ? rich.html : JSON.stringify(rich.blocks ?? []);
  const api = {
    answerCallbackQuery: async (id: string, text?: string) => {
      risposte.push({ id, text });
      return true;
    },
    editMessageText: async (
      chatId: number,
      messageId: number,
      html: string,
      options?: { keyboard?: unknown },
    ) => {
      modifiche.push({ chatId, messageId, html });
      inviati.push({
        method: 'editMessageText',
        chatId,
        messageId,
        text: html,
        ...(options?.keyboard === undefined ? {} : { keyboard: options.keyboard }),
      });
      return true;
    },
    editMessageRichText: async (
      chatId: number,
      messageId: number,
      rich: { html?: string; blocks?: unknown[] },
      options?: { keyboard?: unknown },
    ) => {
      const text = testoDi(rich);
      modifiche.push({ chatId, messageId, html: text });
      inviati.push({
        method: 'editMessageText',
        chatId,
        messageId,
        text,
        ...(options?.keyboard === undefined ? {} : { keyboard: options.keyboard }),
      });
      return true;
    },
    editMessageReplyMarkup: async (chatId: number, messageId: number, keyboard: unknown[] = []) => {
      inviati.push({ method: 'editMessageReplyMarkup', chatId, messageId, keyboard });
      return true;
    },
    sendMessage: async (
      chatId: number,
      html: string,
      options?: { threadId?: unknown; keyboard?: unknown },
    ) => {
      const messageId = nextMessageId++;
      inviati.push({
        method: 'sendMessage',
        chatId,
        messageId,
        text: html,
        ...(options?.threadId === undefined ? {} : { threadId: options.threadId }),
        ...(options?.keyboard === undefined ? {} : { keyboard: options.keyboard }),
      });
      return { message_id: messageId, date: 0, chat: { id: chatId, type: 'private' } } as never;
    },
    sendRichMessage: async (
      chatId: number,
      rich: { html?: string; blocks?: unknown[] },
      options?: { threadId?: unknown; keyboard?: unknown },
    ) => {
      const messageId = nextMessageId++;
      inviati.push({
        method: 'sendMessage',
        chatId,
        messageId,
        text: testoDi(rich),
        ...(options?.threadId === undefined ? {} : { threadId: options.threadId }),
        ...(options?.keyboard === undefined ? {} : { keyboard: options.keyboard }),
      });
      return { message_id: messageId, date: 0, chat: { id: chatId, type: 'private' } } as never;
    },
    sendMessageDraft: async () => true,
    sendRichMessageDraft: async () => true,
    deleteMessage: async () => true,
    sendChatAction: async () => true,
  } as unknown as TelegramApi;

  const loop = {
    provider: { kind: 'openai-compat' as const, chat: async () => ({}) as never },
    profile: { iterationCap: 2 },
    model: 't',
    tools: [],
    decide: () => ({ effect: 'allow' as const }),
    tracer: { start: () => ({ traceId: 't', setAttributes: () => {}, end: () => {} }) },
    sessions: new SessionStore(home),
    turns,
    budgetExhausted: () => false,
    systemPrompts: { owner: 'x', group: 'x' },
  } as unknown as LoopDeps;

  const connector = new TelegramConnector({
    loop,
    sessions: loop.sessions,
    lane: new ModelLane(),
    inbox: new UpdateInbox(db),
    delivery: new TelegramDeliveryStore(db),
    api,
    approvals,
    onWork: () => spinte.push(1),
    config: { token: 't', ownerUserId: OWNER, ownerChatId: OWNER },
  });
  return { connector, approvals, turns, risposte, modifiche, spinte, inviati, api, db, home };
}

async function deliver(h: ReturnType<typeof harness>, updates: Update[]): Promise<void> {
  const inbox = (h.connector as unknown as { deps: { inbox: UpdateInbox } }).deps.inbox;
  inbox.accept(updates, new Date().toISOString());
  await (h.connector as unknown as { drain: () => Promise<void> }).drain();
}

function creaTurno(h: ReturnType<typeof harness>, replyTo?: Record<string, unknown>) {
  // `create` restituisce la riga già reclamata (`running`), con il suo token:
  // è la forma che ha un turno mentre sta girando, cioè il momento in cui il
  // kernel decide di chiedere.
  return h.turns.create({
    id: 'a'.repeat(32),
    principal: { kind: 'owner', connector: 'telegram', externalId: String(OWNER) },
    tenant: 'host',
    surface: 'telegram',
    sessionId: `telegram:${OWNER}`,
    model: 't',
    messages: [],
    taint: 0,
    ...(replyTo === undefined ? {} : { replyTo }),
    counters: {
      iterations: 1,
      recoveriesUsed: 0,
      transportRetriesLeft: 2,
      truncationsUsed: 0,
      toolCallsMade: 1,
      nudgedForCompletion: false,
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      spentUsd: 0,
      resumes: 0,
      contextBuilt: true,
    },
  });
}

/** Una riga sospesa come la scrive il loop quando la domanda parte. */
function turnoInAttesa(
  h: ReturnType<typeof harness>,
  replyTo?: Record<string, unknown>,
): { turnId: string; approvalId: string } {
  const record = creaTurno(h, replyTo);
  const turnId = record.id;
  const approvalId = h.approvals.ask(
    { turnId, capability: 'sys.shell', resource: 'rm -rf /tmp/x', prompt: 'eseguo?', taint: 0 },
    new Date(),
  );
  h.turns.suspend(
    turnId,
    {
      messages: [],
      taint: 0,
      counters: record.counters,
      wakeAt: new Date(Date.now() + 3_600_000).toISOString(),
      waitFor: `approval:${approvalId}`,
    },
    record.claimToken,
  );
  return { turnId, approvalId };
}

afterEach(async () => {
  await restoreClock();
});

describe('standalone approvals after a Work reply', () => {
  it.each([
    { fault: 'rich rejection', status: 400, revoke: true, wire: ['sendRichMessage'] },
    { fault: 'confirmed rate limit', status: 429, revoke: true, wire: ['sendRichMessage'] },
    { fault: 'legacy prefix accepted', status: 200, revoke: true, wire: ['sendMessage'] },
    { fault: 'rate limit while bound', status: 429, revoke: false, wire: ['sendRichMessage'] },
    {
      fault: 'rich rejection while bound',
      status: 400,
      revoke: false,
      wire: ['sendRichMessage', 'sendMessage'],
    },
  ])('checks live authority at the Bot API boundary: $fault', async ({ status, revoke, wire }) => {
    const h = harness();
    vi.useFakeTimers();
    try {
      const deps = (h.connector as unknown as { deps: ConnectorDeps }).deps;
      let bound = true;
      const decide = vi.fn((input: Parameters<LoopDeps['decide']>[0]) => {
        if (!bound) throw new Error('Reply policy was evaluated before checking the binding');
        return deps.loop.decide(input);
      });
      const connector = new TelegramConnector({
        ...deps,
        api: new TelegramApi('test'),
        loop: { ...deps.loop, workMessageOwner: () => (bound ? { userId: OWNER } : {}), decide },
      });
      const replyTo = { chatId: OWNER, messageId: 5, channel: `telegram:${OWNER}` };
      const turn = creaTurno(h, replyTo);
      const waitFor = encodeWaitFor({
        kind: 'owner_reply',
        id: 'b'.repeat(64),
        question: 'Which file?',
      });
      expect(
        h.turns.suspend(
          turn.id,
          {
            messages: [],
            taint: turn.taint,
            counters: turn.counters,
            waitFor,
            wakeAt: new Date(Date.now() + 60_000).toISOString(),
          },
          turn.claimToken,
        ),
      ).toBe(true);
      expect(
        h.turns.answerOwnerQuestion(
          turn.id,
          waitFor,
          [{ role: 'user', content: 'The report.' }],
          () => {},
        ),
      ).toBe(true);
      const resumed = h.turns.claim(turn.id)!;
      expect(resumed).toMatchObject({ status: 'running', ownerQuestionFinal: true });

      const request = {
        capability: 'sys.shell',
        prompt: 'Approve this action?',
        taint: 0,
        resource: status === 200 ? 'x'.repeat(9_000) : 'read the report',
      } as const;
      const approvalId = h.approvals.ask({ ...request, turnId: turn.id }, new Date());
      const where = { surface: 'telegram', turnId: turn.id, replyTo, approvalId } as const;
      const calls: { method: string; keyboard: boolean }[] = [];
      // Stub before resumeStream: startPresence would otherwise call the real
      // Bot API (and arm a 65s AbortSignal.timeout) before fetch is faked.
      vi.stubGlobal('fetch', async (url: string, init: { body: string }) => {
        const method = url.split('/').at(-1)!;
        if (method === 'sendChatAction') {
          return Response.json({ ok: true, result: true });
        }
        const payload = JSON.parse(init.body);
        calls.push({
          method,
          keyboard: payload.reply_markup !== undefined,
        });
        if (calls.length === 1) {
          if (revoke) bound = false;
          if (status !== 200)
            return Response.json(
              {
                ok: false,
                error_code: status,
                description: 'Rejected',
                parameters: { retry_after: 0 },
              },
              { status },
            );
        }
        return Response.json({ ok: true, result: { message_id: 700 + calls.length } });
      });
      const stream = connector.resumeStream(resumed);
      expect(stream).toBeDefined();
      expect(stream?.onProgress).toBeUndefined();

      const pending = connector.approval(request, where).catch((error: unknown) => error);
      const outcome = await flushUntil(pending);
      expect(calls).toEqual(wire.map((method) => ({ method, keyboard: status !== 200 })));
      expect(decide).toHaveBeenCalled();
      if (status === 429) expect(outcome).toMatchObject({ status: 429 });
      else expect(outcome).toBe(revoke ? 'unavailable' : 'asked');
      expect(h.approvals.get(approvalId)).toMatchObject({
        telegramQuestionPending: false,
        questionMessageIds: wire.length > 1 ? [702] : [],
      });

      // A pending receipt must not bypass a revoked binding, nor may the
      // reply policy be evaluated for a stale recipient.
      bound = false;
      decide.mockClear();
      expect(h.approvals.beginTelegramQuestion(approvalId, turn.id)).toBe(true);
      await expect(connector.approval(request, where)).resolves.toBe('unavailable');
      expect(decide).not.toHaveBeenCalled();
      expect(calls).toHaveLength(wire.length);
      await stopStream(stream);
    } finally {
      await restoreClock();
      h.db.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });
});

describe('un pulsante premuto dall owner', () => {
  it.each([
    { status: 502, body: { ok: false, description: 'Bad Gateway' } },
    // No error_code: a 429 without it is an unreadable/uncertain receipt, not a
    // confirmed rate limit, so TelegramApi does not retry. retry_after is still
    // declared so a regression that started retrying would wait a known window
    // instead of the implicit 2s default.
    {
      status: 429,
      body: {
        ok: false,
        description: 'Too Many Requests',
        parameters: { retry_after: 1 },
      },
    },
    { status: 200, body: { description: 'Malformed response' } },
  ])(
    'keeps the original approval button actionable after an uncertain HTTP $status receipt',
    async ({ status, body }) => {
      const h = harness();
      const deps = (h.connector as unknown as { deps: ConnectorDeps }).deps;
      const connector = new TelegramConnector({ ...deps, api: new TelegramApi('test') });
      const replyTo = { chatId: OWNER, messageId: 5 };
      const { turnId, approvalId } = turnoInAttesa(h, replyTo);
      const messageId = 700;
      const keyboards: InlineButton[][][] = [];
      const fetch = vi.fn(async (url: string, init: { body: string }) => {
        if (url.endsWith('/sendRichMessage') || url.endsWith('/sendMessage')) {
          const payload = JSON.parse(init.body) as {
            reply_markup: { inline_keyboard: InlineButton[][] };
          };
          keyboards.push(payload.reply_markup.inline_keyboard);
          if (keyboards.length === 1) return Response.json(body, { status });
          return Response.json({ ok: true, result: { message_id: messageId + 1 } });
        }
        return Response.json({ ok: true, result: true });
      });
      vi.stubGlobal('fetch', fetch);
      vi.useFakeTimers();
      let stream: ReturnType<TelegramConnector['resumeStream']> | undefined;
      try {
        // Presence starts a sendChatAction on the real TelegramApi; stub first
        // so that call cannot hang on the network under a 65s fake timeout.
        stream = connector.resumeStream(h.turns.get(turnId)!);
        expect(stream).toBeDefined();
        const request = {
          capability: 'sys.shell',
          prompt: 'Approva questa azione?',
          taint: 0,
        } as const;
        const where = { surface: 'telegram', turnId, replyTo, approvalId } as const;
        await expect(flushUntil(connector.approval(request, where))).resolves.toBe('asked');
        await expect(connector.approval(request, where)).resolves.toBe('asked');
        expect(keyboards).toHaveLength(1);
        expect(h.approvals.get(approvalId)?.questionMessageIds).toEqual([]);

        const first = keyboards[0]?.[0]?.[0];
        const button = first && 'callback_data' in first ? first.callback_data : undefined;
        if (button !== `ok:${approvalId}`)
          throw new Error('The original message is missing its approval button');
        const callback = deliver({ ...h, connector }, [
          premuto(button, OWNER, 1, {
            message_id: messageId,
            date: 0,
            chat: { id: OWNER, type: 'private' },
            text: request.prompt,
          }),
        ]);
        await flushUntil(callback);
        expect(h.approvals.get(approvalId)?.decision).toBe('allow');
        expect(h.turns.get(turnId)?.status).toBe('runnable');
        expect(keyboards).toHaveLength(1);
      } finally {
        try {
          await stopStream(stream);
        } finally {
          await restoreClock();
          h.db.close();
          rmSync(h.home, { recursive: true, force: true });
        }
      }
    },
  );

  it.each(['hosted', 'standalone'] as const)(
    '%s lost receipt: no duplicate on re-ask or restart, and the original button works',
    async (route) => {
      const h = harness(true);
      const { turnId, approvalId } = turnoInAttesa(h, { chatId: OWNER, messageId: 5 });
      const stream =
        route === 'hosted' ? h.connector.resumeStream(h.turns.get(turnId)!) : undefined;
      const request = {
        capability: 'sys.shell',
        prompt: 'Approva questa azione?',
        taint: 0,
      } as const;
      const where = {
        surface: 'telegram',
        turnId,
        replyTo: { chatId: OWNER, messageId: 5 },
        approvalId,
      } as const;
      const sent = h.api.sendRichMessage.bind(h.api);
      const restartedDb = new DatabaseCtor(h.db.name);
      const deps = (h.connector as unknown as { deps: ConnectorDeps }).deps;
      const restarted = new TelegramConnector({
        ...deps,
        approvals: new ApprovalStore(restartedDb),
      });
      const entered = latch();
      const lost = latch();
      h.api.sendRichMessage = async (...args) => {
        await sent(...args);
        entered.resolve();
        if (h.inviati.filter((call) => call.method === 'sendMessage').length === 1)
          await lost.promise;
        throw new TelegramError(0, 'response lost after send');
      };
      const first = h.connector.approval(request, where);
      const firstOutcome = Promise.allSettled([first]);
      try {
        await entered.promise;
        // A different connection observes the barrier before the first send returns.
        await expect(restarted.approval(request, where)).resolves.toBe('asked');
        lost.resolve();
        await expect(first).resolves.toBe('asked');
        await expect(h.connector.approval(request, where)).resolves.toBe('asked');
        await expect(restarted.approval(request, where)).resolves.toBe('asked');
        const questions = h.inviati.filter((call) => call.method === 'sendMessage');
        expect(questions).toHaveLength(1);
        expect(questions[0]?.keyboard).toBeDefined();

        await deliver(h, [
          premuto(`ok:${approvalId}`, OWNER, 1, {
            message_id: questions[0]?.messageId,
            date: 0,
            chat: { id: OWNER, type: 'private' },
            text: questions[0]?.text,
          }),
        ]);
        expect(h.turns.get(turnId)?.status).toBe('runnable');
        expect(h.risposte).toHaveLength(1);
        expect(
          h.inviati.some(
            (call) =>
              call.method === 'editMessageText' &&
              call.messageId === questions[0]?.messageId &&
              Array.isArray(call.keyboard) &&
              call.keyboard.length === 0 &&
              call.text?.includes('consentito'),
          ),
        ).toBe(true);
      } finally {
        lost.resolve();
        await firstOutcome;
        await stream?.stop?.();
        restartedDb.close();
        h.db.close();
        rmSync(h.home, { recursive: true, force: true });
      }
    },
  );

  it('sends the result on a new message when the approval receipt edit outlives stop', async () => {
    vi.useFakeTimers();
    const h = harness();
    const replyTo = { chatId: OWNER, messageId: 5 };
    const { turnId, approvalId } = turnoInAttesa(h, replyTo);
    const stream = h.connector.resumeStream(h.turns.get(turnId)!)!;
    const late = latch();
    try {
      await expect(
        h.connector.approval(
          { capability: 'sys.shell', prompt: 'Approva questa azione?', taint: 0 },
          { surface: 'telegram', turnId, replyTo, approvalId },
        ),
      ).resolves.toBe('asked');
      const question = h.inviati.find((call) => call.method === 'sendMessage')!;
      await deliver(h, [premuto(`ok:${approvalId}`)]);
      const edit = h.api.editMessageRichText.bind(h.api);
      const receipt = vi.fn(async (...args: Parameters<typeof edit>) => {
        if (!JSON.stringify(args[2]).includes('FINAL RESULT')) await late.promise;
        return edit(...args);
      });
      h.api.editMessageRichText = receipt;

      const stopping = stream.stop?.();
      await flushUntil(Promise.resolve(stopping));
      expect(receipt).toHaveBeenCalledWith(
        OWNER,
        question.messageId,
        expect.anything(),
        expect.anything(),
      );
      await h.connector.deliverTo(turnId, replyTo, 'FINAL RESULT');
      late.resolve();
      await vi.advanceTimersByTimeAsync(0);

      const result = h.inviati.find((call) => call.text?.includes('FINAL RESULT'));
      expect(result).toMatchObject({ method: 'sendMessage' });
      expect(result?.messageId).not.toBe(question.messageId);
      expect(h.inviati.at(-1)).toMatchObject({
        method: 'editMessageText',
        messageId: question.messageId,
        text: expect.stringContaining('consentito'),
      });
    } finally {
      late.resolve();
      await restoreClock();
    }
  });

  it('scrive la decisione, chiude il pulsante, e riporta il turno eseguibile', async () => {
    const h = harness();
    const { turnId, approvalId } = turnoInAttesa(h);

    await deliver(h, [premuto(`ok:${approvalId}`)]);

    expect(h.approvals.get(approvalId)?.decision).toBe('allow');
    expect(h.risposte[0]).toEqual({ id: 'q1', text: 'Consentito.' });
    // Da `waiting` a `runnable`: a farlo girare è la corsia, non il connettore
    // — che però le dice di guardare subito, invece di far aspettare mezzo
    // minuto chi ha appena premuto.
    expect(h.turns.get(turnId)?.status).toBe('runnable');
    expect(h.spinte).toHaveLength(1);
  });

  it('e un rifiuto è un rifiuto, non un silenzio', async () => {
    const h = harness();
    const { approvalId } = turnoInAttesa(h);

    await deliver(h, [premuto(`no:${approvalId}`)]);

    expect(h.approvals.get(approvalId)?.decision).toBe('deny');
    expect(h.risposte[0]?.text).toBe('Rifiutato.');
  });

  /**
   * Una tastiera che resta premibile dopo la risposta invita a rispondere due
   * volte a una domanda già chiusa. Il messaggio dice cosa è stato deciso, e i
   * pulsanti spariscono perché `editMessageText` non li rimanda.
   */
  it('il messaggio dice cosa è stato deciso, e i pulsanti spariscono', async () => {
    const h = harness();
    const { approvalId } = turnoInAttesa(h);

    await deliver(h, [premuto(`ok:${approvalId}`)]);

    expect(h.modifiche[0]?.messageId).toBe(55);
    expect(h.modifiche[0]?.html).toContain('consentito');
    expect(h.modifiche[0]?.html).toContain('eseguo rm -rf /tmp/x?');
    // La tastiera si toglie nella stessa chiamata che scrive il verdetto:
    // senza l'asserzione, togliere `keyboard: []` dal produttore non farebbe
    // fallire niente (reperto del judge).
    const verdetto = h.inviati.find((c) => c.method === 'editMessageText' && c.messageId === 55);
    expect(verdetto?.keyboard).toEqual([]);
  });

  /**
   * La domanda di ripiego parte ricca (`present`): il messaggio del callback
   * non ha `text`, solo `rich_message`. Guardare solo `text` salterebbe
   * l'edit — e la tastiera resterebbe premibile su una domanda chiusa
   * (reperto bloccante del judge, 30/09).
   */
  it('una domanda partita ricca non ha `text`: il verdetto la legge dai blocchi, la tastiera sparisce', async () => {
    const h = harness();
    const { approvalId } = turnoInAttesa(h);

    await deliver(h, [
      premuto(`ok:${approvalId}`, OWNER, 1, {
        message_id: 55,
        date: 0,
        chat: { id: OWNER, type: 'private' },
        rich_message: { blocks: [{ type: 'paragraph', text: '⚠ eseguo rm -rf /tmp/x?' }] },
      }),
    ]);

    expect(h.modifiche[0]?.messageId).toBe(55);
    expect(h.modifiche[0]?.html).toContain('consentito');
    expect(h.modifiche[0]?.html).toContain('eseguo rm -rf /tmp/x?');
    const verdetto = h.inviati.find((c) => c.method === 'editMessageText' && c.messageId === 55);
    expect(verdetto?.keyboard).toEqual([]);
  });

  /**
   * #760 — il verdetto di ripiego in un topic resta nel topic.
   *
   * Una domanda di ripiego partita ricca dentro un topic di forum, il cui
   * verdetto ri-renderizzato supera il tetto di compatibilità (8192): il
   * primo pezzo è un `editMessageText` (gli edit non portano thread, giusto
   * così) ma i pezzi in coda sono `sendMessage` — e senza thread finirebbero
   * in *General*. Falsificatore: togliere `threadId` dal target di `present`
   * in `handleCallback` deve far fallire questo test (e nessun altro).
   */
  it('un verdetto oltre il tetto in un topic: ogni `sendMessage` di coda porta il thread', async () => {
    const h = harness();
    const { approvalId } = turnoInAttesa(h);

    const THREAD = 77;
    // Oltre il tetto di compatibilità: il verdetto non parte ricco — il
    // primo pezzo riusa il messaggio, la coda sono `sendMessage`.
    const domandaLunga = `⚠ eseguo rm -rf /tmp/x?\n${'x'.repeat(9000)}`;
    await deliver(h, [
      premuto(`ok:${approvalId}`, OWNER, 1, {
        message_id: 55,
        date: 0,
        chat: { id: OWNER, type: 'private' },
        message_thread_id: THREAD,
        text: domandaLunga,
      }),
    ]);

    expect(h.approvals.get(approvalId)?.decision).toBe('allow');
    // Il primo pezzo riusa il messaggio: è un edit, e gli edit non portano thread.
    expect(h.inviati[0]?.method).toBe('editMessageText');
    expect(h.inviati[0]?.messageId).toBe(55);
    const coda = h.inviati.filter((c) => c.method === 'sendMessage');
    expect(coda.length).toBeGreaterThan(0);
    for (const pezzo of coda) expect(pezzo.threadId).toBe(THREAD);
  });
});

describe('il pulsante smette sempre di girare', () => {
  it.each(['ok', 'no'])(
    'releases the answered Work before Telegram acknowledges %s and leaves the next wait alone',
    async (verb) => {
      const h = harness();
      const { turnId, approvalId } = turnoInAttesa(h);
      let beforeAck: string | undefined;
      let secondId: string | undefined;
      vi.spyOn(h.api, 'answerCallbackQuery').mockImplementation(async () => {
        // Another lane tick can complete a step while the Bot API is in flight.
        beforeAck = h.turns.get(turnId)?.status;
        const resumed = h.turns.claim(turnId);
        if (!resumed) return false;
        secondId = h.approvals.ask(
          { turnId, capability: 'sys.shell', resource: 'echo second', prompt: 'second?', taint: 0 },
          new Date(),
        );
        return h.turns.suspend(
          turnId,
          {
            messages: [],
            taint: 0,
            counters: resumed.counters,
            wakeAt: new Date(Date.now() + 3_600_000).toISOString(),
            waitFor: encodeWaitFor({ kind: 'approval', id: secondId }),
          },
          resumed.claimToken,
        );
      });
      await deliver(h, [premuto(`${verb}:${approvalId}`)]);
      expect.soft(beforeAck).toBe('runnable');
      expect(h.approvals.get(approvalId)?.decision).toBe(verb === 'ok' ? 'allow' : 'deny');
      expect(secondId).toBeDefined();
      expect(h.approvals.open(turnId)?.id).toBe(secondId);
      expect(h.turns.get(turnId)).toMatchObject({
        status: 'waiting',
        waitFor: `approval:${secondId}`,
      });
      expect(h.spinte).toHaveLength(1);
    },
  );

  /**
   * Finché `answerCallbackQuery` non arriva, il client mostra il pulsante che
   * gira. Vale soprattutto per i casi storti: è lì che l'owner sta guardando
   * per capire se il tocco ha funzionato.
   */
  it('anche quando la domanda era già stata risposta', async () => {
    const h = harness();
    const { approvalId } = turnoInAttesa(h);
    h.approvals.decide(approvalId, 'allow', new Date());

    await deliver(h, [premuto(`no:${approvalId}`)]);

    expect(h.risposte[0]?.text).toContain('già risposto');
    // E la prima risposta resta quella buona.
    expect(h.approvals.get(approvalId)?.decision).toBe('allow');
  });

  it('e quando quella domanda non esiste più', async () => {
    const h = harness();
    await deliver(h, [premuto('ok:deadbeefdeadbeef')]);
    expect(h.risposte[0]?.text).toContain('non esiste più');
  });

  it('e quando il pulsante porta qualcosa che non abbiamo scritto noi', async () => {
    const h = harness();
    await deliver(h, [premuto('ok:../../etc/passwd')]);
    expect(h.risposte[0]?.text).toContain('Non so a cosa si riferisca');
  });
});

describe('la tastiera non risponde a chi non ha fatto la domanda', () => {
  /**
   * In un gruppo quei pulsanti li vedono tutti. Un estraneo che ne preme uno
   * riceve la stessa risposta vuota di un pulsante scaduto: non gli si
   * conferma che era una domanda vera, fatta a qualcun altro.
   */
  it('uno sconosciuto non decide niente, e non scopre niente', async () => {
    const h = harness();
    const { turnId, approvalId } = turnoInAttesa(h);

    await deliver(h, [premuto(`ok:${approvalId}`, STRANGER)]);

    expect(h.approvals.get(approvalId)?.decision).toBeNull();
    expect(h.turns.get(turnId)?.status).toBe('waiting');
    // E nessuna corsia svegliata per niente.
    expect(h.spinte).toEqual([]);
    // Risposto sì — il pulsante non deve girare per sempre — ma senza testo:
    // nemmeno «non sei autorizzato», che confermerebbe che c'è qualcosa.
    expect(h.risposte).toEqual([{ id: 'q1', text: undefined }]);
  });
});

/**
 * #746 — un Turn ripreso che sospende di nuovo su un'approvazione resta vivo.
 *
 * Il difetto: `makeLaneRunner` chiude sempre il sink nel suo `finally`, anche
 * quando la ripresa torna `suspended` su un'approvazione. Da quando la domanda
 * vive sul messaggio del turno (#737), `transcript.stop()` con una domanda
 * pendente toglie la tastiera per costruzione: la seconda approvazione di un
 * turno ripreso restava visibile ma non azionabile, e il passo non si
 * risolveva più. Il percorso fresco ha la guardia (`apriIlVivo.ran` tiene
 * aperta la trascrizione); quello ripreso no.
 *
 * Il test guida il percorso reale: AttachStream del connettore → approvatore
 * reale (la domanda compare sul messaggio del turno) → finalizzazione del
 * sink come la fa la lane → decisione dell'owner → stesso passo, stesso
 * messaggio, stesso turno svegliato.
 */
describe('#746 — un turno ripreso che sospende di nuovo resta approvabile', () => {
  it('la tastiera resta viva, la decisione risolve lo stesso passo, il turno riprende', async () => {
    const h = harness();
    const { turnId } = turnoInAttesa(h, { chatId: OWNER, messageId: 5 });

    // La corsia riprende il turno sospeso: l'AttachStream reale apre la
    // trascrizione sull'indirizzo durevole della riga.
    const stream = h.connector.resumeStream(h.turns.get(turnId)!);
    expect(stream).toBeDefined();

    // Il turno ripreso chiede una seconda approvazione: è l'approvatore reale,
    // e la domanda deve comparire sul messaggio del turno con la tastiera.
    const request: ApprovalRequest = {
      capability: 'sys.shell.write',
      prompt: 'non si torna indietro: cambia questa macchina — sys.shell.write',
      resource: 'command: echo ciao',
      taint: 0,
    };
    const secondId = h.approvals.ask(
      {
        turnId,
        capability: request.capability,
        resource: request.resource,
        prompt: request.prompt,
        taint: 0,
      },
      new Date(),
    );
    await expect(
      h.connector.approval(request, {
        surface: 'telegram',
        turnId,
        replyTo: { chatId: OWNER, messageId: 5 },
        approvalId: secondId,
      }),
    ).resolves.toBe('asked');
    const domanda = h.inviati.find((c) => c.method === 'sendMessage' && c.keyboard !== undefined);
    expect(domanda).toBeDefined();
    const askMessageId = domanda!.messageId!;

    // La finalizzazione dell'AttachStream, come la fa `makeLaneRunner` quando
    // `resumeTurn` torna `suspended`.
    await stream!.stop?.();

    // La tastiera non è stata tolta: la domanda è ancora azionabile.
    const rimosse = h.inviati.filter(
      (c) =>
        c.method === 'editMessageReplyMarkup' &&
        Array.isArray(c.keyboard) &&
        c.keyboard.length === 0,
    );
    expect(rimosse).toEqual([]);

    // L'owner decide: lo stesso passo si risolve, nello stesso messaggio, e il
    // turno viene svegliato. L'edit della trascrizione è rate-limited
    // (`editEveryMs`), quindi si attende che parta.
    await deliver(h, [premuto(`ok:${secondId}`)]);
    expect(h.approvals.get(secondId)?.decision).toBe('allow');
    const scadenza = Date.now() + 3_000;
    const risolto = (): boolean =>
      h.modifiche.some(
        (m) => m.messageId === askMessageId && m.html.includes('comando: consentito'),
      );
    while (!risolto() && Date.now() < scadenza) await new Promise((r) => setTimeout(r, 50));
    expect(risolto()).toBe(true);
    expect(h.spinte.length).toBeGreaterThan(0);
  });
});

/**
 * #742 — un tocco su una domanda ritirata non decide niente.
 *
 * Il turno è finito mentre la domanda era aperta: il registro l'ha ritirata.
 * Il pulsante può ancora essere sullo schermo (una bolla di ripiego, un
 * client che non ha aggiornato): il tocco deve togliere la tastiera e dire
 * che non serve più, mai scrivere «consentito» per un turno che non c'è.
 */
describe('#742 — una domanda ritirata non decide', () => {
  it('risponde che non serve più, toglie la tastiera, non sveglia il turno', async () => {
    const h = harness();
    const { turnId, approvalId } = turnoInAttesa(h);
    h.approvals.withdrawForTurn(turnId, new Date());

    await deliver(h, [premuto(`ok:${approvalId}`)]);

    expect(h.approvals.get(approvalId)?.decision).toBeNull();
    expect(h.turns.get(turnId)?.status).toBe('waiting');
    expect(h.spinte).toEqual([]);
    expect(h.risposte[0]?.text).toContain('Non serve più');
    expect(h.inviati.some((c) => c.method === 'editMessageReplyMarkup')).toBe(true);
  });
});

/**
 * #745 — il click di una domanda vecchia non risolve un altro turno.
 *
 * `handleCallback` cercava la trascrizione per **chat** come ripiego: una
 * approvazione di un turno finito, con la stessa capability di una domanda
 * viva di un altro turno nella stessa chat, ne risolveva il passo. La ricerca
 * ora è per turno (la mappa si riempie quando la domanda è presa).
 */
describe('#745 — il click di una domanda vecchia non risolve un altro turno', () => {
  it('una approvazione del turno A non tocca il passo in attesa del turno B', async () => {
    const h = harness();
    const counters = {
      iterations: 1,
      recoveriesUsed: 0,
      transportRetriesLeft: 10,
      truncationsUsed: 0,
      toolCallsMade: 1,
      nudgedForCompletion: false,
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      spentUsd: 0,
      resumes: 0,
      contextBuilt: true,
      activeModelMs: 0,
    };
    // Turno B vivo, con una domanda in attesa sul suo messaggio.
    const recordB = h.turns.create(
      {
        id: 'b'.repeat(32),
        principal: { kind: 'owner', connector: 'telegram', externalId: String(OWNER) },
        tenant: 'host',
        surface: 'telegram',
        sessionId: `telegram:${OWNER}`,
        model: 't',
        messages: [],
        taint: 0,
        replyTo: { chatId: OWNER, messageId: 9 },
        counters,
      },
      4242,
    );
    const streamB = h.connector.resumeStream(h.turns.get(recordB.id)!);
    const reqB: ApprovalRequest = {
      capability: 'sys.shell.write',
      prompt: 'non si torna indietro: cambia questa macchina — sys.shell.write',
      resource: 'command: echo b',
      taint: 0,
    };
    const bId = h.approvals.ask(
      {
        turnId: recordB.id,
        capability: reqB.capability,
        resource: reqB.resource,
        prompt: reqB.prompt,
        taint: 0,
      },
      new Date(),
    );
    await expect(
      h.connector.approval(reqB, {
        surface: 'telegram',
        turnId: recordB.id,
        replyTo: { chatId: OWNER, messageId: 9 },
        approvalId: bId,
      }),
    ).resolves.toBe('asked');
    const domandaB = h.inviati
      .filter((c) => c.method === 'sendMessage' && c.keyboard !== undefined)
      .at(-1)!;

    // Una domanda vecchia del turno A, stessa capability e risorsa.
    const aId = h.approvals.ask(
      {
        turnId: 'a'.repeat(32),
        capability: reqB.capability,
        resource: reqB.resource,
        prompt: reqB.prompt,
        taint: 0,
      },
      new Date(),
    );

    await deliver(h, [premuto(`ok:${aId}`)]);

    expect(h.approvals.get(aId)?.decision).toBe('allow');
    // Il passo di B resta in attesa: `resolveAsk` non è mai stato chiamato su
    // di lui — la rimozione della tastiera è immediata (non rate-limited),
    // l'eventuale edit del verdetto arriva dopo il pavimento della stanza.
    const rimozioneB = h.inviati.some(
      (c) =>
        c.method === 'editMessageReplyMarkup' &&
        c.messageId === domandaB.messageId &&
        Array.isArray(c.keyboard) &&
        c.keyboard.length === 0,
    );
    expect(rimozioneB).toBe(false);
    await new Promise((r) => setTimeout(r, 1_800));
    const risoltoB = h.modifiche.some(
      (m) => m.messageId === domandaB.messageId && m.html.includes('consentito'),
    );
    expect(risoltoB).toBe(false);
    await streamB?.stop?.();
  });
});

/**
 * #745 (review) — stessa capability, risorse diverse: due passi, due tastiere,
 * e nessuna riga aperta senza pulsanti. Più il click che arriva **prima**
 * della sospensione: la mappa si riempie quando la domanda è presa.
 */
describe('#745 review — stessa capability su risorse diverse', () => {
  const counters = {
    iterations: 1,
    recoveriesUsed: 0,
    transportRetriesLeft: 10,
    truncationsUsed: 0,
    toolCallsMade: 1,
    nudgedForCompletion: false,
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    spentUsd: 0,
    resumes: 0,
    contextBuilt: true,
    activeModelMs: 0,
  };

  function turnoVivo(h: ReturnType<typeof harness>, id: string) {
    const record = h.turns.create(
      {
        id,
        principal: { kind: 'owner', connector: 'telegram', externalId: String(OWNER) },
        tenant: 'host',
        surface: 'telegram',
        sessionId: `telegram:${OWNER}`,
        model: 't',
        messages: [],
        taint: 0,
        replyTo: { chatId: OWNER, messageId: 9 },
        counters,
      },
      4242,
    );
    const stream = h.connector.resumeStream(h.turns.get(record.id)!);
    return { record, stream };
  }

  async function askTogether(h: ReturnType<typeof harness>) {
    const { record, stream } = turnoVivo(h, 'c'.repeat(32));
    const uno: ApprovalRequest = {
      capability: 'sys.shell.write',
      prompt: 'non si torna indietro: cambia questa macchina — sys.shell.write',
      resource: 'command: echo uno',
      taint: 0,
    };
    const due: ApprovalRequest = { ...uno, resource: 'command: echo due' };
    const id1 = h.approvals.ask(
      {
        turnId: record.id,
        capability: uno.capability,
        resource: uno.resource,
        prompt: uno.prompt,
        taint: 0,
      },
      new Date(),
    );
    await expect(
      h.connector.approval(uno, {
        surface: 'telegram',
        turnId: record.id,
        replyTo: { chatId: OWNER, messageId: 9 },
        approvalId: id1,
      }),
    ).resolves.toBe('asked');
    const id2 = h.approvals.ask(
      {
        turnId: record.id,
        capability: due.capability,
        resource: due.resource,
        prompt: due.prompt,
        taint: 0,
      },
      new Date(),
    );
    await expect(
      h.connector.approval(due, {
        surface: 'telegram',
        turnId: record.id,
        replyTo: { chatId: OWNER, messageId: 9 },
        approvalId: id2,
      }),
    ).resolves.toBe('asked');

    const sent = h.inviati.filter((c) => c.method === 'sendMessage' && c.keyboard !== undefined);
    expect(sent).toHaveLength(2);
    const [first, second] = sent;
    expect(first!.text).toContain('echo uno');
    expect(second!.text).toContain('echo due');
    expect(first!.messageId).not.toBe(second!.messageId);
    expect(h.approvals.get(id1)?.questionMessageIds).toEqual([first!.messageId]);
    expect(h.approvals.get(id2)?.questionMessageIds).toEqual([second!.messageId]);

    return { record, stream, id1, id2, first: first!, second: second!, request: uno };
  }

  it('does not duplicate a live question after an overlapping ask and a refused keyboard update', async () => {
    const h = harness();
    const { record, stream, id1, id2, first, second, request } = await askTogether(h);
    const markup = vi
      .spyOn(h.api, 'editMessageReplyMarkup')
      .mockRejectedValue(new TelegramError(429, 'Too many requests', 0));
    try {
      await expect(
        h.connector.approval(request, {
          surface: 'telegram',
          turnId: record.id,
          replyTo: { chatId: OWNER, messageId: 9 },
          approvalId: id1,
        }),
      ).resolves.toBe('asked');
      expect(h.inviati.filter((c) => c.method === 'sendMessage')).toHaveLength(2);
      expect(h.approvals.get(id1)?.questionMessageIds).toEqual([first.messageId]);
      expect(h.approvals.get(id2)?.questionMessageIds).toEqual([second.messageId]);
      expect(h.approvals.get(id1)?.telegramQuestionPending).toBe(false);
      expect(markup).not.toHaveBeenCalled();
    } finally {
      markup.mockRestore();
    }
    await deliver(h, [premuto('no:' + id1, OWNER, 1), premuto('ok:' + id2, OWNER, 2)]);
    expect(h.approvals.get(id1)?.decision).toBe('deny');
    expect(h.approvals.get(id2)?.decision).toBe('allow');
    await stream?.stop?.();
  });

  it.each([0, 1])(
    'preserves the other keyboard if action %i wakes the lane during presence cleanup',
    async (index) => {
      const h = harness();
      const typing = latch();
      vi.spyOn(h.api, 'sendChatAction').mockImplementationOnce(async () => {
        await typing.promise;
        return true;
      });
      const { record, stream, id1, id2, first, second } = await askTogether(h);
      const chosen = index === 0 ? { id: id1, message: first } : { id: id2, message: second };
      const remaining = index === 0 ? { id: id2, message: second } : { id: id1, message: first };
      h.turns.suspend(
        record.id,
        {
          messages: [],
          taint: 0,
          counters: record.counters,
          wakeAt: new Date(Date.now() + 3600000).toISOString(),
          waitFor: 'approval:' + id2,
        },
        record.claimToken,
      );
      const stopping = stream?.stop?.();
      try {
        await deliver(h, [
          premuto('no:' + chosen.id, OWNER, 1, {
            message_id: chosen.message.messageId,
            date: 0,
            chat: { id: OWNER, type: 'private' },
            text: chosen.message.text,
          }),
        ]);
        expect(h.turns.get(record.id)).toMatchObject({
          status: 'runnable',
          waitFor: 'approval:' + id2,
        });
      } finally {
        typing.resolve();
        await stopping;
      }
      const last = h.inviati
        .filter((c) => c.messageId === remaining.message.messageId && c.keyboard !== undefined)
        .at(-1);
      expect(h.approvals.get(chosen.id)?.decision).toBe('deny');
      expect(h.approvals.get(remaining.id)?.decision).toBeNull();
      expect(JSON.stringify(last?.keyboard)).toContain('ok:' + remaining.id);
      expect(JSON.stringify(last?.keyboard)).toContain('no:' + remaining.id);
      const next = h.turns.claim(record.id)!;
      const resumed = h.connector.resumeStream(next);
      h.turns.suspend(
        next.id,
        {
          messages: [],
          taint: 0,
          counters: next.counters,
          wakeAt: new Date(Date.now() + 3600000).toISOString(),
          waitFor: 'approval:' + remaining.id,
        },
        next.claimToken,
      );
      await deliver(h, [
        premuto('ok:' + remaining.id, OWNER, 2, {
          message_id: remaining.message.messageId,
          date: 0,
          chat: { id: OWNER, type: 'private' },
          text: remaining.message.text,
        }),
      ]);
      await resumed?.stop?.();
      expect(h.approvals.get(remaining.id)?.decision).toBe('allow');
      expect(
        h.modifiche.filter((msg) => msg.messageId === remaining.message.messageId).at(-1)?.html,
      ).toContain('consentito');
    },
  );

  it.each(['live', 'restart'])(
    'keeps both overlapping questions actionable after a %s callback',
    async (mode) => {
      const h = harness();
      const { stream, id1, id2, first, second } = await askTogether(h);
      const deps = (h.connector as unknown as { deps: ConnectorDeps }).deps;
      const target =
        mode === 'restart' ? { ...h, connector: new TelegramConnector({ ...deps }) } : h;
      const click = (id: string, message: typeof first, seq: number) =>
        premuto(id, OWNER, seq, {
          message_id: message.messageId,
          date: 0,
          chat: { id: OWNER, type: 'private' },
          text: message.text,
        });
      const keyboard = (messageId: number) =>
        h.inviati.filter((c) => c.messageId === messageId && c.keyboard !== undefined).at(-1)
          ?.keyboard;
      await deliver(target, [click('no:' + id2, second, 1)]);
      expect(h.approvals.get(id2)?.decision).toBe('deny');
      expect(h.approvals.get(id1)?.decision).toBeNull();
      expect(keyboard(second.messageId!)).toEqual([]);
      expect(JSON.stringify(keyboard(first.messageId!))).toContain('ok:' + id1);
      expect(JSON.stringify(keyboard(first.messageId!))).not.toContain(id2);
      await deliver(target, [click('ok:' + id1, first, 2)]);
      expect(h.approvals.get(id1)?.decision).toBe('allow');
      expect(h.approvals.get(id2)?.decision).toBe('deny');
      expect(keyboard(first.messageId!)).toEqual([]);
      if (mode === 'live') await stream?.stop?.();
      const lastEdit = (messageId: number) =>
        h.modifiche.filter((m) => m.messageId === messageId).at(-1)?.html;
      expect(lastEdit(first.messageId!)).toMatch(/echo uno[\s\S]*consentito/);
      expect(lastEdit(second.messageId!)).toMatch(/echo due[\s\S]*rifiutato/);
    },
  );

  it.each(['early ack', 'late ack', 'late keyboard removal'])(
    'leaves the next question actionable on the same message after %s',
    async (order) => {
      const h = harness();
      const { record, stream } = turnoVivo(h, 'e'.repeat(32));
      const shown = latch();
      const posted = latch();
      const clicked = latch();
      const ack = latch();
      const cleared = latch();
      const send = h.api.sendRichMessage.bind(h.api);
      vi.spyOn(h.api, 'sendRichMessage').mockImplementationOnce(async (...args) => {
        const message = await send(...args);
        shown.resolve();
        await posted.promise;
        return message;
      });
      vi.spyOn(h.api, 'answerCallbackQuery').mockImplementationOnce(async () => {
        clicked.resolve();
        await ack.promise;
        return true;
      });
      const markup = h.api.editMessageReplyMarkup.bind(h.api);
      vi.spyOn(h.api, 'editMessageReplyMarkup').mockImplementationOnce(async (...args) => {
        // A rate-limited edit can finish after the next question is ready.
        await cleared.promise;
        return markup(...args);
      });
      const ask = (resource: string) => {
        const request: ApprovalRequest = {
          capability: 'sys.shell.write',
          prompt: 'Run this command?',
          resource,
          taint: 0,
        };
        const id = h.approvals.ask({ ...request, turnId: record.id }, new Date());
        const result = h.connector.approval(request, {
          surface: 'telegram',
          turnId: record.id,
          replyTo: { chatId: OWNER, messageId: 9 },
          approvalId: id,
        });
        return { id, result };
      };
      try {
        const first = ask('command: echo first');
        await shown.promise;
        const messageId = h.inviati.find((c) => c.method === 'sendMessage')!.messageId!;
        if (order === 'late keyboard removal') {
          posted.resolve();
          await first.result;
        } else cleared.resolve();
        const callback = deliver(h, [
          premuto(`no:${first.id}`, OWNER, 1, {
            message_id: messageId,
            chat: { id: OWNER, type: 'private' },
            text: 'First question',
          }),
        ]);
        await clicked.promise;
        if (order !== 'late ack') {
          ack.resolve();
          await callback;
        }
        posted.resolve();
        expect(await first.result).toBe('asked');
        const second = ask('command: echo second');
        if (order === 'late keyboard removal') {
          await new Promise<void>((resolve) => setImmediate(resolve));
          cleared.resolve();
        }
        expect(await second.result).toBe('asked');
        ack.resolve();
        await callback;
        const edits = h.inviati.filter((c) => c.messageId === messageId);
        expect(h.approvals.get(first.id)?.decision).toBe('deny');
        expect(h.approvals.open(record.id)?.id).toBe(second.id);
        expect(JSON.stringify(edits.findLast((c) => c.keyboard !== undefined)?.keyboard)).toContain(
          `ok:${second.id}`,
        );
        const text = edits.findLast((c) => c.text !== undefined)?.text;
        expect(text).toContain('comando: rifiutato');
        expect(text).toContain('echo second');
      } finally {
        posted.resolve();
        ack.resolve();
        cleared.resolve();
        await stream?.stop?.();
      }
    },
  );

  it('un click che arriva prima della sospensione trova comunque il passo', async () => {
    const h = harness();
    const { record, stream } = turnoVivo(h, 'd'.repeat(32));
    const req: ApprovalRequest = {
      capability: 'sys.shell.write',
      prompt: 'non si torna indietro: cambia questa macchina — sys.shell.write',
      resource: 'command: echo presto',
      taint: 0,
    };
    const id = h.approvals.ask(
      {
        turnId: record.id,
        capability: req.capability,
        resource: req.resource,
        prompt: req.prompt,
        taint: 0,
      },
      new Date(),
    );
    await expect(
      h.connector.approval(req, {
        surface: 'telegram',
        turnId: record.id,
        replyTo: { chatId: OWNER, messageId: 9 },
        approvalId: id,
      }),
    ).resolves.toBe('asked');
    const messaggio = h.inviati
      .filter((c) => c.method === 'sendMessage' && c.keyboard !== undefined)
      .at(-1)!.messageId!;

    // Nessuna sospensione è stata registrata: il click arriva subito.
    await deliver(h, [premuto(`ok:${id}`)]);

    await new Promise((r) => setTimeout(r, 1_800));
    const edit = h.modifiche.filter((m) => m.messageId === messaggio).at(-1)!;
    expect(edit.html).toContain('comando: consentito');
    await stream?.stop?.();
  });
});

/**
 * #784 — la bolla vecchia perde la tastiera senza che nessuno la tocchi.
 *
 * Fino a qui la chiusura terminale (`withdrawForTurn`, #742) ritirava la
 * riga ma non poteva toccare il messaggio: l'id della domanda non era
 * persistito, e il processo che finisce il turno non ha mai visto la bolla
 * mandata da quello morto prima del riavvio. La tastiera restava viva finché
 * qualcuno non la premeva — e premerla diceva «Non serve più».
 *
 * La prova guida il percorso vero: domanda chiesta (sul messaggio del turno
 * o di ripiego) → processo «morto» (un connettore nuovo sullo stesso
 * database, mappe in memoria vuote) → chiusura terminale del turno →
 * consegna finale. La vecchia bolla deve perdere i pulsanti senza che nessun
 * update di callback sia mai arrivato.
 */
describe('#784 — restart con domanda aperta: la vecchia bolla si spegne da sola', () => {
  const domanda: ApprovalRequest = {
    capability: 'sys.shell.write',
    prompt: 'non si torna indietro: cambia questa macchina — sys.shell.write',
    resource: 'command: echo ciao',
    taint: 0,
  };

  /** Un «processo nuovo» sullo stesso database: niente mappe in memoria. */
  function riavvia(h: ReturnType<typeof harness>): TelegramConnector {
    const deps = (h.connector as unknown as { deps: ConnectorDeps }).deps;
    return new TelegramConnector({ ...deps });
  }

  function spente(h: ReturnType<typeof harness>, messageId: number): boolean {
    return h.inviati.some(
      (c) =>
        c.method === 'editMessageReplyMarkup' &&
        c.messageId === messageId &&
        Array.isArray(c.keyboard) &&
        c.keyboard.length === 0,
    );
  }

  it('domanda di ripiego: registrata all’invio, spenta alla consegna finale dopo il restart', async () => {
    const h = harness();
    // Nessuna trascrizione viva: la domanda esce come messaggio autonomo.
    const { turnId, approvalId } = turnoInAttesa(h, { chatId: OWNER, messageId: 5 });
    await expect(
      h.connector.approval(domanda, {
        surface: 'telegram',
        turnId,
        replyTo: { chatId: OWNER, messageId: 5 },
        approvalId,
      }),
    ).resolves.toBe('asked');
    const bolla = h.inviati.find((c) => c.method === 'sendMessage' && c.keyboard !== undefined)!;
    expect(bolla).toBeDefined();
    expect(h.approvals.get(approvalId)?.questionMessageIds).toEqual([bolla.messageId!]);

    // Il processo muore e uno nuovo finisce il turno: chiusura terminale
    // (come la fa `closeRecord`) e consegna finale.
    const dopo = riavvia(h);
    h.approvals.withdrawForTurn(turnId, new Date());
    await dopo.deliverTo(turnId, { chatId: OWNER }, 'fatto');

    expect(spente(h, bolla.messageId!)).toBe(true);
    // Senza nessun tocco: nessuna risposta al pulsante, nessuna decisione.
    expect(h.risposte).toEqual([]);
    expect(h.approvals.get(approvalId)?.decision).toBeNull();
  });

  it('domanda sul messaggio del turno: restart, turno finito, vecchia bolla senza pulsanti', async () => {
    const h = harness();
    const { turnId, approvalId } = turnoInAttesa(h, { chatId: OWNER, messageId: 5 });
    const stream = h.connector.resumeStream(h.turns.get(turnId)!);
    await expect(
      h.connector.approval(domanda, {
        surface: 'telegram',
        turnId,
        replyTo: { chatId: OWNER, messageId: 5 },
        approvalId,
      }),
    ).resolves.toBe('asked');
    const bolla = h.inviati.find((c) => c.method === 'sendMessage' && c.keyboard !== undefined)!;
    expect(h.approvals.get(approvalId)?.questionMessageIds).toEqual([bolla.messageId!]);

    const dopo = riavvia(h);
    h.approvals.withdrawForTurn(turnId, new Date());
    await dopo.deliverTo(turnId, { chatId: OWNER }, 'fatto');

    expect(spente(h, bolla.messageId!)).toBe(true);
    expect(h.risposte).toEqual([]);
    expect(h.approvals.get(approvalId)?.decision).toBeNull();
    await stream?.stop?.();
  });

  it('re-ask dopo il riavvio: si spengono la bolla vecchia e quella nuova', async () => {
    const h = harness();
    const { turnId, approvalId } = turnoInAttesa(h, { chatId: OWNER, messageId: 5 });
    await expect(
      h.connector.approval(domanda, {
        surface: 'telegram',
        turnId,
        replyTo: { chatId: OWNER, messageId: 5 },
        approvalId,
      }),
    ).resolves.toBe('asked');
    const prima = h.inviati
      .filter((c) => c.method === 'sendMessage' && c.keyboard !== undefined)
      .at(-1)!.messageId!;

    // Il processo nuovo ri-chiede la stessa domanda (stessa riga riusata):
    // bolla nuova, e la vecchia resta registrata.
    const dopo = riavvia(h);
    await expect(
      dopo.approval(domanda, {
        surface: 'telegram',
        turnId,
        replyTo: { chatId: OWNER, messageId: 5 },
        approvalId,
      }),
    ).resolves.toBe('asked');
    const seconda = h.inviati
      .filter((c) => c.method === 'sendMessage' && c.keyboard !== undefined)
      .at(-1)!.messageId!;
    expect(seconda).not.toBe(prima);
    expect(h.approvals.get(approvalId)?.questionMessageIds).toEqual([prima, seconda]);

    h.approvals.withdrawForTurn(turnId, new Date());
    await dopo.deliverTo(turnId, { chatId: OWNER }, 'fatto');

    expect(spente(h, prima)).toBe(true);
    expect(spente(h, seconda)).toBe(true);
    expect(h.risposte).toEqual([]);
  });

  it('due righe sulla stessa bolla: un solo edit, non due', async () => {
    const h = harness();
    const { turnId } = turnoInAttesa(h, { chatId: OWNER, messageId: 5 });
    const prima = h.approvals.ask(
      { turnId, capability: 'sys.shell', resource: 'uno', prompt: 'uno?', taint: 0 },
      new Date(),
    );
    const seconda = h.approvals.ask(
      { turnId, capability: 'sys.http', resource: 'due', prompt: 'due?', taint: 0 },
      new Date(),
    );
    h.approvals.noteQuestionMessage(prima, 700);
    h.approvals.noteQuestionMessage(seconda, 700);

    h.approvals.withdrawForTurn(turnId, new Date());
    await rimuoviTastiereOrfane(h.api, h.approvals, turnId, OWNER);

    expect(
      h.inviati.filter((c) => c.method === 'editMessageReplyMarkup' && c.messageId === 700),
    ).toHaveLength(1);
  });

  it('righe senza registrazione non producono edit: né crash né falsi', async () => {
    const h = harness();
    // Mai mostrata sul filo: la riga di prima della colonna.
    const { turnId } = turnoInAttesa(h);
    h.approvals.withdrawForTurn(turnId, new Date());

    await rimuoviTastiereOrfane(h.api, h.approvals, turnId, OWNER);

    expect(h.inviati.filter((c) => c.method === 'editMessageReplyMarkup')).toEqual([]);
  });

  it('un tocco tardivo su domanda registrata dice la stessa frase di sempre, byte per byte', async () => {
    const h = harness();
    const { approvalId } = turnoInAttesa(h);
    h.approvals.noteQuestionMessage(approvalId, 700);
    h.approvals.withdrawForTurn('a'.repeat(32), new Date());

    await deliver(h, [premuto(`ok:${approvalId}`)]);

    expect(h.risposte[0]?.text).toBe('Non serve più: quel turno è finito.');
    expect(h.approvals.get(approvalId)?.decision).toBeNull();
    expect(h.spinte).toEqual([]);
  });

  it('la spazzata non lancia mai: registro guasto, filo guasto, o niente registro', async () => {
    const h = harness();
    const { turnId, approvalId } = turnoInAttesa(h);
    h.approvals.noteQuestionMessage(approvalId, 700);
    h.approvals.withdrawForTurn(turnId, new Date());

    const registroGuasto = {
      withdrawnQuestionMessages: (): never[] => {
        throw new Error('db giù');
      },
    };
    await expect(
      rimuoviTastiereOrfane(h.api, registroGuasto, turnId, OWNER),
    ).resolves.toBeUndefined();
    const filoGuasto = {
      editMessageReplyMarkup: async (): Promise<never> => {
        throw new Error('rete giù');
      },
    };
    await expect(
      rimuoviTastiereOrfane(filoGuasto, h.approvals, turnId, OWNER),
    ).resolves.toBeUndefined();
    await expect(rimuoviTastiereOrfane(h.api, undefined, turnId, OWNER)).resolves.toBeUndefined();
    // E un turno senza niente da spegnere non tocca il filo.
    await expect(
      rimuoviTastiereOrfane(h.api, h.approvals, 'turno-mai-esistito', OWNER),
    ).resolves.toBeUndefined();
    expect(h.inviati.filter((c) => c.method === 'editMessageReplyMarkup')).toEqual([]);
  });
});
