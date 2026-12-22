import { expect, it, vi } from 'vitest';
import { previewNotes } from '../../agent/weekly-preview.js';
import { validPreviewIds } from '../../core/gateway/forward.js';
import { fence } from '../../core/memory/spotlight.js';
import { HOST } from './fixtures.js';
import { buildRoutine, Capture } from './harness.js';
import { note } from './weekly-review.js';

function selection(...notes: number[]) {
  return {
    id: 'weekly-view',
    text: 'show selected notes',
    notes,
    signal: new AbortController().signal,
  };
}

it('rejects empty or ambiguous selections', () => {
  for (const invalid of [null, undefined, [], [0], [-1], [1.2], [2 ** 53], ['2'], [1, null]]) {
    expect(validPreviewIds(invalid)).toBe(false);
  }
});

it('checks the runtime memory policy before accessing a selected episode', async () => {
  const { deps, store, provider } = buildRoutine(() => {}, { channel: 'cli' }, new Capture());
  const read = vi.spyOn(store, 'episodeById');
  const decide = vi.fn(() => ({ effect: 'deny', code: 'principal_forbidden' }) as const);
  await expect(previewNotes({ ...deps, decide }, selection(1))).rejects.toThrow(
    'Memory access refused',
  );
  expect(decide).toHaveBeenCalledWith(
    expect.objectContaining({
      capability: 'memory.read',
      tenant: HOST,
      resource: { kind: 'tenant', value: HOST },
      principal: { kind: 'owner', connector: 'cli', externalId: 'local' },
    }),
  );
  expect(read).not.toHaveBeenCalled();
  expect(provider.calls).toHaveLength(0);
});

it('fails the entire selection on unavailable or unattributable evidence', async () => {
  const { deps, store, provider } = buildRoutine(() => {}, { channel: 'cli' }, new Capture());
  const good = note(store, 'original', '07', 'private fixture');
  const old = note(store, 'replaced', '08', 'withdrawn fixture');
  store.supersedeEpisodes(HOST, [old], '2026-12-10T00:00:00.000Z');
  const forwarded = note(store, 'forward', '09', fence('inoltro', 'forwarded fixture').block);
  const base = {
    tenantId: HOST,
    connector: 'cli',
    threadKey: 'test',
    role: 'user',
    kind: 'message',
    content: 'other fixture',
    trustTier: 0,
    createdAt: '2026-12-10T10:00:00.000Z',
    turnId: 'other',
  } as const;
  for (const id of [
    old,
    forwarded,
    999999,
    store.addEpisode({ ...base, tenantId: 'other' }),
    store.addEpisode({ ...base, role: 'agent' }),
    store.addEpisode({ ...base, connector: 'vault' }),
    store.addEpisode({ ...base, trustTier: 3 }),
  ]) {
    await expect(
      previewNotes({ ...deps, decide: () => ({ effect: 'allow' }) }, selection(good, id)),
    ).rejects.toThrow('Unavailable note');
  }
  expect(provider.calls).toHaveLength(0);
});
