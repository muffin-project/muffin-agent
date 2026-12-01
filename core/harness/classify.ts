import type { HarnessErrorKind } from './types.js';

/**
 * Da un messaggio d'errore di una CLI al tipo che Muffin sa trattare. Le CLI non
 * danno codici stabili: il testo è l'unico segnale per Codex, e per Claude copre i
 * casi che arrivano senza categoria. Un testo che non riconosciamo resta `crash`
 * (si mostra com'è): meglio un errore generico vero che un `auth` inventato.
 */
export function classifyError(text: string): HarnessErrorKind {
  const t = text.toLowerCase();
  if (/usage limit|rate.?limit|too many requests|\b429\b|overloaded|quota/.test(t)) {
    return 'rate_limit';
  }
  if (
    /not logged in|log in|login|unauthori[sz]ed|authentication|\b401\b|\b403\b|invalid.*(token|credential)|oauth|credentials/.test(
      t,
    )
  ) {
    return 'auth';
  }
  return 'crash';
}

/** Un solo messaggio breve, senza a-capo e senza il resto di un log. */
export function clip(text: string, max = 600): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}
