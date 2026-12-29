import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { MemoryStore } from '../memory/store.js';
import { estimateSleepWindow, produceCircadianAssertion } from './circadian.js';
import { compileStateBlock } from './compile.js';
import { authorityOf, STATE_DIMENSIONS, validateStateValue } from './dimensions.js';
import { computedConfidence, projectState, type StateAudience } from './project.js';
import type { AssertStateInput } from './store.js';

/**
 * Slice 1 (#1304) verification feature map: dimensions × rooms.
 *
 * Every dimension must project for the owner-private audience, none may
 * leak to a group or an unproven audience, and each guard here was seen
 * fail on a broken variant during development (visibility filter removed,
 * decay removed, authority gate removed, intuited mark removed).
 */

const NOW = new Date('2026-12-29T10:00:00.000Z');
const OWNER: StateAudience = { kind: 'owner-private', tenantId: 'host' };
const GROUP: StateAudience = { kind: 'group', tenantId: 'group:telegram:1' };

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
  return { store, state: store.state, episodeId };
}

function assert(
  h: ReturnType<typeof harness>,
  partial: Partial<AssertStateInput> & Pick<AssertStateInput, 'dimension' | 'value'>,
  at = NOW,
) {
  return h.state.assertState(
    {
      tenantId: 'host',
      subject: 'owner',
      sourceKind: 'said',
      sourceEpisodeIds: [h.episodeId],
      assertedBy: 'owner',
      trustTier: 0,
      ...partial,
    },
    at,
  );
}

describe('state dimensions × rooms', () => {
  it('projects every writable dimension for owner-private, none to group or unknown', () => {
    const h = harness();
    const values: Record<string, { label: string }> = {
      activity: { label: 'working' },
      place: { label: 'Milano' },
      company: { label: 'da solo' },
      inner_state: { label: 'tired' },
      commitments: { label: 'esame di analisi' },
      projects: { label: 'Muffin' },
      self: { label: 'promessa: brief mattutino' },
    };
    for (const dimension of STATE_DIMENSIONS) {
      if (dimension === 'availability') continue; // derived, never written
      assert(h, {
        dimension,
        value: values[dimension]!,
        subject: dimension === 'self' ? 'self' : 'owner',
      });
    }
    const active = h.state.activeAssertions('host');
    const owner = projectState(active, { now: NOW, audience: OWNER });
    // 7 written + derived availability from activity=working.
    expect(owner.dimensions.map((d) => d.dimension).sort()).toEqual([...STATE_DIMENSIONS].sort());
    expect(owner.dimensions.find((d) => d.dimension === 'availability')?.value.label).toBe('busy');

    // Same rows, group audience on another tenant: nothing crosses.
    expect(projectState(active, { now: NOW, audience: GROUP }).dimensions).toEqual([]);
    // Unproven audience: fail-closed.
    expect(projectState(active, { now: NOW, audience: { kind: 'unknown' } }).dimensions).toEqual(
      [],
    );
    // Even a group audience naming the host tenant sees only group-visible rows.
    const hostGroup = projectState(active, {
      now: NOW,
      audience: { kind: 'group', tenantId: 'host' },
    });
    expect(hostGroup.dimensions).toEqual([]);
  });

  it('group-visible assertions of the group tenant project there, private ones do not', () => {
    const h = harness();
    const groupEpisode = h.store.addEpisode({
      tenantId: 'group:telegram:1',
      connector: 'telegram',
      threadKey: 'g',
      role: 'user',
      kind: 'message',
      content: 'fixture gruppo',
      trustTier: 1,
      createdAt: NOW.toISOString(),
    });
    h.state.assertState(
      {
        tenantId: 'group:telegram:1',
        subject: 'owner',
        dimension: 'activity',
        value: { label: 'socialising' },
        sourceKind: 'observed',
        sourceEpisodeIds: [groupEpisode],
        assertedBy: 'connector:telegram',
        trustTier: 1,
        visibility: 'group',
      },
      NOW,
    );
    h.state.assertState(
      {
        tenantId: 'group:telegram:1',
        subject: 'owner',
        dimension: 'inner_state',
        value: { label: 'low' },
        sourceKind: 'observed',
        sourceEpisodeIds: [groupEpisode],
        assertedBy: 'connector:telegram',
        trustTier: 1,
        visibility: 'private',
      },
      NOW,
    );
    const projected = projectState(h.state.activeAssertions('group:telegram:1'), {
      now: NOW,
      audience: GROUP,
    });
    expect(projected.dimensions.map((d) => d.dimension)).toEqual(['activity']);
  });
});

describe('authority-weighted revision', () => {
  it('weak intuited never retires strong said; conflict stays visible', () => {
    const h = harness();
    assert(h, { dimension: 'activity', value: { label: 'awake' } });
    const outcome = assert(h, {
      dimension: 'activity',
      value: { label: 'sleeping' },
      sourceKind: 'intuited',
      assertedBy: 'circadian',
    });
    expect(outcome.kind).toBe('conflict');
    const projected = projectState(h.state.activeAssertions('host'), { now: NOW, audience: OWNER });
    const activity = projected.dimensions.find((d) => d.dimension === 'activity')!;
    expect(activity.value.label).toBe('awake');
    expect(activity.conflicts.map((c) => c.value.label)).toEqual(['sleeping']);
    const compiled = compileStateBlock(projected, { now: NOW });
    expect(compiled.text).toContain('conflitto activity');
    expect(compiled.text).toContain('intuito — ipotesi, non un fatto');
  });

  it('owner correction (equal authority) retires, history kept with reason', () => {
    const h = harness();
    const first = assert(h, { dimension: 'place', value: { label: 'Milano' } });
    const second = assert(
      h,
      { dimension: 'place', value: { label: 'Cagliari' }, reason: 'correction' },
      new Date(NOW.getTime() + 60_000),
    );
    expect(second.kind).toBe('inserted');
    const history = h.state.history('host');
    expect(history).toHaveLength(2);
    const retired = history.find((a) => a.id === (first as { id: number }).id)!;
    expect(retired.supersededAt).not.toBeNull();
    expect(retired.supersedeReason).toBe('correction');
    expect(retired.supersededBy).toBe((second as { id: number }).id);
    const projected = projectState(h.state.activeAssertions('host'), { now: NOW, audience: OWNER });
    expect(projected.dimensions[0]?.value.label).toBe('Cagliari');
  });

  it('set-valued dimensions coexist: two commitments, projects and self values all project', () => {
    const h = harness();
    assert(h, { dimension: 'commitments', value: { label: 'esame di analisi' } });
    assert(h, { dimension: 'commitments', value: { label: 'dentista' } });
    assert(h, { dimension: 'projects', value: { label: 'Muffin' } });
    assert(h, { dimension: 'projects', value: { label: 'Centria' } });
    assert(h, { dimension: 'self', subject: 'self', value: { label: 'promessa: brief' } });
    assert(h, { dimension: 'self', subject: 'self', value: { label: 'promessa: backup' } });

    expect(h.state.activeAssertions('host')).toHaveLength(6);
    expect(h.state.history('host').every((a) => a.supersededAt === null)).toBe(true);
    const projected = projectState(h.state.activeAssertions('host'), { now: NOW, audience: OWNER });
    const labels = (dimension: string) =>
      projected.dimensions
        .filter((d) => d.dimension === dimension)
        .map((d) => d.value.label)
        .sort();
    expect(labels('commitments')).toEqual(['dentista', 'esame di analisi']);
    expect(labels('projects')).toEqual(['Centria', 'Muffin']);
    expect(labels('self')).toEqual(['promessa: backup', 'promessa: brief']);
    expect(projected.dimensions.every((d) => d.conflicts.length === 0)).toBe(true);
    const compiled = compileStateBlock(projected, { now: NOW });
    expect(compiled.text).toContain('esame di analisi');
    expect(compiled.text).toContain('dentista');
  });

  it('duplicate does not block refresh beyond TTL: re-asserted value stays projected', () => {
    const h = harness();
    const first = assert(h, { dimension: 'activity', value: { label: 'working' } });
    // activity TTL is 18h; 20h later the same value is said again.
    const later = new Date(NOW.getTime() + 20 * 3_600_000);
    const refreshed = assert(h, { dimension: 'activity', value: { label: 'working' } }, later);
    expect(refreshed.kind).toBe('inserted');
    const history = h.state.history('host');
    expect(history.find((a) => a.id === (first as { id: number }).id)?.supersededAt).not.toBeNull();
    const projected = projectState(h.state.activeAssertions('host'), {
      now: later,
      audience: OWNER,
    });
    expect(projected.dimensions.find((d) => d.dimension === 'activity')?.value.label).toBe(
      'working',
    );
  });

  it('duplicate does not block upgrade: said after intuited with same label results said', () => {
    const h = harness();
    assert(h, {
      dimension: 'inner_state',
      value: { label: 'tired' },
      sourceKind: 'intuited',
      assertedBy: 'muffin',
    });
    const upgraded = assert(h, { dimension: 'inner_state', value: { label: 'tired' } });
    expect(upgraded.kind).toBe('inserted');
    const projected = projectState(h.state.activeAssertions('host'), { now: NOW, audience: OWNER });
    const inner = projected.dimensions.find((d) => d.dimension === 'inner_state')!;
    expect(inner.sourceKind).toBe('said');
    expect(inner.conflicts).toEqual([]);
    // And the reverse stays a duplicate: a later intuition cannot downgrade it.
    const downgrade = assert(h, {
      dimension: 'inner_state',
      value: { label: 'tired' },
      sourceKind: 'intuited',
      assertedBy: 'muffin',
    });
    expect(downgrade.kind).toBe('duplicate');
  });

  it('authority order: said > read/observed > third-party said > derived > intuited', () => {
    expect(authorityOf('said', 0)).toBeGreaterThan(authorityOf('read', 0));
    expect(authorityOf('read', 0)).toBeGreaterThan(authorityOf('said', 2));
    expect(authorityOf('said', 2)).toBeGreaterThan(authorityOf('derived', 0));
    expect(authorityOf('derived', 0)).toBeGreaterThan(authorityOf('intuited', 0));
  });

  it('provenance is mandatory and derived dimensions reject writes', () => {
    const h = harness();
    expect(() =>
      assert(h, { dimension: 'place', value: { label: 'Roma' }, sourceEpisodeIds: [] }),
    ).toThrow(/provenance/);
    expect(() => assert(h, { dimension: 'availability', value: { label: 'busy' } })).toThrow(
      /derived/,
    );
    expect(validateStateValue('activity', { label: 'flying' })).toBeNull();
    expect(validateStateValue('activity', { label: 'working' })).toEqual({ label: 'working' });
  });
});

describe('projection: validity, decay, confidence, budget', () => {
  it('future sleep window is not current; future commitment is', () => {
    const h = harness();
    assert(h, {
      dimension: 'activity',
      value: { label: 'sleeping' },
      sourceKind: 'intuited',
      assertedBy: 'circadian',
      validFrom: '2026-12-29T23:00:00.000Z',
      validTo: '2026-12-30T07:00:00.000Z',
    });
    assert(h, {
      dimension: 'commitments',
      value: { label: 'esame', detail: 'domani' },
      validFrom: '2026-12-30T09:00:00.000Z',
    });
    const projected = projectState(h.state.activeAssertions('host'), { now: NOW, audience: OWNER });
    expect(projected.dimensions.map((d) => d.dimension)).toEqual(['commitments']);
    const tonight = projectState(h.state.activeAssertions('host'), {
      now: new Date('2026-12-30T01:00:00.000Z'),
      audience: OWNER,
    });
    expect(tonight.dimensions.map((d) => d.dimension)).toContain('activity');
  });

  it('decay anchors at max(validFrom, recordedAt): re-asserted place projects, future commitment survives to its event', () => {
    const h = harness();
    // "da marzo sono a Milano", re-asserted in December: validFrom is when
    // the value started, recordedAt is when it was asserted again. Decay
    // from validFrom alone would never project it (place TTL is 90 days).
    assert(h, {
      dimension: 'place',
      value: { label: 'Milano' },
      validFrom: '2026-03-01T00:00:00.000Z',
    });
    const projectedAt = (now: Date) =>
      projectState(h.state.activeAssertions('host'), { now, audience: OWNER });
    expect(projectedAt(NOW).dimensions.find((d) => d.dimension === 'place')?.value.label).toBe(
      'Milano',
    );
    // A re-assertion a month later is a duplicate of the fresh row, not a
    // second row stacked because the March start looks stale.
    const again = assert(
      h,
      { dimension: 'place', value: { label: 'Milano' }, validFrom: '2026-03-01T00:00:00.000Z' },
      new Date(NOW.getTime() + 30 * 24 * 3_600_000),
    );
    expect(again.kind).toBe('duplicate');
    expect(h.state.history('host')).toHaveLength(1);
    // Still current 60 days after the December assertion, decayed after 90.
    expect(
      projectedAt(new Date(NOW.getTime() + 60 * 24 * 3_600_000)).dimensions.find(
        (d) => d.dimension === 'place',
      )?.value.label,
    ).toBe('Milano');
    expect(
      projectedAt(new Date(NOW.getTime() + 100 * 24 * 3_600_000)).dimensions.find(
        (d) => d.dimension === 'place',
      ),
    ).toBeUndefined();

    // Commitment whose event is 10 days out (TTL 7 days): decay runs from
    // the event, so it is still current on day 8 and gone a week after it.
    const c = harness();
    assert(c, {
      dimension: 'commitments',
      value: { label: 'esame' },
      validFrom: new Date(NOW.getTime() + 10 * 24 * 3_600_000).toISOString(),
    });
    const commitmentAt = (days: number) =>
      projectState(c.state.activeAssertions('host'), {
        now: new Date(NOW.getTime() + days * 24 * 3_600_000),
        audience: OWNER,
      }).dimensions.find((d) => d.dimension === 'commitments');
    expect(commitmentAt(8)?.value.label).toBe('esame');
    expect(commitmentAt(10)?.value.label).toBe('esame');
    expect(commitmentAt(18)).toBeUndefined();
  });

  it('volatile activity decays; a decayed strong value lets the intuited one surface', () => {
    const h = harness();
    const yesterday = new Date(NOW.getTime() - 30 * 3_600_000);
    assert(h, { dimension: 'activity', value: { label: 'awake' } }, yesterday);
    assert(h, {
      dimension: 'activity',
      value: { label: 'sleeping' },
      sourceKind: 'intuited',
      assertedBy: 'circadian',
    });
    const projected = projectState(h.state.activeAssertions('host'), { now: NOW, audience: OWNER });
    const activity = projected.dimensions.find((d) => d.dimension === 'activity')!;
    expect(activity.value.label).toBe('sleeping');
    expect(activity.sourceKind).toBe('intuited');
  });

  it('confidence is computed (source, corroboration, age) and never rendered as a number', () => {
    const h = harness();
    assert(h, { dimension: 'inner_state', value: { label: 'tired' } });
    const [assertion] = h.state.activeAssertions('host');
    const fresh = computedConfidence(assertion!, NOW);
    const stale = computedConfidence(assertion!, new Date(NOW.getTime() + 3 * 24 * 3_600_000));
    expect(fresh).toBeGreaterThan(stale);
    const corroborated = computedConfidence({ ...assertion!, sourceEpisodeIds: [1, 2, 3] }, NOW);
    expect(corroborated).toBeGreaterThan(fresh);
    const intuited = computedConfidence({ ...assertion!, sourceKind: 'intuited' }, NOW);
    expect(intuited).toBeLessThan(fresh);

    const compiled = compileStateBlock(
      projectState(h.state.activeAssertions('host'), { now: NOW, audience: OWNER }),
      { now: NOW },
    );
    expect(compiled.text).toContain("detto dall'owner");
    expect(compiled.text).not.toMatch(/0\.\d|confiden|confidence/i);
  });

  it('compiler respects the token budget and declares overflow', () => {
    const h = harness();
    for (let i = 0; i < 8; i++) {
      assert(h, {
        dimension: (['place', 'company', 'commitments', 'projects'] as const)[i % 4]!,
        value: { label: `valore ${i} ${'x'.repeat(80)}`, detail: 'd'.repeat(200) },
        subject: i < 4 ? 'owner' : 'self',
      });
    }
    const compiled = compileStateBlock(
      projectState(h.state.activeAssertions('host'), { now: NOW, audience: OWNER }),
      { now: NOW, budgetTokens: 200 },
    );
    expect(compiled.overflow).toBeGreaterThan(0);
    expect(compiled.text).toContain('omesse per budget');
    expect(compiled.estimatedTokens).toBeLessThanOrEqual(200);
  });

  it('compiler caps conflicts on the first dimension instead of blowing the budget', () => {
    const h = harness();
    assert(h, { dimension: 'place', value: { label: 'Milano' } });
    // 60 weaker differing values: each renders as a conflict line beside
    // the winner. Uncapped, the first (budget-exempt) line alone was
    // ~3.8k estimated tokens against a 600 budget, overflow declared 0.
    for (let i = 0; i < 60; i++) {
      assert(h, {
        dimension: 'place',
        value: { label: `luogo ${i}` },
        sourceKind: 'intuited',
        assertedBy: 'circadian',
      });
    }
    const projected = projectState(h.state.activeAssertions('host'), { now: NOW, audience: OWNER });
    expect(projected.dimensions[0]?.conflicts).toHaveLength(60);
    const compiled = compileStateBlock(projected, { now: NOW });
    // The winning value is never the thing truncated; conflicts are.
    expect(compiled.text).toContain('place: Milano');
    expect(compiled.estimatedTokens).toBeLessThanOrEqual(600);
    expect(compiled.overflow).toBeGreaterThan(0);
    expect(compiled.text).toContain('(+57 altri conflitti place omessi');
    expect(compiled.text).not.toContain('luogo 0');
  });

  it('maxTier carries the worst included tier for the ceiling', () => {
    const h = harness();
    assert(h, {
      dimension: 'place',
      value: { label: 'Milano' },
      sourceKind: 'read',
      assertedBy: 'connector:calendar',
      trustTier: 2,
    });
    const projected = projectState(h.state.activeAssertions('host'), { now: NOW, audience: OWNER });
    expect(projected.maxTier).toBe(2);
  });
});

describe('circadian estimate', () => {
  function samples(days: number, hours: number[]): Array<{ id: number; createdAt: string }> {
    const out: Array<{ id: number; createdAt: string }> = [];
    let id = 1;
    for (let d = days; d >= 1; d--) {
      for (const hour of hours) {
        const date = new Date(NOW.getTime() - d * 24 * 3_600_000);
        date.setUTCHours(hour, 5, 0, 0);
        out.push({ id: id++, createdAt: date.toISOString() });
      }
    }
    return out;
  }

  it('estimates a night window from a regular rhythm, null from thin data', () => {
    const regular = samples(7, [8, 10, 13, 16, 19, 22]);
    const window = estimateSleepWindow(regular, NOW, 'UTC');
    expect(window).not.toBeNull();
    expect(window!.end.getTime() - window!.start.getTime()).toBeGreaterThanOrEqual(4 * 3_600_000);
    expect(estimateSleepWindow(samples(2, [8, 12, 20]), NOW, 'UTC')).toBeNull();
    expect(estimateSleepWindow([], NOW, 'UTC')).toBeNull();
  });

  it('producer writes an intuited assertion once, idempotent per window', () => {
    const h = harness();
    for (const s of samples(7, [8, 10, 13, 16, 19, 22])) {
      h.store.addEpisode({
        tenantId: 'host',
        connector: 'cli',
        threadKey: 't',
        role: 'user',
        kind: 'message',
        content: 'fixture ritmo',
        trustTier: 0,
        createdAt: s.createdAt,
      });
    }
    expect(produceCircadianAssertion(h.state, 'host', NOW, 'UTC')).toBe('inserted');
    expect(produceCircadianAssertion(h.state, 'host', NOW, 'UTC')).toBe('duplicate');
    const [assertion] = h.state.activeAssertions('host');
    expect(assertion?.sourceKind).toBe('intuited');
    expect(assertion?.assertedBy).toBe('circadian');
    expect(assertion?.value.label).toBe('sleeping');
    expect(assertion!.sourceEpisodeIds.length).toBeGreaterThan(0);
  });
});
