import { calendarAgendaStatus } from '../core/calendar/agenda.js';
import {
  type ConnectionProvider,
  createConnectionController,
} from '../core/connections/controller.js';
import type { ServiceReader } from '../core/connections/mcp-read.js';
import { githubConnectionProvider } from '../core/github/connection.js';
import { githubReadStatus, type readGithub } from '../core/github/read.js';
import { gmailMetadataStatus } from '../core/gmail/metadata.js';
import { makeCalendarAgendaTool } from './tools/calendar-agenda.js';
import { makeGithubReadTool } from './tools/github-read.js';
import { makeGmailMetadataTool } from './tools/gmail-metadata.js';

type Connected<Id extends string, Input = void> = ServiceReader<Id, Input> & {
  provider: ConnectionProvider;
};

export type ServiceReads = {
  github?: Connected<'github', Parameters<typeof readGithub>[1]>;
  gmail?: Connected<'gmail'>;
  calendar?: Connected<'calendar'>;
};

/** Bind both sides together. A withdrawn session must never fall back to a manual credential. */
export function bindServiceReads(home: string, readers: ServiceReads = {}) {
  const providers: ConnectionProvider[] = [];
  for (const [id, reader] of Object.entries(readers)) {
    if (
      reader.id !== id ||
      reader.provider.id !== id ||
      !reader.provider.browserConsentAvailable ||
      reader.provider.resource !== reader.resource
    )
      throw new Error('Service does not match its connection.');
    providers.push(reader.provider);
  }
  if (!readers.github) providers.push(githubConnectionProvider(home));
  return {
    controller: createConnectionController(providers),
    status: {
      github: () => githubReadStatus(home).detail,
      gmail: () => gmailMetadataStatus(home).detail,
      calendar: () => calendarAgendaStatus(home).detail,
    },
    tools: [
      makeGithubReadTool(readers.github ?? home),
      makeCalendarAgendaTool(readers.calendar ?? home),
      makeGmailMetadataTool(readers.gmail ?? home),
    ],
  };
}
