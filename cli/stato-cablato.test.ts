import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const CLI = dirname(fileURLToPath(import.meta.url));

describe('il contatore sul bordo del prompt (ADR-0118 U4)', () => {
  it("repl.ts mette footerCounter(collectActivity(...)) nell'etichetta della textzone", () => {
    const src = readFileSync(join(CLI, 'repl.ts'), 'utf8');
    expect(src).toMatch(
      /etichetta: style\.dim\([\s\S]*footerCounter\(collectActivity\(runtime\.db/,
    );
  });
});
