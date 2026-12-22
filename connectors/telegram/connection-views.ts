import {
  type ConnectionProvider,
  connectionLabels,
  connectionProviders,
  type LocalConnection,
  services,
} from '../../core/connections/catalog.js';
import type { ConnectionOffer, ConnectionResult } from '../../core/connections/controller.js';
import type { InlineButton } from './api.js';

export const CONNECTIONS_COMMAND = 'connettori';
export const CONNECTIONS_CALLBACK = 'view:';
export const OPEN_CONNECTIONS_CALLBACK = 'view:connections';
export type ConnectionStatus = (
  provider: ConnectionProvider,
  host?: ConnectionResult['state'],
) => LocalConnection;

export function connectionProvider(data: string | undefined): ConnectionProvider | undefined {
  return connectionProviders.find((provider) => data === CONNECTIONS_CALLBACK + provider);
}

export function connectionView(
  status: ConnectionStatus,
  provider?: ConnectionProvider,
  checkButton?: InlineButton,
  offer?: ConnectionOffer,
  result?: ConnectionResult,
): { text: string; keyboard: InlineButton[][] } {
  if (provider === undefined) {
    return {
      text: 'Connettori\nScegli un servizio per configurarlo o controllarne l’accesso. Lo stato è locale.',
      keyboard: connectionProviders.map((id) => [
        {
          text: services[id].name + ' · ' + connectionLabels[status(id).state],
          callback_data: CONNECTIONS_CALLBACK + id,
        },
      ]),
    };
  }
  const back = [{ text: 'Connettori', callback_data: OPEN_CONNECTIONS_CALLBACK }];
  if (offer && result) {
    const prefix = `svc:${provider}:`;
    const title = `${services[provider].name} · ${connectionLabels[status(provider).state]}\nSessione host · sola lettura\nConferma la risorsa nel browser.\n\n`;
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
            : 'Configurato. Nessuna verifica online.'),
        keyboard: [
          [
            ...(checkButton ? [checkButton] : []),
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
  const local = status(provider);
  const allowCheck = checkButton && local.state === 'configured' && provider !== 'mcp';
  return {
    text: describeConnection(local, Boolean(allowCheck)),
    keyboard: [
      ...(allowCheck && checkButton ? [[checkButton]] : []),
      [{ text: 'Aggiorna stato', callback_data: CONNECTIONS_CALLBACK + provider }],
      [{ text: 'Connettori', callback_data: OPEN_CONNECTIONS_CALLBACK }],
    ],
  };
}

function describeConnection(status: LocalConnection, checkable: boolean): string {
  const service = services[status.provider];
  const heading = service.name + ' · ' + connectionLabels[status.state];
  const lines = [heading, service.scope, 'Nessuna verifica online.'];
  if (status.reason === 'configured' || status.reason === 'renewal') {
    if (status.count !== undefined) lines.push('Server registrati · ' + status.count);
    if (checkable) {
      lines.push(
        'Tocca «Verifica accesso» per controllare il servizio senza leggere i tuoi contenuti.',
      );
    }
    if (status.reason === 'renewal')
      lines.push('Al prossimo accesso Muffin tenterà di rinnovare il token.');
    lines.push(
      '',
      'Per verificare dal terminale di Muffin',
      service.check,
      '',
      'Per scollegare da questa Home',
      service.remove,
    );
    if (status.provider !== 'mcp') lines.push('La revoca presso il servizio è separata.');
    else lines.push('Dopo la rimozione riavvia il gateway per chiudere il programma.');
  } else if (status.provider === 'mcp' && status.reason === 'credential') {
    lines.push(
      '',
      'Manca almeno una credenziale dei server registrati. Controlla i riferimenti secret:// nella Home.',
      service.inspect,
      'muffin secret set NOME',
      'Tieni chiavi e codici fuori dalla chat.',
    );
  } else if (status.reason === 'invalid') {
    lines.push(
      '',
      'Impossibile leggere la configurazione. Controllala sul computer di Muffin.',
      service.inspect,
    );
  } else if (status.reason === 'egress' || status.reason === 'oauth-policy') {
    const host =
      status.reason === 'oauth-policy'
        ? 'oauth2.googleapis.com'
        : 'access' in service
          ? service.access
          : '';
    lines.push(
      '',
      'Accesso di rete bloccato per ' + host + '. Controlla la policy della Home.',
      service.inspect,
    );
  } else {
    if (status.reason === 'credential') lines.push('Credenziale mancante o consenso da rinnovare.');
    lines.push('', 'Dal terminale di Muffin', ...service.setup);
    if ('access' in service)
      lines.push(
        'La policy deve consentire ' +
          service.access +
          (status.provider === 'calendar' ? ' e oauth2.googleapis.com.' : '.'),
      );
    lines.push('', 'Tieni chiavi e codici fuori dalla chat.');
  }
  return lines.join('\n');
}
