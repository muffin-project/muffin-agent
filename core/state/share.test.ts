import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { MemoryStore } from '../memory/store.js';
import { compileStateBlock } from './compile.js';
import { STATE_DIMENSIONS, type StateDimension } from './dimensions.js';
import { projectState, type StateAudience } from './project.js';

/**
 * #1308 leakage matrix: dimensions × rooms with unique canaries.
 * Falsifiers: removing `visibleTo`, the sensitivity ceiling, the tenant
 * check, the place-detail strip, or mapping group→owner-private each
 * turn a canary assertion red. Positive owner controls are mandatory —
 * a gate that excludes everything does not pass.
 */

const NOW = new Date('2026-12-29T10:00:00.000Z');
const OWNER: StateAudience = { kind: 'owner-private', tenantId: 'host' };
const GROUP_A: StateAudience = { kind: 'group', tenantId: 'group:telegram:-100' };
const GROUP_B: StateAudience = { kind: 'group', tenantId: 'group:telegram:-200' };

const LABELS: Record<string, string> = {
  activity: 'working',
  place: 'CANARY-place-label',
  company: 'CANARY-company-label',
  inner_state: 'tired',
  commitments: 'CANARY-commitments-label',
  projects: 'CANARY-projects-label',
  self: 'CANARY-self-label',
};

function harness() {
  const store = new MemoryStore(new DatabaseCtor(':memory:'));
  const episodeId = store.addEpisode({
    tenantId: 'host',
    connector: 'cli',
    threadKey: 't',
    role: 'user',
    kind: 'message',
    content: 'fixture',
    trustTier: 0,
    createdAt: NOW.toISOString(),
  });
  for (const dimension of STATE_DIMENSIONS) {
    if (dimension === 'availability') continue;
    store.state.assertState(
      {
        tenantId: 'host',
        subject: dimension === 'self' ? 'self' : 'owner',
        dimension,
        value: { label: LABELS[dimension]!, detail: `CANARY-${dimension}-detail` },
        sourceKind: 'said',
        sourceEpisodeIds: [episodeId],
        assertedBy: 'owner',
        trustTier: 0,
      },
      NOW,
    );
  }
  return { store, state: store.state, episodeId };
}

const rendered = (
  h: ReturnType<typeof harness>,
  audience: StateAudience,
  shares = h.state.sharesFor(audience.kind === 'group' ? audience.tenantId : ''),
) =>
  compileStateBlock(
    projectState(
      [...h.state.activeAssertions('host'), ...h.state.activeAssertions('group:telegram:-100')],
      { now: NOW, audience, shares },
    ),
    { now: NOW },
  ).text ?? '';

describe('leakage matrix dimensions × rooms', () => {
  it('owner-private sees every canary; group/unknown see none unshared', () => {
    const h = harness();
    const ownerText = rendered(h, OWNER);
    for (const dimension of STATE_DIMENSIONS) {
      if (dimension === 'availability') continue;
      expect(ownerText).toContain(`CANARY-${dimension}-detail`);
    }
    expect(ownerText).toContain('busy'); // derived availability

    for (const audience of [GROUP_A, GROUP_B, { kind: 'unknown' } as StateAudience]) {
      const text = rendered(h, audience);
      expect(text).not.toContain('CANARY');
      expect(text).not.toContain('working');
    }
  });

  it('explicit share: visible in A only, place label-deep, inner/company never', () => {
    const h = harness();
    h.state.grantShare(
      {
        subject: 'owner',
        dimension: 'activity',
        targetTenantId: 'group:telegram:-100',
        grantedBy: 'owner',
      },
      NOW,
    );
    h.state.grantShare(
      {
        subject: 'owner',
        dimension: 'place',
        targetTenantId: 'group:telegram:-100',
        grantedBy: 'owner',
      },
      NOW,
    );
    const a = rendered(h, GROUP_A);
    expect(a).toContain('CANARY-activity-detail');
    expect(a).toContain('CANARY-place-label');
    expect(a).not.toContain('CANARY-place-detail'); // detail stripped
    expect(a).not.toContain('CANARY-inner_state');
    expect(a).not.toContain('CANARY-company');
    expect(a).not.toContain('CANARY-commitments');
    expect(a).toContain('busy'); // coarse availability from shared activity

    const b = rendered(h, GROUP_B);
    expect(b).not.toContain('CANARY');
  });

  it('availability-only share is coarse: no activity label or detail', () => {
    const h = harness();
    h.state.grantShare(
      {
        subject: 'owner',
        dimension: 'availability',
        targetTenantId: 'group:telegram:-100',
        grantedBy: 'owner',
      },
      NOW,
    );
    const a = rendered(h, GROUP_A);
    expect(a).toContain('busy');
    expect(a).not.toContain('working');
    expect(a).not.toContain('CANARY');
  });

  it('coarse availability carries its source tier into maxTier', () => {
    const store = new MemoryStore(new DatabaseCtor(':memory:'));
    const episodeId = store.addEpisode({
      tenantId: 'host',
      connector: 'calendar',
      threadKey: 't',
      role: 'user',
      kind: 'message',
      content: 'fixture',
      trustTier: 2,
      createdAt: NOW.toISOString(),
    });
    // Only availability is shared, so the tier-2 activity row itself
    // never projects — but its tier must still raise the ceiling.
    store.state.assertState(
      {
        tenantId: 'host',
        subject: 'owner',
        dimension: 'activity',
        value: { label: 'working', detail: 'CANARY-activity-detail' },
        sourceKind: 'read',
        sourceEpisodeIds: [episodeId],
        assertedBy: 'connector:calendar',
        trustTier: 2,
      },
      NOW,
    );
    store.state.grantShare(
      {
        subject: 'owner',
        dimension: 'availability',
        targetTenantId: 'group:telegram:-100',
        grantedBy: 'owner',
      },
      NOW,
    );
    const projected = projectState(store.state.activeAssertions('host'), {
      now: NOW,
      audience: GROUP_A,
      shares: store.state.sharesFor('group:telegram:-100'),
    });
    expect(projected.dimensions.map((d) => d.dimension)).toEqual(['availability']);
    expect(projected.dimensions[0]?.trustTier).toBe(2);
    expect(projected.maxTier).toBe(2);
  });

  it('revocation and expiry stop future contexts', () => {
    const h = harness();
    h.state.grantShare(
      {
        subject: 'owner',
        dimension: 'projects',
        targetTenantId: 'group:telegram:-100',
        grantedBy: 'owner',
        expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
      },
      NOW,
    );
    expect(rendered(h, GROUP_A)).toContain('CANARY-projects');
    const later = compileStateBlock(
      projectState(h.state.activeAssertions('host'), {
        now: new Date(NOW.getTime() + 120_000),
        audience: GROUP_A,
        shares: h.state.sharesFor('group:telegram:-100'),
      }),
      { now: new Date(NOW.getTime() + 120_000) },
    ).text;
    expect(later ?? '').not.toContain('CANARY-projects');

    h.state.grantShare(
      {
        subject: 'owner',
        dimension: 'commitments',
        targetTenantId: 'group:telegram:-100',
        grantedBy: 'owner',
      },
      NOW,
    );
    expect(rendered(h, GROUP_A)).toContain('CANARY-commitments');
    h.state.revokeShare(
      { subject: 'owner', dimension: 'commitments', targetTenantId: 'group:telegram:-100' },
      NOW,
    );
    expect(rendered(h, GROUP_A)).not.toContain('CANARY-commitments');
  });

  it('forced group visibility / forced share rows still hit the ceiling', () => {
    const h = harness();
    // Hand-forced visibility='group' on host sensitive rows + a share
    // row inserted past grantShare's refusal: projection must hold.
    const db = (h.store as unknown as { db: DatabaseCtor.Database }).db;
    db.prepare(`UPDATE state_assertions SET visibility='group'`).run();
    db.prepare(
      `INSERT INTO state_shares (subject, dimension, target_tenant_id, granted_by, granted_at)
       VALUES ('owner','inner_state','group:telegram:-100','forced',?)`,
    ).run(NOW.toISOString());
    db.prepare(
      `INSERT INTO state_shares (subject, dimension, target_tenant_id, granted_by, granted_at)
       VALUES ('owner','company','group:telegram:-100','forced',?)`,
    ).run(NOW.toISOString());
    const a = rendered(h, GROUP_A);
    expect(a).not.toContain('CANARY-inner_state');
    expect(a).not.toContain('CANARY-company');
    expect(() =>
      h.state.grantShare(
        {
          subject: 'owner',
          dimension: 'inner_state',
          targetTenantId: 'group:telegram:-100',
          grantedBy: 'owner',
        },
        NOW,
      ),
    ).toThrow(/never shared/);
  });

  it('intuited activity never enters a group, even shared', () => {
    const h = harness();
    const episodeId = h.episodeId;
    // Replace said activity with intuited (weaker: conflict beside said;
    // retire said via correction first for a clean read).
    h.state.assertState(
      {
        tenantId: 'host',
        subject: 'owner',
        dimension: 'activity',
        value: { label: 'sleeping', detail: 'CANARY-said-activity' },
        sourceKind: 'said',
        sourceEpisodeIds: [episodeId],
        assertedBy: 'owner',
        trustTier: 0,
        reason: 'correction',
      },
      NOW,
    );
    h.state.assertState(
      {
        tenantId: 'host',
        subject: 'owner',
        dimension: 'activity',
        value: { label: 'resting', detail: 'CANARY-intuited-activity' },
        sourceKind: 'intuited',
        sourceEpisodeIds: [episodeId],
        assertedBy: 'circadian',
        trustTier: 0,
      },
      NOW,
    );
    h.state.grantShare(
      {
        subject: 'owner',
        dimension: 'activity',
        targetTenantId: 'group:telegram:-100',
        grantedBy: 'owner',
      },
      NOW,
    );
    const a = rendered(h, GROUP_A);
    expect(a).not.toContain('CANARY-intuited-activity');
    expect(a).not.toContain('resting');
  });
});
