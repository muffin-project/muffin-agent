import assert from 'node:assert/strict';
import { it } from 'vitest';
import { createConnectionController } from '../../core/connections/controller.js';
import { head, repository, syntheticService } from './services.mjs';
import { owner, telegram } from './telegram.mjs';

const key = 'telegram:' + owner;
const turn = {
  tenant: 'host',
  principal: { kind: 'owner', connector: 'telegram', externalId: String(owner) },
  replyChannel: key,
};
const pull = { kind: 'pull_request', repository, number: 42 };
const text = (result) => result.content;

function direct(options) {
  const fx = syntheticService('github', options);
  const controller = createConnectionController([fx.connection.provider]);
  let paired = true;
  const actor = { key, isCurrentOwnerDm: () => paired };
  const act = (kind, requestId) =>
    controller.handle(actor, 'github', {
      kind,
      ...(kind === 'begin' ? { resource: repository } : {}),
      ...(requestId ? { requestId } : {}),
    });
  return {
    ...fx,
    act,
    unpair: () => {
      paired = false;
    },
    read: (ctx = turn) => fx.connection.read(ctx, pull),
    close: () => controller.close(),
    async connect() {
      const pending = await act('begin');
      assert.equal(pending.state, 'awaiting-consent');
      fx.consent();
      assert.equal((await act('complete', pending.requestId)).state, 'verified');
    },
  };
}

async function start(t) {
  await t.message('/connettori');
  await t.press(t.button('GitHub'));
  assert.match(await t.press(t.button('Collega')), /attesa/);
  return t.button('Verifica accesso');
}

for (const fault of [
  'deny',
  'wrong-state',
  'lost-discovery',
  'audience',
  'scope',
  'exchange',
  'drift',
  'refusal',
  'tool-error',
]) {
  it('fails closed at the Telegram consent boundary on ' + fault, async () => {
    const fx = syntheticService('github');
    fx.settings.fault = fault;
    const t = telegram([fx]);
    try {
      await t.message('/connettori');
      await t.press(t.button('GitHub'));
      let reply = await t.press(t.button('Collega'));
      if (fault !== 'audience') {
        assert.match(reply, /attesa/);
        fx.consent(['deny', 'wrong-state'].includes(fault) ? fault : 'approve');
        reply = await t.press(t.button('Verifica accesso'));
      } else assert.ok(!fx.events.includes('browser'));
      assert.match(reply, fault === 'deny' ? /annullato/ : /Autorizzazione non riuscita/);
      assert.match(t.card().rich.html, /Scollegato/);
      assert.equal(fx.events.at(-1), 'close');
      const count = fx.events.length;
      const check = await t.ask('Leggi #42', 'github_read', pull, text);
      assert.equal(check.receipt.is_error, 1);
      assert.ok(!check.sent.includes(head));
      assert.equal(fx.events.length, count);
      if (['deny', 'wrong-state', 'audience', 'lost-discovery'].includes(fault))
        assert.ok(!fx.events.includes('pkce'));
      if (fault === 'drift') assert.ok(!fx.events.includes('get_me'));
    } finally {
      await t.close();
    }
  });
}

it('withdraws local access and closes on an upstream 401 without a new prompt', async () => {
  const fx = syntheticService('github');
  const t = telegram([fx]);
  try {
    const done = await start(t);
    fx.consent();
    await t.press(done);
    const stale = t.button('Scollega');
    const first = await t.ask('Leggi #42', 'github_read', { kind: pull.kind, number: 42 }, text);
    assert.equal(first.searched, true);
    assert.equal(first.receipt.is_error, 0);
    assert.ok(first.sent.includes(head));
    assert.match(await t.press(stale), /revoca presso il servizio è separata/);
    const disconnected = fx.events.slice();
    const blocked = await t.ask('Rileggi #42', 'github_read', pull, text, () => 'ok');
    assert.equal(blocked.receipt.is_error, 1);
    assert.ok(!blocked.sent.includes(head));
    assert.deepEqual(fx.events, disconnected);

    const next = await start(t);
    assert.notEqual(done, next);
    fx.consent();
    assert.match(await t.press(next), /riuscita/);
    assert.equal(await t.press(stale), undefined);
    fx.settings.fault = 'revoked';
    const revoked = await t.ask('Verifica di nuovo #42', 'github_read', pull, text, () => 'ok');
    assert.equal(revoked.receipt.is_error, 1);
    assert.deepEqual(fx.events.slice(-2), ['refused', 'close']);
    assert.ok(!revoked.sent.includes(head));
    assert.equal(fx.events.filter((e) => e === 'browser').length, 2);
    assert.match(await t.press('svc:github:status'), /scollegato/);
  } finally {
    await t.close();
  }
});

it('expires a consent attempt and rejects old requests after restarting the Home', async () => {
  let now = 100;
  const fx = syntheticService('github', { now: () => now });
  let t = telegram([fx]);
  try {
    const expired = await start(t);
    fx.consent();
    now += 300_000;
    assert.match(await t.press(expired), /scaduta/);
    const begin = t.button('Collega');
    await t.press(begin);
    const done = t.button('Verifica accesso');
    fx.consent();
    const fresh = syntheticService('github');
    t = await t.restart([fresh]);
    await t.message('/connettori');
    await t.press(t.button('GitHub'));
    assert.equal(await t.press(begin), undefined);
    assert.match(await t.press(done), /scaduta/);
    assert.deepEqual(fresh.events, []);
    assert.ok(!fx.events.includes('pkce'));
    const latest = await start(t);
    fresh.consent();
    assert.match(await t.press(latest), /riuscita/);
    const stale = t.button('Scollega');
    t = await t.restart([fresh]);
    await t.message('/connettori');
    await t.press(t.button('GitHub'));
    assert.match(t.card().rich.html, /Scollegato/);
    assert.equal(await t.press(stale), undefined);
    const count = fresh.events.length;
    const after = await t.ask('Leggi #42', 'github_read', pull, text);
    assert.equal(after.receipt.is_error, 1);
    assert.equal(fresh.events.length, count);
  } finally {
    await t.close();
  }
});

it('checks owner, chat, tenant, job, arguments and repository before calling MCP', async () => {
  const fx = syntheticService('github');
  const t = telegram([fx]);
  try {
    const done = await start(t);
    fx.consent();
    await t.press(done);
    const before = fx.events.slice();
    const tool = t.bindings.tools.find((tool) => tool.spec.name === 'github_read');
    for (const ctx of [
      { tenant: 'group:telegram:4242' },
      { jobId: 'job' },
      { replyChannel: null },
      { replyChannel: key + ':7' },
      { principal: { ...turn.principal, externalId: '43' } },
      { principal: { ...turn.principal, connector: 'cli' } },
      { principal: { ...turn.principal, kind: 'member' } },
      { signal: AbortSignal.abort() },
    ])
      assert.equal((await tool.handler(pull, { ...turn, ...ctx })).isError, true);
    for (const change of [
      { kind: 'issue' },
      { number: -1 },
      { repository: 'someone/else' },
      { method: 'merge' },
      { url: 'https://other.invalid' },
    ])
      assert.equal((await tool.handler({ ...pull, ...change }, turn)).isError, true);
    assert.deepEqual(fx.events, before);
  } finally {
    await t.close();
  }
});

it('bounds stalled verification even when the peer ignores cancellation (#968)', async () => {
  const fx = direct({ timeoutMs: 1000 });
  try {
    const request = await fx.act('begin');
    fx.consent();
    fx.settings.fault = 'stall';
    const result = await fx.act('complete', request.requestId);
    assert.equal(result.state, 'failed');
    assert.deepEqual(fx.events.slice(-2), ['get_me', 'close']);
    assert.equal((await fx.act('status')).state, 'disconnected');
    assert.equal((await fx.read()).ok, false);
  } finally {
    fx.close();
  }
});

for (const action of ['disconnect', 'unpair', 'abort']) {
  it(`drops a read on ${action} without retiring a replacement grant`, async () => {
    const fx = direct();
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    try {
      await fx.connect();
      const respond = fx.settings.respond;
      fx.settings.respond = async (name, args) => {
        const result = respond(name, args);
        if (name === 'pull_request_read' && args.method === 'get_status') {
          started.resolve();
          await release.promise;
        }
        return result;
      };
      const caller = new AbortController();
      const result = fx.read({ ...turn, signal: caller.signal });
      await started.promise;
      if (action === 'disconnect') {
        await fx.act('disconnect');
        await fx.connect();
      } else if (action === 'unpair') fx.unpair();
      else caller.abort();
      release.resolve();
      const blocked = await result;
      assert.equal(blocked.ok, false);
      assert.ok(!JSON.stringify(blocked).includes(head));
      assert.equal(fx.events.filter((event) => event === 'pull_request_read').length, 2);
      if (action === 'unpair') {
        assert.equal(await fx.act('status'), null);
        assert.equal(fx.events.at(-1), 'close');
      } else assert.equal((await fx.read()).ok, true);
    } finally {
      release.resolve();
      fx.close();
    }
  });
}

for (const change of [
  'account',
  'repository',
  'pull_number',
  'status_sha',
  'head',
  'final_identity',
]) {
  it('drops the observation if a provider changes ' + change, async () => {
    const fx = direct();
    try {
      await fx.connect();
      const respond = fx.settings.respond;
      let calls = 0;
      let proofs = 0;
      fx.settings.respond = (name, args) => {
        const result = structuredClone(respond(name, args));
        if (name === 'get_me') {
          proofs++;
          if (change === 'account' || (change === 'final_identity' && proofs === 2)) result.id++;
        }
        if (change === 'repository' && name === 'search_repositories') result.items[0].id++;
        if (name === 'pull_request_read' && args.method === 'get') {
          calls++;
          if (change === 'pull_number') result.number++;
          if (change === 'head' && calls === 2) result.head.sha = '1'.repeat(40);
        }
        if (change === 'status_sha' && args.method === 'get_status') result.sha = '2'.repeat(40);
        return result;
      };
      const result = await fx.read();
      assert.equal(result.ok, false);
      assert.ok(!JSON.stringify(result).includes(head));
      assert.equal((await fx.act('status')).state, 'disconnected');
      if (['account', 'repository'].includes(change)) assert.equal(calls, 0);
      if (change === 'final_identity') assert.equal(proofs, 2);
    } finally {
      fx.close();
    }
  });
}

it('cannot exchange Gmail and Calendar requests or search outside the #871 sample', async () => {
  const gmail = syntheticService('gmail');
  const calendar = syntheticService('calendar');
  const t = telegram([gmail, calendar]);
  try {
    await t.message('/connettori');
    await t.press(t.button('Gmail'));
    await t.press(t.button('Collega'));
    const done = t.button('Verifica accesso');
    gmail.consent();
    assert.match(await t.press(done.replace('gmail', 'calendar')), /scaduta/);
    assert.deepEqual(calendar.events, []);
    assert.deepEqual(gmail.events, ['challenge', 'browser']);
    assert.match(await t.press(done), /riuscita/);
    const before = gmail.events.slice();
    const mail = t.bindings.tools.find((tool) => tool.spec.name === 'gmail_metadata');
    const agenda = t.bindings.tools.find((tool) => tool.spec.name === 'calendar_agenda');
    for (const args of [
      { q: 'Ada' },
      { userId: 'another' },
      { format: 'full' },
      { threadId: 'b300' },
    ])
      assert.equal((await mail.handler(args, turn)).isError, true);
    assert.equal((await agenda.handler({}, turn)).isError, true);
    assert.deepEqual(gmail.events, before);
    assert.deepEqual(calendar.events, []);
  } finally {
    await t.close();
  }
});

it('cancels an in-flight grant and never exchanges the same code twice', async () => {
  const fx = direct();
  const check = Promise.withResolvers();
  const release = Promise.withResolvers();
  try {
    const request = await fx.act('begin');
    fx.consent();
    const respond = fx.settings.respond;
    fx.settings.respond = async (name, args) => {
      if (name === 'get_me') {
        check.resolve();
        await release.promise;
      }
      return respond(name, args);
    };
    const inFlight = fx.act('complete', request.requestId);
    await check.promise;
    assert.equal((await fx.act('complete', request.requestId)).state, 'awaiting-consent');
    assert.equal((await fx.read()).ok, false);
    assert.equal((await fx.act('cancel', request.requestId)).state, 'cancelled');
    release.resolve();
    assert.equal((await inFlight).state, 'failed');
    assert.equal(fx.events.filter((e) => e === 'pkce').length, 1);
    assert.ok(!fx.events.includes('search_repositories'));
    assert.equal((await fx.act('status')).state, 'disconnected');
    assert.equal((await fx.read()).ok, false);
  } finally {
    release.resolve();
    fx.close();
  }
});

for (const fault of ['drift', 'reflect', 'refusal', 'tool-error', 'stall']) {
  it('retires a previously verified grant on a subsequent ' + fault, async () => {
    const fx = direct(fault === 'stall' ? { timeoutMs: 1000 } : {});
    try {
      await fx.connect();
      fx.settings.fault = fault;
      const result = await fx.read();
      assert.equal(result.ok, false);
      fx.assertPrivate(JSON.stringify(result));
      assert.equal((await fx.act('status')).state, 'disconnected');
      assert.ok(!fx.events.includes('pull_request_read'));
      assert.equal(fx.events.at(-1), 'close');
    } finally {
      fx.close();
    }
  });
}
