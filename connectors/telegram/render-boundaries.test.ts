import { describe, expect, it } from 'vitest';
import { splitHtml } from './render.js';

describe('Telegram legacy chunk boundaries', () => {
  it('keeps entities and Unicode intact within a continued code block', () => {
    const open = '<pre><code class="language-ts">';
    const close = '</code></pre>';
    const content = `${'x'.repeat(54)}&amp;${'🙂'.repeat(90)}&lt;end&gt;`;
    const parts = splitHtml(open + content + close, 100);
    expect(parts.length).toBeGreaterThan(2);
    expect(
      parts
        .map((part) => {
          expect(part.length).toBeLessThanOrEqual(100);
          expect(part.startsWith(open) && part.endsWith(close)).toBe(true);
          const body = part.slice(open.length, -close.length);
          expect(body.replace(/&(?:amp|lt|gt);/g, '')).not.toMatch(/[&\uD800-\uDFFF]/u);
          return body;
        })
        .join(''),
    ).toBe(content);
  });

  it('rejects a budget that cannot fit even the first entity', () => {
    expect(() => splitHtml('&amp;letterale', 4)).toThrow(RangeError);
  });
});
