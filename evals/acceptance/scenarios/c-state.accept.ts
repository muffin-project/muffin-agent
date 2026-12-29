import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import DatabaseCtor from 'better-sqlite3';
import { describe, it } from 'vitest';
import { MemoryStore } from '../../../core/memory/store.js';
import { install } from '../harness.js';
import { extraction } from '../provider.js';
import { HEADLESS_TURN_TIMEOUT_SECONDS, headlessTestTimeoutMs } from '../turn-budget.js';

/**
 * Slice 1 (#1304) L1 — compiled owner state in every owner turn.
 *
 * (a) A commitment stated in session A, consolidated through the real
 * extraction lane, modulates an unrelated turn in a fresh session B: the
 * recorded request carries the compiled state block. The query shares no
 * vocabulary with the commitment, so query-driven recall cannot explain it.
 * (b)+(e) A seeded intuited value beside a stronger said value renders as a
 * named conflict with the intuited side marked as hypothesis, never fact.
 *
 * Falsifier: remove the state injection in `agent/loop/engine.ts` (or
 * `state: memoryStore.state` in `agent/runtime.ts`) and both legs go red —
 * nothing else carries these values into an unrelated fresh-session turn.
 * Group-room leakage is proved at unit level in `core/state/state.test.ts`
 * (dimensions × rooms); the CLI surface here is owner-private by
 * construction and cannot honestly stage a group turn.
 */
describe('acceptance · slice 1 (#1304) · stato owner compilato', () => {
  it(
    'stated commitment crosses sessions via compiled state; intuited conflict is marked',
    async () => {
      const inst = await install({
        main: [
          { text: 'capito, esame domani' },
          { text: 'ecco una playlist' },
          { text: 'va bene' },
        ],
        light: (request) =>
          request.transcript.includes('esame di analisi')
            ? extraction([
                {
                  subject: 'owner',
                  predicate: 'has_exam',
                  object: 'esame di analisi domani',
                  subjectKind: 'person',
                  validFrom: null,
                  confidence: 0.9,
                  dimension: 'commitments',
                  stateLabel: 'esame di analisi',
                  stateDetail: 'domani',
                },
              ])
            : extraction([]),
      });
      try {
        // Fake embedder, as in C3: without it `memory extract` exits 1 on
        // the unavailable Ollama default even though extraction succeeded.
        const secret = await inst.muffin(
          ['secret', 'set', 'fake_embed_key'],
          'fake_embed_key-value',
        );
        if (secret.code !== 0) throw new Error(`secret set: exit ${secret.code}\n${secret.err}`);
        const configPath = join(inst.home, 'config.json');
        const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
        config.embedder = {
          kind: 'openai-compat',
          model: 'fake-embed',
          dimensions: 8,
          baseUrl: inst.provider.baseUrl,
          apiKeyRef: 'secret://fake_embed_key',
        };
        writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);

        const said = await inst.muffin([
          'run',
          '--session',
          'state-a',
          '--timeout',
          String(HEADLESS_TURN_TIMEOUT_SECONDS),
          'domani ho l’esame di analisi',
        ]);
        if (said.code !== 0) throw new Error(`primo turno: exit ${said.code}\n${said.err}`);

        const extract = await inst.muffin(['memory', 'extract']);
        if (extract.code !== 0) {
          throw new Error(`memory extract: exit ${extract.code}\n${extract.out}\n${extract.err}`);
        }
        const rows = inst.db(
          (db) =>
            db
              .prepare(
                `SELECT dimension, source_kind AS sourceKind FROM state_assertions WHERE superseded_at IS NULL`,
              )
              .all() as Array<{ dimension: string; sourceKind: string }>,
        );
        if (!rows.some((r) => r.dimension === 'commitments' && r.sourceKind === 'said')) {
          throw new Error(
            `nessuna asserzione commitments/said dopo extract: ${JSON.stringify(rows)}`,
          );
        }

        // Fresh session, unrelated vocabulary: only compiled state can carry
        // the exam into this request.
        const asked = await inst.muffin([
          'run',
          '--session',
          'state-b',
          '--timeout',
          String(HEADLESS_TURN_TIMEOUT_SECONDS),
          'consigliami una playlist per cucinare',
        ]);
        if (asked.code !== 0) throw new Error(`secondo turno: exit ${asked.code}\n${asked.err}`);
        const second = inst.provider.main()[1];
        if (!second) throw new Error('il secondo turno non ha chiamato il modello');
        if (
          !second.transcript.includes('STATO_CORRENTE') ||
          !second.transcript.includes('esame di analisi')
        ) {
          throw new Error(
            `lo stato compilato non ha portato l'impegno nel turno fresco:\n${second.transcript}`,
          );
        }
        if (!second.transcript.includes("detto dall'owner")) {
          throw new Error(`marca di provenienza assente:\n${second.transcript}`);
        }

        // (b)+(e): said awake (strong) vs intuited sleeping (weak), seeded
        // through the production store — the C4 fixture precedent.
        const db = new DatabaseCtor(join(inst.home, 'muffin.db'));
        try {
          const store = new MemoryStore(db);
          const now = new Date();
          const ep = store.addEpisode({
            tenantId: 'host',
            connector: 'cli',
            threadKey: 'fixture',
            role: 'user',
            kind: 'message',
            content: 'sono sveglio',
            trustTier: 0,
            createdAt: now.toISOString(),
          });
          store.state.assertState(
            {
              tenantId: 'host',
              subject: 'owner',
              dimension: 'activity',
              value: { label: 'awake' },
              sourceKind: 'said',
              sourceEpisodeIds: [ep],
              assertedBy: 'owner',
              trustTier: 0,
            },
            now,
          );
          const outcome = store.state.assertState(
            {
              tenantId: 'host',
              subject: 'owner',
              dimension: 'activity',
              value: { label: 'sleeping', detail: 'sonno stimato dal ritmo dei messaggi' },
              sourceKind: 'intuited',
              sourceEpisodeIds: [ep],
              assertedBy: 'circadian',
              trustTier: 0,
            },
            now,
          );
          if (outcome.kind !== 'conflict') {
            throw new Error(`atteso conflitto debole-vs-forte, ottenuto ${outcome.kind}`);
          }
        } finally {
          db.close();
        }

        const third = await inst.muffin([
          'run',
          '--session',
          'state-c',
          '--timeout',
          String(HEADLESS_TURN_TIMEOUT_SECONDS),
          'che tempo fa domani a Cagliari?',
        ]);
        if (third.code !== 0) throw new Error(`terzo turno: exit ${third.code}\n${third.err}`);
        const thirdReq = inst.provider.main()[2];
        if (!thirdReq) throw new Error('il terzo turno non ha chiamato il modello');
        for (const needle of [
          'activity: awake',
          'conflitto activity',
          'intuito — ipotesi, non un fatto',
        ]) {
          if (!thirdReq.transcript.includes(needle)) {
            throw new Error(`"${needle}" assente dal contesto:\n${thirdReq.transcript}`);
          }
        }
      } finally {
        await inst.cleanup();
      }
    },
    headlessTestTimeoutMs(3) + 30_000,
  );
});
