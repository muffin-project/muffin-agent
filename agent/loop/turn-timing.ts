/**
 * Turn meter + history budget (#1325). No special paths: the owner
 * ruled out greeting classifiers and fast lanes — judgment and path
 * belong to the model, deterministic code only for
 * authority/privacy/security. Latency comes from the ordinary loop
 * being lean for every turn alike:
 *
 *  - verbatim history trimmed to a declared estimated-token budget
 *    (the 40-turn window had no token cap and could dominate the
 *    request; fresh greeting context measured ~4.5–9k tokens, audit
 *    2026-12-29), compiled state kept whole;
 *  - deferred tool discovery / minimal core menu (existing);
 *  - ack + streaming presence (existing), foreground fairness: a
 *    queued owner DM is acked at once and starts when the model lane
 *    frees, not at the next gateway tick;
 *  - this meter: phase timings on the turn span and in `/debug`, so
 *    «dove vanno i secondi» is measured, not guessed.
 */

/**
 * One measured turn, split where the seconds actually went. `modelMs`
 * is provider time as the loop itself timed it: completed rounds
 * (`TurnEvent` `model`), failed attempts and the effective waits
 * before a provider retry (declared `inMs` clamped to the turn, so
 * an abort inside the wait attributes only what was waited) —
 * never dumped into the remainder, never past `totalMs`.
 * `toolMs` is the wall-clock union of the tool intervals
 * (`tool_end.ms` anchored at its arrival), so parallel tools are
 * counted once, not summed past the turn's own total. `otherMs` is
 * the remainder — context assembly, recall, bookkeeping — labelled
 * as a remainder, never dressed up as a precise phase it is not.
 */
export type TurnTiming = {
  totalMs: number;
  modelMs: number;
  toolMs: number;
  otherMs: number;
  /** Served model (`event.model` of the last round) when one completed; else the requested one. */
  model: string;
  /** True when `model` is who actually served, false when no round completed. */
  modelServed?: boolean | undefined;
  at: string;
  /** Tool names the turn actually called, in order. Names only, never args. */
  toolsCalled?: string[] | undefined;
  /** Provider-reported input tokens of the last model round: the real context size. */
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  /** Provider retries (transport / empty answer), counted apart from tool retries. */
  providerRetries?: number | undefined;
  /** Tool retries, counted apart from provider retries. */
  toolRetries?: number | undefined;
  /** Tool calls that ended in error. */
  toolsFailed?: number | undefined;
  /** Terminal reason when the turn did not simply answer. */
  outcome?: string | undefined;
  /** Compiled state block was included in this turn's context. */
  stateIncluded?: boolean | undefined;
  /** Tool specs exposed to the model this turn. */
  toolsExposed?: number | undefined;
};

export type TurnContextFacts = { stateIncluded: boolean; toolsExposed: number };

export type TurnTimingRegistry = {
  record(timing: TurnTiming): void;
  last(): TurnTiming | undefined;
  /**
   * Engine-side context facts, bound to the turn that produced them.
   * A bare slot would let a job (or the previous turn) pollute the
   * next owner turn's `/debug` line with stale facts.
   */
  noteContext(turnId: string, facts: TurnContextFacts): void;
  /** Read-and-consume the facts noted for exactly this turn, if any. */
  context(turnId: string): TurnContextFacts | undefined;
  /** Turn totals this process measured, for p50/p95 in /debug. */
  totals(): number[];
};

/** In-memory, per-process: the last measured owner turn this process ran. */
export function createTurnTimingRegistry(): TurnTimingRegistry {
  let last: TurnTiming | undefined;
  const contexts = new Map<string, TurnContextFacts>();
  const totals: number[] = [];
  return {
    record(timing) {
      last = timing;
      totals.push(timing.totalMs);
      if (totals.length > 100) totals.shift();
    },
    last: () => last,
    noteContext(turnId, facts) {
      contexts.set(turnId, facts);
      // A turn that dies between note and record must not leak its
      // entry for the life of the process.
      while (contexts.size > 16) {
        const oldest = contexts.keys().next().value;
        if (oldest === undefined) break;
        contexts.delete(oldest);
      }
    },
    context(turnId) {
      const facts = contexts.get(turnId);
      contexts.delete(turnId);
      return facts;
    },
    totals: () => [...totals],
  };
}

/** The progress-event fields the meter reads; `TurnEvent` satisfies it structurally. */
export type MeterEvent = {
  type: string;
  ms?: number | undefined;
  inMs?: number | undefined;
  model?: string | undefined;
  name?: string | undefined;
  isError?: boolean | undefined;
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
};

/**
 * Accumulates one turn's split from the same progress events the
 * surface sees. Pure given the arrival clock, so parallel tools,
 * provider retries and the served model are testable without timers.
 */
export function createTurnMeter(startedAtMs: number) {
  let modelMs = 0;
  let providerRetries = 0;
  let toolRetries = 0;
  let toolsFailed = 0;
  let servedModel: string | undefined;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  const toolsCalled: string[] = [];
  const toolIntervals: [number, number][] = [];
  // Declared provider-retry waits as intervals, not sums: the wait is
  // announced before it happens (`inMs`), and an abort during it means
  // only part of it was ever waited. Summing `inMs` at observe time
  // attributed a 60s Retry-After to a turn the owner stopped after 2s
  // — `modelMs` past the turn's own total.
  const providerWaitIntervals: [number, number][] = [];
  return {
    observe(event: MeterEvent, atMs: number): void {
      switch (event.type) {
        case 'model':
          modelMs += event.ms ?? 0;
          if (event.model !== undefined) servedModel = event.model;
          inputTokens = event.inputTokens;
          outputTokens = event.outputTokens;
          break;
        case 'model_retry':
          // Failed attempt (`ms`, 0 when the `model` event already
          // counted it) is provider time already spent; the declared
          // wait (`inMs`) is an interval starting now, clamped at
          // finish to the wait actually waited — an abort inside the
          // wait cuts it, exactly like a tool-retry wait below.
          providerRetries += 1;
          modelMs += event.ms ?? 0;
          providerWaitIntervals.push([atMs, atMs + Math.max(0, event.inMs ?? 0)]);
          break;
        case 'model_failed':
          modelMs += event.ms ?? 0;
          break;
        case 'tool_start':
          if (event.name !== undefined) toolsCalled.push(event.name);
          break;
        case 'tool_end': {
          if (event.isError === true) toolsFailed += 1;
          const ms = Math.max(0, event.ms ?? 0);
          toolIntervals.push([atMs - ms, atMs]);
          break;
        }
        case 'tool_retry':
          toolRetries += 1;
          toolIntervals.push([atMs, atMs + Math.max(0, event.inMs ?? 0)]);
          break;
        default:
          break;
      }
    },
    finish(
      atMs: number,
      requestedModel: string,
      outcome: string,
      context: TurnContextFacts | undefined,
    ): TurnTiming {
      const totalMs = Math.max(0, atMs - startedAtMs);
      // Wall union, clamped to the turn: parallel tools overlap, and
      // a retry wait (provider or tool) cut short by the turn ending
      // — abort included — is not time the owner actually waited
      // past the end. Only the effective wait is attributed.
      const wallUnion = (intervals: [number, number][]): number => {
        let sum = 0;
        let cursor = Number.NEGATIVE_INFINITY;
        const sorted = intervals
          .map(([a, b]): [number, number] => [Math.max(a, startedAtMs), Math.min(b, atMs)])
          .filter(([a, b]) => b > a)
          .sort((x, y) => x[0] - y[0]);
        for (const [a, b] of sorted) {
          const from = Math.max(a, cursor);
          if (b > from) sum += b - from;
          cursor = Math.max(cursor, b);
        }
        return sum;
      };
      const toolMs = wallUnion(toolIntervals);
      // Provider attempts plus the effective retry waits. Clamped to
      // the turn's own wall: a phase split that exceeds the total it
      // splits is a lie whatever the clocks did.
      const providerMs = Math.min(totalMs, modelMs + wallUnion(providerWaitIntervals));
      return {
        totalMs,
        modelMs: providerMs,
        toolMs,
        otherMs: Math.max(0, totalMs - providerMs - toolMs),
        model: servedModel ?? requestedModel,
        modelServed: servedModel !== undefined,
        at: new Date(atMs).toISOString(),
        toolsCalled,
        ...(inputTokens === undefined ? {} : { inputTokens }),
        ...(outputTokens === undefined ? {} : { outputTokens }),
        providerRetries,
        toolRetries,
        toolsFailed,
        outcome,
        ...(context === undefined
          ? {}
          : { stateIncluded: context.stateIncluded, toolsExposed: context.toolsExposed }),
      };
    },
  };
}

const seconds = (ms: number): string =>
  ms < 1_000 ? `${Math.round(ms)} ms` : `${(ms / 1_000).toFixed(1).replace('.', ',')} s`;

export type DiagnosticFacts = {
  /** The main-lane model id the next ordinary turn would ask for. */
  model: string;
  /** Provider kind of the main lane, when known. */
  providerKind?: string | undefined;
  /** Main-lane base URL, when known — named only to recognise OpenRouter. */
  providerBaseUrl?: string | undefined;
  /** The light (memory) lane's model, when known. */
  lightModel?: string | undefined;
  last?: TurnTiming | undefined;
};

/**
 * Plain-words model/lane/last-turn lines for `/debug`, rendered from
 * the same live facts the loop dispatches with (`deps.model` /
 * `runtimeInfo`, refreshed per turn). In chat the model answers
 * «che modello sei» itself — model and lane are in its context and
 * `sys_inspect` behind it; this is the command surface, not a
 * special chat path.
 */
export function renderDiagnostic(facts: DiagnosticFacts): string {
  const free = facts.model === 'openrouter/free' || facts.model.endsWith(':free');
  const openRouter =
    facts.providerBaseUrl !== undefined &&
    /(^|\.)openrouter\.ai$/i.test(safeHost(facts.providerBaseUrl));
  const lane = openRouter
    ? `lane principale su OpenRouter${free ? ' (rotta free: la coda è quella dei modelli gratuiti, ed è di solito la parte lenta)' : ''}`
    : `lane principale${facts.providerKind ? ` (${facts.providerKind})` : ''}`;
  const lines = [
    `Modello: ${facts.model}, ${lane}.`,
    'È la lane con cui ti rispondo in chat; la lane light serve solo alla memoria (estrazione e ricerca), non alle risposte.',
  ];
  if (facts.lightModel !== undefined && facts.lightModel !== facts.model)
    lines.push(`Lane light (memoria): ${facts.lightModel}.`);
  if (facts.last === undefined) {
    lines.push(
      'Non ho ancora un turno misurato in questo processo: dal prossimo, qui ti dico dove sono andati i secondi.',
    );
  } else {
    const t = facts.last;
    const parts = [
      `modello/provider ${seconds(t.modelMs)}`,
      ...(t.toolMs > 0 ? [`tool ${seconds(t.toolMs)}`] : []),
      `contesto e resto ${seconds(t.otherMs)}`,
    ];
    lines.push(
      `Ultimo turno misurato: ${seconds(t.totalMs)} in tutto — ${parts.join(', ')} (modello ${t.modelServed === false ? 'richiesto' : 'servito'} ${t.model}).`,
    );
    if (t.modelMs >= t.totalMs / 2)
      lines.push(
        'La maggior parte del tempo è attesa del provider, non lavoro mio: contesto e stato sono locali e veloci.',
      );
  }
  return lines.join('\n');
}

export type DoctorCheckLine = {
  name: string;
  level: 'ok' | 'warn' | 'fail';
  detail: string;
  remedy?: string | undefined;
};

export type DebugFacts = DiagnosticFacts & {
  /** Turn totals measured this process, for p50/p95. */
  totals?: number[] | undefined;
  /** Offline doctor checks, when the surface could run them. */
  doctor?: DoctorCheckLine[] | undefined;
  /** Safe-mode / degraded state, when active. */
  safeMode?: string | null | undefined;
  /**
   * Provider-chain snapshots per lane (#1342), read fresh by the surface
   * from config + home. When present they own the model the report names
   * (the next link's, not the configured primary's) and the chain section
   * of `/debug dettaglio`. Type-only: this module stays runtime-pure.
   */
  chains?: readonly import('../../core/config/chain-describe.js').ChainSnapshot[] | undefined;
};

/**
 * `/debug` (#1325): plain words by default, technical detail only on
 * request (`/debug dettaglio`). Owner-private only — the connector
 * gates it like `/riavvia`. Doctor details/remedies are third-party
 * text (probe errors carry paths and URLs): like `sys_inspect`'s
 * check lines, they never reach the surface raw — paths and URLs
 * are redacted here, whatever the caller handed in. Fix actions are
 * offered, never run: each needs the owner's explicit consent
 * through its own command.
 */
export function redactDoctorText(text: string): string {
  return (
    text
      // Scheme URLs whole, query (and any token in it) included.
      .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]')
      // Schemeless URLs: host with a port, path or query
      // (`openrouter.ai/api/v1?token=…`, `localhost:11434/api`,
      // `127.0.0.1:11434/api`), optional userinfo, and bare hosts on a
      // known TLD. The TLD list is what keeps `config.json` /
      // `gateway.err` / `Node.js` out of this arm — those are paths or
      // prose, handled below or left alone.
      .replace(
        /\b(?:[^\s/@:]+(?::[^\s/@]*)?@)?(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|(?:[a-z0-9-]+\.)+[a-z]{2,})(?::\d+(?:[/?#]\S*)?|[/?#]\S*)/gi,
        '[url]',
      )
      .replace(
        /\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|ai|dev|app|it|eu|co|me|info|cloud|site|online|tech)\b(?::\d+)?(?:[/?#]\S*)?/gi,
        '[url]',
      )
      // A bare credential assignment the URL arms did not swallow.
      .replace(/\b(token|api[_-]?key|secret|password)\s*[:=]\s*\S+/gi, '$1=[redacted]')
      // Windows paths, absolute and relative.
      .replace(/\b[A-Za-z]:\\[^\s]+/g, '[percorso]')
      .replace(/(?:[\w.@%+=,-]+\\)+[\w.@%+=,-]*/g, '[percorso]')
      // Unix paths: absolute, `~/`, `./`, `../` — and relative paths
      // with at least one slash (`config/muffin.json`,
      // `data/logs/gateway.err`), which the absolute-only rule leaked.
      .replace(
        /(?:(?:~|\.{1,2})?\/|\b[\w.@%+=,-]+\/)(?:[\w.@%+=,-]+\/)*[\w.@%+=,-]*/g,
        '[percorso]',
      )
  );
}

type ChainSnapshot = NonNullable<DebugFacts['chains']>[number];
type ChainLink = ChainSnapshot['links'][number];
type ChainError = NonNullable<ChainSnapshot['lastError']>;

const chainWhen = (epochMs: number): string =>
  new Date(epochMs).toLocaleString('it-IT', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });

const CONNECTION_TEXT: Readonly<Record<ChainLink['connection'], string>> = {
  present: 'presente',
  missing: 'credenziale mancante',
  'auth-none': 'nessuna (auth: none)',
  'needs-login': 'login da rifare',
  'plan-limited': 'limite del piano raggiunto',
};

/** Why a lane is not simply serving from its primary, or null when it is. */
function chainDegradedReason(snapshot: ChainSnapshot): string | null {
  const primary = snapshot.links[0];
  const parts: string[] = [];
  if (snapshot.allPaused) parts.push('tutti gli anelli in pausa');
  else if (primary?.cooldown?.active === true)
    parts.push(
      `principale in pausa (${primary.cooldown.reasonText}, riprovo dalle ${chainWhen(primary.cooldown.until)}), prossimo anello ${snapshot.next.label}`,
    );
  // A pause (or every link paused) never masks a broken credential: the
  // next link's — and the primary's, when they differ — is named too, in
  // the same single line. That is the link the owner is relying on while
  // the primary is out.
  const broken = [snapshot.next, primary].filter(
    (link, i, all): link is ChainLink =>
      link !== undefined &&
      all.findIndex((other) => other?.index === link.index) === i &&
      (link.connection === 'missing' ||
        link.connection === 'needs-login' ||
        link.connection === 'plan-limited'),
  );
  for (const link of broken) {
    const who =
      link.primary && !snapshot.next.primary
        ? 'principale: '
        : !link.primary
          ? 'prossimo anello: '
          : '';
    parts.push(
      `${who}${CONNECTION_TEXT[link.connection]}${link.remedy === undefined ? '' : ` → ${link.remedy}`}`,
    );
  }
  return parts.length === 0 ? null : parts.join('; ');
}

/**
 * `/debug` semplice (#1342): the chain speaks only when degraded, and then
 * in at most one line however many lanes are affected. The full picture is
 * `/debug dettaglio`'s job.
 */
function chainDegradedLine(chains: readonly ChainSnapshot[]): string | null {
  const degraded = chains
    .map((snapshot) => ({ lane: snapshot.lane, reason: chainDegradedReason(snapshot) }))
    .filter((entry) => entry.reason !== null);
  if (degraded.length === 0) return null;
  return `Catena modelli degradata: ${degraded.map((entry) => `${entry.lane} ${entry.reason}`).join('; ')}.`;
}

function chainErrorText(error: ChainError): string {
  const who =
    error.linkIndex === undefined
      ? 'anello non più in configurazione'
      : `anello ${error.linkIndex + 1} (${error.providerLabel} · ${error.model})`;
  const parts = [
    who,
    error.kind,
    ...(error.status === undefined ? [] : [`HTTP ${error.status}`]),
    ...(error.reasonText === undefined ? [] : [error.reasonText]),
    `il ${chainWhen(error.at)}`,
  ];
  return parts.join(', ');
}

/** `/debug dettaglio` (#1342): every link, cooldown and last error, per lane. */
function chainDetailLines(chains: readonly ChainSnapshot[]): string[] {
  const lines = ['— catena modelli —'];
  for (const snapshot of chains) {
    lines.push(
      `lane ${snapshot.lane}: prossimo anello ${snapshot.next.index + 1} (${snapshot.next.label}); ` +
        `ultimo servito: ${
          snapshot.lastServed === undefined
            ? 'nessuno registrato'
            : `anello ${snapshot.lastServed.index + 1} (${snapshot.lastServed.label})`
        }`,
    );
    for (const link of snapshot.links) {
      const marks = [
        ...(link.primary ? ['principale'] : []),
        ...(link.next ? ['prossimo'] : []),
        ...(link.lastServed ? ['ultimo servito'] : []),
      ];
      const cooldown =
        link.cooldown === undefined
          ? 'nessun cooldown'
          : `cooldown ${link.cooldown.active ? 'attivo' : 'scaduto'}: ${link.cooldown.reasonText}, ` +
            `dal ${chainWhen(link.cooldown.at)} alle ${chainWhen(link.cooldown.until)}` +
            (link.cooldown.declared ? ' (orario dato dal provider)' : '');
      lines.push(
        `  ${link.index + 1}. ${link.label}${marks.length === 0 ? '' : ` [${marks.join(', ')}]`} — ` +
          `connessione: ${CONNECTION_TEXT[link.connection]}` +
          `${link.remedy === undefined ? '' : ` → ${link.remedy}`}; ${cooldown}`,
      );
    }
    lines.push(
      `  ultimo errore: ${
        snapshot.lastError === undefined ? 'nessuno registrato' : chainErrorText(snapshot.lastError)
      }`,
    );
    if (snapshot.lastFallbackError !== undefined)
      lines.push(`  ultimo rifiuto di un ripiego: ${chainErrorText(snapshot.lastFallbackError)}`);
  }
  return lines;
}

export function renderDebugReport(facts: DebugFacts, dettaglio: boolean): string {
  // With chain snapshots the report names the model the next turn will
  // actually ask for — the next link's — not the configured primary a
  // paused chain would skip (#1342).
  const main = facts.chains?.find((snapshot) => snapshot.lane === 'main');
  const light = facts.chains?.find((snapshot) => snapshot.lane === 'light');
  const diagnostic: DiagnosticFacts =
    main === undefined
      ? facts
      : {
          ...facts,
          model: main.next.model,
          providerKind: main.next.providerLabel,
          providerBaseUrl: undefined,
          lightModel: light?.next.model ?? facts.lightModel,
        };
  const lines = [renderDiagnostic(diagnostic)];
  if (facts.chains !== undefined && !dettaglio) {
    const degraded = chainDegradedLine(facts.chains);
    if (degraded !== null) lines.push(degraded);
  }
  const problems = (facts.doctor ?? []).filter((c) => c.level !== 'ok');
  if (facts.safeMode)
    lines.push(`Attenzione: sono in modalità degradata (${redactDoctorText(facts.safeMode)}).`);
  if (facts.doctor === undefined) {
    lines.push('Controlli di sistema (doctor): non disponibili da qui.');
  } else if (problems.length === 0) {
    lines.push(`Controlli di sistema (doctor): tutto ok (${facts.doctor.length} controlli).`);
  } else {
    lines.push(
      `Controlli di sistema (doctor): ${problems.length} da guardare — ${problems
        .map((c) => `${c.name}: ${redactDoctorText(c.detail)}`)
        .join('; ')}.`,
    );
    for (const c of problems)
      if (c.remedy)
        lines.push(`Per sistemare ${c.name}: ${redactDoctorText(c.remedy)} (dimmi tu se farlo).`);
  }
  const totals = [...(facts.totals ?? [])].sort((a, b) => a - b);
  if (totals.length > 0) {
    const at = (q: number) => totals[Math.min(totals.length - 1, Math.floor(q * totals.length))]!;
    lines.push(
      `Turni misurati: ${totals.length}, metà entro ${seconds(at(0.5))}, quasi tutti entro ${seconds(at(0.95))}.`,
    );
  }
  const pluginChecks = (facts.doctor ?? []).filter((c) => /plugin|capabilit/i.test(c.name));
  lines.push(
    pluginChecks.length === 0
      ? 'Plugin: nessun controllo dedicato in doctor per ora.'
      : `Plugin: ${pluginChecks.map((c) => `${c.name} ${c.level}`).join(', ')}.`,
  );
  if (!dettaglio) {
    lines.push(
      'Per il dettaglio tecnico: /debug dettaglio. Per spegnere le righe di dettaglio nei turni: /debug off.',
    );
    return lines.join('\n');
  }
  const t = facts.last;
  lines.push('— dettaglio tecnico —');
  if (t === undefined) {
    lines.push('ultimo turno: nessuno misurato in questo processo');
  } else {
    lines.push(
      `ultimo turno: totale ${Math.round(t.totalMs)} ms (modello/provider ${Math.round(t.modelMs)} ms, tool ${Math.round(t.toolMs)} ms, contesto/resto ${Math.round(t.otherMs)} ms)`,
      `modello ${t.modelServed === false ? 'richiesto (nessun giro completato)' : 'servito'}: ${t.model}; esito: ${t.outcome ?? 'answered'}; retry provider: ${t.providerRetries ?? 0}; retry tool: ${t.toolRetries ?? 0}`,
      `contesto: ${t.inputTokens ?? '?'} token in, ${t.outputTokens ?? '?'} out; stato compilato incluso: ${t.stateIncluded === undefined ? '?' : t.stateIncluded ? 'sì' : 'no'}; tool esposti: ${t.toolsExposed ?? '?'}`,
      `tool chiamati: ${(t.toolsCalled ?? []).length === 0 ? 'nessuno' : (t.toolsCalled ?? []).join(', ')}${(t.toolsFailed ?? 0) > 0 ? ` (falliti: ${t.toolsFailed})` : ''}`,
    );
  }
  if (facts.doctor !== undefined)
    lines.push(`doctor: ${facts.doctor.map((c) => `${c.name}=${c.level}`).join(' ')}`);
  if (facts.chains !== undefined) lines.push(...chainDetailLines(facts.chains));
  return lines.join('\n');
}

function safeHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/**
 * Verbatim-history budget, estimated tokens (4 chars/token, the same
 * estimator as the prefix budget). Every turn alike.
 *
 * The ceiling has one declared exception: the recent-messages floor
 * below. Six huge recent messages can exceed the budget — continuity
 * of the last exchanges wins over the cap, and the claim is exactly
 * that, no stronger.
 */
export const HISTORY_TOKEN_BUDGET = 6_000;

/**
 * Keep at least this many recent messages whatever their size
 * (before first-user alignment, which may drop orphaned replies
 * among them — those were never shown as history anyway).
 */
const HISTORY_MIN_MESSAGES = 6;

/**
 * Trim oldest-first and keep the accounting honest: every removed
 * row lands in `dropped`, including when the window had dropped
 * nothing before (`dropped: 0` in, trim cuts, `dropped > 0` out) —
 * that count is what makes `buildContext` announce the cut and
 * align the projection to the first retained user request instead
 * of opening on an orphaned assistant reply in silence.
 */
export function trimHistoryToTokenBudget<T extends { content: string; role?: string }>(
  history: { kept: T[]; dropped: number },
  budgetTokens: number = HISTORY_TOKEN_BUDGET,
): { kept: T[]; dropped: number } {
  const { kept, dropped } = history;
  let total = kept.reduce((n, m) => n + Math.ceil(m.content.length / 4), 0);
  let start = 0;
  while (total > budgetTokens && kept.length - start > HISTORY_MIN_MESSAGES) {
    total -= Math.ceil(kept[start]!.content.length / 4);
    start += 1;
  }
  if (start === 0 && dropped === 0) return history;
  // A cut happened here or upstream: align to the first user request.
  const firstUser = kept.findIndex((m, i) => i >= start && m.role === 'user');
  const aligned = firstUser < 0 ? kept.length : firstUser;
  if (aligned === 0) return history;
  return { kept: kept.slice(aligned), dropped: dropped + aligned };
}
