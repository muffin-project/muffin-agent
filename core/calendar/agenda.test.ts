import { describe, expect, it } from 'vitest';
import { agendaDay } from './agenda.js';

describe('calendar civil-day boundaries', () => {
  it.each([
    [
      '2027-03-27T01:30:00.000Z',
      'America/Nuuk',
      '2027-03-26',
      '2027-03-26T02:00:00.000Z',
      '2027-03-27T02:00:00.000Z',
    ],
    [
      '2026-03-29T21:59:59.999Z',
      'Europe/Rome',
      '2026-03-29',
      '2026-03-28T23:00:00.000Z',
      '2026-03-29T22:00:00.000Z',
    ],
    [
      '2026-03-29T22:00:00.000Z',
      'Europe/Rome',
      '2026-03-30',
      '2026-03-29T22:00:00.000Z',
      '2026-03-30T22:00:00.000Z',
    ],
    [
      '2026-10-25T14:00:00.000Z',
      'Europe/Rome',
      '2026-10-25',
      '2026-10-24T22:00:00.000Z',
      '2026-10-25T23:00:00.000Z',
    ],
    [
      '2026-11-01T16:00:00.000Z',
      'America/Havana',
      '2026-11-01',
      '2026-11-01T04:00:00.000Z',
      '2026-11-02T05:00:00.000Z',
    ],
    [
      '2018-11-04T14:00:00.000Z',
      'America/Sao_Paulo',
      '2018-11-04',
      '2018-11-04T03:00:00.000Z',
      '2018-11-05T02:00:00.000Z',
    ],
  ])('derives the civil day at %s in %s', (instant, zone, date, start, end) => {
    const window = agendaDay(Date.parse(instant), zone);
    expect(window.date).toBe(date);
    expect(window.start.toUTC().toISO()).toBe(start);
    expect(window.end.toUTC().toISO()).toBe(end);
  });
});
