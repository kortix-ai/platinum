// What a customer may see of a template or snapshot row. The rows carry the
// fleet's own bookkeeping — host-local file paths, the build host, the object
// store bucket and keys, and the snapshot's signing material — none of which a
// customer can act on, and all of which describe our infrastructure to anyone
// with an API key. Operators (role 'admin') keep the full row.
import type { AuthCtx } from '../auth';
import { plainRepoUrl } from '../apps/redact';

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

/** The image of a template built from a repository is `git:<its URL>`, cut to this many characters (templates.ts /from-git). */
export const TEMPLATE_IMAGE_MAX = 256;
/**
 * That URL without a credential it may carry. One cut before its host ended may
 * have lost the @ that says what comes before it is a credential: only its
 * scheme is left.
 */
function publicImage(image: unknown): unknown {
  if (typeof image !== 'string' || !image.startsWith('git:')) return image;
  const url = image.slice(4);
  const host = /^[a-z][a-z0-9+.-]*:[/\\]*/i.exec(url)?.[0] ?? '';
  if (image.length >= TEMPLATE_IMAGE_MAX && !/[/\\]/.test(url.slice(host.length))) return `git:${host}`;
  return `git:${plainRepoUrl(url)}`;
}

// `global` is derived, not stored: a global template is one with no owning org.
// Derived only from a row that carries orgId, so a partial row never claims it.
export function publicTemplate<T extends Record<string, unknown>>(auth: Pick<AuthCtx, 'role'>, row: T): T & { global?: boolean } {
  const shaped: T = auth.role === 'admin' ? { ...row } : omit(row, TEMPLATE_INTERNAL_FIELDS);
  // An app's build can print the app's secrets, which no response carries, an
  // operator's included. Its log is read through the app (/v1/apps/:id/deployments/:d/logs),
  // which needs access to apps and knows what to take out.
  if (row.appId && 'buildLogs' in row) (shaped as Record<string, unknown>).buildLogs = null;
  if ('image' in row) (shaped as Record<string, unknown>).image = publicImage(row.image);
  return 'orgId' in row ? { ...shaped, global: row.orgId == null } : shaped;
}

export function publicSnapshot<T extends Record<string, unknown>>(auth: Pick<AuthCtx, 'role'>, row: T): T {
  return auth.role === 'admin' ? row : omit(row, SNAPSHOT_INTERNAL_FIELDS);
}
