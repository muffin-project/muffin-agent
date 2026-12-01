import { describe, expect, it } from 'vitest';
import { fsCapabilities } from '../../agent/tools/fs.js';
import { shellCapability, shellWriteCapability } from '../../agent/tools/shell.js';
import { CHECKPOINTED_CAPABILITIES, causeFor } from './checkpointer.js';

describe('quali capability prendono un checkpoint', () => {
  it('ogni capability di scrittura sul workspace è coperta; le letture e la shell di sola lettura no', () => {
    const scrivono = [...fsCapabilities, shellCapability, shellWriteCapability].filter(
      (c) => c.effect === 'host' && c.id !== shellCapability.id,
    );
    expect(scrivono.length).toBeGreaterThanOrEqual(3);
    for (const c of scrivono) expect(CHECKPOINTED_CAPABILITIES.has(c.id), c.id).toBe(true);
    for (const c of fsCapabilities.filter((c) => c.effect === 'context'))
      expect(CHECKPOINTED_CAPABILITIES.has(c.id), c.id).toBe(false);
    expect(CHECKPOINTED_CAPABILITIES.has(shellCapability.id)).toBe(false);
  });

  it('un comando di shell prende un checkpoint per comando, un tool file uno per turno', () => {
    expect(causeFor('sys.shell.write')).toBe('pre-exec');
    expect(causeFor('fs.write')).toBe('pre-turn');
  });
});
