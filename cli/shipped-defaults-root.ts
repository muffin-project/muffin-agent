import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** The defaults next to the running CLI also exist in packages without Git. */
export function findShippedDefaultsRoot(
  moduleDir: string,
  checkoutRoot: string | null,
): string | null {
  const adjacent = resolve(moduleDir, '..');
  for (const root of [adjacent, checkoutRoot]) {
    if (root === null) continue;
    try {
      if (statSync(join(root, 'defaults')).isDirectory()) return root;
    } catch {
      // The running package may not have shipped defaults. Try the checkout.
    }
  }
  return null;
}
