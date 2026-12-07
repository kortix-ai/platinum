// Owned fixtures for integration tests. Every real-schema test seeds its own
// object graph here instead of reading ambient rows — the failure mode this
// prevents is a test that passes only because the dev DB happened to contain a
// template/org/host (e.g. `INSERT ... SELECT id FROM templates LIMIT 1`, which
// silently inserts nothing on a freshly-migrated DB). Each factory returns the
// id it created so the caller can wire relations and clean up. IDs are unique
// per process+call, so parallel suites never collide.
//
// Cleanup: call cleanupOrg() — it deletes the financial rows explicitly and THEN
// the org. bauth_organization no longer cascades to credit_accounts /
// credit_ledger / billing_*: those tables are the accounting record, so a hard
// org DELETE must fail loudly instead of silently erasing them. Deleting the org
// directly now raises a foreign-key violation once any billing row exists.
// sandboxes/hosts/templates are still deleted explicitly by the suite that made them.

import type postgres from 'postgres';
import { flushAudit } from '../audit';

type PG = ReturnType<typeof postgres>;

let seq = 0;
const uniq = (prefix: string) => `${prefix}_${process.pid}_${Date.now().toString(36)}_${seq++}`;

export async function makeOrg(pg: PG, opts: { id?: string; internal?: boolean; postpaid?: boolean } = {}): Promise<string> {
  const id = opts.id ?? uniq('org_test');
  const md = { ...(opts.internal ? { internal: 'true' } : {}), ...(opts.postpaid ? { postpaid: 'true' } : {}) };
  await pg`INSERT INTO bauth_organization (id, name, slug, created_at, metadata)
           VALUES (${id}, ${'test org'}, ${id}, now(),
                   ${Object.keys(md).length ? pg.json(md) : null})`;
  return id;
}

export async function makeCreditAccount(
  pg: PG,
  orgId: string,
  balanceMicros = 0,
  opts: { negativeSince?: Date | null } = {},
): Promise<void> {
  await pg`INSERT INTO credit_accounts (org_id, balance_micros, negative_since, updated_at)
           VALUES (${orgId}, ${balanceMicros}, ${opts.negativeSince ?? null}, now())`;
}

export async function makeTemplate(
  pg: PG,
  opts: {
    id?: string;
    state?: string;
    hostId?: string | null;
    region?: string | null;
    buildLastOutputAt?: Date | null;
    buildLastHeartbeatAt?: Date | null;
  } = {},
): Promise<string> {
  const id = opts.id ?? uniq('tpl_test');
  await pg`INSERT INTO templates
           (id, name, version, kernel_path, rootfs_path, default_cpu, default_ram_mb, default_disk_gb, state,
            host_id, region, build_last_output_at, build_last_heartbeat_at, created_at)
           VALUES (${id}, ${id}, 'v1', '/x/vmlinux', '/x/rootfs.ext4', 1, 512, 2, ${opts.state ?? 'ready'},
                   ${opts.hostId ?? null}, ${opts.region ?? null}, ${opts.buildLastOutputAt ?? null},
                   ${opts.buildLastHeartbeatAt ?? null}, now())`;
  return id;
}

export async function makeHost(
  pg: PG,
  // unarchiveRefsV: int files run in parallel and the archive fleet gate
  // (archiveTarballReap.ts) reads every ready/draining host, so a host that
  // must not look like a lagging one sets it in the same INSERT.
  opts: { id?: string; state?: string; region?: string; lastHeartbeat?: Date; unarchiveRefsV?: number } = {},
): Promise<string> {
  const id = opts.id ?? uniq('host_test');
  // volChunkV: every volume is format 2, so a host that mounts one reads
  // chunked blocks (vol/mounts.ts VOL_CHUNK_READ_V), as every real one does.
  await pg`INSERT INTO hosts
           (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at, unarchive_refs_v, metadata)
           VALUES (${id}, ${opts.region ?? 'test-dc'}, 'tz', '203.0.113.97', ${opts.state ?? 'draining'}, 0, 0, 0,
                   ${opts.lastHeartbeat ?? new Date()}, now(), ${opts.unarchiveRefsV ?? 0}, ${pg.json({ volChunkV: 1 })})`;
  return id;
}

// A template.build_* (or template.build_cancel) host_command, payload'd exactly
// like the real build dispatch (payload.templateId) so reconciler queries that
// join on `payload->>'templateId'` match it. templateId is optional here so
// sandbox-scoped lifecycle commands can be made too (pass op/sandboxId); when
// present it lands in payload.templateId (the column has no FK — host_commands
// .payload is opaque jsonb). Supports both maxAttempts (#190 retry-fencing) and
// finishedAt (#192 stall-detector timing).
//
// `attempts` is settable because the pair (attempts, max_attempts) is now a
// LOAD-BEARING FACT, not bookkeeping: claimDueBackups (reconciler.ts) reads
// `attempts >= max_attempts` to tell a chain that ran out of retries from one
// the retry machinery declined to retry at all — the auto-stop race finalizes on
// attempt 1 of 3 and must NOT back a sandbox off its backups. A fixture that
// cannot express "attempt 1 of 3" cannot test either side of that, and the
// column's default of 0 makes the silent direction the wrong one: a backoff test
// written without it asserts against a row no production path ever produces.
export async function makeHostCommand(
  pg: PG,
  rel: { hostId: string; templateId?: string | null; sandboxId?: string | null },
  opts: {
    id?: string;
    op?: string;
    status?: string;
    createdAt?: Date;
    finishedAt?: Date | null;
    attempts?: number;
    maxAttempts?: number;
    errorMessage?: string | null;
  } = {},
): Promise<string> {
  const id = opts.id ?? uniq('cmd_test');
  const payload = rel.templateId ? { templateId: rel.templateId } : {};
  await pg`INSERT INTO host_commands
           (id, host_id, sandbox_id, op, payload, status, created_at, finished_at, attempts, max_attempts, error_message)
           VALUES (${id}, ${rel.hostId}, ${rel.sandboxId ?? null}, ${opts.op ?? 'template.build_from_image'},
                   ${pg.json(payload)}, ${opts.status ?? 'pending'},
                   ${opts.createdAt ?? new Date()}, ${opts.finishedAt ?? null},
                   ${opts.attempts ?? 0}, ${opts.maxAttempts ?? 1}, ${opts.errorMessage ?? null})`;
  return id;
}

export async function makeSandbox(
  pg: PG,
  rel: { orgId: string; templateId: string; hostId?: string | null },
  // `createdBy` matters more than it looks: production always populates it from
  // the authenticated caller, and it is what makes billing attribute usage to a
  // USER as well as an org. Leaving it unsettable meant no test could ever reach
  // the per-user billing tables, so an entire writer went unexercised while
  // firing on the very first real settlement.
  // `diskGb` is settable so storage metering can actually be driven.
  opts: { id?: string; state?: string; billedThrough?: string; createdBy?: string | null; diskGb?: number; runtime?: string } = {},
): Promise<string> {
  const id = opts.id ?? uniq('sbx_test');
  await pg`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_by, created_at, runtime)
           VALUES (${id}, ${rel.orgId}, ${rel.templateId}, ${rel.hostId ?? null}, ${opts.state ?? 'running'}, 1, 512,
                   ${opts.diskGb ?? 2}, ${opts.createdBy ?? null}, now(), ${opts.runtime ?? 'microvm'})`;
  // Seed the metering watermark, exactly as POST /v1/sandboxes does. The sampler
  // INNER JOINs this table (it is the billing anchor), so a sandbox without a
  // watermark is invisible to billing — which is the correct production behaviour
  // and would otherwise make metering tests silently bill nothing.
  await pg`INSERT INTO sandbox_billing_watermark (sandbox_id, billed_through, storage_billed_through, updated_at)
           VALUES (${id},
                   COALESCE(${opts.billedThrough ?? null}::timestamptz, now()),
                   COALESCE(${opts.billedThrough ?? null}::timestamptz, now()),
                   now())
           ON CONFLICT (sandbox_id) DO NOTHING`;
  return id;
}

/**
 * Tear down an org and everything financial that references it, in FK order.
 *
 * Exists because the money tables are deliberately ON DELETE NO ACTION: production
 * must never lose a ledger row to an org deletion, which means tests cannot lean on
 * a cascade either. Safe to call for an org that has no billing rows.
 */
export async function cleanupOrg(pg: PG, orgId: string): Promise<void> {
  // Drain the buffered audit writer first: rows queued for this org (the org
  // delete's own audit, a late invite/share event) would otherwise be inserted
  // after the DELETEs below and trip the audit_events -> organisation FK.
  await flushAudit();
  await pg`DELETE FROM billing_request_watermarks WHERE org_id = ${orgId}`;
  await pg`DELETE FROM billing_request_journal  WHERE org_id = ${orgId}`;
  // audit_events references the org NO ACTION too, so it must go first or the
  // org DELETE raises 23503 and the fixture leaks into the dev DB, where the
  // next suite's auto-topup sweep happily treats it as a live candidate.
  await pg`DELETE FROM inference_requests       WHERE org_id = ${orgId}`;
  await pg`DELETE FROM audit_events             WHERE org_id = ${orgId}`;
  // Settlement rows the org's flushes/receipts left behind (billingSettlementShip):
  // an unshipped row for a deleted org would fail every shipper pass forever.
  await pg`DELETE FROM billing_settlement_outbox WHERE org_id = ${orgId}`;
  await pg`DELETE FROM billing_settlement_claims WHERE org_id = ${orgId}`;
  // Referral earnings name the org's ledger rows and its referral (no foreign
  // key to either, by design: referrals.ts); cleared so nothing dangles.
  await pg`DELETE FROM referral_earnings        WHERE referred_org_id = ${orgId}`.catch(() => {});
  await pg`DELETE FROM referrals                WHERE referred_org_id = ${orgId}`.catch(() => {});
  await pg`DELETE FROM credit_ledger            WHERE org_id = ${orgId}`;
  await pg`DELETE FROM billing_events           WHERE org_id = ${orgId}`;
  // No foreign key (migration 0165), so these never block the org DELETE; cleared
  // so a suite's fixture leaves nothing behind in the shared database.
  await pg`DELETE FROM volume_billing_events    WHERE org_id = ${orgId}`;
  await pg`DELETE FROM org_internal_costs       WHERE org_id = ${orgId}`;
  await pg`DELETE FROM billing_notifications    WHERE org_id = ${orgId}`;
  await pg`DELETE FROM topup_attempts           WHERE org_id = ${orgId}`;
  await pg`DELETE FROM billing_payment_methods  WHERE org_id = ${orgId}`;
  await pg`DELETE FROM billing_refund_requests  WHERE org_id = ${orgId}`;
  await pg`DELETE FROM billing_invoices         WHERE org_id = ${orgId}`;
  await pg`DELETE FROM billing_orders           WHERE org_id = ${orgId}`;
  await pg`DELETE FROM billing_customers        WHERE org_id = ${orgId}`;
  await pg`DELETE FROM credit_accounts          WHERE org_id = ${orgId}`;
  await pg`DELETE FROM user_spend_limits        WHERE org_id = ${orgId}`;
  await pg`DELETE FROM org_tombstones           WHERE org_id = ${orgId}`;
  await pg`DELETE FROM org_suspensions          WHERE org_id = ${orgId}`;
  // The period accumulators carry an ON DELETE NO ACTION foreign key to the
  // organisation, deliberately — usage is a financial record and must not
  // vanish because an org row was removed. That means the test teardown has to
  // clear them explicitly, exactly like credit_accounts above; without this the
  // final DELETE fails on the FK and every suite that settles a sandbox leaks
  // its fixture org.
  await pg`DELETE FROM billing_usage_period_user WHERE org_id = ${orgId}`;
  // Segments carry the same NO ACTION key for the same reason. Added when the
  // sampler started writing them: any suite that settles a sandbox in 'dual' or
  // 'accumulators' now leaves segment rows behind, and without this the org
  // DELETE below raises 23503 and the fixture leaks -- the exact failure the
  // period accumulators above already caused once.
  await pg`DELETE FROM billing_usage_segments    WHERE org_id = ${orgId}`;
  await pg`DELETE FROM billing_usage_period_org  WHERE org_id = ${orgId}`;
  // AGAIN, immediately before the org row. The first delete above runs before
  // fifteen others, and an in-process audit writer flushing a late event for
  // this org — the org-delete audit itself — can land in that window. Measured
  // once the merged tree ran everything in one process: auth.orgdelete.int
  // raised 23503 on this exact row while passing alone. Idempotent, so it is
  // free when nothing raced.
  // Flush first so nothing buffered can land between this delete and the org
  // delete; flushAudit awaits any in-flight batch as well as the queue.
  await flushAudit();
  await pg`DELETE FROM audit_events WHERE org_id = ${orgId}`;
  // The tier engine writes these when a test's org verifies, saves a card or
  // pays while flags.tier_auto_upgrade is on; they reference the org.
  await pg`DELETE FROM billing_tier_grants      WHERE org_id = ${orgId}`;
  await pg`DELETE FROM billing_milestone_claims WHERE org_id = ${orgId}`;
  await pg`DELETE FROM org_auto_tier            WHERE org_id = ${orgId}`;
  // The audit writer can still land a row for this org after the delete
  // above (prod deploy 41975520900, 2026-11-05: volumes.nodeShareXnode.int's
  // afterAll raised 23503 on audit_events_org_id with all its tests passed).
  // Clear the audit rows and the org together, a few times, on that one key.
  for (let attempt = 1; ; attempt++) {
    try {
      await pg`DELETE FROM audit_events       WHERE org_id = ${orgId}`;
      await pg`DELETE FROM bauth_organization WHERE id     = ${orgId}`;
      return;
    } catch (e: any) {
      const lateAudit = e?.code === '23503' && String(e?.constraint_name ?? '').startsWith('audit_events');
      if (!lateAudit || attempt >= 5) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}
