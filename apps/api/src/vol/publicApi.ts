// The public volume API: 39 operations, every one at the URL it already had.
//
// 22 earlier operations leave the reference. Each still answers exactly as
// before, with a Deprecation header that names its replacement, and each call
// is counted (deprecatedVolumeCalls) so we can see who still uses it before any
// is retired. The replacement is a field or a query value on one of the 39,
// served by the same code the earlier route runs.
//
// This table is what the reference is built from (openapi/generate.ts marks
// the deprecated ones, apps/web/lib/openapi.ts leaves them out) and what
// volumes.publicApi.test.ts holds the live routes to.

/** The 39 operations the reference lists, as "METHOD path" in OpenAPI form. */
export const PUBLIC_VOLUME_OPERATIONS = [
  // Volumes
  'GET /v1/volumes',
  'POST /v1/volumes',
  'GET /v1/volumes/{v}',
  'PATCH /v1/volumes/{v}',
  'DELETE /v1/volumes/{v}',
  'GET /v1/volumes/{v}/health',
  // Files
  'GET /v1/volumes/{v}/files',
  'GET /v1/volumes/{v}/files/stat',
  'GET /v1/volumes/{v}/files/content',
  'PUT /v1/volumes/{v}/files/content',
  'POST /v1/volumes/{v}/files/move',
  'POST /v1/volumes/{v}/files/copy',
  'POST /v1/volumes/{v}/files/folder',
  'DELETE /v1/volumes/{v}/files',
  // Versions
  'POST /v1/volumes/{v}/commit',
  'GET /v1/volumes/{v}/commits',
  'GET /v1/volumes/{v}/commits/{ref}',
  'GET /v1/volumes/{v}/diff',
  'POST /v1/volumes/{v}/restore',
  'POST /v1/volumes/{v}/fork',
  'GET /v1/volumes/{v}/tags',
  'PUT /v1/volumes/{v}/tags/{tag}',
  'DELETE /v1/volumes/{v}/tags/{tag}',
  // Mounts
  'GET /v1/volumes/{v}/mounts',
  'GET /v1/sandboxes/{id}/volumes',
  'POST /v1/sandboxes/{id}/volumes/{mount}',
  'DELETE /v1/sandboxes/{id}/volumes/{mount}',
  'POST /v1/sandboxes/{id}/volumes/{mount}/pull',
  // S3
  'POST /v1/volumes/s3-credentials',
  // Advanced: large uploads
  'POST /v1/volumes/{v}/files/upload',
  'PUT /v1/volumes/{v}/files/upload/{uploadId}/blocks/{sha}',
  'POST /v1/volumes/{v}/files/upload/{uploadId}/commit',
  'DELETE /v1/volumes/{v}/files/upload/{uploadId}',
  // Advanced: bucket sync
  'POST /v1/volumes/{v}/source',
  'GET /v1/volumes/{v}/source',
  'POST /v1/volumes/{v}/source/sync',
  'POST /v1/volumes/{v}/source/cancel',
  'DELETE /v1/volumes/{v}/source',
  // Advanced: convert
  'POST /v1/volumes/{v}/convert',
] as const;

/** Each earlier operation that leaves the reference, and what replaces it. */
export const DEPRECATED_VOLUME_OPERATIONS: Record<string, string> = {
  'PUT /v1/volumes/{v}': 'POST /v1/volumes with "if_exists": "open"',
  'GET /v1/volumes/limits': 'GET /v1/volumes?include=limits',
  'POST /v1/volumes/sources/test': 'POST /v1/volumes with "source" (a create tests the bucket first)',
  'GET /v1/volumes/{v}/usage': 'GET /v1/volumes/{v}?include=usage',
  'GET /v1/volumes/{v}/convert': 'GET /v1/volumes/{v}?include=conversion',
  'GET /v1/volumes/{v}/s3-config': 'GET /v1/volumes/{v}?include=s3_config',
  'PUT /v1/volumes/{v}/s3-config': 'PATCH /v1/volumes/{v} with "s3_config"',
  'PATCH /v1/volumes/{v}/s3-config': 'PATCH /v1/volumes/{v} with "s3_config"',
  'GET /v1/volumes/{v}/files/usage': 'GET /v1/volumes/{v}/files/stat?include=usage',
  'POST /v1/volumes/{v}/source/test': 'POST /v1/volumes/{v}/source with "dry_run": true',
  'GET /v1/volumes/{v}/source/runs': 'GET /v1/volumes/{v}/source?include=runs',
  'GET /v1/sandboxes/{id}/volumes/{mount}': 'GET /v1/sandboxes/{id}/volumes',
  'POST /v1/sandboxes/{id}/volumes/{mount}/commit': 'POST /v1/volumes/{v}/commit with "mount_id"',
  // Internal or on request: still served, no public replacement.
  'GET /v1/volumes/{v}/wait': 'none: internal',
  'GET /v1/volumes/{v}/mounts/{mount}/wait': 'none: internal',
  'POST /v1/volumes/{v}/heartbeat': 'none: internal (temporary volumes)',
  'GET /v1/volumes/{v}/conflicts': 'none: internal',
  'POST /v1/volumes/{v}/redactions': 'none: on request',
  'GET /v1/volumes/{v}/redactions/{id}': 'none: on request',
  'GET /v1/volumes/{v}/files/upload': 'none: internal',
  'POST /v1/volumes/{v}/files/symlink': 'none: use a mount',
  'PATCH /v1/volumes/{v}/files': 'none: use a mount',
};

/** The operation's "METHOD path" in OpenAPI form, from a Hono route path. */
export function operationKey(method: string, honoPath: string): string {
  const path = honoPath.split('/').map((s) => (s.startsWith(':') ? `{${s.slice(1).split('{')[0]}}` : s)).join('/');
  return `${method.toUpperCase()} ${path}`;
}

// Calls of each deprecated operation since this process started, per org. In
// memory and bounded: 22 operations times the orgs that call them, which the
// metrics endpoint reads. One log line per (org, operation) and hour says who.
const calls = new Map<string, number>();
const logged = new Map<string, number>();
const LOG_EVERY_MS = 60 * 60_000;

export function noteDeprecatedVolumeCall(op: string, orgId: string, client: string | null): void {
  calls.set(op, (calls.get(op) ?? 0) + 1);
  const k = `${orgId}\0${op}`;
  const now = Date.now();
  if ((logged.get(k) ?? 0) + LOG_EVERY_MS > now) return;
  if (logged.size > 10_000) logged.clear();
  logged.set(k, now);
  console.log(`[volumes] deprecated route ${op} org=${orgId} client=${client ?? 'unknown'} use=${DEPRECATED_VOLUME_OPERATIONS[op]}`);
}

/** Prometheus lines: calls of each deprecated volume operation since start. */
export function deprecatedVolumeCallMetrics(): string {
  const lines = [
    '# HELP platinum_volume_deprecated_calls_total Calls of volume operations that left the public reference, since start.',
    '# TYPE platinum_volume_deprecated_calls_total counter',
  ];
  for (const op of Object.keys(DEPRECATED_VOLUME_OPERATIONS)) {
    // A path parameter as :name, not {name}: a brace inside the label set
    // ends it for line-based readers of the exposition.
    const label = op.replace(/\{([^}]*)\}/g, ':$1');
    lines.push(`platinum_volume_deprecated_calls_total{operation="${label}"} ${calls.get(op) ?? 0}`);
  }
  return lines.join('\n');
}
