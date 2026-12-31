import { createHash } from 'node:crypto';
import { visibleApprovalText } from '../../core/approvals/card.js';
import {
  APPROVAL_WINDOW_MS,
  type ApprovalInvocation,
  type ApprovalStore,
} from '../../core/approvals/store.js';
import { sleep } from '../../core/net/sleep.js';
import { armsReminder } from '../../core/policy/decide.js';
import type { Decision, PermissionSnapshot, TrustTier } from '../../core/policy/types.js';
import type { SessionMessage } from '../../core/session/store.js';
import { redactText } from '../../core/tracing/redact.js';
import type { SpanHandle } from '../../core/tracing/types.js';
import { ATTR } from '../../core/tracing/types.js';
import type { EffectDecision, EffectMetadata } from '../../core/turns/effects.js';
import type { WaitSpec } from '../../core/turns/wait.js';
import { isAddressedGroupTurn } from '../group-intervention-settle.js';
import { reserveActivityAttempt } from '../providers/activity-allowance.js';
import type { ContentBlock } from '../providers/types.js';
import { memoryProposeCapability } from '../tools/memory-propose.js';
import { reminderScope } from '../tools/todo.js';
import { WORK_MESSAGE_TOOL_NAME } from '../tools/work-message.js';
import { denyText, resourceFor } from './permissions.js';
import {
  type ApprovalRequest,
  ApprovalRequired,
  assertNever,
  type LoopDeps,
  type PreparedApprovalScope,
  type RegisteredTool,
  type ToolContext,
  type ToolOutcome,
  type TurnEvent,
  type TurnInput,
} from './types.js';
import { type WorkMessageBatch, workMessagePort } from './work-message.js';

/**
 * `runTool` and the cluster of helpers it alone uses — moved out of
 * `agent/loop.ts` in pure form (movement only, no behaviour change). See
 * `agent/loop.ts`'s own module docstring for what the loop is.
 */

/**
 * Render a tool call's arguments as the subject of an approval —
 * `command: rm -rf /tmp/x · cwd: /tmp` — for capabilities whose kernel
 * resource is `none`. Flat key: value pairs, no prose: the owner is deciding,
 * not reading.
 *
 * **Not capped.** Until 03/09/2026 this cut at 220 characters, on the
 * reasoning that "a question that scrolls is a question nobody reads to the
 * end of". The owner read one: a long command arrived truncated in the very
 * message that asked whether to run it, and the answer to «non voglio mai
 * testo tagliato, anche quando chiede cosa fare con un comando» is that the
 * thing being approved is shown whole. Where it goes is the surface's
 * problem — `cli/surface.ts` splits an over-long ASK across messages, the
 * terminal just prints — and hiding the tail here would have made both
 * surfaces lie the same way. `description` is left out: it has a field of
 * its own on `ApprovalRequest` and is shown above, not inside, the command.
 */
function summarizeCallArgs(args: unknown): string | undefined {
  if (args === null || typeof args !== 'object') return undefined;
  const parts = Object.entries(args as Record<string, unknown>)
    .filter(([k, v]) => k !== 'description' && v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
  if (parts.length === 0) return undefined;
  return parts.join(' · ');
}

/**
 * La provenienza del taint, aggiunta al testo che l'owner legge prima di
 * decidere — **ADR-0075 punto 4**.
 *
 * Il kernel produce la prima metà: *cosa* si perde e non torna
 * (`core/policy/decide.ts`, `IRREVERSIBILE`), o il numero sopra il soffitto
 * delle righe che escono dal tenant. Da un solo snapshot non può produrre la
 * seconda, perché *quale parte del turno* ha alzato il livello non è nella
 * `DecisionRequest`: è nel giro, ed è il giro a scriverla.
 *
 * La forma è quella che D12 ha già per l'effetto irreversibile — una riga in
 * più sotto la domanda, mai una domanda in più. E resta **contesto, non
 * causa**: dopo ADR-0074 il taint non produce nessun `ask` sulla riga `host`,
 * e dopo ADR-0075 non nega più nemmeno lì; questa riga dice all'owner perché
 * il turno è marcato adesso, non perché gli si sta chiedendo.
 *
 * A taint 0 non si aggiunge niente: non c'è nessuna provenienza da dichiarare,
 * e una riga fissa che dice «livello 0» sarebbe rumore su ogni singola
 * domanda. Senza un'origine nominata (un turno nato già a livello alto —
 * il messaggio stesso, o un turno ripreso da un record) resta il livello, che
 * è vero e verificabile, senza inventare una parte che non si sa quale sia.
 */
export function conProvenienza(prompt: string, taint: TrustTier, origine: string | null): string {
  if (taint === 0) return prompt;
  const da = origine === null ? '' : `: ${origine}`;
  return `${prompt}\n\nquesto turno contiene contenuto di livello ${taint}${da}`;
}

/** The model's one-line account of what a call does, when the tool has that field. */
function descriptionOf(args: unknown): string | undefined {
  if (args === null || typeof args !== 'object') return undefined;
  const d = (args as Record<string, unknown>)['description'];
  return typeof d === 'string' && d.trim() !== '' ? d.trim() : undefined;
}

/**
 * Quante volte si riprova, oltre al primo tentativo.
 *
 * Two retries, independently bounded from the provider-call budget: a tool's
 * own effects and idempotency contract decide whether repeating it is safe.
 * Provider-call retry policy must never silently change tool executions.
 */
const MAX_TOOL_RETRIES = 2;

/** Attesa prima del tentativo `n` (n=2 e' il primo ritentativo): 400ms, poi 1200ms. */
function attesaPrima(tentativo: number): number {
  return 400 * 3 ** (tentativo - 2);
}

/**
 * Il tool, riprovato quando il fallimento e' transitorio **e** ripeterlo e'
 * sicuro.
 *
 * Due condizioni, ed entrambe servono davvero:
 *
 * 1. `outcome.retryable === true` — il tool ha dichiarato che *questo*
 *    fallimento e' transitorio. Senza, si riprova un «file non trovato» tre
 *    volte per ottenere tre volte lo stesso errore.
 * 2. la capability dichiara **`rerunnable`** — rieseguire non raddoppia un
 *    effetto. E' la stessa dichiarazione che il ripristino dopo un crash gia'
 *    usa per decidere se una chiamata «forse fatta» si puo' rifare, e la
 *    domanda e' identica: quel campo esiste esattamente per questo.
 *
 * **Un `throw` non si riprova mai.** Un'eccezione non dichiara niente sulla
 * propria transitorieta', e riprovarla vorrebbe dire indovinare — nella
 * direzione in cui un handler morto a meta' di un effetto lo rifa'. Chi sa
 * distinguere un guasto di rete da un errore di programmazione e' il tool, e lo
 * dice tornando un outcome, non lanciando.
 *
 * L'Effect WAL non cambia: l'intento e' gia' scritto per questa `call.id`, e
 * dice «forse fatta». `rerunnable` e' precisamente cio' che rende quel «forse»
 * innocuo, quindi i tentativi vivono dentro un intento solo.
 *
 * L'attesa passa da `sleep(ms, signal)`, la stessa del retry di trasporto: un
 * ritentativo che ignora l'abort e' un Ctrl-C che sembra rotto.
 */
async function eseguiConRitentativi(
  tool: RegisteredTool,
  args: unknown,
  ctx: ToolContext,
  rerunnable: boolean,
  nome: string,
  onProgress: ((event: TurnEvent) => void) | undefined,
  signal: AbortSignal | undefined,
): Promise<ToolOutcome> {
  reserveActivityAttempt('tool');
  let outcome = await tool.handler(args, ctx);
  for (let tentativo = 2; tentativo <= MAX_TOOL_RETRIES + 1; tentativo += 1) {
    if (outcome.isError !== true || outcome.retryable !== true || !rerunnable) return outcome;
    // Un turno abbandonato non guadagna niente da un altro tentativo.
    if (signal?.aborted === true) return outcome;
    const inMs = attesaPrima(tentativo);
    // Annunciato **prima** dell'attesa: un retry dichiarato quando e' gia'
    // finito non serve a chi sta guardando lo spinner fermo, ed e' per quello
    // che l'evento esiste.
    onProgress?.({
      type: 'tool_retry',
      name: nome,
      attempt: tentativo,
      inMs,
      why: outcome.content,
      args,
    });
    await sleep(inMs, signal);
    if (signal?.aborted) return outcome;
    reserveActivityAttempt('tool');
    outcome = await tool.handler(args, ctx);
  }
  return outcome;
}

function approvalInvocation(
  call: {
    id: string;
    name: string;
    args: unknown;
  },
  scope: string,
): ApprovalInvocation {
  return {
    callId: call.id,
    digest: createHash('sha256')
      .update(JSON.stringify([call.name, call.args ?? null, scope]))
      .digest('hex'),
  };
}

/**
 * Optional controls for a pre-decided, concurrently executed read-only call.
 *
 * `decided` is the kernel verdict taken at the pre-batch taint, so a sibling
 * that finishes first cannot change this call's verdict mid-flight.
 * `captureTaint` defers `snapshot.raiseTaint` to the caller, who must apply
 * the captured raises in the original tool-call order after the batch lands.
 */
export type RunToolHooks = {
  decided?: Decision;
  captureTaint?: (tier: TrustTier, origin: string) => void;
};

export async function runTool(
  deps: LoopDeps,
  snapshot: PermissionSnapshot,
  parent: SpanHandle,
  call: { id: string; name: string; args: unknown },
  input: TurnInput,
  /** What this turn was actually shown — the only list it may be told about. */
  exposed: RegisteredTool[],
  /** The turn a handler is running in: identity, and the suspension barrier. */
  ctx: ToolContext,
  workBatch?: WorkMessageBatch,
  replay?: { approvalId: string; claimToken: string | null },
  hooks?: RunToolHooks,
): Promise<ContentBlock> {
  const span = deps.tracer.start(
    'muffin.tool_call',
    { [ATTR.toolName]: call.name, [ATTR.toolCallId]: call.id },
    parent,
  );
  const durabilityFailure = ctx.durability?.failure() ?? null;
  if (durabilityFailure !== null) {
    span.end({ status: 'error', error: 'durability_unavailable' });
    return {
      type: 'tool_result',
      toolCallId: call.id,
      content:
        'La persistenza del turno non è disponibile. Ho fermato le chiamate agli strumenti; posso continuare ' +
        'solo senza nuove azioni finché il turno termina.',
      isError: true,
    };
  }
  // Resolved against every registered tool, not against `exposed`, and that is
  // the load-bearing half of "defence in depth, not replacement": a member who
  // names a host-only tool anyway must meet `decide.ts:132` and be refused
  // `principal_forbidden` — a policy denial, on the trace, with a code. Looking
  // it up in the filtered list instead would answer "that tool does not exist",
  // which is both a lie and the kernel branch going quietly unexercised.
  const tool = deps.tools.find((t) => t.spec.name === call.name);

  if (!tool) {
    // Not an exception: the model gets told, and gets to correct itself.
    //
    // Listing `exposed` and not `deps.tools`: this message used to enumerate
    // every registered tool by name, so one hallucinated call handed a group
    // member the full host inventory — the host-only tools it may not have,
    // plus whatever fell past the profile's exposure cap.
    span.end({ status: 'error', error: `unknown tool ${call.name}` });
    return {
      type: 'tool_result',
      toolCallId: call.id,
      content: `Tool "${call.name}" non esiste. Disponibili: ${exposed.map((t) => t.spec.name).join(', ')}.`,
      isError: true,
    };
  }

  if (tool.capability === memoryProposeCapability.id && ctx.shareConversationMemory === false) {
    span.end({ status: 'error', error: 'private_conversation_memory' });
    return {
      type: 'tool_result',
      toolCallId: call.id,
      content: 'I contenuti di questa conversazione restano nella cronologia privata.',
      isError: true,
    };
  }

  let args = (call.args ?? {}) as Record<string, unknown>;
  let displayArgs = args;
  const approvalScope = armsReminder(tool.capability, args)
    ? (value: unknown) => reminderScope(deps.todos, ctx.tenant, ctx.sessionId, value)
    : tool.approvalScope;
  if (approvalScope !== undefined) {
    const subject = summarizeCallArgs(args) ?? '';
    const description = descriptionOf(args) ?? '';
    const serialized = JSON.stringify(args);
    if ([subject, description, serialized].some((text) => redactText(text) !== text)) {
      span.end({ status: 'error', error: 'approval_contains_secret' });
      return {
        type: 'tool_result',
        toolCallId: call.id,
        content: 'Il comando contiene un possibile segreto. Non è stato mostrato né eseguito.',
        isError: true,
      };
    }
    displayArgs = Object.fromEntries(
      Object.entries(args).map(([key, value]) => [
        key,
        typeof value === 'string' ? visibleApprovalText(value, false) : value,
      ]),
    );
  }
  const isWorkMessage = call.name === WORK_MESSAGE_TOOL_NAME;
  // #1315 round 2: pre-verdict, an addressed group turn's tool detail
  // must not become durable anywhere — not the checkpoint (the
  // projection in durability.ts), not the effect registry's resource
  // summary, not an approval row, not an undo snapshot path. Allow
  // still executes (its registry row keeps only tool/capability/
  // decision); ask, whose machinery persists the detail to show it,
  // is refused here instead. Draft splits by row: a `host` draft's
  // undo manifest names an owner-workspace path the verdict has not
  // cleared yet, so it is refused too — but the `vault` row is the
  // tenant-contained write ADR-0073 designed for exactly this room
  // (sealed grant, member saves, no ask), and its manifest path sits
  // inside that tenant's own slug while the authorized effect itself
  // already writes the full text and index there. Refusing it would
  // not protect any detail the grant does not already place in the
  // tenant; it would only break the room's one deliberate write
  // (acceptance F7).
  const addressedGroup = (() => {
    try {
      const record = deps.turns.get(ctx.turnId);
      return record !== null && isAddressedGroupTurn(record);
    } catch {
      return false;
    }
  })();
  const capability = tool.capability;
  const applyTaint = (tier: TrustTier, origin: string): void => {
    if (hooks?.captureTaint) hooks.captureTaint(tier, origin);
    else snapshot.raiseTaint(tier, origin);
  };
  // Reported only from here on — an unknown tool (`!tool` above) never gets a
  // `tool_start`, because it never had a `capability` to report and no call
  // was ever really attempted, so there is nothing for a `tool_end` to pair
  // with either. `toolCallStartedAt` is this function's own stopwatch, timed
  // the same way `chatCallStartedAt` is above: `SpanHandle` does not expose
  // `span`'s clock back to its caller, so `ms` below is measured at the same
  // call site that reports the start it is measuring from, not guessed at.
  const toolCallStartedAt = Date.now();
  const progressArgs = isWorkMessage ? {} : { args: displayArgs };
  input.onProgress?.({
    type: 'tool_start',
    name: call.name,
    capability,
    callId: call.id,
    ...progressArgs,
  });
  const emitToolEnd = (isError: boolean): void => {
    input.onProgress?.({
      type: 'tool_end',
      name: call.name,
      ms: Date.now() - toolCallStartedAt,
      isError,
      ...progressArgs,
    });
  };
  // The kernel decides on a *resource*, so anything it is supposed to gate has
  // to be lifted out of the args here. `url` was missing, and the consequence
  // was not a weaker check but no check at all: the egress branch in decide.ts
  // fires on `resource.kind === 'url'`, every tool call arrived as `none`, and
  // `http_get` skips the allowlist on its first hop precisely because it
  // believes the kernel already ruled on it. Both halves were correct and each
  // was waiting for the other, so an empty allowlist permitted every public
  // host — verified against the assembled runtime before this line existed.
  const resource = resourceFor(deps.capabilities?.get(capability), args);
  /**
   * Il percorso risolto una volta sola dal ramo `draft`, per l'handler.
   * `undefined` per ogni altro verdetto: nessun altro ha preso una copia, e
   * un handler che leggesse un percorso qui senza che una copia esista starebbe
   * eseguendo un `draft` travestito da `allow`.
   */
  let risolto: string | undefined;
  let risoltiMolti: string[] | undefined;

  const decisionSpan = deps.tracer.start(
    'muffin.policy_decision',
    { [ATTR.capability]: capability, [ATTR.taint]: snapshot.currentTaint() },
    span,
  );
  let decision = hooks?.decided ?? snapshot.check(capability, resource, args);
  decisionSpan.setAttributes({
    [ATTR.policyEffect]: decision.effect,
    ...(decision.effect === 'deny' ? { [ATTR.policyDenyCode]: decision.code } : {}),
  });
  decisionSpan.end();

  /**
   * Tree-checkpoint draft (`coding_run`, #1339, superseding F3 #1068).
   * There is no single file to photograph: there is an exact root, and its
   * shadow-git checkpoint is taken BEFORE the verdict executes. Auto-allow
   * (the kernel's `draft`) survives only with a complete checkpoint in
   * hand and no blocker — no session/project grant, macOS without the
   * AF_UNIX block, a tainted turn, skipped/omitted coverage (node_modules,
   * nested repos, oversized files) all escalate to `ask` with the reason.
   * Never auto-allow with a note. On an approval replay the checkpoint is
   * retaken and the verdict stays `ask`: the owner already said yes,
   * knowing what was missing.
   */
  let treeNote = '';
  let treeCheckpointed = false;
  if (
    decision.effect === 'draft' &&
    tool.checkpointRoot !== undefined &&
    tool.autoAllowBlocker !== undefined
  ) {
    let roots: string[] = [];
    try {
      const resolved = tool.checkpointRoot(args, ctx);
      roots = [...(typeof resolved === 'string' ? [resolved] : resolved)];
    } catch (error) {
      // Outside every granted root there is nothing to ask about: the
      // handler would refuse anyway, and an approval card must never be
      // the door out of the grant.
      span.end({ status: 'error', error: 'coding_outside_grant' });
      emitToolEnd(true);
      return {
        type: 'tool_result',
        toolCallId: call.id,
        isError: true,
        content: redactText(error instanceof Error ? error.message : String(error)),
      };
    }
    const notes: string[] = [];
    const motivi: string[] = [];
    for (const root of roots) {
      if (deps.checkpoints === undefined) {
        motivi.push('questo processo non sa prendere il checkpoint dell’albero');
        break;
      }
      try {
        const covered = deps.turns
          .effectIntents(ctx.turnId)
          .filter((entry) => deps.checkpoints?.covers(entry.capability));
        const out = await deps.checkpoints.before({
          turnId: ctx.turnId,
          callId: call.id,
          capability,
          root,
          mayStartTurn: covered.length === 0,
        });
        if (!out.ok) {
          motivi.push(`checkpoint non preso per ${root}: ${out.reason}: ${out.detail}`);
          continue;
        }
        const incomplete = [...out.skipped, ...out.omitted];
        notes.push(
          `[checkpoint ${out.sha.slice(0, 12)} radice ${root} copertura ${incomplete.length === 0 ? 'completa' : `incompleta: ${incomplete.slice(0, 5).join(', ')}${incomplete.length > 5 ? ` (+${incomplete.length - 5})` : ''}`}]`,
        );
        if (incomplete.length > 0) {
          motivi.push(
            `il checkpoint di ${root} non copre tutto (${incomplete.slice(0, 5).join(', ')}` +
              `${incomplete.length > 5 ? ` e altri ${incomplete.length - 5}` : ''}): /annulla non disfarebbe quelle parti`,
          );
        }
      } catch (error) {
        motivi.push(
          `checkpoint non preso per ${root}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    treeNote = notes.join('\n');
    let bloccato: string | undefined;
    try {
      bloccato = tool.autoAllowBlocker(args, ctx, snapshot.currentTaint());
    } catch (error) {
      bloccato = error instanceof Error ? error.message : String(error);
    }
    const chiedi = (prompt: string): typeof decision => ({
      effect: 'ask',
      ask: { audience: 'owner', prompt },
    });
    // Consent composes EVERY reason it is being asked — incomplete
    // checkpoint coverage and each auto-allow blocker (taint, AF_UNIX,
    // the session grant the yes would create) — never just the first.
    // A yes given for one reason must not silently grant another.
    const ragioni = [...motivi, ...(bloccato === undefined ? [] : [bloccato])];
    if (replay !== undefined) {
      decision = chiedi('già chiesto');
    } else if (ragioni.length > 0) {
      span.setAttributes({
        'muffin.policy.tree_checkpoint': motivi.length > 0 ? 'incomplete_asking' : 'blocker_asking',
      });
      decision = chiedi(
        `"${capability}" non parte da sola: ${ragioni.join('; ')}. Eseguo questo comando, sapendo che /annulla può non disfare tutto?`,
      );
    } else {
      treeCheckpointed = true;
    }
  }

  // Same-origin replies require allow. Do not open an approval prompt as a
  // side effect of a guessed tool call when the reply door was closed.
  if (isWorkMessage && (decision.effect === 'ask' || decision.effect === 'draft')) {
    span.end({ status: 'error', error: 'reply_refused' });
    emitToolEnd(true);
    return {
      type: 'tool_result',
      toolCallId: call.id,
      isError: true,
      content: 'Work message refused by the reply policy.',
    };
  }

  // A `switch` over `decision.effect` with an explicit `default`, not the
  // `if`-chain this used to be. The chain fell through to execution for
  // anything it did not have a branch for — which is exactly how `draft` used
  // to run as an implicit allow, before the case below existed (ADR-0022's
  // undo model landed after this file did). `Decision['effect']` is a closed
  // union, but a closed union is only as safe as its last consumer: nothing
  // stopped it from growing a fifth member with nobody touching this
  // function, and the chain would have handed that verdict the tool exactly
  // as it once handed `draft` the write. `assertNever` in `default` turns that
  // into a compile error the day the union grows, instead of a silent allow
  // the day someone forgets this file exists — the same guarantee
  // `core/policy/decide.ts`'s own `switch (decl.risk)` already gets for free
  // from its non-void return type; this one needs to say so, because `ask`'s
  // approved path does not return here, it falls through to execution below.
  if (replay !== undefined && decision.effect !== 'ask' && decision.effect !== 'deny') {
    span.end({ status: 'error', error: 'approval_policy_changed' });
    emitToolEnd(true);
    return {
      type: 'tool_result',
      toolCallId: call.id,
      content:
        'La policy è cambiata dopo la richiesta di approvazione. Chiamata sospesa non eseguita.',
      isError: true,
    };
  }
  let approved: Parameters<ApprovalStore['startInvocation']>[0] | undefined;
  let approvedScope: string | undefined;
  switch (decision.effect) {
    case 'deny':
      span.end({ status: 'error', error: decision.code });
      emitToolEnd(true);
      return {
        type: 'tool_result',
        toolCallId: call.id,
        content:
          replay === undefined
            ? denyText(decision)
            : `La policy attuale rifiuta la chiamata approvata (${decision.code}). Non è stata eseguita.`,
        isError: true,
      };
    case 'draft': {
      if (addressedGroup && deps.capabilities?.get(capability)?.effect !== 'vault') {
        span.end({ status: 'error', error: 'group_pre_verdict_draft' });
        emitToolEnd(true);
        return {
          type: 'tool_result',
          toolCallId: call.id,
          content:
            `"${capability}" richiede una bozza revocabile con il dettaglio dell'operazione ` +
            `conservato, e in un turno di gruppo prima del verdetto quel dettaglio non si conserva. ` +
            `Non eseguito: dillo in privato all'owner invece di riprovare qui.`,
          isError: true,
        };
      }
      /**
       * `draft` significa «fallo, ma in modo reversibile, e dillo all'owner».
       * Per anni qui c'era un rifiuto, perché il registro di undo non esisteva:
       * il kernel emetteva un verdetto che nessuno implementava, e `fs_write`
       * veniva offerto al modello senza mai scrivere (DAY-1 requirement D2/D3/D11).
       *
       * Adesso il verdetto ha un'implementazione, e la sua forma è una sola
       * frase: **un checkpoint che non si può prendere è un effetto che non
       * deve avvenire.** Ogni ramo qui sotto rifiuta *dichiarando cosa manca*,
       * mai eseguendo lo stesso — perché eseguire senza copia è precisamente
       * trasformare `draft` in `allow`, che è il difetto da cui si veniva.
       */
      if (treeCheckpointed) break; // checkpoint dell'albero completo già preso: si esegue
      if (!deps.undo) {
        // Nessun journal cablato su questa superficie. Non è un caso di
        // produzione — `buildRuntime` lo passa sempre — ma un default che
        // esegue sarebbe la cosa peggiore che questo file possa fare.
        span.end({ status: 'error', error: 'draft_unavailable' });
        emitToolEnd(true);
        return {
          type: 'tool_result',
          toolCallId: call.id,
          content:
            `"${capability}" richiede una bozza revocabile e questo processo non ha un registro di undo. ` +
            `Non eseguito: dillo all'owner invece di riprovare.`,
          isError: true,
        };
      }
      if (tool.resolveEffectPath === undefined && tool.resolveEffectPaths === undefined) {
        // Il journal sa fotografare un file, e solo il tool sa quale file è
        // (vedi `resolveEffectPath`). Una capability `undoable` il cui tool non
        // lo dichiara non è fotografabile, e va detto invece di eseguirla come
        // se lo fosse: chi dichiara `undoable` promette che si torna indietro.
        span.end({ status: 'error', error: 'draft_unsnapshottable' });
        emitToolEnd(true);
        return {
          type: 'tool_result',
          toolCallId: call.id,
          content:
            `"${capability}" è dichiarata reversibile ma il suo tool non dice quale file toccherà, ` +
            `quindi non se ne può salvare una copia. Non eseguito.`,
          isError: true,
        };
      }
      let effectPathResolved = false;
      try {
        // Prima di `recordIntent`, di proposito. Se la copia fallisce si esce
        // di qui **senza** riga d'intento, cioè "mai partito" — lo stesso stato
        // di un deny. L'ordine opposto lascerebbe un intento aperto per una
        // chiamata che non è mai avvenuta, che è la bugia che il WAL esiste
        // per non dire. Una copia presa e poi un intento fallito lascia invece
        // una copia inutilizzata: rumore, non falsità.
        // Una sola risoluzione, e il suo risultato viaggia con la chiamata:
        // l'handler la riusa invece di rifarla (vedi `ToolContext.effectPath`).
        if (tool.resolveEffectPaths !== undefined) {
          // Più file in una chiamata: li si risolve tutti **prima** di
          // fotografarne uno, così un percorso negato ferma la chiamata senza
          // lasciare copie a metà; poi una copia per percorso, e se una
          // fallisce non si esegue (le copie già prese restano: rumore).
          risoltiMolti = [...tool.resolveEffectPaths(args, ctx)];
          effectPathResolved = true;
          for (const path of risoltiMolti)
            deps.undo.take(ctx.turnId, { callId: call.id, capability, path });
        } else if (tool.resolveEffectPath !== undefined) {
          risolto = tool.resolveEffectPath(args, ctx);
          effectPathResolved = true;
          deps.undo.take(ctx.turnId, { callId: call.id, capability, path: risolto });
        }
      } catch (error) {
        // Keep the loop independent of the filesystem module: the resolver's
        // existing PathDenied carries this discriminant only for containment.
        // A similarly shaped failure from undo.take is never a path rejection.
        const outsideScope =
          !effectPathResolved &&
          error instanceof Error &&
          error.name === 'PathDenied' &&
          'reason' in error &&
          error.reason === 'outside_scope';
        if (outsideScope) {
          span.setAttributes({ 'muffin.effect.preflight_rejection': 'outside_scope' });
        }
        const content = outsideScope
          ? 'Il percorso richiesto è fuori dalla cartella di lavoro. ' +
            'Nessun file è stato modificato da questa operazione. ' +
            'Riferisci il limite e, se il lavoro dipende dalla scrittura, chiedi una destinazione nella cartella di lavoro. ' +
            'Riprovare lo stesso percorso non può sbloccare la scrittura.'
          : `Non ho potuto salvare una copia di quel file prima di modificarlo ` +
            `(${error instanceof Error ? error.message : String(error)}). Non eseguito: senza copia non si torna indietro.`;
        span.end({
          status: 'error',
          error: outsideScope ? 'outside_scope' : 'draft_snapshot_failed',
        });
        emitToolEnd(true);
        return { type: 'tool_result', toolCallId: call.id, content, isError: true };
      }
      void 0;
      span.setAttributes({ 'muffin.policy.undo_window_s': decision.undo.windowSeconds });
      break; // fotografato: si esegue, come 'allow'
    }
    case 'ask': {
      if (addressedGroup) {
        span.end({ status: 'error', error: 'group_pre_verdict_ask' });
        emitToolEnd(true);
        return {
          type: 'tool_result',
          toolCallId: call.id,
          content:
            `"${capability}" richiede un'approvazione con il dettaglio dell'operazione ` +
            `conservato, e in un turno di gruppo prima del verdetto quel dettaglio non si conserva. ` +
            `Non eseguito: dillo in privato all'owner invece di riprovare qui.`,
          isError: true,
        };
      }
      let invocation: ApprovalInvocation | undefined;
      let preparedScope: PreparedApprovalScope | undefined;
      let preparedInvocation: ApprovalInvocation | undefined;
      try {
        preparedScope = approvalScope?.(call.args, ctx);
        if (preparedScope !== undefined) {
          const details = preparedScope.context ?? '';
          if (redactText(details) !== details) {
            throw new Error(
              'L’ambito dell’operazione contiene un possibile segreto. Non eseguita.',
            );
          }
          preparedInvocation = approvalInvocation(call, preparedScope.binding);
          invocation = preparedInvocation;
        }
      } catch (error) {
        span.end({ status: 'error', error: 'approval_resource_unavailable' });
        emitToolEnd(true);
        return {
          type: 'tool_result',
          toolCallId: call.id,
          content: redactText(error instanceof Error ? error.message : String(error)),
          isError: true,
        };
      }
      const policyPrompt = conProvenienza(
        decision.ask.prompt,
        snapshot.currentTaint(),
        snapshot.taintOrigin(),
      );
      const request: ApprovalRequest = {
        capability,
        prompt: policyPrompt,
        ...(preparedScope?.context === undefined ? {} : { details: preparedScope.context }),
        ...(preparedScope?.command === undefined ? {} : { command: preparedScope.command }),
        // `path` carried this alone; `url` and `query` joined it (mandato inv.
        // 7, egress-params) so approving a params-gated fetch or search shows
        // the exact bytes, not just the kernel's prose — the gap ADR-0044
        // §revisione named and left open ("l'URL che sys.http sta per
        // raggiungere ... non compaiono nel testo che l'owner vede"). `url-read`
        // (ADR-0066) joined the same set: its only way to reach `ask` is the
        // params gate, and that ask exists precisely to show the bytes. For a
        // `resourceKind: 'none'` capability the kernel has nothing to offer,
        // so the call's own arguments are the action — `sys.shell`'s
        // command+cwd, a pid+name — and hiding them made the ask
        // unanswerable (D12-min, RETURN S3).
        ...(resource.kind === 'path' ||
        resource.kind === 'url' ||
        resource.kind === 'url-read' ||
        resource.kind === 'query'
          ? { resource: resource.value }
          : { resource: summarizeCallArgs(call.args) }),
        ...(descriptionOf(call.args) === undefined
          ? {}
          : { description: descriptionOf(call.args) }),
        taint: snapshot.currentTaint(),
      };
      if (replay !== undefined) {
        if (invocation === undefined) {
          span.end({ status: 'error', error: 'approval_scope_unavailable' });
          emitToolEnd(true);
          return {
            type: 'tool_result',
            toolCallId: call.id,
            content: "La chiamata approvata non ha più l'ambito richiesto. Non l'ho eseguita.",
            isError: true,
          };
        }
        approvedScope = preparedScope?.binding;
        approved = {
          id: replay.approvalId,
          turnId: ctx.turnId,
          capability,
          resource: request.resource,
          invocation,
          claimToken: replay.claimToken,
        };
        break;
      }
      const nega = (): ContentBlock => {
        span.end({ status: 'error', error: 'ask_denied' });
        emitToolEnd(true);
        return {
          type: 'tool_result',
          toolCallId: call.id,
          content: `L'owner ha rifiutato "${capability}". Non insistere: prosegui senza, o spiega cosa ti manca.`,
          isError: true,
        };
      };

      /**
       * Una risposta già data, prima di chiederne un'altra.
       *
       * È il ramo che chiude il giro su una superficie a pulsanti: l'owner ha
       * premuto, il turno si è risvegliato, il modello rifà la chiamata, e qui
       * quella risposta viene **consumata** — una volta, per questa capability
       * su questa risorsa. Senza, si richiederebbe la stessa cosa all'infinito
       * e il sì dell'owner non arriverebbe mai a valere.
       */
      const gia = deps.approvals?.take(
        {
          turnId: ctx.turnId,
          capability,
          ...(request.resource === undefined ? {} : { resource: request.resource }),
        },
        (deps.now ?? (() => new Date()))(),
      );
      if (gia === 'deny') return nega();
      if (gia !== 'allow') {
        const adesso = (deps.now ?? (() => new Date()))();
        if (!deps.approve) {
          // No channel on this surface: the turn stops and says what it wanted,
          // rather than the tool reporting a failure it did not have.
          span.end({ status: 'error', error: 'ask_unavailable' });
          emitToolEnd(true);
          throw new ApprovalRequired(request);
        }

        /**
         * La riga si scrive **prima** di chiedere, e vale sia per chi risponde
         * subito sia per chi risponde domani.
         *
         * Su una superficie a pulsanti l'id viaggia dentro il pulsante, quindi
         * deve esistere prima che il messaggio parta. Sul terminale, dove la
         * risposta è immediata, la riga resta comunque come traccia: i requisiti DAY-1
         * D12 chiede una coda durevole degli ask, e una coda che registra solo
         * le domande scomode non è la coda delle domande.
         */
        const approvalId = deps.approvals?.ask(
          {
            turnId: ctx.turnId,
            capability,
            ...(request.resource === undefined ? {} : { resource: request.resource }),
            prompt: request.prompt,
            taint: request.taint,
            invocation,
          },
          adesso,
        );

        /**
         * System One giudica in shadow, accanto alla domanda (issue #740,
         * fase 1; ADR-0096). Parte **dopo** la riga che la risposta
         * dell'owner andrà a chiudere e **prima** che la superficie chieda:
         * il giudizio non aspetta né ritarda la domanda, non la consuma, non
         * cambia una virgola del percorso — lascia solo la riga
         * `ask_judgments` che la fase 2 confronterà con la decisione reale
         * dell'owner. L'intenzione si rilegge dalla riga del turno (una
         * SELECT su un indice: l'ask è raro per definizione, non una corsia
         * calda).
         */
        if (
          deps.judgment !== undefined &&
          // The optional judge receives owner_request on a separate route.
          input.voiceTranscriptDestination === undefined &&
          !input.audios?.length &&
          approvalId !== undefined &&
          deps.judgment.capabilities.has(capability)
        ) {
          const decl = deps.capabilities?.get(capability);
          deps.judgment.shadow(
            {
              intent: deps.turns.get(ctx.turnId)?.inputText ?? null,
              capability,
              effectRow: decl?.effect ?? null,
              risk: decl?.risk ?? null,
              reversible: decl?.reversible ?? null,
              rerunnable: decl?.rerunnable === true,
              resource: request.resource,
              description: request.description,
              taint: snapshot.currentTaint(),
              taintOrigin: snapshot.taintOrigin(),
              principal: ctx.principal.kind,
              tenant: ctx.tenant,
              // Keep the historical shadow envelope compatible with owner asks.
              delegationMode: 'manual',
              askPrompt: policyPrompt,
            },
            { approvalId, turnId: ctx.turnId },
          );
        }

        const answer = await deps.approve(request, {
          surface: input.surface,
          turnId: ctx.turnId,
          ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
          ...(approvalId === undefined ? {} : { approvalId }),
        });
        span.setAttributes({ 'muffin.policy.approval': answer });

        if (answer === 'unavailable') {
          span.end({ status: 'error', error: 'ask_unavailable' });
          emitToolEnd(true);
          throw new ApprovalRequired(request);
        }

        if (answer === 'asked') {
          if (deps.approvals === undefined || approvalId === undefined) {
            // Una superficie che dice «l'ho chiesto» senza un registro dove la
            // risposta possa tornare avrebbe sospeso il turno su una barriera
            // che nessuno può soddisfare: aspetterebbe la sua scadenza e basta.
            span.end({ status: 'error', error: 'ask_unavailable' });
            emitToolEnd(true);
            throw new ApprovalRequired(request);
          }
          // Armata, non immediata: come ogni sospensione, il loop la onora al
          // prossimo punto di sospensione, quando ogni `tool_use` di questo
          // giro ha il suo `tool_result` (`ToolContext.suspend`).
          ctx.suspend({
            wakeAt: new Date(
              (deps.now ?? (() => new Date()))().getTime() + APPROVAL_WINDOW_MS,
            ).toISOString(),
            waitFor: { kind: 'approval', id: approvalId },
          });
          span.end({ status: 'ok' });
          // Né `✓` né `✗`: la chiamata è ferma sull'owner, e le altre due
          // parole sarebbero tutte e due false (vedi `TurnEvent`).
          input.onProgress?.({ type: 'ask', name: call.name, capability, callId: call.id });
          return {
            type: 'tool_result',
            toolCallId: call.id,
            ...(invocation === undefined ? {} : { deferredApprovalId: approvalId }),
            content:
              `Ho chiesto la sua approvazione per "${capability}"${request.resource ? ` su ${request.resource}` : ''} ` +
              `e sto aspettando che risponda. Non l'ho fatto. Non richiederlo e non cercare un'altra strada per farlo ` +
              `lo stesso: il turno si sospende qui e riprende da solo quando arriva la risposta.`,
          };
        }

        // Risposta subito: la riga registra cosa è stato deciso e viene
        // consumata nello stesso momento, o un secondo `sys.shell` più avanti
        // nello stesso turno la troverebbe libera e passerebbe senza chiedere.
        if (deps.approvals !== undefined && approvalId !== undefined) {
          const now = (deps.now ?? (() => new Date()))();
          deps.approvals.decide(approvalId, answer, now);
          if (
            deps.approvals.get(approvalId)?.decision !== answer ||
            !deps.approvals.consumeInline(approvalId, now)
          )
            return nega();
        }
        if (answer === 'deny') return nega();
        if (preparedScope !== undefined) {
          let sameInvocation = false;
          try {
            const current = approvalScope?.(call.args, ctx);
            if (
              current?.binding === preparedScope.binding &&
              approvalInvocation(call, current.binding).digest === preparedInvocation?.digest
            ) {
              // The handler must keep these bytes across the checkpoint await.
              args = structuredClone(args);
              sameInvocation = true;
            }
          } catch {
            // A disappeared directory also invalidates the consent.
          }
          if (!sameInvocation) {
            span.end({ status: 'error', error: 'inline_approval_scope_changed' });
            emitToolEnd(true);
            return {
              type: 'tool_result',
              toolCallId: call.id,
              isError: true,
              content:
                'Il comando o la cartella approvata sono cambiati. Non ho eseguito il comando.',
            };
          }
          approvedScope = preparedScope.binding;
        }
      }
      break; // approved: fall through to execution below, same as 'allow'
    }
    case 'allow':
      break;
    default:
      return assertNever(decision);
  }

  /**
   * Intent, written **before** the handler can touch the world.
   *
   * This is the half that does not exist today: the loop records the outcome
   * afterwards (the session append below), so an invocation that started and
   * died leaves no trace at all and a restart cannot tell "done" from "maybe
   * done". Two rows make three states — intent+outcome is *done*, intent alone
   * is *maybe done*, neither is *not started*.
   *
   * `rerunnable` is copied from the declaration as it reads right now, not
   * looked up at resume time: what the code says six months from now is not
   * what was true when the effect may have landed. Missing declarations answer
   * `false`, which is the direction that does not re-send a message.
   *
   * Written after the kernel has ruled, because a denied call never reaches the
   * world and an intent row for it would be a lie about what was attempted.
   */
  const decl = deps.capabilities?.get(capability);
  /**
   * Questo turno ha gia fatto questa identica chiamata?
   *
   * Letto **prima** di scrivere l'intento, cosi il conteggio non comprende la
   * riga di adesso e il numero e «quante volte prima», non «quante in tutto».
   *
   * Il guasto, misurato sul `muffin.db` dell'owner il 30/08/2026: il turno
   * a747ae67 (28/08) ha riletto gli stessi file con gli stessi argomenti e ha
   * riavuto risultati byte-identici — 32850, 25537, 46795, 36162, due o tre
   * volte ciascuno. Cinque letture ridondanti, ~141 KB reiniettati, 72 secondi,
   * e 14 chiamate su un tetto di 15: il turno ha speso il proprio budget per
   * rileggere cio che aveva gia.
   *
   * Nello stesso file, poco sopra, sta la misura del 28/08 che diceva
   * l'opposto — «nell'intero store non esiste una sola coppia (tool, args)
   * ripetuta». Era vera quando e stata scritta e non lo e piu: quel commento e
   * stato corretto insieme a questa riga, perche una misura vecchia lasciata
   * in piedi dice al prossimo che qui non c'e niente da guardare.
   *
   * Solo per le capability che lo dichiarano (`progress: 'idempotent_read'`), e
   * l'avviso non fa altro che comparire: non nega, non approva, non tocca il
   * taint. Vale come pavimento e non come soffitto — due chiamate quasi uguali
   * (stessa intenzione, argomenti riscritti) passano indenni, ed e il limite
   * noto di ogni confronto per uguaglianza esatta.
   */
  let giaFatte = 0;
  if (decl?.progress === 'idempotent_read') {
    try {
      giaFatte = deps.turns.identicalCallsDone(ctx.turnId, call.name, args);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      ctx.durability?.fail(reason);
      span.setAttributes({ 'muffin.turn.record_error': reason });
      span.end({ status: 'error', error: 'durability_unavailable' });
      emitToolEnd(true);
      return {
        type: 'tool_result',
        toolCallId: call.id,
        content: `La persistenza del turno non è disponibile; chiamata non eseguita. ${reason}`,
        isError: true,
      };
    }
  }
  /**
   * Il registro degli effetti (D15), scritto sulla stessa riga d'intento.
   *
   * Qui e non altrove, e per due ragioni che sono la stessa. La prima: questo
   * è il punto in cui il verdetto del kernel esiste ed è ancora in mano —
   * `decision` è stato calcolato sopra e non sopravvive a questa funzione, e
   * ricostruirlo dopo vorrebbe dire richiamare `check()` su un taint che nel
   * frattempo può essere salito, cioè inventare un secondo verdetto. La
   * seconda: la riga d'intento si scrive **prima** che l'handler tocchi il
   * mondo, quindi un effetto che avviene ha per costruzione i suoi metadata
   * già a terra — un registro scritto dopo perderebbe esattamente le chiamate
   * che sono morte a metà, che sono quelle su cui l'owner ha più bisogno di
   * sapere cosa è passato.
   *
   * `decision.effect` è preso letteralmente e non ricalcolato: `deny` non può
   * arrivare qui (lo `switch` sopra ritorna), quindi ciò che resta è
   * esattamente `allow | draft | ask` — e un `ask` che arriva a questa riga è
   * un `ask` a cui l'owner ha già detto sì, perché il rifiuto e la sospensione
   * ritornano anche loro.
   *
   * La risorsa preferisce `risolto` al valore grezzo: per una scrittura di
   * file il kernel giudica l'argomento del modello (`note.md`) mentre il file
   * che viene toccato è quello che `resolveEffectPath` ha risolto, ed è quello
   * che l'owner cerca quando chiede cosa è stato scritto. `redactText` come su
   * ogni altro sink (ADR-0048): un URL può portarsi dietro un token, e questa
   * riga la rilegge una CLI.
   *
   * **E per una capability `resourceKind: 'none'`, gli argomenti riassunti.**
   * Non un ripiego: `sys.shell` è 42 delle 111 chiamate degli ultimi sette
   * giorni sull'installazione dell'owner, e senza questo ramo il «su cosa» del
   * registro sarebbe vuoto proprio per la fetta più grande. La funzione è
   * `summarizeCallArgs`, la **stessa** che il ramo `ask` qui sopra usa per lo
   * stesso motivo — «per una capability senza risorsa gli argomenti *sono*
   * l'azione» — quindi il registro e la domanda dicono la stessa cosa invece
   * di due cose vicine.
   *
   * Il costo è dichiarato: questi byte li ha scritti il modello. È per questo
   * che `sys_effects` deriva il proprio tier dalle righe che rende
   * (`agent/tools/effects.ts`) invece di dichiararsi pulito.
   */
  const effect: EffectMetadata = {
    row: decl?.effect ?? null,
    reversible: decl?.reversible ?? null,
    resource:
      isWorkMessage || addressedGroup
        ? null
        : effectResource(risolto ?? risoltiMolti?.join(', '), resource, call.args),
    decision: decision.effect as EffectDecision,
  };
  const invocation = {
    callId: call.id,
    tool: call.name,
    capability,
    rerunnable: decl?.rerunnable === true,
    args,
    effect,
  };
  let newIntent = false;
  if (approved !== undefined) {
    let decision: ReturnType<ApprovalStore['startInvocation']> | undefined;
    try {
      if (input.signal?.aborted !== true) {
        decision = deps.approvals?.startInvocation(
          approved,
          (deps.now ?? (() => new Date()))(),
          () => {
            newIntent = deps.turns.startToolCall(ctx.turnId, invocation);
          },
        );
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      ctx.durability?.fail(reason);
      span.setAttributes({ 'muffin.turn.record_error': reason });
    }
    if (decision !== 'allow') {
      span.end({ status: 'error', error: 'deferred_approval_not_applied' });
      emitToolEnd(true);
      const content =
        decision === 'deny'
          ? "L'owner ha rifiutato la chiamata. Non è stata eseguita."
          : decision === 'expired'
            ? "L'approvazione è arrivata dopo la scadenza. La chiamata non è stata eseguita."
            : "Non ho potuto applicare l'approvazione a questa chiamata. Non è stata eseguita.";
      return { type: 'tool_result', toolCallId: call.id, content, isError: true };
    }
    span.setAttributes({ 'muffin.policy.approval': 'allow' });
  }
  const intent =
    approved === undefined
      ? recordIntent(deps, ctx.turnId, span, invocation, ctx)
      : { ok: true as const, fresh: newIntent };
  if (!intent.ok) {
    // EFFECT WAL, a DAY-1 readiness invariant: the write above did not land, so
    // the handler must not run — a missing intent row has to mean "never
    // started", never "started, but its own receipt got lost". No byte has
    // left this process for this call, so nothing raises taint, and there is
    // no `recordOutcome` here either: there is no intent row for it to close.
    span.end({ status: 'error', error: intent.detail });
    emitToolEnd(true);
    return {
      type: 'tool_result',
      toolCallId: call.id,
      content: `Intento non registrabile sul record durevole: chiamata non eseguita — ${intent.detail}`,
      isError: true,
    };
  }

  /**
   * La stessa identity `(turn_id, call_id)` non riesegue mai: un outcome già
   * registrato va rigiocato, mai ricalcolato.
   *
   * L'intent qui sopra è `ON CONFLICT DO NOTHING`, quindi una seconda
   * consegna dello stesso `call.id` — retry della stessa call, duplicate id
   * nello stesso batch — arriverebbe all'handler una seconda volta: per un
   * tool non-rerunnable come `schedule_recurring` quella è una seconda riga
   * durevole da un singolo effect accettato. La ripresa (`reconcile`) copre
   * già questo caso sul percorso di resume; questo ramo lo copre sul percorso
   * vivo, con la stessa lettura (`recordedOutcomes`) e lo stesso raise del
   * taint registrato — mai un secondo verdetto, mai una seconda esecuzione.
   */
  let giaRisolta: { content: string; isError: boolean; tier: TrustTier | null } | undefined;
  try {
    giaRisolta = deps.turns.recordedOutcomes(ctx.turnId).get(call.id);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    ctx.durability?.fail(reason);
    span.setAttributes({ 'muffin.turn.record_error': reason });
    span.end({ status: 'error', error: 'durability_unavailable' });
    emitToolEnd(true);
    return {
      type: 'tool_result',
      toolCallId: call.id,
      content: `Non posso verificare se questa chiamata abbia già prodotto un effetto. L'ho fermata senza eseguirla. ${reason}`,
      isError: true,
    };
  }
  if (giaRisolta !== undefined) {
    if (giaRisolta.tier !== null)
      applyTaint(giaRisolta.tier, 'un risultato già registrato per questa chiamata');
    span.end({ status: giaRisolta.isError ? 'error' : 'ok' });
    emitToolEnd(giaRisolta.isError);
    return {
      type: 'tool_result',
      toolCallId: call.id,
      content: giaRisolta.content,
      ...(giaRisolta.isError ? { isError: true } : {}),
    };
  }

  try {
    // `ctx` carries everything `input.tenant`/`input.principal`/`replyChannel`
    // would have (it is built from exactly those, plus `turnId`, `sessionId`,
    // `taint` and `suspend` — see `toolContext` above), so the handler gets one
    // object with the whole contract rather than two overlapping ones.
    // The question is an in-memory candidate until the call's outcome is
    // recorded. A failed result write must not arm a publishable wait.
    const candidate: { wait?: WaitSpec } = {};
    const workContext =
      isWorkMessage && workBatch !== undefined
        ? {
            workMessage: workMessagePort(deps, input, call, workBatch),
            suspend: (spec: WaitSpec) => {
              candidate.wait = spec;
            },
          }
        : {};
    // Il checkpoint dell'albero, **dopo** ogni verdetto (allow, draft, ask già
    // approvato) e **prima** che l'handler tocchi il mondo: copre anche ciò che
    // fa un comando di shell, che il journal per-file non sa nominare. Se non si
    // riesce a prenderlo l'effetto parte lo stesso — l'owner ha già detto sì, e
    // questo livello non allarga né stringe nessun permesso — ma il risultato
    // lo dice, così il modello non promette un `/annulla` che non c'è.
    const checkpointNote =
      treeNote !== ''
        ? treeNote
        : await takeCheckpoint(deps, ctx, call, capability, span, intent.fresh, tool, args);
    const grezzo = await eseguiConRitentativi(
      tool,
      args,
      {
        ...ctx,
        ...workContext,
        signal: input.signal,
        ...(risolto === undefined ? {} : { effectPath: risolto }),
        ...(risoltiMolti === undefined ? {} : { effectPaths: risoltiMolti }),
        ...(approvedScope === undefined ? {} : { approvedScope }),
      },
      decl?.rerunnable === true,
      call.name,
      input.onProgress,
      input.signal,
    );
    const outcome =
      checkpointNote === ''
        ? grezzo
        : { ...grezzo, content: `${grezzo.content}\n${checkpointNote}` };
    // Unconditional. The `!== undefined` guard that used to stand here was the
    // whole defect: it turned "this tool said nothing about provenance" into
    // "this tool brought nothing in". `raiseTaint` only ever raises, so a tool
    // that honestly reports 0 costs the turn nothing.
    //
    // Il nome accanto al numero (ADR-0075 punto 4): quando è *questo* risultato
    // ad alzare il livello, è questo il nome che comparirà nel prompt del
    // prossimo `ask`. Non è un secondo registro — vedi `PermissionSnapshot`.
    applyTaint(outcome.tier, `il risultato di ${call.name}`);
    // The write boundary (owner, 2026-08-17; ADR-0048): every sink a tool
    // result reaches from here — the durable record, the session JSONL, and
    // the `tool_result` that later gets persisted into `turns.messages` by
    // `closeRecord`/checkpoint — reads this one value. Redacting once, here,
    // before any of the three, is provably sufficient (P34-2): none of
    // `endToolCall`, `SessionStore.append` or `TurnStore.finish` transforms
    // `content` again, they store exactly what they are given. This is a
    // best-effort text scan (class 3, `redact.ts`), not the structural
    // guarantee — a backend-known secret never reaches this variable in the
    // first place, because no tool handler ever calls `readSecret`.
    const safeContent = redactText(outcome.content);
    // La provenienza, dalla stessa stringa che finisce nel prompt e nei tre
    // sink: se il modello vedrà questi byte, allora sono entrati nel turno, e
    // un URL copiato da qui non è un URL composto (`DecisionRequest.quoted`).
    // Da `safeContent` e non da `outcome.content`, così ciò che è stato
    // oscurato non può essere «citato» da una richiesta successiva.
    // Con la capability di chi li ha portati: solo il web aperto rende una
    // URL «citata» per il gate di egress — un risultato dal disco tier-2 (o
    // da qualunque altro tool fuori dalla classe web) entra e alza il taint,
    // ma non fabbrica provenienza owner (lane #624 + #641, F5).
    snapshot.recordInput(safeContent, tool.capability);
    /**
     * The failure twin of `giaFatte`, read **before** this call's own row is
     * written — same reason: the count has to mean "how many times before",
     * not "including now". Unlike `giaFatte` it cannot be read before the
     * handler runs, because "identical" here includes this call's own error
     * content (`identicalFailuresDone`'s own comment says why: two failures
     * with the same args can hit different walls, and only a matching
     * `content` says they are the same wall). `0` on a success, since there
     * is nothing to compare.
     */
    let fallimentiIdentici = 0;
    if (outcome.isError === true) {
      try {
        fallimentiIdentici = deps.turns.identicalFailuresDone(
          ctx.turnId,
          call.name,
          args,
          safeContent,
        );
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        ctx.durability?.fail(reason);
        span.setAttributes({ 'muffin.turn.record_error': reason });
      }
    }
    // The outcome and the taint it dragged in, in one transaction: a tier-3
    // result raises the turn's taint, and the two facts must not be able to
    // land apart — a record that had read the web at a tier saying it had not
    // is the privilege escalation this table exists to prevent.
    //
    // `ctx.turnId`, not `parent.traceId`: they agree on a fresh turn, but on a
    // **resumed** one the span is a child of a remote parent, so its trace id
    // names the trace and not the row (ADR-0047 §Reversibilità). And with
    // `tier` required on `ToolOutcome` (ADR-0044) the row can no longer be
    // written with the tier absent, which is the version of that same argument
    // one level down: a resumed turn cannot inherit a provenance nobody stated.
    const outcomeRecorded = recordOutcome(
      deps,
      ctx.turnId,
      span,
      call.id,
      {
        content: safeContent,
        isError: outcome.isError === true,
        tier: outcome.tier,
      },
      ctx,
    );
    let sessionRecorded = true;
    try {
      deps.sessions.append(input.session, {
        role: 'tool',
        content: safeContent,
        toolCallId: call.id,
        toolName: call.name,
        surface: input.surface,
        createdAt: (deps.now ?? (() => new Date()))().toISOString(),
        traceId: parent.traceId,
        // The outcome's own declared provenance — not reinjected as history by
        // `buildContext` today (it filters to user/assistant only), set anyway
        // so the row is never a silent "clean" for whatever reads it next.
        tier: outcome.tier,
      } satisfies SessionMessage);
    } catch (error) {
      sessionRecorded = false;
      const reason = error instanceof Error ? error.message : String(error);
      ctx.durability?.fail(reason);
      span.setAttributes({ 'muffin.session.record_error': reason });
    }
    const durabilityFailure = ctx.durability?.failure() ?? null;
    const resultIsError = outcome.isError === true || !outcomeRecorded || !sessionRecorded;
    const questionNotArmed =
      candidate.wait !== undefined && (resultIsError || durabilityFailure !== null);
    if (candidate.wait !== undefined && !questionNotArmed) ctx.suspend(candidate.wait);
    span.end({ status: resultIsError ? 'error' : 'ok' });
    emitToolEnd(resultIsError);
    if (giaFatte > 0 && outcome.isError !== true) {
      span.setAttributes({ 'muffin.tool.repeated': giaFatte });
    }
    if (fallimentiIdentici > 0) {
      span.setAttributes({ 'muffin.tool.repeated_failure': fallimentiIdentici });
    }
    return {
      type: 'tool_result',
      toolCallId: call.id,
      /**
       * L'avviso viaggia con il risultato, e **solo** con il risultato.
       *
       * `recordOutcome` e `sessions.append` qui sopra hanno gia ricevuto
       * `safeContent`: la riga durevole di `turn_tool_calls` e la sessione
       * restano quello che il tool ha davvero detto. Un avviso scritto li
       * dentro sarebbe testo che il tool non ha prodotto, in un registro il
       * cui unico compito e dire cosa ha prodotto.
       *
       * Attaccato al risultato e non spedito come messaggio a parte perche un
       * messaggio a parte non e trasportabile: sul percorso openai-compat il
       * testo di un messaggio utente viene emesso **prima** dei suoi
       * `tool_result` (`agent/providers/openai-compat.ts`), quindi finirebbe
       * fra la chiamata dell'assistente e le sue risposte — che quel protocollo
       * non ammette. Qui invece e dove il modello sta gia guardando.
       *
       * I due avvisi sono a esclusione reciproca per costruzione: `giaFatte`
       * conta solo righe con `is_error = 0`, `fallimentiIdentici` solo righe
       * con `is_error = 1`, e questa stessa chiamata e o l'uno o l'altro.
       */
      content: questionNotArmed
        ? 'The question was not sent: the wait could not be recorded. Continue without waiting.'
        : !outcomeRecorded
          ? `${safeContent}\n\nL'azione potrebbe essere riuscita, ma non ho potuto salvarne l'esito. Non eseguirò altre chiamate agli strumenti in questo turno.`
          : !sessionRecorded
            ? `${safeContent}\n\nL'esito è nel record del turno, ma non nella trascrizione. La persistenza è degradata e non eseguirò altre chiamate agli strumenti in questo turno.`
            : durabilityFailure !== null
              ? `${safeContent}\n\nLa persistenza è degradata; non eseguirò altre chiamate agli strumenti in questo turno.`
              : giaFatte > 0 && outcome.isError !== true
                ? `${safeContent}\n\n${avvisoRipetizione(call.name, giaFatte)}`
                : fallimentiIdentici > 0
                  ? `${safeContent}\n\n${avvisoFallimentoRipetuto(call.name, fallimentiIdentici)}`
                  : safeContent,
      ...(resultIsError || questionNotArmed ? { isError: true } : {}),
    };
  } catch (error) {
    // A failing tool is information for the model, not a crash for the turn.
    // Redacted for the same reason and at the same boundary as the success
    // path above: an error can carry a header or a query string right back
    // out (`http_get` against a URL the model built), and this is the one
    // point that covers the durable record, the session and `turns.messages`
    // for the failure exit too.
    const detail = redactText(error instanceof Error ? error.message : String(error));
    // Same counter as the success path's error exit, read before this call's
    // own row lands, for the same reason: `identicalFailuresDone` compares
    // `content` too, and `detail` is this call's content.
    let fallimentiIdentici = 0;
    try {
      fallimentiIdentici = deps.turns.identicalFailuresDone(ctx.turnId, call.name, args, detail);
    } catch (readError) {
      const reason = readError instanceof Error ? readError.message : String(readError);
      ctx.durability?.fail(reason);
      span.setAttributes({ 'muffin.turn.record_error': reason });
    }
    // Unconditional, and the same call the success path makes a few lines up
    // — a judge's round-1 finding was that this branch never raised taint at
    // all, so a handler that threw was invisible to the ledger no matter whose
    // words `detail` carried. `tool.throwTier` is this tool's own declared
    // answer for its failure exit, the same way `outcome.tier` is its answer
    // for success; neither is guessed here.
    applyTaint(tool.throwTier, `l'errore di ${call.name}`);
    // And an outcome all the same: a handler that threw *came back*, so the
    // call is decided, not uncertain. Leaving the intent row open here would
    // make every failed tool call look like one that might still have landed.
    // `ctx.turnId` for the same reason as the success path above; `tier:
    // tool.throwTier`, never `undefined` — the record and the taint it
    // produced must agree, exactly as ADR-0044 requires of the success path.
    const outcomeRecorded = recordOutcome(
      deps,
      ctx.turnId,
      span,
      call.id,
      {
        content: detail,
        isError: true,
        tier: tool.throwTier,
      },
      ctx,
    );
    span.end({ status: 'error', error: detail });
    emitToolEnd(true);
    if (fallimentiIdentici > 0) {
      span.setAttributes({ 'muffin.tool.repeated_failure': fallimentiIdentici });
    }
    return {
      type: 'tool_result',
      toolCallId: call.id,
      content: !outcomeRecorded
        ? `${detail}\n\nL'azione potrebbe aver avuto effetto, ma non ho potuto salvarne l'esito. Non eseguirò altre chiamate agli strumenti in questo turno.`
        : ctx.durability?.failure() != null
          ? `${detail}\n\nLa persistenza è degradata; non eseguirò altre chiamate agli strumenti in questo turno.`
          : fallimentiIdentici > 0
            ? `${detail}\n\n${avvisoFallimentoRipetuto(call.name, fallimentiIdentici)}`
            : detail,
      isError: true,
    };
  }
}

/**
 * The write-ahead half — a gate now, not a courtesy.
 *
 * This used to swallow the failure the same way `checkpoint` swallows its
 * own, on the reasoning that a tool which goes on to work must not be turned
 * into a failed turn by a bookkeeping write. That reasoning missed what a lost
 * write actually costs here: with the handler left free to run anyway, a
 * missing intent row stopped meaning "never started" and started meaning
 * "started, but its own receipt did not survive" — for a non-rerunnable tool,
 * exactly the ambiguity this row exists to remove (ADR-0042). DAY-1 readiness
 * names this property "EFFECT WAL": no side effect may start unless its
 * intent is durable first, and "I tried to record it and carried on anyway"
 * does not satisfy that. So the failure is returned instead, and the caller
 * below refuses the call rather than guess which way is safe to fail.
 */
/**
 * L'avviso, in italiano e in una riga: e testo per il modello, non un log.
 *
 * Dice il numero perche «di nuovo» e «per la terza volta» chiedono due cose
 * diverse, e nomina l'uscita — cambiare argomenti o rispondere — perche un
 * avviso senza una via d'uscita e solo rumore in mezzo a un risultato.
 */
function avvisoRipetizione(tool: string, giaFatte: number): string {
  const volte = giaFatte === 1 ? 'una volta' : `${giaFatte} volte`;
  return (
    `[in questo turno hai gia chiamato \`${tool}\` ${volte} con gli stessi argomenti, ` +
    `e la risposta e la stessa. Se ti serve altro cambia argomenti; altrimenti rispondi con quello che hai.]`
  );
}

/**
 * La meta gemella per il fallimento — stessa forma, non lo stesso testo.
 *
 * Non ripete l'errore: il tool l'ha gia detto nel contenuto appena sopra
 * questo avviso, e ridirlo sarebbe rumore che nasconde l'unica cosa che
 * l'avviso deve aggiungere — che e gia successo, e cosa lo farebbe smettere.
 */
function avvisoFallimentoRipetuto(tool: string, fallimentiIdentici: number): string {
  const volte = fallimentiIdentici === 1 ? 'una volta' : `${fallimentiIdentici} volte`;
  return (
    `[in questo turno hai gia chiamato \`${tool}\` ${volte} con gli stessi argomenti e hai gia avuto ` +
    `questo stesso errore. Ripetere non lo cambia: cambia argomenti, prova un'altra via, o fermati e ` +
    `spiega il blocco invece di riprovare.]`
  );
}

/**
 * Quanto del riassunto degli argomenti finisce nel registro.
 *
 * Il ramo `ask` non taglia — l'owner deve vedere intero il comando che sta per
 * approvare (D12-min) — ma quella riga vive un istante, mentre questa resta e
 * viene stampata in elenco. 300 caratteri tengono un comando di shell vero e
 * fermano un `content` incollato negli argomenti.
 */
const MAX_RESOURCE_CHARS = 300;

/**
 * Su cosa ha agito questa chiamata, come lo dirà il registro.
 *
 * L'ordine è: il percorso risolto se il ramo `draft` ne ha preso uno (è il
 * file vero, non l'argomento del modello), poi la risorsa che il kernel ha
 * giudicato, poi — per una capability senza risorsa — gli argomenti riassunti
 * dalla stessa funzione che il ramo `ask` mostra all'owner. `redactText` su
 * ogni ramo, mai su nessuno solo.
 */
function effectResource(
  risolto: string | undefined,
  resource: ReturnType<typeof resourceFor>,
  args: unknown,
): string | null {
  if (risolto !== undefined) return redactText(risolto);
  if (resource.kind !== 'none') return redactText(resource.value);
  const riassunto = summarizeCallArgs(args);
  return riassunto === undefined ? null : redactText(riassunto.slice(0, MAX_RESOURCE_CHARS));
}

/**
 * Il checkpoint pre-effetto (`core/checkpoint`), per le capability che cambiano
 * il workspace. Torna la riga da accodare al risultato quando il checkpoint non
 * si è potuto prendere, altrimenti `''`. Non lancia mai: un guasto qui è un
 * `/annulla` in meno, mai un turno in meno.
 */
async function takeCheckpoint(
  deps: LoopDeps,
  ctx: ToolContext,
  call: { id: string },
  capability: string,
  span: SpanHandle,
  freshIntent: boolean,
  tool?: RegisteredTool,
  args?: Record<string, unknown>,
): Promise<string> {
  const cp = deps.checkpoints;
  if (cp === undefined || !cp.covers(capability)) return '';
  // The exact root this call may change (workspace by default, the granted
  // project/worktree root when the tool declares one): one shadow-git
  // mechanism, per root, never a workspace checkpoint standing in for a
  // project tree it does not contain.
  let roots: (string | undefined)[] = [undefined];
  try {
    const resolved = tool?.checkpointRoot?.(args ?? {}, ctx);
    if (resolved !== undefined) {
      roots = [...(typeof resolved === 'string' ? [resolved] : resolved)];
    }
  } catch {
    roots = [undefined];
  }
  const notes: string[] = [];
  for (const root of roots) {
    notes.push(await takeCheckpointAt(cp, deps, ctx, call, capability, span, freshIntent, root));
  }
  return notes.filter((n) => n !== '').join('\n');
}

async function takeCheckpointAt(
  cp: NonNullable<LoopDeps['checkpoints']>,
  deps: LoopDeps,
  ctx: ToolContext,
  call: { id: string },
  capability: string,
  span: SpanHandle,
  freshIntent: boolean,
  root: string | undefined,
): Promise<string> {
  try {
    // At this point the current intent is already committed. Any other covered
    // intent could already have touched the tree (including an open intent
    // from a previous lease). A repeated insertion is uncertain even if its
    // call is the only one. Neither clocks nor call-id ordering prove history.
    const covered = deps.turns
      .effectIntents(ctx.turnId)
      .filter((entry) => cp.covers(entry.capability));
    const mayStartTurn =
      freshIntent &&
      covered.length === 1 &&
      covered[0]?.callId === call.id &&
      covered[0]?.capability === capability;
    const out = await cp.before({
      turnId: ctx.turnId,
      callId: call.id,
      capability,
      mayStartTurn,
      ...(root === undefined ? {} : { root }),
    });
    if (out.ok) {
      const incomplete = [...out.skipped, ...out.omitted];
      if (incomplete.length > 0) {
        span.setAttributes({ 'muffin.checkpoint.skipped_files': incomplete.length });
        return `[checkpoint incompleto${root === undefined ? '' : ` per ${root}`}: ${incomplete.slice(0, 5).join(', ')}${incomplete.length > 5 ? ` (+${incomplete.length - 5})` : ''} non coperti da /annulla]`;
      }
      return '';
    }
    span.setAttributes({ 'muffin.checkpoint.failed': out.reason });
    return `[nessun checkpoint (${out.reason}: ${out.detail}): /annulla può usare solo le copie per-file disponibili]`;
  } catch (error) {
    span.setAttributes({ 'muffin.checkpoint.failed': 'exception' });
    return `[nessun checkpoint (${error instanceof Error ? error.message : String(error)}): /annulla può usare solo le copie per-file disponibili]`;
  }
}

function recordIntent(
  deps: LoopDeps,
  turnId: string,
  span: SpanHandle,
  call: {
    callId: string;
    tool: string;
    capability: string;
    rerunnable: boolean;
    args: unknown;
    effect: EffectMetadata;
  },
  ctx: ToolContext,
): { ok: true; fresh: boolean } | { ok: false; detail: string } {
  try {
    return { ok: true, fresh: deps.turns.startToolCall(turnId, call) };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    ctx.durability?.fail(detail);
    span.setAttributes({ 'muffin.turn.record_error': detail });
    return { ok: false, detail };
  }
}

/**
 * The outcome write — failure still swallowed, deliberately asymmetric with
 * `recordIntent` above. A tool that already worked must not be turned into a
 * failed turn by a bookkeeping write on the way out, and what a lost write
 * costs here is stated where it lands: a missing outcome row reads as "maybe
 * done" (the resume is too careful, which is the harmless direction) —
 * never as "not started", which would be the false reading.
 */
function recordOutcome(
  deps: LoopDeps,
  turnId: string,
  span: SpanHandle,
  callId: string,
  // `tier` is never `undefined` at either call site any more (ADR-0044's own
  // field on success, `throwTier` on the catch path below) — narrowed to match
  // so a third call site could not reintroduce the omission silently.
  result: { content: string; isError: boolean; tier: TrustTier },
  ctx: ToolContext,
): boolean {
  try {
    deps.turns.endToolCall(turnId, callId, result);
    return true;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    ctx.durability?.fail(reason);
    span.setAttributes({
      'muffin.turn.record_error': reason,
    });
    return false;
  }
}
