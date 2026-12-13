import { type ConnectionProvider, connectionProviders } from '../../agent/tools/open-view.js';
import type { ConnectionOffer, ConnectionResult } from '../../core/connections/controller.js';
import type { InlineButton } from './api.js';

export const CONNECTIONS_COMMAND = 'connettori';
export const CONNECTIONS_CALLBACK = 'view:';
export const OPEN_CONNECTIONS_CALLBACK = 'view:connections';
export type ConnectionStatus = Record<ConnectionProvider, () => string>;

const names: Record<ConnectionProvider, string> = {
  github: 'GitHub',
  gmail: 'Gmail',
  calendar: 'Calendar',
};

export function connectionProvider(data: string | undefined): ConnectionProvider | undefined {
  return connectionProviders.find((provider) => data === CONNECTIONS_CALLBACK + provider);
}

export function connectionView(
  status: ConnectionStatus,
  provider?: ConnectionProvider,
  offer?: ConnectionOffer,
  result?: ConnectionResult,
): { text: string; keyboard: InlineButton[][] } {
  if (provider === undefined) {
    return {
      text: 'Connettori\nScegli il servizio di cui vuoi vedere lo stato.',
      keyboard: connectionProviders.map((id) => [
        { text: names[id], callback_data: CONNECTIONS_CALLBACK + id },
      ]),
    };
  }
  const back = [{ text: 'Connettori', callback_data: OPEN_CONNECTIONS_CALLBACK }];
  if (offer && result) {
    const prefix = `svc:${provider}:`;
    const title = `${names[provider]} · sola lettura\n${offer.resource}\n\n`;
    if (result.state === 'awaiting-consent') {
      return {
        text:
          title +
          'Completa il consenso nel browser del dispositivo su cui gira Muffin. Poi verifica qui. Non inviare codici in chat.',
        keyboard: [
          [
            { text: 'Verifica accesso', callback_data: `${prefix}done:${result.requestId}` },
            { text: 'Annulla', callback_data: `${prefix}cancel:${result.requestId}` },
          ],
          back,
        ],
      };
    }
    if (result.state === 'configured' || result.state === 'verified') {
      return {
        text:
          title +
          (result.state === 'verified'
            ? 'Accesso in lettura verificato.'
            : 'Configurato. Verifica per controllare di nuovo l’accesso.'),
        keyboard: [
          [
            { text: 'Verifica', callback_data: `${prefix}verify:${offer.id}` },
            { text: 'Scollega', callback_data: `${prefix}disconnect:${offer.id}` },
          ],
          back,
        ],
      };
    }
    return {
      text: title + 'Scollegato. Con «Collega» avvii il consenso nel browser.',
      keyboard: [[{ text: 'Collega', callback_data: `${prefix}begin:${offer.id}` }], back],
    };
  }
  return {
    text:
      `${names[provider]} · sola lettura\n${status[provider]()}\n\n` +
      'Collegamento da Telegram: manca un flusso di autorizzazione verificato per questo servizio.',
    keyboard: [back],
  };
}
