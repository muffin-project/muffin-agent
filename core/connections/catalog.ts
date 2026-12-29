/**
 * Fixed catalog. No account data and no model-written commands or links:
 * every official link below is a literal on the provider's own host,
 * verified against the provider documentation (2026-12-29). Chat cards
 * render `guided`/`permissions`/`links`; terminal fields stay for the CLI.
 */
export const connectionProviders = ['github', 'gmail', 'calendar', 'mcp'] as const;
export type ConnectionProvider = (typeof connectionProviders)[number];
export type LocalConnectionState = 'disconnected' | 'needs-consent' | 'configured' | 'failed';
export type ConnectionReason =
  | 'disconnected'
  | 'credential'
  | 'configured'
  | 'invalid'
  | 'egress'
  | 'oauth-policy'
  | 'renewal';
export type LocalConnection = {
  provider: ConnectionProvider;
  state: LocalConnectionState;
  reason: ConnectionReason;
  count?: number;
};

/** Who may act, stated on every card. The model can only open the card. */
export const connectionAuthority =
  'Solo tu, da questa chat privata, puoi collegare, verificare o scollegare. ' +
  'Muffin da solo non può farlo, e in gruppo o in altre chat questa scheda non esiste.';

/** Authority stated on a card. MCP: chat only shows the registration, never acts on it. */
export function connectionAuthorityFor(provider: ConnectionProvider): string {
  return provider === 'mcp'
    ? 'Solo tu puoi cambiare i server MCP, dal computer di Muffin. ' +
        'Da questa chat privata li vedi soltanto, e in gruppo o in altre chat questa scheda non esiste.'
    : connectionAuthority;
}

/** Egress hosts each service needs, declared once for access checks and card text. */
export const connectionEgressHosts = {
  github: ['api.github.com'],
  gmail: ['gmail.googleapis.com'],
  calendar: ['www.googleapis.com', 'oauth2.googleapis.com'],
} as const;

export const services = {
  github: {
    name: 'GitHub',
    scope: 'Lettura di issue e pull request in un solo repository.',
    permissions:
      'Permessi da concedere: sola lettura, un solo repository, issue e pull request. ' +
      'Niente scrittura, niente altri repository.',
    guided: [
      '1. Apri la pagina ufficiale GitHub qui sotto e crea una credenziale fine-grained.',
      '2. Scegli un solo repository e permessi di sola lettura su issue e pull request, con una scadenza.',
      '3. Non incollare la credenziale in chat: va salvata sul computer di Muffin (passo sotto).',
    ],
    remaining:
      'Passo ancora manuale: salvare la credenziale sul computer di Muffin, indicare il repository ' +
      `e consentire ${connectionEgressHosts.github.join(' e ')} ` +
      'nella policy di rete (egress) di questa Home. ' +
      'Finché Muffin non ha una sua GitHub App registrata, questo non può avvenire da chat senza farti incollare un segreto, e non lo facciamo.',
    links: {
      start: {
        text: 'Crea credenziale su GitHub',
        url: 'https://github.com/settings/personal-access-tokens/new',
      },
      revoke: {
        text: 'Revoca credenziale su GitHub',
        url: 'https://github.com/settings/personal-access-tokens',
      },
    },
    setup: [
      'Usa una credenziale di sola lettura limitata al repository.',
      'muffin secret set github_read_token',
      'muffin github connect OWNER/REPO',
    ],
    access: connectionEgressHosts.github[0],
    inspect: 'muffin github status',
    check: 'muffin github status --verify',
    remove: 'muffin github disconnect',
  },
  gmail: {
    name: 'Gmail',
    scope: 'Metadati dei messaggi di un solo account, senza oggetto o corpo.',
    permissions:
      'Permessi da concedere: solo metadati Gmail (gmail.metadata) di un account. ' +
      'Niente oggetto, niente corpo, niente invio o modifiche.',
    guided: [
      '1. Il consenso Google avviene fuori da questa chat, con un tuo client OAuth.',
      '2. Concedi solo lo scope gmail.metadata per l’account che vuoi collegare.',
      '3. Non incollare token o codici in chat: vanno salvati sul computer di Muffin (passo sotto).',
    ],
    remaining:
      'Passo ancora manuale: salvare il token sul computer di Muffin, indicare l’indirizzo ' +
      `dell’account e consentire ${connectionEgressHosts.gmail.join(' e ')} ` +
      'nella policy di rete (egress) di questa Home. ' +
      'Google non offre un device flow per questo scope e Muffin non ha un suo client OAuth registrato: ' +
      'finché manca, il collegamento completo da chat non è possibile senza segreti in chat, e non lo facciamo.',
    links: {
      start: {
        text: 'Credenziali OAuth su Google Cloud',
        url: 'https://console.cloud.google.com/apis/credentials',
      },
      revoke: {
        text: 'Revoca accesso su Google',
        url: 'https://myaccount.google.com/permissions',
      },
    },
    setup: [
      'Ottieni da Google un token per i soli metadati Gmail (gmail.metadata).',
      'muffin secret set gmail_metadata_token',
      'muffin gmail select EMAIL',
    ],
    access: connectionEgressHosts.gmail[0],
    inspect: 'muffin gmail status',
    check: 'muffin gmail status --verify',
    remove: 'muffin gmail disconnect',
  },
  calendar: {
    name: 'Google Calendar',
    scope: 'Lettura degli eventi del calendario selezionato.',
    permissions:
      'Permessi da concedere: sola lettura degli eventi dei calendari tuoi ' +
      '(calendar.events.owned.readonly). Muffin legge solo il calendario selezionato. Niente scrittura.',
    guided: [
      '1. Il consenso Google si apre nel browser del computer di Muffin, con un tuo client OAuth desktop.',
      '2. Controlla che Google chieda solo la lettura degli eventi, poi approva.',
      '3. Non incollare codici o file di credenziali in chat.',
    ],
    remaining:
      'Passo ancora manuale: installare il client OAuth desktop sul computer di Muffin, scegliere ' +
      'calendario e fuso, approvare il consenso in quel browser e consentire ' +
      `${connectionEgressHosts.calendar.join(' e ')} ` +
      'nella policy di rete (egress) di questa Home. ' +
      'Muffin non ha un suo client OAuth registrato, quindi il consenso non può partire da questa chat.',
    links: {
      start: {
        text: 'Credenziali OAuth su Google Cloud',
        url: 'https://console.cloud.google.com/apis/credentials',
      },
      revoke: {
        text: 'Revoca accesso su Google',
        url: 'https://myaccount.google.com/permissions',
      },
    },
    setup: [
      'Usa il client OAuth per desktop del proprietario. Il consenso si apre nel browser del computer di Muffin.',
      'muffin secret set google_calendar_desktop_client < /path/to/client.json',
      'muffin calendar select CALENDAR_ID --timezone IANA_ZONE',
      'muffin calendar connect',
    ],
    access: connectionEgressHosts.calendar[0],
    inspect: 'muffin calendar status',
    check: 'muffin calendar status --verify',
    remove: 'muffin calendar disconnect',
  },
  mcp: {
    name: 'MCP',
    scope: 'Server locali e strumenti approvati.',
    permissions:
      'Permessi: ogni server MCP è un programma sul computer di Muffin. ' +
      'Approva solo programmi e strumenti che hai controllato.',
    guided: [
      'I server MCP si registrano sul computer di Muffin, dopo aver controllato programma e strumenti.',
      'Da chat puoi vedere quanti sono registrati; aggiunta e rimozione restano sul computer, perché avviano programmi.',
    ],
    remaining:
      'Nessun collegamento da chat per MCP: è una scelta di sicurezza, non un limite temporaneo.',
    links: {},
    setup: [
      'Controlla il programma e gli strumenti prima di approvarli.',
      'muffin mcp add NOME -- COMANDO',
    ],
    inspect: 'muffin mcp list',
    check: 'muffin mcp list --verify',
    remove: 'muffin mcp remove NOME',
  },
} as const;

export const connectionLabels: Record<LocalConnectionState, string> = {
  disconnected: 'Non collegato',
  'needs-consent': 'Autorizzazione richiesta',
  configured: 'Collegato (da verificare)',
  failed: 'Da correggere',
};

/** Card label. MCP is registered locally, never presented as pending a chat check. */
export function connectionLabel(status: LocalConnection): string {
  if (status.provider === 'mcp' && status.state === 'configured') return 'Registrato';
  return connectionLabels[status.state];
}

/** Plain-words state sentence for chat cards. Local state only, never access. */
export function connectionStateSentence(status: LocalConnection): string {
  switch (status.state) {
    case 'disconnected':
      return 'Non è collegato a questa Home.';
    case 'needs-consent':
      return 'È selezionato, ma manca una credenziale valida o il consenso va rinnovato.';
    case 'configured':
      if (status.provider === 'mcp') return 'È registrato in locale su questa Home.';
      return status.reason === 'renewal'
        ? 'È collegato in locale; al prossimo accesso Muffin tenterà di rinnovare il token. L’accesso non è ancora verificato.'
        : 'È collegato in locale. L’accesso vero si conferma solo con «Verifica accesso».';
    case 'failed':
      return status.reason === 'egress' || status.reason === 'oauth-policy'
        ? 'È selezionato, ma la policy di rete di questa Home blocca il servizio.'
        : 'La configurazione locale non si riesce a leggere.';
  }
}
