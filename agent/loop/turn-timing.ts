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
 * is the sum of the provider rounds the loop itself timed
 * (`TurnEvent` `model`), `toolMs` the tool rounds, and `otherMs` the
 * remainder — context assembly, recall, bookkeeping — labelled as a
 * remainder, never dressed up as a precise phase it is not.
 */
export type TurnTiming = {
  totalMs: number;
  modelMs: number;
  toolMs: number;
  otherMs: number;
  model: string;
  at: string;
  /** Tool names the turn actually called, in order. Names only, never args. */
  toolsCalled?: string[] | undefined;
  /** Provider-reported input tokens of the last model round: the real context size. */
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  /** Model retries/fallbacks the surface was told about during the turn. */
  retries?: number | undefined;
  /** Terminal reason when the turn did not simply answer. */
  outcome?: string | undefined;
  /** Compiled state block was included in this turn's context. */
  stateIncluded?: boolean | undefined;
  /** Tool specs exposed to the model this turn. */
  toolsExposed?: number | undefined;
};

export type TurnTimingRegistry = {
  record(timing: TurnTiming): void;
  last(): TurnTiming | undefined;
  /** Engine-side context facts for the turn now running; merged by `drive`. */
  noteContext(facts: { stateIncluded: boolean; toolsExposed: number }): void;
  context(): { stateIncluded: boolean; toolsExposed: number } | undefined;
  /** Turn totals this process measured, for p50/p95 in /debug. */
  totals(): number[];
};

/** In-memory, per-process: the last answered owner turn this process ran. */
export function createTurnTimingRegistry(): TurnTimingRegistry {
  let last: TurnTiming | undefined;
  let context: ReturnType<TurnTimingRegistry['context']>;
  const totals: number[] = [];
  return {
    record(timing) {
      last = timing;
      totals.push(timing.totalMs);
      if (totals.length > 100) totals.shift();
    },
    last: () => last,
    noteContext(facts) {
      context = facts;
    },
    context: () => context,
    totals: () => [...totals],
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
      `modello ${seconds(t.modelMs)}`,
      ...(t.toolMs > 0 ? [`tool ${seconds(t.toolMs)}`] : []),
      `contesto e resto ${seconds(t.otherMs)}`,
    ];
    lines.push(
      `Ultimo turno misurato: ${seconds(t.totalMs)} in tutto — ${parts.join(', ')} (modello ${t.model}).`,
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
};

/**
 * `/debug` (#1325): plain words by default, technical detail only on
 * request (`/debug dettaglio`). Owner-private only — the connector
 * gates it like `/riavvia`; this renderer additionally never receives
 * secrets, paths, args or message content, only names, counts and
 * timings. Fix actions are offered, never run: each needs the owner's
 * explicit consent through its own command.
 */
export function renderDebugReport(facts: DebugFacts, dettaglio: boolean): string {
  const lines = [renderDiagnostic(facts)];
  const problems = (facts.doctor ?? []).filter((c) => c.level !== 'ok');
  if (facts.safeMode) lines.push(`Attenzione: sono in modalità degradata (${facts.safeMode}).`);
  if (facts.doctor === undefined) {
    lines.push('Controlli di sistema (doctor): non disponibili da qui.');
  } else if (problems.length === 0) {
    lines.push(`Controlli di sistema (doctor): tutto ok (${facts.doctor.length} controlli).`);
  } else {
    lines.push(
      `Controlli di sistema (doctor): ${problems.length} da guardare — ${problems
        .map((c) => `${c.name}: ${c.detail}`)
        .join('; ')}.`,
    );
    for (const c of problems)
      if (c.remedy) lines.push(`Per sistemare ${c.name}: ${c.remedy} (dimmi tu se farlo).`);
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
      `ultimo turno: totale ${Math.round(t.totalMs)} ms = modello ${Math.round(t.modelMs)} ms + tool ${Math.round(t.toolMs)} ms + contesto/resto ${Math.round(t.otherMs)} ms`,
      `modello servito: ${t.model}; esito: ${t.outcome ?? 'answered'}; retry/fallback: ${t.retries ?? 0}`,
      `contesto: ${t.inputTokens ?? '?'} token in, ${t.outputTokens ?? '?'} out; stato compilato incluso: ${t.stateIncluded === undefined ? '?' : t.stateIncluded ? 'sì' : 'no'}; tool esposti: ${t.toolsExposed ?? '?'}`,
      `tool chiamati: ${(t.toolsCalled ?? []).length === 0 ? 'nessuno' : (t.toolsCalled ?? []).join(', ')}`,
    );
  }
  if (facts.doctor !== undefined)
    lines.push(`doctor: ${facts.doctor.map((c) => `${c.name}=${c.level}`).join(' ')}`);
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
 */
export const HISTORY_TOKEN_BUDGET = 6_000;

/** Keep at least this many recent messages whatever their size. */
const HISTORY_MIN_MESSAGES = 6;

export function trimHistoryToTokenBudget<T extends { content: string }>(
  kept: T[],
  budgetTokens: number = HISTORY_TOKEN_BUDGET,
): T[] {
  let total = kept.reduce((n, m) => n + Math.ceil(m.content.length / 4), 0);
  let start = 0;
  while (total > budgetTokens && kept.length - start > HISTORY_MIN_MESSAGES) {
    total -= Math.ceil(kept[start]!.content.length / 4);
    start += 1;
  }
  return start === 0 ? kept : kept.slice(start);
}
