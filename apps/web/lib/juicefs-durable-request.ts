export type JuicefsRequestScope = {
  userId: string;
  organizationId: string;
  key: string;
};

type IdentityLike = {
  userId?: unknown;
  user_id?: unknown;
  user?: { id?: unknown } | null;
  activeOrgId?: unknown;
  active_org_id?: unknown;
  orgId?: unknown;
  org_id?: unknown;
} | null | undefined;

type RequestRecord = {
  version?: unknown;
  scope?: unknown;
  intent?: unknown;
  key?: unknown;
  method?: unknown;
  path?: unknown;
};

/**
 * A dashboard tab can survive a logout or an organization switch. Keep its
 * browser-side retry records separate from the server's own org-scoped
 * idempotency namespace, and refuse to replay an old identity's record.
 */
export function juicefsIdentityScope(me: IdentityLike): JuicefsRequestScope | null {
  const userId = me?.userId ?? me?.user_id ?? me?.user?.id;
  const organizationId = me?.activeOrgId ?? me?.active_org_id ?? me?.orgId ?? me?.org_id;
  if (typeof userId !== 'string' || !userId || userId.length > 256
    || typeof organizationId !== 'string' || !organizationId || organizationId.length > 256) return null;
  return { userId, organizationId, key: `${encodeURIComponent(userId)}:${encodeURIComponent(organizationId)}` };
}

export function sameJuicefsIdentityScope(left: JuicefsRequestScope | null | undefined, right: unknown): boolean {
  if (!left || !right || typeof right !== 'object') return false;
  const candidate = right as { userId?: unknown; organizationId?: unknown };
  return candidate.userId === left.userId && candidate.organizationId === left.organizationId;
}

/** Only lifecycle routes may enter a pre-I/O replay record. */
export function isDurableJuicefsMutationRoute(methodInput: unknown, pathInput: unknown): boolean {
  const method = String(methodInput || '').toUpperCase();
  const path = String(pathInput || '');
  // The exact collection route is intentionally allowed: it is the public
  // JuiceFS create operation. No other collection or file/object endpoint is.
  if (method === 'POST' && path === '/v1/volumes') return true;
  const segment = '[A-Za-z0-9._~-]+';
  const volumePost = new RegExp(`^/v1/volumes/${segment}/(?:attach|detach|usage/reconcile|snapshots|snapshots/${segment}/restore|git/workspaces)$`);
  const gitProjectPost = new RegExp(`^/v1/git-projects/${segment}/(?:merge|usage/reconcile)$`);
  const gitWorkspacePost = new RegExp(`^/v1/git-workspaces/${segment}/(?:checkpoints|restore)$`);
  if (method === 'POST') return volumePost.test(path) || gitProjectPost.test(path) || gitWorkspacePost.test(path);
  if (method !== 'DELETE') return false;
  return new RegExp(`^/v1/volumes/${segment}(?:/snapshots/${segment})?$`).test(path)
    || new RegExp(`^/v1/git-projects/${segment}$`).test(path)
    || new RegExp(`^/v1/git-workspaces/${segment}$`).test(path);
}

/** Reject malformed, old-version, or cross-account retry records before I/O. */
export function isReplayableJuicefsRequest(scope: JuicefsRequestScope | null | undefined, record: RequestRecord | null | undefined): boolean {
  return record?.version === 2
    && sameJuicefsIdentityScope(scope, record.scope)
    && typeof record.intent === 'string'
    && /^web-[0-9a-f-]{36}$/i.test(String(record.key || ''))
    && isDurableJuicefsMutationRoute(record.method, record.path);
}
