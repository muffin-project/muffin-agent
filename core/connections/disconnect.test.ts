import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { selectGmailAccount } from '../gmail/grant.js';
import { connectionProviders, services } from './catalog.js';
import { disconnectReceipt, prepareConnectionDisconnect } from './disconnect.js';
import { localConnectionStatus } from './status.js';

describe('chat disconnect preparation and catalog', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'muffin-disconnect-'));
    mkdirSync(join(home, 'rot'));
    mkdirSync(join(home, 'secrets'), { mode: 0o700 });
    writeFileSync(
      join(home, 'rot', 'egress.json'),
      JSON.stringify({ schemaVersion: 1, allow: ['gmail.googleapis.com'] }),
    );
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it('removes only the captured local selection and refuses after a change', () => {
    expect(prepareConnectionDisconnect(home, 'gmail')).toBeNull();
    expect(prepareConnectionDisconnect(home, 'mcp')).toBeNull();
    selectGmailAccount(home, 'owner@example.org');
    const stale = prepareConnectionDisconnect(home, 'gmail');
    selectGmailAccount(home, 'other@example.org');
    expect(stale?.current()).toBe(false);
    expect(stale?.run()).toBe(false);
    expect(localConnectionStatus(home, 'gmail').state).not.toBe('disconnected');

    const prepared = prepareConnectionDisconnect(home, 'gmail');
    expect(prepared?.run()).toBe(true);
    expect(localConnectionStatus(home, 'gmail').state).toBe('disconnected');
    expect(prepared?.run()).toBe(false);
  });

  it('receipt names what was and was not revoked, with no identifiers', () => {
    const receipt = disconnectReceipt('gmail', new Date('2026-12-29T12:00:00Z'));
    expect(receipt).toContain('Gmail scollegato');
    expect(receipt).toContain('2026-12-29T12:00:00.000Z');
    expect(receipt).toContain('https://myaccount.google.com/permissions');
    expect(receipt).toContain('il segreto locale sul computer di Muffin resta salvato');
    expect(disconnectReceipt('calendar', new Date())).toContain('resta salvato');
    expect(receipt).not.toContain('@');
    expect(disconnectReceipt('github', new Date())).toContain(
      'https://github.com/settings/personal-access-tokens',
    );
  });

  it('catalog chat text has official links only and no terminal commands', () => {
    const officialHosts = new Set([
      'github.com',
      'myaccount.google.com',
      'console.cloud.google.com',
    ]);
    for (const id of connectionProviders) {
      const service = services[id];
      const chatText = [
        service.scope,
        service.permissions,
        service.remaining,
        ...service.guided,
      ].join('\n');
      expect(chatText, id).not.toMatch(/muffin (secret|github|gmail|calendar|mcp) /);
      expect(chatText, id).not.toContain('secret://');
      for (const link of Object.values(service.links)) {
        const url = new URL(link.url);
        expect(url.protocol, id).toBe('https:');
        expect(officialHosts.has(url.hostname), `${id} ${url.hostname}`).toBe(true);
      }
    }
  });
});
