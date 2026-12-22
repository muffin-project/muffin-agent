import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { ApprovalStore } from '../core/approvals/store.js';
import { createDecide } from '../core/policy/decide.js';
import { POLICY_FLOOR } from '../core/policy/matrix.js';
import type { CapabilityDecl, Principal } from '../core/policy/types.js';
import { ProjectRegistry } from '../core/projects/registry.js';
import { Delega } from '../core/runtime/delega.js';
import { SessionStore } from '../core/session/store.js';
import { JsonlExporter, SimpleTracer } from '../core/tracing/tracer.js';
import { TurnStore } from '../core/turns/store.js';
import { TodoStore } from '../core/turns/todo.js';
import {
  type ApprovalWhere,
  enqueueTurn,
  type LoopDeps,
  type RegisteredTool,
  resumeTurn,
} from './loop.js';
import { CONSERVATIVE } from './profiles/profile.js';
import type { ChatCall, ChatResult, Provider } from './providers/types.js';
import { fsCapabilities, makeFsTools } from './tools/fs.js';

class Scripted implements Provider {
  readonly kind = 'openai-compat' as const;
  readonly prompts: string[] = [];
  private i = 0;
  constructor(private readonly script: ChatResult[]) {}
  async chat(call: ChatCall): Promise<ChatResult> {
    this.prompts.push(JSON.stringify(call.messages));
    return this.script[this.i++] ?? risposta('fine');
  }
}

const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
const risposta = (text: string): ChatResult => ({
  text,
  toolCalls: [],
  stopReason: 'end',
  usage,
  model: 'test',
});

const probeAct: CapabilityDecl = {
  id: 'probe.act',
  effect: 'host',
  risk: 'high',
  reversible: 'no',
  rerunnable: false,
  maxTaint: 2,
  resourceKind: 'none',
  policyArgs: [],
  hostOnly: false,
};

const owner: Principal = { kind: 'owner', connector: 'telegram', externalId: '4242' };

const chiamata = (id: string, command: string): ChatResult => ({
  text: null,
  toolCalls: [{ id, name: 'probe_act', args: { command, cwd: '/tmp' } }],
  stopReason: 'tool_use',
  usage,
  model: 'test',
});

const chiamataChiusa = (id: string): ChatResult => ({
  text: null,
  toolCalls: [{ id, name: 'probe_chiusa', args: {} }],
  stopReason: 'tool_use',
  usage,
  model: 'test',
});

function harness(script: ChatResult[]) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'muffin-work-')));
  const home = join(base, '.muffin');
  const root = join(base, 'workspace');
  const project = join(base, 'project');
  for (const dir of [home, root, project]) mkdirSync(dir);
  const registry = ProjectRegistry.forHome(home, base);
  const path = join(project, 'sample.txt');
  writeFileSync(path, 'fixture-read-740');
  const grant = registry.add({ path: project, access: 'read' });
  const provider = new Scripted(script);
  const capabilities = new Map([probeAct, ...fsCapabilities].map((decl) => [decl.id, decl]));
  const db = new DatabaseCtor(':memory:');
  const approvals = new ApprovalStore(db);
  const delega = new Delega(db);
  const eseguito = { volte: 0 };
  const tools: RegisteredTool[] = [
    ...makeFsTools({
      root,
      denyWrite: [],
      userHome: base,
      rootsDeny: registry.hardDeny(),
      get roots() {
        return registry.scopeRoots();
      },
    }).filter((tool) => tool.spec.name === 'fs_read'),
    {
      capability: probeAct.id,
      spec: {
        name: 'probe_act',
        description: 'probe',
        inputSchema: {
          type: 'object',
          properties: { command: { type: 'string' }, cwd: { type: 'string' } },
        },
      },
      handler: () => {
        eseguito.volte += 1;
        return { content: 'fatto', tier: 0 as const };
      },
      throwTier: 0,
    },
    {
      capability: 'probe.closed',
      spec: {
        name: 'probe_chiusa',
        description: 'probe senza dichiarazione',
        inputSchema: { type: 'object', properties: {} },
      },
      handler: () => {
        eseguito.volte += 1;
        return { content: 'fatto', tier: 0 as const };
      },
      throwTier: 0,
    },
  ];
  const chieste: ApprovalWhere[] = [];
  const turns = new TurnStore(db);
  const deps: LoopDeps = {
    provider,
    profile: CONSERVATIVE,
    model: 'test',
    tools,
    capabilities,
    decide: createDecide({
      matrix: POLICY_FLOOR,
      capabilities,
      budgetExhausted: () => false,
      hardened: false,
    }),
    tracer: new SimpleTracer(new JsonlExporter(home)),
    sessions: new SessionStore(home),
    turns,
    todos: new TodoStore(db),
    budgetExhausted: () => false,
    systemPrompts: { owner: 'Sei Muffin.', group: 'Sei Muffin, ospite in un gruppo.' },
    approvals,
    approve: async (_request, where) => {
      chieste.push(where);
      return 'asked';
    },
  };
  const id = enqueueTurn(deps, {
    principal: owner,
    tenant: 'host',
    surface: 'telegram',
    session: deps.sessions.open('telegram:4242'),
    text: 'check the project',
    replyTo: { chatId: 4242, messageId: 7 },
  });
  const read = (callId: string): ChatResult => ({
    text: null,
    stopReason: 'tool_use',
    usage,
    model: 'test',
    toolCalls: [{ id: callId, name: 'fs_read', args: { path } }],
  });
  // Simulate an older caller that still supplies the store on resume.
  const legacyDeps = { ...deps, delega };
  return {
    db,
    deps: legacyDeps,
    provider,
    approvals,
    delega,
    turns,
    eseguito,
    chieste,
    id,
    registry,
    grant,
    read,
  };
}

describe('#740 — ordinary policy on an interactive Work', () => {
  it.each(['none', 'manual', 'auto', 'yolo'] as const)(
    'reads a granted file and asks before a new effect with history %s',
    async (mode) => {
      const script: ChatResult[] = [];
      const h = harness(script);
      try {
        if (mode !== 'none') h.delega.metti(h.id, mode, 'owner');
        const history = () =>
          h.db.prepare('SELECT * FROM delegation_modes WHERE turn_id = ? ORDER BY id').all(h.id);
        const before = history();
        expect(before).toHaveLength(mode === 'none' ? 0 : 1);
        script.push(h.read('read'), chiamataChiusa('closed'), chiamata('act', 'fixture'));
        const first = await resumeTurn(h.deps, h.id);
        const outcomes = h.turns.recordedOutcomes(h.id);
        expect(outcomes.get('read')?.content).toContain('fixture-read-740');
        expect(outcomes.has('closed')).toBe(false);
        expect(h.eseguito.volte).toBe(0);
        expect(first).toMatchObject({ stopped: 'suspended' });
        expect(h.chieste).toHaveLength(1);
        const ask = h.approvals.open(h.id)!;
        expect(ask.capability).toBe('probe.act');
        expect(ask.decision).toBeNull();
        expect(history()).toEqual(before);

        // Same Work, same file, but the grant disappears before the next call.
        h.registry.revoke(h.grant.id);
        const now = new Date();
        expect(h.approvals.decide(ask.id, 'deny', now)).toBe('ok');
        expect(h.turns.wake(h.id, now)).toBe(true);
        script.push(chiamata('retry', 'fixture'), h.read('revoked'), risposta('done'));
        expect(await resumeTurn(h.deps, h.id)).toMatchObject({ stopped: 'answered' });
        expect(h.eseguito.volte).toBe(0);
        expect(h.approvals.get(ask.id)?.consumedAt).not.toBeNull();
        const revoked = h.turns.recordedOutcomes(h.id).get('revoked');
        expect(revoked?.isError).toBe(true);
        expect(revoked?.content).toContain('outside the working directory');
        expect(revoked?.content).not.toContain('fixture-read-740');
        expect(history()).toEqual(before);
        expect(new Delega(h.db).modo(h.id)).toBe(mode === 'none' ? 'manual' : mode);
      } finally {
        h.db.close();
      }
    },
  );

  it.each(['owner', 'delegation', 'unknown'] as const)(
    'only an explicit owner answer can authorize one retry (%s)',
    async (by) => {
      const h = harness([
        chiamata('one', 'fixture'),
        chiamata('two', 'fixture'),
        chiamata('three', 'fixture'),
      ]);
      try {
        expect(await resumeTurn(h.deps, h.id)).toMatchObject({ stopped: 'suspended' });
        const ask = h.approvals.open(h.id)!;
        const now = new Date();
        h.approvals.decide(ask.id, 'allow', now, by === 'delegation' ? by : 'owner');
        if (by === 'unknown') {
          h.db.prepare('UPDATE approvals SET decided_by = NULL WHERE id = ?').run(ask.id);
        }
        expect(h.turns.wake(h.id, now)).toBe(true);
        expect(await resumeTurn(h.deps, h.id)).toMatchObject({ stopped: 'suspended' });
        expect(h.eseguito.volte).toBe(by === 'owner' ? 1 : 0);
        const prompt = h.provider.prompts[1];
        if (prompt === undefined) throw new Error('Missing resumed provider call');
        expect(prompt.includes("L'owner ha risposto")).toBe(by === 'owner');
        expect(h.approvals.get(ask.id)?.consumedAt !== null).toBe(by === 'owner');
        expect(h.chieste).toHaveLength(2);
        expect(h.approvals.open(h.id)?.id).toBe(h.chieste[1]!.approvalId);
        expect(h.chieste[1]!.approvalId).not.toBe(ask.id);
      } finally {
        h.db.close();
      }
    },
  );
});
