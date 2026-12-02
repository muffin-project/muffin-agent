/**
 * The credential reference of a connection, or `undefined` when the owner
 * declared `auth: 'none'`. The one place that answers "does this link carry a
 * secret?", so a caller never reads `apiKeyRef` and treats absence as a bug or
 * — worse — as permission.
 */
export function keyRefOf(provider: {
  apiKeyRef?: string | undefined;
  auth?: 'none' | undefined;
}): string | undefined {
  return provider.auth === 'none' ? undefined : provider.apiKeyRef;
}
