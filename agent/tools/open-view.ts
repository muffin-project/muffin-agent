import { z } from 'zod';
import { replyCapability } from '../../core/policy/doors.js';
import type { RegisteredTool } from '../loop/types.js';

export const OPEN_VIEW_TOOL_NAME = 'open_view';
export const connectionProviders = ['github', 'gmail', 'calendar'] as const;
export type ConnectionProvider = (typeof connectionProviders)[number];

const viewArgs = z.strictObject({
  view: z.literal('connections'),
  provider: z.enum(connectionProviders).optional(),
});

export function makeOpenViewTool(
  open: (turnId: string, provider?: ConnectionProvider) => Promise<boolean>,
): RegisteredTool {
  return {
    capability: replyCapability.id,
    throwTier: 0,
    spec: {
      name: OPEN_VIEW_TOOL_NAME,
      description:
        'Open the native connection view in the current private chat when the owner asks to connect, set up, or inspect the connection to a service. ' +
        'Select GitHub, Gmail or Calendar when named, or omit the provider to open the Connections menu. ' +
        'This shows local status and any available setup steps. It does not connect an account or read from the service.',
      inputSchema: {
        type: 'object',
        properties: {
          view: { type: 'string', enum: ['connections'] },
          provider: { type: 'string', enum: [...connectionProviders] },
        },
        required: ['view'],
        additionalProperties: false,
      },
    },
    handler: async (args, ctx) => {
      const navigation = viewArgs.safeParse(args);
      if (navigation.success && !ctx.signal?.aborted) {
        if (await open(ctx.turnId, navigation.data.provider).catch(() => false)) {
          return { content: 'View shown in the current private chat.', tier: 0 };
        }
      }
      return { content: 'The requested view was not shown.', tier: 0, isError: true };
    },
  };
}
