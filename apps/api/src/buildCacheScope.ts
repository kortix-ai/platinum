// The cache scope a Dockerfile build's `RUN --mount=type=cache` runs in.
//
// buildah keeps every cache mount in ONE directory per host user,
// <TMPDIR>/buildah-cache-<uid>/<id> (buildah v1.33 internal/volumes CacheParent),
// keyed by nothing but the mount's `id` (or its target). Every template build on
// a host runs as the same user, so org A's `id=pip` was org B's: a build could
// read what another org's build left there, or plant what the next one runs.
//
// The build host does not know the org: its command carries the template id. So
// every build command (template.build_from_spec, _context, _git) carries this
// scope, and the host agent gives each scope its own TMPDIR, and with it its own
// cache parent (hosts/host-agent/cmd/host-agent/build_cache.go). The same org
// gets the same scope on every build, so its caches stay warm across builds.
//
// A hash, not the org id: the value names a directory on a shared host, and
// nothing there needs to learn which org a directory belongs to. The host
// accepts only 16 lowercase hex characters; anything else falls back to a
// per-template scope, never to the shared directory.

import { createHash } from 'node:crypto';

/** The first 16 hex characters of sha256("pt-build-cache:" + (orgId ?? "global")).
 *  Pass the template row's org_id (null for a global template). */
export function buildCacheScope(orgId: string | null | undefined): string {
  return createHash('sha256').update(`pt-build-cache:${orgId ?? 'global'}`).digest('hex').slice(0, 16);
}
