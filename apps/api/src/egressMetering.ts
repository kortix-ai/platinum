// Network egress meter.
//
// INGEST. The host-agent POSTs /internal/hosts/:id/net-usage with a CUMULATIVE
// byte counter per (sandbox, epoch). An epoch is one counter's life on one host
// (a restart or a move starts a new one at 0), so the counter only ever grows
// within it. sandbox_egress_cursor keeps the last value applied per epoch and
// each report adds only the increase to sandbox_egress_hourly, in one
// transaction, so a replayed report adds nothing. The first host to report an
// epoch owns it; the same epoch from another host is ignored and not acked.
// A host may only open an epoch for a sandbox placed on it (sandboxes.host_id),
// or, for a FINAL record, one it has been sent a command for (host_commands):
// that is the host a sandbox just left, flushing its last counter. sandboxes
// keeps no previous-host column, and the command queue is the only record of
// where a sandbox ran. Anything else is not acked.
// No increase may exceed what a 10 Gbit/s link could send since the last
// report (or, for a new epoch, since the sandbox was created). The excess is
// logged and dropped, never deferred: the cursor still moves to the reported
// value, so it cannot bill later either.
// A counter that went backwards adds nothing (and is logged): the cursor keeps
// the higher value, so later growth is never billed twice.
//
// SETTLE. The leader's billing loop bills bytes - settled_bytes of every
// hourly row and moves settled_bytes in the same transaction (meterCharge.ts).
//
// What is counted is decided on the host: guest traffic to public addresses
// and the egress proxy of domain-policy sandboxes. Preview/edge traffic,
// sandbox-to-sandbox, volumes, object storage and downloads are not.
//
// A browser's sandbox on a static ISP IP (ispPool.ts) rides the residential
// channel, so the host counts its proxy bytes on the residential counter too.
// They are not residential: they go to isp_bytes, billed at
// pricing.isp_gib_micros on top of egress, and stay out of residential_bytes,
// which the residential spend ceiling sums (residentialBudget.ts). The provider
// bills ISP traffic past its included allowance per GB, so it is never free.
// The IP itself is billed per claimed hour (ispSweep.ts).
import { z } from 'zod';
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { billingSinks, configLoaded, K } from './config';
import { shipKeys } from './billingSettlementShip';
import { debitScope, meterPrice, recordCharge } from './meterCharge';

const NET_USAGE_MAX_RECORDS = 2000;

export const NetUsageBody = z.object({
  agentInstanceId: z.string().max(128),
  records: z.array(z.unknown()).max(NET_USAGE_MAX_RECORDS),
});

const NetUsageRecord = z.object({
  sandboxId: z.string().min(1).max(128),
  epoch: z.string().min(1).max(64),
  egressBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  // Residential proxy bytes, on the host's residential epoch only (upstream.go).
  residentialBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0),
  final: z.boolean().optional(),
});

type NetUsageAck = { sandboxId: string; epoch: string };

/** The fastest a sandbox can send: 10 Gbit/s, in bytes per second. */
const EGRESS_MAX_BYTES_PER_SEC = 1.25e9;
/** The least time an increase is checked against, so report jitter never clamps. */
const EGRESS_MIN_WINDOW_SECS = 60;

/**
 * The reported sandboxes' owners, and for each one with a final record whether
 * this host was ever sent a command for it.
 *
 * ran_here is probed per sandbox, through host_commands_sbx_idx: the cost is
 * that sandbox's own commands. OFFSET 0 keeps Postgres from planning the
 * EXISTS as a hash of every command the host was ever sent instead, which it
 * picks when the host is rare in the column statistics, i.e. for a new host.
 * Prod 2026-11-04: node-7 (onboarded that day, 4,223 commands) hashed all of
 * them from cold pages on every report with a final in it: 3.7-5.3 s per
 * net-usage POST every 30 s, against 0.1 s on the six older hosts.
 */
export function netUsageOwnersSql(hostId: string, finalIds: string[], input: string) {
  return sql`
      SELECT id, org_id, created_by, host_id,
             EXTRACT(EPOCH FROM now() - created_at)::float8 AS age_secs,
             (metadata ? 'browser_isp_claim') AS isp,
             CASE WHEN id IN (SELECT jsonb_array_elements_text(${JSON.stringify(finalIds)}::jsonb))
                  THEN EXISTS (SELECT 1 FROM host_commands hc WHERE hc.sandbox_id = sandboxes.id AND hc.host_id = ${hostId} OFFSET 0)
                  ELSE false END AS ran_here
        FROM sandboxes
       WHERE id IN (SELECT DISTINCT sandbox_id FROM jsonb_to_recordset(${input}::jsonb) AS r(sandbox_id text))`;
}

/**
 * Apply one host's report. Returns every record that is applied or was
 * already applied; a malformed record, or an epoch another host owns, is left
 * out so the host keeps it.
 */
export async function ingestNetUsage(hostId: string, rawRecords: unknown[]): Promise<{ acked: NetUsageAck[]; skipped: number }> {
  // Highest value per (sandbox, epoch): a batch may carry an epoch twice.
  const byKey = new Map<string, z.infer<typeof NetUsageRecord>>();
  let skipped = 0;
  for (const raw of rawRecords) {
    const p = NetUsageRecord.safeParse(raw);
    if (!p.success) { skipped++; continue; }
    const k = `${p.data.sandboxId}\u0000${p.data.epoch}`;
    const prev = byKey.get(k);
    if (!prev || p.data.egressBytes + p.data.residentialBytes > prev.egressBytes + prev.residentialBytes) byKey.set(k, p.data);
  }
  if (!byKey.size) return { acked: [], skipped };
  // Sorted, so two overlapping reports lock cursor rows in the same order.
  const recs = [...byKey.values()].sort((a, b) =>
    a.sandboxId < b.sandboxId ? -1 : a.sandboxId > b.sandboxId ? 1 : a.epoch < b.epoch ? -1 : a.epoch > b.epoch ? 1 : 0);
  const input = JSON.stringify(recs.map((r) => ({ sandbox_id: r.sandboxId, epoch: r.epoch, bytes: r.egressBytes })));

  const acked: NetUsageAck[] = [];
  await db.transaction(async (tx) => {
    // Owner (org, member) from the sandbox row, soft-deleted ones included so
    // a final flush after delete still bills. Unknown sandboxes are acked and
    // dropped: there is nobody to bill and the host must not keep them.
    // ran_here is only asked for sandboxes with a final record in the batch.
    const finalIds = [...new Set(recs.filter((r) => r.final).map((r) => r.sandboxId))];
    const owners = await tx.execute(netUsageOwnersSql(hostId, finalIds, input)) as any[];
    const owner = new Map<string, { org: string; user: string | null; host: string | null; ageSecs: number; ranHere: boolean; isp: boolean }>(
      owners.map((o: any) => [String(o.id), {
        org: String(o.org_id), user: o.created_by ?? null, host: o.host_id ?? null,
        ageSecs: Number(o.age_secs), ranHere: o.ran_here === true, isp: o.isp === true,
      }]));
    const known = recs.filter((r) => {
      if (owner.has(r.sandboxId)) return true;
      acked.push({ sandboxId: r.sandboxId, epoch: r.epoch });
      return false;
    });
    if (!known.length) return;
    const knownJson = JSON.stringify(known.map((r) => ({ sandbox_id: r.sandboxId, epoch: r.epoch })));
    // Only a host the sandbox is placed on (or, for a final, ran on) may open
    // an epoch; an existing epoch is checked against its owner below.
    const mayOpen = known.filter((r) => {
      const o = owner.get(r.sandboxId)!;
      return o.host === hostId || (r.final === true && o.ranHere);
    });
    const opened = new Set<string>();
    if (mayOpen.length) {
      const ins = await tx.execute(sql`
        INSERT INTO sandbox_egress_cursor (sandbox_id, epoch, host_id, last_bytes)
        SELECT sandbox_id, epoch, ${hostId}, 0
          FROM jsonb_to_recordset(${JSON.stringify(mayOpen.map((r) => ({ sandbox_id: r.sandboxId, epoch: r.epoch })))}::jsonb)
            AS r(sandbox_id text, epoch text)
        ORDER BY sandbox_id, epoch
        ON CONFLICT (sandbox_id, epoch) DO NOTHING
        RETURNING sandbox_id, epoch`) as any[];
      for (const i of ins) opened.add(`${i.sandbox_id}\u0000${i.epoch}`);
    }
    const cursors = await tx.execute(sql`
      SELECT c.sandbox_id, c.epoch, c.host_id, c.last_bytes, c.residential_last_bytes,
             EXTRACT(EPOCH FROM now() - c.updated_at)::float8 AS idle_secs
        FROM sandbox_egress_cursor c
        JOIN jsonb_to_recordset(${knownJson}::jsonb) AS r(sandbox_id text, epoch text)
          ON r.sandbox_id = c.sandbox_id AND r.epoch = c.epoch
       ORDER BY c.sandbox_id, c.epoch
       FOR UPDATE OF c`) as any[];
    const cur = new Map<string, { host: string; last: number; lastResi: number; idleSecs: number }>(cursors.map((c: any) =>
      [`${c.sandbox_id}\u0000${c.epoch}`, { host: String(c.host_id), last: Number(c.last_bytes),
        lastResi: Number(c.residential_last_bytes), idleSecs: Number(c.idle_secs) }]));

    // billing.mode 'disabled' records nothing: the cursor still moves (so the
    // bytes sent while metering was off are never billed once it is back on),
    // but no increase reaches the hourly rows the settlement bills from.
    const recording = !configLoaded() || billingSinks().metering;
    const moves: Array<{ sandbox_id: string; epoch: string; bytes: number; resi: number }> = [];
    const adds = new Map<string, { egress: number; resi: number; isp: number }>();
    for (const r of known) {
      const key = `${r.sandboxId}\u0000${r.epoch}`;
      const c = cur.get(key);
      if (!c) {
        console.warn(`[egress] host ${hostId} reported new epoch ${r.epoch} for ${r.sandboxId}, which is not placed on it; ignored`);
        continue;
      }
      if (c.host !== hostId) {
        console.warn(`[egress] host ${hostId} reported ${r.sandboxId} epoch ${r.epoch}, owned by host ${c.host}; ignored`);
        continue;
      }
      acked.push({ sandboxId: r.sandboxId, epoch: r.epoch });
      let delta = r.egressBytes - c.last;
      if (delta < 0) {
        console.warn(`[egress] counter went backwards for ${r.sandboxId} epoch ${r.epoch} on ${hostId}: `
          + `${c.last} -> ${r.egressBytes}; nothing added`);
      }
      const windowSecs = Math.max(EGRESS_MIN_WINDOW_SECS, opened.has(key) ? owner.get(r.sandboxId)!.ageSecs : c.idleSecs);
      const ceiling = Math.floor(EGRESS_MAX_BYTES_PER_SEC * windowSecs);
      if (delta > ceiling) {
        console.warn(`[egress] ${r.sandboxId} epoch ${r.epoch} on ${hostId} grew ${delta} bytes in ${Math.round(windowSecs)}s, `
          + `past the ${EGRESS_MAX_BYTES_PER_SEC * 8 / 1e9} Gbit/s ceiling; ${delta - ceiling} bytes dropped`);
        delta = ceiling;
      }
      // Same rules for the residential counter: never backwards, never past the ceiling.
      // An ISP sandbox's is already egress: it moves the cursor and bills nothing more.
      // An ISP sandbox's goes to its own counter (above).
      const upstreamDelta = Math.min(Math.max(0, r.residentialBytes - c.lastResi), ceiling);
      const isIsp = owner.get(r.sandboxId)!.isp;
      const resiDelta = isIsp ? 0 : upstreamDelta;
      const ispDelta = isIsp ? upstreamDelta : 0;
      // Every reported cursor is touched, idle or not: pruning keys on
      // updated_at, and a pruned cursor of a live epoch would bill its whole
      // counter again on the next report.
      moves.push({ sandbox_id: r.sandboxId, epoch: r.epoch, bytes: Math.max(c.last, r.egressBytes),
        resi: Math.max(c.lastResi, r.residentialBytes) });
      if ((delta > 0 || resiDelta > 0 || ispDelta > 0) && recording) {
        const a = adds.get(r.sandboxId) ?? { egress: 0, resi: 0, isp: 0 };
        adds.set(r.sandboxId, { egress: a.egress + Math.max(0, delta), resi: a.resi + resiDelta, isp: a.isp + ispDelta });
      }
    }
    if (moves.length) {
      await tx.execute(sql`
        UPDATE sandbox_egress_cursor c SET last_bytes = r.bytes, residential_last_bytes = r.resi, updated_at = now()
          FROM jsonb_to_recordset(${JSON.stringify(moves)}::jsonb) AS r(sandbox_id text, epoch text, bytes bigint, resi bigint)
         WHERE c.sandbox_id = r.sandbox_id AND c.epoch = r.epoch AND c.host_id = ${hostId}`);
    }
    if (adds.size) {
      const rows = [...adds].map(([sbx, a]) => ({ sandbox_id: sbx, org_id: owner.get(sbx)!.org, user_id: owner.get(sbx)!.user,
        bytes: a.egress, resi: a.resi, isp: a.isp }));
      await tx.execute(sql`
        INSERT INTO sandbox_egress_hourly (sandbox_id, hour, org_id, user_id, bytes, residential_bytes, isp_bytes)
        SELECT sandbox_id, date_trunc('hour', now()), org_id, user_id, bytes, resi, isp
          FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(sandbox_id text, org_id text, user_id text, bytes bigint, resi bigint, isp bigint)
         ORDER BY sandbox_id
        ON CONFLICT (sandbox_id, hour) DO UPDATE
          SET bytes = sandbox_egress_hourly.bytes + EXCLUDED.bytes,
              residential_bytes = sandbox_egress_hourly.residential_bytes + EXCLUDED.residential_bytes,
              isp_bytes = sandbox_egress_hourly.isp_bytes + EXCLUDED.isp_bytes,
              updated_at = now()`);
    }
  });
  return { acked, skipped };
}

type Tx = { execute: (q: any) => Promise<any> };

/** Settle one hourly row inside the caller's transaction. Returns the outbox keys to ship after commit. */
async function settleEgressRowTx(tx: Tx, sandboxId: string, hourIso: string,
  ctx: { enforced: (orgId: string) => boolean; accumulators: boolean; price: number; resiPrice: number; ispPrice: number }): Promise<string[]> {
  const rows = await tx.execute(sql`
    SELECT org_id, user_id, bytes, settled_bytes, residential_bytes, residential_settled_bytes, isp_bytes, isp_settled_bytes
      FROM sandbox_egress_hourly
     WHERE sandbox_id = ${sandboxId} AND hour = ${hourIso}::timestamptz
     FOR UPDATE`) as any[];
  const r = rows[0];
  if (!r) return [];
  const from = Number(r.settled_bytes), to = Number(r.bytes);
  const rFrom = Number(r.residential_settled_bytes), rTo = Number(r.residential_bytes);
  const iFrom = Number(r.isp_settled_bytes), iTo = Number(r.isp_bytes);
  if (!(to > from) && !(rTo > rFrom) && !(iTo > iFrom)) return [];
  await tx.execute(sql`
    UPDATE sandbox_egress_hourly SET settled_bytes = ${to}, residential_settled_bytes = ${rTo}, isp_settled_bytes = ${iTo}
     WHERE sandbox_id = ${sandboxId} AND hour = ${hourIso}::timestamptz`);
  const opts = { enforced: ctx.enforced(r.org_id), accumulators: ctx.accumulators };
  const owner = { orgId: r.org_id, userId: r.user_id ?? null, sandboxId, ts: new Date(), metadata: { hour: hourIso } };
  const keys: string[] = [];
  if (to > from) {
    keys.push(...await recordCharge(tx, {
      ...owner, key: `egress:${sandboxId}:${hourIso}:${from}:${to}`,
      meter: 'egress', kind: 'egress', eventType: 'sandbox.egress', sizeClass: 'egress_bytes',
      quantity: to - from, unitPriceMicros: ctx.price,
    }, opts));
  }
  if (rTo > rFrom) {
    keys.push(...await recordCharge(tx, {
      ...owner, key: `residential:${sandboxId}:${hourIso}:${rFrom}:${rTo}`,
      meter: 'residential_proxy', kind: 'residential_proxy', eventType: 'sandbox.residential_proxy', sizeClass: 'residential_bytes',
      quantity: rTo - rFrom, unitPriceMicros: ctx.resiPrice,
    }, opts));
  }
  if (iTo > iFrom) {
    keys.push(...await recordCharge(tx, {
      ...owner, key: `isp:${sandboxId}:${hourIso}:${iFrom}:${iTo}`,
      meter: 'isp_proxy', kind: 'isp_proxy', eventType: 'sandbox.isp_proxy', sizeClass: 'isp_bytes',
      quantity: iTo - iFrom, unitPriceMicros: ctx.ispPrice,
    }, opts));
  }
  return keys;
}

/** Leader sweep: settle every hourly row with unsettled bytes, oldest hour first. */
export async function sampleEgressBilling(opts: { limit?: number } = {}): Promise<{ settled: number; failed: number }> {
  const out = { settled: 0, failed: 0 };
  if (!configLoaded()) return out;
  const sinks = billingSinks();
  if (!sinks.metering) return out;
  const limit = Math.max(1, Math.min(10_000, Math.trunc(opts.limit ?? 2000)));
  const due = await db.execute(sql`
    SELECT sandbox_id, to_char(hour AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS hour, org_id
      FROM sandbox_egress_hourly
     WHERE bytes > settled_bytes OR residential_bytes > residential_settled_bytes OR isp_bytes > isp_settled_bytes
     ORDER BY hour
     LIMIT ${limit}`) as unknown as Array<{ sandbox_id: string; hour: string; org_id: string }>;
  if (!due.length) return out;
  const ctx = { enforced: await debitScope(due.map((d) => d.org_id), 'egress-billing'), accumulators: sinks.accumulators,
                price: meterPrice(K.EGRESS_PRICE), resiPrice: meterPrice(K.RESIDENTIAL_PRICE), ispPrice: meterPrice(K.ISP_GIB_PRICE) };
  for (const d of due) {
    try {
      const keys = await db.transaction((tx) => settleEgressRowTx(tx, d.sandbox_id, d.hour, ctx));
      if (keys.length) await shipKeys(keys);
      out.settled++;
    } catch (e: any) {
      out.failed++;
      console.warn(`[egress-billing] settle ${d.sandbox_id} ${d.hour} failed (retried next pass): ${e?.message ?? e}`);
    }
  }
  return out;
}

/** Drop cursors no host has touched for 30 days, and fully settled hourly rows older
 *  than that. An hourly row of the current UTC month stays whatever its age: the
 *  residential spend ceiling sums the month (residentialBudget.ts), and a 31-day
 *  month would otherwise lose its first day on the 31st. */
export async function pruneEgressMetering(): Promise<void> {
  await db.execute(sql`DELETE FROM sandbox_egress_cursor WHERE updated_at < now() - interval '30 days'`);
  await db.execute(sql`DELETE FROM sandbox_egress_hourly
    WHERE hour < LEAST(now() - interval '30 days', date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
      AND settled_bytes >= bytes AND isp_settled_bytes >= isp_bytes`);
}
