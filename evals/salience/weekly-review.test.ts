import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { test } from 'vitest';
import { searchMemory } from '../../agent/tools/memory.js';
import { fence } from '../../core/memory/spotlight.js';
import { MemoryStore } from '../../core/memory/store.js';
import { HOST } from './fixtures.js';
import {
  correction,
  delay,
  exception,
  note,
  preview,
  replaceWednesday,
  seedWeek,
  week,
} from './weekly-review.js';

const search = (store: MemoryStore) =>
  searchMemory({ store }, HOST, { query: 'Atlante', surface: 'cli', ...week });

test('weekly review cites the exception and respects a replaced note', async () => {
  const db = new Database(':memory:');
  try {
    const store = new MemoryStore(db);
    const { monday, wednesday, friday } = seedWeek(store);
    assert.equal(note(store, 'wed', '09', delay), wednesday);
    assert.equal(store.searchEpisodes(HOST, 'Atlante', 10).length, 3);
    const raw = await search(store);
    for (const [day, text] of [
      ['07', delay],
      ['09', delay],
      ['11', exception],
    ]) {
      assert.ok(raw.content.includes(`[tu via cli, 2026-12-${day}] ${text}`));
    }

    const changes = db.prepare('SELECT total_changes() AS n');
    const initial = changes.get();
    const selected = [monday, wednesday, friday, wednesday];
    const before = preview(store, selected);
    assert.ok(before);
    assert.deepEqual(
      before.sources.map((s) => s.id),
      [monday, wednesday, friday],
    );
    assert.match(before.text, /due note/);
    assert.match(before.text, /dati provvisori/);
    for (const { date, id } of before.sources) assert.ok(before.text.includes(`[${date} #${id}]`));
    assert.match(before.text, /correggere.*lasciar perdere/);
    assert.deepEqual(preview(store, selected), before);

    assert.equal(preview(store, []), null);
    assert.deepEqual(changes.get(), initial);

    // Explicit fixture edit, not automatic interpretation of a reply.
    assert.throws(() => replaceWednesday(store, monday), /Wrong note/);
    const replacement = replaceWednesday(store, wednesday);
    assert.doesNotMatch(preview(store, selected)?.text ?? '', /due note/);
    const after = preview(store, [...selected, replacement]);
    assert.ok(after);
    assert.deepEqual(
      after.sources.map((s) => s.id),
      [monday, friday, replacement],
    );
    assert.match(after.text, /Ritiro.*revisore/);
    assert.ok(after.text.includes(`[2026-12-13 #${replacement}]`));
    assert.doesNotMatch(after.text, /due note|potrebbero bastare/i);
    assert.ok(!after.text.includes(`#${wednesday}]`));
    const revised = await search(store);
    assert.ok(revised.content.includes(correction));
    assert.ok(!revised.content.includes('2026-12-09'));
    assert.equal(store.episodeById(HOST, wednesday)?.content, delay);
  } finally {
    db.close();
  }
});

test('no choice stays silent and ambient evidence cannot support a claim', async () => {
  const db = new Database(':memory:');
  try {
    const store = new MemoryStore(db);
    const { monday, wednesday, friday } = seedWeek(store);
    const old = note(store, 'old', '06', delay);
    const late = note(store, 'late', '14', delay);
    const forwarded = note(store, 'forward', '10', fence('inoltro', delay).block);
    const agent = store.addEpisode({
      tenantId: HOST,
      connector: 'cli',
      threadKey: 'weekly-fixture',
      turnId: 'guess',
      role: 'agent',
      kind: 'message',
      content: 'Atlante. Forse eviti le revisioni.',
      trustTier: 0,
      createdAt: '2026-12-08T10:00:00.000Z',
    });
    // Positive control: both the unselected Wednesday and the guess are
    // retrievable. The normal search is not a consent boundary.
    const raw = await search(store);
    assert.ok(raw.content.includes('2026-12-09'));
    assert.ok(raw.content.includes('Forse eviti'));
    const changes = db.prepare('SELECT total_changes() AS n');
    const before = changes.get();
    assert.equal(preview(store, []), null);
    assert.doesNotMatch(preview(store, [monday, wednesday])?.text ?? '', /due note/);
    const weak = preview(store, [monday, monday, friday, old, late, forwarded, agent]);
    assert.ok(weak);
    assert.deepEqual(
      weak.sources.map((s) => s.id),
      [monday, friday],
    );
    assert.match(weak.text, /Non ho elementi sufficienti/);
    assert.equal(preview(store, [old, late, forwarded, agent]), null);
    assert.deepEqual(changes.get(), before);
  } finally {
    db.close();
  }
});
