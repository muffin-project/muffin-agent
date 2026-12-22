/** Fixed navigation targets. No account data, provider URLs or model-written commands. */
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

export const services = {
  github: {
    name: 'GitHub',
    scope: 'Lettura di issue e pull request in un solo repository.',
    setup: [
      'Usa una credenziale di sola lettura limitata al repository.',
      'muffin secret set github_read_token',
      'muffin github connect OWNER/REPO',
    ],
    access: 'api.github.com',
    inspect: 'muffin github status',
    check: 'muffin github status --verify',
    remove: 'muffin github disconnect',
  },
  gmail: {
    name: 'Gmail',
    scope: 'Metadati dei messaggi di un solo account, senza oggetto o corpo.',
    setup: [
      'Ottieni da Google un token per i soli metadati Gmail (gmail.metadata).',
      'muffin secret set gmail_metadata_token',
      'muffin gmail select EMAIL',
    ],
    access: 'gmail.googleapis.com',
    inspect: 'muffin gmail status',
    check: 'muffin gmail status --verify',
    remove: 'muffin gmail disconnect',
  },
  calendar: {
    name: 'Google Calendar',
    scope: 'Lettura degli eventi del calendario selezionato.',
    setup: [
      'Usa il client OAuth per desktop del proprietario. Il consenso si apre nel browser del computer di Muffin.',
      'muffin secret set google_calendar_desktop_client < /path/to/client.json',
      'muffin calendar select CALENDAR_ID --timezone IANA_ZONE',
      'muffin calendar connect',
    ],
    access: 'www.googleapis.com',
    inspect: 'muffin calendar status',
    check: 'muffin calendar status --verify',
    remove: 'muffin calendar disconnect',
  },
  mcp: {
    name: 'MCP',
    scope:
      'Server locali e strumenti approvati. La verifica avvia i server e confronta le definizioni.',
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
  disconnected: 'Da configurare',
  'needs-consent': 'Autorizzazione richiesta',
  configured: 'Configurato',
  failed: 'Da correggere',
};
