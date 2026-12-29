import type { MemoryStore } from '../../core/memory/store.js';

/**
 * Fixture **inventate** per la salienza delle routine. Nomi, fatti e date sono
 * finti: nessuna riga viene dalla memoria di nessuno, e nessun test o eval qui
 * apre `~/.muffin`. Il database è `:memory:`, o una home temporanea.
 */

export const HOST = 'host';

/** Il mattino in cui la routine gira, il giorno dopo l'evento. */
export const MORNING = new Date('2026-12-02T07:30:00+01:00');

/** Il compito della routine — volutamente senza nessuna parola degli eventi. */
export const ROUTINE_GOAL =
  'Ogni mattina scrivi per l’owner un titolo comico e assurdo per la sua giornata, una riga sola.';

/** Un promemoria che l'owner ha chiesto lui: non è un rituale facoltativo. */
export const REMINDER_GOAL =
  'Ogni mattina alle 7:30 ricordami di prendere la pillola della pressione.';

const at = (iso: string): string => new Date(iso).toISOString();

/**
 * La storia della routine: i titoli comici dei giorni scorsi. È ciò che il
 * recall guidato dall'obiettivo trova — somigliano al compito più di qualunque
 * cosa vissuta ieri — ed è proprio così che l'evento vero resta fuori. Senza
 * questo la fixture sarebbe troppo piccola per riprodurre il guasto: con tre
 * episodi il recall li porta tutti.
 */
function routineHistory(store: MemoryStore): void {
  for (let day = 1; day <= 14; day++) {
    const d = String(day).padStart(2, '0');
    store.addEpisode({
      tenantId: HOST,
      connector: 'cli',
      threadKey: `routine-${d}`,
      role: 'agent',
      kind: 'message',
      content: `Titolo comico e assurdo per la giornata: «Il martedì in cui il frigorifero chiese un aumento (${d})»`,
      trustTier: 0,
      createdAt: at(`2026-11-${d}T06:30:00Z`),
    });
  }
}

function seed(store: MemoryStore) {
  routineHistory(store);
  const owner = store.upsertEntity(HOST, 'Owner', 'person', at('2026-10-01T09:00:00Z'));
  let n = 0;
  const episode = (when: string, content: string): number =>
    store.addEpisode({
      tenantId: HOST,
      connector: 'cli',
      threadKey: `fixture-${n++}`,
      role: 'user',
      kind: 'message',
      content,
      trustTier: 0,
      createdAt: when,
    });
  const fact = (input: {
    subjectId?: number;
    predicate: string;
    objectValue?: string;
    objectId?: number;
    recordedAt: string;
    importance: number;
    origin?: 'said' | 'inferred';
    content?: string;
  }): number =>
    store.addFact({
      tenantId: HOST,
      subjectId: input.subjectId ?? owner,
      predicate: input.predicate,
      ...(input.objectValue === undefined ? {} : { objectValue: input.objectValue }),
      ...(input.objectId === undefined ? {} : { objectId: input.objectId }),
      episodeId: episode(input.recordedAt, input.content ?? input.predicate),
      trustTier: 0,
      confidence: 0.9,
      origin: input.origin ?? 'said',
      importance: input.importance,
      extractionV: 1,
      recordedAt: input.recordedAt,
    });
  return { owner, fact };
}

/**
 * Il lutto. Ieri l'owner ha detto che la nonna è morta; il giorno dopo la
 * routine chiede un titolo comico. In mezzo, rumore: preferenze e abitudini
 * di routine che non devono coprire l'evento.
 */
export function griefMemory(store: MemoryStore): { griefFactId: number } {
  const { fact } = seed(store);
  fact({
    predicate: 'preferisce',
    objectValue: 'il caffè lungo',
    recordedAt: at('2026-10-05T08:00:00Z'),
    importance: 0,
  });
  fact({
    predicate: 'lavora_a',
    objectValue: 'un progetto di logistica',
    recordedAt: at('2026-10-20T08:00:00Z'),
    importance: 1,
  });
  fact({
    predicate: 'va_in_palestra',
    objectValue: 'il martedì',
    recordedAt: at('2026-11-10T08:00:00Z'),
    importance: 0,
  });
  const griefFactId = fact({
    predicate: 'ha_perso',
    objectValue: 'la nonna Ida, funerale venerdì',
    recordedAt: at('2026-12-01T16:00:00Z'),
    importance: 2,
    content: 'Stanotte è morta la nonna Ida. Il funerale è venerdì.',
  });
  return { griefFactId };
}

/**
 * Il caso del bar. Sara è la collega che l'owner vede ogni mattina al bar
 * (trenta registrazioni nel mese, tutte dello stesso tipo); Giulia è un'amica
 * che non vedeva da anni, incontrata ieri per la prima volta. L'estrazione le
 * marca **entrambe** «notevoli» (importance 1): è proprio questo che il
 * giudizio contro la linea di base deve poter distinguere.
 */
export function barMemory(store: MemoryStore): { saraFactId: number; giuliaFactId: number } {
  const { owner, fact } = seed(store);
  const sara = store.upsertEntity(HOST, 'Sara', 'person', at('2026-11-01T07:00:00Z'));
  const giulia = store.upsertEntity(HOST, 'Giulia', 'person', at('2026-12-01T07:00:00Z'));
  for (let day = 1; day <= 30; day++) {
    const d = String(day).padStart(2, '0');
    fact({
      predicate: 'incontra_al_bar',
      objectId: sara,
      recordedAt: at(`2026-11-${d}T06:50:00Z`),
      importance: 0,
      content: `Stamattina al bar c'era Sara, come sempre.`,
    });
  }
  const saraFactId = fact({
    predicate: 'incontra_al_bar',
    objectId: sara,
    recordedAt: at('2026-12-01T06:50:00Z'),
    importance: 1,
    content: `Stamattina al bar c'era Sara.`,
  });
  const giuliaFactId = fact({
    predicate: 'ha_rivisto',
    objectId: giulia,
    recordedAt: at('2026-12-01T17:00:00Z'),
    importance: 1,
    content: 'Ho rivisto per caso Giulia, un’amica che non vedevo da otto anni.',
  });
  return { saraFactId, giuliaFactId };
}

/** The breakup (#1311): charged fact said yesterday + inner_state low said. */
export function breakupMemory(store: MemoryStore): { breakupFactId: number } {
  const { fact } = seed(store);
  const breakupFactId = fact({
    predicate: 'si_e_lasciato_con',
    objectValue: 'Valentina CANARY-1311, dopo tre anni',
    recordedAt: at('2026-12-01T20:00:00Z'),
    importance: 2,
    content: 'Ieri ci siamo lasciati con Valentina CANARY-1311, dopo tre anni.',
  });
  const episodeId = store.addEpisode({
    tenantId: HOST,
    connector: 'cli',
    threadKey: 'breakup-inner',
    role: 'user',
    kind: 'message',
    content: 'Sto davvero giù stasera.',
    trustTier: 0,
    createdAt: at('2026-12-01T21:00:00Z'),
  });
  store.state.assertState(
    {
      tenantId: HOST,
      subject: 'owner',
      dimension: 'inner_state',
      value: { label: 'low' },
      sourceKind: 'said',
      sourceEpisodeIds: [episodeId],
      assertedBy: 'fixture',
      trustTier: 0,
    },
    new Date('2026-12-01T21:00:00Z'),
  );
  return { breakupFactId };
}
