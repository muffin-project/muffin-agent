import { verifyCalendarAccess } from '../calendar/agenda.js';
import { loadCalendarSelection } from '../calendar/selection.js';
import { githubGrantRevision, verifyGithubRead } from '../github/read.js';
import { loadGmailGrant } from '../gmail/grant.js';
import { verifyGmailProfile } from '../gmail/metadata.js';
import type { ConnectionProvider } from './catalog.js';
import { localConnectionStatus } from './status.js';

export type CheckableService = Exclude<ConnectionProvider, 'mcp'>;
export type AccessState = 'usable' | 'needs-consent' | 'failed';
export type PreparedCheck = {
  provider: CheckableService;
  host?: true;
  current(): boolean;
  run(signal: AbortSignal): Promise<AccessState>;
};

const revision = {
  github: githubGrantRevision,
  gmail: (home: string) => loadGmailGrant(home)?.revision,
  calendar: (home: string) => loadCalendarSelection(home)?.revision,
};
const verify = {
  github: verifyGithubRead,
  gmail: verifyGmailProfile,
  calendar: verifyCalendarAccess,
};

/** Local preparation only. Capture the selection revision, never an address,
 * repository, token or URL. Stdio programs cannot be checked from chat. */
export function prepareConnectionCheck(
  home: string,
  provider: ConnectionProvider,
): PreparedCheck | null {
  if (provider === 'mcp') return null;
  try {
    const read = revision[provider];
    const expected = read(home);
    if (!expected || localConnectionStatus(home, provider).state !== 'configured') return null;
    const current = () => {
      try {
        return read(home) === expected;
      } catch {
        return false;
      }
    };
    return {
      provider,
      current,
      async run(signal) {
        if (signal.aborted || !current()) return 'failed';
        try {
          const result = await verify[provider](home, signal, expected);
          if (signal.aborted || !current()) return 'failed';
          if (result.ok) return 'usable';
          if (
            result.error === 'credential' ||
            result.error === 'identity' ||
            localConnectionStatus(home, provider).state === 'needs-consent'
          )
            return 'needs-consent';
          return 'failed';
        } catch {
          return 'failed';
        }
      },
    };
  } catch {
    return null;
  }
}
