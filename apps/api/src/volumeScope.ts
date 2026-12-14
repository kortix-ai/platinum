// Volume-scoped API keys: a key confined to the volumes it names, so a
// credential handed to one service (and the S3 credential it acts as) cannot
// read, write or delete the org's other volumes.
//
// The scope token is `volume:<id>` (singular, like `sandbox:<id>`; the plural
// `volumes:read|write|*` stays the action grant). A key may carry several. A
// key carrying any is held to volume grants only (scopes.ts normalizeScopes),
// so no other route group (sandbox mounts, apps, caches) can reach a volume
// around the check below. The read/write split is the existing one: pair the
// tokens with `volumes:read` for a read-only key.
//
// Enforced once, in the /v1 scope gate (server.ts). The volume S3 API sends
// every S3 call through /v1/volumes as the key (internalRequest.ts), so S3,
// presigned URLs and scoped S3 credentials minted by the key inherit it.

import { internalVolume } from './internalRequest';
import { resolveVolume } from './vol/service';
import { VOLUME_ID_RE } from './vol/paths';
import { volumesFollowPlacementEnabled } from './config';

/** The volume ids a scope set confines the caller to. Empty = not confined. */
export function scopedVolumeIds(scopes: unknown): string[] {
  if (!Array.isArray(scopes) || scopes.includes('*')) return [];
  const out: string[] = [];
  for (const s of scopes) {
    const m = /^volume:(.+)$/.exec(String(s));
    if (m) out.push(m[1]!);
  }
  return out;
}

/**
 * The scope set with every `volume:<name>` turned into `volume:<id>` of a
 * live volume of `orgId`. An id names the volume for its whole life: a name
 * could later name another volume (deleted, then made again). Throws on a
 * volume the org does not have.
 */
export async function resolveVolumeScopes(orgId: string, scopes: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const s of scopes) {
    if (!s.startsWith('volume:')) { out.push(s); continue; }
    const ref = s.slice('volume:'.length);
    const vol = await resolveVolume(orgId, ref);
    if (!vol) throw new Error(`volume scope "${s}" names no volume of this organization`);
    out.push(`volume:${vol.id}`);
  }
  return [...new Set(out)];
}

/**
 * Why a key confined to `ids` may not make this /v1/volumes request, or null
 * when it may. Collection routes: the list is filtered in its handler, an S3
 * credential's `volume` is checked in its handler, `limits` is a read of the
 * org's quota; creating a volume, testing a source connection (which creates
 * nothing but reaches outside) and forking (a new volume the key does not
 * name) are refused. Everything else addresses one volume, which must be one
 * the key names. Any other shape (a trailing slash, an empty segment) is refused.
 */
export async function volumeOutOfScope(req: Request, orgId: string, method: string, path: string, ids: string[]): Promise<string | null> {
  const m = /^\/v1\/volumes(?:\/([^/]+)(\/.*)?)?$/.exec(path);
  if (!m) return 'this API key is scoped to specific volumes';
  const [, seg, rest] = m;
  if (!seg) return method === 'GET' || method === 'HEAD' ? null : 'this API key is scoped to specific volumes and cannot create one';
  if (!rest && seg === 's3-credentials' && method === 'POST') return null;
  if (!rest && seg === 'limits' && (method === 'GET' || method === 'HEAD')) return null;
  if (seg === 'sources') return 'this API key is scoped to specific volumes and cannot test a source';
  if (rest === '/fork') return 'this API key is scoped to specific volumes and cannot fork one into a new volume';
  // An id the key names is its own, wherever the volume lives: with volumes following placement
  // (flags.volumes_follow_placement) the call may be forwarded to the volume's region
  // (crossRegionProxy.ts volumeRegionRouter), which holds the row this region lacks, and checks again.
  if (VOLUME_ID_RE.test(seg) && ids.includes(seg) && volumesFollowPlacementEnabled(orgId)) return null;
  const vol = internalVolume(req, orgId, seg) ?? await resolveVolume(orgId, seg);
  return vol && ids.includes(vol.id) ? null : 'this API key is not scoped to this volume';
}

