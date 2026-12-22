import type {
  ConnectionAction,
  ConnectionController,
  ConnectionResult,
} from '../../core/connections/controller.js';

/** Card actions only. Repository selection goes through the card's controller, not callback data. */
export function parseConnectionAction(
  data: string,
  controller?: ConnectionController,
): { provider: string; action: ConnectionAction } | null {
  if (data.length > 64) return null;
  const match =
    /^svc:([a-z][a-z0-9-]{0,19}):([a-z]+)(?::([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}))?$/.exec(
      data,
    );
  if (!match?.[1]) return null;
  const [, provider, verb, requestId] = match;
  const offer = controller?.offer(provider);
  switch (verb) {
    case 'begin':
      return offer && requestId === offer.id
        ? { provider, action: { kind: 'begin', resource: offer.resource } }
        : null;
    case 'status':
      return requestId ? null : { provider, action: { kind: verb } };
    case 'verify':
    case 'disconnect':
      return requestId === offer?.id ? { provider, action: { kind: verb } } : null;
    case 'done':
    case 'cancel':
      return requestId
        ? { provider, action: { kind: verb === 'done' ? 'complete' : 'cancel', requestId } }
        : null;
    default:
      return null;
  }
}

export function connectionCallbackText(result: ConnectionResult, action: ConnectionAction): string {
  switch (result.state) {
    case 'disconnected':
      return action.kind === 'disconnect'
        ? 'Scollegato da questa Home. La revoca presso il servizio è separata.'
        : 'Il servizio è scollegato da questa Home.';
    case 'configured':
      return 'Collegamento configurato. L’accesso al servizio non è stato verificato.';
    case 'verified':
      return 'Lettura di controllo riuscita.';
    case 'cancelled':
      return 'Collegamento annullato.';
    case 'expired':
      return 'Richiesta scaduta. Apri di nuovo la scheda.';
    case 'awaiting-consent':
      return 'In attesa del consenso nel browser ufficiale.';
    case 'failed':
      if (action.kind === 'begin' || action.kind === 'complete')
        return 'Autorizzazione non riuscita. Riapri la scheda per riprovare.';
      return result.detail;
    case 'unavailable':
      return result.detail;
  }
}
