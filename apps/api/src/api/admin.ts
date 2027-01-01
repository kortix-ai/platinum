// Admin endpoints under /internal/admin/. All routes return JSON — the React
// dashboard in apps/web/index.html consumes the .json variants exclusively.
// The earlier htmx-style HTML fragment endpoints (/hosts, /sandboxes, /billing,
// /templates, /audit, /commands) were dead — no caller outside spec-audit.sh,
// which now hits the .json variants directly. Removed ~110 LOC of duplicate
// SQL + Tailwind <table> markup.

import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { writeHeapSnapshot, heapSnapshotDir } from '../memoryWatch';
import { hostname } from 'node:os';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { moveInvitation } from '../inviteState';
import { hostCommands, hosts, sandboxes, snapshots, templates } from '../db/schema';
import { bauthInvitation, bauthMember, bauthOrganization } from '../auth/schema';
import { auditRaw, audit } from '../audit';
import { sql, eq } from 'drizzle-orm';
import { metadataWithPresence, templatePresenceOf } from '../hostTemplatePresence';
// Subpath, not the 'drizzle-orm' root: the root only reaches getTableColumns via
// `export * from './utils.js'`, and bun cannot resolve that star chain in a test
// file that mock.module()s a sibling — admin.invites/purge-storage both died on
// "Export named 'getTableColumns' not found". './utils' is a declared export.
import { getTableColumns } from 'drizzle-orm/utils';
import { ulid } from 'ulid';
import { z } from 'zod';
import type { AuthCtx } from '../auth';
import { captureStatefulTemplate, snapshotDropNames } from '../seedBaker';
import { cachedOpLatencySeries } from '../adminMetrics';
import { isPublicRegion, listRegions, publicRegionForDatacenter, regionKeys, bucketForRegion } from '../regions';
import { replicateTemplate } from '../templateResidency';
import { PT_HOME_REGION, PT_REGION } from '../cpRegion';
import { fanOut, fanoutPossible, wantsAllRegions } from '../regionFanout';
import { mergeRegionalOverview, pickRegionalOverview } from '../adminRegionOverview';
import { mergeRegionalCapacity, pickRegionalCapacity } from '../adminRegionCapacity';
import { loadCapacityPlans } from '../capacitySampler';
import { allocationHeadroom, rejectionSummary } from '../adminCapacity';
import { hostHealthGate, ramAllocRatioFor, ramAllocRatioSql, cpuAllocRatio } from '../scheduler';
import { cellRuntimeEnabled, effectiveConfig, isSecretKey, redactConfigValue, setConfig, resetConfig, patchOrgOverride, volLimitsDetail, orgGrantedRegions, orgGrantedPools, orgPoolLimits, cfgBool, cfgNumber, cfgJson, cfgString, meteringSource, K, REGISTRY, isOperatorKey, isBillingPolicyKey, setBillingMode } from '../config';
import { meteringSourceStatus } from '../openmeter/meteringSource';
import { WIRED_METERS } from '../openmeter/contract';
import { usageExportDiagnostics } from '../openmeter/runtime';
import { createInvite, sendInviteEmail } from '../invites';
import { appBaseUrl } from '../email/client';
import { applyCreditAdjustment, getAccount, getLedger, grantLegacyTrialCredits } from '../credits';
import { billingEnforcedFor } from '../billingGate';
import { usageWindow, usageSeries, usageMicros } from '../usageSource';
import { inferencePnl } from './adminInference';
import { rollupCoverage } from '../adminRollups';
import { reconcileWallets, reconcileAccruals, reconcilePayments, cashLedgerRows,
         fetchProviderCashTxns, reconcileSegments, COMPARED_KINDS } from '../billingReconcile';
import { invalidateOrgSuspension } from '../orgSuspension';
import { forgetCreditGate } from '../creditGateCache';
import { cutoverBlockers, performCutover, verifyCutover, cutoverActor } from '../billingCutover';
import { cachedAnalytics } from '../analyticsCache';
import { adminReadDb } from '../adminReadDb';
import { topOrgsQuery } from '../topOrgsQuery';
import { scanOrphanBackups, listOrphanBackups, reapOrphanBackups, adoptOrphanBackup, ORPHAN_RETENTION_DAYS } from '../orphanBackups';
import { reapArchiveTarballs } from '../archiveTarballReap';
import { reapArchivedBackups } from '../storageReclaim';
import { ARCHIVE_MEM_RESTORE_MAX_AGE_DAYS, dropArchivedMemory, restoreDroppedArchiveMemory } from '../archiveMemoryDrop';
import { REAPERS as LEAK_REAPERS, MODE_KEY as LEAK_MODE_KEY, reapMode, type LeakReaper } from '../storageLeakReap';
import { proveBackupObject } from '../s3';
import { GENERAL_POOL, POOL_NAME_MSG, POOL_NAME_RE } from '../hostPools';
import { hostGpus } from '../gpuModels';
import { adminUserAgentsRoute } from './adminUserAgents';
import { adminDeletionDiagnosticsRoute } from './adminDeletionDiagnostics';
import { dbWaitMetrics } from './adminDbWaitMetrics';
import { adminGrowthRoute } from './adminGrowth';
import { adminRunnersRoute } from './adminRunners';
import { adminBrowsersRoute } from './adminBrowsers';
import { sandboxEventRows } from '../sandboxTimeline';
import { setOrgPlatformKey } from '../orgMetadata';
import { telemetryStatus } from '../telemetry/store';

// Billing is three operator knobs (billing.mode, flags.tier_auto_upgrade,
// billing.trial_credit_usd) plus the egress, template build and snapshot
// prices (pricing.egress_gib_micros, pricing.template_build_minute_micros,
// pricing.snapshot_gib_hour_micros). Everything else billing-shaped is either a code
// constant or a row that billing.mode owns, and is refused here by name rather
// than failing as "unknown key" so the caller learns where it went.
function notOperatorKey(key: string): string {
  if (isBillingPolicyKey(key)) return `${key} is a billing constant set in code (apps/api/src/config.ts BILLING_POLICY), not a runtime setting`;
  if (REGISTRY[key]?.description.startsWith('Retired')) return `${key} is retired: ${REGISTRY[key].description}`;
  if (REGISTRY[key]) return `${key} is owned by code and cannot be set directly${key === K.BILLING_ENFORCED || key === K.BILLING_WRITE_MODE ? `; use ${K.BILLING_MODE}` : ''}`;
  return `unknown config key: ${key}`;
}

// The event types of the egress, template build, snapshot and inference
// meters: priced at the rate each settlement stamped, so the P&L sums them as
// they are. Inference was missing: its revenue never reached the P&L.
const meterEventTypes = () => sql.raw(`'sandbox.egress','sandbox.residential_proxy','template.build','sandbox.snapshot','inference.tokens'`);

// How long an admin analytics aggregate stays servable. These endpoints read
// billing_events (999 MB on prod, 72% of the database) and audit_events, and
// their callers are polling dashboards — a finance figure that is up to a minute
// old is correct for every decision anyone makes from this panel, and the
// alternative is recomputing a multi-hundred-thousand-row aggregate per poll.
const ANALYTICS_TTL_MS = 60_000;
// Display-only fleet counts/history may lag by ten seconds. Live host health,
// placement limits and regional authentication are always evaluated per request.
const CAPACITY_HISTORY_TTL_MS = 60_000;
/** Past the TTL, serve the last value and refresh in the background for this long (analyticsCache.ts). */
const CAPACITY_HISTORY_STALE_MS = 30 * 60_000;
/** top-orgs.json, the admin panel's orgs · activity table (topOrgsQuery.ts). */
const TOP_ORGS_TTL_MS = 5 * 60_000;
/** capacity-plan.json: fresh for a minute, served stale up to 15 min while it refreshes. */
const CAPACITY_PLAN_TTL_MS = 60_000;
const CAPACITY_PLAN_STALE_MS = 15 * 60_000;
const TOP_ORGS_STALE_MS = 60 * 60_000;

/**
 * Keep this process's top-orgs answer warm. Its cold read is ~5 s on prod
 * (2026-11-09: the archived count walks ~69k index entries, each a heap visit
 * on a hot table), so the first viewer after a deploy or an idle hour waited for
 * it. Once 90 s after start, then every 50 minutes: inside the stale window, so
 * every viewer gets an answer at once while cachedAnalytics refreshes behind it.
 * Same key and read as the route below, so they share one cache entry.
 */
export function startAdminWarmers(): void {
  const warm = () => {
    void cachedAnalytics('admin:top-orgs', TOP_ORGS_TTL_MS, () => adminReadDb().execute(topOrgsQuery()), { staleMs: TOP_ORGS_STALE_MS })
      .catch((e: any) => console.warn(`[admin] top-orgs warm failed: ${e?.message ?? e}`));
  };
  setTimeout(warm, 90_000).unref?.();
  setInterval(warm, 50 * 60_000).unref?.();
}
/** profitability.json: fresh for a minute, served stale up to 15 min while it refreshes. */
const PROFITABILITY_TTL_MS = 60_000;
const PROFITABILITY_STALE_MS = 15 * 60_000;
/** topology.json's per-template usage counts: fresh for 30 s, served stale up to 30 min while it refreshes. */
const TOPOLOGY_TEMPLATES_TTL_MS = 30_000;
const TOPOLOGY_TEMPLATES_STALE_MS = 30 * 60_000;

/**
 * The templates tab's rows (topology.json): every ready or building template
 * with how many live sandboxes use it, how many ever did, and when the last
 * one was created. `total_sbx` counts soft-deleted sandboxes too ("0.8.44 had
 * 5618 sandboxes ever but 0 today" is the deprecation signal).
 *
 * `live_sbx` is ONE grouped read over the live set, not a subquery per
 * template. Prod 2026-11-09 (1,413 templates, 289,745 sandboxes): as a
 * correlated subquery it was a BitmapAnd per template, 82k of the query's
 * 106k buffer touches, and cold it took 14.5-17.9 s; this form touches 24k
 * buffers (5.1 s cold, 355 ms warm). The two per-template subqueries left
 * are index-only (sbx_template_id_idx, sandboxes_template_created_pool_idx).
 * Prod read-only comparison of the two forms on the same snapshot: 0 rows
 * differ.
 */
export function topologyTemplatesQuery() {
  return sql`
    WITH live AS (
      SELECT template_id, count(*)::int AS live_sbx
        FROM sandboxes
       WHERE deleted_at IS NULL
         AND state IN ('running','provisioning','stopped','paused')
       GROUP BY template_id
    )
    SELECT t.id, t.org_id, t.name, t.version, t.region, t.state, t.host_id, t.image,
           t.rootfs_path, t.manifest_s3_key, t.manifest_sha256,
           t.chunk_size, t.total_size_bytes, t.chunk_count, t.created_at,
           COALESCE(l.live_sbx, 0) AS live_sbx,
           (SELECT count(*)::int FROM sandboxes s WHERE s.template_id = t.id) AS total_sbx,
           (SELECT max(s.created_at) FROM sandboxes s WHERE s.template_id = t.id) AS last_used_at
      FROM templates t
      LEFT JOIN live l ON l.template_id = t.id
     WHERE t.state IN ('ready','building')
     ORDER BY (t.org_id IS NULL) DESC, t.name, t.created_at DESC`;
}

/**
 * The host metadata the templates tab reads, and nothing else
 * (admin-app.tsx: templatePresenceByHost and TopologyView). A presence entry
 * counts only when it has a rootfs, so the others are dropped, and so is every
 * other metadata key. Prod 2026-11-09: hosts.metadata was 804 kB of the 1.85 MB
 * response (templatePresence 771 kB, 7 hosts × 245-1,286 entries, 788 with a
 * rootfs). Field names are unchanged, so a panel bundle that is still open
 * across this deploy reads the same answers from it.
 */
export function topologyHostMetadata(metadata: unknown): { templatePresence: Record<string, unknown> | null; warmedTemplates: unknown[] } {
  const m = metadata && typeof metadata === 'object' ? metadata as Record<string, any> : {};
  const tp = m.templatePresence && typeof m.templatePresence === 'object' ? m.templatePresence as Record<string, any> : null;
  return {
    templatePresence: tp ? {
      templates: Array.isArray(tp.templates)
        ? tp.templates.filter((e: any) => e && e.hasRootfs === true).map((e: any) => ({ name: e.name, hasRootfs: true }))
        : [],
      kernelPresent: tp.kernelPresent ?? null,
      casChunksBytes: tp.casChunksBytes ?? null,
      casChunksCount: tp.casChunksCount ?? null,
    } : null,
    warmedTemplates: Array.isArray(m.warmedTemplates) ? m.warmedTemplates : [],
  };
}

// Upper bound on rows a pagination total is allowed to touch.
//
// Every .json list endpoint here paired its page query with an exact
// `count(*) … WHERE <same filters>`. On audit_events (222k rows) that count is
// the expensive half of the request, and the dashboard polled it every 5
// seconds — 720 requests an hour per open tab. Nobody paginates past a few
// hundred rows, so the exact total beyond the cap is decoration.
export const COUNT_CAP = 10_000;

// Sandbox columns for the LIST endpoints — every column except env_vars.
//
// Both list endpoints were `SELECT *`. Measured on prod (2026-08-14 21:0xZ), the
// 200-row overview window serialises to 3218 kB of which env_vars is 2791 kB:
// 86.7% of the payload is a column the dashboard never renders — "envVars"
// appears ZERO times in admin-app.tsx. Restricting the window to this list on
// the same data takes it 3,318,884 -> 434,309 bytes, 7.6x. (The two totals
// differ slightly because prod moves between queries.)
//
// That 87% is what paged the user. The CP's GC sawtooth is normally 0.25 GB ->
// ~1.8 GB on a ~30-minute period — measured 16:10-18:30, BEFORE any of this:
// peaks 1.50/1.72/1.80/1.81 GB, full collapses at 16:51, 17:18, 17:51, 18:18,
// 18:48. Nothing leaks; JSC sizes its GC trigger off the JS object heap, which
// stays at 0.05-0.08 GB while `external` carries the GB. An admin tab opened at
// 18:40 polling overview.json every 3000 ms (admin-app.tsx:4702) added 20 x
// 3.2 MB = ~64 MB/min to that SAME sawtooth, and ~30 minutes of it carried the
// peak from ~1.8 GB through the 3.00 GB handover line: handovers at 19:12:09
// (3.03 GB), 19:36:40 (3.12 GB), 20:02:11 (3.00 GB), each one a page. The tab
// closed at 20:14:23 and the handovers stopped dead — peaks fell straight back
// to 1.51/1.78/1.82 GB with no deploy.
//
// So the defect is not a leak, it is the margin: only ~1.2 GB sat between a
// normal peak and the alarm line, and ONE browser tab was enough to spend it.
// This restores ~1.7 GB of that margin per cycle. It also stops shipping every
// tenant's secrets, cross-org, into an operator's browser 20 times a minute.
//
// The same handler already drops templates.build_logs for exactly this reason
// (~60 KiB, see below); nobody carried the reasoning across to the 2.8 MB column.
//
// Derived from the drizzle schema, NOT hand-listed: a hand-listed set silently
// drops every column added afterwards, and the panel would lose fields with
// nothing failing. env_vars is the single named exclusion. Operators who need a
// sandbox's env read it from the per-sandbox routes, which are not polled.
//
// Kept a plain string and wrapped in sql.raw() at the two call sites rather than
// here: module scope must not need helpers beyond those an importer's mock is
// obliged to provide, and admin.invites.test.ts whole-module-replaces
// 'drizzle-orm' with a `sql` that has no .raw.
const SANDBOX_LIST_COLS = Object.values(getTableColumns(sandboxes))
  .map((c) => c.name)
  .filter((n) => n !== 'env_vars')
  .join(', ');

// host_commands columns for the LIST endpoints — every column except the two
// jsonb blobs, payload and result.
//
// #665 (above) closed sandboxes.env_vars and stopped there. The SAME secrets
// ride a second column on the SAME page: payload is the argv the CP hands the
// host-agent, and for op='sandbox.create' that argv IS the tenant's env. The
// create command carries the whole env map verbatim.
//
// Measured on prod over the last 5000 host_commands rows (2026-08-14 23:30Z,
// covering 27.4 h): 253 rows carry an envVars object and ALL 253 are
// sandbox.create — 100% of creates, 5.1% of all commands, averaging 13,625
// bytes and reaching 33,721.
//
// The exposure is NOT the 5.1%, and it is not "intermittent" either. Replaying
// every 50-row window (what overview.json serves) across those 5000 rows:
// 3314 of 4951 windows — 66.9% — hold at least one envVars payload, up to 45
// at once, up to 812,904 bytes of tenant env in one response. A 50-row window
// spans ~16.4 minutes of fleet traffic and creates arrive faster than that, so
// the window is leaky most of the time and self-heals only during a lull.
// Point-sampling the current 50 rows is what makes it look rare: two observers
// an hour apart measured 1/50 and 0/50, and neither number is the exposure.
//
// The keys are live credentials, ours and the tenants': KORTIX_TOKEN,
// KORTIX_CLI_TOKEN, KORTIX_SANDBOX_TOKEN (238 rows each, 42-43 byte values),
// KORTIX_LLM_API_KEY (130), plus 77 distinct customer-owned third-party secret
// names — AWS_SECRET_ACCESS_KEY, VERCEL_TOKEN, GITHUB_WEBHOOK_SECRET,
// RESEND_API_KEY, DOTENV_PRIVATE_KEY_PROD among them.
//
// `result` goes with it, for the same reason and on the same evidence: for
// template.build_from_context it carries buildLogs (33 of the 5000 rows, up to
// 31,494 bytes), which is precisely where an echoed secret lands.
//
// DROPPED rather than redacted because the dashboard never renders either one:
// `payload`, and `result` as a row field, appear ZERO times in
// apps/web/app/admin/admin-app.tsx. CommandsTab draws time/op/compute/host/
// status/error, and its build-progress column comes from the templates JOIN,
// not from payload. The JOIN predicate still reads payload->>'templateId' — in
// SQL, where it belongs; only the projection changes.
//
// Three endpoints served this table with `SELECT *`/`SELECT c.*`, all three
// polled by an open admin tab: overview.json (3000 ms), commands.json
// (5000 ms), stuck.json (15000 ms).
//
// CAVEAT for whoever adds the next column — this and SANDBOX_LIST_COLS both
// name columns explicitly, so these endpoints now HARD-FAIL ("column does not
// exist") on schema.ts-vs-DB drift, where SELECT * silently tolerated it. That
// is bounded but real: deploy-bundle.sh migrates before the cp-swap, and
// db-migrations.yml reds a PR that edits schema.ts without a migration. Add
// the column to schema.ts and its migration in the SAME PR and the panel never
// notices; ship them apart and it 500s until the migration lands.
const HOST_COMMAND_COLS = Object.values(getTableColumns(hostCommands))
  .map((c) => c.name)
  .filter((n) => n !== 'payload' && n !== 'result');
const HOST_COMMAND_LIST_COLS   = HOST_COMMAND_COLS.join(', ');
const HOST_COMMAND_LIST_COLS_C = HOST_COMMAND_COLS.map((n) => `c.${n}`).join(', ');

// templates.build_spec is NOT served by the list endpoints; its stored size is.
//
// Measured on prod (2026-10-26): overview.json had grown to 4.88 MB, 3.51 MB of
// it the 50-row templates list, and answered in 2.5-10 s while the panel polls
// it every 5000 ms. Nearly all of it was build_spec: image-builder templates
// that inline copied files into their steps carry ~790 KB of spec each.
// `buildSpec` appears ZERO times in apps/web/app/admin/admin-app.tsx — the
// panel never rendered a byte of it.
//
// pg_column_size() is the stored (possibly compressed, TOASTed) size and is
// read from the TOAST pointer, so the summary costs no detoast; a step count
// would have to decompress every spec on every poll, which is the work this
// removes. An operator who needs the full spec reads
// GET /internal/admin/templates/:id/build-spec.json, which is not polled.
//
// Kept a plain string and wrapped in sql.raw() at the call sites for the same
// reason as SANDBOX_LIST_COLS.
const TEMPLATE_SPEC_SUMMARY = 'pg_column_size(build_spec) AS build_spec_bytes';

/**
 * One page of rows, plus an EXACT `has_more`.
 *
 * has_more is derived by asking for one row more than the page needs, not from
 * the total. That distinction is the whole point: a capped total cannot answer
 * "is there another page" — folding a saturated count into has_more makes the
 * next button live forever, so a user paging past the cap gets empty pages and
 * a still-enabled control. The over-fetch costs one row and is always right.
 *
 * `rowsQuery` must carry its own ORDER BY and must NOT carry LIMIT/OFFSET.
 */
export async function pageRows(rowsQuery: any, limit: number, offset: number): Promise<{ rows: any[]; hasMore: boolean }> {
  const got = (await db.execute(sql`${rowsQuery} LIMIT ${limit + 1} OFFSET ${offset}`)) as any[];
  const hasMore = got.length > limit;
  return { rows: hasMore ? got.slice(0, limit) : got, hasMore };
}

/**
 * Pagination total — bounded, or declined.
 *
 * `LIMIT cap` only bounds work when the predicate MATCHES often enough to reach
 * it. A selective filter never trips the limit, so the server scans the whole
 * table to find the few rows that match and the cap buys nothing. These search
 * filters are `lower(col) LIKE '%q%'` — a leading wildcard that the current
 * B-tree indexes cannot serve — so a filtered count scans the table it counts.
 * Filtered requests therefore run no count at all.
 *
 * `total` IS NEVER NULL ON THE WIRE, and that is a deploy-safety requirement
 * rather than a style choice. The admin panel ships on a different pipeline
 * from this API (Vercel vs deploy-cp.yml), and a tab left open across a control
 * plane roll keeps running the OLD bundle against the NEW API. That bundle
 * renders `total.toLocaleString()` guarded only by `total === 0`, and apps/web
 * has no error boundary of any kind — no error.tsx, no global-error.tsx, no
 * componentDidCatch. A single null would therefore throw during render and
 * Next's root handler would replace the whole document: typing one character
 * into the audit search box would white-screen the panel until a manual reload.
 *
 * So a declined count reports `atLeast` — what THIS page proves exists — with
 * `exact:false`. The old bundle renders an understated but harmless "of 50",
 * and its next button is driven by has_more, so an understated total cannot
 * strand it. The new bundle renders "50+" and suppresses the page count.
 */
export async function boundedCount(countable: any | null, atLeast: number, opts: { table?: string } = {}): Promise<{ total: number; exact: boolean }> {
  if (!countable) return { total: atLeast, exact: false };
  // A LIMITED COUNT IS NOT CHEAP ON A HOT TABLE. Counting 10,001 rows of
  // host_commands took 11.7 s on prod (2026-11-09): an index-only scan, but the
  // table is updated constantly, so every entry was a random heap fetch. When the
  // planner's estimate for the table is far past the cap, the answer is "more
  // than COUNT_CAP" without reading a row. 5× keeps a stale estimate from
  // claiming that for a table that really holds fewer.
  if (opts.table) {
    const [e] = (await db.execute(sql`SELECT reltuples::float8 AS n FROM pg_class WHERE oid = to_regclass(${opts.table})`)) as any[];
    if (Number(e?.n ?? -1) > COUNT_CAP * 5) return { total: COUNT_CAP, exact: false };
  }
  const r = await db.execute(sql`SELECT count(*)::int AS count FROM (${countable} LIMIT ${COUNT_CAP + 1}) t`);
  const n = Number((r as any[])[0]?.count ?? 0);
  return n > COUNT_CAP ? { total: COUNT_CAP, exact: false } : { total: n, exact: true };
}

// db.execute(sql`SELECT *`) returns rows with raw snake_case column names. The
// React panel expects camelCase (matches drizzle's .select() shape). camelize
// any rows that came from raw execute() before we json() them.
function toCamel(s: string): string { return s.replace(/_([a-z])/g, (_, c) => c.toUpperCase()); }
function camelize<T extends Record<string, any>>(row: T): any {
  const out: any = {};
  for (const k of Object.keys(row)) out[toCamel(k)] = row[k];
  return out;
}
function camelizeAll(rows: any[]): any[] { return rows.map(camelize); }

// Render the FIRST zod issue as "field: message" — same shape server.ts's global
// onError produces. Zod's bare message for an absent required field is just
// "required", which tells an operator nothing about WHICH field is missing.
function zodMessage(e: any): string {
  const first = e?.issues?.[0];
  if (!first) return e?.message ?? 'invalid body';
  const field = Array.isArray(first.path) && first.path.length ? first.path.join('.') : '';
  return field ? `${field}: ${first.message}` : String(first.message);
}

// Business-key charset for admin credit adjustments (POST /orgs/:id/credits) —
// restricted so it stays greppable in the ledger. Shared between the body
// field (validated by zod at the route) and the `Idempotency-Key` header
// (which zod never sees, since headers aren't part of the parsed body).
type RedundantCopyReaper = (o: { dryRun: boolean; limit?: number }) => Promise<{
  gate: { ok: true } | { ok: false; reason: string };
  candidates: number; deleted: number; bytes: number; skipped: number; unresolved: number; failed: number;
}>;

/** Shared body of the two redundant-copy reap routes: admin only, dryRun defaults TRUE, audited. */
async function reapRoute(c: any, kind: 'archive_tarballs' | 'archived_backups', reap: RedundantCopyReaper) {
  const auth = c.get('auth');
  if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
  const Body = z.object({ dryRun: z.boolean().default(true), limit: z.number().int().positive().max(1000).optional() });
  let body: z.infer<typeof Body>;
  try { body = Body.parse(await c.req.json().catch(() => ({}))); }
  catch (e: any) { return c.json({ error: e?.message ?? 'invalid body' }, 400); }
  let res: Awaited<ReturnType<RedundantCopyReaper>>;
  try { res = await reap(body); }
  catch (e: any) { return c.json({ error: e?.message ?? 'reap failed' }, 503); }
  await auditRaw({
    orgId: null, apiKeyId: auth?.apiKeyId ?? null,
    action: `admin.${kind}_reaped`, resourceType: 'sandbox', resourceId: null,
    actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
    metadata: { dry_run: body.dryRun, ...res },
  }, { sync: true });
  return c.json({ dry_run: body.dryRun, ...res, tib: +(res.bytes / 1024 ** 4).toFixed(3) });
}

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9:_.\-]{1,200}$/;

// One heap walk at a time per colour: two concurrent walks double an
// event-loop pause that is already the expensive part of this endpoint.
let heapSnapshotInFlight = false;
let cpuProfileInFlight = false;

type ProfileFrame = { name?: string; sourceURL?: string; line?: number };
type ProfileTraces = { traces?: Array<{ frames?: ProfileFrame[] }> };

/** JSC's raw traces (one per sample, leaf frame first) ranked three ways:
 *  `self` by leaf frame, `ours` by the innermost frame in this repository's
 *  source (what our code was doing, whatever it had called into), `stacks` by
 *  the innermost six frames. The raw form is megabytes for a 30 s window. */
export function summarizeCpuProfile(raw: unknown, top = 40) {
  const traces = (raw as ProfileTraces)?.traces ?? [];
  const where = (f: ProfileFrame) => {
    const url = f.sourceURL ?? '';
    const i = url.lastIndexOf('/src/');
    const file = url ? (i >= 0 ? url.slice(i + 1) : url.split('/').slice(-2).join('/')) : 'native';
    return `${f.name || '(anonymous)'} ${file}${url && f.line != null && f.line < 4294967295 ? `:${f.line}` : ''}`;
  };
  const self = new Map<string, number>(), ours = new Map<string, number>(), stacks = new Map<string, number>();
  const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
  for (const t of traces) {
    const frames = t.frames ?? [];
    if (!frames.length) { bump(self, '(idle)'); continue; }
    bump(self, where(frames[0]));
    const own = frames.find((f) => (f.sourceURL ?? '').includes('/src/') && !(f.sourceURL ?? '').includes('node_modules'));
    bump(ours, own ? where(own) : '(no frame of ours)');
    bump(stacks, frames.slice(0, 6).map(where).join(' < '));
  }
  const rank = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1]).slice(0, top).map(([frame, samples]) => ({ samples, frame }));
  return { samples: traces.length, self: rank(self), ours: rank(ours), stacks: rank(stacks) };
}

export const adminRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  // ── JSON endpoints — what the React panel consumes ─────────────────────────

  .route('/', adminUserAgentsRoute)
  .route('/', adminDeletionDiagnosticsRoute)
  .route('/', adminGrowthRoute)
  .route('/', adminRunnersRoute)
  .route('/', adminBrowsersRoute)

  // metadata.templatePresence as before, wherever the host's last presence beat put it (hostTemplatePresence.ts).
  .get('/hosts.json', async (c) => c.json((await db.select().from(hosts).orderBy(hosts.region, hosts.zone))
    .map(({ templatePresence, ...h }) => ({ ...h, metadata: metadataWithPresence(h.metadata, templatePresence) }))))

  // POST /internal/admin/heap-snapshot — take one NOW, on this colour.
  //
  // WHY THIS EXISTS. memoryWatch takes a snapshot on its own thresholds, and on
  // 2026-09-23 those thresholds were wrong for the leak prod actually had: the
  // gate reads external bytes, external sat at roughly half of RSS, and the
  // process handed itself over ~62 times a day without ever writing one. The
  // only way to get a snapshot off a live control plane was to change a
  // constant and ship it through three lanes. That is too long a loop for a
  // question an operator can ask in one request, so this endpoint is the loop.
  //
  // COST, stated because the caller is paying it: generateHeapSnapshot walks
  // the whole heap and BLOCKS the event loop while it does. On a 3.5 GB process
  // that is seconds, not milliseconds — every in-flight request on this colour
  // waits. One at a time (the flag below), and never on a schedule: that is
  // what the memoryWatch trigger is for.
  //
  // It lands in HEAP_SNAPSHOT_DIR under the same retention as the automatic
  // ones, so this cannot fill the disk: writeHeapSnapshot prunes to
  // HEAP_SNAPSHOT_KEEP. Analyse with `bun scripts/heap-holders.ts <path>`.
  .post('/heap-snapshot', async (c) => {
    if (heapSnapshotInFlight) {
      return c.json({ error: 'a heap snapshot is already being written on this colour', code: 'conflict' }, 409);
    }
    heapSnapshotInFlight = true;
    const t0 = performance.now();
    try {
      const dir = heapSnapshotDir();
      const path = await writeHeapSnapshot(dir);
      const ms = Math.round(performance.now() - t0);
      // Audited on BOTH outcomes, and deliberately not only the success: this
      // call blocks the event loop of a serving control plane for seconds, so
      // "who paused prod at 16:46, and did they get anything for it" has to be
      // answerable afterwards. A failed walk costs the same pause as a good one.
      await audit(c, 'cp.heap_snapshot', {
        resourceType: 'process', resourceId: hostname(),
        metadata: { dir, ms, written: path !== null },
      });
      if (!path) return c.json({ error: 'the runtime did not produce a heap snapshot', dir, ms }, 503);
      return c.json({ path, ms, analyse: `bun scripts/heap-holders.ts ${path}` });
    } finally {
      heapSnapshotInFlight = false;
    }
  })

  // Trigger a warm-capture for a capture='stateful' template (boot → wait for
  // captureCondition → snapshot the running VM). Synchronous: returns once the
  // snapshot lands (or fails). Optional ?host=<id> pins the build host (a
  // stateful snapshot is host-local; the spawn restore must land on the same
  // host until cross-host CAS for stateful snapshots ships). See
  // docs/stateful-templates.md.
  .post('/templates/:id/capture', async (c) => {
    const id = c.req.param('id');
    const host = c.req.query('host') || undefined;
    // The build is multi-minute (boot → captureCondition → snapshot) and a 30s
    // edge-proxy timeout makes a synchronous response unreliable, so fire in the
    // background and return 202 immediately. Observe completion via the build
    // host's metadata.snapshotTemplates (name `stateful-<id>`) or CP logs.
    // Once it lands, the template's burst captures on that host are dropped and
    // baked again from the current code (seedBaker.ts dropBurstCapturesOn): each
    // is its own image, which this capture does not refresh.
    void captureStatefulTemplate(id, host, { dropBurstCaptures: true }).then(
      (ok) => console.log(`[stateful-capture] ${id}: ${ok ? 'snapshot built' : 'failed / not eligible'}`),
      (e: any) => console.warn(`[stateful-capture] ${id}: ${e?.message ?? e}`),
    );
    await audit(c, 'template.capture_requested', { resourceType: 'template', resourceId: id,
      metadata: { snapshot: `stateful-${id}` } });
    return c.json({ template_id: id, snapshot_name: `stateful-${id}`, status: 'capture started — poll host metadata.snapshotTemplates' }, 202);
  })

  // Pagination shape across the admin list endpoints:
  //   ?limit=N (default 50, max 500)  ?offset=N (default 0)
  // Response: { rows: [...], total, offset, limit, has_more }
  // Search via ?q=<substring> on the obvious string columns.
  .get('/sandboxes.json', async (c) => {
    const includePool = c.req.query('include_pool') === 'true';
    const q = (c.req.query('q') ?? '').trim().toLowerCase();
    const stateFilter = c.req.query('state');
    const limit  = Math.min(Math.max(parseInt(c.req.query('limit')  ?? '50'), 1), 500);
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0'), 0);
    // Build the WHERE in one place so total/rows agree.
    const filters = sql`
       deleted_at IS NULL
       ${includePool ? sql`` : sql`AND org_id != 'org_pool_warm_internal'`}
       ${stateFilter ? sql`AND state = ${stateFilter}` : sql``}
       ${q ? sql`AND (lower(id) LIKE ${'%' + q + '%'} OR lower(coalesce(template_id, '')) LIKE ${'%' + q + '%'} OR lower(coalesce(internal_ip, '')) LIKE ${'%' + q + '%'} OR lower(coalesce(org_id, '')) LIKE ${'%' + q + '%'})` : sql``}`;
    // `id` tiebreaks for the same reason as audit.json — see the note there.
    const { rows, hasMore } = await pageRows(
      sql`SELECT ${sql.raw(SANDBOX_LIST_COLS)} FROM sandboxes WHERE ${filters} ORDER BY created_at DESC, id DESC`, limit, offset);
    // The total is bounded like every other admin list (boundedCount). It was an
    // exact count of every live sandbox: prod 2026-11-09, 70,701 rows, 838 ms
    // warm and 2.4-7.5 s on a first load, against 41 ms for the page itself.
    // Unfiltered, the live-set partial index's estimate answers "10,000+" without
    // reading a row (its reltuples tracks deleted_at IS NULL, unlike the table's,
    // which counts ~4x more with the deleted rows); a state filter counts up to
    // the cap; a text search declines, as in templates.json and audit.json.
    const { total, exact } = await boundedCount(
      q ? null : sql`SELECT 1 FROM sandboxes WHERE ${filters}`,
      offset + rows.length + (hasMore ? 1 : 0),
      stateFilter ? {} : { table: 'sandboxes_org_live_count_idx' },
    );
    return c.json({ rows: camelizeAll(rows), total, total_exact: exact, offset, limit, has_more: hasMore });
  })

  .get('/templates.json', async (c) => {
    const limit  = Math.min(Math.max(parseInt(c.req.query('limit')  ?? '50'), 1), 500);
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0'), 0);
    const q = (c.req.query('q') ?? '').trim().toLowerCase();
    const filters = sql`true ${q ? sql`AND (lower(name) LIKE ${'%' + q + '%'} OR lower(coalesce(image,'')) LIKE ${'%' + q + '%'})` : sql``}`;
    // Excludes build_logs and build_spec (see TEMPLATE_SPEC_SUMMARY).
    const { rows, hasMore } = await pageRows(
      sql`SELECT id, org_id, name, version, region, kernel_path, rootfs_path,
                 default_cpu, default_ram_mb, default_disk_gb, state, content_hash,
                 image, entrypoint, ready_cmd, ${sql.raw(TEMPLATE_SPEC_SUMMARY)}, created_at
            FROM templates WHERE ${filters} ORDER BY created_at DESC, id DESC`, limit, offset);
    const { total, exact } = await boundedCount(
      q ? null : sql`SELECT 1 FROM templates`,
      offset + rows.length + (hasMore ? 1 : 0),
    );
    return c.json({ rows: camelizeAll(rows), total, total_exact: exact, offset, limit, has_more: hasMore });
  })

  // One template's full build_spec — the list endpoints serve only its size.
  .get('/templates/:id/build-spec.json', async (c) => {
    const id = c.req.param('id');
    const [row] = await db.execute(sql`SELECT id, build_spec FROM templates WHERE id = ${id}`) as any[];
    if (!row) return c.json({ error: 'template not found' }, 404);
    return c.json({ id: row.id, buildSpec: row.build_spec ?? null });
  })

  .get('/audit.json', async (c) => {
    const limit  = Math.min(Math.max(parseInt(c.req.query('limit')  ?? '50'), 1), 500);
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0'), 0);
    const q = (c.req.query('q') ?? '').trim().toLowerCase();
    const filters = sql`true ${q ? sql`AND (lower(action) LIKE ${'%' + q + '%'} OR lower(coalesce(resource_id,'')) LIKE ${'%' + q + '%'} OR lower(coalesce(org_id,'')) LIKE ${'%' + q + '%'} OR lower(coalesce(ip,'')) LIKE ${'%' + q + '%'})` : sql``}`;
    // `id` breaks ties. ORDER BY created_at alone is not a TOTAL order, and
    // LIMIT/OFFSET pagination over a non-total order is not stable: rows that
    // share a timestamp may land on either side of a page boundary from one
    // query to the next, so a walk both duplicates and SKIPS rows. Measured on
    // a 227k-row audit table at ~4.9 rows per distinct timestamp: 52 duplicates
    // in a 42k-row walk, and by implication 52 rows never shown at all. In an
    // audit log that is a forensic record silently losing entries.
    const { rows, hasMore } = await pageRows(
      sql`SELECT * FROM audit_events WHERE ${filters} ORDER BY created_at DESC, id DESC`, limit, offset);
    const { total, exact } = await boundedCount(
      q ? null : sql`SELECT 1 FROM audit_events`,
      offset + rows.length + (hasMore ? 1 : 0),
      { table: 'audit_events' },
    );
    return c.json({ rows: camelizeAll(rows), total, total_exact: exact, offset, limit, has_more: hasMore });
  })

  // GET /internal/admin/cpu-profile?ms=&interval_us= — what is burning THIS
  // colour's JS thread right now. JavaScriptCore's sampling profiler runs over
  // the whole thread while the request sleeps for `ms` (1-30 s), so every
  // request, sweep and timer in that window is sampled. perf cannot answer
  // this: on prod 2026-10-30 the main thread sat at 99.9% CPU with 84% of its
  // samples in anonymous JIT code, and the create transaction's round trips
  // queued behind it (in-transaction phase p90s 80-180 ms against a 14 ms
  // database round trip). Unlike /heap-snapshot it does not stop the loop;
  // the sampler costs a few percent while it runs. One at a time.
  .get('/cpu-profile', async (c) => {
    if (cpuProfileInFlight) {
      return c.json({ error: 'a CPU profile is already running on this colour', code: 'conflict' }, 409);
    }
    const ms = Math.min(Math.max(parseInt(c.req.query('ms') ?? '5000') || 5000, 1000), 30_000);
    const intervalUs = Math.min(Math.max(parseInt(c.req.query('interval_us') ?? '1000') || 1000, 100), 10_000);
    cpuProfileInFlight = true;
    try {
      const { profile } = await import('bun:jsc');
      const p = await profile(() => Bun.sleep(ms), intervalUs);
      return c.json({ pid: process.pid, ms, interval_us: intervalUs, ...summarizeCpuProfile(p.stackTraces as unknown) });
    } finally {
      cpuProfileInFlight = false;
    }
  })

  // GET /internal/admin/runtime — this colour's Bun and the JavaScriptCore options its environment gave it (BUN_JSC_*,
  // set by the systemd unit, infra/systemd/platinum-control-plane@.service): what a process actually runs with, which
  // `systemctl show` does not say once a node.env override applies (verify/giga/checks_cp_runtime.py).
  // `unit`: the systemd unit the process runs in (its cgroup), e.g. platinum-control-plane@blue.service, or null.
  // `telemetry`: whether this process may read the telemetry store, and if not why (telemetry/store.ts).
  .get('/runtime', (c) => c.json({
    pid: process.pid,
    bun: Bun.version,
    unit: runtimeUnit(),
    jsc: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('BUN_JSC_')).sort(([a], [b]) => a.localeCompare(b))),
    telemetry: telemetryStatus(),
  }))

  // GET /internal/admin/create-timing?org=&since=&limit= — the [create-timing]
  // lines of this colour's recent cold creates, newest first (createTimingLog.ts).
  .get('/create-timing', async (c) => {
    const { recentCreateTimings, CREATE_TIMING_KEEP } = await import('../createTimingLog');
    const limit = parseInt(c.req.query('limit') ?? '500') || 500;
    const rows = recentCreateTimings({ orgId: c.req.query('org') || undefined, since: c.req.query('since') || undefined, limit });
    return c.json({ pid: process.pid, keep: CREATE_TIMING_KEEP, rows });
  })

  // GET /internal/admin/db-wake — this colour's cross-process wake listener and
  // what it sent and heard (dbWake.ts), including the sandbox and command events
  // of flags.sandbox_events_db_wake. Counters only: no key, no payload.
  .get('/db-wake', async (c) => {
    const { dbWakeSnapshot } = await import('../dbWake');
    return c.json({ pid: process.pid, ...dbWakeSnapshot() });
  })

  // GET /internal/admin/snapshot-resolve — whether this colour holds the region
  // lease, whether its follower loop resolves warm snapshots
  // (flags.snapshot_resolve_followers, seedBaker.ts) and how many configs it holds.
  // Counts only: a stateful config carries its template's capture env.
  .get('/snapshot-resolve', async (c) => {
    const [{ snapshotResolveStatus }, { regionLeader }] = await Promise.all([import('../seedBaker'), import('../leader')]);
    return c.json({ pid: process.pid, ...snapshotResolveStatus(regionLeader.isLeader()) });
  })

  .get('/commands.json', async (c) => {
    const limit  = Math.min(Math.max(parseInt(c.req.query('limit')  ?? '50'), 1), 500);
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0'), 0);
    const q = (c.req.query('q') ?? '').trim().toLowerCase();
    const statusFilter = c.req.query('status');   // pending/in_progress/done/failed
    const filters = sql`true
      ${statusFilter ? sql`AND c.status = ${statusFilter}` : sql``}
      ${q ? sql`AND (lower(c.op) LIKE ${'%' + q + '%'} OR lower(coalesce(c.sandbox_id,'')) LIKE ${'%' + q + '%'} OR lower(coalesce(c.host_id,'')) LIKE ${'%' + q + '%'} OR lower(coalesce(c.error_message,'')) LIKE ${'%' + q + '%'})` : sql``}`;
    // Progress for build commands. An `in_progress` row shows elapsed time and
    // nothing else, so a perfectly healthy 6-minute template build is visually
    // IDENTICAL to a wedged one — asked about three of them today, the only way
    // to tell was a hand-written query. The signal already exists, just on the
    // templates row: build_phase and build_last_output_at (what the #217 stall
    // detector watches). Surface it so "working" and "stuck" are distinguishable
    // at a glance: a live build's idle counter sits near zero, a wedged one climbs.
    // LEFT JOIN, so every non-build command is unaffected and both columns are null.
    const { rows, hasMore } = await pageRows(sql`
      SELECT ${sql.raw(HOST_COMMAND_LIST_COLS_C)},
             t.build_phase AS progress_phase,
             CASE WHEN t.build_last_output_at IS NOT NULL
                  THEN round(extract(epoch from now() - t.build_last_output_at))::int
             END AS progress_idle_s
        FROM host_commands c
        LEFT JOIN templates t
          ON c.op LIKE 'template.build%' AND t.id = c.payload->>'templateId'
       WHERE ${filters} ORDER BY c.created_at DESC, c.id DESC`, limit, offset);
    // Any user-supplied predicate ⇒ no count. `status` is an equality and would
    // be cheaper than the LIKE, but "unfiltered only" is a rule that cannot rot
    // as filters are added; a per-predicate exemption list would.
    const { total, exact } = await boundedCount(
      q || statusFilter ? null : sql`SELECT 1 FROM host_commands c`,
      offset + rows.length + (hasMore ? 1 : 0),
      { table: 'host_commands' },
    );
    return c.json({ rows: camelizeAll(rows), total, total_exact: exact, offset, limit, has_more: hasMore });
  })

  .get('/billing.json', async (c) => {
    // Restrict aggregate window to 1 h by default (was 24 h — full-table scan over
    // every billing sample on a long-running cluster). Override with ?hours=24.
    const hours = Math.max(1, Math.min(168, parseInt(c.req.query('hours') ?? '1') || 1));
    // Two fixes vs. the original aggregate, both silent wrong-number bugs:
    //
    //  1. RAM summed size_class='ram_mb' ONLY. That is the LEGACY class — the
    //     sampler has emitted 'ram_gib' since the ram_gib migration, so this
    //     column read 0 for every org. Handle BOTH, normalizing to MB-seconds
    //     exactly like getSandboxUsage: legacy 'ram_mb' rows were stored ÷10
    //     (emitUptimeRow's bigint workaround) so ×10, and 'ram_gib' rows are
    //     GiB-seconds so ×1024.
    //  2. micros_total was SUM(quantity * unit_price_micros) with no storage
    //     divisor. Storage rows hold GiB-SECONDS at a per-GiB-HOUR price, so
    //     every other reader (getOrgUsage, getUserSpendMicros, the finance
    //     series) divides by 3600. Without it this overstates storage revenue
    //     by 3600x the moment flags.bill_storage is on.
    // CACHED + SINGLE-FLIGHT. The dashboard polls this with an open tab, and
    // several admins may hold that tab at once. Recomputing a GROUP BY over a
    // day of billing_events per poll, per tab, is work the product never asked
    // for — see analyticsCache.ts. Keyed on `hours`, its only input.
    // From the hourly rollup (adminRollups.ts): whole hours, the current one
    // included. The raw read took 9.7 s for 24 h on prod (2026-11-08).
    const fromIso = new Date(Math.floor(Date.now() / 3600_000) * 3600_000 - (hours - 1) * 3600_000).toISOString();
    const r = await cachedAnalytics(`admin:billing.json:${hours}`, ANALYTICS_TTL_MS, () => adminReadDb().execute(sql`
      SELECT org_id,
             SUM(CASE WHEN event_type = 'sandbox.uptime' AND size_class = 'cpu'    THEN quantity ELSE 0 END)::bigint AS cpu_seconds,
             SUM(CASE WHEN event_type = 'sandbox.uptime' AND size_class = 'ram_mb'  THEN quantity * 10
                      WHEN event_type = 'sandbox.uptime' AND size_class = 'ram_gib' THEN quantity * 1024
                      ELSE 0 END)::bigint AS ram_mb_seconds,
             SUM(CASE WHEN event_type = 'sandbox.requests' THEN quantity ELSE 0 END)::bigint AS requests,
             SUM(micros)::bigint AS micros_total
        FROM admin_usage_hourly
       WHERE bucket >= ${fromIso}::timestamptz
       GROUP BY org_id ORDER BY micros_total DESC NULLS LAST
    `));
    return c.json(camelizeAll(r as any[]));
  })

  // ── Billing rescue levers ─────────────────────────────────────────────────
  // The ops surface that did not exist: correcting a balance meant hand-written
  // SQL against credit_ledger + credit_accounts (two tables that must move
  // together or the balance stops matching its own ledger), and there was no way
  // to see who a billing_enforced flip would block before flipping it.
  //
  // Authorization, three deep: the /internal/* middleware admits role
  // 'admin' | 'host'; hostConfinement.ts refuses any host credential reaching a
  // path outside its allowlist (nothing here is on it); and each handler below
  // re-asserts role === 'admin' so the guarantee doesn't rest on a middleware
  // two files away staying correct. Money endpoints get the explicit check.

  // GET /internal/admin/orgs/:id/credits — balance, the negative-grace clock,
  // recent ledger, auto-topup state, and whether enforcement is actually live
  // for this org (so "why isn't this customer blocked?" is answerable).
  .get('/orgs/:id/credits', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const orgId = c.req.param('id');
    const [org] = (await db.execute(sql`
      SELECT id, name, COALESCE(metadata->>'internal', '') = 'true' AS internal,
             COALESCE(metadata->>'postpaid', '') = 'true' AS postpaid
        FROM bauth_organization WHERE id = ${orgId} LIMIT 1
    `)) as any[];
    if (!org) return c.json({ error: 'org not found', org_id: orgId }, 404);
    const postpaid = org.postpaid === true;
    const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '50'), 1), 500);
    const [acct, ledger, enforcedForOrg] = await Promise.all([
      getAccount(orgId),
      getLedger(orgId, limit),
      billingEnforcedFor(orgId).catch(() => false),
    ]);
    const graceMinutes = cfgNumber(K.NEGATIVE_GRACE_MINUTES);
    const negSince = acct.negativeSince ? new Date(acct.negativeSince) : null;
    return c.json({
      org: { id: org.id, name: org.name ?? null, internal: org.internal === true, postpaid },
      balance_micros: acct.balanceMicros,
      balance_usd: acct.balanceMicros / 1_000_000,
      negative_since: negSince ? negSince.toISOString() : null,
      negative_for_seconds: negSince ? Math.floor((Date.now() - negSince.getTime()) / 1000) : null,
      // When the reaper would STOP (never delete) this org's running sandboxes.
      // Never, for a postpaid org: its negative balance is money owed.
      grace_minutes: graceMinutes,
      grace_deadline: negSince && !postpaid ? new Date(negSince.getTime() + graceMinutes * 60_000).toISOString() : null,
      enforcement: {
        flag_on: cfgBool(K.BILLING_ENFORCED),
        live_for_org: enforcedForOrg,   // flag AND allowlist scope AND not internal
      },
      auto_topup: {
        enabled: acct.autoTopupEnabled,
        threshold_usd: acct.autoTopupThresholdMicros == null ? null : acct.autoTopupThresholdMicros / 1_000_000,
        amount_usd: acct.autoTopupAmountMicros == null ? null : acct.autoTopupAmountMicros / 1_000_000,
        payment_method_id: acct.autoTopupPaymentMethodId,
        suspended_at: acct.autoTopupSuspendedAt ? new Date(acct.autoTopupSuspendedAt).toISOString() : null,
        suspended_reason: acct.autoTopupSuspendedReason,
      },
      ledger,
      ledger_limit: limit,
    });
  })

  // POST /internal/admin/orgs/:id/credits
  //   header  Idempotency-Key?           (either this or the body field is REQUIRED)
  //   body    { amount_usd: signed non-zero, reason: required, idempotency_key?, description? }
  //
  // Routes through applyCreditAdjustment so the ledger row and the balance move
  // in ONE transaction and a retry (double-click, ops re-run, a proxy replaying
  // the POST) collapses instead of paying twice — but ONLY if the retry replays
  // the same key. This endpoint moves money by hand, so the key cannot be
  // optional: a key used to be minted as `admin:<ulid>` when the caller left it
  // out, which is unique per REQUEST rather than per intended adjustment — a
  // retry after a lost response (500, dropped connection, timeout) would then
  // mint a fresh key and move the balance a second time. Every caller now
  // supplies a key, via whichever of the two is more convenient for it.
  .post('/orgs/:id/credits', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const orgId = c.req.param('id');
    const Body = z.object({
      // Signed. Positive credits (goodwill, a support make-good), negative
      // claws back (a chargeback we ate, a mis-grant). Capped at ±$1M so a
      // fat-fingered exponent can't mint a fortune in one request.
      amount_usd: z.number().finite().refine((v) => v !== 0, 'amount_usd must be non-zero')
        .refine((v) => Math.abs(v) <= 1_000_000, 'amount_usd must be within ±1,000,000'),
      reason: z.string().trim().min(1, 'reason is required').max(500),
      idempotency_key: z.string().trim().regex(IDEMPOTENCY_KEY_RE,
        'idempotency_key may only contain A-Z a-z 0-9 : _ . - (max 200 chars)').optional(),
      description: z.string().trim().min(1).max(500).optional(),
    });
    let body: z.infer<typeof Body>;
    try { body = Body.parse(await c.req.json()); }
    catch (e: any) { return c.json({ error: zodMessage(e), code: 'bad_request' }, 400); }

    // Header takes precedence when both are given — `Idempotency-Key` is the
    // conventional home for this (Stripe et al.); the body field exists for
    // callers where setting a custom header is awkward. Whichever source, it
    // must pass the same charset/length check: the header bypasses zod above.
    const headerKey = c.req.header('Idempotency-Key')?.trim();
    const suppliedKey = headerKey || body.idempotency_key;
    if (!suppliedKey) {
      return c.json({
        error: 'idempotency_key is required: pass an Idempotency-Key header or an idempotency_key body field',
        code: 'bad_request',
      }, 400);
    }
    if (headerKey && !IDEMPOTENCY_KEY_RE.test(headerKey)) {
      return c.json({ error: 'Idempotency-Key may only contain A-Z a-z 0-9 : _ . - (max 200 chars)', code: 'bad_request' }, 400);
    }

    const [org] = (await db.execute(sql`SELECT id FROM bauth_organization WHERE id = ${orgId} LIMIT 1`)) as any[];
    if (!org) return c.json({ error: 'org not found', org_id: orgId }, 404);

    const micros = Math.round(body.amount_usd * 1_000_000);
    if (micros === 0) {
      return c.json({ error: `amount_usd ${body.amount_usd} rounds to 0 µ$ — the smallest adjustment is $0.000001`, code: 'bad_request' }, 400);
    }
    // applyCreditAdjustment REFUSES an admin_adjustment without an actor. A
    // session admin has a userId; an ADMIN_TOKEN curl does not, so name the
    // credential instead of inventing a user (credit_ledger.actor_id is free
    // text with no FK, and "which token did this" is the auditable fact).
    const actorId = (auth.userId as string | undefined) ?? `admin_token:${auth.apiKeyId ?? 'env'}`;
    // ALWAYS namespace the supplied key, per-org. credit_ledger.idempotency_key
    // is UNIQUE globally, not per org, so an unprefixed admin key could collide
    // with (and pre-burn) a key this system reserves for itself: typing
    // `evt:<id>` or `refund:<id>` would silently swallow the matching Stripe
    // grant or clawback when it later arrives — namespacing by org ALSO means
    // the same raw key in two different orgs is two different ledger keys, not
    // a collision. Strip a caller-supplied `admin:` prefix first, so a key that
    // already looks namespaced does not become admin:<org>:admin:<key>.
    const rawKey = suppliedKey.replace(/^admin:/, '');
    if (!rawKey) {
      return c.json({ error: 'idempotency_key must contain characters other than the admin: prefix', code: 'bad_request' }, 400);
    }
    const idempotencyKey = `admin:${orgId}:${rawKey}`;

    let res: Awaited<ReturnType<typeof applyCreditAdjustment>>;
    try {
      res = await applyCreditAdjustment({
        orgId,
        amountMicros: micros,
        type: 'admin_adjustment',
        idempotencyKey,
        reason: body.reason,
        actorId,
        actorType: 'admin',
        description: body.description ?? (micros > 0 ? 'Admin credit adjustment' : 'Admin debit adjustment'),
        metadata: {
          admin: true,
          actor_role: auth.role ?? null,
          api_key_id: auth.apiKeyId ?? null,
        },
      });
    } catch (e: any) {
      // Every throw inside applyCreditAdjustment is an argument-validation
      // refusal (zero amount, missing key, admin_adjustment without reason or
      // actor) — a caller error, not ours. Anything else is a real fault and
      // must keep its 500 so it pages instead of reading as a bad request.
      const m = String(e?.message ?? e);
      if (m.startsWith('applyCreditAdjustment:')) return c.json({ error: m, code: 'bad_request' }, 400);
      throw e;
    }

    (c as any).set('audited', true);
    await auditRaw({
      orgId, apiKeyId: auth.apiKeyId ?? null, actorUserId: auth.userId ?? null,
      actorType: 'admin_token', action: 'billing.admin_credit_adjustment',
      resourceType: 'credit_account', resourceId: orgId, status: 'ok',
      metadata: {
        amount_usd: body.amount_usd, amount_micros: micros, reason: body.reason,
        idempotency_key: idempotencyKey,
        applied: res.applied, ledger_id: res.ledgerId,
        balance_after_usd: res.balanceMicros / 1_000_000,
        actor_id: actorId, actor_role: auth.role ?? null,
      },
    }, { sync: true });

    return c.json({
      applied: res.applied,   // false = this exact key was already applied; balance untouched
      balance_usd: res.balanceMicros / 1_000_000,
      balance_micros: res.balanceMicros,
      amount_usd: micros / 1_000_000,
      ledger_id: res.ledgerId,
      idempotency_key: idempotencyKey,
      ...(res.applied ? {} : { message: 'idempotency_key already applied — balance unchanged' }),
    });
  })

  // POST /internal/admin/orgs/:id/credits/legacy-trial   body { usd? }
  // Retroactive signup grant for an org that predates the signup hook. Safe to
  // re-run: keyed `legacy-trial:<org>:v1`, so a second call is a no-op EVEN WITH
  // a different usd (the key names the campaign, not the amount).
  .post('/orgs/:id/credits/legacy-trial', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const orgId = c.req.param('id');
    const Body = z.object({ usd: z.number().finite().positive().max(1000).optional() });
    let body: z.infer<typeof Body>;
    try { body = Body.parse(await c.req.json().catch(() => ({}))); }
    catch (e: any) { return c.json({ error: zodMessage(e), code: 'bad_request' }, 400); }

    const [org] = (await db.execute(sql`SELECT id FROM bauth_organization WHERE id = ${orgId} LIMIT 1`)) as any[];
    if (!org) return c.json({ error: 'org not found', org_id: orgId }, 404);

    const usd = body.usd ?? cfgNumber(K.TRIAL_CREDIT_USD);
    if (!(usd > 0)) {
      return c.json({
        error: `no grant amount — billing.trial_credit_usd is ${usd}; pass {"usd": N} explicitly`,
        code: 'bad_request',
      }, 400);
    }
    const actorId = (auth.userId as string | undefined) ?? `admin_token:${auth.apiKeyId ?? 'env'}`;
    const res = await grantLegacyTrialCredits(orgId, usd, actorId);

    (c as any).set('audited', true);
    await auditRaw({
      orgId, apiKeyId: auth.apiKeyId ?? null, actorUserId: auth.userId ?? null,
      actorType: 'admin_token', action: 'billing.legacy_trial_grant',
      resourceType: 'credit_account', resourceId: orgId, status: 'ok',
      metadata: { usd, applied: res.applied, balance_after_usd: res.balanceMicros / 1_000_000, actor_id: actorId },
    }, { sync: true });

    return c.json({
      applied: res.applied,
      usd,
      balance_usd: res.balanceMicros / 1_000_000,
      idempotency_key: `legacy-trial:${orgId}:v1`,
      ...(res.applied ? {} : { message: 'this org already received the legacy trial grant — balance unchanged' }),
    });
  })

  // GET /internal/admin/billing/blast-radius?limit=200
  //
  // The pre-flip preview. Answers "if I turn flags.billing_enforced on right
  // now, WHO stops being able to create sandboxes, and how much work is running
  // in those orgs?" — using the gate's own predicate so the preview can't drift
  // from the enforcement it previews:
  //   balance <= 0  (an org with NO credit_accounts row reads as $0 — exactly
  //                  how creditGateBlocked sees it, and the population most
  //                  likely to be surprised)
  //   MINUS internal orgs (metadata.internal='true') and the warm pool, which
  //         the gate exempts
  //   MINUS soft-deleted tenants (org_tombstones)
  //   SCOPED to billing.enforce_org_allowlist when it is non-empty.
  // GET /internal/admin/billing/reconcile — does the accounting still add up?
  //
  // Read-only, and deliberately so. A repair is an auditable adjustment made
  // through POST /internal/admin/credits with a reason, which lands as an
  // `admin_adjustment` ledger row. A reconciler that could fix its own findings
  // would erase the evidence of what it was fixing.
  //
  // The provider half is opt-in (?provider=stripe): it walks a bounded number of
  // pages per object type, and an admin endpoint that always reaches for the
  // network is one that fails when the network does.
  //
  // It reports its own coverage rather than implying it. A comparison between
  // two samples can only accuse the rows it actually read on BOTH sides; where
  // either side stopped short, the answer is `unknown`, not missing money.
  .get('/billing/reconcile', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '100'), 1), 1000);
    const hours = Math.min(Math.max(parseInt(c.req.query('hours') ?? '168'), 1), 24 * 90);
    const sinceMs = Date.now() - hours * 3_600_000;

    // `periods` bounds the segment half's scan of billing_events; see
    // reconcileSegments. Capped at 6 rather than 36 here because this runs on a
    // REQUEST: a wider history is a legitimate question, and an admin HTTP
    // handler that can be asked to aggregate a year of the largest table in the
    // database is a denial of service with a query parameter. Measured on a
    // fleet-shaped fixture: 1.40 s per 3.02M in-window uptime rows, so widening
    // this is a deliberate act with a stated price, not a free knob.
    const periods = Math.min(Math.max(parseInt(c.req.query('periods') ?? '2'), 1), 6);
    const [wallets, accruals, segments] = await Promise.all([
      reconcileWallets(db, { limit }),
      reconcileAccruals(db, { limit }),
      // THE CUTOVER GATE, surfaced. It is the only check that can answer whether
      // the compact segments and the raw rows agree, and the window in which it
      // is answerable at all is exactly the window in which both are written —
      // once the raw rows stop there is no second record to compare against.
      // Reported unconditionally rather than behind a flag: an operator running
      // "does the accounting still add up" during a dual-write rollout is asking
      // precisely this, and it was the one answer this endpoint did not give.
      reconcileSegments(db, { limit, sincePeriods: periods }),
    ]);

    let payments: any = null;
    if (c.req.query('provider') === 'stripe') {
      try {
        const { getStripe, billingConfigured } = await import('../stripe');
        if (!billingConfigured()) {
          payments = { error: 'no payment provider is configured on this control plane' };
        } else {
          const ours = await cashLedgerRows(db, sinceMs, 500);
          const theirs = await fetchProviderCashTxns(getStripe() as any, sinceMs,
            { pageSize: 100, maxPages: 10 });
          // Coverage is an input to the comparison, not a note on the output.
          // A verdict of "unbacked"/"ungranted" is only meaningful where the
          // OTHER side was read to the end; where it was not, the comparator
          // returns `unknown` instead of accusing an unread page.
          const coverage = {
            kinds: COMPARED_KINDS,
            providerComplete: theirs.complete.charge && theirs.complete.refund,
            ledgerComplete: ours.complete,
          };
          const cmp = reconcilePayments(theirs.txns, ours.rows, coverage);
          const counts = { ungranted: 0, unbacked: 0, amount: 0, duplicated: 0, unknown: 0 };
          for (const f of cmp.findings) counts[f.kind]++;
          payments = {
            window_hours: hours,
            covered_kinds: [...coverage.kinds].sort(),
            provider_transactions: theirs.txns.length,
            provider_complete: theirs.complete,
            provider_pages_read: theirs.pagesRead,
            provider_page_truncated: theirs.truncated,
            provider_skipped_unkeyed: theirs.skippedUnkeyed,
            ledger_cash_rows: ours.rows.length,
            ledger_complete: ours.complete,
            not_covered_ledger_rows: cmp.notCoveredLedgerRows,
            not_covered_provider_transactions: cmp.notCoveredProviderTxns,
            unattributable_ledger_rows: cmp.unattributableLedgerRows,
            matched: cmp.matched,
            // `unknown` is listed alongside the rest and counted apart from
            // them: it is the absence of evidence, not evidence of loss, and
            // summing it into the others would restore the false alarm.
            finding_counts: counts,
            findings: cmp.findings,
          };
        }
      } catch (e: any) {
        // A provider outage must not fail the two checks that need no network.
        payments = { error: String(e?.message ?? e) };
      }
    }

    return c.json({
      generated_at: new Date().toISOString(),
      wallets: {
        checked: wallets.checked,
        finding_count: wallets.findingCount,
        truncated: wallets.truncated,
        findings: wallets.findings,
      },
      accruals: {
        periods_checked: accruals.checked,
        finding_count: accruals.findingCount,
        truncated: accruals.truncated,
        findings: accruals.findings,
      },
      segments: {
        periods_checked: segments.checked,
        periods_scanned: segments.periodsScanned,
        window_start: segments.windowStart,
        finding_count: segments.findings.length,
        truncated: segments.truncated,
        findings: segments.findings,
        // The writer invariants, alongside the parity rows rather than in a
        // separate call: a quantity difference and a malformed segment have the
        // same cause often enough that seeing one without the other sends the
        // reader looking in the wrong place.
        invariant_breaches: segments.invariants.reduce((a, i) => a + i.count, 0),
        invariants: segments.invariants,
      },
      payments,
      // Stated rather than implied: a clean report is not proof of correctness
      // for anything these three checks do not cover.
      not_covered: [
        'wallets with no ledger rows are reported as `unbacked`, not repaired — an account predating the ledger looks identical to one whose rows were removed',
        'accrued-and-not-debited is not a finding: enforcement is scoped, so it is the normal state for most organizations',
        'ledger rows with no external_ref cannot be matched to a provider transaction and are counted, not reported',
        'the provider half walks up to 10 pages of 100 per object type; a longer window reports `provider_complete: false` and every unmatched row becomes `unknown` rather than `unbacked`',
        'the ledger half reads at most 500 cash rows; a busier window reports `ledger_complete: false` and every unmatched provider transaction becomes `unknown` rather than `ungranted`',
        'disputes are excluded from the payment comparison: one dispute writes two ledger rows — the withdrawal and the reinstatement — under a single `dp_` external_ref, which no one-ref-one-transaction comparison can read as anything but a duplicate. That the two halves net to zero is asserted where they are written, in refunds.test.ts ("withdrawn + reinstated NET TO ZERO under two distinct keys")',
        `the segment half compares only the last ${periods} accrual month(s) (?periods=, max 6) and only from the first segment onward — an earlier period is not examined, and the same bound is applied to both sides so the comparison stays exact`,
        'the segment half can only answer at all while BOTH representations are written (billing.write_mode = dual). Under `accumulators` the raw rows have stopped, there is nothing left to compare against, and a clean answer here means only that nothing new disagreed',
      ],
    });
  })

  // GET /internal/admin/billing/metering-source
  //
  // What the ONE SWITCH needs, in one read: which system is authoritative for
  // metering and billing, which values the switch will accept, why it is locked
  // when it is, and what the shadow export is actually doing underneath so the
  // panel can say "observing" rather than implying "billing".
  //
  // Deliberately carries no endpoint and no token. The panel shows what is in
  // charge, not how to reach anything.
  .get('/billing/metering-source', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const status = meteringSourceStatus({
      source: meteringSource(),
      captureEnabled: cfgBool(K.USAGE_EXPORT_CAPTURE_ENABLED),
      deliveryEnabled: cfgBool(K.USAGE_EXPORT_DELIVERY_ENABLED),
      reconcileEnabled: cfgBool(K.USAGE_EXPORT_RECONCILE_ENABLED),
      meters: WIRED_METERS,
    });
    // The diagnostics are this PROCESS's view. Said plainly rather than
    // presented as a fleet number, because the sampler is per process by
    // design and a reader who assumes otherwise would mis-read `shedding`.
    const ux = usageExportDiagnostics();
    return c.json({
      ...status,
      key: K.METERING_SOURCE,
      export: {
        process: `${process.env.HOSTNAME ?? 'cp'}:${process.pid}`,
        samplerRunning: ux.samplerRunning,
        exporterRunning: ux.exporterRunning,
        endpointConfigured: ux.endpointConfigured,
        pending: ux.pending,
        pendingCapped: ux.pendingCapped,
        oldestPendingSec: ux.oldestPendingSec,
        quarantined: ux.quarantined,
        shedding: ux.shedding,
        delivered: ux.delivered,
        reconcile: ux.reconcile,
      },
    });
  })

  // Work Platinum does and absorbs, per org (internalCosts.ts): derivations,
  // merges, node-share replicas, boots, their failures and retries, and the
  // block sweep. Never billed. Heaviest first, so a runaway (a derivation
  // re-enqueued every 45 s for hours) is the first row.
  //   ?days=1..30 (default 7)  ?org_id=<org>  ?limit=1..1000 (default 200)
  .get('/billing/internal-costs', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const days = Math.min(30, Math.max(1, Math.trunc(Number(c.req.query('days') ?? 7)) || 7));
    const limit = Math.min(1000, Math.max(1, Math.trunc(Number(c.req.query('limit') ?? 200)) || 200));
    const orgId = c.req.query('org_id') || undefined;
    const sinceDay = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
    const { listInternalCosts } = await import('../internalCosts');
    return c.json({ since_day: sinceDay, billed: false, rows: await listInternalCosts({ sinceDay, orgId, limit }) });
  })

  .get('/billing/blast-radius', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '200'), 1), 1000);
    const rawAllow = cfgJson<string[]>(K.ENFORCE_ORG_ALLOWLIST);
    // Sanitize before building the Postgres array literal. The config validator
    // now rejects anything outside [A-Za-z0-9_-], but a row written before it
    // existed could still carry a comma/brace/quote that would corrupt (or
    // inject into) the literal — so filter here too rather than trust the store.
    const allow = Array.isArray(rawAllow)
      ? rawAllow.filter((s): s is string => typeof s === 'string' && /^[A-Za-z0-9_-]+$/.test(s))
      : [];
    const scoped = allow.length > 0;
    const graceMinutes = cfgNumber(K.NEGATIVE_GRACE_MINUTES);

    // One predicate, used by the count and the list, so they can never disagree.
    const eligible = sql`
      o.id <> 'org_pool_warm_internal'
      AND COALESCE(o.metadata->>'internal', '') <> 'true'
      AND COALESCE(o.metadata->>'postpaid', '') <> 'true'
      AND NOT EXISTS (SELECT 1 FROM org_tombstones t WHERE t.org_id = o.id)
      ${scoped ? sql`AND o.id = ANY(${'{' + allow.join(',') + '}'}::text[])` : sql``}`;
    const from = sql`
        FROM bauth_organization o
        LEFT JOIN credit_accounts ca ON ca.org_id = o.id
        LEFT JOIN (
               SELECT org_id, count(*)::int AS running
                 FROM sandboxes
                WHERE deleted_at IS NULL AND state IN ('running', 'starting', 'provisioning')
                GROUP BY org_id
             ) r ON r.org_id = o.id`;
    const cols = sql`
        o.id AS org_id, o.name,
        (ca.org_id IS NULL) AS no_credit_account,
        COALESCE(ca.balance_micros, 0)::bigint AS balance_micros,
        ca.negative_since,
        COALESCE(ca.auto_topup_enabled, false) AS auto_topup_enabled,
        COALESCE(r.running, 0)::int AS running_sandboxes`;

    const [counts] = (await db.execute(sql`
      SELECT COUNT(*)::int AS would_block,
             COALESCE(SUM(COALESCE(r.running, 0)), 0)::int AS running_sandboxes,
             COUNT(*) FILTER (WHERE COALESCE(ca.balance_micros, 0) < 0)::int AS already_negative,
             COUNT(*) FILTER (WHERE ca.org_id IS NULL)::int AS no_credit_account
      ${from}
       WHERE ${eligible} AND COALESCE(ca.balance_micros, 0) <= 0
    `)) as any[];

    // What else switches on with billing.mode=live: auto top-ups that would
    // charge on the next sweep (setBillingMode pauses exactly these), and promo
    // campaigns that become redeemable.
    const [goLive] = (await db.execute(sql`
      SELECT (SELECT COUNT(*) FROM credit_accounts
               WHERE auto_topup_enabled AND auto_topup_suspended_at IS NULL
                 AND auto_topup_payment_method_id IS NOT NULL
                 AND auto_topup_threshold_micros IS NOT NULL
                 AND balance_micros < auto_topup_threshold_micros)::int AS topups_paused,
             (SELECT COUNT(*) FROM billing_promotions
               WHERE enabled AND disabled_at IS NULL
                 AND now() >= starts_at AND now() < ends_at
                 AND redemption_count < max_redemptions)::int AS promotions_open
    `)) as any[];

    const blockedRows = (await db.execute(sql`
      SELECT ${cols}
      ${from}
       WHERE ${eligible} AND COALESCE(ca.balance_micros, 0) <= 0
       ORDER BY COALESCE(r.running, 0) DESC, COALESCE(ca.balance_micros, 0) ASC, o.id
       LIMIT ${limit}
    `)) as any[];

    // Already-negative orgs: the reaper's population. past_grace = its running
    // sandboxes get STOPPED (never deleted) on the next reconciler pass once
    // enforcement is live.
    const negativeRows = (await db.execute(sql`
      SELECT ${cols}
      ${from}
       WHERE ${eligible} AND COALESCE(ca.balance_micros, 0) < 0
       ORDER BY ca.negative_since ASC NULLS LAST, o.id
       LIMIT ${limit}
    `)) as any[];

    const nowMs = Date.now();
    const shape = (r: any) => {
      const neg = r.negative_since ? new Date(r.negative_since) : null;
      const ageS = neg ? Math.floor((nowMs - neg.getTime()) / 1000) : null;
      return {
        org_id: r.org_id,
        name: r.name ?? null,
        balance_micros: Number(r.balance_micros),
        balance_usd: Number(r.balance_micros) / 1_000_000,
        no_credit_account: r.no_credit_account === true,
        running_sandboxes: Number(r.running_sandboxes),
        auto_topup_enabled: r.auto_topup_enabled === true,
        negative_since: neg ? neg.toISOString() : null,
        negative_for_seconds: ageS,
        grace_deadline: neg ? new Date(neg.getTime() + graceMinutes * 60_000).toISOString() : null,
        past_grace: ageS != null && ageS >= graceMinutes * 60,
      };
    };

    return c.json({
      generated_at: new Date().toISOString(),
      enforcement: {
        flag_on: cfgBool(K.BILLING_ENFORCED),
        mode: cfgString(K.BILLING_MODE),
        allowlist_scoped: scoped,
        allowlist_size: allow.length,
        allowlist_invalid_entries: Array.isArray(rawAllow) ? rawAllow.length - allow.length : 0,
        grace_minutes: graceMinutes,
      },
      // Counts are over the FULL population; the lists are capped at `limit`.
      counts: {
        would_block: Number(counts?.would_block ?? 0),
        running_sandboxes: Number(counts?.running_sandboxes ?? 0),
        already_negative: Number(counts?.already_negative ?? 0),
        no_credit_account: Number(counts?.no_credit_account ?? 0),
        topups_paused: Number(goLive?.topups_paused ?? 0),
        promotions_open: Number(goLive?.promotions_open ?? 0),
      },
      limit,
      would_block: blockedRows.map(shape),
      would_block_truncated: blockedRows.length >= limit,
      already_negative: negativeRows.map(shape),
      already_negative_truncated: negativeRows.length >= limit,
    });
  })

  // GET /internal/admin/billing/cutover — the pre-flight read: everything an
  // operator needs before deciding to move billing.compact_read_from (see
  // billingCutover.ts for why the move itself cannot go through PUT
  // /config/:key). Read-only, safe to poll at any time.
  .get('/billing/cutover', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const [blockers, verify] = await Promise.all([cutoverBlockers(), verifyCutover()]);
    return c.json({
      blockers,
      boundary: cfgString(K.COMPACT_READ_FROM) || null,
      verify,
    });
  })

  // POST /internal/admin/billing/cutover — moves the boundary. One atomic
  // transaction (fence watermarks, close open segments, stamp the boundary);
  // see billingCutover.ts's header for why the order is the whole correctness
  // argument. `force` is deliberately NOT accepted on this route: it would let
  // any admin-token holder skip the invariant checks (misaligned segments,
  // over-span billing, duplicate opens, a stale writer) with a bare JSON flag
  // and no confirmation step, for an operation that is expensive to reverse.
  // An operator who has actually verified a blocker is safe to override runs
  // `bun scripts/billing-cutover.ts --commit --force` by hand, where the
  // blockers are printed first and the flag has to be typed, not toggled.
  .post('/billing/cutover', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const actorId = (auth.userId as string | undefined) ?? `admin_token:${auth.apiKeyId ?? 'env'}`;

    let res: Awaited<ReturnType<typeof performCutover>>;
    try {
      res = await performCutover(cutoverActor(actorId));
    } catch (e: any) {
      // performCutover only throws for blockers (see cutoverBlockers) when force
      // is not passed — this route never passes force, so every throw here is a
      // caller-facing refusal, not a fault. Anything else keeps its 500.
      const m = String(e?.message ?? e);
      if (m.startsWith('cutover refused:')) return c.json({ error: m, code: 'cutover_refused' }, 409);
      throw e;
    }

    (c as any).set('audited', true);
    await auditRaw({
      orgId: null, apiKeyId: auth.apiKeyId ?? null, actorUserId: auth.userId ?? null,
      actorType: 'admin_token', action: 'billing.cutover_performed',
      resourceType: 'config', resourceId: K.COMPACT_READ_FROM, status: 'ok',
      metadata: {
        boundary: res.boundary, segments_closed: res.segmentsClosed, watermarks_fenced: res.watermarksFenced,
        actor_id: actorId, actor_role: auth.role ?? null,
      },
    }, { sync: true });

    return c.json({
      ok: true,
      boundary: res.boundary,
      segments_closed: res.segmentsClosed,
      watermarks_fenced: res.watermarksFenced,
    });
  })

  // GET /internal/admin/billing/cutover/verify — just the post-cutover
  // invariant check (no segment with settled_through >= C created before C),
  // for a monitor that wants to poll this alone without paying for
  // cutoverBlockers()'s heavier queries.
  .get('/billing/cutover/verify', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    return c.json(await verifyCutover());
  })

  // ── finance: pricing-vs-competitor + profitability P&L. Read-only model — joins
  // revenue (billing_events, cluster-wide) with infra cost (hosts burn). Nothing
  // here touches live billing; the "target" column just models pricing.* =
  // competitor reference × pricing.platinum_target_factor (default 0.67). ?hours
  // window (default 30d).
  .get('/profitability.json', async (c) => {
    // Usage comes from the hourly rollup (adminRollups.ts). The raw reads it
    // replaced ran five aggregations over the usage events: 55.6 s for 24 h,
    // 7 and 30 days ended 503 (prod 2026-11-08, after the 2026-08-08 incident
    // that first capped this window). The rollup makes 30 days as cheap as 24 h.
    const hours = Math.max(1, Math.min(24 * 30, parseInt(c.req.query('hours') ?? '24') || 24));
    // The panel polls this and a reload starts it again, so without this every
    // load ran the whole aggregate, on request connections. Prod 2026-11-07 12:04-12:08:
    // one open panel, 7 overlapping loads of 53-128 s, 4 ended 503 at the statement
    // timeout, 17 reads hedged, and the billing sampler's own read timed out.
    return c.json(await cachedAnalytics(`admin:profitability:${hours}`, PROFITABILITY_TTL_MS, async () => {
      const read = adminReadDb();
      // pricing model (µ$ units, same as pricing.*)
      const cur = { cpu: cfgNumber(K.CPU_PRICE), ram: cfgNumber(K.RAM_PRICE), storage: cfgNumber(K.STORAGE_PRICE) };
      const cref: any = cfgJson(K.COMPETITOR_REF) ?? {};
      const comp = {
        cpu: Number(cref.cpu_second_micros) || 0,
        ram: Number(cref.ram_gib_second_micros) || 0,
        storage: Number(cref.storage_gb_hour_micros) || 0,
      };
      const factor = cfgNumber(K.PLATINUM_FACTOR);
      const target = { cpu: comp.cpu * factor, ram: comp.ram * factor, storage: comp.storage * factor };
      const fallbackHostUsd = cfgNumber(K.INFRA_COST_HOST_HR);
      // infra cost + capacity (live hosts). Priced hosts use their real $/h; unpriced
      // ones fall back to pricing.infra_cost_per_host_hour_usd so the P&L is never $0.
      const [cap] = (await read.execute(sql`
        SELECT COUNT(*)::int AS hosts,
               COUNT(*) FILTER (WHERE price_per_hour_cents > 0)::int AS hosts_priced,
               COUNT(*) FILTER (WHERE COALESCE(price_per_hour_cents,0) = 0)::int AS hosts_unpriced,
               COALESCE(SUM(cpu_total),0)::bigint AS cpu_total,
               COALESCE(SUM(ram_total_mb),0)::bigint AS ram_total_mb,
               -- RAM offered to new placement, each host at its own pool's ratio
               -- (overcommit.ram_alloc_ratio_by_pool, else the global).
               COALESCE(SUM(ram_total_mb * ${ramAllocRatioSql()}),0)::float8 AS ram_sellable_mb,
               COALESCE(SUM(disk_total_gb),0)::bigint AS disk_total_gb,
               COALESCE(SUM(price_per_hour_cents),0)::bigint AS priced_cents_hr
          FROM hosts WHERE state NOT IN ('lost','gone')
      `)) as any[];
      const burnUsdHr = Number(cap.priced_cents_hr) / 100 + Number(cap.hosts_unpriced) * fallbackHostUsd;
      const capCpu = Number(cap.cpu_total);
      const costPerVcpuHr = capCpu > 0 ? burnUsdHr / capCpu : 0;   // marginal $/vCPU-h at NOMINAL capacity (see shape model below)
      // ── BINDING-CONSTRAINT / STRANDED-CAPACITY model ────────────────────────
      // costPerVcpuHr divides burn by every vCPU we own, which silently assumes all
      // of them are sellable. Real traffic says otherwise: a host runs out of the
      // resource its WORKLOAD is hungriest for, and everything else on the box is
      // paid for but unsellable.
      //
      // Measured on prod 2026-07-29: demand is ~2048 MB per vCPU (989 sandboxes at
      // 2c/4096m, 131 at 6c/12288m) while a host supplies 1610 MB per vCPU — and
      // only 0.8 of that is offered for new placement. RAM therefore exhausts while
      // CPU sits at ~24-30%, which is exactly what the 71 no_capacity rejections in
      // 24h were: refusals on a fleet with most of its CPU idle.
      //
      // So the honest unit cost divides burn by the vCPU we can actually SELL. Both
      // numbers are reported — nominal for continuity, effective for decisions —
      // because the gap between them is the whole point: it is the fraction of the
      // machine the current host shape wastes on this workload.
      // The fleet's EFFECTIVE ratio: sellable RAM over raw RAM, so a dedicated pool
      // with its own ratio (overcommit.ram_alloc_ratio_by_pool) is weighted in by
      // its size. With no per-pool entries this is exactly overcommit.ram_alloc_ratio.
      const ramRatio = Number(cap.ram_total_mb ?? 0) > 0
        ? Number(cap.ram_sellable_mb) / Number(cap.ram_total_mb)
        : cfgNumber(K.RAM_ALLOC_RATIO);
      // revenue/usage over the window. Units: cpu rows = vCPU-seconds, ram_gib =
      // GiB-seconds (legacy ram_mb ×10/1024), storage = GiB-seconds. Orgs flagged
      // internal (bauth_organization.metadata.internal) plus the warm pool are
      // pulled OUT of revenue and reported separately as "internal spend" — their
      // usage is real infra load but not billable income (e.g. Kortix's own orgs),
      // so counting it as revenue would overstate the P&L.
      const internalRows = (await read.execute(sql`
        SELECT id, name FROM bauth_organization
         WHERE COALESCE((metadata->>'internal')::boolean, false) = true
      `)) as any[];
      const internalPred = sql`(org_id = 'org_pool_warm_internal' OR org_id IN (
        SELECT id FROM bauth_organization WHERE COALESCE((metadata->>'internal')::boolean, false)))`;
      // usageWindow(...)/usageSeries(...), not billing_events. Every reader of
      // metered usage goes through one of usageSource.ts's three builders (see
      // that file's header): the raw rows plus the request receipts captured with
      // the raw-row sink off. Reading the table directly is how this panel came to
      // be the only surface that could not see request revenue at all — requests
      // were metered, priced, charged and shown on the customer's dashboard, and
      // reported here as nothing.
      // FROM THE HOURLY ROLLUP (adminRollups.ts), not the raw usage: whole hours,
      // the current one included, so the window is `hours` buckets ending now.
      // One read of at most hours × (orgs × classes) small rows replaces five
      // scans of the raw events (prod 2026-11-08: 55.6 s for 24 h; 7 and 30
      // days never answered).
      const toMs = Date.now();
      const fromMs = Math.floor(toMs / 3600_000) * 3600_000 - (hours - 1) * 3600_000;
      const F = sql`bucket >= ${new Date(fromMs).toISOString()}::timestamptz`;
      const usageRows = (await read.execute(sql`
        SELECT org_id, event_type, size_class,
               COALESCE(SUM(quantity), 0)::float8 AS q, COALESCE(SUM(micros), 0)::float8 AS m, COALESCE(SUM(qty_price), 0)::float8 AS qp
          FROM admin_usage_hourly
         WHERE ${F} AND event_type IN ('sandbox.uptime','sandbox.requests',${meterEventTypes()})
         GROUP BY 1, 2, 3`)) as any[];
      const internalIds = new Set<string>(['org_pool_warm_internal', ...internalRows.map((r: any) => String(r.id))]);
      const METER = new Set(['sandbox.egress', 'sandbox.residential_proxy', 'template.build', 'sandbox.snapshot', 'inference.tokens']);
      // The same sums the raw read made, per org: cpu/ram/storage unit-seconds,
      // requests at their frozen price, meters at the price each settlement stamped.
      const sumUse = (rs: any[]) => {
        const o = { cpu_s: 0, ram_gib_s: 0, storage_gib_s: 0, requests: 0, request_micros: 0, meter_micros: 0 };
        for (const r of rs) {
          const q = Number(r.q) || 0;
          if (r.size_class === 'cpu') o.cpu_s += q;
          else if (r.size_class === 'ram_gib') o.ram_gib_s += q;
          else if (r.size_class === 'ram_mb') o.ram_gib_s += (q * 10) / 1024;
          else if (r.size_class === 'storage' && r.event_type === 'sandbox.uptime') o.storage_gib_s += q;
          if (r.size_class === 'requests') { o.requests += q; o.request_micros += Number(r.qp) || 0; }
          // GPU time too is revenue at its frozen price: neither the competitor nor the target model has one for it.
          if (METER.has(r.event_type) || r.size_class === 'gpu') o.meter_micros += Number(r.m) || 0;
        }
        return o;
      };
      const u = sumUse(usageRows.filter((r) => !internalIds.has(r.org_id)));    // external → revenue
      const uin = sumUse(usageRows.filter((r) => internalIds.has(r.org_id)));  // internal → spend
      // DEMAND SHAPE from the compute that RAN in the window (the rollup rows above,
      // every org): Σ RAM GiB-seconds × 1024 / Σ vCPU-seconds. Weighted by runtime,
      // which is what hosts must supply: a sandbox that lived a minute no longer
      // counts as much as one that ran all week. It replaced an AVG(ram_mb / cpu)
      // over every sandbox CREATED in the window, a heap fetch per row: 3.2 s for
      // 24 h and past the 30 s statement timeout for 7 days on prod (2026-11-09),
      // so the 7-day page never answered.
      const ran = sumUse(usageRows);
      const demandMbPerVcpu = ran.cpu_s > 0 ? (ran.ram_gib_s * 1024) / ran.cpu_s : 0;
      const capRamMb = Number(cap.ram_total_mb ?? 0);
      // What one vCPU can actually be paired with, after the placement reserve.
      const supplyMbPerVcpu = capCpu > 0 ? (capRamMb * ramRatio) / capCpu : 0;
      // <1 ⇒ RAM binds and that fraction of CPU is sellable. ≥1 ⇒ CPU binds; RAM is
      // the stranded side. Guarded so a fleet with no demand sample reports 1 (no
      // claim) rather than dividing by zero and inventing a number.
      const sellableCpuFrac = demandMbPerVcpu > 0 && supplyMbPerVcpu > 0
        ? Math.min(1, supplyMbPerVcpu / demandMbPerVcpu) : 1;
      const bindingResource = sellableCpuFrac < 0.995 ? 'ram' : 'cpu';
      const capacityShape = {
        demand_mb_per_vcpu: demandMbPerVcpu,
        // vCPU-hours of compute the ratio is weighted by (0 = no sample, no claim).
        demand_sample_n: Math.round(ran.cpu_s / 3600),
        supply_mb_per_vcpu_raw: capCpu > 0 ? capRamMb / capCpu : 0,
        supply_mb_per_vcpu_sellable: supplyMbPerVcpu,
        ram_alloc_ratio: ramRatio,
        binding_resource: bindingResource,
        sellable_cpu_frac: sellableCpuFrac,
        stranded_cpu_pct: (1 - sellableCpuFrac) * 100,
        stranded_vcpu: capCpu * (1 - sellableCpuFrac),
        // The burn attributable to CPU we can never sell at this workload mix.
        stranded_cost_usd_hr: burnUsdHr * (1 - sellableCpuFrac),
        cost_per_sellable_vcpu_hr: sellableCpuFrac > 0 ? costPerVcpuHr / sellableCpuFrac : 0,
      };
      const useOf = (r: any) => ({
        cpu: Number(r.cpu_s), ram: Number(r.ram_gib_s), storage: Number(r.storage_gib_s),
        requests: Number(r.requests ?? 0),
        // Already in µ$ at the price each receipt froze — never re-priced.
        requestMicros: Number(r.request_micros ?? 0),
        meterMicros: Number(r.meter_micros ?? 0),
      });
      type Usage = ReturnType<typeof useOf>;
      const extUse = useOf(u), intUse = useOf(uin);
      const cpuS = extUse.cpu, ramGibS = extUse.ram, storGibS = extUse.storage;
      // cost = usage × price. cpu/ram prices are µ$/second; storage is µ$/GiB-HOUR
      // while usage is GiB-seconds → ÷3600. µ$ → USD ÷ 1e6. Request revenue is
      // added at its frozen price, so a what-if against competitor/target rates
      // moves the three unit-priced resources and leaves requests where they are —
      // which is honest: this panel has no request price to model against.
      const costOf = (us: Usage, p: { cpu: number; ram: number; storage: number }) =>
        (us.cpu * p.cpu + us.ram * p.ram + (us.storage * p.storage) / 3600 + us.requestMicros + us.meterMicros) / 1e6;
      const revUsd = (p: { cpu: number; ram: number; storage: number }) => costOf(extUse, p);   // external only
      const internalSpendUsd = costOf(intUse, cur);
      // per-internal-org spend at current rates, for the finance panel breakdown.
      const intByOrg = [...internalIds].map((org_id) => ({ org_id, ...sumUse(usageRows.filter((r) => r.org_id === org_id)) }))
        .filter((r) => r.cpu_s || r.ram_gib_s || r.storage_gib_s || r.requests || r.meter_micros);
      const intName = new Map<string, string | null>(internalRows.map((r: any) => [r.id, r.name]));
      intName.set('org_pool_warm_internal', 'warm pool');
      const internalOrgs = intByOrg
        .map((r: any) => ({ org_id: r.org_id, name: intName.get(r.org_id) ?? null, spend_usd: costOf(useOf(r), cur) }))
        .sort((a, b) => b.spend_usd - a.spend_usd);
      const infraCost = burnUsdHr * hours;   // approx: current fleet burn × window
      // Inference revenue is already in revenue (meterMicros, external orgs); its
      // cost is what the upstreams charged us, per request (inference_requests),
      // over the same window and the same external orgs.
      const inference = await inferencePnl(fromMs);
      const pnl = (rev: number) => {
        const cost = infraCost + inference.upstream_cost_usd;
        return { revenue_usd: rev, infra_cost_usd: infraCost, inference_upstream_cost_usd: inference.upstream_cost_usd,
          cost_usd: cost, profit_usd: rev - cost, margin_pct: rev > 0 ? ((rev - cost) / rev) * 100 : 0 };
      };
      const perHr = (p: { cpu: number; ram: number; storage: number }) => ({ cpu: (p.cpu * 3600) / 1e6, ram: (p.ram * 3600) / 1e6, storage: p.storage / 1e6 });
      // per-bucket revenue for the chart (historical, cluster-wide, using the price
      // frozen on each event) + the live per-host cost list for the inline editor.
      const bucket = hours <= 48 ? 'hour' : 'day';
      const seriesRows = (await read.execute(sql`
        SELECT date_trunc(${bucket}, bucket AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS bucket, SUM(micros)/1e6 AS revenue_usd
          FROM admin_usage_hourly
         WHERE ${F} AND event_type IN ('sandbox.uptime','sandbox.requests',${meterEventTypes()}) AND NOT ${internalPred}
         GROUP BY 1 ORDER BY 1
      `)) as any[];
      const hostRows = (await read.execute(sql`
        SELECT id, provider, provider_sku, provider_region, state, cpu_total, ram_total_mb, disk_total_gb,
               COALESCE(price_per_hour_cents,0)::int AS price_per_hour_cents,
               COALESCE(lifetime_cost_cents,0)::int AS lifetime_cost_cents
          FROM hosts WHERE state NOT IN ('lost','gone') ORDER BY price_per_hour_cents DESC NULLS LAST, id
      `)) as any[];
      // The oldest hour the usage rollup holds: a window that starts earlier sums
      // fewer hours than its label says, and the panel shows that.
      const usageCov = await rollupCoverage(read, 'usage').catch(() => null);
      return {
        generated_at: new Date().toISOString(),
        window_hours: hours,
        usage_covered_from: usageCov ? new Date(usageCov.from).toISOString() : null,
        pricing: {
          micros: { competitor: comp, current: cur, target },
          usd_per_hour: { competitor: perHr(comp), current: perHr(cur), target: perHr(target) },
          factor,
          pct_of_competitor: {
            cpu: comp.cpu ? (cur.cpu / comp.cpu) * 100 : 0,
            ram: comp.ram ? (cur.ram / comp.ram) * 100 : 0,
            storage: comp.storage ? (cur.storage / comp.storage) * 100 : 0,
          },
        },
        cost: {
          hosts: Number(cap.hosts), hosts_priced: Number(cap.hosts_priced), hosts_unpriced: Number(cap.hosts_unpriced),
          fallback_host_usd_per_hour: fallbackHostUsd,
          burn_usd_per_hour: burnUsdHr, burn_usd_per_day: burnUsdHr * 24, burn_usd_per_month: burnUsdHr * 730,
          capacity: { vcpu: capCpu, ram_gib: Number(cap.ram_total_mb) / 1024, disk_gb: Number(cap.disk_total_gb) },
          cost_per_vcpu_hour_usd: costPerVcpuHr,
          // What the fleet can actually SELL, vs what it owns. See the
          // binding-constraint model above — this is the number that explains
          // capacity rejections on a fleet whose CPU looks idle.
          capacity_shape: capacityShape,
        },
        usage: { cpu_hours: cpuS / 3600, ram_gib_hours: ramGibS / 3600, storage_gb_hours: storGibS / 3600,
                 requests: extUse.requests, request_revenue_usd: extUse.requestMicros / 1e6 },
        // Inference on its own: metered revenue vs upstream cost, external orgs.
        inference,
        internal: {
          spend_usd: internalSpendUsd,
          inference_upstream_cost_usd: inference.internal_upstream_cost_usd,
          org_count: internalRows.length,
          orgs: internalOrgs,
        },
        pnl: {
          current: pnl(revUsd(cur)),
          target: pnl(revUsd(target)),
          competitor_equivalent_revenue_usd: revUsd(comp),
        },
        series: {
          bucket,
          infra_cost_per_bucket_usd: burnUsdHr * (bucket === 'hour' ? 1 : 24),
          points: seriesRows.map((r) => ({ bucket: r.bucket, revenue_usd: Number(r.revenue_usd) || 0 })),
        },
        hosts: hostRows.map((h) => ({
          id: h.id, provider: h.provider, sku: h.provider_sku, region: h.provider_region, state: h.state,
          vcpu: Number(h.cpu_total), ram_gib: Number(h.ram_total_mb) / 1024, disk_gb: Number(h.disk_total_gb),
          price_per_hour_usd: Number(h.price_per_hour_cents) / 100,
          lifetime_cost_usd: Number(h.lifetime_cost_cents) / 100,
        })),
      };
    }, { staleMs: PROFITABILITY_STALE_MS }));
  })

  // Capacity PLAN — the demand side next to /capacity.json's supply side: every
  // active org's tier, cap and 7-day use, the sum of the caps sold against the
  // hosts that exist, and how many hosts of which shape to buy (capacityPlan.ts).
  // Computed live from this region's capacity_samples; ?regions=all asks every
  // region, because org pools are enforced and planned per region.
  .get('/capacity-plan.json', async (c) => {
    const [plans, peers] = await Promise.all([
      // Served from the analytics cache, refreshed behind the request: the
      // plan reads 7 days of capacity_samples and an hour of pool_exceeded
      // audits, and prod answered it in 1.1 s p50, 4.6 s p90 (2026-11-03, 3 h)
      // on an admin tab that polls it. The planner tick recomputes the same
      // plan every 5 min anyway (capacitySampler.ts).
      cachedAnalytics('admin:capacity-plan', CAPACITY_PLAN_TTL_MS, () => loadCapacityPlans(adminReadDb()), { staleMs: CAPACITY_PLAN_STALE_MS }),
      wantsAllRegions(c) && process.env.PT_REGIONAL_API === '1' && fanoutPossible()
        ? fanOut(c, (body: any) => {
            if (!Array.isArray(body?.plans) || !body.plans.every((p: any) => p && typeof p.region === 'string' && Array.isArray(p.pools) && Array.isArray(p.orgs))) {
              throw new Error('invalid regional capacity plan');
            }
            return body.plans;
          })
        : Promise.resolve([]),
    ]);
    const seen = new Set(plans.map((p) => p.region));
    const merged = [...plans];
    for (const r of peers) if (r.ok) for (const p of r.rows as any[]) if (!seen.has(p.region)) { seen.add(p.region); merged.push(p); }
    return c.json({
      plans: merged,
      unavailableRegions: peers.filter((r) => !r.ok).map((r) => ({ region: r.region, error: r.error ?? 'unknown' })),
    });
  })

  // Capacity dashboard — cluster aggregates + per-host utilization + recent
  // "no capacity" rejections + a 24-h trend of created sandboxes. The
  // recommendation field is what the operator looks at first: 🟢 / 🟡 / 🔴 +
  // a short reason. Designed for a polled-every-5-s admin tab.
  .get('/capacity.json', async (c) => {
    const [hostRows, statsRows, noCapRows, hourlyRows, poolRows, peers] = await Promise.all([
      // Live hosts only — `lost` ones haven't heart-beated for >5 min and
      // shouldn't count toward capacity.
      // Health score: count of error-severity host_events in the last 5 min.
      // Surfaced so the admin UI can highlight unhealthy hosts (red badge)
      // before they accumulate enough failures to need draining. The 5-min
      // window matches the host-lost threshold — anything older is either
      // stale or already actioned by the failover path.
      db.execute(sql`
        SELECT h.id, h.region, h.zone, h.family, h.pool, h.state, h.public_ip, h.last_heartbeat, h.agent_version,
               h.cpu_total, h.cpu_allocated, h.ram_total_mb, h.ram_allocated_mb,
                h.disk_total_gb, h.disk_allocated_gb, h.gpu_total,
                (h.state = 'ready' AND h.last_heartbeat > NOW() - INTERVAL '30 seconds'
                  AND (${hostHealthGate()})) AS placement_healthy,
               (h.metadata->>'cpu_used_pct')::float AS cpu_used_pct,
               -- Measured host memory pressure. NULL until the agent on that
               -- host rolls, and NULL must render as "n/a" rather than 0 — the
               -- whole point of showing it is that a host refused by the RAM
               -- gate is otherwise indistinguishable from a healthy one here.
               (h.metadata->>'mem_used_pct')::float AS mem_used_pct,
               (h.metadata->>'load1')::float AS load1,
               COALESCE((SELECT count(*)::int FROM host_events e
                          WHERE e.host_id = h.id
                            AND e.severity = 'error'
                            AND e.ts > NOW() - INTERVAL '5 minutes'), 0) AS error_count_5m
          FROM hosts h
         WHERE h.state != 'lost'
         ORDER BY h.ram_allocated_mb::float / NULLIF(h.ram_total_mb, 0) DESC NULLS LAST
      `),
      cachedAnalytics('admin:capacity:states', CAPACITY_HISTORY_TTL_MS, () => adminReadDb().execute(sql`
        SELECT state, count(*)::int AS n
          FROM sandboxes
         WHERE deleted_at IS NULL
           AND org_id != 'org_pool_warm_internal'
         GROUP BY state
      `), { staleMs: CAPACITY_HISTORY_STALE_MS }),
      // No-capacity rejections in the last hour — emitted by /v1/sandboxes
      // when the scheduler returns no placement.
      cachedAnalytics('admin:capacity:rejections', CAPACITY_HISTORY_TTL_MS, () => adminReadDb().execute(sql`
        SELECT created_at, org_id, resource_id, ip,
               metadata->'excluded_hosts' AS excluded_hosts,
               metadata->>'pool' AS pool, metadata->>'pool_fallback' AS pool_fallback
          FROM audit_events
         WHERE action = 'sandbox.create.no_capacity'
           AND created_at > NOW() - INTERVAL '1 hour'
         ORDER BY created_at DESC, id DESC
         LIMIT 51
      `), { staleMs: CAPACITY_HISTORY_STALE_MS }),
      // Hourly histogram of created sandboxes — last 24 h, includes the
      // current bucket. Excludes pool VMs (which would dwarf real activity).
      cachedAnalytics('admin:capacity:hourly', CAPACITY_HISTORY_TTL_MS, () => adminReadDb().execute(sql`
        SELECT date_trunc('hour', created_at) AS hour, count(*)::int AS n
          FROM sandboxes
         WHERE org_id != 'org_pool_warm_internal'
           AND created_at > NOW() - INTERVAL '24 hours'
         GROUP BY 1
         ORDER BY 1
      `), { staleMs: CAPACITY_HISTORY_STALE_MS }),
      // Warm-pool fill rate.
      db.execute(sql`
        SELECT count(*)::int AS n
          FROM sandboxes
         WHERE org_id = 'org_pool_warm_internal'
           AND deleted_at IS NULL
           AND state = 'running'
      `),
      wantsAllRegions(c) && process.env.PT_REGIONAL_API === '1' && fanoutPossible()
        ? fanOut(c, pickRegionalCapacity) : Promise.resolve([]),
    ]);

    // Attach the PUBLIC region (eu-west) alongside the raw datacenter code
    // (fr-par / waw-3) so the admin shows "which region is this" at a glance —
    // the DC code alone wasn't obviously a region. family is the CPU-compat
    // group (e.g. intel-haswell-fr-par) now selected by the query above.
    const std_ram_mb = parseInt(process.env.PT_STD_SANDBOX_RAM_MB ?? '256');
    const std_cpu = parseInt(process.env.PT_STD_SANDBOX_CPU ?? '1');
    const allowance = allocationHeadroom(hostRows as any[], (h: any) => ramAllocRatioFor(h.pool, Number(h.gpu_total ?? 0)), cpuAllocRatio(), std_ram_mb, std_cpu, Math.max(0, Math.floor(cfgNumber(K.WARM_SPARE_HOSTS) || 0)));
    const hosts = allowance.hosts.map((h: any) => ({ ...h, publicRegion: publicRegionForDatacenter(h.region) }));
    const cpu_total          = hosts.reduce((a, h) => a + (h.cpu_total ?? 0), 0);
    const cpu_allocated      = hosts.reduce((a, h) => a + (h.cpu_allocated ?? 0), 0);
    const ram_total_mb       = hosts.reduce((a, h) => a + (h.ram_total_mb ?? 0), 0);
    const ram_allocated_mb   = hosts.reduce((a, h) => a + (h.ram_allocated_mb ?? 0), 0);
    const disk_total_gb      = hosts.reduce((a, h) => a + (h.disk_total_gb ?? 0), 0);
    const disk_allocated_gb  = hosts.reduce((a, h) => a + (h.disk_allocated_gb ?? 0), 0);
    const hosts_ready        = hosts.filter(h => h.state === 'ready').length;

    const stats: Record<string, number> = {};
    for (const r of statsRows as any[]) stats[r.state] = r.n;
    const running_sbx = stats.running ?? 0;

    const cpu_pct = cpu_total ? Math.round(100 * cpu_allocated / cpu_total) : 0;
    const ram_pct = ram_total_mb ? Math.round(100 * ram_allocated_mb / ram_total_mb) : 0;

    // Actual host-side CPU% (from /proc/stat in the heartbeat). Averaged across
    // hosts that have reported it (older agents have NULL). This is the only
    // signal that distinguishes "sold a lot of tickets" (cpu_pct above) from
    // "passengers are actually flying". Without it, the recommendation logic
    // below can't fire on real-CPU saturation, only on declared-vCPU.
    //
    // General-pool hosts only. A dedicated pool's host runs one tenant at its
    // own limits (the `fast` host sits at ~95% CPU from the CI runners all
    // day) and says nothing about room for anyone else; its own bars still
    // show it under the pool's tab.
    const fleetHosts = hosts.filter(h => !h.pool || h.pool === GENERAL_POOL);
    const realCpuVals = fleetHosts.map(h => h.cpu_used_pct).filter(v => typeof v === 'number');
    const cpu_used_pct_avg = realCpuVals.length
      ? Math.round(realCpuVals.reduce((a, v) => a + v, 0) / realCpuVals.length)
      : null;
    const cpu_used_pct_max = realCpuVals.length ? Math.max(...realCpuVals) : null;

    // Same pair for MEASURED memory, and MAX is the one that matters: placement
    // is refused per-host, so a fleet average stays comfortable while one host
    // is already unplaceable. Both thresholds ride along so the UI can colour
    // against the live knob instead of a hardcoded copy that drifts the first
    // time an operator retunes it.
    const realMemVals = fleetHosts.map(h => h.mem_used_pct).filter(v => typeof v === 'number');
    const mem_used_pct_avg = realMemVals.length
      ? Math.round(realMemVals.reduce((a, v) => a + v, 0) / realMemVals.length)
      : null;
    const mem_used_pct_max = realMemVals.length ? Math.max(...realMemVals) : null;

    const headroom_std = allowance.headroom;

    return c.json(mergeRegionalCapacity({
      now: new Date().toISOString(),
      // The agent build a host SHOULD be running: the source version this CP
      // serves from /install/source.tar.gz, stamped by deploy-bundle.sh.
      //
      // The admin UI used to infer "current" by MAJORITY VOTE across the fleet,
      // which inverts the moment more hosts are stale than fresh: on 2026-08-05
      // two hosts on an 11-commit-old build outvoted the one host actually on
      // main, and the UI flagged the up-to-date machine as needing an update.
      // Popularity is not recency — this is the authoritative target.
      sourceVersion: process.env.PT_SOURCE_VERSION ?? '',
      // The agent builds that are CURRENT for this source tree, as a set.
      //
      // sourceVersion alone is the wrong comparison for the badge: it bumps on
      // EVERY CP deploy, including commits touching no host code, so the whole
      // fleet instantly reads stale. Every commit after the last host-touching
      // one ships byte-identical host binaries, so deploy-bundle.sh publishes
      // [last host-touching commit .. HEAD] and a host matching ANY of them is
      // current. Empty (older CP) → the UI falls back to sourceVersion.
      hostSourceVersions: (process.env.PT_HOST_SOURCE_VERSIONS ?? '')
        .split(',').map((x) => x.trim()).filter(Boolean),
      stats,
      cluster: {
        hosts_total:        hosts.length,
        hosts_ready,
        cpu_total, cpu_allocated, cpu_pct,
        cpu_used_pct_avg, cpu_used_pct_max,
        mem_used_pct_avg, mem_used_pct_max,
        // The live refuse line hostHealthGate is actually enforcing, so the bar
        // that says "refused" says it at the threshold in force right now.
        mem_refuse_pct: cfgNumber(K.RAM_REFUSE_PCT),
        ram_total_mb, ram_allocated_mb, ram_pct,
        disk_total_gb, disk_allocated_gb,
        running_sbx,
        warm_pool_current:  (poolRows as any[])[0]?.n ?? 0,
        headroom_std,
        std_ram_mb, std_cpu,
      },
      hosts: camelizeAll(hosts),
      recent_no_capacity: camelizeAll((noCapRows as any[]).slice(0, 50)),
      rejection_summary: rejectionSummary(noCapRows as any[]),
      hourly_created: (hourlyRows as any[]).map(r => ({ hour: r.hour, n: r.n })),
      recommendation: allowance.recommendation,
    }, peers, publicRegionForDatacenter(PT_REGION) ?? PT_HOME_REGION));
  })

  // Stuck / hung host-commands — anything `pending` or `in_progress` for too
  // long is usually a sign of a host-agent hiccup. Two minutes is the
  // poll interval × a couple of failed attempts. Operator can clear by hand.
  // "Stuck" must mean NOT PROGRESSING, not merely old.
  //
  // This was a flat `older than 2 minutes` over every op. Template builds
  // legitimately take 5-8 minutes (measured over the last 20 completions: p50
  // 292 s, max 497 s), so EVERY build was flagged stuck for roughly two-thirds
  // of its normal life and the badge never cleared. An alarm that is always on
  // is not an alarm — it trained us to ignore it, and healthy builds got
  // reported as incidents three separate times in one day.
  //
  // Builds carry a liveness signal the age check ignores: templates
  // .build_last_output_at, the same field the #217 stall detector watches. A
  // build writing output one second ago is not stuck at ANY age; one that has
  // gone silent is stuck at any age. So builds are judged on silence and every
  // other op keeps the age rule (an exec or a stop really should be done in
  // 2 minutes).
  //
  // Fail-CLOSED on a missing template row (t.id IS NULL): we cannot prove
  // liveness, so it stays visible rather than vanishing from the operator's list.
  .get('/stuck.json', async (c) => {
    const rows = await db.execute(sql`
      SELECT ${sql.raw(HOST_COMMAND_LIST_COLS_C)},
             t.build_phase AS progress_phase,
             CASE WHEN t.build_last_output_at IS NOT NULL
                  THEN round(extract(epoch from now() - t.build_last_output_at))::int
             END AS progress_idle_s
        FROM host_commands c
        LEFT JOIN templates t
          ON c.op LIKE 'template.build%' AND t.id = c.payload->>'templateId'
       WHERE c.status IN ('pending', 'in_progress')
         AND c.created_at < NOW() - INTERVAL '2 minutes'
         AND (
           c.op NOT LIKE 'template.build%'
           OR t.id IS NULL
           OR COALESCE(t.build_last_output_at, t.created_at) < NOW() - INTERVAL '2 minutes'
         )
       ORDER BY c.created_at ASC
       LIMIT 100
    `);
    return c.json(camelizeAll(rows as any[]));
  })

  // Workers: every one with a cell, as celld reports its cells, worst first
  // (cellStates.ts). ?q=&flag=&limit=&offset= page it; ?org=&worker= answers
  // that one Worker in full: its cells, versions and recent host events.
  .get('/workers.json', async (c) => {
    const { listWorkers, workerDetail } = await import('../cellStates');
    const org = c.req.query('org');
    if (org) {
      const one = await workerDetail(org, c.req.query('worker') ?? '');
      return one ? c.json(one) : c.json({ error: 'no cell serves this Worker', code: 'not_found' }, 404);
    }
    return c.json(await listWorkers({ q: c.req.query('q'), flag: c.req.query('flag'),
      limit: parseInt(c.req.query('limit') ?? '50') || 50, offset: parseInt(c.req.query('offset') ?? '0') || 0 }));
  })

  // Daily avg/p99 per host-command op, for the Metrics tab. See adminMetrics.ts.
  .get('/metrics.json', async (c) => {
    if (c.req.query('dbWait') === '1') return dbWaitMetrics(c);
    const days = Math.min(Math.max(parseInt(c.req.query('days') ?? '30') || 30, 1), 90);
    return c.json({ days, ops: await cachedOpLatencySeries(days) });
  })

  // Per-org activity + storage attribution. See topOrgsQuery.ts.
  .get('/top-orgs.json', async (c) => {
    const rows = await cachedAnalytics('admin:top-orgs', TOP_ORGS_TTL_MS, () => adminReadDb().execute(topOrgsQuery()), { staleMs: TOP_ORGS_STALE_MS });
    // Fold the raw per-datacenter running counts up to the public region a user
    // sees (sandboxes.region stores a DC code like nl-ams; publicRegionForDatacenter
    // maps it to eu-west). Summing per public region keeps the strip honest when a
    // region spans several DCs. 'unknown' = placed before the region backfill.
    const foldRegions = (raw: any): any[] => {
      if (!Array.isArray(raw)) return [];
      const m = new Map<string, { region: string; running: number; cpu: number; ram: number }>();
      for (const e of raw) {
        const dc = e?.region;
        const pub = !dc || dc === 'unknown' ? 'unknown' : (publicRegionForDatacenter(dc) || dc);
        const cur = m.get(pub) || { region: pub, running: 0, cpu: 0, ram: 0 };
        cur.running += Number(e?.running) || 0;
        cur.cpu += Number(e?.cpu) || 0;
        cur.ram += Number(e?.ram) || 0;
        m.set(pub, cur);
      }
      return [...m.values()].sort((a, b) => b.running - a.running);
    };
    return c.json(camelizeAll(rows as any[]).map((row) => {
      // The shared snake_case converter intentionally only consumes letters,
      // so `_1h`/`_7d` survive. Normalize this route's numbered metrics rather
      // than changing every existing admin response as a side effect.
      const normalized = {
        ...row,
        created1h: row.created_1h,
        created24h: row.created_24h,
        inactiveReadyTemplates7d: row.inactiveReadyTemplates_7d,
        inactiveReadyTemplates30d: row.inactiveReadyTemplates_30d,
        safeInactiveReadyTemplates7d: row.safeInactiveReadyTemplates_7d,
        regions: foldRegions(row.regions),
      };
      delete normalized.created_1h;
      delete normalized.created_24h;
      delete normalized.inactiveReadyTemplates_7d;
      delete normalized.inactiveReadyTemplates_30d;
      delete normalized.safeInactiveReadyTemplates_7d;
      return normalized;
    }));
  })

  // Cluster overview — one fetch returns everything the dashboard needs.
  // Sandbox list excludes warm-pool VMs (they're not actionable from the panel).
  // Cluster-wide stats DO include pool VMs so the dashboard tiles tell the truth.
  // ?view=hosts or templates reads only that panel's data; the default retains
  // the full response for older clients. Templates are a global catalogue.
  .get('/overview.json', async (c) => {
    const view = c.req.query('view');
    const hostsOnly = view === 'hosts';
    const templatesOnly = view === 'templates';
    const full = !hostsOnly && !templatesOnly;
    const [hostRows, sbxRows, statsRows, tplRows, cmdRows, peers] = await Promise.all([
      // Hide lost hosts (no heartbeat for >5 min, marked by the reconciler)
      // that own nothing: the dashboard should show the live cluster, not
      // historical dev runs. Opt-in via ?include_lost=true for the graveyard.
      //
      // A lost host that still OWNS sandboxes is not graveyard, it is an
      // incident. On 2026-09-24 51.158.248.122 was lost from 15:41 to 20:01
      // holding 104 sandboxes, and the fleet page listed four healthy hosts:
      // the operator asked where the node was. So it stays listed, with its
      // lost badge, until nothing is left on it.
      // Stable ordering: region, zone, then host id (immutable). Previously
      // ordered by last_heartbeat DESC which shuffled every refresh — each
      // host heartbeats at its own 5-s offset, so whichever ticked most
      // recently sorted first and the row order ping-ponged in the
      // dashboard every poll. last_heartbeat freshness is still visible
      // in each row's hb_age field; row position now stays put.
      templatesOnly ? Promise.resolve([]) : (c.req.query('include_lost') === 'true'
        ? db.execute(sql`SELECT * FROM hosts ORDER BY region, zone, id`)
        : db.execute(sql`SELECT * FROM hosts h
                          WHERE h.state != 'lost'
                             OR EXISTS (SELECT 1 FROM sandboxes s
                                         WHERE s.host_id = h.id AND s.deleted_at IS NULL)
                          ORDER BY region, zone, id`)),
      full ? db.execute(sql`
        SELECT ${sql.raw(SANDBOX_LIST_COLS)} FROM sandboxes
         WHERE deleted_at IS NULL
           AND org_id != 'org_pool_warm_internal'
         ORDER BY created_at DESC LIMIT 200`) : Promise.resolve([]),
      full ? db.execute(sql`
        SELECT state, count(*)::int AS n FROM sandboxes
         WHERE deleted_at IS NULL
         GROUP BY state`) : Promise.resolve([]),
      // Exclude build_logs — multi-KB blob each, ~60 KiB total wasted on a
      // 50-row list view that doesn't render it. /v1/templates does the same.
      // build_spec is replaced by its stored size; see TEMPLATE_SPEC_SUMMARY.
      hostsOnly ? Promise.resolve([]) : db.execute(sql`SELECT id, org_id, name, version, region, kernel_path, rootfs_path,
                            default_cpu, default_ram_mb, default_disk_gb, state, content_hash,
                            image, entrypoint, ready_cmd, ${sql.raw(TEMPLATE_SPEC_SUMMARY)}, created_at
                       FROM templates ORDER BY created_at DESC LIMIT 50`),
      // Excludes payload + result — tenant env and build logs, never rendered.
      // See HOST_COMMAND_COLS.
      full ? db.execute(sql`SELECT ${sql.raw(HOST_COMMAND_LIST_COLS)} FROM host_commands ORDER BY created_at DESC LIMIT 50`) : Promise.resolve([]),
      !templatesOnly && wantsAllRegions(c) && process.env.PT_REGIONAL_API === '1' && fanoutPossible()
        ? fanOut(c, pickRegionalOverview) : Promise.resolve([]),
    ]);
    const stats: Record<string, number> = {};
    for (const r of statsRows as any[]) stats[r.state] = r.n;
    const overview = mergeRegionalOverview({
      // metadata.templatePresence as before, wherever the host's last presence beat put it (hostTemplatePresence.ts).
      hosts:     camelizeAll(hostRows as any[]).map(({ templatePresence, ...h }: any) => ({
        ...h,
        metadata: metadataWithPresence(h.metadata, templatePresence),
        gpus: hostGpus(h.metadata),
        publicRegion: publicRegionForDatacenter(h.region),
        controlPlaneSourceVersion: process.env.PT_SOURCE_VERSION ?? '',
        hostSourceVersions: (process.env.PT_HOST_SOURCE_VERSIONS ?? '').split(',').map(x => x.trim()).filter(Boolean),
      })),
      sandboxes: camelizeAll(sbxRows as any[]),
      templates: camelizeAll(tplRows as any[]),
      commands:  camelizeAll(cmdRows as any[]),
      stats,
      // The agent build a host SHOULD be running — the source version this CP
      // serves from /install/source.tar.gz. The hosts tab compares against it
      // instead of taking a majority vote of the fleet, which inverts as soon
      // as stale hosts outnumber fresh ones (2026-08-05: two hosts 11 commits
      // behind outvoted the one host on main, and the UI told the operator to
      // update the only current machine).
      sourceVersion: process.env.PT_SOURCE_VERSION ?? '',
      // The agent builds that are CURRENT for this source tree, as a set.
      //
      // sourceVersion alone is the wrong comparison for the badge: it bumps on
      // EVERY CP deploy, including commits touching no host code, so the whole
      // fleet instantly reads stale. Every commit after the last host-touching
      // one ships byte-identical host binaries, so deploy-bundle.sh publishes
      // [last host-touching commit .. HEAD] and a host matching ANY of them is
      // current. Empty (older CP) → the UI falls back to sourceVersion.
      hostSourceVersions: (process.env.PT_HOST_SOURCE_VERSIONS ?? '')
        .split(',').map((x) => x.trim()).filter(Boolean),
      now: new Date().toISOString(),
    }, peers);
    // A peer on the previous revision may return the full response to a view.
    if (!full) {
      overview.sandboxes = [];
      overview.commands = [];
      overview.stats = {};
      if (hostsOnly) overview.templates = [];
    }
    return c.json(overview);
  })

  // Operator catalogue includes quarantined regions. Customer availability is
  // still decided by /v1/regions (ready capacity AND the organization's grant).
  .get('/regions.json', (c) => c.json({ homeRegion: PT_HOME_REGION, regions: listRegions() }))

  // List orgs with their feature flags + active sandbox count. Lets the
  // operator see at a glance who has GPU access (or any future flag) and
  // who's actively using capacity. Reads from bauth_organization
  // (the legacy `orgs` table was dropped in migrations/bauth_cutover.sql).
  // Feature flags live in bauth_organization.metadata jsonb.
  .get('/orgs.json', async (c) => {
    const rows = await db.execute(sql`
      SELECT o.id, o.name, o.slug,
             COALESCE((o.metadata->>'gpuEnabled')::boolean, false) AS gpu_enabled,
             COALESCE((o.metadata->>'internal')::boolean, false) AS internal,
             o.created_at,
             COALESCE(s.active, 0)::int AS active_sandboxes,
             COALESCE(s.gpus_in_use, 0)::int AS gpus_in_use,
             -- Suspension, joined on the SAME expires_at > now() predicate the
             -- request path uses, so the admin list can never show a tenant as
             -- frozen after the freeze has already lapsed.
             (sus.org_id IS NOT NULL) AS suspended,
             -- Archived (soft-deleted): the panel hides these by default.
             EXISTS (SELECT 1 FROM org_tombstones t WHERE t.org_id = o.id) AS archived,
             sus.reason AS suspension_reason,
             sus.expires_at AS suspension_expires_at,
             sus.cleanup_grace_hours AS suspension_cleanup_grace_hours
        FROM bauth_organization o
   LEFT JOIN org_suspensions sus
          ON sus.org_id = o.id AND sus.expires_at > now()
   LEFT JOIN (
              -- THE ALLOCATED SET, stated verbatim as the live-disk partial indexes'
              -- predicate (and as capacitySampler.ts / orgPool.ts count it), so the
              -- planner reads only the ~100 sandboxes holding a host. With the old
              -- predicate (no 'archiving') it walked all 70k live rows of
              -- sandboxes_live_state_idx with a heap fetch each: 3.7 s on prod,
              -- 0.9 ms this way (2026-11-09). An archiving sandbox is not active.
              SELECT org_id, COUNT(*) AS active, COALESCE(SUM(gpus), 0) AS gpus_in_use
                FROM sandboxes
               WHERE deleted_at IS NULL AND state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')
               GROUP BY org_id
             ) s ON s.org_id = o.id
       WHERE o.id != 'org_pool_warm_internal'
        ORDER BY active DESC NULLS LAST, o.created_at DESC
        LIMIT 200
    `);
    return c.json(camelizeAll(rows as any[]).map(o => ({ ...o, maxTotalGpus: orgPoolLimits(o.id).maxTotalGpus, regionGrants: orgGrantedRegions(o.id), cellRuntime: cellRuntimeEnabled(o.id) })));
  })

  // One org's volume limits: the tier's values, the org's own overrides, the
  // effective result, and current usage. Writes go through PATCH /org-overrides.
  .get('/orgs/:id/volume-limits', async (c) => {
    const id = c.req.param('id');
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return c.json({ error: 'invalid organization id' }, 400);
    const d = volLimitsDetail(id);
    const [u] = await db.execute(sql`
      SELECT count(*)::int AS volumes, COALESCE(sum(unique_bytes), 0)::bigint AS stored_bytes
        FROM volumes WHERE org_id = ${id} AND driver = 'vold' AND deleted_at IS NULL AND mount_path IS DISTINCT FROM '/'
    `) as any[];
    return c.json({
      org_id: id, tier: d.tier, effective: d.effective, tier_defaults: d.tierDefaults, override: d.override,
      used: { volumes: Number(u?.volumes ?? 0), stored_bytes: Number(u?.stored_bytes ?? 0) },
    });
  })

  // EXPERIMENTAL GPU sandbox feature toggle (absent/false = off).
  // Stored in bauth_organization.metadata.gpuEnabled
  // beside the org's other keys (orgMetadata.ts).
  //   POST /internal/admin/orgs/:id/gpu-enabled  {"enabled": true|false}
  .post('/orgs/:id/gpu-enabled', async (c) => {
    const id = c.req.param('id');
    let body: any;
    try { body = await c.req.json(); }
    catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (typeof body?.enabled !== 'boolean') {
      return c.json({ error: 'body must be {"enabled": true|false}' }, 400);
    }
    const row = await setOrgPlatformKey(id, 'gpuEnabled', body.enabled);
    if (!row) return c.json({ error: 'org not found', org_id: id }, 404);
    // Audit so we can trace who flipped it and when.
    const auth = c.get('auth');
    await auditRaw({
      orgId: id, apiKeyId: auth?.apiKeyId ?? null,
      action: 'org.gpu_enabled_set', resourceType: 'org', resourceId: id,
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: { enabled: body.enabled, actor_role: auth?.role ?? 'unknown' },
    }, { sync: true });
    return c.json({ ok: true, org: { ...row, gpuEnabled: body.enabled } });
  })

  // Mark an org's usage as INTERNAL spend (Kortix's own orgs, demos, etc.) — its
  // usage is pulled out of finance revenue and reported separately as internal
  // spend, so the P&L reflects real external income. Stored in
  // bauth_organization.metadata.internal (jsonb merge, coexists with gpuEnabled).
  //   POST /internal/admin/orgs/:id/internal  {"enabled": true|false}
  .post('/orgs/:id/internal', async (c) => {
    const id = c.req.param('id');
    let body: any;
    try { body = await c.req.json(); }
    catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (typeof body?.enabled !== 'boolean') {
      return c.json({ error: 'body must be {"enabled": true|false}' }, 400);
    }
    const row = await setOrgPlatformKey(id, 'internal', body.enabled);
    if (!row) return c.json({ error: 'org not found', org_id: id }, 404);
    const auth = c.get('auth');
    await auditRaw({
      orgId: id, apiKeyId: auth?.apiKeyId ?? null,
      action: 'org.internal_set', resourceType: 'org', resourceId: id,
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: { enabled: body.enabled, actor_role: auth?.role ?? 'unknown' },
    }, { sync: true });
    return c.json({ ok: true, org: { ...row, internal: body.enabled } });
  })

  // Mark an org POSTPAID: it is billed like any customer (every meter debits its
  // balance), but a negative balance is money it owes rather than a reason to
  // refuse or stop it — see billingGate.ts. For a customer on an arrangement,
  // never for self-serve signups, which stay prepaid and stop at $0. Stored in
  // bauth_organization.metadata.postpaid (jsonb merge, beside internal).
  //   POST /internal/admin/orgs/:id/postpaid  {"enabled": true|false}
  .post('/orgs/:id/postpaid', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const id = c.req.param('id');
    let body: any;
    try { body = await c.req.json(); }
    catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (typeof body?.enabled !== 'boolean') {
      return c.json({ error: 'body must be {"enabled": true|false}' }, 400);
    }
    const row = await setOrgPlatformKey(id, 'postpaid', body.enabled);
    if (!row) return c.json({ error: 'org not found', org_id: id }, 404);
    // The credit gate's admit cache reads postpaid too (creditGateCache.ts).
    forgetCreditGate(id);
    await auditRaw({
      orgId: id, apiKeyId: auth?.apiKeyId ?? null,
      action: 'org.postpaid_set', resourceType: 'org', resourceId: id,
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: { enabled: body.enabled, actor_role: auth?.role ?? 'unknown' },
    }, { sync: true });
    return c.json({ ok: true, org: { ...row, postpaid: body.enabled } });
  })

  // ── Org suspension ──────────────────────────────────────────────────────────
  // A reversible freeze: the tenant keeps its data and its running sandboxes but
  // starts no new spend and mutates nothing until it lifts. The lever that was
  // missing between "do nothing" and "delete the org forever".
  //
  //   POST /internal/admin/orgs/:id/suspend
  //     { reason, expiresAt, cleanupGraceHours? }
  //   POST /internal/admin/orgs/:id/unsuspend
  //
  // expiresAt is REQUIRED and must be in the future: every read predicate carries
  // `expires_at > now()`, so the suspension lifts itself. There is deliberately
  // no indefinite suspension — an org you never intend to unfreeze should be
  // deleted, which is a different (and audited, and irreversible) operation.
  .post('/orgs/:id/suspend', async (c) => {
    const id = c.req.param('id');
    let raw: any;
    try { raw = await c.req.json(); }
    catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const parsed = z.object({
      reason: z.string().trim().min(1).max(500),
      expiresAt: z.string().datetime({ offset: true }),
      // 0 is meaningful (stop this org's sandboxes immediately), which is why
      // this is `.optional()` and not a falsy-defaulted number: `?? null` on a
      // 0 would silently turn "clean up now" into "never clean up".
      cleanupGraceHours: z.number().int().min(0).max(8760).optional(),
    }).safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: 'invalid body', detail: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) }, 400);
    }
    const { reason, expiresAt, cleanupGraceHours } = parsed.data;
    const expires = new Date(expiresAt);
    if (expires.getTime() <= Date.now()) {
      return c.json({ error: 'expiresAt must be in the future', code: 'invalid_expiry' }, 400);
    }

    // Check the org exists FIRST. The insert would fail on the FK anyway, but as
    // a raw 23503 rather than something an operator can read.
    const [org] = await db.select({ id: bauthOrganization.id, name: bauthOrganization.name })
      .from(bauthOrganization).where(eq(bauthOrganization.id, id)).limit(1);
    if (!org) return c.json({ error: 'org not found', org_id: id }, 404);

    const auth = c.get('auth');
    // Upsert: re-suspending an already-suspended org extends/edits it rather
    // than 409ing, which is what an operator adjusting a reason or a window
    // actually wants. suspended_at is left alone on conflict while the existing
    // suspension is ACTIVE — the cleanup grace clock runs from the ORIGINAL
    // suspension, so editing the reason can't silently hand the org a fresh
    // grace window. A LAPSED row (expires_at passed; lapsed rows are never
    // deleted) is not a suspension, so suspending again starts a new one and
    // its clock restarts. Keeping the old suspended_at there made a months-old
    // stamp count as the grace already served, and the next reconciler pass
    // stopped every running sandbox of the org with no grace at all.
    await db.execute(sql`
      INSERT INTO org_suspensions (org_id, reason, suspended_by, expires_at, cleanup_grace_hours)
      VALUES (${id}, ${reason}, ${auth?.userId ?? 'admin_token'}, ${expires.toISOString()}::timestamptz,
              ${cleanupGraceHours ?? null})
      ON CONFLICT (org_id) DO UPDATE
        SET suspended_at = CASE WHEN org_suspensions.expires_at <= now() THEN now()
                                ELSE org_suspensions.suspended_at END,
            reason = EXCLUDED.reason,
            suspended_by = EXCLUDED.suspended_by,
            expires_at = EXCLUDED.expires_at,
            cleanup_grace_hours = EXCLUDED.cleanup_grace_hours
    `);
    invalidateOrgSuspension(id);
    await auditRaw({
      orgId: id, apiKeyId: auth?.apiKeyId ?? null,
      action: 'org.suspended', resourceType: 'org', resourceId: id,
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: {
        reason, expires_at: expires.toISOString(),
        cleanup_grace_hours: cleanupGraceHours ?? null,
        actor_role: auth?.role ?? 'unknown',
      },
    }, { sync: true });
    return c.json({
      ok: true,
      org: { id: org.id, name: org.name },
      suspension: { reason, expiresAt: expires.toISOString(), cleanupGraceHours: cleanupGraceHours ?? null },
    });
  })

  .post('/orgs/:id/unsuspend', async (c) => {
    const id = c.req.param('id');
    // Idempotent by design: an operator hitting this twice, or lifting a
    // suspension that already expired on its own, is a success, not a 404.
    const r = await db.execute(sql`
      DELETE FROM org_suspensions WHERE org_id = ${id} RETURNING org_id
    `);
    const wasSuspended = (r as any[]).length > 0;
    invalidateOrgSuspension(id);
    if (wasSuspended) {
      const auth = c.get('auth');
      await auditRaw({
        orgId: id, apiKeyId: auth?.apiKeyId ?? null,
        action: 'org.unsuspended', resourceType: 'org', resourceId: id,
        actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
        metadata: { actor_role: auth?.role ?? 'unknown' },
      }, { sync: true });
    }
    return c.json({ ok: true, wasSuspended });
  })

  // ── Per-org storage purge ───────────────────────────────────────────────────
  // POST /internal/admin/orgs/:orgId/purge-storage
  //   body: { keepTemplateIds?: string[], includeRunning?: boolean (def false),
  //           dryRun?: boolean (def TRUE) }
  //
  // Efficiently reclaims a whole org's storage. The normal DELETE path only
  // sets template state='deprecated' + flips sandbox deleted_at, then leans on
  // the hourly sweepUnusedTemplateRootfs reaper (removes ~1 rootfs/run) + the
  // daily cas-gc — so an operator can't promptly reclaim an org that piled up
  // hundreds of templates + thousands of sandboxes (Kortix Dev). This op does
  // the DB soft-deletes AND enqueues host commands that free the disk NOW.
  //
  // Why it actually frees disk — the reflink→cas-gc chain:
  //   Every template/sandbox rootfs.ext4 is `cp --reflink`'d from a shared
  //   per-host cas-chunks store. Real reclaim = (1) remove the rootfs dirs so
  //   the reflinks drop (XFS decrements the block refcount), then (2) run cas-gc
  //   so chunks no longer referenced by ANY live manifest are freed. We enqueue,
  //   per host that holds the org's data: N × template.evict (rm templates/<dir>)
  //   + M × sandbox.delete (rm vms/<id> + snapshots/<id>) + a trailing cas.gc.
  //   Stateful templates additionally get template.drop_snapshot (their warm
  //   snapshot-templates/<name> dir isn't covered by the rootfs reaper).
  //
  // dryRun (default) mutates NOTHING — returns the PLAN (per-host counts + source
  // bytes that WOULD be purged). Set dryRun:false for the real run.
  //
  // Guardrails:
  //   - org id must resolve to a real bauth_organization (404 otherwise).
  //   - never purges a template/sandbox referenced by a LIVE (non-deleted)
  //     sandbox — running sandboxes are excluded unless includeRunning, and a
  //     template with any surviving live sandbox is skipped (kept) so its rootfs
  //     is never yanked out from under a booted VM.
  //   - refuses to purge the org's ONLY ready template unless keepTemplateIds
  //     explicitly names a keeper (so you don't accidentally leave the org with
  //     no bootable template). Pass keepTemplateIds:[] AND acknowledge by leaving
  //     it non-empty… i.e. to wipe everything, keep nothing runnable — the guard
  //     only trips when exactly one ready template would remain purgeable and no
  //     keeper was named; name it (or another) in keepTemplateIds to proceed.
  //   - audited (admin.org_purge_storage), dry-run and real both.
  .post('/orgs/:orgId/purge-storage', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const orgId = c.req.param('orgId');
    const Body = z.object({
      keepTemplateIds: z.array(z.string().min(1)).default([]),
      includeRunning:  z.boolean().default(false),
      dryRun:          z.boolean().default(true),
    });
    let body: z.infer<typeof Body>;
    try { body = Body.parse(await c.req.json().catch(() => ({}))); }
    catch (e: any) { return c.json({ error: e?.message ?? 'invalid body' }, 400); }
    const keep = new Set(body.keepTemplateIds);

    // Guardrail: org must exist.
    const [org] = await db.execute(sql`
      SELECT id, name FROM bauth_organization WHERE id = ${orgId} LIMIT 1`) as any[];
    if (!org) return c.json({ error: `org ${orgId} not found`, org_id: orgId }, 404);
    if (orgId === 'org_pool_warm_internal') {
      return c.json({ error: 'refusing to purge the internal warm-pool org' }, 400);
    }

    // ── Candidate templates. Non-deprecated (ready/building) rows owned by the
    // org, excluding keepers. A template is SKIPPED (kept) if any surviving
    // sandbox would still reference it after this purge — i.e. a live sandbox
    // that we're NOT deleting (running w/o includeRunning). We check that below
    // per-template. total_size_bytes = the source rootfs byte count = the bytes
    // the reflink source frees on eviction.
    const tplRows = await db.execute(sql`
      SELECT t.id, t.name, t.org_id, t.host_id, t.state, t.capture, t.rootfs_path,
             COALESCE(t.total_size_bytes, 0)::bigint AS total_size_bytes,
             -- live sandboxes on this template that would SURVIVE the purge
             -- (not deleted, and either running-with-includeRunning=false OR
             -- some non-purgeable state). If >0 → keep the template.
             (SELECT count(*)::int FROM sandboxes s
                WHERE s.template_id = t.id AND s.deleted_at IS NULL
                  AND NOT (s.state = 'failed-start' AND s.started_at IS NULL)
                  ${body.includeRunning ? sql`AND FALSE` : sql`AND s.state = 'running'`}
             ) AS surviving_refs
        FROM templates t
       WHERE t.org_id = ${orgId}
         AND t.state IN ('ready', 'building')
       ORDER BY t.created_at DESC
    `) as any[];

    // Ready-template count BEFORE purge (for the only-ready-template guard).
    const readyTotal = tplRows.filter(t => t.state === 'ready').length;
    const purgeTpls = tplRows.filter(t => !keep.has(t.id) && Number(t.surviving_refs) === 0);
    const keptForRefs = tplRows.filter(t => !keep.has(t.id) && Number(t.surviving_refs) > 0);
    const purgeReadyCount = purgeTpls.filter(t => t.state === 'ready').length;

    // Guardrail: don't leave the org with zero ready templates by accident.
    // Trips only when the org HAS ready templates, ALL of them are purgeable,
    // and the caller named no keeper — force them to be explicit.
    if (readyTotal > 0 && purgeReadyCount === readyTotal && keep.size === 0) {
      return c.json({
        error: `this would purge the org's only ${readyTotal} ready template(s), leaving it with none bootable; ` +
               `pass keepTemplateIds with at least one id to proceed (or confirm you really want them all gone)`,
        code: 'would_purge_all_ready_templates',
        ready_templates: tplRows.filter(t => t.state === 'ready').map(t => ({ id: t.id, name: t.name })),
      }, 409);
    }

    // ── Candidate sandboxes. Non-deleted rows owned by the org; running ones
    // excluded unless includeRunning. failed-start corpses that never ran have
    // no disk — skip (nothing to reclaim, and the reconciler ages them out).
    const sbxRows = await db.execute(sql`
      SELECT s.id, s.host_id, s.state, COALESCE(s.disk_gb, 0)::int AS disk_gb,
             COALESCE(s.snap_refs_rootfs_size, 0)::bigint AS snap_rootfs_size,
             COALESCE(s.snap_refs_mem_size, 0)::bigint AS snap_mem_size
        FROM sandboxes s
       WHERE s.org_id = ${orgId}
         AND s.deleted_at IS NULL
         AND NOT (s.state = 'failed-start' AND s.started_at IS NULL)
         ${body.includeRunning ? sql`` : sql`AND s.state != 'running'`}
    `) as any[];

    // Byte estimates. Templates: exact source rootfs bytes. Sandboxes: allocated
    // ext4 disk_gb (real CoW divergence is unknowable from the CP) + any stateful
    // stop-snap/backup snap-ref blobs we do know the size of.
    const tplBytes = purgeTpls.reduce((a, t) => a + Number(t.total_size_bytes), 0);
    const sbxBytes = sbxRows.reduce((a, s) =>
      a + Number(s.disk_gb) * 1024 * 1024 * 1024 + Number(s.snap_rootfs_size) + Number(s.snap_mem_size), 0);

    // Per-host breakdown — which host holds each template/sandbox rootfs. host_id
    // may be NULL for chunked (any-host) templates: those materialize lazily and
    // their rootfs sits on whichever host last spawned them; we enqueue the evict
    // on every ready host so the dir is dropped wherever it landed.
    const readyHostRows = await db.execute(sql`
      SELECT id, COALESCE(metadata->'snapshotTemplates', '[]'::jsonb) AS snaps FROM hosts WHERE state = 'ready'`) as any[];
    const readyHostIds = readyHostRows.map((h: any) => h.id as string);
    const perHost: Record<string, { templates: number; sandboxes: number }> = {};
    const bump = (hid: string | null, k: 'templates' | 'sandboxes') => {
      if (!hid) return;
      (perHost[hid] ??= { templates: 0, sandboxes: 0 })[k]++;
    };
    for (const t of purgeTpls) {
      if (t.host_id) bump(t.host_id, 'templates');
      else for (const h of readyHostIds) bump(h, 'templates'); // any-host chunked → all
    }
    for (const s of sbxRows) bump(s.host_id, 'sandboxes');

    const plan = {
      org_id: orgId,
      org_name: org.name ?? null,
      include_running: body.includeRunning,
      keep_template_ids: [...keep],
      templates: {
        purge: purgeTpls.map(t => ({ id: t.id, name: t.name, state: t.state, host_id: t.host_id, capture: t.capture, bytes: Number(t.total_size_bytes) })),
        kept_for_live_refs: keptForRefs.map(t => ({ id: t.id, name: t.name, surviving_refs: Number(t.surviving_refs) })),
        purge_count: purgeTpls.length,
      },
      sandboxes: {
        purge_count: sbxRows.length,
        by_state: sbxRows.reduce((m: Record<string, number>, s: any) => (m[s.state] = (m[s.state] ?? 0) + 1, m), {}),
      },
      estimated_bytes: { templates: tplBytes, sandboxes: sbxBytes, total: tplBytes + sbxBytes },
      per_host: perHost,
      dry_run: body.dryRun,
    };

    // Audit the intent (dry-run + real). Real run's outcome is re-audited below.
    await auditRaw({
      orgId, apiKeyId: auth?.apiKeyId ?? null,
      action: 'admin.org_purge_storage', resourceType: 'org', resourceId: orgId,
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: {
        dry_run: body.dryRun, include_running: body.includeRunning,
        keep_template_ids: [...keep],
        templates_purged: purgeTpls.length, sandboxes_purged: sbxRows.length,
        estimated_bytes_total: tplBytes + sbxBytes,
        actor_role: auth?.role ?? 'unknown',
      },
    }, { sync: true });

    if (body.dryRun) return c.json({ ...plan, message: 'DRY RUN — nothing mutated. Re-POST with {"dryRun": false} to execute.' });

    // ── Real run. Mutate the DB, then enqueue host commands to free disk. ────
    const { enqueueHostCommand } = await import('../hostCommandPolicy');
    const dirNameFor = (t: any): string =>
      (t.org_id == null ? t.name : `${String(t.org_id).toLowerCase()}__${t.name}`);

    let commandsEnqueued = 0;

    // (a) deprecate templates + free their names (mirrors DELETE /v1/templates/:id
    //     naming so a same-name rebuild isn't blocked forever) and enqueue evicts.
    for (const t of purgeTpls) {
      const freedName = `${t.name}__purged_${String(t.id).slice(4, 12)}`;
      await db.execute(sql`
        UPDATE templates SET state = 'deprecated', name = ${freedName} WHERE id = ${t.id}`);
      const dir = dirNameFor(t);
      const targets = t.host_id ? [t.host_id] : readyHostIds; // any-host chunked → every ready host
      for (const hid of targets) {
        await enqueueHostCommand({ hostId: hid, sandboxId: null, op: 'template.evict', payload: { name: dir } });
        commandsEnqueued++;
      }
      // Stateful captures also carry a warm snapshot dir on every host.
      // With every burst capture of it the host reports (seedBaker.ts snapshotDropNames).
      if (t.capture === 'stateful') {
        for (const h of readyHostRows) {
          for (const name of snapshotDropNames(`stateful-${t.id}`, h.snaps)) {
            await enqueueHostCommand({ hostId: h.id, sandboxId: null, op: 'template.drop_snapshot', payload: { name } });
            commandsEnqueued++;
          }
        }
      }
    }

    // (b) soft-delete sandboxes + enqueue sandbox.delete (rm vms/<id> + snapshots/<id>).
    for (const s of sbxRows) {
      // DESTROY(admin-purge-org-storage): an operator explicitly asking to reclaim
      // ONE named org, dry-run first and audited.
      await db.execute(sql`
        UPDATE sandboxes SET deleted_at = NOW(), state = 'deleted'
         WHERE id = ${s.id} AND deleted_at IS NULL`);
      if (s.host_id) {
        await enqueueHostCommand({ destroys: 'admin-purge-org-storage', hostId: s.host_id, sandboxId: s.id, op: 'sandbox.delete', payload: { sandboxId: s.id } });
        commandsEnqueued++;
      }
    }

    // (b2) durable snapshots (snapshotsDurable.ts) outlive their sandbox, so the
    //     deletes above keep them on the host. Reclaiming the org's storage takes
    //     them too: each one's bill settled and its row removed in one
    //     transaction, then its host told to remove the dir.
    const durableRows = await db.execute(sql`
      SELECT s.id, s.sandbox_id, COALESCE(s.host_id, sb.host_id) AS holder
        FROM snapshots s JOIN sandboxes sb ON sb.id = s.sandbox_id
       WHERE sb.org_id = ${orgId} AND s.durable`) as any[];
    let durableDeleted = 0;
    if (durableRows.length) {
      const { snapshotSettleCtx, settleSnapshotTx } = await import('../snapshotMetering');
      const { shipKeys } = await import('../billingSettlementShip');
      const meterCtx = await snapshotSettleCtx([orgId]);
      for (const d of durableRows) {
        const keys = await db.transaction(async (tx) => {
          const owed = meterCtx ? await settleSnapshotTx(tx, d.id, Date.now(), meterCtx) : [];
          await tx.delete(snapshots).where(eq(snapshots.id, d.id));
          return owed;
        });
        if (keys.length) await shipKeys(keys);
        if (d.holder) {
          await enqueueHostCommand({ hostId: d.holder, sandboxId: d.sandbox_id, op: 'snapshot.delete', payload: { sandboxId: d.sandbox_id, snapshotId: d.id } });
          commandsEnqueued++;
        }
        durableDeleted++;
      }
    }

    // (c) trailing cas.gc on every host we touched — reclaims the chunks the
    //     now-removed rootfs files uniquely referenced. Enqueued LAST so the
    //     evict/delete RemoveAll's land first (host processes its queue in order).
    const touchedHosts = new Set<string>();
    for (const t of purgeTpls) { if (t.host_id) touchedHosts.add(t.host_id); else readyHostIds.forEach(h => touchedHosts.add(h)); }
    for (const s of sbxRows) if (s.host_id) touchedHosts.add(s.host_id);
    for (const hid of touchedHosts) {
      await enqueueHostCommand({ hostId: hid, sandboxId: null, op: 'cas.gc', payload: {} });
      commandsEnqueued++;
    }

    return c.json({
      ...plan,
      dry_run: false,
      executed: {
        templates_deprecated: purgeTpls.length,
        durable_snapshots_deleted: durableDeleted,
        sandboxes_deleted: sbxRows.length,
        host_commands_enqueued: commandsEnqueued,
        cas_gc_hosts: [...touchedHosts],
      },
      message: `purged: ${purgeTpls.length} template(s) deprecated + ${sbxRows.length} sandbox(es) deleted; ` +
               `${commandsEnqueued} host command(s) enqueued (template.evict + sandbox.delete + cas.gc). ` +
               `Disk frees as hosts drain their queue; watch GET /internal/admin/commands.json.`,
    });
  })

  // ── Runtime config + feature flags (src/config.ts) ─────────────────────────
  // GET every key with its effective value, default, source (db|default), bounds.
  .get('/config.json', (c) => c.json({ config: effectiveConfig() }))

  // POST /internal/admin/vol/gc/run  {org_id?, retention?, dry_run?, now_ms?, wait?, retain_volume?}
  // Volumes v1 GC on demand: the retention pass (hourly on the region leader)
  // then the block sweep (daily) for one org, or every org under the sweep
  // lease. A big org's sweep takes minutes, so this answers 202 with a run id
  // at once; poll GET /vol/gc/run/:id (state running|done|failed, the sweeps
  // when done, shards_done while one org runs). 409 while another sweep holds
  // the lease. wait: true holds the request for the result (200), as before.
  // now_ms runs this pass at another clock (a rig proving the 48 h
  // trash cycle); the sweep still keeps anything an active intent or the live
  // set holds, so it can only reclaim what is unreachable. One org at now_ms
  // records no progress, bill or reach (gc.ts sweepOrgHoldingLease).
  // retain_volume runs that one volume's turn of the hourly pass and nothing
  // else: read only if the pass would, answered at once as {retention:
  // {volumes: 0|1, expired}}, no sweep and no lease.
  .post('/vol/gc/run', async (c) => {
    const body = z.object({
      org_id: z.string().min(1).max(128).optional(), retention: z.boolean().default(true),
      dry_run: z.boolean().default(false), now_ms: z.number().int().positive().optional(), wait: z.boolean().default(false),
      retain_volume: z.string().min(1).max(128).optional(),
    }).safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '), code: 'bad_request' }, 400);
    const { org_id: orgId, retention, dry_run: dryRun, now_ms: nowMs, wait, retain_volume: retainOne } = body.data;
    const gc = await import('../vol/gc');
    if (retainOne) return c.json({ retention: await gc.retainVolumeIfDue(retainOne, nowMs) });
    // One org: under the sweep lease, never beside the real run (gc.ts acquireOrgSweep).
    const run = await gc.startAdminGc({ org: orgId, retention, dryRun, now: nowMs });
    if (!run) return c.json({ error: 'block sweep running: try again when it ends', code: 'conflict' }, 409);
    const auth = c.get('auth');
    await auditRaw({
      orgId: orgId ?? null, apiKeyId: auth?.apiKeyId ?? null,
      action: 'volume.gc.run', resourceType: 'volume', resourceId: orgId ?? '*',
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: { dry_run: dryRun, retention, now_ms: nowMs ?? null, run_id: run.id, actor_role: auth?.role ?? 'unknown' },
    }, { sync: true });
    if (wait) {
      for (;;) {
        const st = await gc.adminGcStatus(run.id);
        if (st && st.state !== 'running') {
          if (st.state === 'failed') return c.json({ error: st.error ?? 'failed', code: 'internal', run_id: run.id }, 500);
          return c.json({ retention: st.retained ?? null, sweeps: st.sweeps ?? [] });
        }
        await Bun.sleep(500);
      }
    }
    return c.json({ run_id: run.id, state: 'running', status_url: `/internal/admin/vol/gc/run/${run.id}` }, 202);
  })

  // GET /internal/admin/vol/stored-budget-alerts/preview?org_id=&budget_gib=
  // What the stored-bytes alert pass would decide for an org that has not been
  // mailed yet (vol/storedBudgetAlerts.ts). Sends nothing and records nothing.
  .get('/vol/stored-budget-alerts/preview', async (c) => {
    const body = z.object({ org_id: z.string().min(1).max(128), budget_gib: z.coerce.number().positive().optional() }).safeParse(c.req.query());
    if (!body.success) return c.json({ error: body.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '), code: 'bad_request' }, 400);
    const out = await (await import('../vol/storedBudgetAlerts')).previewStoredAlert(body.data.org_id, body.data.budget_gib);
    return out ? c.json(out) : c.json({ error: 'this org has no stored-bytes budget', code: 'not_found' }, 404);
  })

  // GET /internal/admin/vol/gc/run/:id: a gc/run's state, result and progress.
  .get('/vol/gc/run/:id', async (c) => {
    const st = await (await import('../vol/gc')).adminGcStatus(c.req.param('id'));
    if (!st) return c.json({ error: 'run not found', code: 'not_found' }, 404);
    return c.json(st, st.state === 'running' ? 202 : 200);
  })

  // POST /internal/admin/vol/storage {volumes, org_id?, sweep?}
  // What a set of volumes stores (P5, docs/internal/volume-node-share-plan.md):
  // each one's storage format, logical bytes and billed unique bytes (each
  // object charged once, to the oldest volume that reaches it, as the block
  // sweep measures them). sweep: run the org's block sweep first, so the
  // numbers are current (it reclaims only what the trash window allows).
  // volumes are names or ids in org_id (default: the caller's org).
  .post('/vol/storage', async (c) => {
    const body = z.object({
      volumes: z.array(z.string().min(1).max(128)).min(1).max(200), org_id: z.string().min(1).max(64).optional(),
      sweep: z.boolean().default(false),
    }).safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '), code: 'bad_request' }, 400);
    const auth = c.get('auth');
    const orgId = body.data.org_id ?? auth?.orgId;
    if (!orgId) return c.json({ error: 'org_id required', code: 'bad_request' }, 400);
    const { resolveVolume, volumeFormat } = await import('../vol/service');
    const sweep = body.data.sweep ? await (await import('../vol/gc')).sweepOrgHoldingLease(orgId) : null;
    if (body.data.sweep && !sweep) return c.json({ error: 'block sweep running: try again when it ends', code: 'conflict' }, 409);
    const out: Array<Record<string, unknown>> = [];
    for (const name of body.data.volumes) {
      const v = await resolveVolume(orgId, name);
      if (!v) return c.json({ error: `volume ${name} not found in ${orgId}`, code: 'not_found' }, 404);
      out.push({ id: v.id, name: v.name, format: volumeFormat(v), logical_bytes: Number(v.logicalBytes), unique_bytes: Number(v.uniqueBytes),
        file_count: Number(v.fileCount), head_commit_id: v.headCommitId, swept_at: v.sweptAt ? new Date(v.sweptAt).toISOString() : null });
    }
    const logical = out.reduce((a, v) => a + Number(v.logical_bytes), 0);
    const unique = out.reduce((a, v) => a + Number(v.unique_bytes), 0);
    // A sweep run here reclaims and bills like the daily one: audited as gc/run is.
    await auditRaw({
      orgId, apiKeyId: auth?.apiKeyId ?? null, action: 'volume.storage.read', resourceType: 'volume', resourceId: orgId,
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: { volumes: out.length, sweep: body.data.sweep, actor_role: auth?.role ?? 'unknown' },
    }, { sync: true });
    return c.json({ org_id: orgId, sweep, volumes: out, totals: { logical_bytes: logical, unique_bytes: unique, ratio: unique ? +(logical / unique).toFixed(2) : null } });
  })

  // GET /internal/admin/vol/legacy: rows of the retired volume engines still
  // live (by type, driver and state). Gate the prod roll on it: every one is
  // either imported into a v1 volume and retired, or deliberately given up.
  // POST /internal/admin/vol/prewarm {volume, org_id?, host_id, ref?, wait?, drop?, max_bytes?}
  // (vol/prewarm.ts): send volume.prewarm for one volume commit (head unless
  // ref) to one host now, whatever flags.vol_prewarm_enabled says. wait
  // returns the host's result (blocks, fetched, metaMs, elapsedMs); drop
  // empties that host's cache of the image instead (a benchmark's cold node).
  // volume is a name or id in org_id (default: the caller's org).
  .post('/vol/prewarm', async (c) => {
    const body = z.object({
      volume: z.string().min(1).max(128), org_id: z.string().min(1).max(64).optional(), host_id: z.string().min(1).max(64),
      ref: z.string().min(1).max(128).optional(), wait: z.boolean().default(false), drop: z.boolean().default(false),
      max_bytes: z.number().int().min(1 << 20).max(2 ** 40).optional(),
    }).safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '), code: 'bad_request' }, 400);
    const auth = c.get('auth');
    const orgId = body.data.org_id ?? auth?.orgId;
    if (!orgId) return c.json({ error: 'org_id required', code: 'bad_request' }, 400);
    const { resolveVolume, resolveRef } = await import('../vol/service');
    const { refOf } = await import('../vol/commits');
    const vol = await resolveVolume(orgId, body.data.volume);
    if (!vol) return c.json({ error: 'volume not found', code: 'not_found' }, 404);
    const commit = await resolveRef(vol, body.data.ref ?? 'head');
    if (!commit) return c.json({ error: 'ref not found', code: 'not_found' }, 404);
    const pw = await import('../vol/prewarm');
    if (!(await pw.hostTakesPrewarm(body.data.host_id))) return c.json({ error: 'the host does not run volume.prewarm (heartbeat volPrewarmV)', code: 'conflict' }, 409);
    const id = await pw.prewarmVolumeOnHost({ hostId: body.data.host_id, orgId, volumeId: vol.id, commit: refOf(commit), format: Number(vol.volFormat ?? 1) },
      { force: true, drop: body.data.drop, maxBytes: body.data.max_bytes });
    if (!id) return c.json({ error: 'could not queue volume.prewarm', code: 'unavailable' }, 503);
    await auditRaw({
      orgId, apiKeyId: auth?.apiKeyId ?? null, action: 'volume.prewarm', resourceType: 'volume', resourceId: vol.id,
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: { host_id: body.data.host_id, commit_id: commit.id, drop: body.data.drop, actor_role: auth?.role ?? 'unknown' },
    }, { sync: true });
    if (!body.data.wait) return c.json({ command_id: id, commit_id: commit.id, state: 'queued' }, 202);
    const { waitForCommand } = await import('./_helpers');
    const done = await waitForCommand(id, 330_000);
    if (!done) return c.json({ command_id: id, commit_id: commit.id, state: 'running' }, 202);
    return c.json({ command_id: id, commit_id: commit.id, state: done.status, ...(done.errorMessage ? { error: done.errorMessage } : {}), result: done.result ?? null },
      done.status === 'done' ? 200 : 502);
  })

  // PUT /internal/admin/vol/mounts/:id/rpo {target_s: seconds | -1 | null}
  // (vol/rpoOverride.ts): override one live mount's bounded RPO now, without a
  // restart. -1 turns it off for that mount (no throttle; unsaved data is then
  // unbounded), null goes back to the configured target. Kept for the mount's
  // next open. Answers the target sent to the host and its command id.
  .put('/vol/mounts/:id/rpo', async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const target = (raw as { target_s?: unknown })?.target_s;
    const { validRpoOverride, setMountRpoOverride, RPO_OVERRIDE_MIN_S, RPO_OVERRIDE_MAX_S } = await import('../vol/rpoOverride');
    if (target === undefined || !validRpoOverride(target)) {
      return c.json({ error: `target_s: seconds (${RPO_OVERRIDE_MIN_S}..${RPO_OVERRIDE_MAX_S}), -1 (off) or null (the configured target)`, code: 'bad_request' }, 400);
    }
    const res = await setMountRpoOverride(c.req.param('id'), target);
    if (!res.ok) return c.json({ error: res.error, code: res.code }, res.code === 'not_found' ? 404 : 409);
    const auth = c.get('auth');
    await auditRaw({
      orgId: auth?.orgId ?? null, apiKeyId: auth?.apiKeyId ?? null, action: 'volume.rpo_override', resourceType: 'volume_mount', resourceId: res.mountId,
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: { target_s: target, effective_s: res.target, host_id: res.hostId, command_id: res.commandId, actor_role: auth?.role ?? 'unknown' },
    }, { sync: true });
    return c.json({ mount_id: res.mountId, override_s: res.override, target_s: res.target, host_id: res.hostId, command_id: res.commandId });
  })

  // POST /internal/admin/vol/mounts/:id/discard {confirm_data_loss: true, reason, wait?}
  // (vol/discardMount.ts): drop an unflushed or lost mount generation's local
  // state on its host, with every write it holds that no commit saved. For a
  // mount whose commit can never land (it retries for as long as its host
  // keeps it) or whose state its host could not load. The row then ends as a
  // lost mount does: a live sandbox's next start remounts the volume at head.
  // Irreversible: refused without confirm_data_loss=true and a reason, and
  // audited with what it drops. wait (default) answers once the host ran it.
  .post('/vol/mounts/:id/discard', async (c) => {
    const body = z.object({
      confirm_data_loss: z.literal(true, { message: 'confirm_data_loss must be true: the mount\'s unsaved writes are deleted and can not be recovered' }),
      reason: z.string().trim().min(3).max(500),
      wait: z.boolean().default(true),
    }).safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '), code: 'bad_request' }, 400);
    const { discardMount } = await import('../vol/discardMount');
    const res = await discardMount(c.req.param('id'), body.data.reason);
    if (!res.ok) return c.json({ error: res.error, code: res.code }, res.status);
    const m = res.mount;
    const auth = c.get('auth');
    await auditRaw({
      orgId: m.orgId, apiKeyId: auth?.apiKeyId ?? null, action: 'volume.mount.discard', resourceType: 'volume_mount', resourceId: m.id,
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: { volume_id: m.volumeId, sandbox_id: m.sandboxId, host_id: m.hostId, generation: Number(m.generation), state: m.state,
        dirty_bytes: Number(m.dirtyBytes ?? 0), last_commit_id: m.lastCommitId ?? null, error: m.error ?? null,
        reason: body.data.reason, command_id: res.commandId, data_lost: res.dataLost, actor_role: auth?.role ?? 'unknown' },
    }, { sync: true });
    const base = { mount_id: m.id, volume_id: m.volumeId, host_id: m.hostId, generation: Number(m.generation), command_id: res.commandId, data_lost: res.dataLost };
    if (!body.data.wait) return c.json({ ...base, state: 'queued' }, 202);
    const { waitForCommand } = await import('./_helpers');
    const done = await waitForCommand(res.commandId, 600_000);
    if (!done) return c.json({ ...base, state: 'running' }, 202);
    const { volumeMounts } = await import('../db/schema');
    const [after] = await db.select({ state: volumeMounts.state, unmountedAt: volumeMounts.unmountedAt }).from(volumeMounts).where(eq(volumeMounts.id, m.id)).limit(1);
    return c.json({ ...base, state: done.status, ...(done.errorMessage ? { error: done.errorMessage } : {}), result: done.result ?? null,
      mount_state: after?.state ?? null, mount_ended: !!after?.unmountedAt }, done.status === 'done' ? 200 : 502);
  })

  // POST /internal/admin/vol/convert {volume, org_id?, host_id?, wait?, verify_only?,
  // allow_root?, batch_blocks?, parallel?} (vol/convert.ts): convert one format 1
  // volume to format 2. A host writes recipes and packs for the head image and
  // verifies every block byte for byte; the control plane then flips vol_format
  // in one guarded statement (head unchanged, no mount). Idempotent: a converted
  // volume answers state=converted, a running conversion is joined, a verified
  // one that was never flipped is flipped. wait returns the host's result (with
  // the flip's outcome in volume.vol_format). A volume held by anything but
  // live writers the flip can move, a root disk (unless allow_root) and a
  // head not yet durable are refused. finish: convert a format 2 volume's
  // head again (the last step of a live conversion; leaves stored recipes
  // as they are, verifies every block, flips nothing).
  .post('/vol/convert', async (c) => {
    const body = z.object({
      volume: z.string().min(1).max(128), org_id: z.string().min(1).max(64).optional(), host_id: z.string().min(1).max(64).optional(),
      wait: z.boolean().default(false), verify_only: z.boolean().default(false), allow_root: z.boolean().default(false),
      batch_blocks: z.number().int().min(1).max(4096).optional(), parallel: z.number().int().min(1).max(8).optional(),
      finish: z.boolean().default(false),
    }).safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '), code: 'bad_request' }, 400);
    const auth = c.get('auth');
    const orgId = body.data.org_id ?? auth?.orgId;
    if (!orgId) return c.json({ error: 'org_id required', code: 'bad_request' }, 400);
    const { resolveVolume } = await import('../vol/service');
    const vol = await resolveVolume(orgId, body.data.volume);
    if (!vol) return c.json({ error: 'volume not found', code: 'not_found' }, 404);
    const cv = await import('../vol/convert');
    const started = await cv.startConversion(vol, {
      hostId: body.data.host_id ?? null, verifyOnly: body.data.verify_only, allowRoot: body.data.allow_root,
      batchBlocks: body.data.batch_blocks, parallel: body.data.parallel, finish: body.data.finish,
    });
    if (!started.ok) return c.json({ error: started.refusal.error, code: started.refusal.code }, started.refusal.status);
    if (started.state === 'converted' || started.state === 'flipped') {
      return c.json({ state: started.state, vol_format: started.volFormat, volume_id: vol.id });
    }
    await auditRaw({
      orgId, apiKeyId: auth?.apiKeyId ?? null, action: 'volume.convert.request', resourceType: 'volume', resourceId: vol.id,
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: { host_id: started.hostId, command_id: started.commandId, commit_id: started.commitId, verify_only: body.data.verify_only, finish: body.data.finish, actor_role: auth?.role ?? 'unknown' },
    }, { sync: true });
    const base = { volume_id: vol.id, command_id: started.commandId, host_id: started.hostId, commit_id: started.commitId };
    if (!body.data.wait) return c.json({ ...base, state: started.state }, 202);
    const { waitForCommand } = await import('./_helpers');
    const done = await waitForCommand(started.commandId, 600_000);
    if (!done) return c.json({ ...base, state: 'running' }, 202);
    // The completion flipped the volume (or did not) before it answered us.
    const { volumes } = await import('../db/schema');
    const [after] = await db.select({ f: volumes.volFormat, head: volumes.headCommitId }).from(volumes).where(eq(volumes.id, vol.id)).limit(1);
    return c.json({ ...base, state: done.status, vol_format: Number(after?.f ?? 1), head_commit_id: after?.head ?? null,
      ...(done.errorMessage ? { error: done.errorMessage } : {}), result: done.result ?? null }, done.status === 'done' ? 200 : 502);
  })

  // POST /internal/admin/vol/drive-to-shared: move block drives (sync_mode
  // 'drive') onto shared volumes in place, live (vol/driveToShared.ts,
  // docs/internal/drive-to-shared.md). A run in this process: `volumes` (ids)
  // or `org_ids` (in that order, smallest drive first), at most `max`,
  // `parallel` volumes at once. `rollback` moves converted ones back.
  // `dry_run` lists what a run would take; a volume named in `volumes` that
  // has its own retention is listed with blocked "own_retention" (a run
  // stops it at the check). GET …/:id reads a run; POST
  // …/:id/stop stops it after the volumes in flight.
  .post('/vol/drive-to-shared', async (c) => {
    const body = z.object({
      volumes: z.array(z.string().min(1).max(128)).max(5000).optional(), org_ids: z.array(z.string().min(1).max(64)).max(50).optional(),
      max: z.number().int().min(1).max(100_000).optional(), parallel: z.number().int().min(1).max(8).optional(),
      copy_parallel: z.number().int().min(1).max(16).optional(), rollback: z.boolean().default(false), dry_run: z.boolean().default(false),
      fail_at: z.enum(['copy', 'attach']).optional(),
    }).safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '), code: 'bad_request' }, 400);
    const b = body.data;
    if (!b.volumes?.length && !b.org_ids?.length) return c.json({ error: 'name volumes or org_ids', code: 'bad_request' }, 400);
    const d2s = await import('../vol/driveToShared');
    if (b.dry_run) return c.json({ candidates: await d2s.listDriveCandidates({ orgs: b.org_ids, only: b.volumes, limit: b.max, rollback: b.rollback }) });
    const run = d2s.startDriveBatch({ orgs: b.org_ids, only: b.volumes, max: b.max, parallel: b.parallel, copyParallel: b.copy_parallel, rollback: b.rollback, failAt: b.fail_at });
    const auth = c.get('auth');
    await auditRaw({
      orgId: b.org_ids?.length === 1 ? b.org_ids[0]! : null, apiKeyId: auth?.apiKeyId ?? null, action: b.rollback ? 'volume.drive_to_shared.rollback' : 'volume.drive_to_shared',
      resourceType: 'volume', resourceId: b.volumes?.length === 1 ? b.volumes[0]! : '*', actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: { run_id: run.id, volumes: b.volumes?.slice(0, 50) ?? null, org_ids: b.org_ids ?? null, max: b.max ?? null, actor_role: auth?.role ?? 'unknown' },
    }, { sync: true });
    return c.json({ run_id: run.id, state: run.state, status_url: `/internal/admin/vol/drive-to-shared/${run.id}` }, 202);
  })
  .get('/vol/drive-to-shared/:id', async (c) => {
    const run = (await import('../vol/driveToShared')).driveBatch(c.req.param('id'));
    return run ? c.json(run) : c.json({ error: 'no such run in this process', code: 'not_found' }, 404);
  })
  .post('/vol/drive-to-shared/:id/stop', async (c) => {
    const ok = (await import('../vol/driveToShared')).stopDriveBatch(c.req.param('id'));
    if (!ok) return c.json({ error: 'no such running run', code: 'not_found' }, 404);
    const auth = c.get('auth');
    await auditRaw({
      orgId: null, apiKeyId: auth?.apiKeyId ?? null, action: 'volume.drive_to_shared.stop', resourceType: 'volume', resourceId: c.req.param('id'),
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok', metadata: { run_id: c.req.param('id'), actor_role: auth?.role ?? 'unknown' },
    }, { sync: true });
    return c.json({ stopping: true });
  })

  .get('/vol/legacy', async (c) => {
    const { legacyVolumeInventory } = await import('../vol/service');
    return c.json({ legacy: await legacyVolumeInventory() });
  })

  // POST /internal/admin/vol/legacy/:id/import {name, adopt?}: the v1 volume
  // a legacy volume's data is copied into (import-legacy-juicefs-volume.sh
  // calls it before copying). Created with the billing hand-off: the legacy
  // row's billing ends at the instant the v1 volume's starts, and the audit
  // event links the two. `adopt` takes over an existing v1 volume of that name.
  .post('/vol/legacy/:id/import', async (c) => {
    const { importLegacyVolume, serializeVolume } = await import('../vol/service');
    const { VolConflict } = await import('../vol/commits');
    const body = await c.req.json().catch(() => ({})) as { name?: unknown; adopt?: unknown };
    if (typeof body.name !== 'string' || !body.name) return c.json({ error: 'name is required', code: 'bad_request' }, 400);
    const auth = c.get('auth');
    let r;
    try {
      r = await importLegacyVolume(c.req.param('id'), body.name, { adopt: body.adopt === true, author: { kind: 'system', id: null } });
    } catch (e) {
      if (e instanceof VolConflict) return c.json({ error: e.message, code: e.code, ...e.extra }, e.status as any);
      throw e;
    }
    await auditRaw({
      orgId: r.legacy.orgId, apiKeyId: auth?.apiKeyId ?? null,
      action: 'volume.legacy.import', resourceType: 'volume', resourceId: r.volume.id,
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: { legacy_volume_id: r.legacy.id, legacy_driver: r.legacy.driver, v1_volume_id: r.volume.id, created: r.created,
        billing_handoff_at: r.at.toISOString(), actor_role: auth?.role ?? 'unknown' },
    }, { sync: true });
    return c.json({ volume: serializeVolume(r.volume), legacy_volume_id: r.legacy.id, created: r.created, billing_handoff_at: r.at.toISOString() }, r.created ? 201 : 200);
  })

  // POST /internal/admin/vol/legacy/:id/retire {v1_volume_id?}: mark one
  // legacy row retired (after import-legacy-juicefs-volume.sh copied it into
  // a v1 volume). It stays listed read-only as retired and bills nothing; any
  // billing interval it still had ends at that instant. Idempotent.
  .post('/vol/legacy/:id/retire', async (c) => {
    const { retireLegacyVolume } = await import('../vol/service');
    const body = await c.req.json().catch(() => ({})) as { v1_volume_id?: unknown };
    const r = await retireLegacyVolume(c.req.param('id'));
    if (!r) return c.json({ error: 'no live legacy volume with that id', code: 'volume_not_found' }, 404);
    const { row, at } = r;
    const auth = c.get('auth');
    await auditRaw({
      orgId: row.orgId, apiKeyId: auth?.apiKeyId ?? null,
      action: 'volume.legacy.retire', resourceType: 'volume', resourceId: row.id,
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: { driver: row.driver, type: row.type, name: row.name, billing_ended_at: at.toISOString(),
        v1_volume_id: typeof body.v1_volume_id === 'string' ? body.v1_volume_id.slice(0, 64) : null, actor_role: auth?.role ?? 'unknown' },
    }, { sync: true });
    return c.json({ id: row.id, state: row.state, billing_ended_at: at.toISOString() });
  })

  // POST /internal/admin/vol/templates/:id/guest-caps/reset: forget what was
  // observed about a template's guest (templates.guest_caps), so creates and
  // attaches with volumes stop being refused 409 template_lacks_volume_support
  // and the next boot of that template observes it again.
  .post('/vol/templates/:id/guest-caps/reset', async (c) => {
    const { resetGuestCaps } = await import('../vol/mounts');
    const ok = await resetGuestCaps(c.req.param('id'));
    if (!ok) return c.json({ error: 'template not found', code: 'not_found' }, 404);
    const auth = c.get('auth');
    await auditRaw({
      orgId: null, apiKeyId: auth?.apiKeyId ?? null,
      action: 'template.guest_caps.reset', resourceType: 'template', resourceId: c.req.param('id'),
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: { actor_role: auth?.role ?? 'unknown' },
    }, { sync: true });
    return c.json({ id: c.req.param('id'), guest_caps: null });
  })

  // GET /internal/admin/vol/volumes/:id/merge-queue: where a volume's writes
  // are stuck. API writes and mount commits queue behind the merge FIFO, and a
  // detach waits for its final commit's merge: this names the job at the
  // FIFO's head, its failures and backoff, the command and host running it,
  // the open intents and the mounts in a transition (vol/commits.ts).
  .get('/vol/volumes/:id/merge-queue', async (c) => {
    const { mergeQueueReport } = await import('../vol/commits');
    const r = await mergeQueueReport(c.req.param('id'));
    if (!r) return c.json({ error: 'no such volume', code: 'not_found' }, 404);
    return c.json(r);
  })

  // POST /internal/admin/vol/volumes/:id/merge-queue/kick: lift the backoff
  // of every pending merge job and dispatch the next batch now. Attempts and
  // failures are kept, so a job at fault still parks; a running batch is left
  // to end (or time out) on its own.
  .post('/vol/volumes/:id/merge-queue/kick', async (c) => {
    const { kickMergeQueue } = await import('../vol/commits');
    const res = await kickMergeQueue(c.req.param('id'));
    const auth = c.get('auth');
    await auditRaw({
      orgId: null, apiKeyId: auth?.apiKeyId ?? null,
      action: 'volume.merge.kick', resourceType: 'volume', resourceId: c.req.param('id'),
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: { actor_role: auth?.role ?? 'unknown', lifted: res.lifted, command_id: res.commandId },
    }, { sync: true });
    return c.json({ volume_id: c.req.param('id'), lifted: res.lifted, command_id: res.commandId });
  })

  // POST /internal/admin/vol/merge-jobs/:id/retry: requeue a merge job the
  // FIFO parked as failed (aec_vol_merge_failed). Its attempts start over and
  // it keeps its place (seq): it merges ahead of the jobs still pending, onto
  // the current head, so its files overwrite any newer versions of them. A job
  // its mount has already committed again (superseded) is refused with 409.
  .post('/vol/merge-jobs/:id/retry', async (c) => {
    const { retryFailedMergeJob } = await import('../vol/commits');
    const res = await retryFailedMergeJob(c.req.param('id'));
    if (res === 'not_found') return c.json({ error: 'no failed merge job with that id', code: 'not_found' }, 404);
    if (res === 'superseded') {
      return c.json({ error: 'the writing mount already committed these changes again; retrying would re-apply stale data', code: 'conflict' }, 409);
    }
    if (res === 'exclusive') {
      return c.json({ error: 'the volume is mounted exclusively; its one writer only fast-forwards the head, so a merge cannot land until that mount ends', code: 'volume_in_use' }, 409);
    }
    if (res === 'purged') {
      return c.json({ error: 'a commit its merge reads (the side commit, its base or the commit its mount was given) was already purged or is gone; the merge cannot run. Abandon it (POST .../abandon)', code: 'conflict' }, 409);
    }
    const auth = c.get('auth');
    await auditRaw({
      orgId: null, apiKeyId: auth?.apiKeyId ?? null,
      action: 'volume.merge.retry', resourceType: 'volume', resourceId: c.req.param('id'),
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: { actor_role: auth?.role ?? 'unknown' },
    }, { sync: true });
    return c.json({ id: c.req.param('id'), state: 'pending' });
  })

  // POST /internal/admin/vol/merge-jobs/:id/abandon  {"reason": "..."}: give
  // up a parked merge job that will never land (one that fails the same way
  // on every retry). It is marked superseded: it stops paging, stops blocking
  // an exclusive mount of its volume, and can no longer be retried. Its side
  // commit stays pinned for ROW_EOL_DAYS more; restore, fork or tag it in that
  // time to keep its data.
  .post('/vol/merge-jobs/:id/abandon', async (c) => {
    const body = await c.req.json().catch(() => ({})) as { reason?: unknown };
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
    if (!reason) return c.json({ error: 'reason is required', code: 'bad_request' }, 400);
    const { abandonFailedMergeJob } = await import('../vol/commits');
    const { ROW_EOL_DAYS } = await import('../vol/gc');
    const res = await abandonFailedMergeJob(c.req.param('id'), reason);
    if (res === 'not_found') return c.json({ error: 'no failed merge job with that id', code: 'not_found' }, 404);
    if (res === 'superseded') return c.json({ error: 'the job is already superseded', code: 'conflict' }, 409);
    const auth = c.get('auth');
    await auditRaw({
      orgId: null, apiKeyId: auth?.apiKeyId ?? null,
      action: 'volume.merge.abandon', resourceType: 'volume', resourceId: res.volumeId,
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: { actor_role: auth?.role ?? 'unknown', job_id: c.req.param('id'), side_commit_id: res.sideCommitId, reason },
    }, { sync: true });
    return c.json({ id: c.req.param('id'), state: 'abandoned', volume_id: res.volumeId, side_commit_id: res.sideCommitId,
      note: `the side commit stays pinned for ${ROW_EOL_DAYS} days; restore, fork or tag it to keep its data` });
  })

  // PUT /internal/admin/config/:key  {"value": <number|boolean|string>}
  // Validated against the registry (type + bounds); unknown keys / out-of-bounds
  // values are rejected 400. Audited (records old → new). Applies fleet-wide
  // within the config refresh interval (~20s); the writing instance is instant.
  .put('/config/:key', async (c) => {
    const key = c.req.param('key');
    if (key === K.ORG_OVERRIDES) {
      return c.json({ error: 'limits.org_overrides must be changed through PATCH /internal/admin/org-overrides/:orgId so concurrent Admin edits preserve unrelated fields' }, 409);
    }
    let body: any;
    try { body = await c.req.json(); }
    catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body || !('value' in body)) {
      return c.json({ error: 'body must be {"value": <number|boolean|string>}' }, 400);
    }
    if (!isOperatorKey(key)) return c.json({ error: notOperatorKey(key) }, 400);
    const auth = c.get('auth');
    try {
      const by = auth?.apiKeyId ?? auth?.role ?? 'admin';
      // billing.mode moves several rows at once; the audit row records all of it.
      const change = key === K.BILLING_MODE ? await setBillingMode(body.value, by) : null;
      const { old, value } = change ?? await setConfig(key, body.value, by);
      // Turning Browsers on is the only step: every kind's pinned template
      // (headless and headful) starts building if it is missing (a no-op for
      // one that is ready or already building), as this admin, so the build's
      // audit row names them. In the background, ~1-2 min. Only the home
      // region builds (browsers/service.ts); its leader's keeper builds
      // whatever this one did not.
      if (key === K.BROWSERS_ENABLED && value === true) {
        import('../browsers/service').then(({ buildBrowserTemplates }) => buildBrowserTemplates(auth ?? undefined))
          .catch((e) => console.warn(`[browsers] template builds on enable: ${(e as Error).message}`));
      }
      // A secret's old and new values are never echoed or audited: only whether each is set.
      const secret = isSecretKey(key);
      const shownOld = redactConfigValue(key, old);
      const shownNew = redactConfigValue(key, value);
      await auditRaw({
        orgId: null, apiKeyId: auth?.apiKeyId ?? null,
        action: 'config.set', resourceType: 'config', resourceId: key,
        actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
        metadata: {
          old: shownOld.value, new: shownNew.value,
          ...(secret ? { secret: true, old_set: shownOld.set, new_set: shownNew.set } : {}),
          actor_role: auth?.role ?? 'unknown',
          ...(change ? { write_mode: change.writeMode, projected: change.projected, topups_suspended: change.topupsSuspended } : {}),
        },
      }, { sync: true });
      return c.json({ ok: true, key, old: shownOld.value, value: shownNew.value,
        ...(secret ? { secret: true, old_set: shownOld.set, set: shownNew.set } : {}), ...(change ? { write_mode: change.writeMode, topups_suspended: change.topupsSuspended } : {}) });
    } catch (e: any) {
      return c.json({ error: e?.message ?? 'invalid value' }, 400);
    }
  })

  // PATCH only fields belonging to one organization.  This replaces stale
  // whole-map saves for product grants, per-product quota overrides, and tier
  // assignment.  The config helper takes a transaction-scoped advisory lock,
  // rereads the current row, validates the entire final map, and reloads the
  // cache only after commit.
  .patch('/org-overrides/:orgId', async (c) => {
    if (c.get('auth')?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const orgId = c.req.param('orgId');
    let body: any;
    try { body = await c.req.json(); }
    catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: 'body must be {set?: object, unset?: string[]}' }, 400);
    }
    // Validate new grants without tightening the historical config reader: a
    // malformed grant must not invalidate unrelated organizations' overrides.
    if (body.set && Object.hasOwn(body.set, 'regions') &&
      (!Array.isArray(body.set.regions) || body.set.regions.some((r: unknown) => typeof r !== 'string' || !isPublicRegion(r)))) {
      return c.json({ error: 'regions must be an array of configured public region keys' }, 400);
    }
    // Host-pool grant (src/hostPools.ts): pool names in the same slug shape the
    // create body accepts, so a grant can never name a pool no create can ask for.
    if (body.set && Object.hasOwn(body.set, 'pools') &&
      (!Array.isArray(body.set.pools) || body.set.pools.some((p: unknown) => typeof p !== 'string' || !POOL_NAME_RE.test(p)))) {
      return c.json({ error: `pools must be an array of pool names (${POOL_NAME_MSG})` }, 400);
    }
    // Default pool (orgDefaultPool): one granted dedicated pool. A default outside the grant would be ignored
    // at every create and come back on its own the day the pool is granted again, so the grant this patch
    // leaves behind must hold the default it leaves behind: setting one, or changing pools under one.
    if (body.set && Object.hasOwn(body.set, 'defaultPool')) {
      const p = body.set.defaultPool;
      if (typeof p !== 'string' || !POOL_NAME_RE.test(p) || p === 'general') {
        return c.json({ error: `defaultPool must be one dedicated pool name (${POOL_NAME_MSG}), not 'general'; unset it for the general fleet` }, 400);
      }
    }
    if (body.set && (Object.hasOwn(body.set, 'defaultPool') || Object.hasOwn(body.set, 'pools')) || (body.unset ?? []).includes('pools')) {
      const unset: string[] = body.unset ?? [];
      const stored = (cfgJson<Record<string, { defaultPool?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.defaultPool;
      const dflt = body.set && Object.hasOwn(body.set, 'defaultPool') ? body.set.defaultPool
        : unset.includes('defaultPool') ? null : (typeof stored === 'string' && stored ? stored : null);
      const pools = unset.includes('pools') ? [] : body.set && Object.hasOwn(body.set, 'pools') ? body.set.pools : orgGrantedPools(orgId);
      if (dflt && !(Array.isArray(pools) && pools.includes(dflt))) {
        return c.json({ error: `defaultPool '${dflt}' would be outside this organization's pools grant; grant it ({"set":{"pools":["${dflt}"],"defaultPool":"${dflt}"}}) or unset defaultPool in the same patch`, code: 'pool_not_granted' }, 400);
      }
    }
    const auth = c.get('auth');
    try {
      const result = await patchOrgOverride(orgId, { set: body.set, unset: body.unset }, auth?.apiKeyId ?? auth?.role ?? 'admin');
      await auditRaw({
        orgId, apiKeyId: auth?.apiKeyId ?? null,
        action: 'config.org_override_patch', resourceType: 'config', resourceId: `${K.ORG_OVERRIDES}:${orgId}`,
        actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
        metadata: { set_fields: Object.keys(body.set ?? {}), unset_fields: body.unset ?? [], actor_role: auth?.role ?? 'unknown',
          ...(Object.hasOwn(body.set ?? {}, 'volStoredBudget') || (body.unset ?? []).includes('volStoredBudget')
            ? { vol_stored_budget: { from: result.old.volStoredBudget ?? null, to: result.entry?.volStoredBudget ?? null } } : {}),
        },
      }, { sync: true });
      return c.json({ ok: true, org_id: orgId, old: result.old, entry: result.entry });
    } catch (e: any) {
      return c.json({ error: e?.message ?? 'invalid organization override patch' }, 400);
    }
  })

  // DELETE /internal/admin/config/:key — revert a key to its code default.
  .delete('/config/:key', async (c) => {
    const key = c.req.param('key');
    if (key === K.ORG_OVERRIDES) {
      return c.json({ error: 'limits.org_overrides cannot be reset as a whole; use PATCH /internal/admin/org-overrides/:orgId so organization grants and unrelated fields survive' }, 409);
    }
    if (!isOperatorKey(key)) return c.json({ error: notOperatorKey(key) }, 400);
    const auth = c.get('auth');
    try {
      await resetConfig(key, auth?.apiKeyId ?? auth?.role ?? 'admin');
      await auditRaw({
        orgId: null, apiKeyId: auth?.apiKeyId ?? null,
        action: 'config.reset', resourceType: 'config', resourceId: key,
        actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
        metadata: { actor_role: auth?.role ?? 'unknown' },
      }, { sync: true });
      return c.json({ ok: true, key, reverted_to_default: true });
    } catch (e: any) {
      return c.json({ error: e?.message ?? 'invalid key' }, 400);
    }
  })

  // Cluster topology — single payload the admin dashboard's "topology" tab
  // renders. Aggregates three things into one shape so the panel does one
  // fetch per refresh and never sees a partial view:
  //   - every host with its current load + last templatePresence snapshot
  //   - every non-deprecated template (id, name, manifest_s3_key, etc.)
  //   - recent template/sandbox lifecycle events for the activity strip
  //     (build_from_image complete, sandbox.create failed-start, etc.)
  //
  // No new persistence — pulls from existing rows. Presence comes from
  // hosts.metadata.templatePresence which the heartbeat handler stamps.
  //
  // The per-template usage counts come from the analytics cache, computed on
  // the admin read pool (adminReadDb.ts): prod 2026-11-09, the first open of the
  // templates tab after a quiet minute took 14.5-17.9 s (5 of 5 cold reads), all
  // of it in that aggregate. The host and activity reads stay on the request
  // pool (prod 2026-11-10: 15 ms and 0.4 ms). The admin pool has ONE connection
  // per process (ADMIN_READ_DB_MAX) and every analytics refresh runs on it, so a
  // per-request read there waits behind whichever refresh is running: with them
  // on it, one topology.json took 18.8 s while warm reads took 0.15-0.23 s.
  .get('/topology.json', async (c) => {
    const hostRows = await db.execute(sql`
      SELECT id, region, zone, public_ip, internal_ip, state,
             cpu_total, cpu_allocated, ram_total_mb, ram_allocated_mb,
             disk_total_gb, disk_allocated_gb, gpu_total, gpu_allocated,
             agent_version, last_heartbeat, metadata, template_presence,
             EXTRACT(EPOCH FROM (now() - last_heartbeat))::int AS hb_age_s,
             (SELECT count(*)::int FROM sandboxes
                WHERE host_id = hosts.id
                  AND deleted_at IS NULL
                  AND state NOT IN ('deleted','archived')) AS sandbox_count
        FROM hosts
       WHERE state IN ('ready','draining','quarantined','lost','installing','verifying')
       ORDER BY region, zone, public_ip
    `);

    const tplRows = await cachedAnalytics('admin:topology:templates', TOPOLOGY_TEMPLATES_TTL_MS,
      () => adminReadDb().execute(topologyTemplatesQuery()), { staleMs: TOPOLOGY_TEMPLATES_STALE_MS });

    // Activity strip: last 25 interesting host_commands. Filtered to the
    // ops the dashboard surfaces — templates + sandbox lifecycle.
    const actRows = await db.execute(sql`
      SELECT id, host_id, sandbox_id, op, status, error_message,
             created_at, finished_at,
             COALESCE(result->>'templateId', payload->>'templateId') AS template_id
        FROM host_commands
       WHERE op IN ('template.build_from_image','template.build_from_spec',
                    'sandbox.create','sandbox.restore_clone')
         AND created_at > now() - INTERVAL '6 hours'
       ORDER BY created_at DESC
       LIMIT 25
    `);

    return c.json({
      // The presence wherever the host's last presence beat put it (hostTemplatePresence.ts), inside metadata as before.
      hosts:     camelizeAll(hostRows as any[]).map(({ templatePresence, ...h }: any) => ({ ...h, metadata: topologyHostMetadata(metadataWithPresence(h.metadata, templatePresence)) })),
      templates: camelizeAll(tplRows  as any[]),
      activity:  camelizeAll(actRows  as any[]),
      // S3 storage-layer summary: chunk count and bytes are aggregated from
      // each host's reported casChunksCount (their LOCAL cache, not S3
      // itself — but S3 contains the union of everything that's ever been
      // uploaded, which is hard to count without listing the bucket).
      // For now: report (max-across-hosts) as a lower bound on S3 fanout.
      s3: {
        endpoint: process.env.PT_S3_ENDPOINT ?? null,
        bucket:   process.env.PT_S3_BUCKET   ?? null,
        prefix:   process.env.PT_S3_PREFIX   ?? null,
        region:   process.env.PT_S3_REGION   ?? null,
      },
      now: new Date().toISOString(),
    });
  })

  // POST /internal/admin/templates/:id/replicate?region=<public region> — copy a
  // template's manifest + chunks into that region's bucket and record it in
  // template_regions, so sandboxes can be placed there (templateResidency.ts).
  // Runs IN this process against the two configured buckets (PT_S3_* and
  // PT_S3_PEER_*), so call it on a control plane that has both; the 400 says
  // which buckets this one can see. Synchronous: a template is a few GB and a
  // few thousand chunks, and chunks already in the target are skipped, so a
  // re-run after a failure resumes rather than restarts. GET the same path
  // to read the row without copying.
  .get('/templates/:id/replicate', async (c) => {
    const id = c.req.param('id');
    const rows = await db.execute(sql`
      SELECT region, bucket, state, chunks_total, chunks_copied, bytes_copied, error, started_at, updated_at
        FROM template_regions WHERE template_id = ${id} ORDER BY region
    `);
    return c.json({ template: id, regions: rows });
  })
  .post('/templates/:id/replicate', async (c) => {
    const id = c.req.param('id');
    const region = (c.req.query('region') ?? '').trim();
    if (!region || !isPublicRegion(region)) {
      return c.json({ error: `region must be one of ${regionKeys().join(', ')}`, code: 'bad_request' }, 400);
    }
    if (!bucketForRegion(region)) {
      return c.json({ error: `region '${region}' declares no bucket (RegionDef.bucket in placement.regions) — nothing to copy into`, code: 'region_has_no_bucket' }, 400);
    }
    const [tpl] = await db.select().from(templates).where(eq(templates.id, id)).limit(1);
    if (!tpl)                  return c.json({ error: 'template not found' }, 404);
    if (tpl.state !== 'ready') return c.json({ error: `template not ready (state=${tpl.state})` }, 409);
    if (!tpl.manifestS3Key)    return c.json({ error: 'template is not chunked — POST .../chunkify first', code: 'template_not_chunked' }, 409);
    try {
      const r = await replicateTemplate({ id: tpl.id, manifestS3Key: tpl.manifestS3Key, manifestS3Bucket: tpl.manifestS3Bucket ?? null, region: tpl.region }, region);
      if (r.status === 'already_ready') return c.json({ ok: true, ...r });
      if (r.status !== 'copied') {
        return c.json({ ok: false, ...r, code: 'replicate_not_completed' }, 409);
      }
      await audit(c, 'template.replicated', { resourceType: 'template', resourceId: tpl.id,
        metadata: { region, bucket: r.bucket, chunksCopied: r.chunksCopied, chunksSkipped: r.chunksSkipped, bytesCopied: r.bytesCopied, ms: r.ms } });
      return c.json({ ok: true, ...r });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      const status = /cannot copy|already lives|no bucket configured|has no home bucket/.test(msg) ? 400 : 500;
      return c.json({ ok: false, error: msg, code: 'replicate_failed' }, status);
    }
  })

  // POST /internal/admin/templates/:id/chunkify — migrate a legacy template
  // to chunked CAS without rebuilding from the source image. Runs against the
  // host that currently holds rootfs.ext4 locally (either templates.host_id
  // if the build pinned, or any host whose templatePresence heartbeat shows
  // hasRootfs=true for this template).
  //
  // The host-agent's template.chunkify op reads the existing file, chunks +
  // SHA-256-uploads to S3, returns the manifest fields. Bun's existing
  // hosts.ts complete-handler picks up the manifest fields from the result
  // payload (same code path the build endpoint uses) and writes them onto
  // the templates row + clears host_id. Result: legacy template becomes
  // any-host-spawnable with zero rebuild.
  .post('/templates/:id/chunkify', async (c) => {
    const id = c.req.param('id');
    const { templates } = await import('../db/schema');
    const { eq } = await import('drizzle-orm');
    const { enqueueHostCommand } = await import('../hostCommandPolicy');
    // `?force=1` re-chunks an already-chunked template — needed after we
    // patch the rootfs on a build host and want every other host to pull
    // the new bytes from S3 on next materialize. Without force, refuses
    // re-chunk so a sleepy operator doesn't blow away a working manifest.
    const force = c.req.query('force') === '1';

    const [tpl] = await db.select().from(templates).where(eq(templates.id, id)).limit(1);
    if (!tpl)                    return c.json({ error: 'template not found' }, 404);
    if (tpl.state !== 'ready')   return c.json({ error: `template not ready (state=${tpl.state})` }, 409);
    if (tpl.manifestS3Key && !force) {
      return c.json({ error: 'already chunked — pass ?force=1 to re-chunk (e.g. after a rootfs patch)', manifestS3Key: tpl.manifestS3Key }, 409);
    }

    // Pick a host that actually holds the file. Try the build-host pin first;
    // fall back to any host whose latest templatePresence reports hasRootfs.
    let targetHostId = tpl.hostId ?? null;
    if (!targetHostId) {
      const dirName = (tpl.rootfsPath || '').split('/').slice(-2, -1)[0] || '';
      if (!dirName) return c.json({ error: 'could not derive template dir from rootfsPath' }, 400);
      const hostList = await db.execute(sql`
        SELECT id, metadata, template_presence FROM hosts
         WHERE state = 'ready'
           AND last_heartbeat > now() - INTERVAL '60 seconds'
      `) as any[];
      for (const h of hostList) {
        const presence = templatePresenceOf(h.metadata, h.template_presence) as any;
        const entries = (presence?.templates as any[]) ?? [];
        if (entries.some(e => e.name === dirName && e.hasRootfs)) {
          targetHostId = h.id;
          break;
        }
      }
    }
    if (!targetHostId) {
      return c.json({ error: 'no host currently holds this template locally — heartbeat presence empty' }, 503);
    }

    await enqueueHostCommand({
      hostId: targetHostId,
      sandboxId: null,
      op: 'template.chunkify',
      payload: { templateId: tpl.id, rootfsPath: tpl.rootfsPath },
    });

    await audit(c, 'template.chunkified', { resourceType: 'template', resourceId: c.req.param('id'),
      metadata: {} });
    return c.json({
      id: tpl.id,
      name: tpl.name,
      host_id: targetHostId,
      message: 'chunkify queued — poll GET /v1/templates/' + tpl.id + ' for manifestS3Key',
    }, 202);
  })

  // GET /internal/admin/hosts/:id/events — per-host timeline of failures,
  // reaps, disk-pressure archives, etc. Lightweight (one indexed SELECT).
  // Operator hits this when investigating a host they suspect is bad.
  // Filters: ?kind=cmd_failed&severity=error&limit=50&since=2h
  .get('/hosts/:id/events', async (c) => {
    const id      = c.req.param('id');
    const limit   = Math.min(parseInt(c.req.query('limit') ?? '50'), 500);
    const kind    = c.req.query('kind');     // optional
    const sevFlt  = c.req.query('severity'); // optional
    const sinceHr = parseFloat(c.req.query('since_hours') ?? '24');
    const rows = await db.execute(sql`
      SELECT id, ts, host_id, sandbox_id, kind, severity, message, context
        FROM host_events
       WHERE host_id = ${id}
         AND ts > NOW() - (${sinceHr} || ' hours')::interval
         ${kind   ? sql`AND kind     = ${kind}`   : sql``}
         ${sevFlt ? sql`AND severity = ${sevFlt}` : sql``}
       ORDER BY ts DESC
       LIMIT ${limit}
    `);
    return c.json(rows);
  })
  // POST /internal/admin/admin-emails/confirm {email, password}
  // Marks a PT_ADMIN_EMAILS account verified and makes it platform admin, for
  // an install with no email provider (no verification link can arrive). The
  // account's password must match, so an account someone else registered
  // under the listed address first is refused. See confirmAdminEmail.
  .post('/admin-emails/confirm', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const Body = z.object({ email: z.string().email(), password: z.string().min(1).max(256) });
    let body: z.infer<typeof Body>;
    try { body = Body.parse(await c.req.json()); }
    catch { return c.json({ error: 'body must be {"email": "...", "password": "..."}', code: 'invalid_body' }, 400); }
    const { confirmAdminEmail } = await import('../auth/index');
    const res = await confirmAdminEmail(body.email, body.password);
    if (!res.ok) {
      const why = {
        not_listed: [400, 'this address is not in PT_ADMIN_EMAILS'],
        no_account: [404, 'no account with this address: sign up in the console first'],
        password_mismatch: [403, 'the password does not match this account. If you did not create it, someone else registered the address: do not confirm it'],
      } as const;
      const [status, error] = why[res.code];
      return c.json({ error, code: res.code }, status);
    }
    await auditRaw({
      orgId: auth.orgId, apiKeyId: auth.apiKeyId, actorUserId: auth.userId ?? null,
      actorType: 'admin_token', action: 'admin.admin_email_confirmed',
      resourceType: 'user', resourceId: res.userId, status: 'ok',
      metadata: { email: res.email },
    }, { sync: true });
    return c.json({ email: res.email, role: 'admin' });
  })

  // GET /internal/admin/sandboxes/:id/events — per-sandbox timeline.
  // Useful for "why did this sandbox fail" investigations — joins the
  // failed_start + invm_unreachable + phantom_reaped events in one place.
  .get('/sandboxes/:id/events', async (c) => {
    return c.json(await sandboxEventRows(c.req.param('id')));
  })
  // GET /internal/admin/events — fleet-wide event search. Same filters as
  // per-host, plus host_id and severity. Use this for "what's broken right
  // now across the fleet" dashboards or alerting probes.
  .get('/events', async (c) => {
    const limit   = Math.min(parseInt(c.req.query('limit') ?? '100'), 1000);
    const kind    = c.req.query('kind');
    const sevFlt  = c.req.query('severity');
    const hostFlt = c.req.query('host_id');
    const sinceHr = parseFloat(c.req.query('since_hours') ?? '24');
    const rows = await db.execute(sql`
      SELECT id, ts, host_id, sandbox_id, kind, severity, message, context
        FROM host_events
       WHERE ts > NOW() - (${sinceHr} || ' hours')::interval
         ${kind    ? sql`AND kind     = ${kind}`    : sql``}
         ${sevFlt  ? sql`AND severity = ${sevFlt}`  : sql``}
         ${hostFlt ? sql`AND host_id  = ${hostFlt}` : sql``}
       ORDER BY ts DESC
       LIMIT ${limit}
    `);
    return c.json(rows);
  })

  // ── Beta invites ──────────────────────────────────────────────────────────
  // Platform admin invites a user into any org, or creates a new org on the fly
  // and invites them in as the first member. The org-scoped path at
  // POST /v1/auth/orgs/members/invite handles the "invite into MY org" case;
  // this one lets a platform admin invite across orgs from the admin panel.

  // POST /internal/admin/invites  body: { email, role?, orgId? | orgName? }
  //   - Exactly ONE of orgId or orgName is required (user's beta plan calls
  //     for admins to always be deliberate about placement — no default org).
  //   - orgName → creates a new bauth_organization on the fly. The invited
  //     user is NOT added as a member yet — that happens on invite accept.
  .post('/invites', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    // Two admin credential shapes hit this route:
    //   - session cookie (admin panel): auth.userId is set → use it as the inviter.
    //   - ADMIN_TOKEN bearer (ops curl): no userId → fall back to the first
    //     platform admin user, since bauth_invitation.inviter_id is NOT NULL.
    let inviterUserId = auth.userId as string | undefined;
    if (!inviterUserId) {
      const [firstAdmin] = await db.execute<any>(sql`
        SELECT id FROM bauth_user WHERE role = 'admin' ORDER BY created_at LIMIT 1`);
      if (!firstAdmin?.id) return c.json({
        error: 'no admin user exists to attribute this invite to — sign in via the panel or bootstrap an admin via PT_ADMIN_EMAILS first',
        code: 'no_inviter_available',
      }, 409);
      inviterUserId = firstAdmin.id;
    }
    // Guaranteed set past this point (the branch above returns 409 otherwise).
    inviterUserId = inviterUserId!;
    const Body = z.object({
      email: z.string().email().transform(s => s.toLowerCase().trim()),
      role:  z.enum(['admin', 'member']).default('member'),
      orgId: z.string().min(1).optional(),
      orgName: z.string().min(1).max(120).trim().optional(),
    }).refine(v => !!v.orgId !== !!v.orgName, {
      message: 'exactly one of orgId or orgName is required',
    });
    let body: z.infer<typeof Body>;
    try { body = Body.parse(await c.req.json()); }
    catch (e: any) { return c.json({ error: e?.message ?? 'invalid body' }, 400); }

    let orgId = body.orgId;
    let orgCreated = false;
    if (!orgId) {
      // Create the org first — slug uniquified with an ulid tail so two admins
      // typing the same name don't collide on bauth_organization.slug_unique.
      const rawSlug = body.orgName!.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'org';
      const slug = `${rawSlug.slice(0, 40)}-${ulid().slice(-6).toLowerCase()}`;
      orgId = `org_${ulid()}`;
      await db.insert(bauthOrganization).values({ id: orgId, name: body.orgName!, slug });
      // Seed the creator as owner. Without this the newly-minted org sits with
      // zero members until the invitee accepts — and if the invitee accepts as
      // `member` the org ends up with no owner/admin at all (dead org: no one
      // can invite others, rename, or delete it). Owner also puts the org in
      // the creator's sidebar org-switcher so they can navigate to it and
      // manage it from day one, even before the invitee accepts.
      await db.insert(bauthMember).values({
        id: `mem_${ulid()}`, organizationId: orgId,
        userId: inviterUserId, role: 'owner',
      });
      orgCreated = true;
      // Audit the org create separately so the timeline shows both events.
      await auditRaw({
        orgId, apiKeyId: auth.apiKeyId, actorUserId: inviterUserId,
        actorType: 'admin_token', action: 'admin.org_created',
        resourceType: 'org', resourceId: orgId, status: 'ok',
        metadata: { name: body.orgName, slug, reason: 'invite-create', seededOwner: inviterUserId },
      }, { sync: true });
    } else {
      // Verify the target org exists — surface a clean 404 instead of hitting
      // the FK violation deep inside createInvite().
      const [o] = await db.select({ id: bauthOrganization.id }).from(bauthOrganization)
        .where(eq(bauthOrganization.id, orgId)).limit(1);
      if (!o) return c.json({ error: `org ${orgId} not found` }, 404);
    }

    // orgId is now guaranteed set: the branch above either minted it or verified
    // the caller-supplied one exists (the else runs only when orgId is truthy).
    orgId = orgId!;

    const res = await createInvite(c, {
      orgId, email: body.email, role: body.role, inviterUserId, bypassSendLimits: true,
    });
    if (!res.ok) {
      if (res.code === 'already_member') {
        return c.json({ error: `${res.email} is already a member of this org`, code: 'already_member', orgId, orgCreated }, 409);
      }
      if (res.code === 'rate_limited') return c.json({ error: 'too many invitations sent', code: 'invite_rate_limited', orgId, orgCreated }, 429);
      return c.json({ error: `too many pending invites (max ${res.cap})`, code: 'invite_cap_reached', orgId, orgCreated }, 429);
    }
    return c.json({
      id: res.id, email: res.email, role: res.role, expiresAt: res.expiresAt,
      acceptUrl: res.acceptUrl, emailed: res.emailed, emailSkipped: res.emailSkipped,
      orgId, orgCreated,
      ...(res.deduped ? { deduped: true } : {}),
    });
  })

  // GET /internal/admin/invites?status=&org=&q=&limit=&offset=
  //   status: 'pending' | 'accepted' | 'cancelled' | 'rejected' (unfiltered omitted)
  //   org:    exact org_id match
  //   q:      substring on email
  .get('/invites', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const status = c.req.query('status');
    const orgFilter = c.req.query('org');
    const q = (c.req.query('q') ?? '').trim().toLowerCase();
    const limit  = Math.min(Math.max(parseInt(c.req.query('limit')  ?? '50'), 1), 500);
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0'), 0);
    const filters = sql`
      1 = 1
      ${status     ? sql`AND i.status = ${status}`             : sql``}
      ${orgFilter  ? sql`AND i.organization_id = ${orgFilter}` : sql``}
      ${q          ? sql`AND lower(i.email) LIKE ${'%' + q + '%'}` : sql``}
    `;
    const rows = await db.execute(sql`
      SELECT i.id, i.email, i.role, i.status, i.expires_at, i.organization_id,
             o.name  AS org_name,
             o.slug  AS org_slug,
             i.inviter_id,
             u.name  AS inviter_name,
             u.email AS inviter_email
        FROM bauth_invitation i
   LEFT JOIN bauth_organization o ON o.id = i.organization_id
   LEFT JOIN bauth_user u ON u.id = i.inviter_id
       WHERE ${filters}
    ORDER BY i.expires_at DESC
       LIMIT ${limit} OFFSET ${offset}`);
    const cnt = await db.execute(sql`
      SELECT count(*)::int AS n FROM bauth_invitation i WHERE ${filters}`);
    const total = Number((cnt as any[])[0]?.n ?? 0);
    return c.json({
      rows: camelizeAll(rows as any[]),
      total, offset, limit,
      // Snake_case: usePaginated in admin-app.tsx reads `has_more`.
      has_more: offset + (rows as any[]).length < total,
    });
  })

  // POST /internal/admin/invites/:id/resend — re-send the email for a pending
  // invite. Throttled per-invite to prevent an admin from thumb-fumbling repeat
  // sends (also protects sender reputation).
  .post('/invites/:id/resend', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    // Same session/ADMIN_TOKEN fallback pattern as POST /invites.
    let inviterUserId = auth.userId as string | undefined;
    if (!inviterUserId) {
      const [firstAdmin] = await db.execute<any>(sql`
        SELECT id FROM bauth_user WHERE role = 'admin' ORDER BY created_at LIMIT 1`);
      if (!firstAdmin?.id) return c.json({
        error: 'no admin user available to attribute this resend',
        code: 'no_inviter_available',
      }, 409);
      inviterUserId = firstAdmin.id;
    }
    // Guaranteed set past this point (the branch above returns 409 otherwise).
    inviterUserId = inviterUserId!;
    const id = c.req.param('id');
    const [inv] = await db.select().from(bauthInvitation).where(eq(bauthInvitation.id, id)).limit(1);
    if (!inv) return c.json({ error: 'invite not found' }, 404);
    if (inv.status !== 'pending') return c.json({ error: `invite is ${inv.status}, cannot resend`, code: 'not_pending' }, 409);
    if (inv.expiresAt.getTime() < Date.now()) return c.json({ error: 'invite expired — create a new one', code: 'expired' }, 410);

    const now = Date.now();
    const prev = resendThrottle.get(id) ?? 0;
    if (now - prev < RESEND_THROTTLE_MS) {
      const retryAfter = Math.ceil((RESEND_THROTTLE_MS - (now - prev)) / 1000);
      return c.json({ error: `resend throttled, try again in ${retryAfter}s`, code: 'throttled', retryAfterSeconds: retryAfter }, 429);
    }
    resendThrottle.set(id, now);

    const acceptUrl = `${appBaseUrl()}/dashboard?invite=${inv.id}`;
    const { emailed, emailSkipped } = await sendInviteEmail({
      inviteId: inv.id, orgId: inv.organizationId, email: inv.email,
      role: (inv.role as 'admin' | 'member' | null) ?? 'member',
      inviterUserId, acceptUrl, expiresAt: inv.expiresAt,
    });
    (c as any).set('audited', true);
    await auditRaw({
      orgId: inv.organizationId, apiKeyId: auth.apiKeyId, actorUserId: inviterUserId,
      actorType: 'admin_token', action: 'admin.invite_resent',
      resourceType: 'invite', resourceId: inv.id, status: 'ok',
      metadata: { email: inv.email, emailed },
    }, { sync: true });
    return c.json({ ok: true, id: inv.id, emailed, emailSkipped });
  })

  // DELETE /internal/admin/invites/:id — soft revoke (status='cancelled') so
  // the audit trail survives. A hard-delete would also nuke the resourceId
  // linkage from prior audit rows.
  .delete('/invites/:id', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const id = c.req.param('id');
    const [inv] = await db.select().from(bauthInvitation).where(eq(bauthInvitation.id, id)).limit(1);
    if (!inv) return c.json({ error: 'invite not found' }, 404);
    if (inv.status !== 'pending') {
      // Idempotent: revoking an already-cancelled invite is a no-op success.
      return c.json({ ok: true, id, already: inv.status });
    }
    // Guarded, and through dbGlobal (bauth_invitation is GLOBAL): a cancel that
    // lost to an accept reports what the invite became instead of overwriting it.
    if (!await moveInvitation(dbGlobal, id, 'cancelled')) {
      const [now] = await dbGlobal.select({ status: bauthInvitation.status }).from(bauthInvitation)
        .where(eq(bauthInvitation.id, id)).limit(1);
      return c.json({ ok: true, id, already: now?.status ?? 'deleted' });
    }
    (c as any).set('audited', true);
    await auditRaw({
      orgId: inv.organizationId, apiKeyId: auth.apiKeyId, actorUserId: auth.userId ?? null,
      actorType: 'admin_token', action: 'admin.invite_revoked',
      resourceType: 'invite', resourceId: id, status: 'ok',
      metadata: { email: inv.email },
    }, { sync: true });
    return c.json({ ok: true, id });
  })

  // GET /internal/admin/orgs/search?q= — small typeahead helper for the
  // Invites tab's org combobox. Case-insensitive substring on name and slug.
  .get('/orgs/search', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const q = (c.req.query('q') ?? '').trim().toLowerCase();
    const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '20'), 1), 100);
    const rows = await db.execute(sql`
      SELECT id, name, slug
        FROM bauth_organization
       WHERE id != 'org_pool_warm_internal'
         ${q ? sql`AND (lower(name) LIKE ${'%' + q + '%'} OR lower(slug) LIKE ${'%' + q + '%'})` : sql``}
    ORDER BY created_at DESC
       LIMIT ${limit}`);
    return c.json(camelizeAll(rows as any[]));
  })

  // ── Orphaned backup objects ─────────────────────────────────────────────────
  // Backup objects in S3 whose sandboxes row was HARD-deleted (the 24 h
  // failed-start purge). No API reaches them, no guard protects them and no
  // reaper collects them — measured on prod 2026-08-13: 99 objects, 230.28 GiB,
  // leaking indefinitely. See orphanBackups.ts for the full measurement.
  //
  // GET  ?scan=1  re-lists the bucket first; without it, reads the manifest.
  .get('/orphan-backups', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    let scan: Awaited<ReturnType<typeof scanOrphanBackups>> | null = null;
    if (c.req.query('scan') === '1') {
      try { scan = await scanOrphanBackups(); }
      catch (e: any) { return c.json({ error: e?.message ?? 'scan failed' }, 503); }
    }
    const rows = await listOrphanBackups();
    return c.json({
      retention_days: ORPHAN_RETENTION_DAYS, scan,
      total_bytes: rows.reduce((a, r) => a + (r.reaped_at ? 0 : r.size_bytes), 0),
      orphans: rows,
    });
  })

  // GET /internal/admin/org-erasure/:orgId
  // Where the DPA erasure of one org stands in THIS region (orgErasure.ts): the
  // switch, whether the org is eligible and why not, its grace and deadline,
  // its org_erasures row and what is left of it, counted now. Read-only.
  .get('/org-erasure/:orgId', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const orgId = c.req.param('orgId');
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(orgId)) return c.json({ error: 'invalid org id' }, 400);
    const [org] = await db.execute(sql`SELECT 1 FROM bauth_organization WHERE id = ${orgId} LIMIT 1`) as any[];
    if (!org) return c.json({ error: `org ${orgId} not found`, org_id: orgId }, 404);
    const { orgErasurePlan } = await import('../orgErasure');
    return c.json(await orgErasurePlan(orgId));
  })

  // POST /internal/admin/orphan-backups/reap  body: { dryRun?: true, limit?: 100 }
  // dryRun defaults TRUE. Nothing else in the CP deletes these objects unless an
  // operator turns storage.org_erasure on, which runs the same reap daily
  // (orgErasure.ts orphanBackupSweep) — an operator has to ask either way.
  .post('/orphan-backups/reap', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const Body = z.object({ dryRun: z.boolean().default(true), limit: z.number().int().positive().optional() });
    let body: z.infer<typeof Body>;
    try { body = Body.parse(await c.req.json().catch(() => ({}))); }
    catch (e: any) { return c.json({ error: e?.message ?? 'invalid body' }, 400); }
    let res: Awaited<ReturnType<typeof reapOrphanBackups>>;
    try { res = await reapOrphanBackups(body); }
    catch (e: any) { return c.json({ error: e?.message ?? 'reap failed' }, 503); }
    await auditRaw({
      orgId: null, apiKeyId: auth?.apiKeyId ?? null,
      action: 'admin.orphan_backups_reaped', resourceType: 'orphan_backup', resourceId: null,
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: { dry_run: body.dryRun, ...res },
    }, { sync: true });
    return c.json({ dry_run: body.dryRun, retention_days: ORPHAN_RETENTION_DAYS, ...res });
  })

  // POST /internal/admin/archive-tarballs/reap   body: { dryRun?: true, limit?: 100 }
  // POST /internal/admin/archived-backups/reap    body: { dryRun?: true, limit?: 100 }
  // The operator's handle on the two redundant-copy reapers (archiveTarballReap.ts),
  // which the hourly storage-reclaim loop also runs. dryRun defaults TRUE; each
  // reaper's own flag and fleet gate still apply, so with the flag off this
  // answers the refusal rather than a plan.
  .post('/archive-tarballs/reap', async (c) => reapRoute(c, 'archive_tarballs', reapArchiveTarballs))
  .post('/archived-backups/reap', async (c) => reapRoute(c, 'archived_backups', reapArchivedBackups))

  // POST /internal/admin/archive-memory/drop      body: { dryRun?: true, limit?: 50 }
  // One archive memory drop pass by hand (archiveMemoryDrop.ts), the same pass
  // the 10-minute loop runs. dryRun defaults TRUE; flags.archive_drop_memory
  // and the fleet gate still apply, so with the flag off this answers the
  // refusal rather than a plan.
  .post('/archive-memory/drop', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const Body = z.object({ dryRun: z.boolean().default(true), limit: z.number().int().positive().max(1000).optional() });
    let body: z.infer<typeof Body>;
    try { body = Body.parse(await c.req.json().catch(() => ({}))); }
    catch (e: any) { return c.json({ error: e?.message ?? 'invalid body' }, 400); }
    let res: Awaited<ReturnType<typeof dropArchivedMemory>>;
    // The request pool: dbControl is reserved for the timer-driven loops.
    try { res = await dropArchivedMemory({ dryRun: body.dryRun, limit: body.limit, q: db }); }
    catch (e: any) { return c.json({ error: e?.message ?? 'archive memory drop failed' }, 503); }
    await auditRaw({
      orgId: null, apiKeyId: auth?.apiKeyId ?? null,
      action: 'admin.archive_memory_dropped', resourceType: 'sandbox', resourceId: null,
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: { dry_run: body.dryRun, ...res },
    }, { sync: true });
    return c.json({ dry_run: body.dryRun, ...res, tib: +(res.bytes / 1024 ** 4).toFixed(3) });
  })

  // POST /internal/admin/archive-memory/restore   body: { dryRun?: true, ids?: [...], limit?: 100, maxAgeDays?: 7 }
  // The undo: put dropped memory keys back (restoreDroppedArchiveMemory) while
  // their chunks still exist. Refuses while flags.archive_drop_memory is on.
  .post('/archive-memory/restore', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const Body = z.object({
      dryRun: z.boolean().default(true),
      ids: z.array(z.string().min(1).max(64)).max(1000).optional(),
      limit: z.number().int().positive().max(1000).optional(),
      maxAgeDays: z.number().min(0).max(ARCHIVE_MEM_RESTORE_MAX_AGE_DAYS).optional(),
    });
    let body: z.infer<typeof Body>;
    try { body = Body.parse(await c.req.json().catch(() => ({}))); }
    catch (e: any) { return c.json({ error: e?.message ?? 'invalid body' }, 400); }
    const res = await restoreDroppedArchiveMemory({ ...body, q: db });
    await auditRaw({
      orgId: null, apiKeyId: auth?.apiKeyId ?? null,
      action: 'admin.archive_memory_restored', resourceType: 'sandbox', resourceId: null,
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: res.refused ? 'error' : 'ok',
      metadata: { dry_run: body.dryRun, ...res },
    }, { sync: true });
    return c.json({ dry_run: body.dryRun, ...res }, res.refused ? 409 : 200);
  })

  // POST /internal/admin/storage-leaks/reap
  //   body: { reaper, dryRun?: true, maxObjects?: 200, budgetMs?: 60000 }
  // The operator's handle on the storage-leak reapers (storageLeakReap.ts),
  // which the hourly storage-reclaim loop runs by their mode knobs. dryRun
  // defaults TRUE and works whatever the knob says (it deletes nothing). An
  // apply needs that reaper's knob to be 'apply' already, and is capped at
  // storage.leak_reap_max_objects_per_pass. A listing reaper walks from the top
  // of its prefix and keeps no cursor, so this never moves the loop's place.
  .post('/storage-leaks/reap', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const names = Object.keys(LEAK_REAPERS) as [LeakReaper, ...LeakReaper[]];
    const Body = z.object({
      reaper: z.enum(names),
      dryRun: z.boolean().default(true),
      maxObjects: z.number().int().positive().optional(),
      budgetMs: z.number().int().positive().max(10 * 60_000).default(60_000),
    });
    let body: z.infer<typeof Body>;
    try { body = Body.parse(await c.req.json().catch(() => ({}))); }
    catch (e: any) { return c.json({ error: zodMessage(e) }, 400); }
    const knob = reapMode(LEAK_MODE_KEY[body.reaper]);
    if (!body.dryRun && knob !== 'apply') {
      return c.json({ error: `${LEAK_MODE_KEY[body.reaper]} is '${knob}': set it to 'apply' before an apply run` }, 409);
    }
    const cap = Math.max(1, Math.floor(cfgNumber(K.LEAK_REAP_MAX_OBJECTS_PER_PASS)));
    const maxObjects = Math.min(body.maxObjects ?? cap, cap);
    let res: Awaited<ReturnType<(typeof LEAK_REAPERS)[LeakReaper]>>;
    try {
      res = await (LEAK_REAPERS[body.reaper] as any)({
        mode: body.dryRun ? 'dry_run' : 'apply', maxObjects, budgetMs: body.budgetMs, cursor: 'none',
      });
    } catch (e: any) { return c.json({ error: e?.message ?? 'reap failed' }, 503); }
    await auditRaw({
      orgId: null, apiKeyId: auth?.apiKeyId ?? null,
      action: `admin.storage_leak_${body.reaper}_reaped`, resourceType: 'storage', resourceId: null,
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: { dry_run: body.dryRun, ...res, samples: res.samples.slice(0, 20) },
    }, { sync: true });
    return c.json({ dry_run: body.dryRun, knob, ...res, gib: +(res.bytes / 1024 ** 3).toFixed(3) });
  })

  // POST /internal/admin/orphan-backups/:sandboxId/adopt  body: { templateId }
  // Rebuilds the tombstone row that POST /v1/sandboxes/:id/restore-from-backup
  // needs, from evidence that survived the hard delete. The owning org is
  // proved from billing_events and is NOT accepted from the caller.
  .post('/orphan-backups/:sandboxId/adopt', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const sandboxId = c.req.param('sandboxId');
    const Body = z.object({ templateId: z.string().min(1) });
    let body: z.infer<typeof Body>;
    try { body = Body.parse(await c.req.json().catch(() => ({}))); }
    catch (e: any) { return c.json({ error: e?.message ?? 'templateId is required' }, 400); }
    const res = await adoptOrphanBackup({ sandboxId, templateId: body.templateId, verify: proveBackupObject });
    if (!res.ok) return c.json({ error: res.error, code: res.code }, res.status as any);
    await auditRaw({
      orgId: res.orgId, apiKeyId: auth?.apiKeyId ?? null,
      action: 'admin.orphan_backup_adopted', resourceType: 'sandbox', resourceId: sandboxId,
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: { s3_key: res.s3Key, template_id: body.templateId, cpu: res.cpu, ram_mb: res.ramMb, disk_gb: res.diskGb, gpus: res.gpus },
    }, { sync: true });
    return c.json({ ...res, next: `POST /v1/sandboxes/${sandboxId}/restore-from-backup` });
  });

// ── invite-resend throttle ────────────────────────────────────────────────
// One minute between resends of a given invite id. Prevents an admin from
// firing repeat "Resend" clicks that would burn Mailtrap send quota and
// possibly land in spam for the recipient.
const RESEND_THROTTLE_MS = 60_000;
const resendThrottle = new Map<string, number>();
// Idle sweep so the map doesn't grow monotonically as new invites appear.
// Same shape as apiKey lastTouched at auth.ts:75-88.
setInterval(() => {
  const cutoff = Date.now() - RESEND_THROTTLE_MS;
  for (const [k, v] of resendThrottle) if (v < cutoff) resendThrottle.delete(k);
}, RESEND_THROTTLE_MS).unref();

/** The systemd unit this process runs in, from its cgroup (/proc/self/cgroup's last *.service segment), or null. */
export function runtimeUnit(cgroup?: string): string | null {
  let text = cgroup;
  if (text === undefined) {
    try { text = readFileSync('/proc/self/cgroup', 'utf8'); } catch { return null; }
  }
  const units = text.match(/[A-Za-z0-9@:._\\-]+\.service/g);
  return units ? units[units.length - 1]! : null;
}
