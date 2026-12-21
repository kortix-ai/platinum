// What a customer may see of a template or snapshot row. The rows carry the
// fleet's own bookkeeping — host-local file paths, the build host, the object
// store bucket and keys, and the snapshot's signing material — none of which a
// customer can act on, and all of which describe our infrastructure to anyone
// with an API key. Operators (role 'admin') keep the full row.
import type { AuthCtx } from '../auth';

const TEMPLATE_INTERNAL_FIELDS = [
  'kernelPath', 'rootfsPath', 'hostId',
  'manifestS3Key', 'manifestS3Bucket', 'manifestSha256',
  'chunkSize', 'chunkCount',
] as const;

const SNAPSHOT_INTERNAL_FIELDS = ['manifestKey', 'manifestSignature', 'hostId'] as const;

function omit<T extends Record<string, unknown>>(row: T, keys: readonly string[]): T {
  const out: Record<string, unknown> = { ...row };
  for (const k of keys) delete out[k];
  return out as T;
}

// `global` is derived, not stored: a global template is one with no owning org.
// Derived only from a row that carries orgId, so a partial row never claims it.
export function publicTemplate<T extends Record<string, unknown>>(auth: Pick<AuthCtx, 'role'>, row: T): T & { global?: boolean } {
  const shaped: T = auth.role === 'admin' ? { ...row } : omit(row, TEMPLATE_INTERNAL_FIELDS);
  // An app's build can print the app's secrets, which no response carries, an
  // operator's included. Its log is read through the app (/v1/apps/:id/deployments/:d/logs),
  // which needs access to apps and knows what to take out.
  if (row.appId && 'buildLogs' in row) (shaped as Record<string, unknown>).buildLogs = null;
  return 'orgId' in row ? { ...shaped, global: row.orgId == null } : shaped;
}

export function publicSnapshot<T extends Record<string, unknown>>(auth: Pick<AuthCtx, 'role'>, row: T): T {
  return auth.role === 'admin' ? row : omit(row, SNAPSHOT_INTERNAL_FIELDS);
}
