// WHERE A SANDBOX CREATE FROM AN IMAGE THAT NAMES NO REGION LANDS
// (flags.image_creates_follow_placement).
//
// A create that names a template lands in that template's region, and one that
// names neither a template nor an image boots the org's default template
// (limits.org_overrides[org].defaultTemplate) in that template's region
// (api/sandboxes.ts THE REGION OWNS THE CREATE; GET /v1/me create_region says
// so). A create from an image (`image: {base_image}`) was placed before either
// rule ran, by regionalCreate's inferLocal: in the region of the control plane
// that served the call, eu-west for every call through api.platinum.dev. So an
// org whose default template lives in us-east made its template sandboxes in
// us-east and its image sandboxes in eu-west, and a US client's every create and
// exec on those crossed the Atlantic (Prod 2026-12-15: a first exec of ~120 ms
// where us-east answers in 2-30 ms).
//
// With the flag on for the org, such a create is forwarded whole, before any
// image build, to the region of the org's default template when the org may use
// it: the same decision a region-less volume makes (vol/defaultRegion.ts). That
// region resolves the image to its own inline template (inlineTemplateName names
// one per region), building it once when it has none.
//
// Unchanged: a create that names a region or a template; an org with no default
// template of its own, or one in this region; a body with any field that can
// place a create on its own (volumes, a parent, a pool, a runtime, a runner, a
// worker, GPUs, and every field not listed below), so a create that mounts a
// volume is never sent away from it; a create bound to this region's tables: a
// `sandbox:<id>` key's (its new sandbox is that sandbox's child, and the parent's
// row is here) or one with an Idempotency-Key (the key's record is per region, so
// a retry after the setting changed would make a second sandbox, not replay); a
// caller that cannot be forwarded with its own credential (an in-process create
// of the compat layers or the browsers service, a request that already hopped, a
// bare admin token).
import type { Context } from 'hono';
import type { AuthCtx } from './auth';
import { imageCreatesFollowPlacementEnabled } from './config';
import { scopedSandboxIds } from './sandboxScope';
import { lookupTemplate } from './templateLookup';
import { orgDefaultVolumeRegion, PLACEMENT_DEPS, placementCallerOf, type PlacementCaller, type PlacementDeps } from './vol/defaultRegion';

// The create fields that cannot change where a create lands, as the TypeScript
// SDK lists them for its learned creates (packages/sdk-ts/src/regional.ts
// NEUTRAL_SANDBOX_FIELDS), less `template` (a create from a template is placed
// by it) plus `image` itself.
const NEUTRAL_IMAGE_CREATE_FIELDS = new Set([
  'image', 'name', 'cpu', 'ram_mb', 'ramMb', 'disk_gb', 'diskGb', 'scratch_gb',
  'metadata', 'envVars', 'env', 'ssh_keys', 'auto_stop_minutes', 'auto_archive_days', 'auto_delete_days',
  'auto_resume', 'max_cost_usd', 'backup_interval_min', 'ttl_seconds', 'language', 'wait', 'skipWarmPool',
  'expose', 'network', 'allow_internet_access', 'allowInternetAccess', 'secrets',
]);

/** True for a create body that is an image create naming no region or template, and nothing else that places it. */
export function isNeutralImageCreate(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const b = body as Record<string, unknown>;
  if (!b.image || typeof b.image !== 'object') return false;
  for (const [k, v] of Object.entries(b)) {
    if (v === undefined || v === null || NEUTRAL_IMAGE_CREATE_FIELDS.has(k)) continue;
    if (k === 'gpus' && v === 0) continue;
    return false;
  }
  return true;
}

/** placementCallerOf, with a compat-layer dispatch (compat/core/dispatch.ts: c.env.__auth) counted as in process. */
export function imageCreateCallerOf(c: Context): PlacementCaller {
  const caller = placementCallerOf(c);
  const dispatched = !!(c.env as { __auth?: unknown } | undefined)?.__auth;
  return dispatched ? { ...caller, inProcess: true } : caller;
}

const DEPS: PlacementDeps = { ...PLACEMENT_DEPS, enabled: imageCreatesFollowPlacementEnabled };

/**
 * The region an image create naming no region should be made in, or null (this
 * control plane's region, as before). `body` is the create's JSON as sent.
 * Never throws.
 */
export async function imageCreateRegion<T extends { id: string; orgId: string | null; state: string; region?: string | null }>(
  caller: PlacementCaller,
  body: unknown,
  lookup: (key: string) => Promise<T | null | undefined>,
  deps: PlacementDeps = DEPS,
): Promise<string | null> {
  if (!isNeutralImageCreate(body)) return null;
  return orgDefaultVolumeRegion(caller, lookup, deps).catch(() => null);
}

/** Why this request's create belongs to this region whatever the org's placement, or null. */
export function boundHere(c: Context): 'sandbox_scoped_key' | 'idempotency_key' | null {
  const auth = c.get('auth') as AuthCtx | undefined;
  if (scopedSandboxIds(auth?.scopes).length > 0) return 'sandbox_scoped_key';
  // As the create route reads it: a blank key is no key.
  if (c.req.header('idempotency-key')?.trim()) return 'idempotency_key';
  return null;
}

/** imageCreateRegion for a POST /v1/sandboxes request, with the create's own template lookup. */
export function imageCreateRegionFor(c: Context, body: unknown): Promise<string | null> {
  if (!isNeutralImageCreate(body) || boundHere(c)) return Promise.resolve(null);
  const auth = c.get('auth') as AuthCtx;
  return imageCreateRegion(imageCreateCallerOf(c), body, (key) => lookupTemplate(key, auth));
}
