// Cache scoping: which refs a job may read and write (GitHub's rules), and the
// extra trust gate on writes to shared (branch/tag) scopes.
//
// GitHub encodes a job's cache scopes in the runtime token's `ac` claim, a
// JSON string: [{"Scope":"refs/heads/feat","Permission":3},{"Scope":"refs/heads/main","Permission":1}]
// Permission is a bit set: 1 = read, 2 = write. The order is GitHub's lookup
// order (the job's own ref first, then the PR base, then the default branch).

export type AcScope = { scope: string; permission: number };

export const READ = 1, WRITE = 2;

export function parseAc(ac: unknown): AcScope[] {
  let v = ac;
  if (typeof v === 'string') {
    try { v = JSON.parse(v); } catch { return []; }
  }
  if (!Array.isArray(v)) return [];
  const out: AcScope[] = [];
  for (const s of v) {
    if (!s || typeof s !== 'object') continue;
    const o = s as Record<string, unknown>;
    const scope = o.Scope ?? o.scope;
    const perm = Number(o.Permission ?? o.permission);
    if (typeof scope === 'string' && scope && Number.isInteger(perm)) out.push({ scope, permission: perm });
  }
  return out;
}

/** Readable scopes in token order, de-duplicated. */
export const readScopes = (ac: AcScope[]): string[] =>
  [...new Set(ac.filter(s => s.permission & READ).map(s => s.scope))];

/** The single scope a save lands in: the first writable one. */
export const writeScope = (ac: AcScope[]): string | null => ac.find(s => s.permission & WRITE)?.scope ?? null;

export const isPrScope = (scope: string) => scope.startsWith('refs/pull/');

// Events whose jobs run code that is already on a ref of the repository
// itself. Everything else (pull_request_target, workflow_run, issue_comment,
// ...) runs in a privileged base-branch context while handling content from
// someone else, so it must never write a scope that the default branch reads.
export const TRUSTED_WRITE_EVENTS = new Set([
  'push', 'schedule', 'workflow_dispatch', 'merge_group', 'repository_dispatch', 'release',
]);
export const NEVER_WRITE_SHARED = new Set(['pull_request_target', 'workflow_run', 'issue_comment']);

/**
 * What the control plane knows about the job on the VM. `headRepoId` is
 * optional: every trusted event runs on the base repository's own refs, so
 * it only ever adds a refusal when it is known and differs.
 */
export type WriteContext = { event?: string | null; headRepoId?: number | null; repoId: number };

export type WriteDecision =
  | { allow: true; scope: string; trusted: boolean }
  | { allow: false; message: string; pending?: boolean };

/**
 * Decide whether a save may proceed. `enriched` says whether the control plane
 * has seen the VM's job and its run yet. Fails closed.
 */
export function decideWrite(ac: AcScope[], ctx: WriteContext, enriched: boolean): WriteDecision {
  const scope = writeScope(ac);
  if (!scope) return { allow: false, message: 'cache write denied: token has no writable scope' };
  // A PR can only poison its own PR scope, which no branch ever reads.
  if (isPrScope(scope)) return { allow: true, scope, trusted: false };
  if (!enriched) return { allow: false, message: 'cache write denied: binding pending', pending: true };
  const ev = ctx.event ?? '';
  if (NEVER_WRITE_SHARED.has(ev) || !TRUSTED_WRITE_EVENTS.has(ev)) {
    return { allow: false, message: `cache write denied: event ${ev || 'unknown'} may not write ${scope}` };
  }
  if (ctx.headRepoId != null && ctx.headRepoId !== ctx.repoId) {
    return { allow: false, message: 'cache write denied: head repository is not the base repository' };
  }
  return { allow: true, scope, trusted: true };
}

/**
 * The exact lookup sequence for GetCacheEntryDownloadURL, in GitHub's order:
 * for each readable scope (token order), the primary key exact, the primary
 * key as a prefix, then each restore key exact and as a prefix. A prefix
 * step returns the most recently created match.
 */
export type LookupStep = { scope: string; key: string; mode: 'exact' | 'prefix' };

export function lookupPlan(scopes: string[], key: string, restoreKeys: string[]): LookupStep[] {
  const keys = [key, ...restoreKeys].filter(k => k !== '');
  const out: LookupStep[] = [];
  for (const scope of scopes) {
    for (const k of keys) {
      out.push({ scope, key: k, mode: 'exact' });
      out.push({ scope, key: k, mode: 'prefix' });
    }
  }
  return out;
}
