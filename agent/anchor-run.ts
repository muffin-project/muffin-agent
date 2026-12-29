import { AnchorLane, AnchorStore } from '../core/scheduler/anchors.js';
import type { Deliver } from '../core/scheduler/scheduler.js';
import { retryDeferredInitiatives, runInitiative } from './initiative-run.js';
import type { Runtime } from './runtime.js';

/**
 * Wiring for temporal anchors (#1311), one function for gateway and REPL
 * like `makeCommitmentLane`. Inputs are read deterministically from the
 * compiled state (circadian sleep assertion) and the episode log (last
 * owner message) — no model, no polling beyond the scheduler tick that
 * already exists. The sleep anchor's consumer is consolidation: one
 * bounded pass on the existing lane/budget, recorded under the
 * `sleep_anchor` trigger. Wake/evening record occurrences; the morning
 * brief itself remains an owner-armed routine (never seeded silently).
 */
export function makeAnchorLane(runtime: Runtime, deliver?: Deliver): AnchorLane {
  const store = new AnchorStore(runtime.db);
  return new AnchorLane({
    store,
    inputs: (now) => {
      const assertions = runtime.memory.store.state.activeAssertions('host');
      const sleepAssertion = assertions
        .filter(
          (a) =>
            a.subject === 'owner' &&
            a.dimension === 'activity' &&
            a.value.label === 'sleeping' &&
            a.sourceKind === 'intuited' &&
            a.trustTier <= 1 &&
            a.validFrom !== null &&
            a.validTo !== null,
        )
        .sort((a, b) => String(b.validFrom).localeCompare(String(a.validFrom)))[0];
      const since = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
      const episodes = runtime.memory.store.state.recentUserEpisodes('host', since);
      const last = episodes.at(-1);
      return {
        now,
        timezone: runtime.quietHours.timezone,
        quietHours: runtime.quietHours,
        sleepWindow:
          sleepAssertion === undefined
            ? null
            : {
                start: new Date(sleepAssertion.validFrom as string),
                end: new Date(sleepAssertion.validTo as string),
              },
        lastOwnerMessageAt: last === undefined ? null : new Date(last.createdAt),
        // Wake observation is the FIRST morning message, not the last
        // one before the tick: hand the planner the day's instants.
        ownerMessageTimes: episodes.map((e) => new Date(e.createdAt)),
      };
    },
    onTick: (now) => retryDeferredInitiatives(runtime, deliver, now),
    onAnchor: (anchor) => {
      if (anchor.kind === 'sleep') {
        void runtime.consolidation.runNow('sleep_anchor').catch(() => {});
      } else {
        // #1329 wake/evening initiative: pull the armed brief or arm
        // one preparation; rails/diary inside, model judges in-turn.
        runInitiative(runtime, anchor, deliver);
      }
    },
  });
}
