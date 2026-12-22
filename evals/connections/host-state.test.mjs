import assert from 'node:assert/strict';
import { it } from 'vitest';
import { syntheticService } from './services.mjs';
import { telegram } from './telegram.mjs';

for (const id of ['github', 'gmail', 'calendar']) {
  it('keeps the owner menu and card consistent offline for ' + id, async () => {
    const fx = syntheticService(id);
    const t = telegram([fx]);
    const inspect = async (label) => {
      const before = fx.events.slice();
      await t.message('/connettori');
      const row = t
        .card()
        .keyboard.flat()
        .find((b) => b.callback_data === 'view:' + id);
      await t.press(row.callback_data);
      const card = t.card().rich.html;
      console.log(id, row.text, card.split('<br>')[0]);
      assert.deepEqual(fx.events, before);
      assert.ok(row.text.endsWith(' · ' + label));
      assert.ok(card.startsWith(row.text));
      assert.ok(!card.includes(fx.connection.resource));
    };
    try {
      await inspect('Da configurare');
      await t.press(t.button('Collega'));
      await inspect('Autorizzazione richiesta');
      fx.consent();
      assert.match(await t.press(t.button('Verifica accesso')), /riuscita/);
      await inspect('Configurato');
      assert.doesNotMatch(t.card().rich.html, /Accesso in lettura verificato/);
      await t.press(t.button('Scollega'));
      await inspect('Da configurare');
      assert.deepEqual(fx.events.slice(-1), ['close']);
    } finally {
      await t.close();
    }
  });
}
it('keeps a verified GitHub grant visible in the offline menu until provider refusal', async () => {
  const fx = syntheticService('github');
  const t = telegram([fx]);
  try {
    await t.message('/connettori');
    await t.press(t.button('GitHub'));
    await t.press(t.button('Collega'));
    fx.consent();
    await t.press(t.button('Verifica accesso'));
    const before = fx.events.slice();
    await t.message('/connettori');
    const row = t
      .card()
      .keyboard.flat()
      .find((b) => b.callback_data === 'view:github');
    await t.press(row.callback_data);
    console.log('granted', row.text, t.card().rich.html);
    assert.deepEqual(fx.events, before);
    assert.equal(row.text, 'GitHub · Configurato');
    fx.settings.fault = 'revoked';
    const result = await t.ask(
      'Leggi la PR #42',
      'github_read',
      { kind: 'pull_request', number: 42 },
      (r) => r.content,
    );
    assert.equal(result.receipt.is_error, 1);
    const calls = fx.events.slice();
    await t.message('/connettori');
    assert.equal(
      t
        .card()
        .keyboard.flat()
        .find((b) => b.callback_data === 'view:github').text,
      'GitHub · Da configurare',
    );
    await t.press(t.button('GitHub'));
    assert.match(t.card().rich.html, /Da configurare/);
    assert.deepEqual(fx.events, calls);
  } finally {
    await t.close();
  }
});

it('cannot revive a grant after the snapshot observed a changed owner binding', async () => {
  const fx = syntheticService('github');
  const t = telegram([fx]);
  try {
    let bound = true;
    const first = { key: 'telegram:123', isCurrentOwnerDm: () => bound };
    const second = { key: 'telegram:456', isCurrentOwnerDm: () => !bound };
    const c = t.bindings.controller;
    const view = await c.handle(first, 'github', {
      kind: 'begin',
      resource: fx.connection.resource,
    });
    fx.consent();
    assert.equal(
      (await c.handle(first, 'github', { kind: 'complete', requestId: view.requestId })).state,
      'verified',
    );
    bound = false;
    assert.equal(c.snapshot(second, 'github').state, 'disconnected');
    bound = true;
    assert.equal(c.snapshot(first, 'github').state, 'disconnected');
  } finally {
    await t.close();
  }
});

it('never prepares a manual check for the injected service', async () => {
  const { createConnectionController } = await import('../../core/connections/controller.js');
  const fx = syntheticService('gmail');
  const prepared = [];
  const c = createConnectionController([fx.connection.provider], (id) => {
    prepared.push(id);
    return null;
  });
  const actor = { key: 'telegram:123', isCurrentOwnerDm: () => true };
  assert.equal(c.prepareCheck(actor, 'gmail'), null);
  assert.deepEqual(prepared, []);
  c.prepareCheck(actor, 'calendar');
  assert.deepEqual(prepared, ['calendar']);
  assert.deepEqual(fx.events, []);
  c.close();
});

it('binds the host check to one grant even on reconnecting the same resource', async () => {
  const fx = syntheticService('github');
  const t = telegram([fx]);
  try {
    let owner = true;
    const actor = { key: 'telegram:4242', isCurrentOwnerDm: () => owner };
    const c = t.bindings.controller;
    async function connect() {
      const view = await c.handle(actor, 'github', {
        kind: 'begin',
        resource: fx.connection.resource,
      });
      fx.consent();
      assert.equal(
        (await c.handle(actor, 'github', { kind: 'complete', requestId: view.requestId })).state,
        'verified',
      );
    }
    await connect();
    const check = c.prepareCheck(actor, 'github');
    assert.ok(check.host && check.current());
    await c.handle(actor, 'github', { kind: 'disconnect' });
    await connect();
    const before = fx.events.slice();
    assert.equal(check.current(), false);
    assert.equal(await check.run(new AbortController().signal), 'failed');
    const fresh = c.prepareCheck(actor, 'github');
    assert.ok(fresh.current());
    owner = false;
    assert.equal(await fresh.run(new AbortController().signal), 'failed');
    assert.deepEqual(fx.events, before);
  } finally {
    await t.close();
  }
});
