// Network egress meter.
//
// INGEST. The host-agent POSTs /internal/hosts/:id/net-usage with a CUMULATIVE
// byte counter per (sandbox, epoch). An epoch is one counter's life on one host
// (a restart or a move starts a new one at 0), so the counter only ever grows
// within it. sandbox_egress_cursor keeps the last value applied per epoch and
// each report adds only the increase to sandbox_egress_hourly, in one
// transaction, so a replayed report adds nothing. The first host to report an
// epoch owns it; the same epoch from another host is ignored and not acked.
// A counter that went backwards adds nothing (and is logged): the cursor keeps
// the higher value, so later growth is never billed twice.
//
// SETTLE. The leader's billing loop bills bytes - settled_bytes of every
// hourly row and moves settled_bytes in the same transaction (meterCharge.ts).
//
// What is counted is decided on the host: guest traffic to public addresses
// and the egress proxy of domain-policy sandboxes. Preview/edge traffic,
// sandbox-to-sandbox, volumes, object storage and downloads are not.
import { z } from 'zod';
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { billingSinks, configLoaded, K } from './config';
import { shipKeys } from './billingSettlementShip';
import { debitScope, meterPrice, recordCharge } from './meterCharge';

export const NET_USAGE_MAX_RECORDS = 2000;

export const NetUsageBody = z.object({
  agentInstanceId: z.string().max(128),
  records: z.array(z.unknown()).max(NET_USAGE_MAX_RECORDS),
});

const NetUsageRecord = z.object({
  sandboxId: z.string().min(1).max(128),
  epoch: z.string().min(1).max(64),
  egressBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  final: z.boolean().optional(),
});

export type NetUsageAck = { sandboxId: string; epoch: string };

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
    if (!prev || p.data.egressBytes > prev.egressBytes) byKey.set(k, p.data);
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
    const owners = await tx.execute(sql`
      SELECT id, org_id, created_by FROM sandboxes
       WHERE id IN (SELECT DISTINCT sandbox_id FROM jsonb_to_recordset(${input}::jsonb) AS r(sandbox_id text))`) as any[];
    const owner = new Map<string, { org: string; user: string | null }>(
      owners.map((o: any) => [String(o.id), { org: String(o.org_id), user: o.created_by ?? null }]));
    const known = recs.filter((r) => {
      if (owner.has(r.sandboxId)) return true;
      acked.push({ sandboxId: r.sandboxId, epoch: r.epoch });
      return false;
    });
    if (!known.length) return;
    const knownJson = JSON.stringify(known.map((r) => ({ sandbox_id: r.sandboxId, epoch: r.epoch })));
    await tx.execute(sql`
      INSERT INTO sandbox_egress_cursor (sandbox_id, epoch, host_id, last_bytes)
      SELECT sandbox_id, epoch, ${hostId}, 0 FROM jsonb_to_recordset(${knownJson}::jsonb) AS r(sandbox_id text, epoch text)
      ORDER BY sandbox_id, epoch
      ON CONFLICT (sandbox_id, epoch) DO NOTHING`);
    const cursors = await tx.execute(sql`
      SELECT c.sandbox_id, c.epoch, c.host_id, c.last_bytes
        FROM sandbox_egress_cursor c
        JOIN jsonb_to_recordset(${knownJson}::jsonb) AS r(sandbox_id text, epoch text)
          ON r.sandbox_id = c.sandbox_id AND r.epoch = c.epoch
       ORDER BY c.sandbox_id, c.epoch
       FOR UPDATE OF c`) as any[];
    const cur = new Map<string, { host: string; last: number }>(cursors.map((c: any) =>
      [`${c.sandbox_id}\u0000${c.epoch}`, { host: String(c.host_id), last: Number(c.last_bytes) }]));

    // billing.mode 'disabled' records nothing: the cursor still moves (so the
    // bytes sent while metering was off are never billed once it is back on),
    // but no increase reaches the hourly rows the settlement bills from.
    const recording = !configLoaded() || billingSinks().metering;
    const moves: Array<{ sandbox_id: string; epoch: string; bytes: number }> = [];
    const adds = new Map<string, number>();
    for (const r of known) {
      const c = cur.get(`${r.sandboxId}\u0000${r.epoch}`);
      if (!c) continue;
      if (c.host !== hostId) {
        console.warn(`[egress] host ${hostId} reported ${r.sandboxId} epoch ${r.epoch}, owned by host ${c.host}; ignored`);
        continue;
      }
      acked.push({ sandboxId: r.sandboxId, epoch: r.epoch });
      const delta = r.egressBytes - c.last;
      if (delta < 0) {
        console.warn(`[egress] counter went backwards for ${r.sandboxId} epoch ${r.epoch} on ${hostId}: `
          + `${c.last} -> ${r.egressBytes}; nothing added`);
      }
      // Every reported cursor is touched, idle or not: pruning keys on
      // updated_at, and a pruned cursor of a live epoch would bill its whole
      // counter again on the next report.
      moves.push({ sandbox_id: r.sandboxId, epoch: r.epoch, bytes: Math.max(c.last, r.egressBytes) });
      if (delta > 0 && recording) adds.set(r.sandboxId, (adds.get(r.sandboxId) ?? 0) + delta);
    }
    if (moves.length) {
      await tx.execute(sql`
        UPDATE sandbox_egress_cursor c SET last_bytes = r.bytes, updated_at = now()
          FROM jsonb_to_recordset(${JSON.stringify(moves)}::jsonb) AS r(sandbox_id text, epoch text, bytes bigint)
         WHERE c.sandbox_id = r.sandbox_id AND c.epoch = r.epoch AND c.host_id = ${hostId}`);
    }
    if (adds.size) {
      const rows = [...adds].map(([sbx, bytes]) => ({ sandbox_id: sbx, org_id: owner.get(sbx)!.org, user_id: owner.get(sbx)!.user, bytes }));
      await tx.execute(sql`
        INSERT INTO sandbox_egress_hourly (sandbox_id, hour, org_id, user_id, bytes)
        SELECT sandbox_id, date_trunc('hour', now()), org_id, user_id, bytes
          FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(sandbox_id text, org_id text, user_id text, bytes bigint)
         ORDER BY sandbox_id
        ON CONFLICT (sandbox_id, hour) DO UPDATE
          SET bytes = sandbox_egress_hourly.bytes + EXCLUDED.bytes, updated_at = now()`);
    }
  });
  return { acked, skipped };
}

type Tx = { execute: (q: any) => Promise<any> };

/** Settle one hourly row inside the caller's transaction. Returns the outbox keys to ship after commit. */
async function settleEgressRowTx(tx: Tx, sandboxId: string, hourIso: string,
  ctx: { enforced: (orgId: string) => boolean; accumulators: boolean; price: number }): Promise<string[]> {
  const rows = await tx.execute(sql`
    SELECT org_id, user_id, bytes, settled_bytes FROM sandbox_egress_hourly
     WHERE sandbox_id = ${sandboxId} AND hour = ${hourIso}::timestamptz
     FOR UPDATE`) as any[];
  const r = rows[0];
  if (!r) return [];
  const from = Number(r.settled_bytes), to = Number(r.bytes);
  if (!(to > from)) return [];
  await tx.execute(sql`
    UPDATE sandbox_egress_hourly SET settled_bytes = ${to}
     WHERE sandbox_id = ${sandboxId} AND hour = ${hourIso}::timestamptz`);
  return recordCharge(tx, {
    key: `egress:${sandboxId}:${hourIso}:${from}:${to}`,
    meter: 'egress', kind: 'egress',
    orgId: r.org_id, userId: r.user_id ?? null, sandboxId,
    eventType: 'sandbox.egress', sizeClass: 'egress_bytes',
    quantity: to - from, unitPriceMicros: ctx.price, ts: new Date(),
    metadata: { hour: hourIso },
  }, { enforced: ctx.enforced(r.org_id), accumulators: ctx.accumulators });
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
     WHERE bytes > settled_bytes
     ORDER BY hour
     LIMIT ${limit}`) as unknown as Array<{ sandbox_id: string; hour: string; org_id: string }>;
  if (!due.length) return out;
  const ctx = { enforced: await debitScope(due.map((d) => d.org_id), 'egress-billing'), accumulators: sinks.accumulators,
                price: meterPrice(K.EGRESS_PRICE) };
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

/** Drop cursors no host has touched for 30 days, and fully settled hourly rows older than that. */
export async function pruneEgressMetering(): Promise<void> {
  await db.execute(sql`DELETE FROM sandbox_egress_cursor WHERE updated_at < now() - interval '30 days'`);
  await db.execute(sql`DELETE FROM sandbox_egress_hourly WHERE hour < now() - interval '30 days' AND settled_bytes >= bytes`);
}
