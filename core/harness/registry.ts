import { claudeHarness } from './claude.js';
import { codexHarness } from './codex.js';
import type { CodingHarness } from './types.js';

/**
 * Gli harness che Muffin conosce, intercambiabili per `id` (ADR-0117 D-7). Aggiungerne
 * uno è un file che implementa `CodingHarness` e una riga qui: il confine (sandbox,
 * budget, dominio, tier 3) sta in `run.ts` e non si riscrive per ciascuno.
 */
export class HarnessRegistry {
  private readonly byId = new Map<string, CodingHarness>();

  constructor(harnesses: readonly CodingHarness[] = [codexHarness, claudeHarness]) {
    for (const h of harnesses) this.register(h);
  }

  register(harness: CodingHarness): void {
    if (!/^[a-z][a-z0-9-]{0,30}$/.test(harness.id)) {
      throw new Error(`id di harness non valido: ${harness.id}`);
    }
    this.byId.set(harness.id, harness);
  }

  get(id: string): CodingHarness | undefined {
    return this.byId.get(id);
  }

  ids(): string[] {
    return [...this.byId.keys()];
  }
}
