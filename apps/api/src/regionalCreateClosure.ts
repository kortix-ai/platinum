// Authoritative owner closure transport for regional create generations.
//
// A control plane cannot reach another region's database. Only the region that
// owns the fence row can resolve its resource lock and prove closure; a timeout,
// disconnect or lost reply stays unknown and retrying this exact identity is the
// only safe recovery. Never fall back to a local database, an absence read or
// ingress placement.
import { Hono } from 'hono';
import type { AuthCtx } from './auth';
import { db } from './db/client';
import { PT_REGION } from './cpRegion';
import { peerOriginForRegion, peerToken } from './peerWake';
import { closeRegionalCreate, type RegionalCreateIdentity } from './regionalCreateFence';

export type OwnedRegionalCreateIdentity = RegionalCreateIdentity & { ownerRegion: string };
export type RegionalCreateClosure = { ownerRegion: string; resourceId: string | null };

const CLOSE_TIMEOUT_MS = 10_000;
const servingRegion = (): string => PT_REGION || 'single';
const regionIsLocal = (ownerRegion: string, region = servingRegion()) => ownerRegion === region && region !== '';

function parseIdentity(value: unknown): OwnedRegionalCreateIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected closure identity');
  const { orgId, operationId, generation, ownerRegion } = value as Record<string, unknown>;
  if (typeof orgId !== 'string' || !orgId || typeof operationId !== 'string' || !operationId
    || typeof ownerRegion !== 'string' || !ownerRegion || typeof generation !== 'string'
    || !/^[1-9][0-9]{0,18}$/.test(generation)) throw new Error('invalid closure identity');
  const parsed = BigInt(generation);
  if (parsed > 9223372036854775807n) throw new Error('invalid closure identity');
  return { orgId, operationId, generation: parsed, ownerRegion };
}

/** Close one generation on its authoritative owner. The owner CP closes a local
 * region directly; a foreign owner must acknowledge over authenticated HTTP. */
export async function closeRegionalCreateAtOwner(id: OwnedRegionalCreateIdentity,
  opts: { token?: string } = {}): Promise<RegionalCreateClosure> {
  if (regionIsLocal(id.ownerRegion)) {
    const closed = await closeRegionalCreate(db, id);
    return { ownerRegion: id.ownerRegion, resourceId: closed.resourceId };
  }
  const origin = peerOriginForRegion(id.ownerRegion);
  if (!origin) throw new Error(`no peer control-plane origin for owning region ${id.ownerRegion}`);
  const token = opts.token ?? peerToken();
  if (!token) throw new Error('no peer control-plane credential for regional create closure');
  const response = await fetch(`${origin}/internal/regional-creates/close`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ...id, generation: id.generation.toString() }),
    signal: AbortSignal.timeout(CLOSE_TIMEOUT_MS),
  });
  if (response.status !== 200) throw new Error(`owner ${id.ownerRegion} refused create closure: HTTP ${response.status}`);
  const body: unknown = await response.json();
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('owner returned an invalid closure acknowledgement');
  const { ownerRegion, resourceId } = body as Record<string, unknown>;
  if (ownerRegion !== id.ownerRegion || (resourceId !== null && (typeof resourceId !== 'string' || !resourceId)))
    throw new Error('owner returned a mismatched closure acknowledgement');
  return { ownerRegion, resourceId };
}

/** The owner CP endpoint (`POST /internal/regional-creates/close`). `ownerRegion`
 * defaults to this process's serving region; tests inject a region to simulate
 * the owning peer without a second process. */
export function createRegionalCreateClosureRoute(ownerRegion = servingRegion()) {
  return new Hono<{ Variables: { auth?: AuthCtx } }>()
    .post('/close', async (c) => {
      const auth = c.get('auth');
      if (auth?.role !== 'admin') return c.json({ error: 'admin credential required' }, 403);
      let id: OwnedRegionalCreateIdentity;
      try { id = parseIdentity(await c.req.json()); }
      catch { return c.json({ error: 'invalid closure identity', code: 'bad_request' }, 400); }
      // A misdirected peer call must never manufacture a tombstone in another
      // region's database.
      if (!regionIsLocal(id.ownerRegion, ownerRegion))
        return c.json({ error: 'this control plane does not own that region', code: 'wrong_region', region: ownerRegion }, 409);
      const closed = await closeRegionalCreate(db, id);
      c.header('Cache-Control', 'no-store');
      return c.json({ ownerRegion, resourceId: closed.resourceId }, 200);
    });
}
