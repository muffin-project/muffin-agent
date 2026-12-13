import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { createDecide } from '../../core/policy/decide.js';
import { POLICY_FLOOR } from '../../core/policy/matrix.js';
import { TodoStore } from '../../core/turns/todo.js';
import { toolContext } from '../fixtures/tool-context.js';
import { makeTodoTool, reminderScope, todoCapability } from './todo.js';

const args = { action: 'due', step: 1, at: '2030-03-04T12:00:00+01:00' };

it('requires owner approval to arm, keeps cancellation available and denies autonomous arming', () => {
  const decide = createDecide({
    capabilities: new Map([[todoCapability.id, todoCapability]]),
    matrix: POLICY_FLOOR,
    budgetExhausted: () => false,
    hardened: true,
  });
  const request = {
    principal: toolContext().principal,
    tenant: 'host',
    capability: todoCapability.id,
    resource: { kind: 'none' },
    taint: 0,
    args,
  } as const;
  expect(decide(request).effect).toBe('ask');
  expect(decide({ ...request, args: { ...args, at: null } }).effect).toBe('allow');
  expect(decide({ ...request, principal: { kind: 'system', source: 'scheduler' } }).effect).toBe(
    'deny',
  );
});

it('does not overwrite a reminder changed since the approval card was prepared', async () => {
  const db = new Database(':memory:');
  try {
    const todos = new TodoStore(db);
    const ctx = toolContext();
    todos.plan(ctx.tenant, ctx.sessionId, ['Return the book'], 0);
    const scope = reminderScope(todos, ctx.tenant, ctx.sessionId, args);
    const other = new Date('2030-03-05T12:00:00Z');
    todos.setDue(ctx.tenant, ctx.sessionId, 1, other, { intrinsic: 0, arming: 0 });
    const result = await makeTodoTool(todos).handler(args, {
      ...ctx,
      approvedScope: scope.binding,
    });
    expect(result.isError).toBe(true);
    expect(todos.list(ctx.tenant, ctx.sessionId)[0]?.dueAt).toBe(other.toISOString());
  } finally {
    db.close();
  }
});
