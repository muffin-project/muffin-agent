import { calendarAgendaStatus } from '../calendar/agenda.js';
import { locateSecret, requireOrdinarySecretName, requireSecretRef } from '../config/config.js';
import { githubReadStatus } from '../github/read.js';
import { gmailMetadataStatus } from '../gmail/metadata.js';
import { loadMcpRegistry } from '../mcp/registry.js';
import type { ConnectionProvider, LocalConnection } from './catalog.js';

/** Offline projection only. Never return a grant, address, path, command or raw diagnostic. */
export function localConnectionStatus(home: string, provider: ConnectionProvider): LocalConnection {
  const invalid = { provider, state: 'failed', reason: 'invalid' } as const;
  try {
    if (provider === 'mcp') {
      const servers = Object.values(loadMcpRegistry(home).servers);
      const count = servers.length;
      let missing = false;
      for (const server of servers) {
        for (const ref of Object.values(server.env)) {
          if (!ref.startsWith('secret://')) continue;
          requireOrdinarySecretName(requireSecretRef(ref));
          if (!locateSecret(ref, home)) missing = true;
        }
      }
      if (missing) return { provider, state: 'needs-consent', reason: 'credential', count };
      const state = count ? 'configured' : 'disconnected';
      return { provider, state, reason: state, count };
    }
    const { state: reason } = {
      github: githubReadStatus,
      gmail: gmailMetadataStatus,
      calendar: calendarAgendaStatus,
    }[provider](home);
    switch (reason) {
      case 'configured':
      case 'renewal':
        return { provider, state: 'configured', reason };
      case 'credential':
        return { provider, state: 'needs-consent', reason };
      case 'disconnected':
        return { provider, state: 'disconnected', reason };
      case 'egress':
      case 'oauth-policy':
        return { provider, state: 'failed', reason };
      default:
        return invalid;
    }
  } catch {
    // One corrupt local entry must not hide the rest or disclose its contents.
    return invalid;
  }
}
