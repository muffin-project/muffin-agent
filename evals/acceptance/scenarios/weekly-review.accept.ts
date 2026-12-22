import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { MemoryStore } from '../../../core/memory/store.js';
import { correction, delay, exception, note, seedWeek } from '../../salience/weekly-review.js';
import { install, until } from '../harness.js';

// A compiled gateway and an isolated Home per case. Only the volunteered notes
// exist in this owner's memory at startup. This is not an ID filter on recall.
const monday = `[tu via cli, 2026-12-07] ${delay}`;
const wednesday = `[tu via cli, 2026-12-09] ${delay}`;
const friday = `[tu via cli, 2026-12-11] ${exception}`;
const request =
  'Specchio. Rileggi le note che ho scelto su Atlante. Cita le fonti e un controesempio. Nessuna azione.';
const edit = `Correggi il riepilogo, senza avviare attività. ${correction}`;
const again = 'Atlante. Qual era la correzione di mercoledì?';
const first =
  'Il 7 e il 9 dicembre hai scritto che la revisione è slittata per mancanza di dati. L’11 hai fatto la revisione con dati provvisori. Potrebbero bastare di nuovo? Puoi correggermi o chiudere qui.';
const revised =
  'Ritiro il secondo rinvio per i dati. Resta quello del 7. Il 9 mancava il revisore, come hai appena precisato.';
const weak = 'Il 7 mancavano i dati. L’11 hai usato quelli provvisori. Non vedo due rinvii.';
const followUp = 'Hai precisato che il 9 mancava il revisore.';
const foreign = 'Atlante OTHER_TENANT_741';

// The fake only answers when the wire supports the scripted response. Assertions
// below inspect the requests independently of the replies. No store in the fake.
function scripted(transcript: string) {
  if (transcript.includes(foreign)) return { text: 'unexpected tenant' };
  if (transcript.includes(again)) {
    return { text: transcript.includes(edit) ? followUp : 'missing correction' };
  }
  if (transcript.includes(edit)) {
    return { text: transcript.includes(first) ? revised : 'missing history' };
  }
  if (!transcript.includes(monday) || !transcript.includes(friday)) {
    return { text: 'missing sources' };
  }
  return { text: transcript.includes(wednesday) ? first : weak };
}

function effects(db: Database.Database) {
  return db
    .prepare(`
    SELECT (SELECT count(*) FROM turn_tool_calls) AS tools,
           (SELECT count(*) FROM jobs) AS jobs,
           (SELECT count(*) FROM approvals) AS approvals,
           (SELECT count(*) FROM facts) AS facts,
           (SELECT count(*) FROM memory_proposals) AS proposals,
           (SELECT count(*) FROM memory_review) AS reviews
  `)
    .get();
}

it.each([true, false])(
  'weekly evidence over the compiled gateway (Wednesday present = %s)',
  async (full) => {
    const inst = await install({
      compiled: true,
      env: { MUFFIN_EXEC_LOCAL: '0', MUFFIN_MEMORY_IDLE_MS: '600' },
      main: ({ transcript }) => scripted(transcript),
    });
    try {
      const embed = await inst.muffin(['model', 'embed', 'off']);
      expect(embed.code, embed.err).toBe(0);
      const db = new Database(join(inst.home, 'muffin.db'));
      try {
        const store = new MemoryStore(db);
        if (full) seedWeek(store);
        else {
          note(store, 'mon', '07', delay);
          note(store, 'fri', '11', exception);
        }
        store.addEpisode({
          tenantId: 'other',
          connector: 'cli',
          threadKey: 'weekly-fixture',
          role: 'user',
          kind: 'message',
          content: foreign,
          trustTier: 0,
          createdAt: '2026-12-10T10:00:00.000Z',
        });
        const gateway = await inst.gateway();
        try {
          const banner = await gateway.waitFor(/muffin gateway · pid \d+/, 20_000);
          const pid = banner.slice(banner.lastIndexOf(' ') + 1);
          const version = () => db.pragma('data_version', { simple: true });
          const workspace = readdirSync(inst.workspace);
          const episodes = db.prepare(`
            SELECT id, role, content, superseded_at, turn_id
            FROM episodes WHERE tenant_id = 'host' ORDER BY id
          `);
          const rows = () => episodes.all();
          const sources = rows();
          const noEffects = () => {
            expect(effects(db)).toEqual({
              tools: 0,
              jobs: 0,
              approvals: 0,
              facts: 0,
              proposals: 0,
              reviews: 0,
            });
            expect(readdirSync(inst.workspace)).toEqual(workspace);
          };
          const before = version();
          await wait(1200);
          expect(version()).toBe(before);
          expect(inst.provider.requests).toHaveLength(0);
          expect(rows()).toEqual(sources);
          noEffects();

          const turn = async (session: string, text: string, answer: string) => {
            const count = inst.provider.main().length;
            const run = await inst.muffin(['run', '--session', session, '--timeout', '25', text]);
            expect(run.code, run.err).toBe(0);
            expect(run.err).toContain(`esecuzione sul gateway (pid ${pid})`);
            expect(inst.provider.main()).toHaveLength(count + 1);
            const sent = inst.provider.main().at(-1)?.transcript ?? '';
            expect(sent).toContain(`user: ${text}`);
            expect(sent).not.toContain(foreign);
            expect(run.out.trim()).toBe(answer);
            const projected = db.prepare(`
              SELECT e.role FROM episodes e JOIN turns t ON t.id = e.turn_id
              WHERE t.status = 'done' AND t.surface = 'cli' AND t.input_text = ?
              ORDER BY e.id
            `);
            expect(projected.all(text)).toEqual([{ role: 'user' }, { role: 'agent' }]);
            noEffects();
            return sent;
          };

          const shown = await turn('owner', request, full ? first : weak);
          expect(shown.split(monday)).toHaveLength(2);
          expect(shown.split(friday)).toHaveLength(2);
          expect(shown.split(wednesday)).toHaveLength(full ? 2 : 1);

          // No follow-up input. Wait *through* automatic extraction. A normal
          // turn still writes its transcript, extraction flags and a run record.
          const previewRows = rows();
          expect(previewRows).toHaveLength(sources.length + 2);
          const idle = db.prepare(`
            SELECT 1 FROM consolidation_runs WHERE trigger = 'idle' AND outcome = 'ran'
          `);
          await until(() => Boolean(idle.get()));
          expect(rows()).toEqual(previewRows);
          expect(previewRows.slice(0, sources.length)).toEqual(sources);
          expect(inst.provider.main()).toHaveLength(1);
          expect(db.prepare('SELECT status FROM turns').all()).toEqual([{ status: 'done' }]);
          noEffects();

          if (full) {
            const updated = await turn('owner', edit, revised);
            expect(updated).toContain(`assistant: ${first}`);
            expect(updated.split(edit)).toHaveLength(2);
            // A new session has no preceding conversation. The user's correction
            // has to arrive from the normal recall path with its own attribution.
            const fresh = await turn('weekly-fresh', again, followUp);
            expect(fresh).toMatch(/\[tu via cli, \d{4}-\d\d-\d\d\] Correggi il riepilogo/);
            expect(fresh).toContain(edit);
            expect(rows().slice(0, sources.length)).toEqual(sources);
            expect(rows()).toHaveLength(sources.length + 6);
          }
        } finally {
          await gateway.stop();
        }
      } finally {
        db.close();
      }
    } finally {
      await inst.cleanup();
    }
  },
  90_000,
);
