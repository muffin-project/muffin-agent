import type { PermissionSnapshot } from '../../core/policy/types.js';
import { measureReply } from '../../core/surface/room.js';
import { ATTR, type SpanHandle } from '../../core/tracing/types.js';
import type {
  ContinuableClass,
  ContinuableReason,
  TurnOutcome,
  TurnRecord,
  TurnStore,
} from '../../core/turns/store.js';
import type { TodoItem } from '../../core/turns/todo.js';
import { encodeWaitFor, type WaitSpec } from '../../core/turns/wait.js';
import { durableGroupMessages } from '../group-intervention-settle.js';
import type { ContentBlock, Message } from '../providers/types.js';
import { isWorkQuestion, WORK_MESSAGE_TOOL_NAME } from '../tools/work-message.js';
import { resumeApprovedInvocations } from './approval-resume.js';
import { harnessMessage, toolMessage } from './message-origin.js';
import { harnessMessages, providerMessages } from './provider-checkpoint.js';
import type { TurnRun } from './run-state.js';
import { runTool } from './tool-call.js';
import {
  ApprovalRequired,
  type LoopDeps,
  type RegisteredTool,
  type ToolContext,
  type TurnInput,
  type TurnResult,
} from './types.js';

/**
 * The five durable choke points of a turn, and the row they all write.
 *
 * `checkpoint`, `suspendHere`, `reconcile`, `closeRecord`/`announceEnd`/`finish`
 * and `closeRow` were nested inside `guidaIlTurno`, held together by its
 * closure. A closure does not cross a module boundary, so the alternative to
 * this file is a signature that takes `deps`, `record`, `run`, `snapshot`,
 * `turn`, `input` and four more, one call at a time — and that is exactly the
 * place where `run.iterations` is passed where `run.toolCallsMade` was meant
 * and nothing turns red.
 *
 * So the closure becomes one value. `TurnScope` is *the same set of bindings*
 * the nested functions read before, named once and passed by reference: the
 * mutable half of it is `run` (`agent/loop/run-state.ts`), which is the object
 * slice 6 built for precisely this hand-off.
 *
 * What did **not** change, and is what this file is judged on:
 *
 *  - **The EFFECT WAL and `reconcile`'s three states** (§4 inv. 6). `reconcile`
 *    still reads the recorded outcome first (replay, tier included), then the
 *    uncertain intent (`rerunnable` decides, and only it), then falls through to
 *    `runTool` — which re-writes the intent row, so the kernel rules again.
 *  - **The provider snapshot is optional; the durability substrate is not.**
 *    A failed checkpoint is recorded on the live run so no later tool starts.
 *    The current model round may finish text-only; a fenced `changes === 0`
 *    means this process lost its claim and stops immediately.
 *  - **`suspendHere` never swallows a failed `suspend`.** The steer corrections
 *    it drained are handed back to the funnel (`recupero.push`) before it falls
 *    through to `finish`, because the drain is destructive and the row nobody
 *    wrote would have eaten them.
 *  - **Owner-visible text byte-identical** (§4 inv. 9).
 *
 * One shape change, and it removes a hazard rather than adding one: `finish`
 * took `span`, `iters` and `used` as parameters, and all thirteen call sites
 * passed `turn`, `run.iterations` and `run.usage` — the three values already on
 * the scope. They are read from it now, so there is no longer a way to hand
 * `finish` a counter that disagrees with the row it is about to write.
 */
export type TurnScope = {
  readonly deps: LoopDeps;
  readonly record: TurnRecord;
  /** Until this callback acquires a claim, a prepared note remains in memory. */
  readonly admitContinuation?:
    | ((patch: Parameters<TurnStore['checkpoint']>[1], authorize: () => void) => boolean)
    | undefined;
  /** The turn's span. `finish` ends it; nothing else here does. */
  readonly turn: SpanHandle;
  readonly input: TurnInput;
  /** Everything that changes during the turn. See `agent/loop/run-state.ts`. */
  readonly run: TurnRun;
  readonly snapshot: PermissionSnapshot;
  /**
   * `/steer` corrections that already left the connector's door and found no
   * row to land on — `suspendHere` pushes here when its own write fails, and
   * `drive` is the one that renders them. See `drive` in `agent/loop.ts`.
   */
  readonly recupero: string[];
  /** What this turn was shown; `reconcile` re-runs tool calls through it. */
  readonly exposed: RegisteredTool[];
  readonly toolContext: ToolContext;
  /**
   * The sensitive-resource echo collector. A repaired call reads a resource
   * exactly like a fresh one does, so a repair must feed the same sink.
   */
  readonly noteSensitiveResourceEcho: (
    call: { name: string; args: unknown },
    outcome: ContentBlock,
  ) => void;
};

/**
 * The turn's state, saved at a point where nothing is in flight.
 *
 * A failed provider snapshot does not make the current model response
 * impossible, so that round may finish. It does mean the turn's durability
 * substrate is unavailable: the run latches the failure and later tools are
 * refused before handlers start. The trace records the cause. A text-only
 * answer remains possible; further effects do not.
 *
 * A **fenced-out write** (P19) is a different fact and is not swallowed: it
 * means another process's claim is on this row now, not that the write
 * merely failed. Returns `false`, and every caller checks it — a checkpoint
 * that could not land is the caller's cue to stop the turn without any
 * further effect, not to keep iterating against a row it no longer owns.
 */
export function checkpoint(scope: TurnScope): boolean {
  const { deps, record, run, snapshot, turn } = scope;
  if (scope.admitContinuation !== undefined && record.claimToken === null) return true;
  try {
    return deps.turns.checkpoint(
      record.id,
      {
        messages: durableGroupMessages(record, run.messages),
        taint: snapshot.currentTaint(),
        counters: run.counters(),
      },
      record.claimToken,
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    run.durabilityFailure ??= reason;
    turn.setAttributes({ 'muffin.turn.record_error': reason });
    return true;
  }
}

/**
 * The turn releases the runtime. **Not** an ending — see `TurnStopped`.
 *
 * The write is a single statement (`TurnStore.suspend`) for ADR-0035's
 * reason, restated on this table: one write advances the state, so a second
 * writer added later cannot move a turn past a suspension nobody recorded.
 * A failure here is the one case that must **not** be swallowed the way a
 * checkpoint is: if the row did not become `waiting`, nothing will ever wake
 * it, and returning `suspended` would be a promise made to a caller that
 * cannot be kept. So it falls back to finishing the turn and saying so.
 */
export function suspendHere(scope: TurnScope, spec: WaitSpec): TurnResult {
  const { deps, input, record, recupero, run, snapshot, turn } = scope;
  /**
   * `/steer` pendente al momento della sospensione (ADR-0054 §2,
   * emendamento 03/09b).
   *
   * Un turno sospeso **non è finito**: ha rilasciato il runtime e gli è
   * dovuto un risveglio. Quindi la correzione non va nella sessione per il
   * turno *dopo* — va consegnata a **questo** turno quando si sveglia, che è
   * letteralmente «il prossimo confine di giro» che la conferma promette.
   *
   * La strada è la riga: `suspend` persiste `messages`, e un turno ripreso
   * riparte dal checkpoint del provider. Perciò la correzione entra
   * nell'array che sta per essere scritto, e la prima chiamata al modello
   * del risveglio la vede.
   *
   * Drenato **qui** e non in cima al giro perché la barriera si onora prima
   * di quel drain, nello stesso giro: una correzione arrivata durante il
   * giro N veniva saltata quando il turno si sospendeva in cima al giro N+1,
   * e `suspendHere` — a differenza di `finish` — non svuotava mai la porta.
   * Il `finally` del connettore cancella la voce `vivi` (con il suo array di
   * correzioni) appena `runTurn` torna: nessuno dei due casi promessi
   * all'owner avveniva, e la correzione spariva.
   *
   * `messages` non viene mutato: il ramo che fallisce la scrittura non deve
   * proseguire con una correzione che non è su nessuna riga, e su quello che
   * riesce si torna subito.
   */
  const correzioniPendenti = input.steer?.() ?? [];
  const conCorrezioni: Message[] =
    correzioniPendenti.length === 0
      ? run.messages
      : [
          ...run.messages,
          ...correzioniPendenti.map(
            (testo): Message => ({ role: 'user', content: [{ type: 'text', text: testo }] }),
          ),
        ];

  const wrote = (() => {
    try {
      return deps.turns.suspend(
        record.id,
        {
          messages: durableGroupMessages(record, conCorrezioni),
          taint: snapshot.currentTaint(),
          counters: run.counters(),
          wakeAt: spec.wakeAt,
          waitFor: spec.waitFor === null ? null : encodeWaitFor(spec.waitFor),
        },
        record.claimToken,
      );
    } catch (error) {
      turn.setAttributes({
        'muffin.turn.record_error': error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  })();

  if (!wrote) {
    // Covers two different facts with one fallback, and that is deliberate:
    // a genuine write failure (the pre-existing case) and a fenced-out write
    // — the claim is gone (P19) — both mean "the wait cannot be honoured",
    // and `finish` below independently re-checks its own fencing. If the
    // claim really is gone, `finish`'s own write fails too and it returns
    // the honest lost-claim result instead of this text — so the message
    // here only ever reaches an owner when the *first* case is what happened.
    //
    // Le correzioni drenate qui sopra sono già uscite dall'array del
    // connettore — il drain è distruttivo — e sono finite in un `messages`
    // che nessuno ha scritto: l'imbuto (`drive`) troverebbe la porta vuota e
    // la correzione svanirebbe proprio dove il codice sta già ammettendo di
    // aver fallito. Rese all'imbuto invece di scritte qui: è l'unico punto
    // che parla alla conversazione, ed è lo stesso che sa dirlo all'owner
    // nel testo del turno se **quella** scrittura fallisce a sua volta.
    recupero.push(...correzioniPendenti);
    return finish(
      scope,
      'error',
      'Volevo sospendermi e aspettare, ma non sono riuscito a salvare lo stato del turno: ' +
        'se aspettassi comunque non mi sveglierebbe nessuno. Mi fermo qui e te lo dico.',
    );
  }

  turn.setAttributes({
    [ATTR.stopReason]: 'suspended',
    [ATTR.turnIteration]: run.iterations,
    'muffin.turn.wake_at': spec.wakeAt,
    ...(spec.waitFor === null
      ? {}
      : {
          'muffin.turn.wait_for':
            spec.waitFor.kind === 'owner_reply'
              ? `owner_reply:${spec.waitFor.id}`
              : encodeWaitFor(spec.waitFor),
        }),
  });
  turn.end({ status: 'ok' });
  // No `announceEnd`: the memory lane is told when a turn *ends*, and this
  // one has not. Waking the consolidator here would mean extracting from a
  // half-finished conversation every time the agent decided to wait.
  return {
    text: '',
    iterations: run.iterations,
    traceId: turn.traceId,
    turnId: record.id,
    stopped: 'suspended',
    // Reported even with no text, and it is the same value that just went to
    // disk. A suspended turn has climbed as far as it has climbed, and a
    // caller deriving anything from it — a presence line, a log entry — is
    // owed the tier of what was in its context, not a `0` standing in for
    // "nothing was said yet".
    taint: snapshot.currentTaint(),
    usage: run.usage,
    suspendedUntil: spec,
  };
}

/**
 * Repair a transcript a crash left mid-batch, using the two-phase tool record.
 *
 * The tail test is exact rather than heuristic: the loop pushes the results
 * of a batch as **one** user message after the whole batch, so a transcript
 * whose last message is an assistant turn carrying `tool_use` blocks is
 * precisely a batch that was never answered. There is no partial results
 * message to disambiguate.
 *
 * Three states, from the pair of rows, and the third is the one that only
 * exists because the intent row does (`ADR-0042`):
 *
 *  - **done** — an outcome was recorded. Replay it. This is Temporal's
 *    property in our own words: during replay the recorded result is reused,
 *    not recomputed. Its tier is replayed too, or a turn that had read the
 *    web would come back believing it had not.
 *  - **maybe done** — an intent row, no outcome. `rerunnable` decides, and
 *    nothing else may: `reversible` answers a different question (`fs.write`
 *    is `undoable` and perfectly safe to repeat; a message is neither).
 *    Where it says no, the turn resumes **declaring** that the call may have
 *    landed — never pretending it did not, and never claiming it did.
 *  - **not started** — neither row. Run it, through the same kernel path as
 *    any other call, because the permission matrix may have tightened while
 *    the turn was dead and a resume should inherit that.
 *
 * Returns `null` to continue normally, or a `TurnResult` when its own final
 * checkpoint discovers the claim is gone (P19): the repair above may itself
 * have run tool calls with real effects, so by the time that is discovered
 * there is nothing left to do but stop and say so, exactly like the
 * checkpoints in the main loop.
 */
export async function reconcile(scope: TurnScope): Promise<TurnResult | null> {
  const {
    deps,
    exposed,
    input,
    noteSensitiveResourceEcho,
    record,
    run,
    snapshot,
    toolContext,
    turn,
  } = scope;
  const approved = await resumeApprovedInvocations(scope);
  const last = run.messages[run.messages.length - 1];
  if (last === undefined || last.role !== 'assistant') return null;
  const pending = last.content.filter(
    (b): b is Extract<ContentBlock, { type: 'tool_use' }> => b.type === 'tool_use',
  );
  if (pending.length === 0) return null;

  const recorded = deps.turns.recordedOutcomes(record.id);
  const uncertain = new Map(deps.turns.uncertainCalls(record.id).map((c) => [c.callId, c]));
  const repaired: ContentBlock[] = [];
  turn.setAttributes({ 'muffin.turn.reconciled': pending.length });

  for (const [index, block] of pending.entries()) {
    const approvedResult = approved.get(block.id);
    if (approvedResult !== undefined) {
      repaired.push(approvedResult);
      continue;
    }
    const done = recorded.get(block.id);
    if (done !== undefined) {
      // A recorded tool result with an unanswered tool_use is not a committed
      // owner wait: suspend writes both the result transcript and the barrier.
      // This process died between them. Never publish or claim that it waited.
      const interruptedQuestion =
        !done.isError && block.name === WORK_MESSAGE_TOOL_NAME && isWorkQuestion(block.input);
      // The taint the recorded result carried has to come back with it: this
      // is the same "the two facts must not land apart" the outcome write
      // enforces in a transaction.
      if (done.tier !== null)
        snapshot.raiseTaint(done.tier, 'un risultato ripreso dal record di questo turno');
      repaired.push({
        type: 'tool_result',
        toolCallId: block.id,
        content: interruptedQuestion
          ? 'The turn was interrupted before it could wait. The question was not sent. Continue without waiting.'
          : done.content,
        ...(done.isError || interruptedQuestion ? { isError: true } : {}),
      });
      continue;
    }

    const open = uncertain.get(block.id);
    if (open !== undefined && !open.rerunnable) {
      repaired.push({
        type: 'tool_result',
        toolCallId: block.id,
        content:
          `Questa chiamata a ${block.name} era partita quando il processo è morto, e non è dichiarata ` +
          `ri-eseguibile: **non è possibile sapere se ha avuto effetto**. Non l'ho rifatta. ` +
          `Verifica lo stato prima di riprovarla, e dillo a chi ti ha chiesto la cosa.`,
        isError: true,
      });
      continue;
    }

    // #1315: the durable projection withheld this call's arguments
    // before any verdict existed. Executing {} would be a different
    // call wearing this call's id — declare it not re-run and let
    // the model re-issue it with args it can still see in context.
    // (A recorded outcome or a non-rerunnable uncertain intent
    // above already took their honest doors.)
    if (block.groupRedacted === true) {
      repaired.push({
        type: 'tool_result',
        toolCallId: block.id,
        content:
          `Questa chiamata a ${block.name} non è stata rieseguita alla ripresa: ` +
          `i suoi argomenti non sono stati conservati nel checkpoint di un turno di gruppo ` +
          `prima del verdetto. Se serve ancora, riformulala.`,
        isError: true,
      });
      continue;
    }

    // Either re-runnable and uncertain, or never started at all. Both go
    // through `runTool`, so the kernel rules on them again and the intent row
    // is written again — `ON CONFLICT DO NOTHING` absorbs the second write.
    try {
      const call = { id: block.id, name: block.name, args: block.input };
      const outcome = await runTool(deps, snapshot, turn, call, input, exposed, toolContext, {
        record,
        run,
        size: pending.length,
        index,
      });
      repaired.push(outcome);
      noteSensitiveResourceEcho(call, outcome);
    } catch (error) {
      // An `ask` that cannot be asked on this surface is not a reason to
      // abandon a repair half-done: the block gets an honest result and the
      // turn continues to the normal `ask` handling on its next call.
      repaired.push({
        type: 'tool_result',
        toolCallId: block.id,
        content:
          error instanceof ApprovalRequired
            ? `Ripresa: ${block.name} vuole un'approvazione che qui non posso chiedere.`
            : error instanceof Error
              ? error.message
              : String(error),
        isError: true,
      });
    }
  }

  // Repaired evidence, same provenance as a fresh result: the blocks below
  // are `tool_result`s the transcript owes the next provider call, not words
  // anyone spoke.
  run.messages.push(toolMessage(repaired));
  // Keep the recovered question's transcript and barrier in one fenced write,
  // just like a fresh question. Do not checkpoint the result before the wait.
  if (run.barrier?.waitFor?.kind === 'owner_reply') return suspendHere(scope, run.barrier);
  return checkpoint(scope) ? null : finish(scope, 'error', '');
}

/**
 * The single write that ends the row. Same exception-swallow, same reason,
 * one caveat — and, since P19, a second return path that is not swallowed.
 *
 * Returns whether the write actually landed. `false` means fenced out: the
 * claim on this row belongs to someone else now, and `finish` (below) turns
 * that into the honest lost-claim result instead of returning a `TurnResult`
 * that claims an outcome this row does not, in fact, record.
 */
/**
 * #742 — il turno è finito: le domande rimaste aperte si ritirano.
 *
 * Un turno può chiudersi mentre una domanda è ancora aperta (la scadenza lo
 * sveglia e il modello prosegue). Senza questa chiusura la riga resta
 * `decision IS NULL` per sempre, `open` la vede ancora — e la guardia di
 * ripresa #741 ri-sospenderebbe su una domanda di un turno che non esiste più
 * — e un tocco tardivo decide un'approvazione per un turno finito: il pattern
 * delle righe orfane del 2026-09-14.
 *
 * Chiamata solo dopo una scrittura terminale riuscita: se il claim è perso la
 * riga non è terminale, e il processo che la possiede davvero è quello che
 * deve ritirare le sue domande. Una scrittura di cortesia non può far fallire
 * la fine del turno.
 */
function withdrawApprovals(deps: LoopDeps, record: TurnRecord, at: Date): void {
  try {
    deps.approvals?.withdrawForTurn(record.id, at);
  } catch {
    /* la fine del turno è già scritta; il registro non può disdirla */
  }
}

export function closeRecord(scope: TurnScope, outcome: TurnOutcome): boolean {
  const { deps, record, run, snapshot, turn } = scope;
  if (scope.admitContinuation !== undefined && record.claimToken === null) return true;
  try {
    // P0-B: no lease audit arguments — the store derives the close (started
    // lease? harness split? transport spent? lifetime fold?) inside the same
    // transaction from the row plus these exact counters. Callers cannot
    // supply a competing version.
    const scritto = deps.turns.finish(
      record.id,
      {
        outcome,
        messages: durableGroupMessages(record, run.messages),
        harnessMessages: harnessMessages(run.messages),
        taint: snapshot.currentTaint(),
        counters: run.counters(),
      },
      record.claimToken,
    );
    if (scritto) withdrawApprovals(deps, record, (deps.now ?? (() => new Date()))());
    return scritto;
  } catch (error) {
    // The caveat: unlike a checkpoint, nothing comes after this one. The row
    // stays `running` and the next boot reclaims it as interrupted — a turn
    // that answered, reported as "we cannot say". That is the safe direction
    // of the two, and it is not silent: the attribute below is the trace's
    // record that the outcome could not be written. An exception is treated
    // as "could not write" (the pre-existing behaviour, `true`), never as
    // "lost the claim" — those are different facts and only the second one
    // is what a fenced `changes === 0` means.
    turn.setAttributes({
      'muffin.turn.record_error': error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

/**
 * Tells the background lane a turn is over, and refuses to let it matter.
 *
 * Swallowed rather than propagated: this hook exists to start work *after*
 * the answer, and a background lane that can turn a good turn into an
 * exception would be a worse bug than the one it fixes. There is nothing for
 * the owner to do about it either, which is the test for whether an error
 * belongs on their screen.
 */
export function announceEnd(scope: TurnScope, stopped: TurnOutcome): void {
  const { deps, input } = scope;
  try {
    deps.onTurnEnd?.({ tenant: input.tenant, principal: input.principal, stopped });
  } catch {
    /* a lane that runs after the reply may not take the reply down with it */
  }
}

/**
 * The single sentence for a yielded lease (P0-B) — the one owner-visible
 * diagnostic for every continuable ending, built here and nowhere else.
 *
 * States observable facts only: the failure class, what the ended lease had
 * completed, that the work is preserved under the turn id, and the one
 * instruction that mints the next lease. It promises resumption because
 * `releaseContinuable` below only returns this text when the release write
 * actually landed.
 */
function continuableText(
  scope: TurnScope,
  failureClass: ContinuableClass,
  attempts: number,
  extra?: { openRows?: TodoItem[] },
): string {
  // Turno, non lease: `run.toolCallsMade` è azzerato a ogni grant esplicito
  // (`buildFreshCounters`), mentre `lifetime` piega le lease chiuse — senza
  // sovrapposizioni, il fold avviene solo al release. Misurato il 30/09/2026:
  // dopo un'ora e 17 call la lease 1 diceva «nessuna tool call», e la frase
  // mentiva sul lavoro fatto.
  const done = scope.record.lifetime.toolCallsMade + scope.run.toolCallsMade;
  const completed =
    done > 0 ? `${done} tool call completate` : 'nessuna tool call ancora completata';
  // #615: a `truncated` release after partial-text continuations already holds
  // the accepted prefix durably in the transcript. Saying "senza produrre
  // contenuto" there would be false — the prefix is saved, continuable, and
  // must never read as a complete answer. Counted structurally: only explicit
  // `partial`-origin chunks, never history or tool calls.
  const truncatedPrefixChars = (() => {
    if (failureClass !== 'truncated') return 0;
    let out = 0;
    for (const m of scope.run.messages) {
      if (m.origin !== 'partial') continue;
      for (const b of m.content) {
        if (b.type === 'text') out += b.text.length;
      }
    }
    return out;
  })();
  const cause = ((): string => {
    switch (failureClass) {
      case 'provider_empty':
        return 'il provider ha restituito risposte vuote (nessun testo, nessuna tool call, nessun token, nessuna attività)';
      case 'truncated':
        return truncatedPrefixChars > 0
          ? `il modello ha esaurito il limite di output con testo parziale salvato (${truncatedPrefixChars} caratteri, da continuare — non una risposta completa)`
          : 'il modello ha esaurito il limite di output senza produrre contenuto';
      case 'provider_transport':
        return 'il provider non ha completato le richieste (errori di trasporto)';
      case 'model_stall':
        return 'il provider ha smesso di inviare dati a metà risposta';
      case 'model_deadline':
      case 'turn_deadline':
        return 'il turno ha esaurito il suo limite di tempo';
      case 'active_model_budget':
        return 'il turno ha esaurito il budget di attività del modello';
      case 'activity_budget':
        return 'l’attività ha esaurito il budget complessivo di richieste ai modelli o esecuzioni dei tool';
      case 'recovery_exhausted':
        return 'il modello non ha prodotto una risposta utilizzabile dopo la cascata di recupero';
      case 'plan_open': {
        // Named rows, not a rule sentence: the owner reads which granted work
        // is still open; the gate that refused the settle lives in
        // `agent/loop/completion-gate.ts`, not in prose.
        const nomi = (extra?.openRows ?? []).slice(0, 3).map((r) => `«${r.text.slice(0, 80)}»`);
        const altri = (extra?.openRows ?? []).length - nomi.length;
        return (
          `questo turno riprendeva un lavoro i cui passi sono ancora aperti (${nomi.join(', ')}` +
          `${altri > 0 ? ` e altri ${altri}` : ''}): chiuderli con \`todo set\`, o riprenderli — non considerarli finiti`
        );
      }
    }
  })();
  return (
    `Mi sono fermato qui (${cause})${attempts > 0 ? ` dopo ${attempts} ${attempts === 1 ? 'tentativo' : 'tentativi'}` : ''}. ` +
    `Il lavoro fatto fin qui è salvato nel turno ${scope.record.id.slice(0, 12)} (${completed}); ` +
    `scrivi "riprendi" per continuarlo.`
  );
}

/**
 * Lease classes that mean "the provider was too slow", as opposed to a wall,
 * a transport error or an empty response. `active_model_budget` counts: under
 * default budgets a slow call dies at 120s of active model time, never
 * reaching any higher per-call ceiling — excluding it is what made the
 * breaker dead code for exactly its target rows. `turn_deadline` is excluded
 * deliberately: the wall is per-lease fresh, and the 120s active budget fires
 * first, so a zero-progress wall death is unreachable under defaults; if it
 * ever arrives it carries its own attempts evidence. Rate limits, crashes and
 * empty responses never extend the streak: they may clear on retry, a
 * provider that cannot answer 56k resumed tokens in time will not answer
 * them in the next lease either.
 */
const DEAD_LEASE_CLASSES: readonly ContinuableClass[] = [
  'model_deadline',
  'model_stall',
  'active_model_budget',
];

/**
 * Consecutive dead leases behind the release being written, counted from the
 * durable lease audit — never from the row's previous reason, which the grant
 * clears (so a reason-carried count could never exceed 1 in production).
 *
 * Walks closed leases newest-first: only `model_deadline`, `model_stall` and
 * `active_model_budget` extend the streak, and any lease with tool calls
 * (progress happened, however slowly) ends it. The dying lease counts iff it
 * is itself dead-classed with zero calls this lease. Transport errors, rate
 * limits, empty responses and wall deaths never extend it: they may clear on
 * retry, and the 120s active budget fires before any wall under defaults.
 * (`turn_deadline` exclusion, reasoned: per-lease fresh wall + active binding
 * first = zero-progress wall death unreachable on defaults.)
 */
export function deadStreakForRelease(
  turns: Pick<TurnStore, 'leasesFor'>,
  turnId: string,
  failureClass: ContinuableClass,
  currentLeaseToolCalls: number,
): number {
  if (!DEAD_LEASE_CLASSES.includes(failureClass)) return 0;
  if (currentLeaseToolCalls > 0) return 0;
  let streak = 1;
  const closed = turns
    .leasesFor(turnId)
    .filter((lease) => lease.endedAt !== null)
    .sort((a, b) => b.leaseIndex - a.leaseIndex);
  for (const lease of closed) {
    if (lease.outcome === null || !DEAD_LEASE_CLASSES.includes(lease.outcome as ContinuableClass))
      break;
    if ((lease.counters?.toolCallsMade ?? 0) > 0) break;
    streak += 1;
  }
  return streak;
}

function deadStreakUpdate(
  turns: Pick<TurnStore, 'leasesFor'>,
  turnId: string,
  failureClass: ContinuableClass,
  currentLeaseToolCalls: number,
): { deadStreak?: number } {
  const streak = deadStreakForRelease(turns, turnId, failureClass, currentLeaseToolCalls);
  return streak > 0 ? { deadStreak: streak } : {};
}

/**
 * End the execution lease, keep the work (P0-B).
 *
 * The counterpart to `finish` for recoverable endings: releases the row as
 * `continuable` with a typed reason instead of closing it as `done`, and
 * returns the diagnostic that tells the owner exactly that. Like
 * `suspendHere` — and unlike `finish` — it does NOT `announceEnd`: the
 * memory lane is told when a turn ends, and this one has not.
 *
 * A fenced-out write takes the same honest road as `finish`'s: the claim is
 * gone, so neither the text nor the state may be returned as this turn's.
 */
export function releaseContinuable(
  scope: TurnScope,
  failureClass: ContinuableClass,
  attempts: number,
  extra?: { openRows?: TodoItem[] },
): TurnResult {
  const { deps, record, run, snapshot, turn: span } = scope;
  // Stesso totale della diagnostica qui sotto: la ragione durevole deve dire
  // quello che l'owner legge, altrimenti `describeCandidate` («17 tool call
  // completate» vs «nessuna») mente nella domanda di disambiguazione.
  const completedToolCalls = record.lifetime.toolCallsMade + run.toolCallsMade;
  const reason: ContinuableReason = {
    class: failureClass,
    lease: record.leaseIndex,
    ...(attempts > 0 ? { attempts } : {}),
    ...deadStreakUpdate(deps.turns, record.id, failureClass, run.toolCallsMade),
    ...(run.providerFailureRequestIds.length > 0
      ? { requestIds: [...run.providerFailureRequestIds] }
      : {}),
    ...(extra?.openRows !== undefined ? { openSteps: extra.openRows.length } : {}),
    completed: { toolCalls: completedToolCalls },
    at: new Date().toISOString(),
  };
  span.setAttributes({
    [ATTR.stopReason]: 'continuable',
    [ATTR.turnIteration]: run.iterations,
    'muffin.turn.stop_reason': failureClass,
    'muffin.turn.lease': record.leaseIndex,
  });
  const text = continuableText(scope, failureClass, attempts, extra);
  const written =
    (scope.admitContinuation !== undefined && record.claimToken === null) ||
    deps.turns.releaseContinuable(
      record.id,
      {
        messages: durableGroupMessages(record, run.messages),
        harnessMessages: harnessMessages(run.messages),
        taint: snapshot.currentTaint(),
        counters: run.counters(),
        reason,
      },
      record.claimToken,
    );
  if (!written) {
    span.setAttributes({ 'muffin.turn.lost_claim': true });
    span.end({ status: 'error' });
    return {
      text: '',
      iterations: run.iterations,
      traceId: span.traceId,
      turnId: record.id,
      stopped: 'error',
      taint: snapshot.currentTaint(),
      usage: run.usage,
    };
  }
  span.end({ status: 'ok' });
  return {
    text,
    iterations: run.iterations,
    traceId: span.traceId,
    turnId: record.id,
    stopped: 'continuable',
    reason: failureClass,
    taint: snapshot.currentTaint(),
    usage: run.usage,
  };
}

export function finish(
  scope: TurnScope,
  stopped: TurnOutcome,
  text: string,
  reason?: string,
): TurnResult {
  const { record, run, snapshot, turn: span } = scope;
  // Anti-wall measurement (#1308): counted on the counters/receipt,
  // never truncated. Messages = ceil(chars / surface message cap) is
  // delivery's fact; here one final text is one reply, split count is
  // derived from the room's hard budget only as overHard evidence.
  if (scope.input.room !== undefined) {
    run.replyMeasure = measureReply(scope.input.room, text);
    span.setAttributes({
      'muffin.reply.room': run.replyMeasure.roomId,
      'muffin.reply.chars': run.replyMeasure.chars,
      'muffin.reply.over_soft': run.replyMeasure.overSoft,
      'muffin.reply.over_hard': run.replyMeasure.overHard,
    });
  }
  span.setAttributes({ [ATTR.stopReason]: stopped, [ATTR.turnIteration]: run.iterations });
  if (reason !== undefined) span.setAttributes({ 'muffin.turn.stop_reason': reason });
  // Nessun drain di `/steer` qui, ed è la differenza fra questa versione e
  // le tre riparazioni site-specific che l'hanno preceduta. `finish` era uno
  // dei siti che svuotavano la porta da sé, e il rethrow del provider non
  // passa mai da qui: l'unica svuotata adesso è quella dell'imbuto
  // (`drive`), che vede **tutte** le strade — questa compresa, perché ogni
  // `return finish(...)` in questo file torna attraverso di lì. Vedi
  // ADR-0054 §2, emendamento 03/09c.
  // Before the span ends and before the hook fires: the row is the durable
  // half, and a background lane must never be able to run while the record
  // still says a live process is executing this turn.
  const written = closeRecord(scope, stopped);
  if (!written) {
    // The claim is gone (P19): every caller of `finish` above already
    // detected this from its *own* fenced write (a checkpoint, a suspend
    // that fell back here) or is discovering it only now, right at the end.
    // Either way the row does not, in fact, say what `stopped`/`text` claim
    // — some other process's write is what is really on it — so neither may
    // be returned. No `announceEnd`: the process that now owns this row is
    // the one whose job it is to say the turn ended, not this one.
    span.setAttributes({ 'muffin.turn.lost_claim': true });
    span.end({ status: 'error' });
    return {
      text: '',
      iterations: run.iterations,
      traceId: span.traceId,
      turnId: record.id,
      stopped: 'error',
      taint: snapshot.currentTaint(),
      usage: run.usage,
    };
  }
  span.end({ status: stopped === 'error' ? 'error' : 'ok' });
  // Last thing before the return, so the span is closed and the result is
  // built: the hook is not allowed to see a half-finished turn, and it is not
  // allowed to delay this return.
  announceEnd(scope, stopped);
  return {
    text,
    iterations: run.iterations,
    traceId: span.traceId,
    // `record.id`, not `span.traceId`. On a fresh turn the two are the same
    // value by construction; on a **resumed** one the span is a child of a
    // remote parent and its own trace id would name the trace, not the row —
    // so a surface recording the delivery would address a turn that does not
    // exist. The row's identity is the one thing a resume must not lose.
    turnId: record.id,
    stopped,
    ...(reason === undefined ? {} : { reason }),
    // Read here rather than at any earlier point, because the whole property
    // is that it can still rise: a tool result on the last iteration taints
    // the answer exactly as much as one on the first.
    taint: snapshot.currentTaint(),
    usage: run.usage,
  };
}

/**
 * Close a row from outside the engine, for the two refusals that happen before
 * it starts.
 *
 * A refused resume has no transcript to write and no counters to advance — it
 * has a row that must stop being picked up, and a reason the owner can read. It
 * writes the reason into the transcript so the surface delivering the turn has
 * something to say, which is the difference between "the turn ended" and "the
 * turn vanished".
 */
export function closeRow(
  deps: LoopDeps,
  span: SpanHandle,
  record: TurnRecord,
  outcome: TurnOutcome,
  detail: string,
): void {
  try {
    // `record.claimToken` is the one `claim()` just handed back a moment ago
    // in `resumeTurn` — both callers of this function run immediately after a
    // winning claim, before anything could plausibly steal it. If something
    // did (an exceptionally narrow race), the write is fenced out the same as
    // anywhere else: `changes === 0`, nothing overwritten, and there is
    // nothing further this function needs to do about it — the refusal it
    // reports to its own caller does not depend on this write having landed.
    // The refusal report joins the transcript first, so the row keeps the
    // same array a reader sees — including the report itself
    // (harness-marked, so it archives as control, not as model output).
    const closed = [
      ...providerMessages(record),
      harnessMessage('assistant', [{ type: 'text', text: detail }]),
    ];
    const scritto = deps.turns.finish(
      record.id,
      {
        outcome,
        // Harness control (a refusal report, not model output): marked so no
        // future reader mistakes it for something the model said.
        messages: durableGroupMessages(record, closed),
        harnessMessages: harnessMessages(closed),
        taint: record.taint,
        counters: record.counters,
      },
      record.claimToken,
    );
    if (scritto) withdrawApprovals(deps, record, (deps.now ?? (() => new Date()))());
  } catch (error) {
    span.setAttributes({
      'muffin.turn.record_error': error instanceof Error ? error.message : String(error),
    });
  }
}
