import { expect, it, vi } from 'vitest';
import { readGmailMetadata } from '../../core/gmail/metadata.js';
import { identify } from '../../core/surface/types.js';
import type { ToolContext } from '../loop.js';
import { makeGmailMetadataTool } from './gmail-metadata.js';

vi.mock('../../core/gmail/metadata.js', () => ({ readGmailMetadata: vi.fn() }));

it('allows only host owner turns to reach the Gmail adapter', async () => {
  const tool = makeGmailMetadataTool('/unused-fixture-home');
  const group = identify(
    { connector: 'telegram', direct: false, authorId: '1', conversationId: 'group-1' },
    '1',
  );
  const owner = identify(
    { connector: 'telegram', direct: true, authorId: '1', conversationId: '1' },
    '1',
  );
  const fixture = {
    turnId: 'fixture-turn',
    sessionId: 'fixture-session',
    taint: () => 1,
    intrinsicTaint: () => 1,
    suspend: () => {},
  } satisfies Partial<ToolContext>;

  for (const ctx of [group, { ...group, tenant: 'host' }, { ...owner, tenant: group.tenant }]) {
    expect(await tool.handler({}, { ...fixture, ...ctx })).toMatchObject({
      isError: true,
      tier: 0,
    });
  }
  expect(readGmailMetadata).not.toHaveBeenCalled();
});
