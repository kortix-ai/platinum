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
// through the host edge to the guest.
import { z } from 'zod';
import { sql } from 'drizzle-orm';

// `protocol: 'tcp'` is always public: a raw TCP client cannot carry a preview
// token. An explicit `public: false` is refused rather than silently ignored.
export const exposeReqSchema = z.object({
  port:        z.number().int().min(1).max(65535),
  public:      z.boolean().optional(),
  ttl_seconds: z.number().int().positive().max(31536000).optional(),
  protocol:    z.enum(['http', 'tcp']).default('http'),
}).refine((r) => r.protocol !== 'tcp' || r.public !== false, {
  message: 'a tcp exposure is always public: a raw TCP client cannot carry a preview token. Omit `public` or send true.',
  path: ['public'],
});

export class TcpPortsExhausted extends Error {
  constructor() { super('no free public TCP port in this region (PT_TCP_PORT_RANGE)'); }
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

/** The lowest free port in the range, or null when every one is taken. */
export function pickTcpPublicPort(range: { min: number; max: number }, used: Set<number>): number | null {
  for (let p = range.min; p <= range.max; p++) if (!used.has(p)) return p;
  return null;
}

/** Every public port a live sandbox holds. Call under the allocator lock. */
export async function usedTcpPublicPorts(tx: { execute: (q: any) => Promise<unknown> }): Promise<Set<number>> {
  const rows = await tx.execute(sql`
    SELECT (e.value->>'public_port')::int AS public_port
      FROM sandboxes s, jsonb_each(coalesce(s.metadata->'exposures', '{}'::jsonb)) e
     WHERE s.deleted_at IS NULL AND e.value->>'protocol' = 'tcp'`) as Array<{ public_port: number | null }>;
  return new Set(rows.map((r) => Number(r.public_port)).filter((p) => p > 0));
}
