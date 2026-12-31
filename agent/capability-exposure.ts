import { PrefixTrace } from './context/prefix-trace.js';

export const CAPABILITY_SEARCH_TOOL_NAME = 'capability_search';

/**
 * Volatile harness guidance shown only when the current turn is actually using
 * progressive capability projection. The full projection needs neither this
 * text nor the discovery schema.
 */
export const CAPABILITY_DISCOVERY_GUIDANCE =
  '[Il menu tool di questo turno è una proiezione parziale del catalogo autorizzato. ' +
  'Valuta separatamente ogni azione ed effetto richiesto: se anche uno solo non è coperto dai tool visibili, usa capability_search per trovare la capacità autorizzata necessaria, anche quando altri tool visibili coprono altre parti. ' +
  'Non concludere che la richiesta è completa dopo aver svolto soltanto una parte.]';

/**
 * The initial always-visible native kernel when catalogue pressure exists.
 *
 * Keep common workspace read and write operations and orientation tools visible.
 * The list only selects from the catalogue already filtered by authority.
 */
export const DEFAULT_CORE_TOOL_NAMES = [
  'fs_read',
  'fs_write',
  'fs_list',
  'fs_search',
  // The minimal coding catalogue is always visible (#1339): read/search/
  // edit/exec mapped onto the existing tools, never behind discovery.
  'fs_edit',
  'apply_patch',
  'coding_run',
  'repo_list',
  'repo_clone',
  'repo_worktree',
  'memory_search',
  'skill_read',
  // Visible whenever search is actually in the eligible catalogue, including
  // when inference has failed over to another provider. Omitting it from the
  // core is how a "cerca sul web…" turn silently reaches for composed
  // `http_get` instead.
  'web_search',
  'open_view',
] as const;

type CapabilityTool = {
  readonly capability: string;
  readonly spec: {
    readonly name: string;
    readonly description: string;
  };
};

export type CapabilityLoadResult = {
  readonly loaded: ReadonlyArray<{ name: string; capability: string }>;
  readonly matched: number;
  readonly omitted: number;
};

export type CapabilityExposureSnapshot = {
  readonly visible: readonly string[];
  readonly eligibleCount: number;
  readonly pressured: boolean;
  readonly hiddenCount: number;
};

export type CapabilityDiscoveryPort = {
  /**
   * Select schemas for the next model round. Selection is staged so the
   * provider-visible projection changes only at a model-call boundary.
   *
   * This is not an execution or authority gate: a directly named registered
   * tool still reaches the normal kernel path, preserving Muffin's existing
   * defence-in-depth rule for forbidden calls.
   */
  readonly searchAndLoad: (
    query: string,
    maxResults: number,
    firstName?: string,
  ) => CapabilityLoadResult;
  /** Apply the batch at the model boundary and return whether discovery remains available. */
  readonly activatePending: () => boolean;
};

/**
 * The tool menu of ONE session, kept between turns.
 *
 * Every provider caches a prefix of the rendered request, and the order is
 * `tools` → `system` → `messages` (Anthropic: "changes at each level invalidate
 * that level and all subsequent levels"; OpenAI: "cache reuse requires the
 * entire rendered prefix to match … changes tool names, descriptions, schemas,
 * ordering"; xAI: "any edit, removal, or reorder breaks the cache from that
 * point onward"). A menu that is rebuilt per turn — fixed core plus whatever
 * the preload picked for *this* message — therefore re-pays the whole system
 * prompt and history whenever the last two entries differ. Measured on grok-4.7
 * (live-eval 2026-12-01 §2d): hit rate 32% on turns whose menu differed from
 * the previous turn, 70–79% on turns whose menu was the same.
 *
 * So the menu is `fixed core` + `union of every tool this session has loaded`,
 * ordered by first activation, append-only: a tool is never reordered and never
 * dropped at the end of a turn. The only thing that shrinks it is `reset()`,
 * which belongs to compaction — the one moment the prefix is rewritten anyway,
 * so the cache break is already paid.
 *
 * Process memory, not disk: a restart rebuilds the menu from the core (one
 * cache miss) and the provider's own entry would be gone by then.
 */
export class SessionToolMenu {
  prefixTrace = new PrefixTrace();
  private readonly order: string[] = [];
  private lastRequest: readonly unknown[] | undefined;

  /** Tool names loaded so far, first activation first. */
  loaded(): readonly string[] {
    return this.order;
  }

  /** Appends `name` unless it is already there; never moves an existing entry. */
  remember(name: string): void {
    if (!this.order.includes(name)) this.order.push(name);
  }

  /**
   * Compaction is the only caller: the prefix is being rewritten, so the menu
   * may be rebuilt from the core without paying a break that was not already due.
   */
  reset(): void {
    this.order.length = 0;
    this.lastRequest = undefined;
    this.prefixTrace = new PrefixTrace();
  }

  /**
   * Did the tool menu of this request differ from the previous request **of the
   * session** (not of the turn)? `undefined` for the session's first request.
   * Specs are shared objects, so identity is enough and nothing is hashed or logged.
   */
  menuChangedSinceLastRequest(specs: readonly unknown[]): boolean | undefined {
    const previous = this.lastRequest;
    this.lastRequest = specs;
    if (previous === undefined) return undefined;
    return (
      previous.length !== specs.length || specs.some((spec, index) => spec !== previous[index])
    );
  }
}

/** Menus per session id, bounded so a long-lived gateway does not grow without limit. */
export class SessionToolMenus {
  private readonly bySession = new Map<string, SessionToolMenu>();
  constructor(private readonly max = 256) {}

  for(sessionId: string): SessionToolMenu {
    const existing = this.bySession.get(sessionId);
    if (existing !== undefined) {
      // Refresh recency: Map iterates in insertion order.
      this.bySession.delete(sessionId);
      this.bySession.set(sessionId, existing);
      return existing;
    }
    const fresh = new SessionToolMenu();
    this.bySession.set(sessionId, fresh);
    if (this.bySession.size > this.max) {
      const oldest = this.bySession.keys().next().value;
      if (oldest !== undefined) this.bySession.delete(oldest);
    }
    return fresh;
  }
}

export type CapabilityExposure<T extends CapabilityTool> = {
  /** Mutable only at round boundaries; runTool receives this same array. */
  readonly exposed: T[];
  readonly pressured: boolean;
  /** Current schema menu in both selective and flat mode. */
  readonly snapshot: () => CapabilityExposureSnapshot;
  readonly discovery?: CapabilityDiscoveryPort | undefined;
};

function normalized(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, ' ')
    .trim();
}

function tokens(value: string): string[] {
  return normalized(value)
    .split(/[\s._-]+/)
    .filter((token) => token.length >= 2);
}

function score(tool: CapabilityTool, query: string): number {
  const q = normalized(query);
  if (q === '') return 0;

  const name = normalized(tool.spec.name);
  const capability = normalized(tool.capability);
  const description = normalized(tool.spec.description);
  let value = 0;

  if (name === q) value += 200;
  else if (name.includes(q)) value += 100;

  if (capability === q) value += 160;
  else if (capability.includes(q)) value += 80;

  if (description.includes(q)) value += 30;

  for (const token of tokens(q)) {
    if (name.split(/[._-]+/).includes(token)) value += 30;
    else if (name.includes(token)) value += 15;

    if (capability.split(/[._-]+/).includes(token)) value += 20;
    else if (capability.includes(token)) value += 10;

    if (description.includes(token)) value += 3;
  }

  return value;
}

function takeCore<T extends CapabilityTool>(
  catalog: readonly T[],
  target: number,
  preferred: readonly string[],
): T[] {
  const picked: T[] = [];
  const names = new Set<string>();

  for (const preferredName of preferred) {
    if (picked.length >= target) break;
    const hit = catalog.find((tool) => tool.spec.name === preferredName);
    if (!hit || names.has(hit.spec.name)) continue;
    picked.push(hit);
    names.add(hit.spec.name);
  }

  for (const tool of catalog) {
    if (picked.length >= target) break;
    if (names.has(tool.spec.name)) continue;
    picked.push(tool);
    names.add(tool.spec.name);
  }

  return picked;
}

/**
 * Build one turn's model-visible tool projection from an already authority-
 * filtered catalogue.
 *
 * There is no numeric cap. Tools named in the core stay visible. Every other
 * eligible tool stays reachable: when a discovery tool exists it is not in
 * the first schema list and loads by deterministic lexical search. The
 * eligible catalogue is shown whole when discovery is absent or the turn
 * cannot use it.
 *
 * eligible must already be principal/grant filtered. Execution remains on the
 * normal tool path and therefore gets the kernel's full policy re-check.
 */
export function createCapabilityExposure<T extends CapabilityTool>(input: {
  readonly eligible: readonly T[];
  readonly discoveryTool?: T | undefined;
  readonly canDiscover?: (() => boolean) | undefined;
  readonly coreNames?: readonly string[] | undefined;
  /**
   * The session's append-only menu. Tools it already holds are exposed from the
   * first round, in the order they were first loaded; new activations are
   * appended to it. Absent: the menu is per-turn, as before.
   */
  readonly sessionMenu?: SessionToolMenu | undefined;
}): CapabilityExposure<T> {
  const discoveryName = input.discoveryTool?.spec.name;
  const catalog =
    discoveryName === undefined
      ? [...input.eligible]
      : input.eligible.filter((tool) => tool.spec.name !== discoveryName);

  const preferred = input.coreNames ?? DEFAULT_CORE_TOOL_NAMES;
  const core = takeCore(catalog, preferred.length, preferred).filter((tool) =>
    preferred.includes(tool.spec.name),
  );
  const coreNames = new Set(core.map((tool) => tool.spec.name));
  const searchable = catalog.filter((tool) => !coreNames.has(tool.spec.name));

  const discoveryTool = searchable.length === 0 ? undefined : input.discoveryTool;
  const fixed = discoveryTool === undefined ? catalog : [...core, discoveryTool];
  const loadedTools = new Map<string, T>();
  if (discoveryTool !== undefined && input.sessionMenu !== undefined) {
    // A name the session remembers but the catalogue no longer offers (a grant
    // withdrawn, a tool gone) is skipped for this request, never reordered
    // around: it stays in the session list until compaction.
    for (const name of input.sessionMenu.loaded()) {
      const tool = searchable.find((candidate) => candidate.spec.name === name);
      if (tool !== undefined) loadedTools.set(name, tool);
    }
  }
  const exposed = [...fixed, ...loadedTools.values()];
  let discoveryAvailable = discoveryTool !== undefined;
  const snapshot = (): CapabilityExposureSnapshot => ({
    visible: exposed.map((tool) => tool.spec.name),
    eligibleCount: input.eligible.length,
    pressured: discoveryAvailable,
    hiddenCount: discoveryAvailable ? searchable.length : 0,
  });

  if (discoveryTool === undefined) return { exposed, pressured: false, snapshot };

  const pending = new Map<string, T>();

  const discovery: CapabilityDiscoveryPort = {
    searchAndLoad(query, maxResults, firstName) {
      const limit = Math.max(1, Math.floor(maxResults));
      const ranked = searchable
        .map((tool, index) => ({
          tool,
          index,
          score: tool.spec.name === firstName ? Number.MAX_SAFE_INTEGER : score(tool, query),
        }))
        .filter((row) => row.score > 0)
        .sort((left, right) => right.score - left.score || left.index - right.index);

      const selected = ranked.slice(0, limit).map((row) => row.tool);
      for (const tool of selected) {
        if (!loadedTools.has(tool.spec.name)) pending.set(tool.spec.name, tool);
      }

      const loaded = selected.map((tool) => ({
        name: tool.spec.name,
        capability: tool.capability,
      }));

      return {
        loaded,
        matched: ranked.length,
        omitted: Math.max(0, ranked.length - loaded.length),
      };
    },

    activatePending() {
      const available = input.canDiscover?.() ?? true;
      const selectionChanged = pending.size > 0;
      for (const [name, tool] of pending) {
        loadedTools.set(name, tool);
        input.sessionMenu?.remember(name);
      }
      pending.clear();
      if (available !== discoveryAvailable || (available && selectionChanged)) {
        discoveryAvailable = available;
        exposed.splice(
          0,
          exposed.length,
          ...(available ? [...fixed, ...loadedTools.values()] : catalog),
        );
      }
      return discoveryAvailable;
    },
  };

  return {
    exposed,
    pressured: true,
    snapshot,
    discovery,
  };
}

/**
 * Use the same deterministic authority-filtered search to seed the first model
 * round from the task text. This is the provider-neutral fallback for models
 * that do not reliably decide to invoke the discovery meta-tool themselves.
 *
 * Later searches add to this task's selection. A tool chosen for a later
 * step, such as sending a file, stays available while other work is done.
 */
export function preloadCapabilitiesForTask<T extends CapabilityTool>(
  exposure: CapabilityExposure<T>,
  query: string,
  maxResults = 2,
  firstName?: string,
): CapabilityLoadResult | null {
  if (!exposure.pressured || exposure.discovery === undefined) return null;
  const result = exposure.discovery.searchAndLoad(query, maxResults, firstName);
  return exposure.discovery.activatePending() ? result : null;
}
