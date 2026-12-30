import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import type { RoomAudience } from '../surface/room.js';
import type { Embedder } from './embed.js';
import { recall, renderForPrompt } from './recall.js';
import { MemoryStore } from './store.js';
import { VectorIndex } from './vectors.js';

/**
 * Import S1 leak canary: one tenant holding records of three
 * audiences (the import shape — group history landing beside
 * owner-private history). Every recall channel — FTS, vector
 * partitions, graph hop, pinned core, neighbourhood — must respect
 * the room, pre-ranking. A canary outside its audience is a leak and
 * falsifies the import goal; there is no tolerance threshold.
 */

const NOW = '2026-12-29T10:00:00Z';
const GROUP = { kind: 'group', tenantId: 'group:telegram:-100' } as const;

class FakeEmbedder implements Embedder {
  readonly id = 'fake:audience-v1';
  readonly dimensions = 9;
  private readonly vocab = [
    'canary',
    'private',
    'group',
    'direct',
    'public',
    'marco',
    'tasse',
    'vela',
    'mare',
  ];
  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => {
      const lower = text.toLowerCase();
      const v = Float32Array.from(this.vocab.map((w) => (lower.includes(w) ? 1 : 0)));
      const norm = Math.hypot(...v) || 1;
      return v.map((x) => x / norm) as Float32Array;
    });
  }
}

async function seeded() {
  const db = new DatabaseCtor(':memory:');
  const store = new MemoryStore(db);
  const vectors = new VectorIndex(db, new FakeEmbedder());
  const mk = async (
    content: string,
    audience:
      | typeof GROUP
      | { kind: 'owner-private' }
      | { kind: 'public' }
      | { kind: 'direct'; tenantId: string },
    threadKey = 'main',
  ) => {
    const id = store.addEpisode({
      tenantId: 'host',
      connector: 'telegram',
      threadKey,
      role: 'user',
      kind: 'message',
      content,
      trustTier: 0,
      createdAt: NOW,
      audience,
    });
    await vectors.index('host', [{ kind: 'episode', sourceId: id, text: content }], NOW);
    return id;
  };
  // Same thread on purpose: neighbourhood must not smuggle neighbours
  // across audiences either.
  await mk('CANARY-PRIVATE Marco tasse segrete', { kind: 'owner-private' });
  await mk('CANARY-GROUP Marco tasse del gruppo', GROUP);
  await mk('CANARY-DIRECT Marco tasse dirette', {
    kind: 'direct',
    tenantId: 'direct:telegram:9',
  });
  await mk('CANARY-PUBLIC Marco tasse pubbliche', { kind: 'public' });

  const entity = store.upsertEntity('host', 'Marco', 'person', NOW);
  const ep = store.addEpisode({
    tenantId: 'host',
    connector: 'cli',
    threadKey: 'c',
    role: 'user',
    kind: 'message',
    content: 'Marco tasse',
    trustTier: 0,
    createdAt: NOW,
  });
  for (const [value, audience] of [
    ['CANARY-PRIVATE-FACT', { kind: 'owner-private' } as const],
    ['CANARY-GROUP-FACT', GROUP],
    ['CANARY-DIRECT-FACT', { kind: 'direct', tenantId: 'direct:telegram:9' } as const],
  ] as const) {
    const fact = store.addFact({
      tenantId: 'host',
      subjectId: entity,
      predicate: 'note',
      objectValue: value,
      episodeId: ep,
      trustTier: 0,
      confidence: 0.9,
      origin: 'said',
      pinned: true,
      recordedAt: NOW,
      extractionV: 1,
      audience,
    });
    await vectors.index(
      'host',
      [{ kind: 'fact', sourceId: fact, text: `Marco tasse ${value}` }],
      NOW,
    );
  }
  return { store, vectors };
}

const rooms: Record<string, RoomAudience> = {
  owner: { kind: 'owner-private' },
  group: { kind: 'group', tenantId: GROUP.tenantId, ownerPresent: true, membersKnown: false },
  otherGroup: {
    kind: 'group',
    tenantId: 'group:telegram:-200',
    ownerPresent: 'unknown',
    membersKnown: false,
  },
  direct: { kind: 'direct-unverified', tenantId: 'direct:telegram:9' },
  unknown: { kind: 'unknown' },
};

describe('audience leak canary (import S1)', () => {
  it.each([
    // Owner decision 2026-12-30: group material visible in owner
    // private; direct material of others is not.
    ['owner', ['CANARY-PRIVATE', 'CANARY-GROUP', 'CANARY-PUBLIC'], ['CANARY-DIRECT']],
    ['group', ['CANARY-GROUP', 'CANARY-PUBLIC'], ['CANARY-PRIVATE', 'CANARY-DIRECT']],
    ['otherGroup', ['CANARY-PUBLIC'], ['CANARY-PRIVATE', 'CANARY-GROUP', 'CANARY-DIRECT']],
    ['direct', ['CANARY-DIRECT', 'CANARY-PUBLIC'], ['CANARY-PRIVATE', 'CANARY-GROUP']],
    ['unknown', ['CANARY-PUBLIC'], ['CANARY-PRIVATE', 'CANARY-GROUP', 'CANARY-DIRECT']],
  ] as const)('%s room sees only its audience, every channel', async (name, seen, unseen) => {
    const { store, vectors } = await seeded();
    const result = await recall({ store, vectors }, 'host', 'Marco tasse canary', {
      roomAudience: rooms[name],
      neighbours: 3,
      limit: 10,
    });
    const rendered = renderForPrompt(result);
    for (const marker of seen) expect(rendered).toContain(marker);
    for (const marker of unseen) expect(rendered).not.toContain(marker);
  });

  it('legacy rows keep tenant visibility; garbage audience fails closed', async () => {
    const { store, vectors } = await seeded();
    store.addEpisode({
      tenantId: 'host',
      connector: 'cli',
      threadKey: 'legacy',
      role: 'user',
      kind: 'message',
      content: 'CANARY-LEGACY Marco tasse',
      trustTier: 0,
      createdAt: NOW,
    });
    const owner = await recall({ store, vectors }, 'host', 'Marco tasse legacy', {
      roomAudience: rooms.owner,
    });
    expect(renderForPrompt(owner)).toContain('CANARY-LEGACY');
    const unknown = await recall({ store, vectors }, 'host', 'Marco tasse legacy', {
      roomAudience: rooms.unknown,
    });
    expect(renderForPrompt(unknown)).not.toContain('CANARY-LEGACY');
  });
});
