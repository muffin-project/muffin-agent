import { disconnectCalendarOAuth } from '../calendar/oauth.js';
import { loadCalendarSelection } from '../calendar/selection.js';
import { disconnectGithubRead, githubGrantRevision } from '../github/read.js';
import { disconnectGmail, loadGmailGrant } from '../gmail/grant.js';
import { type ConnectionProvider, connectionEgressHosts, services } from './catalog.js';
import { localConnectionStatus } from './status.js';

export type DisconnectableService = Exclude<ConnectionProvider, 'mcp'>;
export type PreparedDisconnect = {
  provider: DisconnectableService;
  /** True while the exact selection captured at prepare time is current. */
  current(): boolean;
  /** Remove the local grant only. False if it changed or removal failed. */
  run(): boolean;
};

const revision = {
  github: githubGrantRevision,
  gmail: (home: string) => loadGmailGrant(home)?.revision ?? null,
  calendar: (home: string) => loadCalendarSelection(home)?.revision ?? null,
};
const remove = {
  github: disconnectGithubRead,
  gmail: disconnectGmail,
  calendar: disconnectCalendarOAuth,
};

/**
 * Local preparation only, mirroring prepareConnectionCheck: capture the
 * selection revision, never an address, repository or credential. MCP
 * programs are never removed from chat.
 */
export function prepareConnectionDisconnect(
  home: string,
  provider: ConnectionProvider,
): PreparedDisconnect | null {
  if (provider === 'mcp') return null;
  try {
    const read = revision[provider];
    const expected = read(home);
    if (!expected || localConnectionStatus(home, provider).state === 'disconnected') return null;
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
      run() {
        if (!current()) return false;
        try {
          remove[provider](home);
        } catch {
          return false;
        }
        return localConnectionStatus(home, provider).state === 'disconnected';
      },
    };
  } catch {
    return null;
  }
}

/** Receipt sent to the owner DM after a chat disconnect. No identifiers. */
export function disconnectReceipt(provider: DisconnectableService, at: Date): string {
  const service = services[provider];
  const lines = [
    `Ricevuta · ${service.name} scollegato da questa Home`,
    `Quando: ${at.toISOString()}`,
    'Cosa ho rimosso: la selezione locale di Muffin. Da ora Muffin non legge più questo servizio.',
    'Cosa non ho rimosso: la credenziale presso il servizio resta valida finché non la revochi tu.',
    'Cosa resta salvato: il segreto locale sul computer di Muffin resta salvato. ' +
      'Se non ti serve più, rimuovilo tu da quel computer.',
  ];
  if (provider === 'calendar')
    lines.push(
      'Gli host ' +
        connectionEgressHosts.calendar.join(' e ') +
        ' restano consentiti nella policy di rete di questa Home finché non li togli tu: ' +
        'scollegare non restringe la rete di sorpresa.',
    );
  if ('revoke' in service.links)
    lines.push(`Revoca presso il servizio: ${service.links.revoke.url}`);
  lines.push('Per ricollegarlo: /connetti');
  return lines.join('\n');
}
