import { describe, expect, it, vi } from 'vitest';
import type { PreparedDisconnect } from '../../core/connections/disconnect.js';
import { ConnectionDisconnects } from './connection-disconnect.js';
import { connectionView } from './connection-views.js';

function setup() {
  let now = 1_700_000_000_000;
  let current = true;
  const run = vi.fn(() => true);
  const disconnect: PreparedDisconnect = {
    provider: 'gmail',
    current: () => current,
    run,
  };
  const buttons = new ConnectionDisconnects(() => now);
  const sent: { text: string; data: string | undefined }[] = [];
  const send = vi.fn(
    async (
      text: string,
      button?: { text: string; callback_data?: string },
      confirmReceipt?: (receipt: unknown) => void,
    ) => {
      sent.push({ text, data: button?.callback_data });
      if (button && confirmReceipt)
        confirmReceipt({ message_id: 20, chat: { id: 1, type: 'private' } });
    },
  );
  const issue = () => {
    const card = buttons.prepare(1, disconnect);
    card.confirm({ message_id: 10, chat: { id: 1, type: 'private' } });
    return card.button.callback_data;
  };
  return {
    buttons,
    run,
    sent,
    send,
    issue,
    replace: () => {
      current = false;
    },
    advance: () => {
      now += 5 * 60_000;
    },
  };
}

describe('private disconnect buttons', () => {
  it('asks, confirms on the new message, then sends a receipt exactly once', () => {
    const { buttons, run, sent, send, issue } = setup();
    const ask = issue();
    expect(buttons.tap(ask, 1, 10, () => true, send)).toContain('Conferma');
    expect(run).not.toHaveBeenCalled();
    expect(sent[0]?.text).toContain('Scollegare Gmail');
    const confirm = sent[0]?.data;
    if (!confirm) throw new Error('confirm ticket missing');
    // Replay of the ask ticket and a tap on the wrong message do nothing.
    expect(buttons.tap(ask, 1, 10, () => true, send)).toContain('scaduta');
    expect(buttons.tap(confirm, 1, 10, () => true, send)).toContain('scaduta');
    expect(run).not.toHaveBeenCalled();

    const again = setup();
    const ask2 = again.issue();
    again.buttons.tap(ask2, 1, 10, () => true, again.send);
    const confirm2 = again.sent[0]?.data;
    if (!confirm2) throw new Error('confirm ticket missing');
    expect(again.buttons.tap(confirm2, 1, 20, () => true, again.send)).toContain('scollegato');
    expect(again.run).toHaveBeenCalledTimes(1);
    expect(again.sent.at(-1)?.text).toContain('Ricevuta · Gmail scollegato');
    expect(again.buttons.tap(confirm2, 1, 20, () => true, again.send)).toContain('scaduta');
    expect(again.run).toHaveBeenCalledTimes(1);
  });

  it('canary: wrong chat, non-owner gate, expiry and changed selection refuse silently', () => {
    for (const mutate of ['chat', 'gate', 'expiry', 'changed'] as const) {
      const ctx = setup();
      const ask = ctx.issue();
      if (mutate === 'expiry') ctx.advance();
      if (mutate === 'changed') ctx.replace();
      const answer = ctx.buttons.tap(
        ask,
        mutate === 'chat' ? 2 : 1,
        10,
        () => mutate !== 'gate',
        ctx.send,
      );
      expect(answer, mutate).toContain('scaduta');
      expect(ctx.run, mutate).not.toHaveBeenCalled();
      expect(ctx.sent, mutate).toEqual([]);
    }
  });

  it('card shows plain state, permissions and official link, never terminal commands', () => {
    const status = () => ({
      provider: 'github' as const,
      state: 'disconnected' as const,
      reason: 'disconnected' as const,
    });
    const view = connectionView(status, 'github');
    expect(view.text).toContain('Non collegato');
    expect(view.text).toContain('sola lettura, un solo repository');
    expect(view.text).toContain('Solo tu, da questa chat privata');
    expect(view.text).not.toMatch(/muffin (secret|github|gmail|calendar|mcp) /);
    expect(JSON.stringify(view.keyboard)).toContain(
      'https://github.com/settings/personal-access-tokens/new',
    );
    const configured = connectionView(
      () => ({
        provider: 'gmail' as const,
        state: 'configured' as const,
        reason: 'configured' as const,
      }),
      'gmail',
      { text: 'Verifica accesso', callback_data: 'check:x' },
      { text: 'Scollega da Muffin', callback_data: 'disc:x' },
    );
    expect(configured.text).toContain('ricevuta');
    expect(JSON.stringify(configured.keyboard)).toContain('disc:x');
    expect(JSON.stringify(configured.keyboard)).toContain('myaccount.google.com/permissions');
  });
});
