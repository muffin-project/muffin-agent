import { verifyCalendarAccess } from '../calendar/agenda.js';
import {
  CalendarAuthError,
  type CalendarConnectOptions,
  type CalendarConnectResult,
  type CalendarOAuthErrorKind,
  calendarClientAvailable,
  connectCalendarOAuthDetailed,
} from '../calendar/oauth.js';
import type { CalendarSelection } from '../calendar/selection.js';
import { removeEgressHosts, widenEgressForOwnerTap } from '../rot/egress-writer.js';
import { connectionEgressHosts, services } from './catalog.js';
import { localConnectionStatus } from './status.js';

/**
 * Calendar one-tap connect (C9): the owner tap on the card is the whole
 * setup. Consent happens on Google's screen in the host browser; only
 * after Google returns a consent code does this widen egress to the two
 * hosts the card declared, then the existing OAuth flow exchanges the
 * code, refuses any wider scope, auto-selects the primary calendar and
 * its time zone, and access is verified immediately. Every outcome is a
 * plain-words chat text with a tappable remedy; no outcome mentions a
 * terminal. Terminal setup stays operator recovery, off the card.
 *
 * Honest prerequisite: Muffin has no registered, Google-verified Desktop
 * client yet (`shippedCalendarClient` is null), so with no owner-provided
 * client on the host the card is blocked in one line and no button is
 * offered. Nothing here invents a client or simulates the consent screen.
 */

export type CalendarConnectAvailability = 'ready' | 'blocked-client' | 'connected' | 'unavailable';

export type CalendarConnectOutcome =
  | { state: 'connected'; text: string }
  | {
      state: 'failed';
      kind:
        | CalendarOAuthErrorKind
        | 'verify'
        | 'busy'
        | 'egress-rollback'
        | 'egress-selection-rollback';
      text: string;
    };

export type PreparedCalendarConnect = {
  provider: 'calendar';
  /** True while the card state this connect was prepared from still holds. */
  current(): boolean;
  /**
   * Run the one flow. `browserOpened` fires when Google's screen is on
   * the host browser. `stillAuthorized` rechecks the owner-DM actor
   * immediately before egress widens and before anything is saved. A
   * second run, from any prepared ticket for the same Home, never
   * starts a second consent flow.
   */
  run(
    signal: AbortSignal,
    browserOpened: () => void,
    stillAuthorized?: () => boolean,
  ): Promise<CalendarConnectOutcome>;
};

export type CalendarConnectDeps = {
  clientAvailable(home: string): boolean;
  connect(
    home: string,
    openBrowser: (url: string, signal: AbortSignal) => Promise<void>,
    signal: AbortSignal,
    options: CalendarConnectOptions,
  ): Promise<CalendarConnectResult>;
  widen(
    home: string,
    hosts: readonly string[],
  ): { ok: true; added: readonly string[] } | { ok: false };
  narrow(home: string, hosts: readonly string[]): boolean;
  /**
   * Post-save verification bound to the revision this tap just saved:
   * a selection swapped between the save and the verification must
   * fail as `changed`, never verify (and receipt) a different
   * selection than the one the consent was saved for.
   */
  verify(
    home: string,
    signal: AbortSignal,
    expectedRevision: string,
  ): Promise<{ ok: true } | { ok: false; error?: string }>;
  now(): Date;
};

const productionDeps: CalendarConnectDeps = {
  clientAvailable: calendarClientAvailable,
  connect: connectCalendarOAuthDetailed,
  widen: (home, hosts) => widenEgressForOwnerTap(home, hosts, 'Google Calendar', { out: () => {} }),
  narrow: (home, hosts) => removeEgressHosts(home, hosts, { out: () => {} }),
  // Identity, not a wrapper: the saved revision reaches
  // verifyCalendarAccess exactly as the flow passes it.
  verify: verifyCalendarAccess,
  now: () => new Date(),
};

/** One consent flow per Home, across every prepared ticket and card. */
const runningHomes = new Set<string>();

export function calendarConnectAvailability(
  home: string,
  deps: CalendarConnectDeps = productionDeps,
): CalendarConnectAvailability {
  const status = localConnectionStatus(home, 'calendar');
  if (status.state === 'configured') return 'connected';
  // An unreadable selection cannot be consented over: no button that
  // would only fail, the card already says the configuration is broken.
  if (status.state === 'failed' && status.reason === 'invalid') return 'unavailable';
  return deps.clientAvailable(home) ? 'ready' : 'blocked-client';
}

const failureText: Record<CalendarOAuthErrorKind | 'verify', string> = {
  refused:
    'Google Calendar non collegato: hai detto no sulla schermata Google. ' +
    'Non ho salvato niente e non ho allargato la rete. Tocca Riprova quando vuoi.',
  cancelled:
    'Google Calendar non collegato: la schermata Google è scaduta o è stata annullata. ' +
    'Non ho salvato niente e non ho allargato la rete. Tocca Riprova per riaprirla.',
  browser:
    'Google Calendar non collegato: non sono riuscito ad aprire il browser sul computer di Muffin. ' +
    'Non ho salvato niente. Controlla che quel computer abbia un browser, poi tocca Riprova.',
  scope:
    'Google Calendar non collegato: Google ha concesso permessi diversi da quelli dichiarati ' +
    '(sola lettura degli eventi). Ho rifiutato tutto e non ho salvato niente. Tocca Riprova.',
  policy:
    'Google Calendar non collegato: non sono riuscito ad allargare la rete in modo pulito ' +
    `agli host dichiarati (${connectionEgressHosts.calendar.join(' e ')}), quindi mi sono ` +
    'fermato prima di chiedere token a Google. Non ho salvato niente; se qualche host fosse ' +
    'rimasto consentito, è solo uno di quelli dichiarati. Tocca Riprova.',
  client:
    'Google Calendar non collegato: manca il client Google di Muffin, quindi la schermata ' +
    'di consenso non può partire. ' +
    services.calendar.remaining,
  selection:
    'Google Calendar non collegato: la selezione locale non è leggibile. Apri la scheda e riprova.',
  'selection-rollback':
    'Google Calendar non collegato: non sono riuscito a completare il salvataggio né a ' +
    'ripristinare la selezione locale precedente, che potrebbe essere cambiata: potrebbe ' +
    'restare selezionato il calendario primario senza un collegamento completo. ' +
    'Tocca Riprova per completare il collegamento.',
  changed:
    'Google Calendar non collegato: qualcosa è cambiato mentre collegavo. ' +
    'Non ho salvato niente di nuovo. Apri la scheda e riprova da lì.',
  debug:
    'Google Calendar non collegato: il computer di Muffin è in modalità di debug HTTP. ' +
    'Non ho salvato niente. Tocca Riprova quando è spenta.',
  // Provider is also the catch-all for untyped failures, where nothing
  // saved is not proven: this text claims no such thing.
  provider:
    'Google Calendar non collegato: non sono riuscito a completare il collegamento. ' +
    'Tocca Riprova tra poco.',
  verify:
    'Google Calendar collegato, ma la verifica immediata non è riuscita: ' +
    'il consenso è salvato, l’accesso vero non è confermato. Apri la scheda e tocca Verifica accesso.',
};

/**
 * The selection changed between the save and its verification, so the
 * verification was bound to a revision that is no longer current: the
 * consent for the saved selection exists, but nothing about the
 * now-current selection is confirmed, and no receipt is issued.
 */
const verifyChangedText =
  'Google Calendar: qualcosa è cambiato dopo il salvataggio, quindi la selezione ' +
  'appena collegata non è più quella attuale e non dichiaro verificato il collegamento. ' +
  'Apri la scheda e controlla da lì.';

function receipt(at: Date, selection: CalendarSelection): string {
  const revoke = services.calendar.links.revoke.url;
  const what =
    selection.calendarId === 'primary'
      ? 'gli eventi del tuo calendario primario'
      : `gli eventi del calendario ${selection.calendarId}`;
  return [
    'Ricevuta · Google Calendar collegato',
    `Quando: ${at.toISOString()}`,
    `Cosa legge Muffin: ${what}, in sola lettura. Niente scrittura, niente altri calendari.`,
    `Fuso orario: ${selection.timeZone}, quello vero del calendario collegato.`,
    'Verifica: accesso e fuso orario confermati adesso, senza leggere gli eventi.',
    `Host consentiti da questo tap: ${connectionEgressHosts.calendar.join(' e ')}.`,
    'Per scollegare: /connetti, scheda Google Calendar, «Scollega da Muffin».',
    `Per revocare anche su Google: ${revoke}`,
  ].join('\n');
}

/**
 * Local preparation only, mirroring prepareConnectionCheck: no provider
 * call, no browser, no egress change until the owner taps and Google
 * consents. Null when already connected or when no client exists to
 * consent with — the card then declares the block instead of a button.
 */
export function prepareCalendarConnect(
  home: string,
  openBrowser: (url: string, signal: AbortSignal) => Promise<void>,
  deps: CalendarConnectDeps = productionDeps,
): PreparedCalendarConnect | null {
  try {
    if (calendarConnectAvailability(home, deps) !== 'ready') return null;
  } catch {
    return null;
  }
  const current = () => {
    try {
      return calendarConnectAvailability(home, deps) === 'ready';
    } catch {
      return false;
    }
  };
  return {
    provider: 'calendar',
    current,
    async run(signal, browserOpened, stillAuthorized) {
      if (runningHomes.has(home)) {
        return {
          state: 'failed',
          kind: 'busy',
          text: 'Collegamento Google Calendar già in corso: dì sì sulla schermata Google.',
        };
      }
      runningHomes.add(home);
      let added: readonly string[] = [];
      // Take back exactly what this tap added, and check the outcome:
      // a rollback that fails is its own declared outcome, never folded
      // into a text that claims the network was not widened. The remedy
      // stays tappable (Riprova): completing the connect is what makes
      // those declared hosts the intended ones. The underlying failure
      // decides what else may be claimed: `selection-rollback` means
      // the local selection may have changed, and an untyped failure
      // proves nothing saved either — neither text says otherwise.
      const rollback = (
        underlying: CalendarOAuthErrorKind | 'unknown',
      ): CalendarConnectOutcome | null => {
        if (added.length === 0) return null;
        let removed = false;
        try {
          removed = deps.narrow(home, added);
        } catch {
          removed = false;
        }
        if (removed) return null;
        const hosts =
          'non sono riuscito a togliere dalla rete ' +
          `gli host aggiunti da questo tap (${added.join(' e ')}): potrebbero restare consentiti, ` +
          'e sono solo quelli dichiarati sulla scheda.';
        if (underlying === 'selection-rollback') {
          return {
            state: 'failed',
            kind: 'egress-selection-rollback',
            text:
              'Google Calendar non collegato: non sono riuscito a completare il salvataggio ' +
              'né a ripristinare la selezione locale precedente, che potrebbe essere cambiata, e ' +
              `${hosts} Tocca Riprova per completare il collegamento.`,
          };
        }
        return {
          state: 'failed',
          kind: 'egress-rollback',
          text:
            `Google Calendar non collegato e ${hosts} ` +
            (underlying === 'unknown' ? '' : 'Non ho salvato niente. ') +
            'Tocca Riprova per riprovare il collegamento.',
        };
      };
      try {
        const result = await deps.connect(home, openBrowser, signal, {
          autoSelectPrimary: true,
          ...(stillAuthorized ? { stillAuthorized } : {}),
          onBrowserOpened: browserOpened,
          beforeTokenExchange: () => {
            const widened = deps.widen(home, connectionEgressHosts.calendar);
            if (!widened.ok) {
              // Abort before the token exchange, typed as policy: a
              // failed widen must never let the flow ask Google for
              // tokens on the assumption that egress is as declared.
              throw new CalendarAuthError('policy');
            }
            added = widened.added;
          },
        });
        if (!result.ok) {
          // Cancellation and refusal never widened anything in the
          // first place; anything after widening rolls back first.
          return (
            rollback(result.kind) ?? {
              state: 'failed',
              kind: result.kind,
              text: failureText[result.kind],
            }
          );
        }
        // Bound to the revision just saved: a selection swapped since
        // the save fails verification instead of being verified and
        // receipted in the saved selection's place.
        const verified = await deps
          .verify(home, signal, result.selection.revision)
          .catch((): { ok: false; error?: string } => ({ ok: false }));
        if (!verified.ok) {
          return {
            state: 'failed',
            kind: 'verify',
            text: verified.error === 'changed' ? verifyChangedText : failureText.verify,
          };
        }
        return { state: 'connected', text: receipt(deps.now(), result.selection) };
      } catch (error) {
        const rolledBack = rollback(error instanceof CalendarAuthError ? error.kind : 'unknown');
        if (rolledBack) return rolledBack;
        if (error instanceof CalendarAuthError) {
          return { state: 'failed', kind: error.kind, text: failureText[error.kind] };
        }
        return { state: 'failed', kind: 'provider', text: failureText.provider };
      } finally {
        runningHomes.delete(home);
      }
    },
  };
}
