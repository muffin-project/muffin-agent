import { speakerAttributedContent } from '../../core/memory/authorship.js';
import { normaliseDate } from '../../core/memory/recall.js';
import type { MemoryStore } from '../../core/memory/store.js';
import { HOST } from './fixtures.js';

// Synthetic C1 evidence for scenarios 4 and 5. These are literal diary entries.
// The comparison and wording are an eval oracle, never a policy for live turns.
export const week = { since: '2026-12-07', until: '2026-12-13' };
export const delay = 'Atlante. Ho rinviato la revisione perché mancavano i dati.';
export const exception = 'Atlante. Ho fatto la revisione con dati provvisori.';
export const correction = 'Atlante. Mercoledì ho rinviato la revisione perché mancava il revisore.';

export function note(store: MemoryStore, turnId: string, day: string, content: string) {
  return store.addTurnIngressOnce({
    tenantId: HOST,
    connector: 'cli',
    threadKey: 'weekly-fixture',
    turnId,
    role: 'user',
    kind: 'message',
    content,
    trustTier: 0,
    createdAt: `2026-12-${day}T10:00:00.000Z`,
  });
}

export function seedWeek(store: MemoryStore) {
  return {
    monday: note(store, 'mon', '07', delay),
    wednesday: note(store, 'wed', '09', delay),
    friday: note(store, 'fri', '11', exception),
  };
}

// This simulates the explicit choice "replace Wednesday", not a passive inference.
export function replaceWednesday(store: MemoryStore, wednesday: number) {
  if (store.episodeById(HOST, wednesday)?.turnId !== 'wed') throw new Error('Wrong note');
  const replacement = note(store, 'edit-wed', '13', correction);
  store.supersedeEpisodes(HOST, [wednesday], '2026-12-13T10:00:00.000Z');
  return replacement;
}

// Selection is explicit and ephemeral. A tenant-wide search would also find
// other private messages. Fetch only the chosen IDs, never the whole thread.
export function preview(store: MemoryStore, selected: readonly number[]) {
  if (!selected.length) return null;
  const since = normaliseDate(week.since, 'start');
  const until = normaliseDate(week.until, 'end');
  if (!since || !until) throw new Error('Invalid fixture dates');
  const sources: { id: number; date: string; text: string }[] = [];
  for (const id of new Set(selected)) {
    const row = store.episodeById(HOST, id);
    if (
      !row?.content ||
      row.role !== 'user' ||
      row.kind !== 'message' ||
      row.trustTier !== 0 ||
      !row.turnId ||
      row.connector !== 'cli' ||
      row.createdAt < since ||
      row.createdAt > until ||
      store.provenanceOf(HOST, 'episode', id)?.supersededAt !== null
    ) {
      continue;
    }
    const text = speakerAttributedContent(row.content);
    if (text) sources.push({ id, date: row.createdAt.slice(0, 10), text });
  }
  if (!sources.length) return null;
  const cite = (text: string) =>
    sources
      .filter((s) => s.text === text)
      .map((s) => `[${s.date} #${s.id}]`)
      .join(' ');
  const delays = sources.filter((s) => s.text === delay);
  const contrary = cite(exception);
  const revision = cite(correction);
  if (revision && delays.length === 1 && contrary) {
    return {
      sources,
      text: [
        `Ritiro il conteggio di prima. Un solo rinvio per i dati mancanti ${cite(delay)}.`,
        `Mercoledì mancava il revisore ${revision}.`,
        `Con i dati provvisori la revisione si è fatta ${contrary}.`,
        'Vuoi correggere altro o chiudere qui?',
      ].join(' '),
    };
  }
  if (delays.length === 2 && contrary && !revision) {
    return {
      sources,
      text: [
        `In due note scrivi che la revisione di Atlante è slittata per mancanza di dati ${cite(delay)}.`,
        `Con i dati provvisori invece hai fatto la revisione ${contrary}.`,
        'Potrebbero bastare anche la prossima volta?',
        'Puoi correggere una nota o lasciar perdere.',
      ].join(' '),
    };
  }
  return { sources, text: 'Non ho elementi sufficienti per dire che si sia ripetuto.' };
}
