import { describe, expect, it, vi } from 'vitest';
import type { AccessState, CheckableService, PreparedCheck } from '../../core/connections/check.js';
import { createConnectionController } from '../../core/connections/controller.js';
import { ConnectionChecks } from './connection-checks.js';

function pendingCheck() {
  let resolve!: (value: AccessState) => void;
  const promise = new Promise<AccessState>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function setup(
  provider: CheckableService = 'gmail',
  service: PreparedCheck['run'] = async () => 'usable',
) {
  let now = 0;
  let owner = true;
  let selected = true;
  const run = vi.fn(service);
  const notify = vi.fn(async (_text: string, _active: () => boolean) => {});
  const stopped = new AbortController();
  const buttons = new ConnectionChecks(() => now);
  const controller = createConnectionController([], () => ({
    provider,
    run,
    current: () => selected,
  }));
  const actor = { key: 'telegram:1', isCurrentOwnerDm: () => owner };
  const check = controller.prepareCheck(actor, provider);
  if (!check) throw new Error('check missing');
  const issue = (id?: number) => {
    const card = buttons.prepare(1, check);
    if (id !== undefined) card.confirm(id);
    return card.button.callback_data;
  };
  return {
    buttons,
    notify,
    run,
    stopped,
    issue,
    press: (token: string, chat = 1, id = 10) =>
      buttons.start(token, chat, id, stopped.signal, notify),
    unpair: () => {
      owner = false;
    },
    replace: () => {
      selected = false;
    },
    advance: () => {
      now += 5 * 60_000;
    },
  };
}

describe('private access check buttons', () => {
  it('requires a receipt, the same chat and message, and a fresh unused button', async () => {
    const f = setup();
    f.press(f.issue());
    f.press(f.issue(0));
    const old = f.issue(10);
    f.advance();
    f.press(old);
    const removed = f.issue(10);
    f.buttons.forget(1, 10);
    f.press(removed);
    const superseded = f.issue(11);
    const last = f.issue(10);
    f.press(superseded, 1, 11);
    f.press(last, 2);
    f.press(last, 1, 20);
    expect(f.run).not.toHaveBeenCalled();
    f.press(last);
    f.press(last);
    await f.buttons.drain();
    expect(f.run).toHaveBeenCalledTimes(1);
    expect(f.notify).toHaveBeenCalledTimes(1);
  });

  it.each(['unpair', 'replace'] as const)(
    'drops a result and rejects subsequent taps on %s',
    async (invalidate) => {
      const task = pendingCheck();
      const f = setup('github', () => task.promise);
      f.press(f.issue(10));
      const next = f.issue(11);
      f[invalidate]();
      task.resolve('usable');
      await f.buttons.drain();
      f.press(next, 1, 11);
      expect(f.run).toHaveBeenCalledTimes(1);
      expect(f.notify).not.toHaveBeenCalled();
    },
  );

  it('observes stop even if a service ignores cancellation', async () => {
    const task = pendingCheck();
    const f = setup('calendar', () => task.promise);
    f.press(f.issue(10));
    f.stopped.abort();
    await f.buttons.drain();
    task.resolve('usable');
    expect(f.notify).not.toHaveBeenCalled();
  }, 2000);

  it('returns a fixed failure without a server diagnostic and never repeats a check on a missing delivery receipt', async () => {
    const f = setup('calendar', async () => {
      throw new Error('private-service-error');
    });
    f.notify.mockRejectedValueOnce(new Error('delivery uncertain'));
    const key = f.issue(10);
    f.press(key);
    f.press(f.issue(11), 1, 11);
    await f.buttons.drain();
    f.press(key);
    expect(f.run).toHaveBeenCalledTimes(1);
    expect(f.notify.mock.calls[0]?.[0]).toContain('Google Calendar · Verifica non riuscita');
    expect(f.notify.mock.calls[0]?.[0]).not.toContain('private-service-error');
  });
});
