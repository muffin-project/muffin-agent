import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { selectCalendar } from '../calendar/selection.js';
import { disconnectGithubRead } from '../github/read.js';
import { disconnectGmail, selectGmailAccount } from '../gmail/grant.js';
import { connectionProviders } from './catalog.js';
import { localConnectionStatus } from './status.js';

describe('local connection status', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'muffin-connectors-'));
    mkdirSync(join(home, 'rot'));
    mkdirSync(join(home, 'secrets'), { mode: 0o700 });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new Error('an offline status cannot fetch');
      }),
    );
  });
  afterEach(() => {
    try {
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      rmSync(home, { recursive: true, force: true });
    }
  });

  function allow(...hosts: string[]) {
    writeFileSync(
      join(home, 'rot', 'egress.json'),
      JSON.stringify({ schemaVersion: 1, allow: hosts }),
    );
  }

  it('distinguishes setup, a policy block, consent, local configuration and removal without exposing the account', () => {
    const read = () => localConnectionStatus(home, 'gmail');
    expect(connectionProviders.map((id) => localConnectionStatus(home, id).state)).toEqual([
      'disconnected',
      'disconnected',
      'disconnected',
      'disconnected',
    ]);
    const address = 'private-sample@example.org';
    selectGmailAccount(home, address);
    expect(read()).toMatchObject({ state: 'failed', reason: 'egress' });
    allow('gmail.googleapis.com');
    expect(read()).toMatchObject({ state: 'needs-consent', reason: 'credential' });
    const canary = 'only-in-the-home-test-fixture';
    writeFileSync(join(home, 'secrets', 'gmail_metadata_token'), canary, { mode: 0o600 });
    expect(read()).toMatchObject({ state: 'configured' });
    expect(JSON.stringify(read())).not.toContain(address);
    expect(JSON.stringify(read())).not.toContain(canary);
    disconnectGmail(home);
    expect(read().state).toBe('disconnected');
  });

  it('keeps the calendar consent independent from Gmail and the GitHub tombstone', () => {
    allow('www.googleapis.com', 'gmail.googleapis.com', 'api.github.com');
    const selection = selectCalendar(home, 'private-sample@example.org', 'Europe/Rome');
    const read = () => localConnectionStatus(home, 'calendar');
    expect(read().state).toBe('needs-consent');
    writeFileSync(join(home, 'secrets', 'gmail_metadata_token'), 'fixture', { mode: 0o600 });
    expect(read().state).toBe('needs-consent');
    // C9: the legacy static read token is dead — it configures nothing.
    writeFileSync(join(home, 'secrets', 'google_calendar_read_token'), 'fixture', { mode: 0o600 });
    expect(read().state).toBe('needs-consent');
    const client = { client_id: 'fixture.apps.googleusercontent.com', client_secret: 'fixture' };
    writeFileSync(
      join(home, 'secrets', 'google_calendar_desktop_client'),
      JSON.stringify({ installed: client }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(home, 'secrets', 'google_calendar_oauth_session'),
      JSON.stringify({
        calendarRevision: selection.revision,
        sessionId: randomUUID(),
        clientHash: createHash('sha256').update(JSON.stringify(client)).digest('hex'),
        access: 'fixture-access',
        refresh: 'fixture-refresh',
        expires: Date.now() + 3_600_000,
      }),
      { mode: 0o600 },
    );
    expect(read().state).toBe('configured');
    expect(JSON.stringify(read())).not.toContain('private-sample');
    writeFileSync(
      join(home, 'github-read.json'),
      JSON.stringify({
        schemaVersion: 1,
        revision: randomUUID(),
        grant: { repository: 'sample/private-repo', repoId: 7 },
      }),
      { mode: 0o600 },
    );
    const github = () => localConnectionStatus(home, 'github');
    expect(github().state).toBe('needs-consent');
    writeFileSync(join(home, 'secrets', 'github_read_token'), 'fixture', { mode: 0o600 });
    expect(github().state).toBe('configured');
    expect(JSON.stringify(github())).not.toContain('private-repo');
    disconnectGithubRead(home);
    expect(github().state).toBe('disconnected');
    expect(read().state).toBe('configured');
  });

  it('isolates malformed grants and an invalid MCP registry without returning raw errors', () => {
    for (const file of ['mcp.json', 'gmail-metadata.json', 'github-read.json']) {
      writeFileSync(join(home, file), 'this-is-sensitive-raw-input');
    }
    const statuses = connectionProviders.map((id) => localConnectionStatus(home, id));
    expect(statuses.map(({ state }) => state)).toEqual([
      'failed',
      'failed',
      'disconnected',
      'failed',
    ]);
    expect(JSON.stringify(statuses)).not.toContain('this-is-sensitive-raw-input');
    expect(JSON.stringify(statuses)).not.toContain(home);
  });

  it('counts configured servers without running or identifying them', () => {
    const server = {
      command: 'private-binary',
      args: ['--private-arg'],
      env: { NOTE: 'private-value' },
      approvedAt: '2026-12-22',
      tools: { private_tool: '0'.repeat(64) },
    };
    writeFileSync(
      join(home, 'mcp.json'),
      JSON.stringify({
        schemaVersion: 1,
        servers: { private_server: server },
      }),
    );
    const status = localConnectionStatus(home, 'mcp');
    expect(status).toMatchObject({ state: 'configured', count: 1 });
    expect(JSON.stringify(status)).not.toContain('private');
  });

  it('finds a missing MCP credential in any registered server without starting it or reading secrets', () => {
    const server = {
      command: 'private-binary',
      approvedAt: '2026-12-22',
      tools: { private_tool: '0'.repeat(64) },
    };
    const register = (ref: string) =>
      writeFileSync(
        join(home, 'mcp.json'),
        JSON.stringify({
          schemaVersion: 1,
          servers: { local: server, other: { ...server, env: { KEY: ref } } },
        }),
      );
    const read = () => localConnectionStatus(home, 'mcp');
    register('secret://private_ref');
    expect(read()).toEqual({
      provider: 'mcp',
      state: 'needs-consent',
      reason: 'credential',
      count: 2,
    });
    writeFileSync(join(home, 'secrets', 'private_ref'), 'private-value', { mode: 0o600 });
    expect(read()).toEqual({
      provider: 'mcp',
      state: 'configured',
      reason: 'configured',
      count: 2,
    });
    register('secret://google_calendar_oauth_session');
    expect(read()).toEqual({ provider: 'mcp', state: 'failed', reason: 'invalid' });
    register('secret://private/ref');
    expect(read()).toEqual({ provider: 'mcp', state: 'failed', reason: 'invalid' });
  });
});
