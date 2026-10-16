// DIRECT TCP INGRESS: the bindings a host edge serves itself.
//
//   player ── tcp ──▶ host :<public_port> (edge) ── tcp ──▶ guest :<port>
//
// A `direct: true` tcp exposure keeps its region address on the control plane
// (tcpIngress.ts) and is also accepted by the edge on the host that runs the
// sandbox, on the same public_port. The edge cannot read Postgres on a
// firewalled host, so it polls POST /internal/hosts/:id/tcp-bindings with the
// host's own key. Each poll carries back what the control plane path would
// otherwise have recorded per connection: which sandboxes held a connection
// (activity, so auto-stop does not stop a server with players on it) and how
// many connections each one opened (one metered request each, as on the CP).
import { z } from 'zod';
import { sql } from 'drizzle-orm';

export const TcpBindingsBody = z.object({
  /** Sandboxes with at least one open direct connection since the last poll. */
  active: z.array(z.string().min(1).max(64)).max(4096).default([]),
  /** Connections each sandbox opened since the last poll. */
  opened: z.record(z.string().min(1).max(64), z.number().int().min(0).max(1_000_000)).default({}),
});

export type DirectTcpBinding = {
  sbx_id: string;
  port: number;
  public_port: number;
  internal_ip: string | null;
  state: string;
  auto_resume: boolean;
  proxy_protocol: boolean;
};

type Row = {
  sbx_id: string; org_id: string; user_id: string | null; internal_org: boolean;
  internal_ip: string | null; state: string; auto_resume: boolean | null;
  port: string; exposure: { protocol?: string; public_port?: number; direct?: boolean; proxy_protocol?: boolean } | null;
};

/** Rows → the edge's bindings. Anything that is not a well-formed direct tcp
 *  exposure is dropped here, so the edge never listens on a port the expose
 *  path did not allocate. */
export function bindingsFromRows(rows: Row[]): DirectTcpBinding[] {
  const out: DirectTcpBinding[] = [];
  for (const r of rows) {
    const e = r.exposure;
    const port = Number(r.port);
    if (!e || e.protocol !== 'tcp' || e.direct !== true) continue;
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    if (!Number.isInteger(e.public_port) || (e.public_port as number) < 1024 || (e.public_port as number) > 65535) continue;
    out.push({
      sbx_id: r.sbx_id, port, public_port: e.public_port as number,
      internal_ip: r.internal_ip, state: r.state,
      auto_resume: r.auto_resume !== false, proxy_protocol: e.proxy_protocol === true,
    });
  }
  return out;
}

/** The row-level test "this sandbox has at least one direct tcp exposure". It is
 *  the predicate of the partial index sandboxes_direct_tcp_idx
 *  (migrations/2026-10-15-sandboxes-direct-tcp-index.sql) and MUST stay
 *  byte-identical to it: the planner uses a partial index only when it can prove
 *  the query implies the index predicate. A literal, never a bind parameter, for
 *  the same reason. */
export const DIRECT_TCP_JSONPATH = `'$.* ? (@.direct == true && @.protocol == "tcp")'`;

/** Every direct tcp exposure of a live sandbox placed on `hostId`. Placement is
 *  in the SQL, so a host is never told about another host's sandbox. */
export async function directTcpRows(db: { execute: (q: any) => Promise<unknown> }, hostId: string): Promise<Row[]> {
  return await db.execute(sql`
    SELECT s.id AS sbx_id, s.org_id AS org_id, s.created_by AS user_id,
           (COALESCE(o.metadata->>'internal', '') = 'true') AS internal_org,
           s.internal_ip AS internal_ip, s.state AS state, s.auto_resume AS auto_resume,
           e.key AS port, e.value AS exposure
      FROM sandboxes s
      CROSS JOIN LATERAL jsonb_each(coalesce(s.metadata->'exposures', '{}'::jsonb)) e
      LEFT JOIN bauth_organization o ON o.id = s.org_id
     WHERE s.host_id = ${hostId}
       AND s.deleted_at IS NULL
       -- Exclude archived boxes BEFORE the LATERAL jsonb_each: an archived (or
       -- archiving) sandbox has no VM on this host (its memory image is off-host
       -- in S3), so it can serve no direct-tcp connection and cannot wake-on-connect
       -- the way a stopped+auto_resume box can — a connection to it would need a
       -- multi-minute unarchive, which this fast edge path never drives. So archived
       -- rows contribute zero bindings yet, without this clause, the query still
       -- de-TOASTs every archived row's wide exposures jsonb. On prod 2026-10-14
       -- that was ~85% of ~14k rows/host (59k archived fleet-wide, 0 of any state had
       -- a direct-tcp exposure), and the wasted DataFileRead/TOAST I/O was a dominant
       -- source of the pool-starving disk saturation that inflates sandbox.create's
       -- pre-commit time (create pickup p90 12s while stop/start/backup were 0.05s).
       -- Index-backed by sbx_host_state_idx(host_id, state); drops no real binding.
       AND s.state NOT IN ('archived', 'archiving')
       -- Only sandboxes that HAVE a direct tcp exposure, via the partial index
       -- sandboxes_direct_tcp_idx. Without it every edge poll read every live
       -- row on the host (~13k pages) to find, on prod 2026-10-15, nothing:
       -- 1.2 polls/s, mean 3.2 s, 23% of all control-plane request time, and
       -- the disk reads that starved the pool for everything else.
       AND (s.metadata -> 'exposures') @? ${sql.raw(DIRECT_TCP_JSONPATH)}
       AND e.value->>'protocol' = 'tcp'
       AND e.value->>'direct' = 'true'
     ORDER BY s.id, e.key`) as Row[];
}
