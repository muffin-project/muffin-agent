import { join } from 'node:path';
import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { install, until } from '../harness.js';
import { HEADLESS_TURN_TIMEOUT_SECONDS, headlessTestTimeoutMs } from '../turn-budget.js';

/**
 * D1 (judge round 2) — the model lane, proven on the real path.
 *
 * Not a DAY-1 requirement: this is not a product capability, it is the engineering
 * guarantee ADR-0047 §6 states in prose — *"un token non può essere collegato
 * a metà"* — and that prose was false until this slice. `core/turns/lane.ts`
 * and `core/scheduler/scheduler.ts` unit-test their own serialisation with a
 * fake runner; what neither can show is `cli/gateway.ts` actually handing the
 * *same* token to both. A mutation proved the gap: give the turn lane its own
 * `new ModelLane()` in `cli/gateway.ts` instead of the shared one, and `tsc`
 * stayed green, all 1192 tests stayed green, and two lanes ran against one
 * provider at once. `scenario()` requires a manifest row and this defect has
 * none, so this is a plain `it()` against the same harness B3/B4/B5 use.
 *
 * ## Semantics since #1325: non-overlap, then wake on release
 *
 * `Gateway.tick()` calls `scheduler.tick()` then `turnLane.tick()`
 * **synchronously**, back to back, in the same call. `Scheduler.tick()` calls
 * `this.modelLane.take(LANE_JOBS)` — also synchronous — *before* it starts the
 * job's async `run()`. So by the time `turnLane.tick()` runs a moment later in
 * the same call stack, the shared lane is already held or it never will be
 * this beat: there is no race window to fall into by accident, in either
 * direction.
 *
 * What changed with the foreground-wake slice (#1325) is what happens when
 * the job finishes: `modelLane.onRelease` wakes `turnLane.tick()`
 * immediately, so the deferred turn starts on release, **before** the next
 * gateway beat (`TICK_MS`, 30s) — it no longer waits a whole beat. The
 * guarantee this scenario proves is therefore twofold, and both halves are
 * falsifiable by mutation:
 *
 * 1. **Non-overlap.** The job's provider response is held at a wire barrier
 *    (`waitUntil`), so the job provably still holds the lane. While held,
 *    no second request may leave: wired with two lanes, the turn's request
 *    would arrive inside the checkpoint window.
 * 2. **Wake before the tick.** Once the barrier releases, the turn's
 *    request must arrive promptly — well inside one beat of the first
 *    request. Remove the `onRelease` wiring and it only arrives at the
 *    next beat, ~30s after the tick that started the job, and the bound
 *    below goes red.
 */

describe('acceptance · D1 · una sola corsia del modello', () => {
  it(
    'un job scaduto e un turno waiting scaduto non chiamano mai il modello insieme',
    async () => {
      // Wire barrier holding the job's response: while it is shut the
      // job provably still holds the model lane, so a second request
      // inside the checkpoint can only mean two lanes ran at once.
      let releaseJob: () => void = () => {};
      const jobHeld = new Promise<void>((resolve) => {
        releaseJob = resolve;
      });
      const inst = await install({
        main: [
          // Consumed by the first `muffin run`, arming the wait.
          { tool: { name: 'wait', args: { seconds: 3600, why: 'aspetto qualcosa' } } },
          // Consumed by whichever of {job, resumed turn} the gateway reaches
          // first — the scheduler, per `Gateway.tick`'s own ordering. Held
          // at the barrier until the non-overlap checkpoint has run.
          { text: 'ecco il brief', waitUntil: jobHeld },
          // Consumed by the turn lane, woken by `onRelease` the moment
          // the job frees the lane — not one beat later (#1325).
          { text: 'ripreso dopo la corsia' },
        ],
      });
      try {
        // Arm a suspended turn — a real `waiting` row, the way B3 gets one.
        const armed = await inst.muffin([
          'run',
          '--session',
          'lane-race-1',
          '--timeout',
          String(HEADLESS_TURN_TIMEOUT_SECONDS),
          'controlla fra un’ora',
        ]);
        if (armed.code !== 6)
          throw new Error(`atteso exit 6 (sospeso), ricevuto ${armed.code}\n${armed.err}`);

        // Add a job — a real `jobs` row, the way B8 gets one.
        const added = await inst.muffin([
          'jobs',
          'add',
          '--cron',
          '0 8 * * *',
          '--channel',
          'cli',
          'manda il brief',
        ]);
        if (added.code !== 0) throw new Error(`jobs add: exit ${added.code}\n${added.err}`);

        // Force both into the past by hand — the only way to have either
        // already due through the real CLI (`jobs add` always computes a
        // future fire; a wait's `wake_at` is always in the future too).
        const dbPath = join(inst.home, 'muffin.db');
        const db = new DatabaseCtor(dbPath);
        let turnId: string;
        try {
          const job = db.prepare(`SELECT id FROM jobs LIMIT 1`).get() as { id: string } | undefined;
          if (!job) throw new Error('nessun job trovato dopo `jobs add`');
          db.prepare(`UPDATE jobs SET next_fire_at = ? WHERE id = ?`).run(
            new Date(Date.now() - 60_000).toISOString(),
            job.id,
          );

          const turn = db.prepare(`SELECT id FROM turns WHERE status = 'waiting'`).get() as
            | { id: string }
            | undefined;
          if (!turn) throw new Error('nessun turno waiting trovato dopo il wait');
          turnId = turn.id;
          db.prepare(`UPDATE turns SET wake_at = ? WHERE id = ?`).run(
            new Date(Date.now() - 60_000).toISOString(),
            turnId,
          );
        } finally {
          db.close();
        }

        // The baseline: the wait-arming `muffin run` above already made one
        // call, and `provider.main()` accumulates across every process this
        // `inst` spawns — the gateway's own contribution is what happens
        // *after* this point.
        const before = inst.provider.main().length;

        const gw = await inst.gateway();
        try {
          // At least one of {job, turn} has reached the model.
          await until(() => inst.provider.main().length - before >= 1, 15_000);

          // Non-overlap checkpoint. The job's response is still held at
          // the wire barrier, so it provably holds the lane: a second
          // request inside this window can only mean the turn lane ran
          // on its own token, concurrently. Generous window, since a
          // slow CI host is still well under one heartbeat.
          const first = inst.provider.main()[before];
          if (first === undefined) throw new Error('prima chiamata al modello sparita');
          try {
            await new Promise((r) => setTimeout(r, 2_000));
            const whileHeld = inst.provider.main().length - before;
            if (whileHeld !== 1) {
              throw new Error(
                `${whileHeld} chiamate al modello mentre il job teneva ancora la corsia — le due corsie hanno girato insieme, ` +
                  `non in sequenza (modelli chiamati: ${inst.provider
                    .main()
                    .slice(before)
                    .map((r) => r.transcript.slice(-40).replace(/\n/g, ' '))
                    .join(' | ')})`,
              );
            }
          } finally {
            // Released even on the red path, so gateway stop never
            // drains against a response this scenario is still holding.
            releaseJob();
          }

          // Wake before the tick (#1325): releasing the job frees the
          // lane, `onRelease` wakes the turn lane, and the deferred
          // turn's request leaves promptly — not at the next 30s beat.
          // The bound is against the first request's arrival: that
          // request left just after the tick that started the job, so
          // a turn deferred to the next beat would land ~30s after it.
          await until(() => inst.provider.main().length - before >= 2, 10_000);
          const second = inst.provider.main()[before + 1];
          if (second === undefined) throw new Error('seconda chiamata al modello sparita');
          if (second.at - first.at >= 20_000) {
            throw new Error(
              `il turno differito è partito ${second.at - first.at}ms dopo il job — ha aspettato il tick successivo, ` +
                `il wake onRelease non lo ha svegliato al rilascio della corsia`,
            );
          }

          /**
           * Il turno arriva in fondo, e la sua riga lo dice.
           *
           * Atteso invece che asserito subito, ed è una riparazione: la
           * chiamata al modello e la scrittura di `status = 'done'` sono due
           * momenti diversi — il loop chiama, riceve, chiude, e solo allora
           * `finish` tocca la riga. Asserire lo stato durevole nell'istante in
           * cui si osserva l'evento *a monte* è una gara fra due osservazioni,
           * e su un host carico la si perde: misurato il 07/09/2026 nel gate
           * (Linux bwrap run, suite in 747 s), dove questa riga ha
           * letto `running` mentre la seconda chiamata era appena partita.
           *
           * Ciò che la fetta afferma non cambia di una virgola: il conteggio
           * viene riasserito **dopo** l'attesa, quindi una terza chiamata
           * arrivata nel frattempo resta un rosso.
           */
          const db2 = new DatabaseCtor(dbPath, { readonly: true });
          try {
            const statoDelTurno = (): string =>
              (
                db2.prepare(`SELECT status FROM turns WHERE id = ?`).get(turnId) as {
                  status: string;
                }
              ).status;
            await until(() => statoDelTurno() === 'done', 20_000);
            expect(statoDelTurno()).toBe('done');
          } finally {
            db2.close();
          }

          // Never more than once each: two calls total, not two-plus-retries.
          expect(inst.provider.main().length - before).toBe(2);
        } finally {
          await gw.stop();
        }
      } finally {
        await inst.cleanup();
      }
    },
    headlessTestTimeoutMs(1),
  );
});
