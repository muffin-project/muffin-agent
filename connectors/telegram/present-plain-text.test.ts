import { describe, expect, it } from 'vitest';
import { presentationOfPlainText } from './present.js';
import { TELEGRAM_MAX } from './render.js';

describe('literal command output', () => {
  it('keeps entity escapes and supplementary Unicode code points inside a message', () => {
    const edge = 'x'.repeat(TELEGRAM_MAX - 1);
    for (const [text, expected] of [
      ['&<', '&amp;&lt;'],
      ['🙂e\u0301', '🙂e\u0301'],
    ]) {
      expect(presentationOfPlainText(edge + text)).toEqual({
        rich: null,
        fallback: [edge, expected],
      });
    }
  });

  it('declines chat delivery when normalization would remove whitespace', () => {
    const first = `${'x'.repeat(TELEGRAM_MAX - 1)} `;
    expect(presentationOfPlainText(first + '  \n\n**letterale**')).toBeNull();
    expect(presentationOfPlainText('testo\tcon tab')).toBeNull();
  });
});
