import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { selectCalendar } from '../calendar/selection.js';
import { selectGmailAccount } from '../gmail/grant.js';
import { prepareConnectionCheck } from './check.js';

const race = vi.hoisted(() => ({
  onRead: undefined as ((data: string) => void) | undefined,
  credential: vi.fn(() => {
    throw new Error('should not access any credential');
  }),
  oauth: vi.fn(() => {
    throw new Error('should not begin a refresh');
  }),
}));

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    readFileSync(...args: Parameters<typeof fs.readFileSync>) {
      const data = fs.readFileSync(...args);
      if (typeof data === 'string') race.onRead?.(data);
      return data;
    },
  };
});
vi.mock('../config/config.js', async (original) => ({
  ...(await original<typeof import('../config/config.js')>()),
  readSecret: race.credential,
}));
vi.mock('../calendar/oauth.js', async (original) => ({
  ...(await original<typeof import('../calendar/oauth.js')>()),
  calendarOAuthAccess: race.oauth,
}));

describe('private access check selection', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'muffin-card-selection-'));
    mkdirSync(join(home, 'rot'));
    mkdirSync(join(home, 'secrets'), { mode: 0o700 });
    writeFileSync(
      join(home, 'rot', 'egress.json'),
      JSON.stringify({
        schemaVersion: 1,
        allow: ['api.github.com', 'gmail.googleapis.com', 'www.googleapis.com'],
      }),
    );
  });
  afterEach(() => {
    race.onRead = undefined;
    vi.clearAllMocks();
    rmSync(home, { recursive: true, force: true });
  });

  it.each([
    ['github', 'github-read.json', 'github_read_token'],
    ['gmail', 'gmail-metadata.json', 'gmail_metadata_token'],
    ['calendar', 'calendar-agenda.json', 'google_calendar_read_token'],
  ] as const)(
    'does not probe a replacement %s selection between the card and the adapter',
    async (service, filename, secret) => {
      const file = join(home, filename);
      function select() {
        if (service === 'gmail') selectGmailAccount(home, 'fixture@example.org');
        else if (service === 'calendar') selectCalendar(home, 'fixture@example.org', 'Europe/Rome');
        else
          writeFileSync(
            file,
            JSON.stringify({
              schemaVersion: 1,
              revision: randomUUID(),
              grant: { repository: 'sample/repo', repoId: 7 },
            }),
            { mode: 0o600 },
          );
      }
      select();
      writeFileSync(join(home, 'secrets', secret), 'fixture', { mode: 0o600 });
      const check = prepareConnectionCheck(home, service);
      if (!check) throw new Error('missing local selection');
      const before = readFileSync(file, 'utf8');
      // Simulate another CLI selecting the same resource just after the
      // initial current() read, but before the adapter opens its own grant.
      race.onRead = (text) => {
        if (text !== before) return;
        race.onRead = undefined;
        select();
      };
      expect(await check.run(new AbortController().signal)).toBe('failed');
      expect(readFileSync(file, 'utf8')).not.toBe(before);
      expect(check.current()).toBe(false);
      expect(race.oauth).not.toHaveBeenCalled();
      expect(race.credential).not.toHaveBeenCalled();
    },
  );
});
