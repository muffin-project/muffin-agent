import { ChatGPTConnection } from './chatgpt-oauth.js';
import {
  type Config,
  type FallbackLink,
  type InferenceLane,
  inferenceChain,
  locateSecret,
} from './config.js';
import { keyRefOf } from './key-ref.js';
import {
  chainTryOrder,
  type FailoverReason,
  type LinkCooldown,
  linkId,
  linkLabel,
  readChainState,
} from './provider-chain.js';
import { PROVIDERS, providerFor } from './providers.js';
import { XAI_OAUTH_REF, XaiOAuthConnection } from './xai-oauth.js';

/**
 * Human-readable provider-chain status (ADR-0110), shared by `muffin fallback`,
 * `muffin model`, `muffin doctor` and `collectStatus`. Lives in `core/` so
 * status collection does not import `cli/`.
 *
 * One structured snapshot (#1342) feeds every surface that talks about the
 * chain — `/model`, `/debug`, doctor, `muffin fallback` — so they cannot
 * disagree about which link serves next or why. The next link is computed
 * with the runtime's own pure rule (`chainTryOrder`), never re-derived.
 * The snapshot carries no secret, no account email, no filesystem path and
 * no URL: a link is named by position, provider label and model only. The
 * raw link id (which embeds the endpoint and the secret *reference*) never
 * leaves this module.
 */

const REASON_TEXT: Readonly<Record<FailoverReason, string>> = {
  quota: 'quota/piano esaurito',
  auth: 'accesso da rifare o credenziale mancante',
  rate_limit: 'troppe richieste',
  outage: 'servizio non raggiungibile',
};

/** Why a link is paused, in the owner's words. */
export function chainReasonText(reason: FailoverReason): string {
  return REASON_TEXT[reason] ?? 'motivo non disponibile';
}

/** Local time with the zone it is in, so a pause read over SSH is not ambiguous. */
export function formatChainWhen(epochMs: number): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const text = new Date(epochMs).toLocaleString('it-IT', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: zone,
  });
  return `${text} (${zone})`;
}

export function formatChainCooldown(cooldown: LinkCooldown): string {
  return (
    `in pausa: ${chainReasonText(cooldown.reason)}, riprovo dalle ${formatChainWhen(cooldown.until)}` +
    (cooldown.declared ? ' (orario dato dal provider)' : '')
  );
}

/** How to give a link its credential, from the catalog — never a guess. */
export function credentialRemedy(link: FallbackLink): string {
  const entry = providerFor(link.provider);
  if (link.provider.kind === 'openai-chatgpt') return 'muffin chatgpt login';
  const ref = keyRefOf(link.provider);
  if (ref === undefined) return 'nessuna credenziale: il collegamento dichiara auth: none';
  if (entry?.id === 'openrouter') return 'muffin auth login openrouter';
  if (entry?.id === 'xai' && ref === XAI_OAUTH_REF) return 'muffin auth login xai';
  // Only a secret *name* (`secret://<letters/digits/underscores>`, the same
  // pattern the secret store accepts) is ever echoed into a remedy. A
  // malformed reference — an email or a URL pasted into config — gets a
  // generic remedy, never a verbatim echo into `/debug`/doctor output.
  const name = /^secret:\/\/([a-z0-9_]+)$/i.exec(ref)?.[1];
  if (name === undefined)
    return 'controlla il riferimento della credenziale in configurazione (atteso secret://<nome>)';
  if (entry?.id === 'xai' && name === PROVIDERS.xai.secretName)
    return `muffin auth login xai (oppure muffin secret set ${name})`;
  return `muffin secret set ${name}`;
}

/** How to fix a link in a given connection state, from the one snapshot vocabulary. */
export function connectionRemedy(link: FallbackLink, connection: ChainConnectionState): string {
  // A plan limit is not a login problem: sending the owner to
  // `muffin chatgpt login` for it would be a remedy that cannot work.
  if (connection === 'plan-limited') return 'controlla quota/crediti del piano ChatGPT';
  return credentialRemedy(link);
}

/** The xAI login is present and xAI has not refused its refresh token. */
export function xaiLoginUsable(home: string): boolean {
  try {
    const status = new XaiOAuthConnection(home).status();
    return status.connected && !status.needsLogin;
  } catch {
    return false;
  }
}

/**
 * Whether the link's credential can serve from here: stored and usable, a
 * renewable login, or declared `auth: none`. A refused/expired-unrenewable
 * login and a plan-limited account are *not* present in this sense, even
 * though a file exists — the same reading the snapshot gives every surface.
 */
export function credentialPresent(link: FallbackLink, home: string): boolean {
  const connection = chainConnectionState(link, home);
  return connection === 'present' || connection === 'auth-none';
}

/**
 * What a link's connection looks like from here, without touching the
 * network: a stored credential is `present`, a declared `auth: none` needs
 * none, a login the provider refused to refresh is `needs-login`, and a
 * ChatGPT plan that refused the last inference is `plan-limited`.
 */
export type ChainConnectionState =
  | 'present'
  | 'missing'
  | 'auth-none'
  | 'needs-login'
  | 'plan-limited';

export function chainConnectionState(link: FallbackLink, home: string): ChainConnectionState {
  try {
    const ref = keyRefOf(link.provider);
    if (ref === undefined) return 'auth-none';
    if (link.provider.kind === 'openai-chatgpt') {
      const session = new ChatGPTConnection(home).session();
      if (session === null) return 'missing';
      // The plan limit is named first, as doctor names it: it is the
      // failure the next call would hit. Otherwise a session that is
      // neither usable nor renewable — access expired with no refresh
      // token, a grant that never completed, a refused refresh — is a
      // login to redo, not a present credential. An expired access token
      // that *can* renew stays `present`: the next request refreshes it.
      if (session.planLimited) return 'plan-limited';
      if (!session.usable && !session.renewable) return 'needs-login';
      return 'present';
    }
    if (ref === XAI_OAUTH_REF) {
      const status = new XaiOAuthConnection(home).status();
      if (!status.connected) return 'missing';
      if (status.needsLogin) return 'needs-login';
      return 'present';
    }
    return locateSecret(ref, home) !== null ? 'present' : 'missing';
  } catch {
    return 'missing';
  }
}

/** Catalog label, or a plain name for a custom endpoint — never its URL. */
function providerLabelOf(link: FallbackLink): string {
  const entry = providerFor(link.provider);
  if (entry !== null) return entry.label;
  return link.provider.baseUrl === undefined ? link.provider.kind : 'endpoint personalizzato';
}

export type ChainCooldownSnapshot = {
  reason: FailoverReason;
  reasonText: string;
  /** Epoch ms after which the link is tried again. */
  until: number;
  /** Epoch ms of the failure that started the cooldown. */
  at: number;
  /** Whether `until` came from the provider rather than a default. */
  declared: boolean;
  /** Still pausing the link at snapshot time; an expired one is history. */
  active: boolean;
};

export type ChainLinkSnapshot = {
  /** Position in the chain, 0 = the lane's own connection. */
  index: number;
  model: string;
  providerLabel: string;
  /** `providerLabel · model`, the owner's name for the link. */
  label: string;
  primary: boolean;
  /** The link the next call tries first, by the runtime's own rule. */
  next: boolean;
  /** The link recorded as having served the last successful call. */
  lastServed: boolean;
  connection: ChainConnectionState;
  /** How to fix a missing/refused credential, when there is one to fix. */
  remedy?: string;
  cooldown?: ChainCooldownSnapshot;
};

/** A recorded error, resolved to a chain position when the link is still configured. */
export type ChainErrorSnapshot = {
  /** Position of the link that errored, absent if it left the config since. */
  linkIndex?: number;
  model?: string;
  providerLabel?: string;
  at: number;
  /** Error class only (`ProviderError`, …), never the provider's text. */
  kind: string;
  status?: number;
  reason?: FailoverReason;
  reasonText?: string;
};

export type ChainSnapshot = {
  lane: InferenceLane;
  links: ChainLinkSnapshot[];
  /** The link the next call tries first. Always one of `links`. */
  next: ChainLinkSnapshot;
  /** Who served last, when a success was ever recorded for a configured link. */
  lastServed?: ChainLinkSnapshot;
  /**
   * The primary is not serving normally right now: paused, or its
   * connection is missing / needs a login / plan-limited — whether a
   * fallback answered since or not.
   */
  degraded: boolean;
  /** Every link is paused; the next call retries them in priority order anyway. */
  allPaused: boolean;
  /** Last fallback that refused the request itself while covering. */
  lastFallbackError?: ChainErrorSnapshot;
  /** Last error any link produced, when the state records one. */
  lastError?: ChainErrorSnapshot;
};

/**
 * The lane's chain as it stands now: every link with its connection state
 * and cooldown (active or expired), who serves next, who served last, and
 * the last recorded errors. Reads config-shaped input plus the persisted
 * health file; writes nothing, calls no provider.
 */
export function chainSnapshot(
  config: Config,
  lane: InferenceLane,
  home: string,
  now = Date.now(),
): ChainSnapshot {
  const chain = inferenceChain(config, lane);
  const state = readChainState(home).lanes[lane];
  const ids = chain.map((link) => linkId(link));
  const cooldowns = state?.cooldowns ?? {};
  // Next/last-served are positions, not ids: two identical links share an
  // id (and its cooldown), and marking by id would crown both of them
  // «prossimo»/«ultimo servito». The try order is computed over indexed
  // entries so exactly one index wins; a recorded `active` id resolves to
  // its first matching position, the only deterministic reading.
  const nextIndex =
    chainTryOrder(
      ids.map((id, index) => ({ id, index })),
      cooldowns,
      now,
    )[0]?.index ?? 0;
  // Only a recorded answer is reported as one: a lane that never failed over
  // has no record, and its first link is simply the one that will be tried.
  const lastServedIndex = state === undefined ? -1 : ids.indexOf(state.active);
  const links: ChainLinkSnapshot[] = chain.map((link, index) => {
    const id = ids[index] as string;
    const cooldown = cooldowns[id];
    const connection = chainConnectionState(link, home);
    const providerLabel = providerLabelOf(link);
    return {
      index,
      model: link.model,
      providerLabel,
      label: `${providerLabel} · ${link.model}`,
      primary: index === 0,
      next: index === nextIndex,
      lastServed: index === lastServedIndex,
      connection,
      ...(connection === 'missing' || connection === 'needs-login' || connection === 'plan-limited'
        ? { remedy: connectionRemedy(link, connection) }
        : {}),
      ...(cooldown === undefined
        ? {}
        : {
            cooldown: {
              reason: cooldown.reason,
              reasonText: chainReasonText(cooldown.reason),
              until: cooldown.until,
              at: cooldown.at,
              declared: cooldown.declared,
              active: cooldown.until > now,
            },
          }),
    };
  });
  const errorOf = (
    recorded:
      | { link: string; at: number; kind: string; status?: number; reason?: FailoverReason }
      | undefined,
  ): ChainErrorSnapshot | undefined => {
    if (recorded === undefined || recorded === null) return undefined;
    const linkIndex = ids.indexOf(recorded.link);
    const link = linkIndex >= 0 ? links[linkIndex] : undefined;
    return {
      ...(link === undefined
        ? {}
        : { linkIndex: link.index, model: link.model, providerLabel: link.providerLabel }),
      at: recorded.at,
      kind: recorded.kind,
      ...(recorded.status === undefined ? {} : { status: recorded.status }),
      ...(recorded.reason === undefined
        ? {}
        : { reason: recorded.reason, reasonText: chainReasonText(recorded.reason) }),
    };
  };
  const next = links[nextIndex] ?? (links[0] as ChainLinkSnapshot);
  const lastServed = lastServedIndex >= 0 ? links[lastServedIndex] : undefined;
  const lastFallbackError = errorOf(state?.lastFallbackError);
  const lastError = errorOf(state?.lastError);
  const primary = links[0];
  return {
    lane,
    links,
    next,
    ...(lastServed === undefined ? {} : { lastServed }),
    degraded:
      primary?.cooldown?.active === true ||
      primary?.connection === 'missing' ||
      primary?.connection === 'needs-login' ||
      primary?.connection === 'plan-limited',
    allPaused: links.every((link) => link.cooldown?.active === true),
    ...(lastFallbackError === undefined ? {} : { lastFallbackError }),
    ...(lastError === undefined ? {} : { lastError }),
  };
}

/**
 * One line per link, in priority order, with what is serving and why the
 * others are not. Shared by `muffin fallback`, `muffin model` and `doctor`.
 * Rendered from the snapshot; the label keeps the account/host detail the
 * terminal surfaces have always shown.
 */
export function describeChain(
  config: Config,
  lane: InferenceLane,
  home: string,
  now = Date.now(),
): { lines: string[]; degraded: boolean; missing: FallbackLink[]; remedy?: string } {
  const chain = inferenceChain(config, lane);
  const snapshot = chainSnapshot(config, lane, home, now);
  const lines: string[] = [];
  // `missing` is every link whose connection cannot serve as configured —
  // credential missing, login to redo, or plan limit reached — read from
  // the snapshot, so doctor/fallback/`/model` cannot disagree about a
  // ChatGPT session whose file exists but whose login is dead.
  const missing: FallbackLink[] = [];
  const remedies: string[] = [];
  const addRemedy = (remedy: string | undefined): void => {
    if (remedy !== undefined && !remedies.includes(remedy)) remedies.push(remedy);
  };
  chain.forEach((link, index) => {
    const snap = snapshot.links[index] as ChainLinkSnapshot;
    const notes: string[] = [];
    if (snap.lastServed) notes.push('ha risposto per ultimo');
    else if (snapshot.lastServed === undefined && index === 0) notes.push('principale');
    if (snap.cooldown?.active === true) {
      notes.push(formatChainCooldown(snap.cooldown));
      if (index === 0)
        addRemedy(
          'si riprova da sola allo scadere della pausa; se hai già sistemato l’account: `muffin fallback reset`',
        );
    }
    const refused = snapshot.lastFallbackError;
    if (refused !== undefined && refused.linkIndex === index) {
      notes.push(
        `ha rifiutato la richiesta${refused.status === undefined ? '' : ` (HTTP ${refused.status})`} il ${formatChainWhen(refused.at)}: controlla modello e account`,
      );
    }
    if (
      snap.connection === 'missing' ||
      snap.connection === 'needs-login' ||
      snap.connection === 'plan-limited'
    ) {
      const what =
        snap.connection === 'plan-limited'
          ? 'limite del piano raggiunto'
          : snap.connection === 'needs-login'
            ? 'login da rifare'
            : 'credenziale mancante';
      notes.push(`${what} → ${snap.remedy ?? connectionRemedy(link, snap.connection)}`);
      missing.push(link);
      addRemedy(snap.remedy);
    }
    lines.push(`${index + 1}. ${linkLabel(link)}${notes.length ? ` — ${notes.join(' · ')}` : ''}`);
  });
  // Degraded means the lane's own connection is not serving normally now —
  // paused, missing, login dead or plan-limited — whether a fallback has
  // answered since or not (after a restart, or when every link failed). An
  // expired pause on a sound connection is not degraded: the next call
  // tries it first. `remedy` composes every fix the lines name, so a
  // paused primary does not hide a broken fallback's remedy in doctor.
  return {
    lines,
    degraded: snapshot.degraded,
    missing,
    ...(remedies.length === 0 ? {} : { remedy: remedies.join(' · ') }),
  };
}
