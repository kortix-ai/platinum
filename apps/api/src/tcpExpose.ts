// RAW TCP EXPOSURES: what `POST /v1/sandboxes/:id/expose {protocol:'tcp'}` stores.
//
// A preview URL routes on the Host header, which only HTTP and WebSocket carry.
// A Minecraft server, a database or an SSH daemon sends no Host, so the only
// thing that can say which sandbox a connection is for is the port it arrived
// on. Each tcp exposure therefore owns one public port on its region's control
// plane, stored beside the http exposure fields:
//
//   metadata.exposures["25565"] = { public: true, has_token: false, generation,
//                                   protocol: 'tcp', public_port: 20001 }
//
// tcpIngress.ts listens on every stored public_port and pipes each connection
// through the host edge to the guest. A `direct: true` exposure is also accepted
// by the edge on the sandbox's own host, on the same public_port (directTcp.ts):
// one hop, no control plane in the byte path.
import { z } from 'zod';
import { sql } from 'drizzle-orm';

// `protocol: 'tcp'` is always public: a raw TCP client cannot carry a preview
// token. An explicit `public: false` is refused rather than silently ignored.
// `proxy_protocol: true` prepends a PROXY v1 line so the guest sees the real
// client address (Paper `proxies.proxy-protocol`, Velocity `haproxy-protocol`);
// without it every connection arrives from the host.
// `direct: true` also opens the port on the host that runs the sandbox, so a
// latency-sensitive client (a game) can skip the control-plane hop. That
// address belongs to the host: it changes if the sandbox moves to another one,
// so the region address stays the stable one.
export const exposeReqSchema = z.object({
  port:           z.number().int().min(1).max(65535),
  public:         z.boolean().optional(),
  ttl_seconds:    z.number().int().positive().max(31536000).optional(),
  protocol:       z.enum(['http', 'tcp']).default('http'),
  proxy_protocol: z.boolean().optional(),
  direct:         z.boolean().optional(),
}).refine((r) => r.protocol !== 'tcp' || r.public !== false, {
  message: 'a tcp exposure is always public: a raw TCP client cannot carry a preview token. Omit `public` or send true.',
  path: ['public'],
}).refine((r) => r.protocol === 'tcp' || r.proxy_protocol === undefined, {
  message: '`proxy_protocol` applies to `protocol: "tcp"` only.',
  path: ['proxy_protocol'],
}).refine((r) => r.protocol === 'tcp' || r.direct === undefined, {
  message: '`direct` applies to `protocol: "tcp"` only.',
  path: ['direct'],
});

export class TcpPortsExhausted extends Error {
  constructor() { super('no free public TCP port in this region (PT_TCP_PORT_RANGE)'); }
}
export class TcpExposureLimit extends Error {}

/** Any protocol: a sandbox's exposed ports, each a key in metadata.exposures,
 *  the row every heartbeat rewrites and every new tcp expose in the region
 *  scans under a lock all tenants share. Only tcp was counted, so one sandbox
 *  could hold thousands of http entries. Dev's largest was 3 (2026-11-15). */
export const EXPOSURES_PER_SANDBOX = 64;
export class ExposureLimit extends Error {}

/** One sandbox's tcp exposures, and one organization's across its sandboxes.
 *  The range is shared by every tenant of a region: without a cap, one
 *  organization can take all of it. */
export const TCP_EXPOSURES_PER_SANDBOX = 8;
export function tcpExposuresPerOrg(raw = process.env.PT_TCP_EXPOSURES_PER_ORG): number {
  const n = Number(raw ?? 32);
  return Number.isInteger(n) && n > 0 ? n : 32;
}

/** `PT_TCP_PORT_RANGE=20000-29999` (the default). Inclusive. */
export function tcpPublicPortRange(raw = process.env.PT_TCP_PORT_RANGE): { min: number; max: number } {
  const v = (raw ?? '').trim();
  const m = v.match(/^(\d+)-(\d+)$/);
  const min = m ? Number(m[1]) : v ? NaN : 20000;
  const max = m ? Number(m[2]) : v ? NaN : 29999;
  if (!(min >= 1024 && max <= 65535 && min <= max)) throw new Error(`PT_TCP_PORT_RANGE must be <min>-<max> within 1024-65535, got ${JSON.stringify(raw)}`);
  return { min, max };
}

/** A random free port in the range, or null when every one is taken. Random,
 *  not lowest-first: a port one sandbox just released must not go straight to
 *  the next caller while clients still have the old address saved. */
export function pickTcpPublicPort(range: { min: number; max: number }, used: Set<number>, rand = Math.random): number | null {
  const size = range.max - range.min + 1;
  const start = Math.floor(rand() * size);
  for (let i = 0; i < size; i++) {
    const p = range.min + ((start + i) % size);
    if (!used.has(p)) return p;
  }
  return null;
}

/** The row-level test "this sandbox has at least one tcp exposure". It is the
 *  predicate of the partial index sandboxes_tcp_exposure_idx
 *  (migrations/2026-10-28-sandboxes-sweep-indexes.sql) and MUST stay
 *  byte-identical to it: the planner uses a partial index only when it can prove
 *  the query implies the index predicate. Both readers of that index, the
 *  allocator below and the listener scan (tcpIngress.listBindingsFromDb), write
 *  it into their SQL as literal text, never a bind parameter, for the same
 *  reason: a generic plan cannot prove a parameter implies a constant. */
export const TCP_EXPOSURE_JSONPATH = `'$.* ? (@.protocol == "tcp")'`;

/** Every public port a live sandbox holds, and how many each organization
 *  holds. Call under the allocator lock.
 *
 *  Reads only the sandboxes that hold a tcp exposure, through the partial index
 *  sandboxes_tcp_exposure_idx. Without the index predicate this read every live
 *  sandbox row and de-TOASTed its whole metadata (the row every heartbeat
 *  rewrites) to find a few dozen tcp entries, on every tcp expose in the
 *  region, serialised behind one lock: prod 2026-11-16, 17-48 s per tcp expose
 *  and some 503 database unavailable, while an http expose took 0.13 s. The
 *  predicate only drops rows that hold no tcp exposure, which the
 *  `e.value->>'protocol' = 'tcp'` filter dropped anyway, so the answer is
 *  unchanged. Archived and stopped rows stay: their ports remain reserved. */
export async function tcpAllocationState(tx: { execute: (q: any) => Promise<unknown> }): Promise<{ used: Set<number>; perOrg: Map<string, number> }> {
  const rows = await tx.execute(sql`
    SELECT s.org_id AS org_id, (e.value->>'public_port')::int AS public_port
      FROM sandboxes s, jsonb_each(coalesce(s.metadata->'exposures', '{}'::jsonb)) e
     WHERE s.deleted_at IS NULL
       AND (s.metadata -> 'exposures') @? ${sql.raw(TCP_EXPOSURE_JSONPATH)}
       AND e.value->>'protocol' = 'tcp'`) as Array<{ org_id: string; public_port: number | null }>;
  const used = new Set<number>();
  const perOrg = new Map<string, number>();
  for (const r of rows) {
    if (Number(r.public_port) > 0) used.add(Number(r.public_port));
    perOrg.set(r.org_id, (perOrg.get(r.org_id) ?? 0) + 1);
  }
  return { used, perOrg };
}
