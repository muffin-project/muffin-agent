import { describe, expect, it } from 'vitest';
import { apreUnTurno } from './connector.js';

const gruppo = { isPrivate: false, meUsername: 'MuffinAgentTestBot' };

describe('Telegram group mention gate', () => {
  it('requires clear separators around a mention without Telegram entities', () => {
    expect(apreUnTurno({ ...gruppo, testo: 'Caffè: (@MuffinAgentTestBot)!' })).toBe(true);
    expect(apreUnTurno({ ...gruppo, testo: 'Ciao @MuffinAgentTestBot.' })).toBe(true);
    for (const testo of [
      'support+@MuffinAgentTestBot.example',
      'support-@MuffinAgentTestBot.example',
      '"support"@MuffinAgentTestBot.example',
      '@MuffinAgentTestBot.example',
    ]) {
      expect(apreUnTurno({ ...gruppo, testo })).toBe(false);
    }
  });

  it('matches Telegram mention spans in UTF-16 and rejects contradictory email spans', () => {
    const prefix = '🐞';
    const mention = '@muffinagenttestbot';
    const testo = prefix + mention;
    const entity = { type: 'mention', offset: prefix.length, length: mention.length } as const;
    expect(apreUnTurno({ ...gruppo, testo, entities: [entity] })).toBe(true);
    expect(apreUnTurno({ ...gruppo, testo, entities: [{ ...entity, offset: 1 }] })).toBe(false);
    expect(apreUnTurno({ ...gruppo, testo: mention, entities: [] })).toBe(false);
    const email = `support-${mention}.example`;
    expect(
      apreUnTurno({
        ...gruppo,
        testo: email,
        entities: [
          { ...entity, offset: email.indexOf(mention) },
          { type: 'email', offset: 0, length: email.length },
        ],
      }),
    ).toBe(false);
    expect(apreUnTurno({ ...gruppo, testo: email, entities: [], citato: { da: 'muffin' } })).toBe(
      true,
    );
  });
});
