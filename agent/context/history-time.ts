import { conversationTimeZone, type TenantClass } from './assemble.js';

/** Calendar labels for retained user requests, using the runtime's prompt time zone rule. */
export function historyDayFormatter(classe: TenantClass, timeZone?: string) {
  const formatter = new Intl.DateTimeFormat('it-IT', {
    timeZone: conversationTimeZone(classe, timeZone),
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
  return (createdAt: string): string | undefined => {
    const date = new Date(createdAt);
    return Number.isFinite(date.getTime()) ? formatter.format(date) : undefined;
  };
}
