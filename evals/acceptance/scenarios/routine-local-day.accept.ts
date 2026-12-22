import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { recoveredText } from '../../../agent/recovered-text.js';
import { seal } from '../../../core/rot/verify.js';
import { JobFireStore } from '../../../core/scheduler/job-fires.js';
import { SessionStore } from '../../../core/session/store.js';
import { TurnStore } from '../../../core/turns/store.js';
import { type Install, install, until } from '../harness.js';
import { type FakeTelegram, privateMessage, startFakeTelegram } from '../telegram.js';

const owner = 424242;
const env = {
  TZ: 'Pacific/Honolulu',
  NODE_OPTIONS: `--import=${new URL('../fixtures/routine-clock.mjs', import.meta.url).href}`,
  ROUTINE_NOW: '2027-03-28T08:00:00Z',
  MUFFIN_GATEWAY_TICK_MS: '200',
};
const sunday = '2027-03-28T08:30:00.000Z';
const early = '2027-03-29T08:15:00.000Z';
const monday = '2027-03-29T08:30:00.000Z';
const tuesday = '2027-03-30T08:30:00.000Z';
const schedule = [
  'jobs',
  'add',
  '--cron',
  '30 10 * * *',
  '--tz',
  'Europe/Rome',
  '--channel',
  `telegram:${owner}`,
];

async function pair(inst: Install, telegram: FakeTelegram) {
  mkdirSync(join(inst.home, 'models'), { recursive: true });
  writeFileSync(join(inst.home, 'models', 'ggml-base.bin'), 'unused text-only fixture');
  expect((await inst.muffin(['secret', 'set', 'telegram_token'], '123:fixture-only')).code).toBe(0);
  const enabled = await inst.muffin([
    'surface',
    'enable',
    'telegram',
    '--api-base',
    telegram.url,
    '--owner',
    String(owner),
  ]);
  expect(enabled.code, enabled.err).toBe(0);
  seal(inst.home, '1', new Date());
}

async function boot(inst: Install, at: string) {
  const gateway = await inst.gateway({ ROUTINE_NOW: at });
  await gateway.waitFor(/muffin gateway/, 15_000);
  return gateway;
}

function receipts(inst: Install) {
  return inst.db(
    (db) =>
      db
        .prepare(`
    SELECT f.scheduled_for AS slot, f.turn_id AS id, f.silent, t.status, t.delivery,
           t.input_text AS goal, t.turn_outcome AS outcome
    FROM job_fires f JOIN turns t ON t.id = f.turn_id
    ORDER BY f.scheduled_for, t.input_text`)
        .all() as {
        slot: string;
        id: string;
        silent: number;
        status: string;
        delivery: string | null;
        goal: string;
        outcome: string | null;
      }[],
  );
}

function nextSlots(inst: Install) {
  return inst.db((db) =>
    db
      .prepare('SELECT next_fire_at FROM jobs WHERE active = 1 ORDER BY next_fire_at')
      .pluck()
      .all(),
  );
}

describe('acceptance · #1091 · one routine delivery per local day', () => {
  it('arms from chat, expires Sunday before work and keeps the ordinary overdue reminder', async () => {
    const goal = 'Mandami la lezione di oggi in italiano.';
    const reminder = 'Ricordami di chiudere la serra.';
    const lesson = 'Lezione di lunedì 29 marzo.';
    const close = 'Chiudi la serra.';
    const armed = 'Lezione programmata.';
    let calls = 0;
    const inst = await install({
      compiled: true,
      env,
      main: (request) => {
        calls++;
        if (calls === 1)
          return {
            tool: {
              name: 'capability_search',
              args: { query: 'schedule_recurring', max_results: 3 },
            },
          };
        if (calls === 2)
          return {
            tool: {
              name: 'schedule_recurring',
              args: {
                goal,
                cron: '30 10 * * *',
                timezone: 'Europe/Rome',
                once_per_local_day: true,
              },
            },
          };
        if (calls === 3) return { text: armed };
        return {
          text: JSON.stringify(request.messages.at(-1)).includes(reminder) ? close : lesson,
        };
      },
    });
    const telegram = await startFakeTelegram();
    try {
      await pair(inst, telegram);
      const first = await boot(inst, env.ROUTINE_NOW);
      telegram.deliver(
        privateMessage(
          { id: owner },
          'Una lezione in italiano alle 10:30 di Roma, solo quella del giorno. Salta quelle dei giorni scorsi.',
        ),
      );
      await until(() => telegram.messages().some((m) => m.text.includes(armed)));
      await first.stop();
      expect(inst.provider.main()[1]?.tools).toContain('schedule_recurring');
      expect(nextSlots(inst)).toEqual([sunday]);
      const added = await inst.muffin([...schedule, reminder]);
      expect(added.code, added.err).toBe(0);
      expect(nextSlots(inst)).toEqual([sunday, sunday]);

      const before = await boot(inst, early);
      await until(() => nextSlots(inst).every((slot) => slot === monday));
      await before.stop();
      const earlyCalls = inst.provider.main().slice(3);
      const earlyReceipts = receipts(inst);
      const regular = await boot(inst, monday);
      await until(() => nextSlots(inst).every((slot) => slot === tuesday));
      await regular.stop();
      const again = await boot(inst, '2027-03-29T08:45:00Z');
      await again.stop();

      expect(telegram.messages().filter((m) => m.text.includes(lesson))).toEqual([
        { chatId: owner, text: expect.stringContaining(lesson) },
      ]);
      expect(telegram.messages().filter((m) => m.text.includes(close))).toHaveLength(2);
      expect(earlyCalls).toHaveLength(1);
      expect(earlyCalls[0]?.transcript).toContain(reminder);
      expect(earlyReceipts).toMatchObject([{ goal: reminder, slot: sunday, delivery: 'sent' }]);
      expect(receipts(inst).filter((r) => r.goal === goal)).toMatchObject([
        { slot: monday, delivery: 'sent', silent: 0, status: 'done' },
      ]);
      const lessonCalls = inst.provider
        .main()
        .slice(3)
        .filter((call) => JSON.stringify(call.messages.at(-1)).includes(goal));
      expect(lessonCalls).toHaveLength(1);
      expect(lessonCalls[0]?.transcript).toMatch(/lunedì 29 marzo 2027.*10:30.*Europe\/Rome/);
    } finally {
      await inst.cleanup();
      await telegram.close();
    }
  }, 60_000);

  it('rechecks a zero cap after binding today without losing the overdue one-shot', async () => {
    const goal = 'La lezione di oggi.';
    const reminder = 'Ricordami la serra.';
    const cli = [...schedule.slice(0, -1), 'cli'];
    const inst = await install({
      compiled: true,
      env,
      main: [{ text: 'Chiudi la serra.' }, { text: 'Unexpected paid work.' }],
    });
    try {
      for (const args of [
        [...cli, '--once-per-local-day', goal],
        [...cli, '--once', reminder],
      ]) {
        const added = await inst.muffin(args);
        expect(added.code, added.err).toBe(0);
      }
      expect(nextSlots(inst)).toEqual([sunday, sunday]);
      const catchup = await boot(inst, early);
      await until(() => nextSlots(inst).length === 1 && nextSlots(inst)[0] === monday);
      await catchup.stop();
      expect(catchup.stdout()).toContain('Chiudi la serra.');
      expect(receipts(inst)).toMatchObject([{ slot: sunday, goal: reminder, delivery: 'sent' }]);
      expect(inst.provider.main()).toHaveLength(1);
      expect(inst.provider.main()[0]?.transcript).toContain(reminder);
      const calls = inst.provider.requests.length;

      // Tighten the cap through the real CLI after selection and binding, while
      // the same gateway is still between the binding and creation of the Work.
      const regular = await inst.gateway({
        ROUTINE_NOW: monday,
        MUFFIN_JOB_FIRES_STALL_AFTER_BIND_MS: '8000',
      });
      const binding = () =>
        inst.db(
          (db) =>
            db
              .prepare(
                'SELECT job_id AS jobId, turn_id AS id FROM job_fires WHERE scheduled_for = ? AND turn_id IS NOT NULL',
              )
              .get(monday) as { jobId: string; id: string } | undefined,
        );
      await until(() => Boolean(binding()));
      const bound = binding();
      if (!bound) throw new Error('Missing Monday binding');
      const cap = await inst.muffin(['jobs', 'cap', bound.jobId, '0']);
      expect(cap.code, cap.err).toBe(0);
      expect(receipts(inst)).toHaveLength(1);
      await until(() => nextSlots(inst)[0] === tuesday);
      await regular.stop();
      expect(inst.provider.requests).toHaveLength(calls);
      expect(regular.stdout()).toContain('Il modello non è stato chiamato');
      expect(receipts(inst)).toMatchObject([
        { slot: sunday, goal: reminder, delivery: 'sent' },
        { slot: monday, id: bound.id, goal, outcome: 'budget', delivery: 'sent' },
      ]);
    } finally {
      await inst.cleanup();
    }
  }, 60_000);

  async function checkTelegramMidnight(status: number) {
    const inst = await install({
      compiled: true,
      env: { ...env, ROUTINE_NOW: '2027-03-28T21:30:00Z' },
      main: [{ text: 'Domenica violetta.' }, { text: 'Lunedì rosa.' }],
    });
    const telegram = await startFakeTelegram();
    try {
      await pair(inst, telegram);
      const added = await inst.muffin([
        ...schedule.map((arg) => (arg === '30 10 * * *' ? '59 23 * * *' : arg)),
        '--once-per-local-day',
        'Lezione del giorno.',
      ]);
      expect(added.code, added.err).toBe(0);
      telegram.guasta(
        'sendMessage',
        status,
        status === 429 ? 'Too Many Requests' : 'Unsupported rich message',
      );
      const step = join(inst.workspace, 'advance-one-minute');
      telegram.beforeNextResponse('sendRichMessage', () => writeFileSync(step, 'next minute'));
      const first = await inst.gateway({
        ROUTINE_NOW: '2027-03-28T21:59:15Z',
        ROUTINE_NEXT_MINUTE: step,
      });
      await first.waitFor(/muffin gateway/, 15_000);
      await until(() => existsSync(step));
      await until(() => nextSlots(inst)[0] === '2027-03-29T21:59:00.000Z');
      await first.stop();
      const second = await boot(inst, '2027-03-29T21:59:15Z');
      await until(() => nextSlots(inst)[0] === '2027-03-30T21:59:00.000Z');
      await second.stop();
      // The fake records rejected attempts too. The first request had a
      // definitive rejection, and only Monday's own lesson should have reached it later.
      expect(telegram.messages().map((m) => m.text)).toEqual([
        expect.stringContaining('Domenica violetta.'),
        expect.stringContaining('Lunedì rosa.'),
      ]);
      expect(receipts(inst)).toMatchObject([
        { slot: '2027-03-28T21:59:00.000Z', delivery: 'pending', silent: 1 },
        { slot: '2027-03-29T21:59:00.000Z', delivery: 'sent', silent: 0 },
      ]);
      expect(inst.provider.main()).toHaveLength(2);
    } finally {
      await inst.cleanup();
      await telegram.close();
    }
  }

  it.each([429, 400])(
    'rechecks the daily slot during Telegram retry or fallback after %i',
    checkTelegramMidnight,
    60_000,
  );

  async function checkWaitRecovery(fault: 'settlement' | 'cursor') {
    const goal = 'Lezione di botanica.';
    const reminder = 'Ricordami la serra.';
    const late = 'Risposta tardiva di domenica.';
    const inst = await install({
      compiled: true,
      env,
      main: [
        { tool: { name: 'wait', args: { seconds: 180_000, why: 'fixture dependency' } } },
        { text: 'Primo avviso di lunedì.' },
        { text: 'Secondo avviso di lunedì.' },
        { text: 'Primo avviso di martedì.' },
        { text: 'Secondo avviso di martedì.' },
        { text: late },
      ],
    });
    const telegram = await startFakeTelegram();
    const settlement = () =>
      inst.db((db) =>
        db.prepare('SELECT settled_at FROM job_fires WHERE scheduled_for = ?').pluck().get(sunday),
      );
    try {
      await pair(inst, telegram);
      const added = await inst.muffin([...schedule, '--once-per-local-day', goal]);
      expect(added.code, added.err).toBe(0);
      // Interrupt either scheduler write after the turn committed its wait.
      const target = fault === 'settlement' ? 'settled_at ON job_fires' : 'next_fire_at ON jobs';
      const db = new Database(join(inst.home, 'muffin.db'), { fileMustExist: true });
      try {
        // The CLI only creates jobs. Install the gateway's lazy journal before the trigger.
        new JobFireStore(db);
        db.exec(`CREATE TRIGGER stop_handoff BEFORE UPDATE OF ${target}
          BEGIN SELECT RAISE(ABORT, 'fixture handoff failure'); END;`);
        const first = await boot(inst, sunday);
        await until(() =>
          fault === 'settlement'
            ? receipts(inst)[0]?.status === 'waiting'
            : typeof settlement() === 'string',
        );
        await first.kill();
        db.exec('DROP TRIGGER stop_handoff');
      } finally {
        db.close();
      }
      const before = settlement();
      if (fault === 'settlement') expect(before).toBeNull();
      else expect(before).toEqual(expect.any(String));
      const paused = receipts(inst)[0];
      expect(paused).toMatchObject({ slot: sunday, status: 'waiting', delivery: 'pending' });
      const suspendedAt = inst.db((db) =>
        db.prepare('SELECT updated_at FROM turns WHERE id = ?').pluck().get(paused?.id),
      );
      expect(nextSlots(inst)).toEqual([sunday]);
      const other = await inst.muffin([
        ...schedule.map((arg) => (arg === '30 10 * * *' ? '35 10 * * *' : arg)),
        reminder,
      ]);
      expect(other.code, other.err).toBe(0);
      const second = await boot(inst, '2027-03-29T08:45:00Z');
      await until(() => receipts(inst).filter((r) => r.delivery === 'sent').length === 2);
      await second.stop();
      const settled = settlement();
      expect(settled).toEqual(before ?? suspendedAt);
      expect(nextSlots(inst)).toEqual([tuesday, '2027-03-30T08:35:00.000Z']);
      expect(receipts(inst)).toMatchObject([
        { id: paused?.id, goal, status: 'waiting', delivery: 'pending' },
        { slot: '2027-03-28T08:35:00.000Z', goal: reminder, delivery: 'sent' },
        { slot: monday, goal, delivery: 'sent' },
      ]);
      expect(inst.provider.main()).toHaveLength(3);
      expect(telegram.messages()).toHaveLength(2);

      const third = await boot(inst, '2027-03-30T08:45:00Z');
      await until(() => receipts(inst).filter((r) => r.delivery === 'sent').length === 4);
      await third.stop();
      expect(nextSlots(inst)).toEqual(['2027-03-31T08:30:00.000Z', '2027-03-31T08:35:00.000Z']);
      const resume = await boot(inst, '2027-03-30T10:45:00Z');
      await until(() => receipts(inst)[0]?.silent === 1);
      await resume.stop();
      const again = await boot(inst, '2027-03-30T11:00:00Z');
      await again.stop();
      const rows = receipts(inst);
      expect(rows[0]).toMatchObject({
        id: paused?.id,
        status: 'done',
        outcome: 'answered',
        silent: 1,
        delivery: 'pending',
      });
      expect(settlement()).toEqual(settled);
      expect(new Set(rows.map((row) => row.id)).size).toBe(5);
      expect(inst.provider.main()).toHaveLength(6);
      expect(telegram.messages()).toHaveLength(4);
      expect(telegram.messages().some((m) => m.text.includes(late))).toBe(false);
      expect(
        inst.db((db) =>
          db.prepare("SELECT count(*) FROM turn_tool_calls WHERE tool = 'wait'").pluck().get(),
        ),
      ).toBe(1);
    } finally {
      await inst.cleanup();
      await telegram.close();
    }
  }

  it.each(['settlement', 'cursor'] as const)(
    'repairs a wait after a failed %s write',
    checkWaitRecovery,
    60_000,
  );

  it.each([
    { daily: true, resumeFirst: false },
    { daily: true, resumeFirst: true },
    { daily: false, resumeFirst: false },
    { daily: false, resumeFirst: true },
  ])(
    'resumes Sunday once with daily=$daily and resumeFirst=$resumeFirst',
    async ({ daily, resumeFirst }) => {
      const old = 'Risposta della domenica.';
      const fresh = 'Risposta del lunedì.';
      const inst = await install({
        compiled: true,
        env,
        main: [
          {
            tool: {
              name: 'wait',
              args: { seconds: resumeFirst ? 84_600 : 87_000, why: 'fixture dependency' },
            },
          },
          { text: resumeFirst ? old : fresh },
          { text: resumeFirst ? fresh : old },
        ],
      });
      const telegram = await startFakeTelegram();
      try {
        await pair(inst, telegram);
        const added = await inst.muffin([
          ...schedule,
          ...(daily ? ['--once-per-local-day'] : []),
          'Verifica la serra.',
        ]);
        expect(added.code, added.err).toBe(0);
        const first = await boot(inst, sunday);
        await until(() => nextSlots(inst)[0] === monday);
        const [paused] = receipts(inst);
        expect(paused).toMatchObject({ slot: sunday, status: 'waiting', delivery: 'pending' });
        await first.stop();
        const second = await boot(inst, resumeFirst ? early : monday);
        await until(() =>
          resumeFirst ? receipts(inst)[0]?.status === 'done' : nextSlots(inst)[0] === tuesday,
        );
        await second.stop();
        const third = await boot(inst, resumeFirst ? monday : '2027-03-29T08:45:00Z');
        await until(() => nextSlots(inst)[0] === tuesday && receipts(inst)[0]?.status === 'done');
        await third.stop();
        const reopened = await boot(inst, '2027-03-29T09:00:00Z');
        await reopened.stop();

        expect(telegram.messages().filter((m) => m.text.includes(old))).toHaveLength(daily ? 0 : 1);
        expect(telegram.messages().filter((m) => m.text.includes(fresh))).toEqual([
          { chatId: owner, text: expect.stringContaining(fresh) },
        ]);
        const fires = receipts(inst);
        expect(fires).toMatchObject([
          {
            slot: sunday,
            id: paused?.id,
            status: 'done',
            outcome: 'answered',
            silent: daily ? 1 : 0,
            delivery: daily ? 'pending' : 'sent',
          },
          { slot: monday, status: 'done', outcome: 'answered', silent: 0, delivery: 'sent' },
        ]);
        expect(fires[0]?.id).not.toBe(fires[1]?.id);
        expect(inst.provider.main()).toHaveLength(3);
        expect(
          inst.db((db) =>
            db.prepare('SELECT count(*) FROM turn_tool_calls WHERE tool = ?').pluck().get('wait'),
          ),
        ).toBe(1);
      } finally {
        await inst.cleanup();
        await telegram.close();
      }
    },
    60_000,
  );

  it.each(['bound', 'answered', 'attempting', 'attempting after wait'] as const)(
    'reconciles a Sunday crash at %s across two restarts without replaying Work',
    async (point) => {
      const resumed = point === 'attempting after wait';
      const uncertain = point === 'attempting' || resumed;
      const old = 'Lezione della domenica.';
      const fresh = 'Lezione del lunedì.';
      const inst = await install({
        compiled: true,
        env,
        main: [
          ...(resumed
            ? [{ tool: { name: 'wait', args: { seconds: 120, why: 'fixture dependency' } } }]
            : []),
          ...(point === 'bound' ? [] : [{ text: old }]),
          { text: fresh },
        ],
      });
      const telegram = await startFakeTelegram();
      try {
        await pair(inst, telegram);
        const added = await inst.muffin([
          ...schedule,
          '--once-per-local-day',
          'La lezione di oggi.',
        ]);
        expect(added.code, added.err).toBe(0);
        const binding = () =>
          inst.db(
            (db) =>
              db
                .prepare(
                  'SELECT turn_id AS id, settled_at AS settled FROM job_fires WHERE scheduled_for = ?',
                )
                .get(sunday) as { id: string; settled: string | null } | undefined,
          );
        const parts = (id: string) =>
          inst.db((db) =>
            db
              .prepare('SELECT status FROM telegram_delivery_parts WHERE turn_id = ?')
              .pluck()
              .all(id),
          );
        if (resumed) {
          const paused = await boot(inst, sunday);
          await until(() => nextSlots(inst)[0] === monday);
          expect(receipts(inst)[0]?.status).toBe('waiting');
          await paused.stop();
        }
        if (uncertain) telegram.withholdNextSendResponse();
        const first = await inst.gateway({
          ROUTINE_NOW: resumed ? '2027-03-28T08:35:00Z' : sunday,
          ...(point === 'bound' ? { MUFFIN_JOB_FIRES_STALL_AFTER_BIND_MS: '15000' } : {}),
          ...(point === 'answered' ? { MUFFIN_JOB_FIRES_STALL_AFTER_DONE_MS: '15000' } : {}),
        });
        await first.waitFor(/muffin gateway/, 15_000);
        if (point === 'bound') await until(() => Boolean(binding()?.id));
        else if (point === 'answered') await until(() => receipts(inst)[0]?.status === 'done');
        else await until(() => telegram.messages().some((m) => m.text.includes(old)));
        await first.kill();
        const previous = binding();
        if (!previous) throw new Error('Missing Sunday occurrence after crash');
        expect(previous.settled !== null).toBe(resumed);
        expect(nextSlots(inst)).toEqual([resumed ? monday : sunday]);
        if (point === 'bound') expect(receipts(inst)).toEqual([]);
        else expect(receipts(inst)[0]).toMatchObject({ id: previous.id, delivery: 'pending' });
        if (uncertain) expect(parts(previous.id)).toEqual(['attempting']);

        const second = await boot(inst, early);
        await until(() => {
          const old = receipts(inst)[0];
          return (
            nextSlots(inst)[0] === monday &&
            (!resumed || old?.delivery !== 'pending' || old.silent === 1)
          );
        });
        await second.stop();
        expect(binding()?.id).toBe(previous.id);
        expect(binding()?.settled).toBeTypeOf('string');
        const calls = point === 'bound' ? 0 : resumed ? 2 : 1;
        expect(inst.provider.main()).toHaveLength(calls);
        if (point === 'bound') {
          expect(receipts(inst)).toEqual([]);
          expect(
            inst.db((db) => db.prepare('SELECT last_run_at FROM jobs').pluck().get()),
          ).toBeNull();
        } else {
          expect(receipts(inst)).toMatchObject([
            {
              id: previous.id,
              status: 'done',
              outcome: 'answered',
              delivery: uncertain ? 'possibly_sent' : 'pending',
              silent: uncertain ? 0 : 1,
            },
          ]);
        }
        const regular = await boot(inst, monday);
        await until(() => nextSlots(inst)[0] === tuesday);
        await regular.stop();
        expect(telegram.messages().filter((m) => m.text.includes(old))).toHaveLength(
          uncertain ? 1 : 0,
        );
        expect(telegram.messages().filter((m) => m.text.includes(fresh))).toHaveLength(1);
        expect(inst.provider.main()).toHaveLength(calls + 1);
        expect(receipts(inst).at(-1)).toMatchObject({ slot: monday, delivery: 'sent' });
        expect(receipts(inst).at(-1)?.id).not.toBe(previous.id);
        if (uncertain) {
          expect(parts(previous.id)).toEqual(['possibly_sent']);
          expect(receipts(inst)[0]).toMatchObject({
            id: previous.id,
            delivery: 'possibly_sent',
            silent: 0,
          });
        }
      } finally {
        await inst.cleanup();
        await telegram.close();
      }
    },
    60_000,
  );

  it('keeps simultaneous local dates and recipients separate on a late start', async () => {
    const east = 'Give me a daily lesson in English.';
    const west = 'Scrivi in italiano la data locale.';
    const lesson = 'Monday, November 1, 2027.';
    const date = 'Domenica 31 ottobre 2027.';
    const other = 737373;
    const instant = '2027-10-31T10:30:00.000Z';
    const inst = await install({
      compiled: true,
      env,
      main: (request) => ({
        text: JSON.stringify(request.messages.at(-1)).includes(east) ? lesson : date,
      }),
    });
    const telegram = await startFakeTelegram();
    try {
      await pair(inst, telegram);
      for (const [hour, zone, channel, goal] of [
        ['0', 'Pacific/Kiritimati', 'cli', east],
        ['3', 'America/Los_Angeles', `telegram:${other}`, west],
      ] as const) {
        const added = await inst.muffin([
          'jobs',
          'add',
          '--once-per-local-day',
          '--cron',
          `30 ${hour} * * *`,
          '--tz',
          zone,
          '--channel',
          channel,
          goal,
        ]);
        expect(added.code, added.err).toBe(0);
        expect(added.out).toContain('una volta per giorno locale');
      }
      expect(nextSlots(inst)).toEqual(['2027-03-28T10:30:00.000Z', '2027-03-28T10:30:00.000Z']);
      const late = await boot(inst, '2027-10-31T10:45:00Z');
      await until(() => receipts(inst).filter((r) => r.delivery === 'sent').length === 2);
      await late.stop();
      expect(late.stdout()).toContain(`⏰ ${lesson}`);
      expect(late.stdout()).not.toContain(date);
      expect(telegram.messages()).toEqual([{ chatId: other, text: expect.stringContaining(date) }]);
      expect(receipts(inst)).toMatchObject([
        { goal: east, slot: instant },
        { goal: west, slot: instant },
      ]);
      expect(inst.provider.main()).toHaveLength(2);
      const context = (goal: string) =>
        inst.provider.main().find((r) => JSON.stringify(r.messages.at(-1)).includes(goal))
          ?.transcript;
      expect(context(east)).toMatch(/lunedì 1 novembre 2027.*00:45.*Pacific\/Kiritimati/);
      expect(context(west)).toMatch(/domenica 31 ottobre 2027.*03:45.*America\/Los_Angeles/);
      expect(nextSlots(inst)).toEqual(['2027-11-01T10:30:00.000Z', '2027-11-01T10:30:00.000Z']);
    } finally {
      await inst.cleanup();
      await telegram.close();
    }
  }, 60_000);

  it.each([
    [
      'Europe/Rome',
      '30 10 * * *',
      '2027-03-27T09:30:00.000Z',
      sunday,
      monday,
      /domenica 28 marzo 2027.*10:30.*Europe\/Rome/,
    ],
    [
      'Europe/Rome',
      '30 10 * * *',
      '2027-10-30T08:30:00.000Z',
      '2027-10-31T09:30:00.000Z',
      '2027-11-01T09:30:00.000Z',
      /domenica 31 ottobre 2027.*10:30.*Europe\/Rome/,
    ],
    [
      'America/Nuuk',
      '30 10,23 * * *',
      '2027-03-27T01:30:00.000Z',
      '2027-03-27T12:30:00.000Z',
      '2027-03-28T11:30:00.000Z',
      /sabato 27 marzo 2027.*10:30.*America\/Nuuk/,
    ],
    [
      'Australia/Lord_Howe',
      '0 10 * * 0',
      '2027-03-27T23:00:00.000Z',
      '2027-04-03T23:30:00.000Z',
      '2027-04-10T23:30:00.000Z',
      /domenica 4 aprile 2027.*10:00.*Australia\/Lord_Howe/,
    ],
  ] as const)(
    'keeps the first scheduled time in %s for %s across the clock change after %s',
    async (timezone, cron, before, transition, next, local) => {
      const inst = await install({
        compiled: true,
        env: { ...env, ROUTINE_NOW: new Date(Date.parse(before) - 60_000 * 30).toISOString() },
        main: [{ text: 'Prima.' }, { text: 'Seconda.' }],
      });
      try {
        const added = await inst.muffin([
          'jobs',
          'add',
          '--once-per-local-day',
          '--cron',
          cron,
          '--tz',
          timezone,
          '--channel',
          'cli',
          'Giorno della settimana.',
        ]);
        expect(added.code, added.err).toBe(0);
        expect(nextSlots(inst)).toEqual([before]);
        const first = await boot(inst, before);
        await until(() => nextSlots(inst)[0] === transition);
        await first.stop();
        const second = await boot(inst, transition);
        await until(() => nextSlots(inst)[0] === next);
        await second.stop();
        expect(receipts(inst)).toMatchObject([
          { slot: before, delivery: 'sent' },
          { slot: transition, delivery: 'sent' },
        ]);
        expect(inst.provider.main()).toHaveLength(2);
        expect(inst.provider.main()[1]?.transcript).toMatch(local);
        expect(second.stdout()).toContain('⏰ Seconda.');
      } finally {
        await inst.cleanup();
      }
    },
    60_000,
  );

  it.each([
    ['cli', '2027-04-03T13:15:00Z'],
    ['cli', '2027-04-03T14:00:00Z'],
    ['chat', '2027-04-03T14:00:00Z'],
  ] as const)(
    'creates a Lord Howe routine via %s at %s before the fractional rollback',
    async (entry, at) => {
      const due = '2027-04-03T23:30:00.000Z';
      const goal = 'La prima lezione del giorno.';
      const cron = '0 10,16 * * *';
      const timezone = 'Australia/Lord_Howe';
      const inst = await install({
        compiled: true,
        env: { ...env, ROUTINE_NOW: at },
        main: [
          ...(entry === 'chat'
            ? [
                {
                  tool: {
                    name: 'capability_search',
                    args: { query: 'schedule_recurring', max_results: 3 },
                  },
                },
                {
                  tool: {
                    name: 'schedule_recurring',
                    args: { goal, cron, timezone, once_per_local_day: true },
                  },
                },
                { text: 'Richiesta elaborata.' },
              ]
            : []),
          { text: 'Prima lezione.' },
        ],
      });
      const telegram = await startFakeTelegram();
      try {
        if (entry === 'chat') {
          await pair(inst, telegram);
          const gateway = await boot(inst, at);
          telegram.deliver(
            privateMessage(
              { id: owner },
              'A Lord Howe alle 10 e alle 16, solo la prima lezione del giorno.',
            ),
          );
          await until(() =>
            telegram.messages().some((m) => m.text.includes('Richiesta elaborata.')),
          );
          await gateway.stop();
        } else {
          const added = await inst.muffin([
            'jobs',
            'add',
            '--once-per-local-day',
            '--cron',
            cron,
            '--tz',
            timezone,
            '--channel',
            'cli',
            goal,
          ]);
          expect(added.code, added.err).toBe(0);
        }
        expect(nextSlots(inst)).toEqual([due]);
        const first = await boot(inst, due);
        await until(() => nextSlots(inst)[0] !== due);
        await first.stop();
        expect(nextSlots(inst)).toEqual(['2027-04-04T23:30:00.000Z']);
        expect(receipts(inst)).toMatchObject([{ slot: due, goal, delivery: 'sent' }]);
        expect(inst.provider.main().at(-1)?.transcript).toMatch(
          /4 aprile 2027.*10:00.*Australia\/Lord_Howe/,
        );
      } finally {
        await inst.cleanup();
        await telegram.close();
      }
    },
    60_000,
  );

  it.each([
    ['before claim', true, false],
    ['before output', true, false],
    ['after output', true, false],
    ['after output following wait', true, true],
    ['after output with rejected callback', true, false],
    ['ordinary reminder before output', false, false],
  ] as const)(
    'reopens the terminal Work %s',
    async (point, daily, resumed) => {
      const beforeClaim = point === 'before claim';
      const visible = point.startsWith('after');
      const rejected = point === 'after output with rejected callback';
      const answer = 'Lezione sul glicine.';
      const inst = await install({
        compiled: true,
        env,
        main: [
          ...(resumed
            ? [{ tool: { name: 'wait', args: { seconds: 120, why: 'fixture dependency' } } }]
            : []),
          { text: answer },
          { text: 'Lezione sul gelsomino.' },
        ],
      });
      try {
        const added = await inst.muffin([
          ...schedule.slice(0, -1),
          'cli',
          ...(daily ? ['--once-per-local-day'] : []),
          'Lezione di botanica.',
        ]);
        expect(added.code, added.err).toBe(0);
        if (resumed) {
          const paused = await boot(inst, sunday);
          await until(() => nextSlots(inst)[0] === monday);
          expect(receipts(inst)[0]?.status).toBe('waiting');
          await paused.stop();
        }
        const marker = join(inst.workspace, 'terminal-attempt');
        const fault = new URL('../fixtures/routine-output.mjs', import.meta.url).href;
        const first = await inst.gateway({
          ROUTINE_NOW: resumed ? '2027-03-28T08:35:00Z' : sunday,
          ...(beforeClaim
            ? { MUFFIN_JOB_FIRES_STALL_AFTER_DONE_MS: '15000' }
            : {
                NODE_OPTIONS: `${env.NODE_OPTIONS} --import=${fault}`,
                ROUTINE_LINE: answer,
                ROUTINE_MARKER: marker,
                ROUTINE_OUTPUT: rejected ? 'error' : visible ? 'after' : 'before',
              }),
        });
        await first.waitFor(/muffin gateway/, 15_000);
        await until(() =>
          beforeClaim ? receipts(inst)[0]?.status === 'done' : existsSync(marker),
        );
        if (visible) await until(() => first.stdout().includes(answer));
        if (rejected) {
          await until(() => nextSlots(inst)[0] === monday);
          await first.stop();
          expect(first.stderr()).toContain('consegna incerta');
        } else await first.kill();
        const previous = receipts(inst)[0];
        if (!previous) throw new Error('Missing terminal receipt');
        expect(previous).toMatchObject({ slot: sunday, status: 'done', outcome: 'answered' });
        const second = await boot(inst, '2027-03-28T08:40:00Z');
        await until(() => nextSlots(inst)[0] === monday);
        await second.stop();
        const replay = beforeClaim || !daily;
        expect(inst.provider.main()).toHaveLength(resumed ? 2 : 1);
        expect(first.stdout().includes(answer)).toBe(visible);
        expect(second.stdout().includes(answer)).toBe(replay);
        expect(previous.delivery).toBe(replay ? 'pending' : 'possibly_sent');
        expect(receipts(inst)).toMatchObject([
          { id: previous.id, delivery: replay ? 'sent' : 'possibly_sent', silent: 0 },
        ]);
        if (point === 'after output') {
          const regular = await boot(inst, monday);
          await until(() => nextSlots(inst)[0] === tuesday);
          await regular.stop();
          expect(regular.stdout()).not.toContain(answer);
          expect(regular.stdout()).toContain('Lezione sul gelsomino.');
          expect(inst.provider.main()).toHaveLength(2);
          expect(receipts(inst)).toMatchObject([
            { id: previous.id, delivery: 'possibly_sent' },
            { slot: monday, delivery: 'sent' },
          ]);
          expect(receipts(inst)[1]?.id).not.toBe(previous.id);
        }
        const work = inst.db((db) =>
          new TurnStore(db, undefined, undefined, { readOnly: true }).get(previous.id),
        );
        if (!work) throw new Error('Missing completed terminal Work');
        expect(recoveredText(new SessionStore(inst.home), work)).toBe(answer);
      } finally {
        await inst.cleanup();
      }
    },
    60_000,
  );

  it.each([
    ['discord', 'ok', false],
    ['discord:666666', 'hold', false],
    ['discord', 'lost', false],
    ['discord:666666', 'missing', false],
    ['discord:666666', 'ok', true],
    ['discord', 'hold', true],
    ['discord', 'lookup', true],
    ['discord:666666', 'legacy', false],
    ['discord', 'reminder', false],
  ] as const)(
    'reopens Discord %s after %s (wait %s)',
    async (channel, mode, resumed) => {
      const answer = 'Lezione sul glicine.';
      const daily = mode !== 'reminder';
      const transport = new URL('../fixtures/routine-discord.mjs', import.meta.url).href;
      const inst = await install({
        compiled: true,
        env: { ...env, NODE_OPTIONS: `${env.NODE_OPTIONS} --import=${transport}` },
        main: [
          ...(resumed
            ? [{ tool: { name: 'wait', args: { seconds: 120, why: 'fixture dependency' } } }]
            : []),
          { text: answer },
        ],
      });
      try {
        mkdirSync(join(inst.home, 'models'), { recursive: true });
        writeFileSync(join(inst.home, 'models', 'ggml-base.bin'), 'unused text-only fixture');
        expect((await inst.muffin(['secret', 'set', 'discord_token'], 'fixture-only')).code).toBe(
          0,
        );
        const enabled = await inst.muffin([
          'surface',
          'enable',
          'discord',
          '--owner',
          String(owner),
        ]);
        expect(enabled.code, enabled.err).toBe(0);
        seal(inst.home, '1', new Date());
        const added = await inst.muffin([
          ...schedule.slice(0, -1),
          channel,
          ...(daily ? ['--once-per-local-day'] : []),
          'Lezione di botanica.',
        ]);
        expect(added.code, added.err).toBe(0);
        if (resumed) {
          const paused = await boot(inst, sunday);
          await until(() => nextSlots(inst)[0] === monday);
          expect(receipts(inst)[0]?.status).toBe('waiting');
          await paused.stop();
        }
        const file = join(inst.workspace, 'discord-out.jsonl');
        const first = await inst.gateway({
          ROUTINE_NOW: !daily ? early : resumed ? '2027-03-28T08:35:00Z' : sunday,
          ROUTINE_DISCORD: !daily ? 'lost' : mode === 'legacy' ? 'hold' : mode,
        });
        await first.waitFor(/muffin gateway/, 15_000);
        if (mode === 'lookup') {
          await until(() => existsSync(join(inst.workspace, 'discord-lookup')));
          await first.kill();
          expect(existsSync(file)).toBe(false);
        } else if (mode === 'hold' || mode === 'legacy') {
          await until(() => existsSync(file));
          await first.kill();
          if (mode === 'legacy') {
            // Simulate the pre-fence executable after POST, before settlement.
            const db = new Database(join(inst.home, 'muffin.db'), { fileMustExist: true });
            try {
              db.exec(`UPDATE turns SET delivery = 'pending',
                reply_to = json_remove(reply_to, '$.scheduledDeliveryVersion')
                WHERE job_id IS NOT NULL`);
            } finally {
              db.close();
            }
          }
        } else {
          await until(
            () =>
              receipts(inst)[0]?.status === 'done' &&
              receipts(inst)[0]?.delivery !== 'pending' &&
              nextSlots(inst)[0] === monday,
          );
          await first.stop();
        }
        const previous = receipts(inst)[0];
        if (!previous) throw new Error('Missing Discord Work');
        const second = await boot(inst, daily ? '2027-03-28T08:45:00Z' : early);
        await until(
          () => nextSlots(inst)[0] === monday && receipts(inst)[0]?.delivery !== 'pending',
        );
        await second.stop();
        expect(inst.provider.main()).toHaveLength(resumed ? 2 : 1);
        const posts = readFileSync(file, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        expect(posts).toHaveLength(daily ? 1 : 2);
        for (const post of posts)
          expect(post).toEqual({
            channel: channel === 'discord' ? '555555' : '666666',
            content: expect.stringContaining(answer),
          });
        const delivery = !daily || mode === 'ok' || mode === 'lookup' ? 'sent' : 'possibly_sent';
        expect(previous.delivery).toBe(
          mode === 'lookup' || mode === 'legacy' ? 'pending' : delivery,
        );
        expect(receipts(inst)).toMatchObject([
          { id: previous.id, slot: sunday, status: 'done', delivery, silent: 0 },
        ]);
        const work = inst.db((db) =>
          new TurnStore(db, undefined, undefined, { readOnly: true }).get(previous.id),
        );
        if (!work) throw new Error('Missing completed Discord Work');
        expect(recoveredText(new SessionStore(inst.home), work)).toBe(answer);
      } finally {
        await inst.cleanup();
      }
    },
    60_000,
  );
});
