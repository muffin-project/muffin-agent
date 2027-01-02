import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Update } from '@grammyjs/types';
import { describe, expect, it, vi } from 'vitest';
import type { LoopDeps } from '../../agent/loop.js';
import type { Provider } from '../../agent/providers/types.js';
import { buildRuntime } from '../../agent/runtime.js';
import { runInit } from '../../cli/init.js';
import {
  type AuthReconnectDeps,
  authReconnectStatus,
  prepareAuthReconnect,
} from '../../core/connections/auth-reconnect.js';
import { createConnectionController } from '../../core/connections/controller.js';
import { ModelLane } from '../../core/turns/model-lane.js';
import type { TelegramApi } from './api.js';
import { TelegramConnector } from './connector.js';
import { TelegramDeliveryStore } from './delivery.js';
import { UpdateInbox } from './updates.js';

/**
 * Wiring proof for the auth reconnect card (#1342): a real
 * `/connetti chatgpt` update in the owner DM, through the real
 * connector and the real connection controller (only the provider
 * deps are fake), must land on the ChatGPT card with its Ricollega
 * button. Removing the `/connetti` argument branch or the auth
 * branch in `showConnectionView` sends the service list instead and
 * this test fails — a unit test of the view alone cannot see that.
 */

const OWNER = 555101;

describe('/connetti chatgpt wiring', () => {
  it('owner DM reaches the ChatGPT card with an opaque Ricollega button', async () => {
    const home = mkdtempSync(join(tmpdir(), 'muffin-auth-wiring-'));
    const workspace = mkdtempSync(join(tmpdir(), 'muffin-auth-wiring-ws-'));
    runInit({ home, apiKey: 'test-key' });
    const runtime = buildRuntime(home, workspace);
    try {
      const sent: { text: string; keyboard?: { text: string; callback_data?: string }[][] }[] = [];
      let nextMessageId = 100;
      const receipt = () => ({
        message_id: nextMessageId++,
        chat: { id: OWNER, type: 'private' },
      });
      const api = {
        getMe: async () => ({ id: 1, is_bot: true, first_name: 'muffin', username: 'muffinbot' }),
        getUpdates: async () => [],
        setMyCommands: async () => true,
        sendMessage: async (
          _chatId: number,
          text: string,
          options?: { keyboard?: { text: string; callback_data?: string }[][] },
        ) => {
          sent.push({ text, ...(options?.keyboard ? { keyboard: options.keyboard } : {}) });
          return receipt() as never;
        },
        sendRichMessage: async (
          _chatId: number,
          rich: { html?: string; blocks?: unknown[] },
          options?: { keyboard?: { text: string; callback_data?: string }[][] },
        ) => {
          sent.push({
            text: rich.html ?? JSON.stringify(rich.blocks ?? []),
            ...(options?.keyboard ? { keyboard: options.keyboard } : {}),
          });
          return receipt() as never;
        },
        sendChatAction: async () => true,
        sendMessageDraft: async () => true,
        editMessageText: async () => receipt() as never,
        editMessageRichText: async () => receipt() as never,
        deleteMessage: async () => true,
      } as unknown as TelegramApi;

      const turns: string[] = [];
      const provider: Provider = {
        kind: 'openai-compat',
        chat: async () => {
          turns.push('turn ran');
          throw new Error('the card must not run a model turn');
        },
      };

      const deps: AuthReconnectDeps = {
        chatgptSession: () => ({
          profileId: 'profile-1',
          connected: true,
          usable: false,
          renewable: false,
          accessExpired: true,
          needsLogin: true,
          planLimited: false,
          scopes: ['offline_access'],
          expiresAt: 1_000,
        }),
        xaiStatus: () => ({
          connected: false,
          usable: false,
          renewable: false,
          accessExpired: true,
          needsLogin: true,
        }),
        chatgptSignIn: vi.fn(async () => {}),
        chatgptListModels: vi.fn(async () => 0),
        xaiBegin: vi.fn(async () => {
          throw new Error('not in this test');
        }),
        xaiExchange: vi.fn(async () => ({ accessToken: 'unused' })),
        xaiSave: vi.fn(async () => {}),
        xaiProbeModels: vi.fn(async () => ({ ok: true as const, models: 0 })),
        clearPauses: vi.fn(() => 0),
        now: () => new Date(),
      };
      const browser = vi.fn(async () => {});
      const serviceConnections = createConnectionController(
        [],
        undefined,
        undefined,
        undefined,
        undefined,
        {
          prepare: (providerId) => prepareAuthReconnect(home, providerId, browser, deps),
          status: (providerId) => authReconnectStatus(home, providerId, deps),
        },
      );

      const inbox = new UpdateInbox(runtime.db);
      const connector = new TelegramConnector({
        loop: {
          ...runtime.deps,
          provider,
          workMessageOwner: () => ({ userId: OWNER, chatId: OWNER }),
        } satisfies LoopDeps,
        sessions: runtime.deps.sessions,
        lane: new ModelLane(),
        inbox,
        delivery: new TelegramDeliveryStore(runtime.db),
        api,
        config: { token: 't', ownerUserId: OWNER, ownerChatId: OWNER },
        connectionStatus: (providerId) => ({
          provider: providerId,
          state: 'disconnected',
          reason: 'disconnected',
        }),
        serviceConnections,
      });

      const update = {
        update_id: 1,
        message: {
          message_id: 1,
          date: Math.floor(Date.now() / 1000),
          chat: { id: OWNER, type: 'private' },
          from: { id: OWNER, is_bot: false, first_name: 'owner' },
          text: '/connetti chatgpt',
        },
      } as unknown as Update;
      inbox.accept([update], new Date().toISOString());
      await (connector as unknown as { drain: () => Promise<void> }).drain();

      expect(turns).toEqual([]);
      expect(deps.chatgptSignIn).not.toHaveBeenCalled();
      expect(browser).not.toHaveBeenCalled();
      const card = sent.find((entry) => entry.keyboard !== undefined);
      expect(card, JSON.stringify(sent)).toBeDefined();
      expect(card?.text).toContain('ChatGPT');
      expect(card?.text).toContain('Da ricollegare');
      expect(card?.text).toContain('auth.openai.com');
      expect(card?.text).toContain('api.openai.com');
      const buttons = card?.keyboard?.flat() ?? [];
      const reconnect = buttons.find((button) => button.text === 'Ricollega ChatGPT');
      expect(reconnect, JSON.stringify(buttons)).toBeDefined();
      expect(reconnect?.callback_data).toMatch(/^conn:[0-9a-f]{32}$/);
      expect(reconnect?.callback_data).not.toContain('chatgpt');
    } finally {
      runtime.close();
    }
  });
});
