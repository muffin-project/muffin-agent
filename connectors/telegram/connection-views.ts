import { type ConnectionProvider, connectionProviders } from '../../agent/tools/open-view.js';
import type { InlineButton } from './api.js';

export const CONNECTIONS_COMMAND = 'connettori';
export const CONNECTIONS_CALLBACK = 'view:';
export const OPEN_CONNECTIONS_CALLBACK = 'view:connections';
export type ConnectionStatus = Record<ConnectionProvider, () => string>;

const names: Record<ConnectionProvider, string> = { github: 'GitHub', gmail: 'Gmail' };

export function connectionProvider(data: string | undefined): ConnectionProvider | undefined {
  return connectionProviders.find((provider) => data === CONNECTIONS_CALLBACK + provider);
}

export function connectionView(
  status: ConnectionStatus,
  provider?: ConnectionProvider,
): { text: string; keyboard: InlineButton[][] } {
  if (provider === undefined) {
    return {
      text: 'Connettori\nScegli il servizio di cui vuoi vedere lo stato.',
      keyboard: connectionProviders.map((id) => [
        { text: names[id], callback_data: CONNECTIONS_CALLBACK + id },
      ]),
    };
  }
  return {
    text:
      `${names[provider]} · sola lettura\n${status[provider]()}\n\n` +
      'Collegamento da Telegram: manca un flusso di autorizzazione verificato per questo servizio.',
    keyboard: [[{ text: 'Connettori', callback_data: OPEN_CONNECTIONS_CALLBACK }]],
  };
}
