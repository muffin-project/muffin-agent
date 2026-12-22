import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { seal } from '../../../core/rot/verify.js';
import { Delega } from '../../../core/runtime/delega.js';
import { install, until } from '../harness.js';
import type { ScriptedReply } from '../provider.js';
import { callbackQuery, privateMessage, startFakeTelegram } from '../telegram.js';
import { HEADLESS_TURN_TIMEOUT_SECONDS, headlessTestTimeoutMs } from '../turn-budget.js';

it(
  'keeps owner consent, historical modes and a live project grant separate across a compiled gateway restart (#740)',
  async ({ onTestFinished }) => {
    // Only this fixture child receives signals. Both handlers keep it alive and
    // acknowledge each delivery independently of the gateway and its journal.
    const child = spawn(process.execPath, [
      '-e',
      `
      process.on('SIGHUP', () => console.log('HUP'));
      process.on('SIGINT', () => console.log('INT'));
      process.stdin.resume();
      console.log('ready');
  `,
    ]);
    onTestFinished(() => {
      child.stdin.end();
    });
    let receipts = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      receipts += chunk;
    });
    await until(() => receipts === 'ready\n', 5000);
    const pid = child.pid;
    if (!pid) throw new Error('Missing fixture child');

    const owner = { id: 424242, name: 'Fixture owner' };
    const tg = await startFakeTelegram();
    onTestFinished(() => tg.close());
    const script: ScriptedReply[] = [];
    const inst = await install({
      compiled: true,
      env: { MUFFIN_EXEC_LOCAL: '', MUFFIN_WORKSPACE: '', MUFFIN_GATEWAY_TICK_MS: '200' },
      main: script,
    });
    onTestFinished(() => inst.cleanup());
    const cli = async (...args: string[]) => {
      const result = await inst.muffin(args);
      expect(result.code, result.err).toBe(0);
      return result;
    };
    const project = join(dirname(inst.home), 'shared-project');
    mkdirSync(project);
    const path = join(project, 'sample.txt');
    const marker = 'granted-fixture-740';
    writeFileSync(path, marker);
    await cli('progetto', 'aggiungi', project, '--nome', 'sample');
    await cli('model', 'embed', 'off');
    mkdirSync(join(inst.home, 'models'), { recursive: true });
    writeFileSync(join(inst.home, 'models', 'ggml-base.bin'), 'unused text-only fixture');
    const token = await inst.muffin(['secret', 'set', 'telegram_token'], '123:fixture-only');
    expect(token.code, token.err).toBe(0);
    await cli('surface', 'enable', 'telegram', '--api-base', tg.url, '--owner', String(owner.id));
    seal(inst.home, '1', new Date());

    const read = { tool: { name: 'fs_read', args: { path } } };
    const signal = (name: 'HUP' | 'INT') => ({
      tool: { name: 'process_kill', args: { pid, signal: name } },
    });
    const lookup = {
      tool: { name: 'capability_search', args: { query: 'process_kill', max_results: 1 } },
    };
    script.push(
      read,
      { text: 'CLI read complete.' },
      lookup,
      // Each unbound ask is retried by the provider after the button press.
      signal('HUP'),
      signal('HUP'),
      read,
      signal('INT'),
      signal('INT'),
      read,
      { text: 'Work complete.' },
    );
    let gateway = await inst.gateway();
    await gateway.waitFor(/telegram: connesso/, 20_000);
    const run = await cli(
      'run',
      '--timeout',
      String(HEADLESS_TURN_TIMEOUT_SECONDS),
      'Read the project file.',
    );
    expect(run.err).toContain('esecuzione sul gateway');
    expect(run.out).toContain('CLI read complete.');
    expect(inst.provider.main()[1]?.transcript).toContain(marker);
    expect(inst.db((db) => db.prepare('SELECT surface, status FROM turns').all())).toEqual([
      { surface: 'cli', status: 'done' },
    ]);
    expect(inst.db((db) => db.prepare('SELECT id FROM approvals').all())).toEqual([]);

    const work = () =>
      inst.db(
        (db) =>
          db.prepare("SELECT id, status FROM turns WHERE surface='telegram'").all() as {
            id: string;
            status: string;
          }[],
      );
    const asks = () =>
      inst.db(
        (db) =>
          db
            .prepare(
              'SELECT id, turn_id, capability, resource, decision, decided_by, consumed_at FROM approvals ORDER BY rowid',
            )
            .all() as { id: string; turn_id: string; resource: string; decision: string | null }[],
      );
    const effects = (id: string) =>
      inst.db((db) =>
        db
          .prepare(
            "SELECT tool, is_error, content FROM turn_tool_calls WHERE turn_id = ? AND tool IN ('fs_read','process_kill') ORDER BY rowid",
          )
          .all(id),
      );
    const button = (data: string) =>
      tg.sent().find((m) => {
        const keyboard = m.payload.reply_markup as
          | { inline_keyboard?: { callback_data?: string }[][] }
          | undefined;
        return keyboard?.inline_keyboard?.flat().some((b) => b.callback_data === data);
      });
    const press = async (data: string) => {
      await until(() => button(data) !== undefined, 8000);
      const m = button(data);
      if (!m) throw new Error('Missing approval button');
      const messageId = m.messageId ?? m.payload.message_id;
      if (typeof messageId !== 'number') throw new Error('Missing approval message id');
      tg.deliver(
        callbackQuery(owner, data, {
          messageId,
          chatId: owner.id,
          text: String(m.payload.text ?? ''),
        }),
      );
    };
    const observe = async (check: () => boolean) => {
      try {
        await until(check, 12000);
      } catch (cause) {
        throw new Error(
          JSON.stringify({
            work: work(),
            asks: asks(),
            receipts,
            calls: inst.provider.main().map((m) => m.transcript.slice(-300)),
            gateway: gateway.stderr().slice(-1000),
          }),
          { cause },
        );
      }
    };

    tg.deliver(privateMessage(owner, 'Signal the fixture and read the granted file.'));
    await observe(() => work()[0]?.status === 'waiting' && asks().length === 1);
    const first = asks()[0];
    if (!first) throw new Error('Missing initial approval');
    const id = first.turn_id;
    expect(first).toMatchObject({ capability: 'sys.process.kill', decision: null });
    expect(first.resource).toContain('HUP');
    await until(() => button(`ok:${first.id}`) !== undefined, 8000);
    expect(effects(id)).toEqual([]);
    expect(receipts).toBe('ready\n');
    await gateway.stop();

    // This is the sole historical input. The Work, owner answers and grants all
    // come through real ingress. Do not synthesize a decision or a wake-up.
    const db = new Database(join(inst.home, 'muffin.db'), { fileMustExist: true });
    try {
      new Delega(db).metti(id, 'yolo', 'owner');
    } finally {
      db.close();
    }
    const history = () =>
      inst.db((db) => db.prepare('SELECT * FROM delegation_modes ORDER BY id').all());
    const before = history();
    expect(before).toEqual([
      expect.objectContaining({ turn_id: id, mode: 'yolo', set_by: 'owner' }),
    ]);
    gateway = await inst.gateway();
    await gateway.waitFor(/telegram: connesso/, 20_000);
    expect(work()).toEqual([{ id, status: 'waiting' }]);
    expect(receipts).toBe('ready\n');
    // Drop the wake-up, not the decision. This models the gateway dying
    // between the two writes. Only the real Telegram callback may decide.
    const fault = new Database(join(inst.home, 'muffin.db'), { fileMustExist: true });
    try {
      fault.exec(`CREATE TRIGGER lose_approval_wake BEFORE UPDATE OF status ON turns
        WHEN OLD.status = 'waiting' AND NEW.status = 'runnable'
         AND OLD.wait_for GLOB 'approval:*'
        BEGIN SELECT RAISE(IGNORE); END`);
      await press(`ok:${first.id}`);
      await observe(() => asks()[0]?.decision === 'allow');
      await gateway.kill();
      expect(work()).toEqual([{ id, status: 'waiting' }]);
      expect(asks()[0]).toMatchObject({ id: first.id, decided_by: 'owner', consumed_at: null });
      expect(effects(id)).toEqual([]);
      expect(receipts).toBe('ready\n');
      fault.exec('DROP TRIGGER lose_approval_wake');
    } finally {
      fault.close();
    }
    // Restart without a second click or a manual resume.
    gateway = await inst.gateway();
    await gateway.waitFor(/telegram: connesso/, 20_000);
    await observe(() => {
      const status = work()[0]?.status;
      return status === 'done' || (status === 'waiting' && asks().length >= 2);
    });
    expect(asks(), `Fixture receipts: ${receipts}`).toEqual([
      expect.objectContaining({
        id: first.id,
        turn_id: id,
        decision: 'allow',
        decided_by: 'owner',
        consumed_at: expect.any(String),
      }),
      expect.objectContaining({
        turn_id: id,
        capability: 'sys.process.kill',
        resource: expect.stringContaining('INT'),
        decision: null,
        decided_by: null,
        consumed_at: null,
      }),
    ]);
    expect(work()).toEqual([{ id, status: 'waiting' }]);
    await observe(() => receipts.includes('HUP\n'));
    expect(receipts).toBe('ready\nHUP\n');
    const accepted = expect.objectContaining({
      tool: 'process_kill',
      is_error: 0,
      content: expect.stringContaining('SIGHUP delivered'),
    });
    const granted = expect.objectContaining({
      tool: 'fs_read',
      is_error: 0,
      content: expect.stringContaining(marker),
    });
    expect(effects(id)).toEqual([accepted, granted]);

    // Retired controls must not answer a pending question on either ingress.
    const pending = asks()[1];
    if (!pending) throw new Error('Missing new approval');
    const calls = inst.provider.main().length;
    const repl = await inst.muffin(['repl'], '/yolo\n/exit\n');
    expect(repl.code, repl.err).toBe(0);
    tg.deliver(privateMessage(owner, '/yolo'));
    const help = () =>
      tg.messages().find((m) => m.chatId === owner.id && m.text.includes('comando sconosciuto'));
    await observe(() => help() !== undefined);
    for (const text of [repl.err, help()?.text]) {
      expect(text).toContain('comando sconosciuto');
      expect(text).toContain('/new');
      expect(text).toContain('/stop');
      expect(text).not.toMatch(/\/(manual|auto|yolo)\b/);
    }
    expect(inst.provider.main()).toHaveLength(calls);
    expect(asks()[1]).toEqual(pending);
    expect(work()).toEqual([{ id, status: 'waiting' }]);
    expect(history()).toEqual(before);
    await cli('progetto', 'revoca', 'sample');
    await press(`no:${pending.id}`);
    await observe(() => work()[0]?.status === 'done');
    expect(work()).toEqual([{ id, status: 'done' }]);
    expect(asks()).toHaveLength(2);
    expect(asks()[1]).toMatchObject({
      turn_id: id,
      decision: 'deny',
      decided_by: 'owner',
      consumed_at: expect.any(String),
    });
    expect(effects(id)).toEqual([
      accepted,
      granted,
      expect.objectContaining({
        tool: 'fs_read',
        is_error: 1,
        content: expect.stringContaining('outside the working directory'),
      }),
    ]);
    expect(history()).toEqual(before);
    expect(receipts).toBe('ready\nHUP\n');
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
    await gateway.stop();
  },
  headlessTestTimeoutMs(1),
);
