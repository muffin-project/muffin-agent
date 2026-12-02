import { afterEach, describe, expect, it, vi } from 'vitest';
import { TelegramApi } from './api.js';

/**
 * ADR-0118 U5: `SendOptions.silent` diventa `disable_notification` nel corpo
 * della richiesta, per `sendMessage` e per `sendRichMessage`, e senza non c'è.
 * Si guarda la richiesta vera che parte verso la Bot API, non un mock di
 * `sendMessage`: è lì che il suono si decide.
 */

afterEach(() => vi.unstubAllGlobals());

function apiConFetchFinto(): { api: TelegramApi; corpi: Record<string, unknown>[] } {
  const corpi: Record<string, unknown>[] = [];
  const fetchFinto = (async (_url: string, init?: { body?: string }) => {
    corpi.push(JSON.parse(init?.body ?? '{}') as Record<string, unknown>);
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  vi.stubGlobal('fetch', fetchFinto);
  return { api: new TelegramApi('123:abc'), corpi };
}

describe('disable_notification', () => {
  it('sendMessage: con silent parte, senza no', async () => {
    const { api, corpi } = apiConFetchFinto();
    await api.sendMessage(1, 'ciao', { silent: true });
    await api.sendMessage(1, 'ciao');
    await api.sendMessage(1, 'ciao', { silent: false });
    expect(corpi[0]).toMatchObject({ disable_notification: true });
    expect(corpi[1]).not.toHaveProperty('disable_notification');
    expect(corpi[2]).not.toHaveProperty('disable_notification');
  });

  it('sendRichMessage: con silent parte, senza no', async () => {
    const { api, corpi } = apiConFetchFinto();
    const rich = {
      blocks: [{ type: 'paragraph', text: [{ type: 'text', text: 'ciao' }] }],
    } as never;
    await api.sendRichMessage(1, rich, { silent: true });
    await api.sendRichMessage(1, rich);
    expect(corpi[0]).toMatchObject({ disable_notification: true });
    expect(corpi[1]).not.toHaveProperty('disable_notification');
  });
});
