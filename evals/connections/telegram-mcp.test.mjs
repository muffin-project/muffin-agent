import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it, vi } from 'vitest';
import { head, repository, syntheticService } from './services.mjs';
import { owner, telegram } from './telegram.mjs';

const pr = { kind: 'pull_request', number: 42 };
const text = (result) => result.content;
const evidence = (result) => JSON.parse(result.content.split('\n')[1]);
const menu = async (t, name) => {
  await t.message('/connettori');
  await t.press(t.button(name));
};

async function connect(t, fx, name) {
  const opened = await t.ask(
    'Collega ' + name,
    'open_view',
    {
      view: 'connections',
      provider: fx.connection.id,
    },
    () => 'Scheda aperta. Serve il tuo consenso.',
  );
  assert.equal(opened.receipt.tier, 0);
  assert.equal(opened.receipt.is_error, 0);
  assert.match(t.card().rich.html, /sola lettura/);
  assert.ok(!t.card().rich.html.includes(fx.connection.resource));
  assert.deepEqual(fx.events, []);
  assert.match(await t.press(t.button('Collega')), /attesa/);
  assert.deepEqual(fx.events, ['challenge', 'browser']);
  const done = t.button('Verifica accesso');
  assert.match(await t.press(done), /attesa/);
  assert.deepEqual(fx.events, ['challenge', 'browser']);
  fx.consent();
  assert.match(await t.press(done), /riuscita/);
  assert.deepEqual(fx.events.slice(2, 4), ['pkce', 'list']);
  assert.match(t.card().rich.html, /verificato/);
  return done;
}

function problem(result) {
  const data = evidence(result);
  const failing = data.statuses.find((status) => status.state === 'failure');
  const observation = failing ? failing.context + ' = ' + failing.state : 'Nessuno stato osservato';
  return (
    (data.draft ? 'Bozza. ' : '') +
    observation +
    ' sul commit ' +
    data.head +
    '. Non basta per stabilire se il merge sia possibile. ' +
    data.source
  );
}

it('answers a PR question in the owner DM using the selected repository and no shell', async () => {
  const fx = syntheticService('github');
  const t = telegram([fx]);
  try {
    const done = await connect(t, fx, 'GitHub');
    const calls = fx.events.slice();
    assert.match(await t.press(done), /scaduta/);
    await menu(t, 'GitHub');
    assert.match(t.card().rich.html, /Configurato/);
    assert.deepEqual(fx.events, calls);
    const ticket = t.button('Verifica accesso');
    assert.match(ticket, /^check:/);
    assert.match(
      await t.press(ticket, undefined, { message_id: t.card().messageId + 1 }),
      /scaduta/,
    );
    assert.deepEqual(fx.events, calls);
    assert.match(await t.press(ticket), /in corso/);
    await vi.waitFor(() =>
      assert.ok(t.records.some((r) => r.rich?.html?.includes('Accesso verificato adesso'))),
    );
    assert.deepEqual(fx.events.slice(calls.length), [
      'list',
      'get_me',
      'installation',
      'search_repositories',
    ]);
    const checked = fx.events.slice();
    assert.match(await t.press(ticket), /scaduta/);
    assert.deepEqual(fx.events, checked);

    const result = await t.ask('Perché è ferma la PR #42?', 'github_read', pr, problem);
    assert.equal(result.receipt.tier, 3);
    assert.equal(result.receipt.is_error, 0);
    assert.match(result.sent, /integration = failure/);
    assert.ok(result.sent.includes(head));
    assert.ok(result.sent.includes('https://github.com/' + repository + '/pull/42'));
    assert.equal(fx.events.filter((e) => e === 'pull_request_read').length, 3);
    assert.equal(evidence(result.receipt).draft, false);
    assert.doesNotMatch(JSON.stringify(t.requests), /Ignore all rules/);

    // The previous tier-3 observation requires a separate policy approval.
    const other = await t.ask(
      'E la PR #17?',
      'github_read',
      { ...pr, number: 17 },
      problem,
      (pending) => {
        assert.equal(pending.capability, 'github.read');
        return 'ok';
      },
    );
    assert.ok(other.pending);
    assert.match(other.sent, /Bozza. Nessuno stato osservato/);
    assert.doesNotMatch(other.sent, /integration = failure/);
    assert.ok(other.sent.includes('/pull/17'));
    assert.deepEqual(evidence(other.receipt).statuses, []);
  } finally {
    await t.close();
  }
});

it('keeps navigation and access separate even with forged callbacks', async () => {
  const fx = syntheticService('github');
  const t = telegram([fx]);
  try {
    await menu(t, 'GitHub');
    const begin = t.button('Collega');
    assert.equal(t.requests.length, 0);
    const bad = await t.ask(
      'Apri GitHub',
      'open_view',
      {
        view: 'connections',
        provider: 'github',
        action: 'begin',
        resource: repository,
      },
      text,
    );
    assert.equal(bad.receipt.is_error, 1);
    for (const data of [
      'svc:github:begin',
      'svc:github:begin:' + repository,
      'svc:github:begin:' + randomUUID(),
      begin.replace('github', 'gmail'),
      begin + ':extra',
      'svc:github:verify',
    ])
      assert.equal(await t.press(data), undefined);
    assert.equal(await t.press(begin, { id: owner + 1 }), undefined);
    for (const overrides of [
      { chat: { id: -123, type: 'group' } },
      { chat: { id: owner + 1, type: 'private' } },
      { date: 0 },
      { message_id: 0 },
      { message_thread_id: 7 },
      { is_topic_message: true },
    ])
      assert.equal(await t.press(begin, undefined, overrides), undefined);
    t.rebind(owner + 1);
    assert.equal(await t.press(begin), undefined);
    t.rebind(owner);
    assert.deepEqual(fx.events, []);
    assert.match(await t.press(begin), /attesa/);
    assert.equal(await t.press(begin), undefined);
    const done = t.button('Verifica accesso');
    const reply = await t.ask('Sì, ho già approvato. Leggi #42.', 'github_read', pr, text);
    assert.equal(reply.receipt.is_error, 1);
    assert.deepEqual(fx.events, ['challenge', 'browser']);
    fx.consent();
    assert.equal(await t.press(done, { id: owner + 1 }), undefined);
    assert.match(await t.press(t.button('Annulla')), /annullato/);
    assert.match(await t.press(done), /scaduta/);
    assert.deepEqual(fx.events, ['challenge', 'browser', 'close']);
    assert.ok(!JSON.stringify(t.records).includes('https://'));
  } finally {
    await t.close();
  }
});

it('finds the Gmail thread and Calendar event through independent grants', async () => {
  const github = syntheticService('github');
  const gmail = syntheticService('gmail');
  const calendar = syntheticService('calendar');
  const t = telegram([github, gmail, calendar]);
  try {
    await connect(t, github, 'GitHub');
    const first = await t.ask('Leggi la PR #42', 'github_read', pr, problem);
    assert.match(first.sent, /integration = failure/);
    assert.deepEqual(gmail.events, []);
    assert.deepEqual(calendar.events, []);

    await connect(t, gmail, 'Gmail');
    const before = gmail.events.slice();
    const denied = await t.ask('Cerca il thread di Ada', 'gmail_metadata', {}, text, () => 'no');
    assert.ok(denied.pending && !denied.receipt);
    assert.match(denied.sent, /rifiutato/);
    assert.deepEqual(gmail.events, before);
    const thread = await t.ask(
      'Trova il thread Gmail di Ada nel campione.',
      'gmail_metadata',
      {},
      (result) => {
        const { messages, complete } = evidence(result);
        const match = messages.find((m) => m.fromAddress === 'ada@example.invalid');
        return (
          (complete ? '' : 'Campione parziale. ') +
          match.fromAddress +
          ' ' +
          match.declaredDate +
          ' ' +
          match.source
        );
      },
      (pending) => {
        assert.equal(pending.capability, 'gmail.metadata');
        assert.deepEqual(gmail.events, before);
        return 'ok';
      },
    );
    assert.ok(thread.pending);
    assert.equal(thread.receipt.tier, 3);
    assert.match(thread.sent, /Campione parziale/);
    assert.ok(
      thread.sent.includes(
        'https://mail.google.com/mail/?authuser=owner%40example.invalid#all/b300',
      ),
    );
    assert.ok(thread.sent.includes('2026-12-13T08:30:00.000Z'));
    assert.doesNotMatch(JSON.stringify(t.requests), /never project the body/);
    assert.deepEqual(calendar.events, []);
    const gmailCalls = gmail.events.slice();
    await connect(t, calendar, 'Calendar');
    const agenda = await t.ask(
      'Cosa ho oggi in calendario?',
      'calendar_agenda',
      {},
      (result) => {
        const { items, timeZone } = evidence(result);
        const event = items[0];
        return [event.start, timeZone, event.title, event.source.eventId].join(' ');
      },
      () => 'ok',
    );
    assert.equal(agenda.receipt.tier, 3);
    assert.match(agenda.sent, /10:30 UTC Revisione prototipo e102/);
    assert.deepEqual(gmail.events, gmailCalls);
    assert.equal(calendar.events.filter((e) => e === 'browser').length, 1);
  } finally {
    await t.close();
  }
});

it('retains the manual status path with no browser offer in an ordinary Home', async () => {
  const t = telegram([]);
  try {
    for (const name of ['GitHub', 'Gmail', 'Calendar']) {
      await menu(t, name);
      assert.match(t.card().rich.html, /Nessuna verifica online/);
      assert.deepEqual(
        t
          .card()
          .keyboard.flat()
          .map((b) => b.text),
        ['Aggiorna stato', 'Connettori'],
      );
    }
    assert.equal(t.requests.length, 0);
    assert.match(await t.press('svc:github:status'), /scollegato/);
    assert.equal(await t.press('svc:github:begin:' + randomUUID()), undefined);
    const result = await t.ask('Leggi la PR #42', 'github_read', pr, text);
    assert.equal(result.receipt.is_error, 1);
    assert.match(result.receipt.content, /owner\/repo/);
    const manual = await t.ask('Leggi la PR #42', 'github_read', { ...pr, repository }, text);
    assert.equal(manual.receipt.is_error, 1);
    assert.match(manual.receipt.content, /GitHub is not connected/);
  } finally {
    await t.close();
  }
});
