/**
 * `state_share` — the explicit sharing producer (#1308).
 *
 * Sharing owner state into a group is an authority widening over data,
 * so it is born only from verified owner words in an owner-private
 * room: the capability is hostOnly, the handler re-checks the room
 * audience, and the owner's exact instructing quote is verified
 * byte-for-byte against the authenticated ingress (same standard as
 * `memory_propose`). One dimension, one named group tenant, revocable,
 * optionally expiring. `inner_state`/`company` are refused here and
 * again in projection. Revocation stops future contexts; what was
 * already said in the room cannot be unsaid, and the answer says so.
 *
 * A verified quote alone does not bind the arguments (round-1 review):
 * any banal owner sentence ("ciao") used to authorise an arbitrary
 * dimension/target the model chose, and the `memory` effect row never
 * asked at any taint. Two independent brakes now: (1) the declaration
 * sits on the `outward` row and is `reversible: 'no'` — what a group
 * reads cannot be unsaid — so the kernel asks the owner on every call,
 * tainted turn included, and the ask surface prints the call's own
 * arguments (dimension, `target_name`, resolved `target_tenant`);
 * (2) the handler binds quote → args deterministically: the owner's
 * words must themselves name the action (share vs revoke), the
 * dimension, and the target group (`target_name`, or the tenant/chat
 * id verbatim), as whole words/phrases — a substring inside another
 * word ("am" in "stiamo", "place" in "placement") names nothing. A
 * negation anywhere in the quote ("non dire…", "mai dire…", "never
 * tell…") can only revoke, never share: negated share words are a
 * revoke instruction, and a share quote carrying a negation fails
 * closed for the owner to rephrase. A quote that names none of those
 * writes nothing, even if the owner later approves the ask.
 */

import type { CapabilityDecl } from '../../core/policy/types.js';
import { isStateDimension, STATE_DIMENSIONS } from '../../core/state/dimensions.js';
import type { StateStore } from '../../core/state/store.js';
import type { Room } from '../../core/surface/room.js';
import type { ToolOutcome } from '../loop.js';
import type { ToolSpec } from '../providers/types.js';
import { type OwnerIngress, verifyQuotedInstruction } from './owner-ingress.js';

export const stateShareCapability: CapabilityDecl = {
  id: 'state.share',
  // Outward, not memory: the bytes land with a new audience, and what
  // that audience reads cannot be withdrawn — only future contexts can
  // be stopped. `reversible: 'no'` on the outward row is what makes
  // the kernel ask the owner (naming dimension + resolved group via
  // the call arguments) at every taint; above the row ceiling a
  // tainted owner turn still asks and everyone else is denied.
  effect: 'outward',
  risk: 'high',
  reversible: 'no',
  rerunnable: true,
  resourceKind: 'tenant',
  policyArgs: ['dimension', 'target_tenant', 'target_name', 'action'],
  hostOnly: true,
};

export const stateShareSpec: ToolSpec = {
  name: 'state_share',
  description:
    'Share one dimension of the owner current state with one named group, or revoke that sharing. ' +
    'Use it when the owner explicitly asks in this private room (e.g. "nel gruppo Amici puoi dire dove sono" / ' +
    '"non dire più la mia attività nel gruppo X"): pass their exact words as `instruction`, verified byte-for-byte. ' +
    'Their words must themselves name the action, the dimension and the group: `target_name` is the group name ' +
    'as the owner said it, `target_tenant` the resolved tenant id (group:telegram:<chatId>) — the owner is ' +
    'asked to confirm dimension + group before anything is granted, so never guess the resolution. ' +
    'Not for inferred sharing: never share on inference, never share inner_state or company (refused by construction), and tell the owner ' +
    'that revocation stops future contexts but cannot unsay what the group already read. ' +
    'Optional expires_hours bounds the grant.',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['share', 'revoke'] },
      dimension: {
        type: 'string',
        enum: STATE_DIMENSIONS.filter((d) => d !== 'inner_state' && d !== 'company'),
        description:
          'State dimension to share (activity|place|availability|commitments|projects|self).',
      },
      subject: { type: 'string', enum: ['owner', 'self'], description: 'Default owner.' },
      target_tenant: {
        type: 'string',
        description: 'Resolved group tenant id, e.g. group:telegram:-1001234567890.',
      },
      target_name: {
        type: 'string',
        description:
          'The group name exactly as the owner named it in `instruction` (e.g. "Amici").',
      },
      expires_hours: { type: 'number', description: 'Optional grant lifetime in hours.' },
      instruction: {
        type: 'string',
        description: "The owner's exact instructing words, verified against the current message.",
      },
    },
    required: ['action', 'dimension', 'target_tenant', 'target_name', 'instruction'],
  },
};

export type StateShareContext = {
  tenant: string;
  turnId: string;
  room?: Room | undefined;
  getSource: () => OwnerIngress | null;
  now?: () => Date;
};

const fail = (content: string): ToolOutcome => ({ content, isError: true, tier: 0 });

/**
 * Quote → args binding. Normalised (lowercase, accents stripped) owner
 * words must name the dimension with one of its own lexemes, the
 * action with a share/revoke marker, and the target group by name or
 * id. The lexicon is deliberately small and closed: a phrasing it does
 * not recognise fails closed and the owner rephrases, which is the
 * recoverable direction for an authority widening. It is not a
 * classifier — every accepted form is listed here.
 */
const DIMENSION_LEXEMES: Record<string, readonly string[]> = {
  activity: ['attivita', 'activity', 'cosa sto facendo', 'che faccio', 'sto facendo'],
  place: ['dove sono', 'dove mi trovo', 'posizione', 'luogo', 'place', 'location', 'where i am'],
  availability: [
    'disponibilita',
    'disponibile',
    'availability',
    'available',
    'occupato',
    'busy',
    'se sono libero',
  ],
  commitments: ['impegni', 'impegno', 'commitments', 'appuntamenti', 'agenda'],
  projects: ['progetti', 'progetto', 'projects', 'project'],
  self: ['te stesso', 'su di te', 'yourself'],
};
/**
 * Share/revoke markers, whole-word like the lexemes. A trailing `*`
 * is the one deliberate stem (`condivid*` = condividi/condividere/
 * condivisione…): the stem itself must start a word, so it still
 * cannot hide inside another word.
 */
const SHARE_MARKERS = [
  'condivid*',
  'puoi dire',
  'dillo',
  'dire',
  'racconta',
  'raccontare',
  'mostra',
  'mostrare',
  'share',
  'sharing',
  'tell',
  'say',
] as const;
const REVOKE_MARKERS = [
  'non dire piu',
  'non condivid*',
  'revoca',
  'revocare',
  'smetti',
  'smettere',
  'stop',
  'no longer',
  'togli',
  'togliere',
] as const;
/**
 * Negation guard for share: any of these whole words anywhere in the
 * quote blocks a grant, whatever share marker also appears ("non
 * dire dove sono…", "mai dire…", "niente condivisione…", "no
 * sharing…", "never tell…", "don't share…"). Paired with a share
 * marker the same words are a revoke instruction. The guard is deliberately blunt — a quote like
 * "non è un problema, puoi dire…" fails closed and the owner
 * rephrases without the negation; that is the recoverable direction.
 */
const NEGATIONS = [
  'non',
  'no',
  'niente',
  'nulla',
  'neanche',
  'nemmeno',
  'mai',
  'never',
  'not',
  "don't",
  'dont',
  "won't",
  "shouldn't",
  "can't",
  'cannot',
  'vietato',
  'proibito',
  'evita',
  'evitare',
  'senza',
  'without',
] as const;
/** Names that name nothing: the target must be a specific group. */
const GENERIC_TARGET_NAMES = new Set(['gruppo', 'group', 'chat', 'telegram', 'loro', 'them']);

function normalise(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[’‘]/g, "'");
}

/**
 * Whole-word/phrase containment on normalised text: the phrase must
 * not be flanked by a letter/digit/underscore, so "am" inside
 * "stiamo", "ami" inside "amici", "place" inside "placement" and
 * "dire" inside "direttamente" match nothing. Internal spaces match
 * any whitespace run. A trailing `*` on the phrase allows inflection
 * suffix letters after the stem (see SHARE_MARKERS).
 */
function containsPhrase(words: string, phrase: string, stemAllowed = false): boolean {
  // Stem semantics are for the fixed marker lists only: a model-supplied
  // target_name ending in `*` must not widen into a prefix match.
  const stem = stemAllowed && phrase.endsWith('*');
  const body = (stem ? phrase.slice(0, -1) : phrase)
    .split(/\s+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('\\s+');
  const suffix = stem ? '[\\p{L}]*' : '';
  return new RegExp(`(?<![\\p{L}\\p{N}_])${body}${suffix}(?![\\p{L}\\p{N}_])`, 'u').test(words);
}

function quoteBindsArgs(
  quote: string,
  action: unknown,
  dimension: string,
  target: string,
  targetName: unknown,
): boolean {
  const words = normalise(quote);
  const lexemes = DIMENSION_LEXEMES[dimension] ?? [dimension];
  if (!lexemes.some((lexeme) => containsPhrase(words, lexeme))) return false;
  const sharing = SHARE_MARKERS.some((marker) => containsPhrase(words, marker, true));
  const negated = NEGATIONS.some((negation) => containsPhrase(words, negation));
  const revoking =
    REVOKE_MARKERS.some((marker) => containsPhrase(words, marker, true)) || (negated && sharing);
  if (action === 'revoke') {
    if (!revoking) return false;
  } else if (action === 'share') {
    // A negation can only narrow: negated words never create a grant,
    // even beside an explicit share marker.
    if (negated || revoking || !sharing) return false;
  } else {
    return false;
  }
  const chatId = target.split(':').at(-1) ?? '';
  if (containsPhrase(words, normalise(target)) || (chatId !== '' && containsPhrase(words, chatId)))
    return true;
  if (typeof targetName !== 'string') return false;
  const name = normalise(targetName.trim());
  return name.length >= 2 && !GENERIC_TARGET_NAMES.has(name) && containsPhrase(words, name);
}

export function shareState(state: StateStore, ctx: StateShareContext, args: unknown): ToolOutcome {
  if (ctx.tenant !== 'host' || ctx.room?.audience.kind !== 'owner-private') {
    return fail('state_share: solo l’owner in una stanza privata può condividere il suo stato.');
  }
  const a = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
  const quote = verifyQuotedInstruction(ctx.getSource(), ctx.tenant, ctx.turnId, a['instruction']);
  if (quote === null) {
    return fail(
      'state_share: serve la frase esatta dell’owner in questo messaggio; senza parole verificate non condivido niente.',
    );
  }
  if (!isStateDimension(a['dimension'])) {
    return fail(`state_share: "dimension" deve essere una di ${STATE_DIMENSIONS.join('|')}.`);
  }
  const dimension = a['dimension'];
  if (dimension === 'inner_state' || dimension === 'company') {
    return fail(`state_share: ${dimension} non entra mai in un gruppo, nemmeno se lo chiedi qui.`);
  }
  const target = a['target_tenant'];
  if (typeof target !== 'string' || !target.startsWith('group:')) {
    return fail('state_share: "target_tenant" deve essere un tenant di gruppo (group:...).');
  }
  if (!quoteBindsArgs(quote, a['action'], dimension, target, a['target_name'])) {
    return fail(
      'state_share: le parole dell’owner devono nominare azione, dimensione e gruppo ' +
        `(qui: ${String(a['action'])} ${dimension} → ${target}); una frase generica non autorizza una condivisione scelta dal modello.`,
    );
  }
  const subject = a['subject'] === 'self' ? 'self' : 'owner';
  const now = (ctx.now ?? (() => new Date()))();
  if (a['action'] === 'revoke') {
    const changed = state.revokeShare({ subject, dimension, targetTenantId: target }, now);
    return {
      content:
        changed > 0
          ? `Condivisione revocata: ${dimension} non entrerà più nel contesto di ${target}. Ciò che il gruppo ha già letto resta letto.`
          : `Nessuna condivisione attiva di ${dimension} verso ${target} da revocare.`,
      tier: 0,
    };
  }
  if (a['action'] !== 'share') return fail('state_share: "action" deve essere share o revoke.');
  const hours = a['expires_hours'];
  const expiresAt =
    typeof hours === 'number' && Number.isFinite(hours) && hours > 0
      ? new Date(now.getTime() + hours * 3_600_000).toISOString()
      : null;
  const grant = state.grantShare(
    { subject, dimension, targetTenantId: target, grantedBy: 'owner', expiresAt },
    now,
  );
  return {
    content:
      `Condiviso: ${dimension} potrà entrare nel contesto di ${target}` +
      `${expiresAt === null ? '' : ` fino a ${expiresAt}`}` +
      ` (grant #${grant.id}, revocabile). Chi entra in quel gruppo potrà leggerlo; la revoca ferma i contesti futuri, non la memoria delle persone.`,
    tier: 0,
  };
}
