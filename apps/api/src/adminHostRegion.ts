import type { MiddlewareHandler } from 'hono';
import { apiOriginForRegion, isPublicRegion } from './regions';
import { forwardToRegion, PROXY_HEADER, servedHere } from './crossRegionProxy';

/** A fleet row names its region; its actions must reach that region's database.
 * Authenticate before routing, use only configured origins and never retry a
 * mutation. The destination re-authenticates the original caller and host id.
 */
export const adminHostRegion: MiddlewareHandler = async (c, next) => {
  const region = c.req.query('region');
  if (!region) return next();
  if (c.get('auth')?.role !== 'admin') return c.json({ error: 'super-admin only' }, 403);
  if (!isPublicRegion(region)) return c.json({ error: 'unknown region' }, 400);
  if (servedHere(region)) return next();
  if (c.req.header(PROXY_HEADER) === '1') return c.json({ error: 'regional routing loop', code: 'region_loop' }, 502);
  if (process.env.PT_REGIONAL_API !== '1') return c.json({ error: 'regional routing unavailable' }, 503);
  try {
    return await forwardToRegion(c, apiOriginForRegion(region), AbortSignal.timeout(60_000));
  } catch {
    return c.json({ error: 'Regional request failed; refresh host state before retrying', code: 'region_unavailable' }, 503);
  }
};
