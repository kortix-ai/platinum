// A HANDOFF CLOSES THE BROWSER'S DIRECT SOCKETS BEFORE THE PERSON'S INPUT CAN OPEN.
//
// Through a control plane, an agent's CDP connection is held message by message while a person has
// control (browsers/liveRelay.ts, the handoff gate); the person's input waits until every relaying
// process has read the handoff or is fenced. A direct socket (apps/edge/src/directRouting.ts) is
// relayed by the host edge, which cannot hold it, so a handoff ends it instead:
//
//   1. startHandoff (browsers/live.ts) writes the handoff's row: from that commit, every admission
//      (directRouting.ts admitDirect reads the row) and every sync refuses the browser's CDP port;
//   2. then, before the captcha hold, the recorder and the person's input, closeDirectForHandoff
//      tells the browser's host edge, over the path every preview takes (CP → host public_ip
//      :EDGE_PORT), to close the browser's direct sockets and refuse direct requests for it for
//      DIRECT_CLOSE_BLOCK_MS: longer than an admission answered before step 1 can take to reach
//      the edge (it gives up after 5 s), so none of those opens a socket afterwards;
//   3. the edge answers 200 only once it has; anything else fails the handoff's start (503), so a
//      handoff never opens input over a direct socket the CP could not close.
//
// Only a host that may hold an agent's socket on some browser is asked: an admission of a CDP
// upgrade on a browser marks its host (markDirectHost, before the socket can open), and every sync
// with one renews the mark. A mark older than the edge's lease (DIRECT_LEASE_MS) plus a margin
// names nothing: by then the edge has closed every socket no sync confirmed. A browser whose host
// was never marked (no direct routing there) costs one read and no request.

import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { previewTokenSecret } from './hmac';
import { edgeAuthority } from './edgePort';
import { DIRECT_CLOSE_HEADER, DIRECT_CONTROL_HOST, signDirectClose } from '../../edge/src/directRouting';

export const DIRECT_HOST_MARK_PREFIX = 'edge.direct.';
/** Longer than any admission answered before the handoff's row committed can still be on its way. */
export const DIRECT_CLOSE_BLOCK_MS = 30_000;
/** The edge's lease (directRouting.ts DIRECT_LEASE_MS) and a margin. */
export const DIRECT_MARK_FRESH_MS = 45_000;
export const DIRECT_CLOSE_TIMEOUT_MS = 5_000;

const rowsOf = (r: unknown): any[] => (Array.isArray(r) ? r : ((r as { rows?: any[] })?.rows ?? []));

/** A mark this process committed less than this long ago is fresh for DIRECT_MARK_FRESH_MS more
 *  than any socket it covers can live, so it is not written again (one write per host per 5 s). */
export const DIRECT_MARK_REUSE_MS = 5_000;
const markedAt = new Map<string, number>();

/** This host may hold an agent's direct socket on a browser from now on. Resolves once the mark
 *  is committed (or one this process committed is recent enough); throws when it could not be. */
export async function markDirectHost(hostId: string, now = Date.now()): Promise<void> {
  const last = markedAt.get(hostId);
  if (last !== undefined && now - last < DIRECT_MARK_REUSE_MS) return;
  await db.execute(sql`
    INSERT INTO region_state (key, value, updated_by, updated_at)
    VALUES (${DIRECT_HOST_MARK_PREFIX + hostId}, '{}'::jsonb, 'direct-routing', now())
    ON CONFLICT (key) DO UPDATE SET updated_at = now(), updated_by = EXCLUDED.updated_by`);
  if (markedAt.size > 10_000) markedAt.clear();
  markedAt.set(hostId, now);
}
/** Test seam: forget what this process marked. */
export function _forgetDirectMarks(): void { markedAt.clear(); }

export type DirectCloseDeps = { fetchImpl?: typeof fetch; secret?: string | null };

/**
 * Close a browser's direct sockets on its host, for a handoff (module comment). 'none' when its
 * host holds none it could (not marked recently, or the sandbox is on no host); 'closed' when the
 * edge confirmed. Throws when the edge did not: the caller fails the handoff.
 */
export async function closeDirectForHandoff(sandboxId: string, deps: DirectCloseDeps = {}): Promise<'none' | 'closed'> {
  const [r] = rowsOf(await db.execute(sql`
    SELECT h.public_ip AS public_ip,
           COALESCE(m.updated_at > now() - ${sql.raw(`interval '${DIRECT_MARK_FRESH_MS} milliseconds'`)}, false) AS marked
      FROM sandboxes s
      JOIN hosts h ON h.id = s.host_id
      LEFT JOIN region_state m ON m.key = ${DIRECT_HOST_MARK_PREFIX}::text || h.id
     WHERE s.id = ${sandboxId}`));
  if (!r || r.marked !== true || !r.public_ip) return 'none';
  const secret = deps.secret === undefined ? previewTokenSecret() : deps.secret;
  if (!secret) throw new Error('no preview secret to sign the close with');
  const claim = await signDirectClose(secret, { s: sandboxId, b: DIRECT_CLOSE_BLOCK_MS, iat: Math.floor(Date.now() / 1000) });
  const res = await (deps.fetchImpl ?? fetch)(`http://${edgeAuthority(String(r.public_ip))}/close`, {
    method: 'POST',
    headers: { host: DIRECT_CONTROL_HOST, [DIRECT_CLOSE_HEADER]: claim },
    signal: AbortSignal.timeout(DIRECT_CLOSE_TIMEOUT_MS),
  });
  if (res.status !== 200) throw new Error(`the host edge answered ${res.status} to the direct close`);
  await res.body?.cancel().catch(() => {});
  return 'closed';
}
