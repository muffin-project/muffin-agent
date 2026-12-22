import { readSecret } from '../config/config.js';

/** Check a static credential again after async work. Never publish an old
 * verification or send the next page with a replaced credential. */
export function credentialIsCurrent(home: string, ref: string, expected: string): boolean {
  try {
    return readSecret(ref, home) === expected;
  } catch {
    return false;
  }
}
