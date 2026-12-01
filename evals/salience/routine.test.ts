import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import type { LoopDeps } from '../../agent/loop.js';
import { recall } from '../../core/memory/recall.js';
import { makeSignalAnnotator } from '../../core/memory/recent-events.js';
import { MemoryStore } from '../../core/memory/store.js';
import { barMemory, griefMemory, HOST, ROUTINE_GOAL } from './fixtures.js';
import { buildRoutine, Capture, type RoutineSpec, type Setup } from './harness.js';

/**
 * **Lo scenario «giorno speciale» (MC-17), L1: fixture finte, motore vero.**
 *
 * Il guasto misurato il 1/12/2026 (`live-eval-2026-12-01.md`): una routine
 * gira in `promptMode: 'minimal'` e il recall usa il suo **obiettivo** come
 * query, quindi un lutto in memoria non arriva al modello e il giorno dopo
 * arriva il solito titolo comico. Qui il motore è quello di produzione
 * (`makeJobRunner` → `runTurn` → recall → contesto), la memoria è un
 * `:memory:` inventato (`fixtures.ts`), e il modello è un finto che **registra
 * la richiesta**: si verifica cosa gli arriva, non cosa risponde. La risposta
 * del modello vero sta in `live.ts`, che qui non gira (NOT_RUN in CI).
 *
 * Ogni test «con il blocco» ha il suo controllo senza: se togli il cablaggio in
 * `engine.ts`, il primo test fallisce.
 */

const run = (setup: Setup, spec: RoutineSpec, extra: Partial<LoopDeps> = {}, goal?: string) =>
  buildRoutine(setup, spec, new Capture(), extra, goal);

describe('giorno speciale — lutto → routine del giorno dopo', () => {
  it('CONTROLLO: il recall guidato dall’obiettivo non vede il lutto (il guasto è reale)', async () => {
    const s = new MemoryStore(new DatabaseCtor(':memory:'));
    griefMemory(s);
    const result = await recall({ store: s }, HOST, ROUTINE_GOAL, {});
    expect(result.items.map((i) => i.text).join('\n')).not.toContain('nonna Ida');
  });

  it('una routine al DM dell’owner riceve il lutto, senza che il testo del compito lo nomini', async () => {
    const { provider, go } = run(griefMemory, { channel: 'cli' });
    await go();
    const seen = provider.seen();
    expect(seen).toContain('EVENTI-RECENTI_');
    expect(seen).toContain('nonna Ida');
    expect(seen).toContain('ieri');
    // Il compito arriva com'è: nessuna regola scritta in codice sul tono.
    expect(seen).toContain(ROUTINE_GOAL);
    expect(seen).not.toMatch(/non scherzare|niente battute|tono sobrio/i);
  });

  it('lo stesso con `telegram` nudo e con la chat privata dell’owner', async () => {
    for (const channel of ['telegram', 'telegram:111']) {
      const { provider, go } = run(griefMemory, { channel });
      await go();
      expect(provider.seen(), channel).toContain('nonna Ida');
    }
  });

  it('`recentEvents` della configurazione arriva al motore: charged 0 toglie il lutto dal blocco', async () => {
    const { provider, go } = run(griefMemory, { channel: 'cli' }, { recentEvents: { charged: 0 } });
    await go();
    expect(provider.seen()).not.toContain('nonna Ida');
  });

  it('D3: una routine verso un gruppo, un topic o una chat altrui non vede nessun evento privato', async () => {
    for (const channel of [
      'telegram:-1001234567',
      'telegram:222',
      'discord:99',
      'telegram:111:7',
    ]) {
      const { provider, go } = run(griefMemory, { channel });
      await go();
      expect(provider.seen(), channel).not.toContain('nonna Ida');
      expect(provider.seen(), channel).not.toContain('EVENTI-RECENTI_');
    }
  });

  it('D3: nemmeno il recall porta la memoria privata in una routine che parla a un gruppo', async () => {
    // Un obiettivo che **somiglia** al lutto: il recall per similarità lo
    // ripescherebbe. Verso il DM dell'owner è giusto che lo faccia; verso un
    // gruppo no, e questo non dipende dal blocco degli eventi.
    const goal = 'Scrivi due righe sulla nonna Ida e sul funerale di venerdì.';
    const seenIn = async (channel: string) => {
      const r = run(griefMemory, { channel }, {}, goal);
      await r.go();
      return r.provider.seen();
    };
    expect(await seenIn('cli')).toContain('MEMORIA_');
    expect(await seenIn('telegram:-1001234567')).not.toContain('MEMORIA_');
    expect(await seenIn('telegram:222')).not.toContain('MEMORIA_');
    // Un connector che non si riconosce conserva il comportamento di sempre.
    expect(await seenIn('discord:99')).toContain('MEMORIA_');
  });

  it('D3: una routine nata in un gruppo (tenant di gruppo) non lo vede, nemmeno se il canale è il DM', async () => {
    const { provider, go } = run(griefMemory, {
      channel: 'cli',
      origin: {
        tenant: 'group:telegram:-1001234567',
        surface: 'telegram:-1001234567',
        principal: 'member',
      },
    });
    await go();
    expect(provider.seen()).not.toContain('nonna Ida');
  });

  it('senza eventi importanti non fabbrica il blocco', async () => {
    const { provider, go } = run(() => undefined, { channel: 'cli' });
    await go();
    expect(provider.seen()).not.toContain('EVENTI-RECENTI_');
  });

  it('il giudice tipizzato che fallisce non ferma la routine: il lutto arriva, senza stime', async () => {
    const failing = {
      provider: 'fake',
      model: 'fake',
      judge: async () => {
        throw new Error('rete giù');
      },
    };
    const r = run(griefMemory, { channel: 'cli' });
    r.deps.eventSignals = makeSignalAnnotator({ store: r.store, port: failing });
    const outcome = await r.go();
    expect('stopped' in outcome && outcome.stopped).toBe('answered');
    expect(r.provider.seen()).toContain('nonna Ida');
    expect(r.provider.seen()).not.toContain('stime di un modello piccolo:');
  });
});

describe('caso del bar — routine contro singolare', () => {
  it('la routine riceve entrambi gli incontri con la loro linea di base, e il giudice vede la differenza', async () => {
    const states: Record<string, unknown>[] = [];
    const port = {
      provider: 'fake',
      model: 'fake',
      judge: async ({ state }: { state: Record<string, unknown> }) => {
        states.push(state);
        return {
          provider: 'fake',
          model: 'fake',
          answers: {},
          usage: null,
          latencyMs: 0,
        };
      },
    };
    const r = run(barMemory, { channel: 'cli' });
    r.deps.eventSignals = makeSignalAnnotator({
      store: r.store,
      port,
    });
    await r.go();
    const seen = r.provider.seen();
    expect(seen).toContain('incontra al bar Sara');
    expect(seen).toContain('ha rivisto Giulia');
    const baselines = states.map((s) => ({
      what: (s['event'] as { description: string }).description,
      before: (s['baseline'] as { similar_earlier_records: number }).similar_earlier_records,
    }));
    expect(baselines.find((b) => b.what.includes('Sara'))?.before).toBe(30);
    expect(baselines.find((b) => b.what.includes('Giulia'))?.before).toBe(0);
  });
});
