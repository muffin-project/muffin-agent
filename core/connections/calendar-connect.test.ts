import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyCalendarAccess } from '../calendar/agenda.js';
import type { CalendarConnectResult } from '../calendar/oauth.js';
import { selectCalendar } from '../calendar/selection.js';
import {
  type CalendarConnectDeps,
  calendarConnectAvailability,
  prepareCalendarConnect,
} from './calendar-connect.js';
import { createConnectionController } from './controller.js';

const selection = {
  schemaVersion: 1 as const,
  revision: '00000000-0000-4000-8000-000000000001',
  calendarId: 'primary',
  timeZone: 'America/New_York',
};

describe('Calendar one-tap connect orchestration', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'muffin-calendar-connect-'));
    mkdirSync(join(home, 'rot'));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  function deps(overrides: Partial<CalendarConnectDeps> = {}): CalendarConnectDeps {
    return {
      clientAvailable: () => true,
      connect: async (_home, _browser, _signal, options) => {
        options.onBrowserOpened?.();
        await options.beforeTokenExchange?.();
        return { ok: true, selection } satisfies CalendarConnectResult;
      },
      widen: vi.fn(() => ({ ok: true as const, added: ['www.googleapis.com'] })),
      narrow: vi.fn(() => true),
      verify: vi.fn(async () => ({ ok: true })),
      now: () => new Date('2026-12-29T16:00:00Z'),
      ...overrides,
    };
  }
  const browser = async () => {};
  const prepare = (d: CalendarConnectDeps) => {
    const prepared = prepareCalendarConnect(home, browser, d);
    if (!prepared) throw new Error('connect not prepared');
    return prepared;
  };

  it('blocked without a client: no button is prepared, availability says why', () => {
    const d = deps({ clientAvailable: () => false });
    expect(calendarConnectAvailability(home, d)).toBe('blocked-client');
    expect(prepareCalendarConnect(home, browser, d)).toBeNull();
  });

  it('tap widens only the declared hosts after consent, verifies, and receipts in chat', async () => {
    const d = deps();
    const opened = vi.fn();
    const outcome = await prepare(d).run(AbortSignal.timeout(10_000), opened);
    expect(opened).toHaveBeenCalledOnce();
    expect(d.widen).toHaveBeenCalledWith(home, ['www.googleapis.com', 'oauth2.googleapis.com']);
    // Verification is bound to the revision this tap just saved.
    expect(d.verify).toHaveBeenCalledWith(home, expect.any(AbortSignal), selection.revision);
    expect(d.narrow).not.toHaveBeenCalled();
    expect(outcome.state).toBe('connected');
    expect(outcome.text).toContain('Ricevuta · Google Calendar collegato');
    expect(outcome.text).toContain('2026-12-29T16:00:00.000Z');
    expect(outcome.text).toContain('eventi del tuo calendario primario, in sola lettura');
    expect(outcome.text).toContain('Fuso orario: America/New_York');
    expect(outcome.text).toContain('www.googleapis.com e oauth2.googleapis.com');
    expect(outcome.text).toContain('Scollega da Muffin');
    expect(outcome.text).toContain('https://myaccount.google.com/permissions');
    expect(outcome.text).not.toMatch(/terminale|muffin calendar|console/i);
  });

  it.each(['refused', 'cancelled', 'browser'] as const)(
    '%s widens nothing and saves nothing',
    async (kind) => {
      const d = deps({
        connect: async () => ({ ok: false, kind, message: 'fixture' }),
      });
      const outcome = await prepare(d).run(AbortSignal.timeout(10_000), () => {});
      expect(outcome).toMatchObject({ state: 'failed', kind });
      expect(outcome.text).toContain('Riprova');
      expect(outcome.text).not.toMatch(/terminale|muffin calendar|console/i);
      expect(d.widen).not.toHaveBeenCalled();
      expect(d.narrow).not.toHaveBeenCalled();
      expect(d.verify).not.toHaveBeenCalled();
    },
  );

  it('a refused wider scope takes back exactly the hosts this tap added', async () => {
    const d = deps({
      connect: async (_home, _browser, _signal, options) => {
        await options.beforeTokenExchange?.();
        return { ok: false, kind: 'scope', message: 'fixture' };
      },
    });
    const outcome = await prepare(d).run(AbortSignal.timeout(10_000), () => {});
    expect(outcome).toMatchObject({ state: 'failed', kind: 'scope' });
    expect(d.narrow).toHaveBeenCalledWith(home, ['www.googleapis.com']);
    expect(d.verify).not.toHaveBeenCalled();
  });

  it('double tap across two prepared tickets runs one consent flow', async () => {
    let release!: (result: CalendarConnectResult) => void;
    const connect = vi.fn(
      () =>
        new Promise<CalendarConnectResult>((resolve) => {
          release = resolve;
        }),
    );
    const d = deps({ connect });
    const first = prepare(d).run(AbortSignal.timeout(10_000), () => {});
    const second = await prepare(d).run(AbortSignal.timeout(10_000), () => {});
    expect(second).toMatchObject({ state: 'failed', kind: 'busy' });
    expect(connect).toHaveBeenCalledOnce();
    release({ ok: true, selection });
    expect((await first).state).toBe('connected');
  });

  it('immediate verification failure keeps the consent and says so', async () => {
    const d = deps({ verify: vi.fn(async () => ({ ok: false })) });
    const outcome = await prepare(d).run(AbortSignal.timeout(10_000), () => {});
    expect(outcome).toMatchObject({ state: 'failed', kind: 'verify' });
    expect(outcome.text).toContain('Verifica accesso');
    expect(d.narrow).not.toHaveBeenCalled();
  });

  it('a selection swapped between connect and verify is not verified or receipted', async () => {
    const d = deps({
      connect: async (_home, _browser, _signal, options) => {
        await options.beforeTokenExchange?.();
        // Saved selection is `selection`; someone swaps the local
        // selection before the post-save verification runs.
        selectCalendar(home, 'altro@example.com', 'Europe/Rome');
        return { ok: true, selection } satisfies CalendarConnectResult;
      },
      // The real verification: the revision mismatch fails as
      // `changed` before any egress, credential or network use.
      verify: vi.fn(verifyCalendarAccess),
    });
    const outcome = await prepare(d).run(AbortSignal.timeout(10_000), () => {});
    expect(d.verify).toHaveBeenCalledWith(home, expect.any(AbortSignal), selection.revision);
    expect(outcome).toMatchObject({ state: 'failed', kind: 'verify' });
    expect(outcome.text).toContain('qualcosa è cambiato dopo il salvataggio');
    expect(outcome.text).toContain('non dichiaro verificato');
    expect(outcome.text).not.toContain('Ricevuta');
    expect(d.narrow).not.toHaveBeenCalled();
  });

  it('a selection rollback failure is its own outcome and claims nothing unproven', async () => {
    const d = deps({
      connect: async (_home, _browser, _signal, options) => {
        await options.beforeTokenExchange?.();
        return { ok: false, kind: 'selection-rollback', message: 'fixture' };
      },
    });
    const outcome = await prepare(d).run(AbortSignal.timeout(10_000), () => {});
    expect(outcome).toMatchObject({ state: 'failed', kind: 'selection-rollback' });
    expect(d.narrow).toHaveBeenCalledWith(home, ['www.googleapis.com']);
    expect(outcome.text).toContain('né a ripristinare la selezione locale precedente');
    expect(outcome.text).toContain('potrebbe essere cambiata');
    expect(outcome.text).toContain('Tocca Riprova');
    expect(outcome.text).not.toContain('Non ho salvato niente');
    expect(outcome.text).not.toMatch(/terminale|muffin calendar|console/i);
    expect(d.verify).not.toHaveBeenCalled();
  });

  it('egress and selection rollback failing together declare both, without a nothing-saved claim', async () => {
    const d = deps({
      narrow: vi.fn(() => false),
      connect: async (_home, _browser, _signal, options) => {
        await options.beforeTokenExchange?.();
        return { ok: false, kind: 'selection-rollback', message: 'fixture' };
      },
    });
    const outcome = await prepare(d).run(AbortSignal.timeout(10_000), () => {});
    expect(outcome).toMatchObject({ state: 'failed', kind: 'egress-selection-rollback' });
    expect(outcome.text).toContain('ripristinare la selezione locale precedente');
    expect(outcome.text).toContain('www.googleapis.com');
    expect(outcome.text).toContain('potrebbero restare consentiti');
    expect(outcome.text).toContain('Tocca Riprova');
    expect(outcome.text).not.toContain('Non ho salvato niente');
    expect(d.verify).not.toHaveBeenCalled();
  });

  it('controller offers connect and availability only to the current owner DM', async () => {
    const d = deps();
    const controller = createConnectionController(
      [],
      undefined,
      undefined,
      () => prepareCalendarConnect(home, browser, d),
      () => calendarConnectAvailability(home, d),
    );
    const owner = { key: 'telegram:1', isCurrentOwnerDm: () => true };
    const other = { key: 'telegram:2', isCurrentOwnerDm: () => false };
    expect(controller.prepareCalendarConnect(other)).toBeNull();
    expect(controller.calendarConnectAvailability(other)).toBeNull();
    expect(controller.calendarConnectAvailability(owner)).toBe('ready');
    const prepared = controller.prepareCalendarConnect(owner);
    expect(prepared?.current()).toBe(true);
    expect((await prepared?.run(AbortSignal.timeout(10_000), () => {}))?.state).toBe('connected');
  });

  it.each([
    'policy',
    'provider',
    'changed',
    'client',
    'debug',
    'selection',
    'selection-rollback',
  ] as const)('%s failure has a plain-words remedy without a terminal', async (kind) => {
    const d = deps({ connect: async () => ({ ok: false, kind, message: 'fixture' }) });
    const outcome = await prepare(d).run(AbortSignal.timeout(10_000), () => {});
    expect(outcome).toMatchObject({ state: 'failed', kind });
    expect(outcome.text.length).toBeGreaterThan(20);
    expect(outcome.text).not.toMatch(/terminale|muffin calendar|console\.cloud/i);
  });

  it('a failed widen aborts as policy before any token exchange, claiming nothing unproven', async () => {
    const d = deps({ widen: vi.fn(() => ({ ok: false as const })) });
    // The default connect mock reaches the hook exactly where the real
    // flow would exchange the code; the hook must throw there.
    const outcome = await prepare(d).run(AbortSignal.timeout(10_000), () => {});
    expect(outcome).toMatchObject({ state: 'failed', kind: 'policy' });
    expect(outcome.text).toContain('prima di chiedere token a Google');
    expect(outcome.text).toContain('Riprova');
    expect(outcome.text).not.toContain('non ho allargato');
    expect(d.narrow).not.toHaveBeenCalled();
    expect(d.verify).not.toHaveBeenCalled();
  });

  it.each([
    ['returns false', vi.fn(() => false)],
    [
      'throws',
      vi.fn(() => {
        throw new Error('fixture');
      }),
    ],
  ])(
    'rollback that %s is a declared egress-rollback outcome with a tappable remedy',
    async (_label, narrow) => {
      const d = deps({
        narrow,
        connect: async (_home, _browser, _signal, options) => {
          await options.beforeTokenExchange?.();
          return { ok: false, kind: 'scope', message: 'fixture' };
        },
      });
      const outcome = await prepare(d).run(AbortSignal.timeout(10_000), () => {});
      expect(outcome).toMatchObject({ state: 'failed', kind: 'egress-rollback' });
      expect(d.narrow).toHaveBeenCalledWith(home, ['www.googleapis.com']);
      expect(outcome.text).toContain('www.googleapis.com');
      expect(outcome.text).toContain('potrebbero restare consentiti');
      expect(outcome.text).toContain('Tocca Riprova');
      expect(outcome.text).not.toContain('non ho allargato');
      expect(d.verify).not.toHaveBeenCalled();
    },
  );

  it('controller passes a live owner-DM recheck into the flow', async () => {
    let guard: (() => boolean) | undefined;
    const d = deps({
      connect: async (_home, _browser, _signal, options) => {
        guard = options.stillAuthorized;
        await options.beforeTokenExchange?.();
        return { ok: true, selection } satisfies CalendarConnectResult;
      },
    });
    const controller = createConnectionController(
      [],
      undefined,
      undefined,
      () => prepareCalendarConnect(home, browser, d),
      () => calendarConnectAvailability(home, d),
    );
    let owner = true;
    const actor = { key: 'telegram:1', isCurrentOwnerDm: () => owner };
    const prepared = controller.prepareCalendarConnect(actor);
    expect((await prepared?.run(AbortSignal.timeout(10_000), () => {}))?.state).toBe('connected');
    expect(guard?.()).toBe(true);
    owner = false;
    expect(guard?.()).toBe(false);
  });
});
