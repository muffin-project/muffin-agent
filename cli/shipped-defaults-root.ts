import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { findCurrentWorktreeRoot } from './git-root.js';

/** A package nested in a consumer repository has no usable Git provenance. */
export function resolveShippedDefaultSources(
  moduleDir: string,
  requiredFile?: string,
): { checkoutRoot: string | null; sourceRoot: string | null } {
  let canonicalModuleDir: string;
  try {
    canonicalModuleDir = realpathSync(moduleDir);
  } catch {
    return { checkoutRoot: null, sourceRoot: null };
  }
  const checkout = findCurrentWorktreeRoot(canonicalModuleDir);
  const checkoutRoot =
    checkout !== null &&
    (canonicalModuleDir === join(checkout, 'cli') ||
      canonicalModuleDir === join(checkout, 'dist', 'cli')) &&
    isMuffinPackage(checkout)
      ? checkout
      : null;

  const adjacent = dirname(canonicalModuleDir);
  for (const root of [adjacent, checkoutRoot]) {
    if (root === null) continue;
    try {
      const defaultsDir = join(root, 'defaults');
      const available =
        requiredFile === undefined
          ? statSync(defaultsDir).isDirectory()
          : statSync(join(defaultsDir, requiredFile)).isFile();
      if (available) return { checkoutRoot, sourceRoot: root };
    } catch {
      // Try the source checkout if the packaged default is unavailable.
    }
  }
  return { checkoutRoot, sourceRoot: null };
}

function isMuffinPackage(root: string): boolean {
  try {
    const manifest: unknown = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    return (
      typeof manifest === 'object' &&
      manifest !== null &&
      'name' in manifest &&
      manifest.name === 'muffin-agent'
    );
  } catch {
    return false;
  }
}
