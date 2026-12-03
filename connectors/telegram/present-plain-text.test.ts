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

  it('keeps spaces and line breaks at a chunk boundary', () => {
    const first = `${'x'.repeat(TELEGRAM_MAX - 1)} `;
    const second = '  \n\n**letterale**  ';
    expect(presentationOfPlainText(first + second).fallback).toEqual([first, second]);
  });
});
