import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { createDecide } from '../core/policy/decide.js';
import { POLICY_FLOOR } from '../core/policy/matrix.js';
import type { CapabilityDecl, Principal } from '../core/policy/types.js';
import { SessionStore } from '../core/session/store.js';
import { SimpleTracer } from '../core/tracing/tracer.js';
import type { Span } from '../core/tracing/types.js';
import { TurnStore } from '../core/turns/store.js';
import { TodoStore } from '../core/turns/todo.js';
import {
  CAPABILITY_SEARCH_TOOL_NAME,
  createCapabilityExposure,
  preloadCapabilitiesForTask,
  SessionToolMenu,
  SessionToolMenus,
} from './capability-exposure.js';
import { type LoopDeps, type RegisteredTool, runTurn } from './loop.js';
import { CONSERVATIVE } from './profiles/profile.js';
import type { ChatCall, ChatResult, Provider } from './providers/types.js';
import {
  capabilityDiscoveryCapability,
  makeCapabilitySearchTool,
} from './tools/capability-search.js';

function tool(name: string, capability = name, description = name) {
  return { capability, spec: { name, description } };
}
const discovery = tool(CAPABILITY_SEARCH_TOOL_NAME, 'sys.capability_discover', 'discover');
const names = (list: readonly { spec: { name: string } }[]) => list.map((t) => t.spec.name);

describe('SessionToolMenu — the menu of a session is append-only', () => {
  const catalogue = () => [
    tool('fs_read'),
    tool('alpha_run', 'x.alpha', 'alpha runner'),
    tool('beta_run', 'x.beta', 'beta runner'),
    tool('gamma_run', 'x.gamma', 'gamma runner'),
    discovery,
  ];
  const open = (menu: SessionToolMenu) =>
    createCapabilityExposure({
      eligible: catalogue(),
      discoveryTool: discovery,
      coreNames: ['fs_read'],
      sessionMenu: menu,
    });

  it('keeps what an earlier turn loaded, in first-activation order, and only appends', () => {
    const menu = new SessionToolMenu();
    const t1 = open(menu);
    preloadCapabilitiesForTask(t1, 'alpha', 1);
    expect(names(t1.exposed)).toEqual(['fs_read', 'capability_search', 'alpha_run']);

    // Turn 2 starts with turn 1's tool already on the menu — before any preload.
    const t2 = open(menu);
    expect(names(t2.exposed)).toEqual(['fs_read', 'capability_search', 'alpha_run']);
    preloadCapabilitiesForTask(t2, 'beta', 1);
    expect(names(t2.exposed)).toEqual(['fs_read', 'capability_search', 'alpha_run', 'beta_run']);

    // Turn 3 asks for alpha again: nothing moves, nothing is added, nothing is dropped.
    const t3 = open(menu);
    const before = names(t3.exposed);
    preloadCapabilitiesForTask(t3, 'alpha', 1);
    expect(names(t3.exposed)).toEqual(before);
    expect(before).toEqual(['fs_read', 'capability_search', 'alpha_run', 'beta_run']);
  });

  it('without a session menu each turn starts from the core, as before', () => {
    const t1 = createCapabilityExposure({
      eligible: catalogue(),
      discoveryTool: discovery,
      coreNames: ['fs_read'],
    });
    preloadCapabilitiesForTask(t1, 'alpha', 1);
    const t2 = createCapabilityExposure({
      eligible: catalogue(),
      discoveryTool: discovery,
      coreNames: ['fs_read'],
    });
    expect(names(t2.exposed)).toEqual(['fs_read', 'capability_search']);
  });

  it('skips a remembered tool that is no longer eligible without reordering the rest', () => {
    const menu = new SessionToolMenu();
    menu.remember('alpha_run');
    menu.remember('beta_run');
    menu.remember('gamma_run');
    const without = catalogue().filter((t) => t.spec.name !== 'beta_run');
    const exposure = createCapabilityExposure({
      eligible: without,
      discoveryTool: discovery,
      coreNames: ['fs_read'],
      sessionMenu: menu,
    });
    expect(names(exposure.exposed)).toEqual([
      'fs_read',
      'capability_search',
      'alpha_run',
      'gamma_run',
    ]);
    expect(menu.loaded()).toEqual(['alpha_run', 'beta_run', 'gamma_run']);
  });

  it('reset (compaction) is the only thing that empties it', () => {
    const menu = new SessionToolMenu();
    preloadCapabilitiesForTask(open(menu), 'alpha', 1);
    expect(menu.loaded()).toEqual(['alpha_run']);
    menu.reset();
    expect(names(open(menu).exposed)).toEqual(['fs_read', 'capability_search']);
  });

  it('compares each request with the previous one of the session, not of the turn', () => {
    const menu = new SessionToolMenu();
    const a = { name: 'a' };
    const b = { name: 'b' };
    expect(menu.menuChangedSinceLastRequest([a])).toBeUndefined();
    expect(menu.menuChangedSinceLastRequest([a])).toBe(false);
    expect(menu.menuChangedSinceLastRequest([a, b])).toBe(true);
    expect(menu.menuChangedSinceLastRequest([b, a])).toBe(true); // a reorder counts
    expect(menu.menuChangedSinceLastRequest([b, a])).toBe(false);
  });

  it('SessionToolMenus gives one menu per session id and forgets the least recent past its bound', () => {
    const menus = new SessionToolMenus(2);
    const first = menus.for('s1');
    expect(menus.for('s1')).toBe(first);
    menus.for('s2');
    menus.for('s1'); // s1 is now the most recent
    menus.for('s3'); // evicts s2
    expect(menus.for('s1')).toBe(first);
    expect(menus.for('s2')).not.toBe(first);
  });
});

describe('the loop keeps one menu per session across turns', () => {
  const owner: Principal = { kind: 'owner', connector: 'cli', externalId: 'local' };
  const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const decl = (id: string): CapabilityDecl => ({
    id,
    effect: 'context',
    risk: 'low',
    reversible: 'yes',
    rerunnable: true,
    resourceKind: 'none',
    policyArgs: [],
    hostOnly: false,
  });
  const inert = (
    name: string,
    description: string,
  ): { tool: RegisteredTool; decl: CapabilityDecl } => {
    const d = decl(`test.${name}`);
    return {
      decl: d,
      tool: {
        capability: d.id,
        spec: { name, description, inputSchema: { type: 'object' } },
        throwTier: 0,
        handler: () => ({ content: 'ok', tier: 0 }),
      },
    };
  };

  it("later turns open with the earlier turns' tools in place; the trace flags only real changes", async () => {
    const home = mkdtempSync(join(tmpdir(), 'muffin-session-menu-'));
    const db = new DatabaseCtor(':memory:');
    const entries = [
      inert('fs_read', 'read'),
      inert('zeta_ping', 'zeta pinger'),
      inert('omega_ping', 'omega pinger'),
    ];
    const search = makeCapabilitySearchTool();
    const capabilities = new Map<string, CapabilityDecl>([
      ...entries.map((e) => [e.decl.id, e.decl] as const),
      [capabilityDiscoveryCapability.id, capabilityDiscoveryCapability],
    ]);
    const seen: ChatCall[] = [];
    const provider: Provider = {
      kind: 'openai-compat',
      chat: async (call): Promise<ChatResult> => {
        seen.push(call);
        return { text: 'ok', toolCalls: [], stopReason: 'end', usage, model: 'test-model' };
      },
    };
    const spans: Span[] = [];
    const sessions = new SessionStore(home);
    const deps: LoopDeps = {
      provider,
      profile: { ...CONSERVATIVE, maxToolsExposed: 10, recovery: [] },
      model: 'test-model',
      tools: [...entries.map((e) => e.tool), search],
      capabilities,
      decide: createDecide({
        matrix: POLICY_FLOOR,
        capabilities,
        budgetExhausted: () => false,
        hardened: true,
      }),
      tracer: new SimpleTracer({ export: (s) => void spans.push(s), flush: () => {} }),
      sessions,
      turns: new TurnStore(db),
      todos: new TodoStore(db),
      budgetExhausted: () => false,
      systemPrompts: { owner: 'Sei Muffin.', group: 'Sei Muffin, ospite.' },
    };
    const session = sessions.open('stable-menu');
    for (const text of ['zeta', 'omega', 'zeta', 'ciao']) {
      await runTurn(deps, { principal: owner, tenant: 'host', surface: 'cli', session, text });
    }
    const menus = seen.map((c) => (c.tools ?? []).map((t) => t.name));
    expect(menus[0]).toEqual(['fs_read', 'capability_search', 'zeta_ping']);
    expect(menus[1]).toEqual(['fs_read', 'capability_search', 'zeta_ping', 'omega_ping']);
    expect(menus[2]).toEqual(menus[1]);
    expect(menus[3]).toEqual(menus[1]);
    const flags = spans
      .filter((s) => s.name === 'muffin.chat_call')
      .map((s) => s.attributes['muffin.chat_call.tool_menu_changed_vs_previous_request']);
    expect(flags).toEqual([undefined, true, false, false]);
    const calls = spans.filter((s) => s.name === 'muffin.chat_call').map((s) => s.attributes);
    const hashes = (part: string) => calls.map((a) => a[`muffin.chat_call.${part}_hash`]);
    for (const part of ['tools', 'system', 'history']) {
      for (const hash of hashes(part)) expect(hash).toMatch(/^[a-f0-9]{32}$/);
    }
    expect(hashes('tools')[0]).not.toBe(hashes('tools')[1]);
    expect(new Set(hashes('tools').slice(1)).size).toBe(1);
    expect(new Set(hashes('history')).size).toBe(4);
    const estimates = calls.map((a) => a['muffin.chat_call.expected_prefix_tokens']);
    expect(estimates[0]).toBeUndefined();
    expect(estimates[1]).toBeGreaterThan(0); // unchanged tools before the appended one
    expect(estimates[2]).toBeGreaterThan(estimates[1] as number);
  });
});
