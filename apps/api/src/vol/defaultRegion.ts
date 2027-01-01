// WHERE A VOLUME THAT NAMES NO REGION BELONGS (flags.volumes_follow_placement).
//
// A sandbox create that names no template boots the org's default template
// (limits.org_overrides[org].defaultTemplate, defaultTemplate.ts) and lands in
// that template's region (api/sandboxes.ts effectiveRegion). A volume create
// that named no region landed on whichever control plane served the call: the
// home region, for every call through api.platinum.dev. An org whose default
// template lives in us-east therefore made its region-less volumes in eu-west,
// and its own region-less sandboxes could not mount them: 404 volume_not_found
// from us-east (Prod 2026-12-12 03:39Z and 2026-12-13, the volumes bench
// through api.platinum.dev scored 0).
//
// So, with the flag on for the org, a region-less volume is made where that
// template lives, when the org may use that region. Any other org, a default
// template that resolves to nothing usable, or to this region: unchanged, this
// control plane's region. Never for a caller whose request cannot be forwarded
// with its own credential: an in-process call (agents/provisioner.ts volumeCall,
// the volume S3 API's internalRequest), a request that already hopped, or a
// bare ADMIN_TOKEN (it has no org whose placement could be followed).
import type { Context } from 'hono';
import type { AuthCtx } from '../auth';
import { isCrossOrgActor } from '../api/_helpers';
import { orgDefaultTemplate, orgMayUseRegion, volumesFollowPlacementEnabled } from '../config';
import { PROXY_HEADER } from '../crossRegionProxy';
import { resolveOrgDefaultTemplate, type DefaultTemplateRow } from '../defaultTemplate';
import { internalAuth } from '../internalRequest';
import { normalizeToPublicRegion } from '../regions';
import { lookupTemplate } from '../templateLookup';

/** What decides whether a request's volume follows the org's sandboxes, read off the request. */
export type PlacementCaller = {
  orgId: string | null | undefined;
  /** A bare ADMIN_TOKEN (isCrossOrgActor): no org of its own. */
  crossOrg: boolean;
  /** Sent through the control plane's own app with no credential of its own: c.set('inProcessCaller'), or internalRequest. */
  inProcess: boolean;
  /** Already forwarded by another control plane (PROXY_HEADER). */
  proxied: boolean;
};

export function placementCallerOf(c: Context): PlacementCaller {
  const auth = c.get('auth') as AuthCtx | undefined;
  return {
    orgId: auth?.orgId,
    crossOrg: !!auth && isCrossOrgActor(auth),
    inProcess: c.get('inProcessCaller' as never) === true || !!internalAuth(c.req.raw),
    proxied: c.req.header(PROXY_HEADER) === '1',
  };
}

/** True when this caller's volume calls follow the org's placement: the flag is on for its org and the request can be forwarded. Never throws. */
export function followsPlacement(caller: PlacementCaller, enabled: (orgId: string) => boolean = volumesFollowPlacementEnabled): boolean {
  if (!caller.orgId || caller.crossOrg || caller.inProcess || caller.proxied) return false;
  try { return enabled(caller.orgId); } catch { return false; }
}

export type PlacementDeps = {
  enabled: (orgId: string) => boolean;
  orgDefaultTemplate: (orgId: string) => string | null;
  resolve: <T extends DefaultTemplateRow>(orgId: string, name: string | null, lookup: (key: string) => Promise<T | null | undefined>) => Promise<T | null>;
  normalize: (region: string | null | undefined) => string | null;
  orgMayUseRegion: (orgId: string, region: string) => boolean;
};

/** The live inputs; an image create's region (imageCreateRegion.ts) reads the same ones under its own flag. */
export const PLACEMENT_DEPS: PlacementDeps = Object.freeze({ enabled: volumesFollowPlacementEnabled, orgDefaultTemplate, resolve: resolveOrgDefaultTemplate, normalize: normalizeToPublicRegion, orgMayUseRegion });

/**
 * The public region of the org's default template, or null (this control plane's region, as before). The
 * template's region is normalized as the sandbox create normalizes it (a datacenter name to its public region),
 * so a volume lands exactly where that create would. Never throws.
 */
export async function orgDefaultVolumeRegion<T extends DefaultTemplateRow & { region?: string | null }>(
  caller: PlacementCaller,
  lookup: (key: string) => Promise<T | null | undefined>,
  deps: PlacementDeps = PLACEMENT_DEPS,
): Promise<string | null> {
  if (!followsPlacement(caller, deps.enabled)) return null;
  const orgId = caller.orgId!;
  let name: string | null;
  try { name = deps.orgDefaultTemplate(orgId); } catch { return null; }
  if (!name) return null;
  const row = await deps.resolve(orgId, name, lookup).catch(() => null);
  let region: string | null;
  try { region = deps.normalize(typeof row?.region === 'string' ? row.region : null); } catch { return null; }
  if (!region) return null;
  try { return deps.orgMayUseRegion(orgId, region) ? region : null; } catch { return null; }
}

/** orgDefaultVolumeRegion for a route's request, with the create's own template lookup. */
export function defaultVolumeRegionFor(c: Context): Promise<string | null> {
  const auth = c.get('auth') as AuthCtx;
  return orgDefaultVolumeRegion(placementCallerOf(c), (key) => lookupTemplate(key, auth));
}
