import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildRuntime } from '../../agent/runtime.js';
import { makeLaneRunner } from '../../agent/turn-lane.js';
import { connectSurfaces } from '../../cli/surface.js';
import { TelegramConnector } from '../../connectors/telegram/connector.js';
import { UpdateInbox } from '../../connectors/telegram/updates.js';
import { DEFAULT_CONFIG, saveConfig, writeSecret } from '../../core/config/config.js';
import { SandboxExecutor } from '../../core/sandbox/executor.js';
import { ModelLane } from '../../core/turns/model-lane.js';

// Incarnation files have live SQLite locks until the process exit hook closes them.
const cleanup = new Set();
function cleanupOnExit(root) {
  if (cleanup.size === 0)
    process.once('exit', () => {
      for (const directory of cleanup) rmSync(directory, { recursive: true, force: true });
    });
  cleanup.add(root);
}

export const owner = 4242;
const sender = { id: owner, is_bot: false, first_name: 'Fixture' };
const chat = { id: owner, type: 'private' };
const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };

/** Real inbox, DM gate, loop, kernel, capability discovery, tool receipts and delivery. */
export function telegram(services) {
  const root = mkdtempSync(join(tmpdir(), '.muffin-mcp-'));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  function rebind(id) {
    saveConfig(
      {
        ...DEFAULT_CONFIG,
        provider: { kind: 'openai-compat', baseUrl: 'https://model.invalid/v1', auth: 'none' },
        models: { main: 'fixture', light: 'fixture' },
        surfaces: {
          enabled: ['telegram'],
          default: 'telegram',
          telegram: { ownerUserId: id, ownerChatId: id, apiBase: 'https://telegram.invalid' },
        },
      },
      home,
    );
  }
  rebind(owner);
  cpSync(new URL('../../defaults/rot', import.meta.url), join(home, 'rot'), { recursive: true });
  writeSecret('telegram_token', 'synthetic-only', home);
  return boot(services, { root, home, workspace, rebind });
}

function boot(services, fixture) {
  const { root, home, workspace, rebind } = fixture;
  const records = [];
  const logs = [];
  const requests = [];
  let script;
  const api = {
    async sendRichMessage(chatId, rich, options) {
      records.push({ chatId, messageId: ++messageId, rich, keyboard: options?.keyboard });
      return { message_id: messageId, chat };
    },
    async editMessageRichText(chatId, messageId, rich, options) {
      records.push({ chatId, messageId, rich, keyboard: options?.keyboard });
      return { message_id: messageId, chat };
    },
    async answerCallbackQuery(id, text) {
      records.push({ callback: id, text });
      return true;
    },
    sendChatAction: async () => true,
    sendRichMessageDraft: async () => true,
    sendMessageDraft: async () => true,
    editMessageReplyMarkup: async () => true,
  };
  // Capture the actual gateway's registration synchronously, with polling and shell disabled.
  // Incoming updates go through the same inbox and drain, never a Bot API endpoint.
  const probe = SandboxExecutor.prototype.status;
  const poll = TelegramConnector.prototype.run;
  let runtime;
  let surfaces;
  let connector;
  try {
    SandboxExecutor.prototype.status = () => ({
      available: false,
      mechanism: 'none',
      reason: 'unsupported_platform',
      detail: 'Offline fixture',
      remedy: '',
    });
    TelegramConnector.prototype.run = async function capture() {
      connector = this;
      Object.assign(this.deps.api, api, {
        async request() {
          throw new Error('Unexpected Telegram request');
        },
      });
    };
    const serviceReads = Object.fromEntries(
      services.map(({ connection }) => [connection.id, connection]),
    );
    const log = (line) => logs.push(line);
    runtime = buildRuntime(home, workspace, { serviceReads, log });
    surfaces = connectSurfaces(
      runtime,
      home,
      new ModelLane(),
      () => {},
      () => {},
      log,
    );
    assert.ok(connector, surfaces.lines.join('\n'));
    assert.equal(runtime.executor, null);
  } catch (error) {
    runtime?.close();
    cleanupOnExit(root);
    throw error;
  } finally {
    TelegramConnector.prototype.run = poll;
    SandboxExecutor.prototype.status = probe;
  }
  const { db, deps: loop, serviceReads: bindings } = runtime;
  const { turns, approvals } = loop;
  const inbox = new UpdateInbox(db);
  let updateId = inbox.nextOffset();
  let messageId = 500 + updateId;
  const prepare = loop.prepareTurn;
  loop.prepareTurn = () => {
    prepare();
    loop.provider = {
      kind: 'openai-compat',
      async chat(request) {
        const tools = request.tools?.map((tool) => tool.name) ?? [];
        requests.push({ tools, visible: JSON.stringify(request) });
        const result = script(request.messages, tools);
        return { usage, model: 'fixture', ...result };
      },
    };
  };
  const resume = makeLaneRunner(loop, surfaces.deliver, undefined, surfaces.attachStream);

  async function deliver(body) {
    const id = ++updateId;
    inbox.accept([{ update_id: id, ...body }], new Date().toISOString());
    await connector.drain();
    assert.equal(inbox.pending().length, 0, logs.join('\n'));
    return inbox.get(id);
  }
  const card = () =>
    records.findLast((r) => r.keyboard?.flat().some((b) => b.callback_data.startsWith('view:')));
  const button = (text) => {
    const entry = card()
      ?.keyboard.flat()
      .find((b) => b.text === text || b.callback_data === 'view:' + text.toLowerCase());
    assert.ok(entry, 'Missing Telegram button ' + text);
    assert.ok(Buffer.byteLength(entry.callback_data) <= 64);
    return entry.callback_data;
  };
  const message = (text) =>
    deliver({
      message: { message_id: updateId + 100, date: 1, from: sender, chat, text },
    });
  async function press(data, from = sender, overrides = {}) {
    const id = 'q' + (updateId + 1);
    await deliver({
      callback_query: {
        id,
        from,
        data,
        chat_instance: 'fixture',
        message: { message_id: card().messageId, date: 1, chat, ...overrides },
      },
    });
    const acknowledgement = records.find((r) => r.callback === id);
    assert.ok(acknowledgement);
    return acknowledgement.text;
  }

  // The scripted model may only relay the result of this turn's actual tool call.
  async function ask(text, name, args, answer, review) {
    let called = false;
    let searched = false;
    let evidence;
    let id = 'read-' + (updateId + 1);
    const firstRecord = records.length;
    script = (messages, tools) => {
      const call = (tool, params, callId) => ({
        text: null,
        stopReason: 'tool_use',
        toolCalls: [{ name: tool, id: callId, args: params }],
      });
      if (!called) {
        if (!tools.includes(name)) {
          assert.ok(!searched && tools.includes('capability_search'));
          searched = true;
          return call('capability_search', { query: name, max_results: 1 }, 'find-' + id);
        }
        called = true;
        return call(name, args, id);
      }
      evidence = messages
        .flatMap((m) => m.content)
        .findLast((b) => b.type === 'tool_result' && b.toolCallId === id);
      assert.ok(evidence);
      return { text: answer(evidence), stopReason: 'end', toolCalls: [] };
    };
    const row = await message(text);
    assert.ok(row.turnId && row.settledAt);
    const pending = approvals.open(row.turnId);
    if (pending) {
      assert.ok(review, 'This read requires an explicit policy decision');
      const verdict = review(pending);
      assert.ok(verdict === 'ok' || verdict === 'no');
      const data = verdict + ':' + pending.id;
      const question = records
        .slice(firstRecord)
        .find((r) => r.keyboard?.flat().some((b) => b.callback_data === data));
      assert.ok(question, 'Missing policy prompt');
      await press(data, sender, { message_id: question.messageId });
      assert.equal(turns.get(row.turnId).status, 'runnable');
      // The loop asks the model to retry that one call after the decision.
      called = false;
      id += '-resume';
      const result = await resume(row.turnId);
      assert.equal(result.stopped, 'answered');
    }
    const turn = turns.get(row.turnId);
    assert.equal(turn.status, 'done');
    assert.equal(turn.delivery, 'sent');
    assert.ok(evidence);
    const receipt = db
      .prepare('SELECT content, tier, is_error FROM turn_tool_calls WHERE turn_id = ? AND tool = ?')
      .get(row.turnId, name);
    if (pending && !receipt) {
      assert.ok(evidence.isError && evidence.content.includes('rifiutato'));
    } else assert.equal(receipt.content, evidence.content);
    return { receipt, sent: JSON.stringify(records.slice(firstRecord)), searched, pending };
  }
  return {
    ask,
    press,
    card,
    button,
    message,
    records,
    requests,
    bindings,
    rebind,
    async restart(next) {
      await this.close();
      return boot(next, fixture);
    },
    async close() {
      try {
        await surfaces.stop();
        const files = readdirSync(home, { recursive: true, withFileTypes: true })
          .filter((file) => file.isFile() && !file.name.includes('.db'))
          .map((file) => readFileSync(join(file.parentPath, file.name), 'utf8'));
        const rows = ['telegram_updates', 'turns', 'turn_tool_calls', 'approvals'].flatMap(
          (table) => db.prepare('SELECT * FROM ' + table).all(),
        );
        const observed = JSON.stringify({ records, requests, logs, rows, files });
        for (const fx of services) fx.assertPrivate(observed);
        assert.ok(!requests.some((r) => r.tools.some((name) => name.includes('shell'))));
        assert.ok(!rows.some((r) => r.tool?.includes('shell') || r.capability === 'sys.shell'));
        assert.ok(!records.some((r) => r.chatId !== undefined && r.chatId !== owner));
      } finally {
        runtime.close();
        cleanupOnExit(root);
      }
    },
  };
}
