import {
  type ConnectionProvider,
  connectionAuthority,
  connectionAuthorityFor,
  connectionEgressHosts,
  connectionLabel,
  connectionProviders,
  connectionStateSentence,
  type LocalConnection,
  services,
} from '../../core/connections/catalog.js';
import type { InlineButton } from './api.js';

export const CONNECTIONS_COMMAND = 'connettori';
export const CONNECT_COMMAND = 'connetti';
export const CONNECTIONS_COMMANDS: readonly string[] = [CONNECTIONS_COMMAND, CONNECT_COMMAND];
export const CONNECTIONS_CALLBACK = 'view:';
export const OPEN_CONNECTIONS_CALLBACK = 'view:connections';
export type ConnectionStatus = (provider: ConnectionProvider) => LocalConnection;

export function connectionProvider(data: string | undefined): ConnectionProvider | undefined {
  return connectionProviders.find((provider) => data === CONNECTIONS_CALLBACK + provider);
}

export type CalendarConnectCard = { button: InlineButton } | { blocked: true } | undefined;

export function connectionView(
  status: ConnectionStatus,
  provider?: ConnectionProvider,
  checkButton?: InlineButton,
  disconnectButton?: InlineButton,
  calendarConnect?: CalendarConnectCard,
): { text: string; keyboard: InlineButton[][] } {
  if (provider === undefined) {
    return {
      text:
        'Connettori\n' +
        'Scegli un servizio: vedi in parole semplici se è collegato, cosa può leggere e come scollegarlo.\n' +
        connectionAuthority,
      keyboard: connectionProviders.map((id) => [
        {
          text: services[id].name + ' · ' + connectionLabel(status(id)),
          callback_data: CONNECTIONS_CALLBACK + id,
        },
      ]),
    };
  }
  const local = status(provider);
  const service = services[provider];
  const allowCheck = checkButton && local.state === 'configured' && provider !== 'mcp';
  const allowDisconnect = disconnectButton && local.state !== 'disconnected' && provider !== 'mcp';
  const connectButton =
    provider === 'calendar' &&
    calendarConnect &&
    'button' in calendarConnect &&
    local.state !== 'configured'
      ? calendarConnect.button
      : undefined;
  const connectBlocked =
    provider === 'calendar' &&
    calendarConnect !== undefined &&
    'blocked' in calendarConnect &&
    local.state !== 'configured';
  const linkButtons: InlineButton[][] = [];
  if (local.state === 'disconnected' || local.state === 'needs-consent') {
    if (provider !== 'calendar' && 'start' in service.links)
      linkButtons.push([{ text: service.links.start.text, url: service.links.start.url }]);
  }
  if (local.state === 'configured' && 'revoke' in service.links)
    linkButtons.push([{ text: service.links.revoke.text, url: service.links.revoke.url }]);
  return {
    text: describeConnection(local, Boolean(allowCheck), Boolean(connectButton), connectBlocked),
    keyboard: [
      ...(connectButton ? [[connectButton]] : []),
      ...(allowCheck && checkButton ? [[checkButton]] : []),
      ...linkButtons,
      ...(allowDisconnect && disconnectButton ? [[disconnectButton]] : []),
      [{ text: 'Aggiorna stato', callback_data: CONNECTIONS_CALLBACK + provider }],
      [{ text: 'Connettori', callback_data: OPEN_CONNECTIONS_CALLBACK }],
    ],
  };
}

function describeConnection(
  status: LocalConnection,
  checkable: boolean,
  connectable = false,
  _connectBlocked = false,
): string {
  const service = services[status.provider];
  const lines = [
    service.name + ' · ' + connectionLabel(status),
    connectionStateSentence(status),
    ...(status.provider === 'mcp'
      ? ['Questa scheda legge solo la registrazione locale: non avvia nessun server.']
      : ['Nessuna verifica online è stata fatta per mostrarti questa scheda.']),
    '',
    'Cosa può fare Muffin: ' + service.scope,
    service.permissions,
    connectionAuthorityFor(status.provider),
  ];
  if (status.count !== undefined) lines.push('Server registrati: ' + status.count + '.');
  if (status.provider === 'mcp' && status.state === 'configured') {
    lines.push(
      '',
      'Controllo, aggiunta e rimozione dei server si fanno sul computer di Muffin, non da chat.',
      'Dopo un cambiamento sul computer, riavvia il gateway: chiude i programmi aperti e ricarica gli strumenti.',
    );
  } else if (status.state === 'configured') {
    if (checkable)
      lines.push(
        '',
        'Tocca «Verifica accesso» per controllare il servizio senza leggere i tuoi contenuti.',
      );
    lines.push(
      '',
      'Per scollegare: tocca «Scollega da Muffin» qui sotto. Ti chiederò conferma e ti manderò una ricevuta.',
      'Lo scollegamento rimuove la selezione locale; la revoca della credenziale presso il servizio è separata (pulsante qui sotto).',
    );
  } else if (status.provider === 'mcp' && status.reason === 'credential') {
    lines.push(
      '',
      'Manca almeno una credenziale dei server registrati. Va ripristinata sul computer di Muffin.',
      'Tieni chiavi e codici fuori dalla chat.',
    );
  } else if (status.reason === 'invalid') {
    lines.push('', 'Impossibile leggere la configurazione. Controllala sul computer di Muffin.');
  } else if (
    (status.reason === 'egress' || status.reason === 'oauth-policy') &&
    status.provider !== 'calendar'
  ) {
    const host =
      status.reason === 'oauth-policy'
        ? connectionEgressHosts.calendar[1]
        : 'access' in service
          ? service.access
          : '';
    lines.push(
      '',
      'La policy di rete di questa Home blocca ' + host + '.',
      'Allargare la rete è una decisione tua sul computer di Muffin: da chat non la cambio.',
    );
  } else if (status.provider === 'calendar') {
    // One tap or one honest blocked line: what Muffin reads and the exact
    // hosts the tap would allow, declared before any consent. No steps,
    // no console link, no terminal.
    lines.push(
      '',
      'Legge gli eventi del tuo calendario primario, in sola lettura. ' +
        'Il tap consente solo questi host: ' +
        connectionEgressHosts.calendar.join(' e ') +
        '.',
    );
    if (!connectable) lines.push(service.remaining);
    else
      lines.push(
        'Tocca «Collega Google Calendar»: si apre la schermata Google sul computer di Muffin, ' +
          'dì sì lì e basta.',
      );
  } else {
    lines.push('', 'Per collegarlo:', ...service.guided, '', service.remaining);
    lines.push('', 'Tieni chiavi e codici fuori dalla chat.');
  }
  return lines.join('\n');
}
