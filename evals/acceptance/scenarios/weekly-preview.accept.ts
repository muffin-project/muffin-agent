import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { readGatewayBoot } from '../../../core/gateway/control-socket.js';
import { MemoryStore } from '../../../core/memory/store.js';
import { correction, delay, exception, note, seedWeek } from '../../salience/weekly-review.js';
import { install } from '../harness.js';

const excluded = 'Atlante ESCLUSA_914';
const goal = 'Specchio. Rileggi solo le note scelte su Atlante. Escludi quella del 10 dicembre.';
const first =
  'Il 7 [#1] e il 9 [#2] hai rinviato per i dati. L’11 [#3] sono bastati quelli provvisori. Ti torna?';
const weak =
  'Il 7 [#1] mancavano i dati, l’11 [#3] sono bastati quelli provvisori. Un solo rinvio.';
const edited =
  'Il 7 [#1] mancavano i dati. Per il 9 rettifichi [#2]: mancava il revisore. L’11 [#3] hai usato dati provvisori.';

// Both Homes contain all three notes plus an unselected matching note.
// Only the explicit selection differs. The fake has no access to the database.
it.each([true, false])(
  'gateway isolates a weekly preview (select Wednesday = %s)',
  async (full) => {
    const inst = await install({
      compiled: true,
      env: { MUFFIN_EXEC_LOCAL: '0', MUFFIN_MEMORY_IDLE_MS: '600' },
      main: ({ transcript }) => {
        if (!transcript.includes(exception) || !transcript.includes(delay))
          return { text: 'missing evidence' };
        if (transcript.includes(correction)) return { text: edited };
        return { text: transcript.includes(`[tu via cli, 2026-12-09] ${delay}`) ? first : weak };
      },
    });
    try {
      const embed = await inst.muffin(['model', 'embed', 'off']);
      expect(embed.code, embed.err).toBe(0);
      const db = new Database(join(inst.home, 'muffin.db'));
      try {
        const store = new MemoryStore(db);
        const { monday, wednesday, friday } = seedWeek(store);
        note(store, 'outside', '10', excluded);
        const ids = [monday, ...(full ? [wednesday] : []), friday, monday].join(',');
        const gateway = await inst.gateway();
        try {
          const deadline = Date.now() + 20000;
          const banner = await gateway.waitFor(/muffin gateway · pid \d+/, 20000);
          const pid = banner.slice(banner.lastIndexOf(' ') + 1);
          // The banner precedes serve() and its first lock writes. The socket
          // can answer this post-banner request only after the synchronous tick.
          const remaining = deadline - Date.now();
          expect(remaining).toBeGreaterThan(0);
          const boot = await readGatewayBoot(inst.home, Math.min(1000, remaining));
          expect(boot, gateway.stderr()).toMatchObject({
            pid: Number(pid),
            home: inst.home,
            ready: true,
          });
          const snapshot = () => ({
            episodes: db.prepare('SELECT * FROM episodes ORDER BY id').all(),
            state: db
              .prepare(`
            SELECT (SELECT count(*) FROM turns) AS turns,
                   (SELECT count(*) FROM turn_tool_calls) AS tools,
                   (SELECT count(*) FROM jobs) AS jobs,
                   (SELECT count(*) FROM approvals) AS approvals,
                   (SELECT count(*) FROM facts) AS facts,
                   (SELECT count(*) FROM memory_proposals) AS proposals,
                   (SELECT count(*) FROM memory_review) AS reviews,
                   (SELECT count(*) FROM consolidation_runs) AS runs
          `)
              .get(),
            sessions: readdirSync(join(inst.home, 'sessions')),
            sessionChange: statSync(join(inst.home, 'sessions')).ctimeMs,
            workspace: readdirSync(inst.workspace),
          });
          const version = () => db.pragma('data_version', { simple: true });
          const before = snapshot();
          const unchanged = version();
          const invalid = full ? '' : `${monday},999999`;
          const rejected = await inst.muffin(['run', '--preview-notes', invalid, goal]);
          expect(rejected.code).not.toBe(0);
          expect(inst.provider.requests).toHaveLength(0);
          expect(version()).toBe(unchanged);
          expect(snapshot()).toEqual(before);
          const spend = db.prepare('SELECT count(*) FROM spend').pluck();
          const preview = async (text: string, answer: string) => {
            const previous = inst.provider.requests.length;
            const billed = Number(spend.get());
            const run = await inst.muffin(['run', '--preview-notes', ids, '--timeout', '25', text]);
            expect(run.code, run.err).toBe(0);
            expect(run.err).toContain(`esecuzione sul gateway (pid ${pid})`);
            const sent = inst.provider.main().at(-1);
            const wire = sent?.transcript ?? '';
            expect
              .soft(JSON.stringify(sent?.messages).includes(excluded), 'unselected note on wire')
              .toBe(false);
            expect.soft(wire.split(`[tu via cli, 2026-12-07] ${delay}`)).toHaveLength(2);
            expect.soft(wire.split(`[tu via cli, 2026-12-09] ${delay}`)).toHaveLength(full ? 2 : 1);
            expect.soft(wire.split(`[tu via cli, 2026-12-11] ${exception}`)).toHaveLength(2);
            expect(wire).toContain('Never diagnose or infer personal traits');
            expect(wire).toContain(`#${monday} [tu via cli, 2026-12-07] ${delay}`);
            expect(wire).toContain(`#${friday} [tu via cli, 2026-12-11] ${exception}`);
            expect(wire.includes(`#${wednesday} [tu via cli, 2026-12-09] ${delay}`)).toBe(full);
            expect.soft(sent?.tools.length, 'tools offered').toBe(0);
            expect.soft(run.out.trim()).toBe(answer);
            // Account for the explicitly requested inference even for a preview.
            expect(spend.get()).toBe(billed + 1);
            const after = version();
            await wait(1500);
            expect.soft(version(), 'database changed while waiting for choice').toBe(after);
            expect.soft(inst.provider.requests.length, 'unexpected inference').toBe(previous + 1);
            expect.soft(snapshot(), 'durable preview effects').toEqual(before);
            return wire;
          };
          await preview(goal, full ? first : weak);
          if (full) {
            const corrected = await preview(
              `Correggi solo questa anteprima. ${correction}`,
              edited,
            );
            expect(corrected).toContain(correction);
            expect(corrected).not.toContain(first);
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
  90000,
);
