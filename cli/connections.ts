import {
  type ConnectionProvider,
  connectionProviders,
  type LocalConnection,
  services,
} from '../core/connections/catalog.js';
import { localConnectionStatus } from '../core/connections/status.js';

export const CONNECTIONS_USAGE = `usage:
  muffin connections [status] [--json]

Check local configuration for GitHub, Gmail, Calendar and MCP.
No provider request, token refresh or server startup. Run the check for one
service explicitly to verify access. The MCP check starts approved programs.`;

function nextStep({ provider, state }: LocalConnection): string {
  const service = services[provider];
  if (state === 'configured') return service.check;
  if (state === 'failed' || (state === 'needs-consent' && provider === 'mcp'))
    return service.inspect;
  return 'muffin ' + provider + ' --help';
}

export function cmdConnections(home: string, args: string[]): number {
  const rest = args[0] === 'status' ? args.slice(1) : args;
  if (rest.length > 1 || (rest.length === 1 && rest[0] !== '--json')) {
    process.stderr.write(CONNECTIONS_USAGE + '\n');
    return 78;
  }
  const connections = connectionProviders.map((id: ConnectionProvider) => {
    const status = localConnectionStatus(home, id);
    return { ...status, next: nextStep(status) };
  });
  if (rest[0] === '--json') {
    process.stdout.write(JSON.stringify({ online: false, connections }) + '\n');
  } else {
    process.stdout.write('Connections · local configuration only. Access is unverified.\n');
    for (const { provider, state, reason, count, next } of connections) {
      const detail = reason === state ? '' : ' (' + reason + ')';
      const total = count === undefined ? '' : ' (' + count + ')';
      process.stdout.write(
        services[provider].name + total + ' · ' + state + detail + ' · ' + next + '\n',
      );
    }
    process.stdout.write('The MCP check starts approved server programs.\n');
  }
  return connections.some((status) => status.state === 'failed' || status.state === 'needs-consent')
    ? 1
    : 0;
}
