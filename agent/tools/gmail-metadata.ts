import { z } from 'zod';
import type { ServiceReader } from '../../core/connections/mcp-read.js';
import { readGmailMetadata } from '../../core/gmail/metadata.js';
import { fence } from '../../core/memory/spotlight.js';
import type { CapabilityDecl } from '../../core/policy/types.js';
import type { RegisteredTool } from '../loop.js';

export const gmailMetadataCapability: CapabilityDecl = {
  id: 'gmail.metadata',
  effect: 'external',
  risk: 'medium',
  reversible: 'yes',
  rerunnable: true,
  resourceKind: 'none',
  policyArgs: [],
  hostOnly: true,
};

const argsSchema = z.strictObject({});

export function makeGmailMetadataTool(source: string | ServiceReader<'gmail'>): RegisteredTool {
  return {
    capability: gmailMetadataCapability.id,
    spec: {
      name: 'gmail_metadata',
      description:
        'Use it when you need a small sample of sender addresses and declared dates from the Gmail account selected by the owner. ' +
        'Report when the sample is partial or more messages are available. ' +
        'Not for choosing an account, searching mail, reading subjects or message bodies, or changing mail.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    throwTier: 0,
    async handler(args, ctx) {
      if (ctx.principal.kind !== 'owner' || ctx.tenant !== 'host') {
        return {
          content: 'Gmail metadata is limited to private owner turns.',
          isError: true,
          tier: 0,
        };
      }
      if (!argsSchema.safeParse(args).success) {
        return { content: 'Gmail metadata takes no arguments.', isError: true, tier: 0 };
      }
      const result =
        typeof source === 'string'
          ? await readGmailMetadata(source, ctx.signal)
          : await source.read(ctx);
      if (!result.ok) return { content: result.message, isError: true, tier: 0 };
      return { content: fence('gmail', result.content, 'Gmail message metadata').block, tier: 3 };
    },
  };
}
