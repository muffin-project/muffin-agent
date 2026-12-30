import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';

/**
 * Session exec grants for the Muffin workspace (#1339).
 *
 * The workspace is Muffin's own working tree (sibling of the home, never the
 * home itself), so it needs no persistent project grant — but a sandboxed
 * command there still asks the first time in a session. The owner's yes to
 * that first command is the grant: in-memory only, bound to
 * session + exact root identity (realpath, dev, ino), gone on `/new`,
 * on `/coding revoca`, and on restart. It never widens to a parent, to
 * another session, or to a directory swapped in under the same path.
 */
export type SessionGrant = {
  sessionId: string;
  root: string;
  version: string;
  grantedAt: string;
};

export function rootIdentity(rootReal: string): string | undefined {
  try {
    const stat = statSync(rootReal, { bigint: true });
    if (!stat.isDirectory()) return undefined;
    return createHash('sha256')
      .update(JSON.stringify([rootReal, stat.dev.toString(), stat.ino.toString()]))
      .digest('hex');
  } catch {
    return undefined;
  }
}

export class SessionExecGrants {
  private readonly grants = new Map<string, SessionGrant>();

  private key(sessionId: string, root: string): string {
    return `${sessionId}\0${root}`;
  }

  /** Record the owner's approval. Returns the receipt, or undefined if the root vanished. */
  grant(sessionId: string, rootReal: string): SessionGrant | undefined {
    const version = rootIdentity(rootReal);
    if (version === undefined) return undefined;
    const grant: SessionGrant = {
      sessionId,
      root: rootReal,
      version,
      grantedAt: new Date().toISOString(),
    };
    this.grants.set(this.key(sessionId, rootReal), grant);
    return grant;
  }

  /** The live grant for this session+root, revalidated against the directory now. */
  lookup(sessionId: string, rootReal: string): SessionGrant | undefined {
    const grant = this.grants.get(this.key(sessionId, rootReal));
    if (grant === undefined) return undefined;
    if (rootIdentity(rootReal) !== grant.version) {
      this.grants.delete(this.key(sessionId, rootReal));
      return undefined;
    }
    return grant;
  }

  /** Revoke every grant of a session. Returns how many were live. */
  revoke(sessionId: string): number {
    let removed = 0;
    for (const [key, grant] of this.grants) {
      if (grant.sessionId === sessionId) {
        this.grants.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  list(sessionId: string): SessionGrant[] {
    return [...this.grants.values()].filter((g) => g.sessionId === sessionId);
  }
}
