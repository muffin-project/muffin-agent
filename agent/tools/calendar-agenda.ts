import { z } from 'zod';
import { readCalendarAgenda } from '../../core/calendar/agenda.js';
import type { ServiceReader } from '../../core/connections/mcp-read.js';
import { fence } from '../../core/memory/spotlight.js';
import type { CapabilityDecl } from '../../core/policy/types.js';
import type { RegisteredTool } from '../loop.js';

export const calendarAgendaCapability: CapabilityDecl = {
  id: 'calendar.agenda',
  effect: 'external',
  risk: 'medium',
  reversible: 'yes',
  rerunnable: true,
  resourceKind: 'none',
  policyArgs: [],
  hostOnly: true,
};

const agendaArgs = z.strictObject({});

export function makeCalendarAgendaTool(source: string | ServiceReader<'calendar'>): RegisteredTool {
  return {
    capability: calendarAgendaCapability.id,
    spec: {
      name: 'calendar_agenda',
      description:
        'Use it when you need today’s agenda from the calendar selected by the owner. ' +
        'Returns timed and all-day events with sources and a completeness indicator. ' +
        'Not for choosing a calendar or changing an event.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    throwTier: 0,
    async handler(args, ctx) {
      if (ctx.principal.kind !== 'owner' || ctx.tenant !== 'host') {
        return {
          content: 'Calendar agenda is limited to private owner turns.',
          isError: true,
          tier: 0,
        };
      }
      if (!agendaArgs.safeParse(args).success) {
        return {
          content: 'Calendar agenda takes no arguments. It reads today from the selected calendar.',
          isError: true,
          tier: 0,
        };
      }
      const result =
        typeof source === 'string'
          ? await readCalendarAgenda(source, ctx.signal)
          : await source.read(ctx);
      if (!result.ok) return { content: result.message, isError: true, tier: 0 };
      return {
        content: fence('calendar', result.content, 'Google Calendar agenda').block,
        tier: 3,
      };
    },
  };
}
