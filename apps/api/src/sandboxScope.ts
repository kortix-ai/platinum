// Sandbox-scoped API keys — a key confined to ONE sandbox and its children, so
// you can hand an agent running inside a sandbox a credential that cannot touch
// the rest of the org.
//
// The scope token is `sandbox:<id>` (singular — deliberately NOT the plural
// `sandboxes` token, which is org-wide). A key carrying it may act on that
// sandbox and on any sandbox whose parent_id is that sandbox, and may create
// new sandboxes only as children of it. Everything else is 403, including every
// other sandbox in the same org.
//
// A sandbox NEVER mints its own key: the key is created the normal way (by a
// user, with this scope) and handed in. There is no self-issue path, so there is
// no privilege ladder to climb.
//
// Membership is one level, which is the whole point of the model — a parent and
// its children. So it is a comparison, plus at most one indexed point lookup:
// no tree walking, no depth cap, no cache to go stale.

import { eq } from 'drizzle-orm';
import { db } from './db/client';
import { sandboxes } from './db/schema';

/** The sandbox ids a scope set confines the caller to. Empty = not confined. */
export function scopedSandboxIds(scopes: unknown): string[] {
  if (!Array.isArray(scopes)) return [];
  const out: string[] = [];
  for (const s of scopes) {
    const m = /^sandbox:([A-Za-z0-9_-]{3,128})$/.exec(String(s).trim());
    // `sandbox:*` is meaningless here (that is what the plural `sandboxes`
    // resource token is for) and must never be read as "every sandbox".
    if (m && m[1] !== '*') out.push(m[1]);
  }
  return out;
}

/** Is this credential confined to a sandbox subtree? */
export function isSandboxScoped(scopes: unknown): boolean {
  return scopedSandboxIds(scopes).length > 0;
}

/**
 * The roots an AUTHENTICATED caller is confined to, decided exactly as the
 * native /v1 scope middleware decides it (server.ts): an operator, an unscoped
 * credential (session, ADMIN_TOKEN) and a full-access '*' key are not confined.
 *
 * Exists for the planes mounted OUTSIDE /v1 — the e2b/Daytona compat surface —
 * which never run that middleware and so must ask the same question themselves.
 * Before this they asked only the path-shaped half (scopeAllows), which a
 * `sandbox:<id>` key always passes, and a key handed to code inside one sandbox
 * reached every other sandbox in its org (security review H1).
 */
export function confinementRoots(auth: { role?: string | null; scopes?: unknown } | null | undefined): string[] {
  if (!auth || auth.role === 'admin' || !Array.isArray(auth.scopes) || auth.scopes.includes('*')) return [];
  return scopedSandboxIds(auth.scopes);
}

/**
 * May a key scoped to `roots` act on `sandboxId`? True for the sandbox itself
 * and for its direct children.
 *
 * Returns false — never throws — on an unknown id, so an auth decision can
 * never surface as an exception a route forgot to catch.
 */
export async function inScope(sandboxId: string, roots: string[]): Promise<boolean> {
  if (!sandboxId || roots.length === 0) return false;
  if (roots.includes(sandboxId)) return true;                  // the sandbox itself
  const [row] = await db.select({ parentId: sandboxes.parentId })
    .from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
  return !!row?.parentId && roots.includes(row.parentId);        // a direct child
}

/**
 * The parent a fork or clone of `source` must be born with when a confined
 * caller makes it, or null when the caller is not confined (the copy then has
 * no parent, exactly as it always had).
 *
 * A create by a `sandbox:<id>` key is forced to parent inside the scope, so the
 * key can manage what it spawned. Fork and clone inserted their row with no
 * parent at all, so the same key could copy its own sandbox into a new billed
 * sandbox outside its scope: 201, then 403 on every GET, stop and DELETE of the
 * id it had just been handed — compute on the org's bill that the code which
 * made it could neither see nor remove.
 *
 * The copy is a direct child of the scope ROOT the source belongs to — the
 * source itself when it is a root, else its parent. Never a child of a child:
 * membership is one level (inScope), so that would strand it the same way. The
 * last fallback is unreachable through the /v1 and compat gates, which have
 * already refused a source outside the scope; if a future caller skips them, the
 * copy still lands where the key can reach it, as a create's would.
 */
export function confinedCopyParent(
  source: { id: string; parentId?: string | null },
  roots: string[],
): string | null {
  if (roots.length === 0) return null;
  if (roots.includes(source.id)) return source.id;
  if (source.parentId && roots.includes(source.parentId)) return source.parentId;
  return roots[0];
}

/**
 * The sandbox id a /v1/sandboxes/... path acts on, or null for collection-level
 * routes (list, create). Anchored to the literal prefix so a lookalike path can
 * never be parsed into a different id.
 */
export function sandboxIdFromPath(path: string): string | null {
  const m = /^\/v1\/sandboxes\/([^/?#]+)/.exec(path);
  const id = m?.[1];
  return id && id !== 'undefined' ? decodeURIComponent(id) : null;
}
