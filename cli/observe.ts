import { parseArgs } from 'node:util';
import DatabaseCtor from 'better-sqlite3';
import type { LoopDeps } from '../agent/loop.js';
import type { Runtime } from '../agent/runtime.js';
import { BudgetEngine } from '../core/budget/budget.js';
import { type Config, ConfigError, loadConfig, paths } from '../core/config/config.js';
import { detectAbsences, formatP } from '../core/memory/absence.js';
import { MemoryStore } from '../core/memory/store.js';
import { loadSealedBudgets } from '../core/rot/budgets.js';
import { AnchorStore } from '../core/scheduler/anchors.js';
import { DecisionLog } from '../core/scheduler/decisions.js';
import { FireLog } from '../core/scheduler/firelog.js';
import { type Observation, observe, recordFired } from '../core/scheduler/observe.js';
import { decideProactive } from '../core/scheduler/proactivity.js';
import { type OwnerVerdict, RoutineJudgmentStore } from '../core/scheduler/routine-judgment.js';
import type { Deliver } from '../core/scheduler/scheduler.js';
import { SendLock } from '../core/scheduler/sendlock.js';
import {
  type GroupFeedbackVerdict,
  GroupInterventionStore,
} from '../core/surface/group-intervention.js';
import type { SurfaceRegistry } from '../core/surface/registry.js';
import { ModelLane } from '../core/turns/model-lane.js';
import { connectSurfaces } from './surface.js';

/**
 * `muffin observe` — the two-stage gate with the lights on.
 *
 * The default command runs the whole path — detect, dedup, gate — and speaks to
 * nobody. That is not a dry-run flag bolted onto a feature: the owner rejected
 * the old Muffin's proactivity from experience (ADR-0028), and the honest first
 * cut of a signal shaped like the thing they rejected is one they can look at
 * before it is allowed to talk. `--send` is the opt-in, per run, and it is the
 * only path that costs a model call or burns an anchor.
 *
 * The database is opened directly rather than through `buildRuntime`, like
 * `muffin jobs`: looking at what went quiet has no reason to need a provider or
 * an API key. The runtime is built only under `--send`, where stage 2 needs it.
 */

const TENANT = 'host';

export const OBSERVE_USAGE = `usage:
  muffin observe              cosa è diventato silenzioso, e cosa ne farebbe il gate
  muffin observe --send       compone e consegna quello che il gate consente
  muffin observe --decisions  cosa ha deciso il gate di recente, e perché
  muffin observe --metrics    routine con giudizio: wakes/giorno, accepted %,
                              falsi allarmi, costo/giorno, ancore (7 giorni)
  muffin observe --feedback accepted|false-alarm|should-have-told [--job <id>]
                              verdetto dell'owner sull'ultima occorrenza
  muffin observe --group-feedback too-much|should-have-spoken|move-right|move-wrong [--room <id>]
                              verdetto dell'owner sull'ultimo intervento di gruppo
`;

export type ObserveOverrides = {
  /** Turn deps for stage 2. Absent in production: they come from the runtime. */
  deps?: LoopDeps;
  deliver?: Deliver;
  now?: Date;
};

/** One durable evaluation, for the `--decisions` reader (see `decisions.ts`). */
function formatDecision(d: {
  decidedAt: Date;
  source: string;
  kind: string;
  anchor: string;
  tenant: string;
  tier: number;
  channel: string;
  effect: string;
  reason: string;
  untilAt?: Date;
}): string {
  const when = d.decidedAt.toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short' });
  const what =
    d.effect === 'allow'
      ? 'parlerebbe'
      : d.effect === 'skip'
        ? 'già detto'
        : d.effect === 'deny'
          ? `negato (${d.reason})`
          : `rimandato${d.untilAt ? ` a ${d.untilAt.toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short' })}` : ''} (${d.reason})`;
  return `${when} · ${d.source}/${d.kind} · ${what}\n    ancora ${d.anchor} · ${d.tenant} · tier ${d.tier} · ${d.channel}`;
}

/**
 * Delivery for a one-shot command, from the same registry the gateway uses.
 *
 * The rule this file runs on is that only a message that *reached* the owner
 * burns the anchor: the anchor carries `lastSeen`, which does not move while the
 * entity stays silent, so an occasion spent on a message nobody received is
 * spent forever. That rule was already right here — this file was the one
 * implementation of three that remembered to signal failure, by throwing. What
 * it could not do was *succeed* on a remote channel, because delivery was not
 * wired anywhere; on a home configured to nudge over Telegram, every run
 * reported "non inviato" no matter how healthy the surface was.
 *
 * Now the surfaces are built and asked, so a configured Telegram nudge actually
 * goes out — and one that cannot is a `{ delivered: false }` carrying the reason,
 * which `sendAllowed` turns into "non inviato", exit 1, anchor left open.
 *
 * Built lazily and closed after: `muffin observe` without `--send` must not open
 * a Telegram connection, and the surfaces it does open must not outlive the
 * command.
 */
function printDeliver(registry: SurfaceRegistry): Deliver {
  return async (channel, text) => {
    const outcome = await registry.deliver(channel, text);
    if (!outcome.delivered) {
      // Printed regardless: losing the message entirely would be a worse bug
      // than the one being reported, and the owner reading a terminal is the
      // surface of last resort by definition (L0-1).
      process.stderr.write(`\n[${channel}: non consegnato — ${outcome.why}]\n${text}\n`);
    }
    return outcome;
  };
}

/** The numbers, always: a nudge whose evidence is invisible is the old firehose. */
function evidence(obs: Observation): string {
  const a = obs.absence;
  return `${a.occasions} occasioni · arco ${a.spanDays}g · silenzio ${a.gapDays}g · p ${formatP(a.p)}`;
}

function verdict(obs: Observation, fires: FireLog, sent: Map<string, string>): string {
  const d = obs.decision;
  if (d.effect === 'skip') {
    const at = fires.get(obs.anchor)?.decidedAt;
    return `già detto${at ? ` il ${at.toLocaleDateString('it-IT')}` : ''}`;
  }
  if (d.effect === 'deny') return `negato (${d.reason})`;
  if (d.effect === 'defer') {
    const until = d.until.toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short' });
    return `rimandato a ${until} (${d.reason})`;
  }
  return sent.get(obs.anchor) ?? 'parlerebbe';
}

/** #1315 group intervention counters, from the ledger only. */
function groupMetricsLines(store: GroupInterventionStore): string[] {
  const g = store.metrics(7);
  const addressed = g.addressed.command + g.addressed.reply + g.addressed.mention;
  return [
    `gruppi, ultimi ${g.windowDays} giorni`,
    `indirizzati ${addressed} (comandi ${g.addressed.command}, reply ${g.addressed.reply}, menzioni ${g.addressed.mention}) · ignorati dal gate ${g.ignored}`,
    `verdetti: speak ${g.verdicts.speak} · silence ${g.verdicts.silence} · move-private ${g.verdicts.move_private} (${g.dmMovesPerDay.toFixed(2)} DM/giorno)`,
    `risposte in gruppo: mediana ${g.replyCharsMedian ?? 'n/d'} char · p90 ${g.replyCharsP90 ?? 'n/d'} char · cooldown ${g.cooldowns} · rate-cap ${g.rateCaps}`,
    `feedback owner: troppo ${g.feedback.too_much} · dovevi parlare ${g.feedback.should_have_spoken} · spostamento giusto ${g.feedback.move_right} · sbagliato ${g.feedback.move_wrong}`,
    ...g.rooms.map(
      (r) =>
        `  ${r.roomId}: speak ${r.speak} · silence ${r.silence} · move ${r.movePrivate} · ignorati ${r.ignored}`,
    ),
    ...store
      .listRecent(7)
      .map(
        (r) =>
          `  intervento ${r.roomId} ${r.addressKind} ${r.verdict} ${r.reason} dm=${r.dmStatus}${r.ownerVerdict ? ` verdetto=${r.ownerVerdict}` : ''}`,
      ),
  ];
}

export async function cmdObserve(
  home: string,
  argv: string[],
  over: ObserveOverrides = {},
): Promise<number> {
  let values: {
    send?: boolean;
    decisions?: boolean;
    metrics?: boolean;
    feedback?: string;
    job?: string;
    'group-feedback'?: string;
    room?: string;
  };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        send: { type: 'boolean' },
        decisions: { type: 'boolean' },
        metrics: { type: 'boolean' },
        feedback: { type: 'string' },
        job: { type: 'string' },
        'group-feedback': { type: 'string' },
        room: { type: 'string' },
      },
      allowPositionals: false,
    }));
  } catch {
    process.stderr.write(OBSERVE_USAGE);
    return 78;
  }
  if (values.send === true && values.decisions === true) {
    process.stderr.write('scegli: --send oppure --decisions, non entrambi.\n');
    return 78;
  }

  let config: Config;
  try {
    config = loadConfig(home);
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`${error.message}\n→ ${error.remedy}\n`);
      return 78;
    }
    throw error;
  }

  const db = new DatabaseCtor(paths(home).db);
  // House pattern (`cli/jobs.ts`, `agent/runtime.ts`): every caller sets it. It
  // is belt-and-braces rather than load-bearing — better-sqlite3 already applies
  // 5000ms to every connection, measured — and removing it is caught by nothing,
  // which is the honest reason it stays rather than a claim that it is needed.
  db.pragma('busy_timeout = 5000');
  let releaseLock: (() => void) | null = null;
  try {
    // Both constructors create their own tables. A home that has never run a
    // turn has no memory schema, and no home has ever had a fires table.
    new MemoryStore(db);
    const fires = new FireLog(db);
    // History beside dedup (see `core/scheduler/decisions.ts`): every gate
    // evaluation below is appended here, including the defers `FireLog` must
    // never record — same table the commitment lane writes, one history.
    const decisions = new DecisionLog(db);
    const judgment = new RoutineJudgmentStore(db);
    const groupJudgment = new GroupInterventionStore(db);
    if (values.feedback !== undefined) {
      const map: Record<string, OwnerVerdict> = {
        accepted: 'accepted',
        'false-alarm': 'false_alarm',
        false_alarm: 'false_alarm',
        'should-have-told': 'should_have_told',
        should_have_told: 'should_have_told',
      };
      const verdict = map[values.feedback];
      if (verdict === undefined) {
        process.stderr.write(OBSERVE_USAGE);
        return 78;
      }
      const row = judgment.recordFeedback(verdict, { jobId: values.job });
      if (row === null) {
        process.stdout.write('nessuna occorrenza routine compatibile: niente registrato.\n');
        return 1;
      }
      process.stdout.write(
        `feedback registrato: ${row.ownerVerdict} su routine ${row.jobId.slice(0, 8)} (${row.outcome}, ${row.scheduledFor})\n`,
      );
      return 0;
    }
    if (values['group-feedback'] !== undefined) {
      const map: Record<string, GroupFeedbackVerdict> = {
        'too-much': 'too_much',
        too_much: 'too_much',
        'should-have-spoken': 'should_have_spoken',
        should_have_spoken: 'should_have_spoken',
        'move-right': 'move_right',
        move_right: 'move_right',
        'move-wrong': 'move_wrong',
        move_wrong: 'move_wrong',
      };
      const verdict = map[values['group-feedback']];
      if (verdict === undefined) {
        process.stderr.write(OBSERVE_USAGE);
        return 78;
      }
      const row = groupJudgment.recordFeedback(verdict, { roomId: values.room });
      if (row === null) {
        process.stdout.write('nessun intervento di gruppo compatibile: niente registrato.\n');
        return 1;
      }
      process.stdout.write(
        `feedback registrato: ${row.ownerVerdict} su intervento ${row.verdict} in ${row.roomId} (${row.reason}, ${row.decidedAt})\n`,
      );
      return 0;
    }
    if (values.metrics === true) {
      const m = judgment.metrics(7);
      const anchors = new AnchorStore(db).listRecent(9);
      const pct =
        m.acceptedPct === null
          ? 'n/d (nessun verdetto)'
          : `${Math.round(m.acceptedPct * 100)}% (n=${m.verdicts})`;
      process.stdout.write(
        [
          `routine con giudizio, ultimi ${m.windowDays} giorni`,
          `wakes/giorno ${m.wakesPerDay.toFixed(2)} (${m.wakes} occorrenze: ${m.executed} eseguite, ${m.adapted} adattate, ${m.skipped} saltate)`,
          `accepted ${pct} · falsi allarmi ${m.falseAlarms} · dovevi dirmelo ${m.shouldHaveTold}`,
          `costo $${m.costPerDayUsd.toFixed(4)}/giorno`,
          `ancore: risveglio ${m.anchors.wake} · sera ${m.anchors.evening} · sonno ${m.anchors.sleep}`,
          ...anchors.map(
            (a) => `  ${a.kind} ${a.localDate} ${a.status} (${a.source}, ${a.scheduledFor})`,
          ),
          ...judgment
            .listRecent(7)
            .map(
              (d) =>
                `  deviazione ${d.jobId.slice(0, 8)} ${d.outcome} ${d.reasonCode} segnali=[${d.signalIds.join(',')}]${d.ownerVerdict ? ` verdetto=${d.ownerVerdict}` : ''}`,
            ),
          ...groupMetricsLines(groupJudgment),
        ].join('\n') + '\n',
      );
      return 0;
    }
    if (values.decisions === true) {
      const rows = decisions.list(20);
      if (rows.length === 0) {
        process.stdout.write('il gate non ha ancora deciso niente su questa home.\n');
        return 0;
      }
      process.stdout.write(
        `${rows.length} ultime decisioni del gate\n\n${rows.map(formatDecision).join('\n')}\n`,
      );
      return 0;
    }
    // One read of the sealed file for both rails this command needs: the spend
    // cap and the quiet window. They used to come from two places — the cap from
    // `config.json`, outside the seal, and the window from `rot/budgets.json` —
    // so the sentence "the same budget engine the kernel reads" below was true
    // of the object and false of the number inside it.
    const sealed = loadSealedBudgets(home);
    const budget = new BudgetEngine(db, sealed.caps);

    const now = over.now ?? new Date();

    // Scoped to --send: showing what is pending is this command's main use and
    // must work while a send is running. 75 is EX_TEMPFAIL — this run did not
    // fail, it lost a race and the same command will work in a moment; 78
    // (EX_CONFIG) above is why sysexits is the vocabulary here, not a bare 1.
    if (values.send) {
      const lock = new SendLock(db).acquire(now);
      if ('held' in lock) {
        process.stderr.write(`${lock.held}\n→ ${lock.remedy}\n`);
        return 75;
      }
      releaseLock = lock.release;
    }
    for (const note of sealed.notes) process.stderr.write(`! ${note}\n`);
    const quiet = sealed.quietHours;
    const channel = config.surfaces.default;

    const observations = observe({
      absences: () => detectAbsences(db, TENANT, now),
      decide: decideProactive,
      fires,
      decisions,
      // The tenant this command observes. Same constant the detector above
      // reads: the anchor, the evidence and the decision must agree on whose
      // silence this is, or cross-tenant dedup leaks back in.
      tenant: TENANT,
      // The same budget engine the kernel reads, not a second opinion about it.
      ctx: { now, quietHours: quiet, budgetExhausted: budget.exhausted() },
      channel,
    });

    if (observations.length === 0) {
      process.stdout.write('nessun silenzio sopra soglia.\n');
      return 0;
    }

    const sent = new Map<string, string>();
    let failures = 0;
    if (values.send) {
      failures = await sendAllowed(home, channel, observations, fires, now, sent, over);
    }

    const lines = observations.map(
      (o) =>
        `${o.absence.name} (${o.absence.kind}) — ${verdict(o, fires, sent)}\n` +
        `    ${evidence(o)}\n` +
        `    ancora ${o.anchor}`,
    );
    process.stdout.write(
      `${observations.length} sopra soglia · canale ${channel}\n\n${lines.join('\n')}\n`,
    );

    if (!values.send && observations.some((o) => o.decision.effect === 'allow')) {
      process.stderr.write(
        '\nniente è stato inviato. `muffin observe --send` per farlo parlare.\n',
      );
    }
    return failures > 0 ? 1 : 0;
  } finally {
    // Release before the close, not after: the lock is a row in this database,
    // so a release on a closed handle throws — and it throws from a `finally`,
    // which would replace whatever the command was actually returning.
    releaseLock?.();
    db.close();
  }
}

/**
 * Stage 2 and delivery, for the ones the gate allowed.
 *
 * The fire is recorded after the message is out, never before: a composition
 * that failed or a delivery that threw must leave the anchor available, or the
 * one run that broke would silence that entity forever.
 */
async function sendAllowed(
  home: string,
  channel: string,
  observations: Observation[],
  fires: FireLog,
  now: Date,
  sent: Map<string, string>,
  over: ObserveOverrides,
): Promise<number> {
  const allowed = observations.filter((o) => o.decision.effect === 'allow');
  if (allowed.length === 0) return 0;

  // Imported here, not at the top: `muffin observe` without --send must not pay
  // for the provider graph, and must work on a home with no API key.
  const { makeAbsenceComposer } = await import('../agent/observe-run.js');
  let runtime: Runtime | null = null;
  let stopSurfaces: ((budgetMs?: number) => Promise<void>) | null = null;
  let deps = over.deps;
  let deliver = over.deliver;
  if (!deps || !deliver) {
    const { buildRuntime } = await import('../agent/runtime.js');
    runtime = buildRuntime(home);
    deps = deps ?? runtime.deps;
    if (!deliver) {
      // The surfaces this home actually has, connected for the length of this
      // command. `--send` is the only path that reaches here, which is why a
      // plain `muffin observe` still opens no connection to anything.
      // Processo breve senza scheduler né turni eseguiti: la sua corsia non
      // si condivide con nessuno, ed è per questo che può costruirla qui.
      const surfaces = connectSurfaces(runtime, home, new ModelLane(), (text) =>
        process.stdout.write(`\n${text}\n`),
      );
      stopSurfaces = surfaces.stop;
      deliver = printDeliver(surfaces.registry);
    }
  }

  const compose = makeAbsenceComposer(deps, channel);
  let failures = 0;
  try {
    for (const obs of allowed) {
      try {
        const composed = await compose(obs.absence);
        const outcome = await deliver(channel, composed.text);
        if (!outcome.delivered) {
          // The anchor stays open. This is the whole rule of the file: an
          // occasion is spent only on a message that reached the owner, and
          // `lastSeen` does not move while the entity is silent — so a fire
          // recorded here would silence that entity for ever, on a delivery
          // that did not happen.
          failures += 1;
          sent.set(obs.anchor, `non inviato: ${outcome.why}`);
          continue;
        }
        // Both records happen here, after the delivery, and in this order: the
        // episode is what Muffin said, the fire is that it said it. A failed
        // delivery must leave neither behind.
        composed.record();
        recordFired(fires, obs, now);
        sent.set(obs.anchor, 'inviato');
      } catch (error) {
        failures += 1;
        sent.set(
          obs.anchor,
          `non inviato: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  } finally {
    // Surfaces before the runtime, the order every other caller uses: a
    // connector must stop polling before the database under it goes away —
    // and awaited, same reason `cli/gateway.ts`'s `close` awaits it.
    await stopSurfaces?.();
    runtime?.close();
  }
  return failures;
}
