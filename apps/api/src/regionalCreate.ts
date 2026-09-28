import type { Context } from 'hono';
import { PT_REGION } from './cpRegion';
import { orgMayUseRegion } from './config';
import { apiOriginForRegion, landingRegionFor, normalizeToPublicRegion, regionKeys } from './regions';
import { forwardCreateToRegion, forwardToRegion, PROXY_HEADER, servedHere } from './crossRegionProxy';
import { isCrossOrgActor } from './api/_helpers';

/** Route explicit creates before image builds or other side effects. A template
 * build with no requested region belongs to the serving CP. A template-based
 * sandbox can instead inherit its template's region in its existing handler.
 */
export async function regionalCreate(c: Context, body: unknown, requested: string | undefined, inferLocal = false): Promise<Response | null> {
  const normalized = normalizeToPublicRegion(requested);
  if (requested && !normalized) return c.json({ error: `unknown region '${requested}'`, valid_regions: regionKeys() }, 400);
  const region = inferLocal ? landingRegionFor(normalized, PT_REGION) : normalized;
  if (!region) return null;
  const auth = c.get('auth');
  if (!isCrossOrgActor(auth) && !orgMayUseRegion(auth?.orgId, region)) {
    return c.json({ error: `region '${region}' is not enabled for this organization`, code: 'region_not_enabled', region }, 403);
  }
  if (servedHere(region)) return null;
  if (c.req.header(PROXY_HEADER) === '1') return c.json({ error: 'regional routing loop', code: 'region_loop' }, 502);
  return forwardCreateToRegion(c, apiOriginForRegion(region), body);
}

/** Call only after template ownership is checked. Cancellation and deletion
 * need the build region's command/sandbox tables. A revoked placement grant
 * must not prevent an owner from cleaning up an existing template.
 */
export async function regionalTemplateMutation(c: Context, templateRegion: string | null): Promise<Response | null> {
  const region = normalizeToPublicRegion(templateRegion);
  if (!region || servedHere(region)) return null;
  if (c.req.header(PROXY_HEADER) === '1') return c.json({ error: 'regional routing loop', code: 'region_loop' }, 502);
  return forwardToRegion(c, apiOriginForRegion(region), AbortSignal.timeout(45_000));
}
