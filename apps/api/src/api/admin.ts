import { juicefsNamespace, juicefsEnvironmentEnabled } from '../juicefsEnvironment';
// Admin endpoints under /internal/admin/. All routes return JSON — the React
// dashboard in apps/web/index.html consumes the .json variants exclusively.
// The earlier htmx-style HTML fragment endpoints (/hosts, /sandboxes, /billing,
// /templates, /audit, /commands) were dead — no caller outside spec-audit.sh,
// which now hits the .json variants directly. Removed ~110 LOC of duplicate
// SQL + Tailwind <table> markup.

import { Hono } from 'hono';
import { writeHeapSnapshot, heapSnapshotDir } from '../memoryWatch';
import { hostname } from 'node:os';
import { db } from '../db/client';
import { hostCommands, hosts, sandboxes, juicefsFilesystemBootstraps } from '../db/schema';
import { bauthInvitation, bauthMember, bauthOrganization } from '../auth/schema';
import { auditRaw, audit } from '../audit';
import { sql, eq } from 'drizzle-orm';
// Subpath, not the 'drizzle-orm' root: the root only reaches getTableColumns via
// `export * from './utils.js'`, and bun cannot resolve that star chain in a test
// file that mock.module()s a sibling — admin.invites/purge-storage both died on
// "Export named 'getTableColumns' not found". './utils' is a declared export.
import { getTableColumns } from 'drizzle-orm/utils';
import { ulid } from 'ulid';
import { z } from 'zod';
import type { AuthCtx } from '../auth';
import { captureStatefulTemplate } from '../seedBaker';
import { publicRegionForDatacenter } from '../regions';
import { effectiveConfig, setConfig, resetConfig, mergeJsonConfig, patchOrgOverride, cfgBool, cfgNumber, cfgJson, cfgString, meteringSource, juicefsDevelopmentEnvironment, sharedVolumeLimits, sharedVolumesGranted, localVolumesEnabled, localVolumesGranted, volumesEnabled, LOCAL_VOLUME_HARD_CEILINGS, LOCAL_VOLUME_TIER_DEFAULTS, VOLUME_CAPACITY_HARD_CEILINGS, K } from '../config';
import { meteringSourceStatus } from '../openmeter/meteringSource';
import { WIRED_METERS } from '../openmeter/contract';
import { usageExportDiagnostics } from '../openmeter/runtime';
import { readyJuicefsConfigFingerprint, juicefsBootstrapConfigFingerprint, JUICEFS_VOLUME_WIRE_VERSION } from '../juicefsHostCapability';
import { JuicefsHeartbeatMetrics } from './hosts';
import { aggregateJuicefsDependencyProbe, freshJuicefsV2Metrics } from '../juicefsAdminHealth';
import { juicefsMetaBackupFreshness } from '../juicefsMetaBackupFreshness';
import { createInvite, sendInviteEmail } from '../invites';
import { appBaseUrl } from '../email/client';
import { applyCreditAdjustment, getAccount, getLedger, grantLegacyTrialCredits } from '../credits';
import { billingEnforcedFor } from '../billingGate';
import { usageWindow, usageSeries } from '../usageSource';
import { reconcileWallets, reconcileAccruals, reconcilePayments, cashLedgerRows,
         fetchProviderCashTxns, reconcileSegments, COMPARED_KINDS } from '../billingReconcile';
import { invalidateOrgSuspension } from '../orgSuspension';
import { cutoverBlockers, performCutover, verifyCutover, cutoverActor } from '../billingCutover';
import { cachedAnalytics } from '../analyticsCache';
import { scanOrphanBackups, listOrphanBackups, reapOrphanBackups, adoptOrphanBackup, ORPHAN_RETENTION_DAYS } from '../orphanBackups';
import { proveBackupObject } from '../s3';

// How long an admin analytics aggregate stays servable. These endpoints read
// billing_events (999 MB on prod, 72% of the database) and audit_events, and
// their callers are polling dashboards — a finance figure that is up to a minute
// old is correct for every decision anyone makes from this panel, and the
// alternative is recomputing a multi-hundred-thousand-row aggregate per poll.
const ANALYTICS_TTL_MS = 60_000;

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
export async function boundedCount(countable: any | null, atLeast: number): Promise<{ total: number; exact: boolean }> {
  if (!countable) return { total: atLeast, exact: false };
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

// The only tier/organization fields this surface can change.  Keeping this
// list centralized does two things: it prevents a new Local/object-FUSE field
// from accidentally becoming writable through the JuiceFS panel, and gives
// merge regression tests a stable boundary to pin.
export const JUICEFS_LIMIT_FIELDS = [
  'juicefsVolumeMaxCount', 'juicefsVolumeMaxSizeGiB', 'juicefsVolumeMaxTotalGiB',
  'juicefsVolumeMaxInodes', 'juicefsVolumeMaxSnapshotsPerVolume',
  'juicefsSnapshotMaxTotalGiB', 'juicefsSnapshotMaxTotalInodes', 'juicefsSnapshotRetentionDays',
  'juicefsVolumeMaxMountedPerSandbox', 'juicefsVolumeMaxRwAttachments',
  'juicefsVolumeCreatePerMinute', 'juicefsVolumeCreatePerHour',
  'juicefsVolumeSnapshotPerTenMinutes', 'juicefsVolumeSnapshotPerDay',
  // Canonical bare repositories live outside /orgs/<org>/volumes. Their
  // capacity therefore has an explicit, independently-admitted policy.
  'juicefsGitProjectMaxCount', 'juicefsGitProjectMaxSizeGiB',
  'juicefsGitProjectMaxTotalGiB', 'juicefsGitProjectMaxInodes',
] as const;

type JuicefsLimitField = typeof JUICEFS_LIMIT_FIELDS[number];
type JuicefsLimitPatch = Partial<Record<JuicefsLimitField, number>> & { juicefsVolumeAllowRwMount?: boolean };

const juicefsLimitPatchShape: Record<string, z.ZodTypeAny> = Object.fromEntries(
  JUICEFS_LIMIT_FIELDS.map((field) => [field, z.number().int().min(0).max(100_000_000).optional()]),
);
juicefsLimitPatchShape.juicefsVolumeAllowRwMount = z.boolean().optional();
const JuicefsLimitPatchBody = z.object(juicefsLimitPatchShape).strict().refine(
  (value) => Object.keys(value).length > 0,
  'at least one JuiceFS limit is required',
);

/** Merge only JuiceFS tier fields, preserving every other product's keys. */
export function mergeJuicefsTierConfig(
  current: Record<string, unknown>, tier: string, patch: JuicefsLimitPatch,
): Record<string, unknown> {
  const existing = current[tier];
  const previous = existing && typeof existing === 'object' && !Array.isArray(existing)
    ? existing as Record<string, unknown>
    : {};
  const own: Record<string, unknown> = {};
  for (const field of JUICEFS_LIMIT_FIELDS) if (patch[field] !== undefined) own[field] = patch[field];
  if (patch.juicefsVolumeAllowRwMount !== undefined) own.juicefsVolumeAllowRwMount = patch.juicefsVolumeAllowRwMount;
  return { ...current, [tier]: { ...previous, ...own } };
}

/** Merge/grant/reset only JuiceFS organization override fields. */
export function mergeJuicefsOrgOverride(
  current: Record<string, unknown>, orgId: string,
  change: { grant?: boolean; patch?: JuicefsLimitPatch; reset?: boolean },
): Record<string, unknown> {
  const existing = current[orgId];
  const next: Record<string, unknown> = existing && typeof existing === 'object' && !Array.isArray(existing)
    ? { ...(existing as Record<string, unknown>) }
    : {};
  if (change.reset) {
    for (const field of JUICEFS_LIMIT_FIELDS) delete next[field];
    delete next.juicefsVolumeAllowRwMount;
  }
  if (change.patch) {
    for (const field of JUICEFS_LIMIT_FIELDS) if (change.patch[field] !== undefined) next[field] = change.patch[field];
    if (change.patch.juicefsVolumeAllowRwMount !== undefined) next.juicefsVolumeAllowRwMount = change.patch.juicefsVolumeAllowRwMount;
  }
  if (change.grant !== undefined) next.juicefsVolumes = change.grant;
  // Do not leave an empty phantom org override after a reset. A disabled grant
  // is intentionally material: it is an explicit revocation and remains.
  const nextMap = { ...current };
  if (Object.keys(next).length) nextMap[orgId] = next;
  else delete nextMap[orgId];
  return nextMap;
}

function publicJuicefsConfigMap(source: unknown): Record<string, unknown> {
  const inMap = source && typeof source === 'object' && !Array.isArray(source) ? source as Record<string, unknown> : {};
  const out: Record<string, unknown> = {};
  for (const [id, raw] of Object.entries(inMap)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const row = raw as Record<string, unknown>;
    const safe: Record<string, unknown> = {};
    for (const field of JUICEFS_LIMIT_FIELDS) if (typeof row[field] === 'number') safe[field] = row[field];
    if (typeof row.juicefsVolumeAllowRwMount === 'boolean') safe.juicefsVolumeAllowRwMount = row.juicefsVolumeAllowRwMount;
    if (typeof row.juicefsVolumes === 'boolean') safe.juicefsVolumes = row.juicefsVolumes;
    if (Object.keys(safe).length) out[id] = safe;
  }
  return out;
}

const JuicefsFlagsBody = z.object({
  juicefsVolumesEnabled: z.boolean().optional(),
  juicefsMultiRwEnabled: z.boolean().optional(),
  juicefsSnapshotsEnabled: z.boolean().optional(),
  juicefsGitWorkspacesEnabled: z.boolean().optional(),
  juicefsBillingEvidenceEnabled: z.boolean().optional(),
}).strict().refine((value) => Object.keys(value).length > 0, 'at least one flag is required');
const JuicefsOrgBody = z.object({
  grant: z.boolean().optional(),
  limits: JuicefsLimitPatchBody.optional(),
  resetLimits: z.boolean().optional(),
}).strict().refine((value) => value.grant !== undefined || value.limits !== undefined || value.resetLimits === true, 'grant, limits, or resetLimits is required');

// This is intentionally an Admin-only verification lookup, not a billing API.
// It proves that one already-verified host operation produced one durable
// observe-only sample/outbox entry without disclosing measured values, project
// names, volume names, paths, storage coordinates, or a future delivery URL.
const JuicefsEvidenceQuery = z.object({
  kind: z.enum(['volume', 'git']),
  org_id: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
  source_operation_id: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
}).strict();

export function redactedJuicefsEvidence(
  kind: 'volume' | 'git',
  sampleCountValue: unknown,
  outboxStateValue: unknown,
): { kind: 'volume' | 'git'; present: boolean; sample_count: number; outbox_state: 'pending' | 'delivering' | 'delivered' | null; delivered: boolean } {
  const count = Number(sampleCountValue);
  // Source operation IDs are unique in each stream. Keep the response bounded
  // while preserving a duplicate/corruption signal as count=2 rather than
  // accidentally presenting it as one valid fixture receipt.
  const sampleCount = Number.isSafeInteger(count) ? Math.max(0, Math.min(2, count)) : 0;
  const outboxState = typeof outboxStateValue === 'string' && ['pending', 'delivering', 'delivered'].includes(outboxStateValue)
    ? outboxStateValue as 'pending' | 'delivering' | 'delivered' : null;
  return {
    kind,
    present: sampleCount === 1,
    sample_count: sampleCount,
    outbox_state: outboxState,
    delivered: outboxState === 'delivered',
  };
}

// Business-key charset for admin credit adjustments (POST /orgs/:id/credits) —
// restricted so it stays greppable in the ledger. Shared between the body
// field (validated by zod at the route) and the `Idempotency-Key` header
// (which zod never sees, since headers aren't part of the parsed body).
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9:_.\-]{1,200}$/;

// One heap walk at a time per colour: two concurrent walks double an
// event-loop pause that is already the expensive part of this endpoint.
let heapSnapshotInFlight = false;

export const adminRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  // ── JSON endpoints — what the React panel consumes ─────────────────────────

  .get('/hosts.json', async (c) => c.json(await db.select().from(hosts).orderBy(hosts.region, hosts.zone)))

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

  // Lane-specific JuiceFS operator projection. This endpoint intentionally
  // has no metadata URL, database role/credentials, object storage coordinate,
  // host filesystem root, cache directory or tenant file/path. The browser
  // receives only admission state and bounded aggregate health.
  .get('/juicefs.json', async (c) => {
    if (!juicefsEnvironmentEnabled()) {
      return c.json({ environment: null, state: 'unavailable', reason: 'juicefs_environment_required' });
    }
    const [bootstrap] = await db.select({
      state: juicefsFilesystemBootstraps.state,
      filesystemName: juicefsFilesystemBootstraps.filesystemName,
      filesystemUuid: juicefsFilesystemBootstraps.filesystemUuid,
      bootstrapConfigFingerprint: juicefsFilesystemBootstraps.bootstrapConfigFingerprint,
      storageIdentityHash: juicefsFilesystemBootstraps.storageIdentityHash,
      bootstrapOwnerHostId: juicefsFilesystemBootstraps.bootstrapOwnerHostId,
      leaseExpiresAt: juicefsFilesystemBootstraps.leaseExpiresAt,
      updatedAt: juicefsFilesystemBootstraps.updatedAt,
      completedAt: juicefsFilesystemBootstraps.completedAt,
    }).from(juicefsFilesystemBootstraps)
      .where(eq(juicefsFilesystemBootstraps.namespace, juicefsNamespace())).limit(1);
    const expectedFingerprint = await readyJuicefsConfigFingerprint();
    const expectedBootstrapFingerprint = juicefsBootstrapConfigFingerprint();
    const expectedStorageIdentityHash = bootstrap?.storageIdentityHash && /^[0-9a-f]{64}$/.test(bootstrap.storageIdentityHash)
      ? bootstrap.storageIdentityHash : null;
    const rawHosts: any = await db.execute(sql`
      SELECT id, state, last_heartbeat, juicefs_volume_v, juicefs_config_fingerprint,
             juicefs_bootstrap_v, juicefs_bootstrap_config_fingerprint,
             juicefs_storage_identity_hash,
             juicefs_git_v, juicefs_snapshot_v, metadata
        FROM hosts
       WHERE state <> 'gone'
       ORDER BY id
       LIMIT 200`);
    const now = Date.now();
    const projectMetric = (raw: any) => {
      // Metadata is not an authority boundary.  Validate the whole strict v1
      // payload again before projecting any field from an older/corrupt row;
      // a partial counter set is unavailable, not a misleading row of zeroes.
      const parsed = JuicefsHeartbeatMetrics.safeParse(raw);
      if (!parsed.success) return null;
      const metrics = parsed.data;
      // A v3 host is a v2 host plus the trash block. This used to be
      // `metrics.version === 2`, which would have projected EVERY v2 field as
      // null the moment a host shipped v3 — the panel would have looked like a
      // fleet-wide capability regression caused by adding a field.
      const v2 = metrics.version === 2 || metrics.version === 3 ? metrics : null;
      const v3 = metrics.version === 3 ? metrics : null;
      // Unmeasured trash is unavailable, not zero. Zero is what the defect
      // looked like from here for the whole of its life.
      const trashOk = v3 !== null && v3.trashMeasured;
      return {
        wire_version: metrics.version,
        mount_healthy: metrics.mountHealthy, cache_pressure: metrics.cachePressure, cache_free_bytes: metrics.cacheFreeBytes,
        active_attachments: metrics.activeAttachments,
        commands: metrics.commands, command_errors: metrics.commandErrors,
        command_latency_micros: metrics.commandLatencyMicros,
        metadata_ops: metrics.metadataOps, metadata_errors: metrics.metadataErrors,
        metadata_latency_micros: metrics.metadataLatencyMicros, object_store_errors: metrics.objectStoreErrors,
        quota_reconciliations: metrics.quotaReconciliations, quota_drift: metrics.quotaDrift,
        attach_ops: metrics.attachOps, detach_ops: metrics.detachOps, snapshot_ops: metrics.snapshotOps,
        git_ops: metrics.gitOps, recovery_failures: metrics.recoveryFailures,
        active_clients: v2 ? v2.activeClients : null,
        cache_used_bytes: v2 ? v2.cacheUsedBytes : null,
        cache_configured_bytes: v2 ? v2.cacheConfiguredBytes : null,
        metadata_db_healthy: v2 ? v2.metadataDbHealthy : null,
        metadata_db_age_ms: v2 ? v2.metadataDbAgeMillis : null,
        object_store_healthy: v2 ? v2.objectStoreHealthy : null,
        object_store_age_ms: v2 ? v2.objectStoreAgeMillis : null,
        mount_recovery_attempts: v2 ? v2.mountRecoveryAttempts : null,
        mount_recovery_successes: v2 ? v2.mountRecoverySuccesses : null,
        attach_latency_micros: v2 ? v2.attachLatencyMicros : null,
        attach_failures: v2 ? v2.attachFailures : null,
        detach_latency_micros: v2 ? v2.detachLatencyMicros : null,
        detach_failures: v2 ? v2.detachFailures : null,
        snapshot_latency_micros: v2 ? v2.snapshotLatencyMicros : null,
        snapshot_failures: v2 ? v2.snapshotFailures : null,
        git_latency_micros: v2 ? v2.gitLatencyMicros : null,
        git_failures: v2 ? v2.gitFailures : null,
        // The retained-but-deleted reservoir. `declared` is what this fleet
        // configured; `observed` is what the filesystem's format record
        // actually says. A gap between them means a declared retention was
        // never applied, which is the state this whole change exists to make
        // visible. Neither is attributed to an org or a volume, on purpose.
        trash_measured: v3 ? v3.trashMeasured : null,
        trash_present: v3 ? v3.trashPresent : null,
        trash_retention_days_declared: v3 ? v3.trashRetentionDaysDeclared : null,
        trash_retention_days_observed: v3 ? (v3.trashRetentionDaysObserved ?? null) : null,
        trash_bytes: trashOk ? v3!.trashBytes : null,
        trash_inodes: trashOk ? v3!.trashInodes : null,
        trash_buckets: trashOk ? v3!.trashBuckets : null,
        trash_oldest_bucket_age_hours: trashOk ? (v3!.trashOldestBucketAgeHours ?? null) : null,
        trash_observation_age_ms: v3 ? v3.trashObservationAgeMillis : null,
      };
    };
    const hostProjection = (rawHosts as any[]).map((host) => {
      const heartbeatMs = host.last_heartbeat ? new Date(host.last_heartbeat).getTime() : NaN;
      const heartbeatAgeS = Number.isFinite(heartbeatMs) ? Math.max(0, Math.floor((now - heartbeatMs) / 1000)) : null;
      const sampleAt = typeof host.metadata?.juicefsMetricsAt === 'string' ? Date.parse(host.metadata.juicefsMetricsAt) : NaN;
      const metricsAgeS = Number.isFinite(sampleAt) ? Math.max(0, Math.floor((now - sampleAt) / 1000)) : null;
      const metrics = projectMetric(host.metadata?.juicefsMetrics);
      const fresh = heartbeatAgeS !== null && heartbeatAgeS <= 60;
      const sampleFresh = metricsAgeS !== null && metricsAgeS <= 60;
      const storageIdentityHash = typeof host.juicefs_storage_identity_hash === 'string' && /^[0-9a-f]{64}$/.test(host.juicefs_storage_identity_hash)
        ? host.juicefs_storage_identity_hash : null;
      let compatibility = 'unavailable';
      if (!expectedFingerprint) compatibility = 'unavailable';
      else if (!fresh) compatibility = 'stale';
      else if (host.juicefs_volume_v !== JUICEFS_VOLUME_WIRE_VERSION) compatibility = 'incompatible';
      else if (host.juicefs_config_fingerprint !== expectedFingerprint) compatibility = 'mismatched';
      // The full mount fingerprint already protects scheduling, but this
      // separate audit projection must not call a host compatible until its
      // heartbeat also proves the exact bootstrap storage namespace hash.
      else if (!expectedStorageIdentityHash || !storageIdentityHash) compatibility = 'unavailable';
      else if (storageIdentityHash !== expectedStorageIdentityHash) compatibility = 'storage_mismatched';
      else if (!sampleFresh || !metrics) compatibility = 'unavailable';
      else if (!metrics.mount_healthy || metrics.cache_pressure) compatibility = 'degraded';
      else compatibility = 'compatible';
      return {
        id: host.id, state: host.state, heartbeat_age_s: heartbeatAgeS,
        juicefs_bootstrap_v: host.juicefs_bootstrap_v ?? 0,
        bootstrap_carrier: !expectedBootstrapFingerprint ? 'unavailable'
          : !fresh ? 'stale'
            : host.juicefs_bootstrap_v !== 1 ? 'incompatible'
              : host.juicefs_bootstrap_config_fingerprint !== expectedBootstrapFingerprint ? 'mismatched'
                : 'compatible',
        juicefs_volume_v: host.juicefs_volume_v ?? 0,
        juicefs_git_v: host.juicefs_git_v ?? 0, juicefs_snapshot_v: host.juicefs_snapshot_v ?? 0,
        // Hash only. The host derives this from its root-only carrier; no
        // storage endpoint, bucket, physical prefix, project ID, or secret is
        // read by or returned from the control plane.
        storage_identity_hash: storageIdentityHash,
        // The host's own mount fingerprint, beside the expected one below.
        //
        // WHY IT IS RETURNED. `compatibility: 'mismatched'` used to be the end
        // of the trail: an operator learned THAT a host disagreed and nothing
        // more. The host does not log it either — a host whose configuration is
        // valid and self-consistent but different believes it is perfectly
        // healthy and says nothing — so the only remaining move was to read
        // juicefsConfigFingerprint in Go and diff env by hand across the fleet.
        // Meanwhile the host is silently unschedulable for shared volumes.
        //
        // Non-secret by construction, which is the point of the design: the
        // metadata URL is reduced to a digest of a REBUILT identity with the
        // password excluded, and every other framed field is a filesystem name,
        // a UUID, an endpoint, a region, a bucket, a prefix, a mount root, a
        // cache size or a CA digest. Super-admin only, like the rest of this
        // route.
        juicefs_config_fingerprint: typeof host.juicefs_config_fingerprint === 'string' ? host.juicefs_config_fingerprint : null,
        compatibility, metrics_age_s: metricsAgeS, metrics,
      };
    });
    // A heartbeat and its metrics are independent observations.  Do not let a
    // stale V2 sample turn an old dependency result into either "healthy" or
    // "degraded" in the admin rail.  A host that has not supplied a fresh
    // probe is simply unavailable until its next bounded heartbeat.
    const freshV2Metrics = freshJuicefsV2Metrics(hostProjection.map((host) => ({
      heartbeatAgeS: host.heartbeat_age_s,
      metricsAgeS: host.metrics_age_s,
      metrics: host.metrics ? {
        version: host.metrics.wire_version,
        commands: host.metrics.commands, commandErrors: host.metrics.command_errors, commandLatencyMicros: host.metrics.command_latency_micros,
        metadataOps: host.metrics.metadata_ops, metadataErrors: host.metrics.metadata_errors, metadataLatencyMicros: host.metrics.metadata_latency_micros,
        objectStoreErrors: host.metrics.object_store_errors, quotaReconciliations: host.metrics.quota_reconciliations, quotaDrift: host.metrics.quota_drift,
        attachOps: host.metrics.attach_ops, detachOps: host.metrics.detach_ops, snapshotOps: host.metrics.snapshot_ops, gitOps: host.metrics.git_ops,
        recoveryFailures: host.metrics.recovery_failures, activeAttachments: host.metrics.active_attachments, cacheFreeBytes: host.metrics.cache_free_bytes,
        cachePressure: host.metrics.cache_pressure, mountHealthy: host.metrics.mount_healthy,
        ...(host.metrics.wire_version >= 2 ? {
          cacheUsedBytes: host.metrics.cache_used_bytes, cacheConfiguredBytes: host.metrics.cache_configured_bytes,
          metadataDbHealthy: host.metrics.metadata_db_healthy, metadataDbAgeMillis: host.metrics.metadata_db_age_ms,
          objectStoreHealthy: host.metrics.object_store_healthy, objectStoreAgeMillis: host.metrics.object_store_age_ms,
          activeClients: host.metrics.active_clients, mountRecoveryAttempts: host.metrics.mount_recovery_attempts,
          mountRecoverySuccesses: host.metrics.mount_recovery_successes, attachLatencyMicros: host.metrics.attach_latency_micros,
          attachFailures: host.metrics.attach_failures, detachLatencyMicros: host.metrics.detach_latency_micros,
          detachFailures: host.metrics.detach_failures, snapshotLatencyMicros: host.metrics.snapshot_latency_micros,
          snapshotFailures: host.metrics.snapshot_failures, gitLatencyMicros: host.metrics.git_latency_micros, gitFailures: host.metrics.git_failures,
        } : {}),
        ...(host.metrics.wire_version >= 3 ? {
          trashMeasured: host.metrics.trash_measured, trashPresent: host.metrics.trash_present,
          trashRetentionDaysDeclared: host.metrics.trash_retention_days_declared,
          trashRetentionDaysObserved: host.metrics.trash_retention_days_observed ?? undefined,
          trashBytes: host.metrics.trash_bytes ?? 0, trashInodes: host.metrics.trash_inodes ?? 0,
          trashBuckets: host.metrics.trash_buckets ?? 0,
          trashOldestBucketAgeHours: host.metrics.trash_oldest_bucket_age_hours ?? undefined,
          trashObservationAgeMillis: host.metrics.trash_observation_age_ms ?? 0,
        } : {}),
      } as any : null,
    })));
    const aggregateProbe = (field: 'metadata_db_healthy' | 'object_store_healthy', age: 'metadata_db_age_ms' | 'object_store_age_ms') => {
      return aggregateJuicefsDependencyProbe(freshV2Metrics,
        field === 'metadata_db_healthy' ? 'metadataDbHealthy' : 'objectStoreHealthy',
        age === 'metadata_db_age_ms' ? 'metadataDbAgeMillis' : 'objectStoreAgeMillis');
    };
    // JuiceFS Trash is ONE tree shared by every host that mounts the
    // filesystem, so this is deliberately NOT a sum over hosts — that would
    // multiply the reservoir by the fleet size. Each fresh v3 host is an
    // independent observation of the same thing; take the most recently
    // measured one and report how many hosts agreed, so a real disagreement is
    // visible as a disagreement rather than as extra bytes.
    //
    // These bytes are not attributed to any organization or volume, and are not
    // billed. JuiceFS records only `<parentInode>-<inode>-<name>` per trashed
    // entry and `rm -rf` trashes the parent directories too, so the path back
    // to a volume is usually already gone; see the host agent's
    // juicefsTrashAttributionVerdict.
    const trashObservers = hostProjection.filter((host) => host.metrics?.wire_version === 3
      && host.heartbeat_age_s !== null && host.heartbeat_age_s <= 60
      && host.metrics_age_s !== null && host.metrics_age_s <= 60);
    const trashMeasuredObservers = trashObservers.filter((host) => host.metrics?.trash_measured === true);
    const freshestTrash = trashMeasuredObservers
      .slice()
      .sort((a, b) => (a.metrics?.trash_observation_age_ms ?? 0) - (b.metrics?.trash_observation_age_ms ?? 0))[0]?.metrics ?? null;
    const declaredRetentions = [...new Set(trashObservers
      .map((host) => host.metrics?.trash_retention_days_declared)
      .filter((days): days is number => typeof days === 'number'))];
    const observedRetentions = [...new Set(trashObservers
      .map((host) => host.metrics?.trash_retention_days_observed)
      .filter((days): days is number => typeof days === 'number'))];
    const filesystemTrash = {
      // `state` is what an operator reads first. `unavailable` means no host
      // could look, which is a different and more urgent thing than an empty
      // reservoir.
      state: !trashObservers.length ? 'unavailable' : freshestTrash ? 'measured' : 'unmeasured',
      observing_hosts: trashObservers.length,
      measuring_hosts: trashMeasuredObservers.length,
      bytes: freshestTrash?.trash_bytes ?? null,
      inodes: freshestTrash?.trash_inodes ?? null,
      hour_buckets: freshestTrash?.trash_buckets ?? null,
      oldest_bucket_age_hours: freshestTrash?.trash_oldest_bucket_age_hours ?? null,
      observation_age_ms: freshestTrash?.trash_observation_age_ms ?? null,
      // Declared is what the fleet configured; observed is what the filesystem
      // format record actually says. They must be equal. A gap means a declared
      // retention was never applied, which is the state that let an unexamined
      // default govern every tenant's deleted bytes in the first place.
      retention_days_declared: declaredRetentions.length === 1 ? declaredRetentions[0] : null,
      retention_days_observed: observedRetentions.length === 1 ? observedRetentions[0] : null,
      retention_converged: declaredRetentions.length === 1 && observedRetentions.length === 1
        && declaredRetentions[0] === observedRetentions[0],
      // A fleet whose hosts declare different retentions is misconfigured and
      // must not be shown one number.
      retention_declaration_split: declaredRetentions.length > 1,
      attribution: 'filesystem-wide: not attributed to an organization or volume, and not billed',
    };
    const summaryRows: any = await db.execute(sql`
      SELECT
        (SELECT count(*)::int FROM volumes WHERE driver = 'juicefs' AND deleted_at IS NULL) AS volume_count,
        (SELECT count(*)::int FROM volume_attachments WHERE driver = 'juicefs' AND state IN ('pending', 'attached', 'detaching')) AS active_attachments,
        (SELECT count(*)::int FROM volume_attachments WHERE driver = 'juicefs' AND state = 'attached' AND mode = 'rw') AS active_rw_attachments,
        -- Do not call the emergency lock converged until every pre-existing
        -- RW export has a positive quiesce/detach receipt. Stale/uncertain
        -- hosts intentionally remain in this observable outstanding count.
        (SELECT count(*)::int FROM volume_attachments WHERE driver = 'juicefs' AND mode = 'rw' AND detached_at IS NULL AND state IN ('attached', 'detaching')) AS emergency_rw_outstanding,
        (SELECT count(*)::int FROM juicefs_volume_operations WHERE kind = 'quiesce' AND state IN ('pending', 'dispatched')) AS emergency_quiescing,
        (SELECT count(*)::int FROM juicefs_volume_operations WHERE kind = 'quiesce' AND state = 'uncertain') AS emergency_quiesce_uncertain,
        (SELECT COALESCE(sum(usage_bytes), 0)::bigint FROM volumes WHERE driver = 'juicefs' AND deleted_at IS NULL) AS logical_bytes,
        (SELECT COALESCE(sum(usage_inodes), 0)::bigint FROM volumes WHERE driver = 'juicefs' AND deleted_at IS NULL) AS logical_inodes,
        (SELECT COALESCE(sum(usage_drift_bytes), 0)::bigint FROM volumes WHERE driver = 'juicefs' AND deleted_at IS NULL) AS usage_drift_bytes,
        (SELECT COALESCE(sum(usage_drift_inodes), 0)::bigint FROM volumes WHERE driver = 'juicefs' AND deleted_at IS NULL) AS usage_drift_inodes,
        (SELECT COALESCE(sum(quota_drift_bytes), 0)::bigint FROM volumes WHERE driver = 'juicefs' AND deleted_at IS NULL) AS quota_drift_bytes,
        (SELECT COALESCE(sum(quota_drift_inodes), 0)::bigint FROM volumes WHERE driver = 'juicefs' AND deleted_at IS NULL) AS quota_drift_inodes,
        (SELECT count(*)::int FROM volume_snapshots WHERE driver = 'juicefs' AND state = 'ready' AND deleted_at IS NULL) AS ready_snapshots,
        (SELECT COALESCE(sum(logical_bytes), 0)::bigint FROM volume_snapshots WHERE driver = 'juicefs' AND state = 'ready' AND deleted_at IS NULL) AS snapshot_logical_bytes,
        (SELECT count(*)::int FROM juicefs_volume_operations WHERE state = 'uncertain') AS uncertain_operations,
        (SELECT count(*)::int FROM juicefs_volume_operations WHERE state = 'uncertain' AND manual_required_at IS NOT NULL) AS manual_required_operations,
        -- Broken out of manual_required_operations on purpose. An operation
        -- that ran out of bounded retries is a different signal from a host
        -- receipt that asked for manual recovery: it means the re-drive loop
        -- gave up, which is the one thing that used to happen silently.
        (SELECT count(*)::int FROM juicefs_volume_operations
          WHERE state = 'uncertain' AND manual_required_at IS NOT NULL
            AND error = 'JuiceFS operation exhausted its bounded retries and requires manual recovery')
          AS retry_exhausted_operations,
        -- Terminal failures that are no longer being re-driven. Before bounded
        -- retry existed every one of these was invisible: nothing selected
        -- 'failed', and deletion_error reached only a client still polling.
        (SELECT count(*)::int FROM juicefs_volume_operations
          WHERE state = 'failed' AND completed_at > NOW() - INTERVAL '24 hours') AS failed_operations_24h,
        (SELECT count(*)::int FROM juicefs_host_enrollments WHERE state = 'uncertain') AS uncertain_enrollments,
        (SELECT count(*)::int FROM juicefs_git_workspaces WHERE deleted_at IS NULL AND state <> 'deleted') AS git_workspaces,
        (SELECT count(*)::int FROM juicefs_git_workspaces WHERE deleted_at IS NULL AND state IN ('retained', 'deleting')) AS git_retained_workspaces,
        (SELECT min(retention_until) FROM juicefs_git_workspaces WHERE deleted_at IS NULL AND retention_until IS NOT NULL) AS git_next_retention_until,
        (SELECT count(*)::int FROM juicefs_git_projects WHERE deleted_at IS NULL AND state <> 'deleted') AS git_projects,
        (SELECT COALESCE(sum(quota_bytes), 0)::bigint FROM juicefs_git_projects WHERE deleted_at IS NULL AND state <> 'deleted') AS git_quota_bytes,
        (SELECT COALESCE(sum(inode_quota), 0)::bigint FROM juicefs_git_projects WHERE deleted_at IS NULL AND state <> 'deleted') AS git_inode_quota,
        -- These remain NULL until a host returns the strict project quota/status
        -- receipt. Project bare usage is never inferred from a volume sample.
        (SELECT sum(logical_bytes)::bigint FROM juicefs_git_projects WHERE deleted_at IS NULL AND state <> 'deleted' AND logical_bytes IS NOT NULL) AS git_logical_bytes,
        (SELECT sum(logical_inodes)::bigint FROM juicefs_git_projects WHERE deleted_at IS NULL AND state <> 'deleted' AND logical_inodes IS NOT NULL) AS git_logical_inodes,
        (SELECT COALESCE(sum(usage_drift_bytes), 0)::bigint FROM juicefs_git_projects WHERE deleted_at IS NULL AND state <> 'deleted') AS git_usage_drift_bytes,
        (SELECT COALESCE(sum(usage_drift_inodes), 0)::bigint FROM juicefs_git_projects WHERE deleted_at IS NULL AND state <> 'deleted') AS git_usage_drift_inodes,
        (SELECT max(usage_reconciled_at) FROM juicefs_git_projects WHERE deleted_at IS NULL AND state <> 'deleted') AS git_usage_reconciled_at,
        (SELECT count(*)::int FROM juicefs_usage_evidence_samples) AS billing_evidence_samples,
        (SELECT count(*)::int FROM juicefs_usage_evidence_outbox WHERE state = 'pending') AS billing_evidence_outbox_pending,
        (SELECT count(*)::int FROM juicefs_usage_evidence_outbox WHERE state = 'delivering') AS billing_evidence_outbox_delivering,
        (SELECT count(*)::int FROM juicefs_usage_evidence_outbox WHERE state = 'delivered') AS billing_evidence_outbox_delivered,
        (SELECT max(observed_at) FROM juicefs_usage_evidence_samples) AS billing_evidence_last_observed_at,
        (SELECT count(*)::int FROM juicefs_usage_evidence_watermarks WHERE cleanup_confirmed_at IS NOT NULL) AS billing_evidence_cleanup_confirmed,
        -- Canonical bare repositories have their own observe-only stream. Do
        -- not add these samples to a volume total: a project has no volume
        -- owner and worktree bytes are already accounted by /live usage.
        (SELECT count(*)::int FROM juicefs_git_usage_evidence_samples) AS git_billing_evidence_samples,
        (SELECT count(*)::int FROM juicefs_git_usage_evidence_outbox WHERE state = 'pending') AS git_billing_evidence_outbox_pending,
        (SELECT count(*)::int FROM juicefs_git_usage_evidence_outbox WHERE state = 'delivered') AS git_billing_evidence_outbox_delivered,
        (SELECT max(observed_at) FROM juicefs_git_usage_evidence_samples) AS git_billing_evidence_last_observed_at,
        (SELECT count(*)::int FROM juicefs_git_usage_evidence_watermarks WHERE cleanup_confirmed_at IS NOT NULL) AS git_billing_evidence_cleanup_confirmed`);
    const summary = summaryRows?.[0] ?? {};
    // Read live, on every request, from the backup prefix itself. There is no
    // stored verdict to go stale and nothing to clear after a fix: a dump that
    // lands one second before this call is already reported as healthy.
    const metadataBackup = await juicefsMetaBackupFreshness();
    const uncertain: any = await db.execute(sql`
      SELECT id, kind, state, volume_id, target_volume_id, attachment_id, snapshot_id,
             host_id, attempt, manual_required_at, manual_resolution, created_at, updated_at
        FROM juicefs_volume_operations
       WHERE state = 'uncertain'
       ORDER BY updated_at DESC
       LIMIT 50`);
    return c.json({
      environment: juicefsNamespace(),
      flags: {
        juicefs_volumes_enabled: cfgBool(K.JUICEFS_VOLUMES_ENABLED),
        juicefs_multi_rw_enabled: cfgBool(K.JUICEFS_MULTI_RW_ENABLED),
        juicefs_snapshots_enabled: cfgBool(K.JUICEFS_SNAPSHOTS_ENABLED),
        juicefs_git_workspaces_enabled: cfgBool(K.JUICEFS_GIT_WORKSPACES_ENABLED),
        // Observe-only: not wallet settlement, pricing, physical S3 usage, or
        // sandbox-rootfs billing. The count below is safe aggregate health.
        juicefs_billing_evidence_enabled: cfgBool(K.JUICEFS_BILLING_EVIDENCE_ENABLED),
        emergency_write_lock: cfgBool(K.JUICEFS_EMERGENCY_WRITE_LOCK),
      },
      tiers: publicJuicefsConfigMap(cfgJson(K.TIERS)),
      org_overrides: publicJuicefsConfigMap(cfgJson(K.ORG_OVERRIDES)),
      bootstrap: bootstrap ? {
        state: bootstrap.state, filesystem_name: bootstrap.filesystemName,
        uuid_recorded: Boolean(bootstrap.filesystemUuid), owner_host_id: bootstrap.bootstrapOwnerHostId,
        storage_identity_hash: bootstrap.storageIdentityHash ?? null,
        lease_expires_at: bootstrap.leaseExpiresAt, updated_at: bootstrap.updatedAt, completed_at: bootstrap.completedAt,
      } : { state: 'uninitialized', uuid_recorded: false },
      // V1 hosts do not prove dependency probes. V2 reports only bounded
      // host-global health/age—not a URL, database role, bucket or endpoint.
      metadata_database: aggregateProbe('metadata_db_healthy', 'metadata_db_age_ms'),
      object_storage: aggregateProbe('object_store_healthy', 'object_store_age_ms'),
      // Whether this filesystem could be rebuilt at all. The two probes above
      // answer "are the halves reachable right now"; this answers "if the
      // metadata half were lost, is there anything to restore it from". A
      // healthy metadata_database with a missing metadata_backup is object data
      // that is present and not recoverable.
      metadata_backup: metadataBackup,
      trash: filesystemTrash,
      expected_fingerprint_recorded: Boolean(expectedFingerprint),
      // The value each host's own fingerprint above is compared against: what
      // the host that formatted this filesystem recorded at bootstrap. A
      // boolean alone cannot be diffed against anything.
      expected_config_fingerprint: expectedFingerprint ?? null,
      hosts: hostProjection,
      summary,
      uncertain_operations: uncertain,
    });
  })

  // Exact fixture proof for the Development acceptance verifier. The source
  // operation is an opaque stable ID; this response never returns its raw
  // payload/result, any logical-byte value, or an outbox delivery destination.
  .get('/juicefs/evidence.json', async (c) => {
    if (!juicefsDevelopmentEnvironment()) {
      return c.json({ development_only: true, state: 'unavailable', reason: 'development_environment_required' }, 404);
    }
    const parsed = JuicefsEvidenceQuery.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: zodMessage(parsed.error), code: 'bad_request' }, 400);
    const input = parsed.data;
    const rows: any = input.kind === 'volume'
      ? await db.execute(sql`
          SELECT count(s.id)::int AS sample_count, max(o.state) AS outbox_state
            FROM juicefs_usage_evidence_samples s
            LEFT JOIN juicefs_usage_evidence_outbox o ON o.sample_id = s.id
           WHERE s.org_id = ${input.org_id} AND s.source_operation_id = ${input.source_operation_id}`)
      : await db.execute(sql`
          SELECT count(s.id)::int AS sample_count, max(o.state) AS outbox_state
            FROM juicefs_git_usage_evidence_samples s
            LEFT JOIN juicefs_git_usage_evidence_outbox o ON o.sample_id = s.id
           WHERE s.org_id = ${input.org_id} AND s.source_operation_id = ${input.source_operation_id}`);
    const row = rows?.[0] ?? {};
    return c.json({
      org_id: input.org_id,
      source_operation_id: input.source_operation_id,
      evidence: redactedJuicefsEvidence(input.kind, row.sample_count, row.outbox_state),
    });
  })

  .put('/juicefs/flags', async (c) => {
    if (!juicefsEnvironmentEnabled()) return c.json({ error: 'JuiceFS environment is not configured' }, 404);
    let body: z.infer<typeof JuicefsFlagsBody>;
    try { body = JuicefsFlagsBody.parse(await c.req.json()); } catch (e: any) { return c.json({ error: zodMessage(e) }, 400); }
    const auth = c.get('auth'); const actor = auth?.apiKeyId ?? auth?.role ?? 'admin';
    const candidates: Array<[string, boolean | undefined]> = [
      [K.JUICEFS_VOLUMES_ENABLED, body.juicefsVolumesEnabled],
      [K.JUICEFS_MULTI_RW_ENABLED, body.juicefsMultiRwEnabled],
      [K.JUICEFS_SNAPSHOTS_ENABLED, body.juicefsSnapshotsEnabled],
      [K.JUICEFS_GIT_WORKSPACES_ENABLED, body.juicefsGitWorkspacesEnabled],
      [K.JUICEFS_BILLING_EVIDENCE_ENABLED, body.juicefsBillingEvidenceEnabled],
    ];
    const writes: Array<[string, boolean]> = candidates.filter((pair): pair is [string, boolean] => typeof pair[1] === 'boolean');
    try {
      for (const [key, value] of writes) await setConfig(key, value, actor);
      await audit(c, 'juicefs.admin_flags_updated', { resourceType: 'config', resourceId: 'juicefs', metadata: { keys: writes.map(([key]) => key) } });
      return c.json({ ok: true });
    } catch (e: any) { return c.json({ error: e?.message ?? 'unable to update flags' }, 400); }
  })

  .put('/juicefs/emergency-write-lock', async (c) => {
    if (!juicefsEnvironmentEnabled()) return c.json({ error: 'JuiceFS environment is not configured' }, 404);
    let body: { enabled: boolean };
    try { body = z.object({ enabled: z.boolean() }).strict().parse(await c.req.json()); } catch (e: any) { return c.json({ error: zodMessage(e) }, 400); }
    const auth = c.get('auth');
    try {
      await setConfig(K.JUICEFS_EMERGENCY_WRITE_LOCK, body.enabled, auth?.apiKeyId ?? auth?.role ?? 'admin');
      await audit(c, 'juicefs.admin_emergency_write_lock', { resourceType: 'config', resourceId: K.JUICEFS_EMERGENCY_WRITE_LOCK, metadata: { enabled: body.enabled } });
      return c.json({ ok: true, enabled: body.enabled });
    } catch (e: any) { return c.json({ error: e?.message ?? 'unable to update write lock' }, 400); }
  })

  .put('/juicefs/tiers/:tier', async (c) => {
    if (!juicefsEnvironmentEnabled()) return c.json({ error: 'JuiceFS environment is not configured' }, 404);
    const tier = c.req.param('tier');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(tier)) return c.json({ error: 'invalid tier' }, 400);
    let patch: JuicefsLimitPatch;
    try { patch = JuicefsLimitPatchBody.parse(await c.req.json()) as JuicefsLimitPatch; } catch (e: any) { return c.json({ error: zodMessage(e) }, 400); }
    const auth = c.get('auth');
    try {
      const { value } = await mergeJsonConfig(K.TIERS, auth?.apiKeyId ?? auth?.role ?? 'admin', (current) => mergeJuicefsTierConfig(current, tier, patch));
      await audit(c, 'juicefs.admin_tier_limits_updated', { resourceType: 'config', resourceId: `juicefs-tier:${tier}`, metadata: { fields: Object.keys(patch) } });
      return c.json({ ok: true, tier, limits: publicJuicefsConfigMap(value)[tier] ?? {} });
    } catch (e: any) { return c.json({ error: e?.message ?? 'unable to update tier limits' }, 400); }
  })

  .put('/juicefs/orgs/:orgId', async (c) => {
    if (!juicefsEnvironmentEnabled()) return c.json({ error: 'JuiceFS environment is not configured' }, 404);
    const orgId = c.req.param('orgId');
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(orgId)) return c.json({ error: 'invalid organization id' }, 400);
    let body: z.infer<typeof JuicefsOrgBody>;
    try { body = JuicefsOrgBody.parse(await c.req.json()); } catch (e: any) { return c.json({ error: zodMessage(e) }, 400); }
    const [org] = await db.select({ id: bauthOrganization.id }).from(bauthOrganization).where(eq(bauthOrganization.id, orgId)).limit(1);
    if (!org) return c.json({ error: 'organization not found' }, 404);
    const auth = c.get('auth');
    try {
      const { value } = await mergeJsonConfig(K.ORG_OVERRIDES, auth?.apiKeyId ?? auth?.role ?? 'admin', (current) =>
        mergeJuicefsOrgOverride(current, orgId, { grant: body.grant, patch: body.limits as JuicefsLimitPatch | undefined, reset: body.resetLimits === true }),
      );
      await audit(c, 'juicefs.admin_org_override_updated', { resourceType: 'organization', resourceId: orgId, metadata: { grant: body.grant ?? null, reset_limits: body.resetLimits === true, fields: Object.keys(body.limits ?? {}) } });
      return c.json({ ok: true, org_id: orgId, override: publicJuicefsConfigMap(value)[orgId] ?? {} });
    } catch (e: any) { return c.json({ error: e?.message ?? 'unable to update organization override' }, 400); }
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
    void captureStatefulTemplate(id, host).then(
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
    const rows = await db.execute(sql`SELECT ${sql.raw(SANDBOX_LIST_COLS)} FROM sandboxes WHERE ${filters} ORDER BY created_at DESC, id DESC LIMIT ${limit} OFFSET ${offset}`);
    const cnt  = await db.execute(sql`SELECT count(*)::int AS count FROM sandboxes WHERE ${filters}`);
    const total = Number((cnt as any[])[0]?.count ?? 0);
    return c.json({ rows: camelizeAll(rows as any[]), total, offset, limit, has_more: offset + (rows as any[]).length < total });
  })

  .get('/templates.json', async (c) => {
    const limit  = Math.min(Math.max(parseInt(c.req.query('limit')  ?? '50'), 1), 500);
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0'), 0);
    const q = (c.req.query('q') ?? '').trim().toLowerCase();
    const filters = sql`true ${q ? sql`AND (lower(name) LIKE ${'%' + q + '%'} OR lower(coalesce(base_image,'')) LIKE ${'%' + q + '%'})` : sql``}`;
    // Excludes build_logs (multi-KB blob, list view doesn't render it).
    const { rows, hasMore } = await pageRows(
      sql`SELECT id, org_id, name, version, region, kernel_path, rootfs_path,
                 default_cpu, default_ram_mb, default_disk_gb, state, content_hash,
                 image, entrypoint, ready_cmd, build_spec, created_at
            FROM templates WHERE ${filters} ORDER BY created_at DESC, id DESC`, limit, offset);
    const { total, exact } = await boundedCount(
      q ? null : sql`SELECT 1 FROM templates`,
      offset + rows.length + (hasMore ? 1 : 0),
    );
    return c.json({ rows: camelizeAll(rows), total, total_exact: exact, offset, limit, has_more: hasMore });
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
    );
    return c.json({ rows: camelizeAll(rows), total, total_exact: exact, offset, limit, has_more: hasMore });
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
    const r = await cachedAnalytics(`admin:billing.json:${hours}`, ANALYTICS_TTL_MS, () => db.execute(sql`
      SELECT org_id,
             SUM(CASE WHEN event_type = 'sandbox.uptime' AND size_class = 'cpu'    THEN quantity ELSE 0 END)::bigint AS cpu_seconds,
             SUM(CASE WHEN event_type = 'sandbox.uptime' AND size_class = 'ram_mb'  THEN quantity * 10
                      WHEN event_type = 'sandbox.uptime' AND size_class = 'ram_gib' THEN quantity * 1024
                      ELSE 0 END)::bigint AS ram_mb_seconds,
             SUM(CASE WHEN event_type = 'sandbox.requests' THEN quantity ELSE 0 END)::bigint AS requests,
             SUM(CASE WHEN size_class = 'storage' THEN quantity * unit_price_micros / 3600.0
                      ELSE quantity * unit_price_micros END)::bigint AS micros_total
      FROM ${usageWindow(Date.now() - hours * 3600_000)} usage_events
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
      SELECT id, name, COALESCE(metadata->>'internal', '') = 'true' AS internal
        FROM bauth_organization WHERE id = ${orgId} LIMIT 1
    `)) as any[];
    if (!org) return c.json({ error: 'org not found', org_id: orgId }, 404);
    const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '50'), 1), 500);
    const [acct, ledger, enforcedForOrg] = await Promise.all([
      getAccount(orgId),
      getLedger(orgId, limit),
      billingEnforcedFor(orgId).catch(() => false),
    ]);
    const graceMinutes = cfgNumber(K.NEGATIVE_GRACE_MINUTES);
    const negSince = acct.negativeSince ? new Date(acct.negativeSince) : null;
    return c.json({
      org: { id: org.id, name: org.name ?? null, internal: org.internal === true },
      balance_micros: acct.balanceMicros,
      balance_usd: acct.balanceMicros / 1_000_000,
      negative_since: negSince ? negSince.toISOString() : null,
      negative_for_seconds: negSince ? Math.floor((Date.now() - negSince.getTime()) / 1000) : null,
      // When the reaper would STOP (never delete) this org's running sandboxes.
      grace_minutes: graceMinutes,
      grace_deadline: negSince ? new Date(negSince.getTime() + graceMinutes * 60_000).toISOString() : null,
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
    // WINDOW CAP. This handler runs FOUR separate aggregations over
    // billing_events (external usage, internal usage, per-org internal, and the
    // revenue series). The default was 720 h and the ceiling 2160 h — against a
    // table holding ~30 days of rows, a 30-day window IS the whole table, so one
    // page load scanned all of it four times. `event_type='sandbox.uptime'`
    // does not help: 99% of rows are that type, so the predicate selects
    // everything and no index can rescue the shape.
    //
    // 24 h by default, 7 days maximum. Anything longer is a finance question,
    // and finance questions belong on a pre-aggregated rollup, not on the raw
    // event table on a request path. (prod incident 2026-08-08)
    const hours = Math.max(1, Math.min(24 * 7, parseInt(c.req.query('hours') ?? '24') || 24));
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
    const [cap] = (await db.execute(sql`
      SELECT COUNT(*)::int AS hosts,
             COUNT(*) FILTER (WHERE price_per_hour_cents > 0)::int AS hosts_priced,
             COUNT(*) FILTER (WHERE COALESCE(price_per_hour_cents,0) = 0)::int AS hosts_unpriced,
             COALESCE(SUM(cpu_total),0)::bigint AS cpu_total,
             COALESCE(SUM(ram_total_mb),0)::bigint AS ram_total_mb,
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
    const ramRatio = cfgNumber(K.RAM_ALLOC_RATIO);
    const [dem] = (await db.execute(sql`
      SELECT COALESCE(AVG(ram_mb::numeric / NULLIF(cpu, 0)), 0)::float AS mb_per_vcpu,
             COUNT(*)::int AS n
        FROM ${sandboxes}
       WHERE created_at > NOW() - (${hours} || ' hours')::INTERVAL AND cpu > 0
    `)) as any[];
    const demandMbPerVcpu = Number(dem?.mb_per_vcpu ?? 0);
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
      demand_sample_n: Number(dem?.n ?? 0),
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
    // revenue/usage over the window. Units: cpu rows = vCPU-seconds, ram_gib =
    // GiB-seconds (legacy ram_mb ×10/1024), storage = GiB-seconds. Orgs flagged
    // internal (bauth_organization.metadata.internal) plus the warm pool are
    // pulled OUT of revenue and reported separately as "internal spend" — their
    // usage is real infra load but not billable income (e.g. Kortix's own orgs),
    // so counting it as revenue would overstate the P&L.
    const internalRows = (await db.execute(sql`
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
    const toMs = Date.now();
    const fromMs = toMs - hours * 3600_000;
    const usageQ = (pred: any) => sql`
      SELECT
        COALESCE(SUM(CASE WHEN size_class='cpu'     THEN quantity END),0)::bigint AS cpu_s,
        COALESCE(SUM(CASE WHEN size_class='ram_gib' THEN quantity
                          WHEN size_class='ram_mb'  THEN quantity*10/1024 END),0)::bigint AS ram_gib_s,
        COALESCE(SUM(CASE WHEN size_class='storage' THEN quantity END),0)::bigint AS storage_gib_s,
        COALESCE(SUM(CASE WHEN size_class='requests' THEN quantity END),0)::bigint AS requests,
        -- Requests are priced per request, not per unit-second, so they cannot be
        -- recomputed from a quantity and a current rate the way cpu/ram/storage
        -- are. The µ$ the receipt froze is the only honest figure, and it is
        -- summed here rather than modelled.
        COALESCE(SUM(CASE WHEN size_class='requests' THEN quantity*unit_price_micros END),0)::bigint AS request_micros
      FROM ${usageWindow(fromMs)} usage_events
      WHERE event_type IN ('sandbox.uptime','sandbox.requests') AND ${pred}`;
    const [u]   = (await db.execute(usageQ(sql`NOT ${internalPred}`))) as any[];   // external → revenue
    const [uin] = (await db.execute(usageQ(internalPred))) as any[];               // internal → spend
    const useOf = (r: any) => ({
      cpu: Number(r.cpu_s), ram: Number(r.ram_gib_s), storage: Number(r.storage_gib_s),
      requests: Number(r.requests ?? 0),
      // Already in µ$ at the price each receipt froze — never re-priced.
      requestMicros: Number(r.request_micros ?? 0),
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
      (us.cpu * p.cpu + us.ram * p.ram + (us.storage * p.storage) / 3600 + us.requestMicros) / 1e6;
    const revUsd = (p: { cpu: number; ram: number; storage: number }) => costOf(extUse, p);   // external only
    const internalSpendUsd = costOf(intUse, cur);
    // per-internal-org spend at current rates, for the finance panel breakdown.
    const intByOrg = (await db.execute(sql`
      SELECT org_id,
             COALESCE(SUM(CASE WHEN size_class='cpu'     THEN quantity END),0)::bigint AS cpu_s,
             COALESCE(SUM(CASE WHEN size_class='ram_gib' THEN quantity
                               WHEN size_class='ram_mb'  THEN quantity*10/1024 END),0)::bigint AS ram_gib_s,
             COALESCE(SUM(CASE WHEN size_class='storage' THEN quantity END),0)::bigint AS storage_gib_s,
             COALESCE(SUM(CASE WHEN size_class='requests' THEN quantity END),0)::bigint AS requests,
             COALESCE(SUM(CASE WHEN size_class='requests' THEN quantity*unit_price_micros END),0)::bigint AS request_micros
        FROM ${usageWindow(fromMs)} usage_events
       WHERE event_type IN ('sandbox.uptime','sandbox.requests') AND ${internalPred}
       GROUP BY org_id
    `)) as any[];
    const intName = new Map<string, string | null>(internalRows.map((r: any) => [r.id, r.name]));
    intName.set('org_pool_warm_internal', 'warm pool');
    const internalOrgs = intByOrg
      .map((r: any) => ({ org_id: r.org_id, name: intName.get(r.org_id) ?? null, spend_usd: costOf(useOf(r), cur) }))
      .sort((a, b) => b.spend_usd - a.spend_usd);
    const infraCost = burnUsdHr * hours;   // approx: current fleet burn × window
    const pnl = (rev: number) => ({ revenue_usd: rev, infra_cost_usd: infraCost, profit_usd: rev - infraCost, margin_pct: rev > 0 ? ((rev - infraCost) / rev) * 100 : 0 });
    const perHr = (p: { cpu: number; ram: number; storage: number }) => ({ cpu: (p.cpu * 3600) / 1e6, ram: (p.ram * 3600) / 1e6, storage: p.storage / 1e6 });
    // per-bucket revenue for the chart (historical, cluster-wide, using the price
    // frozen on each event) + the live per-host cost list for the inline editor.
    const bucket = hours <= 48 ? 'hour' : 'day';
    const seriesRows = (await db.execute(sql`
      SELECT date_trunc(${bucket}, ts) AS bucket,
             SUM(CASE WHEN size_class='storage' THEN quantity*unit_price_micros/3600.0
                      ELSE quantity*unit_price_micros END)/1e6 AS revenue_usd
        FROM ${usageSeries(fromMs, toMs, bucket)} usage_events
       WHERE event_type IN ('sandbox.uptime','sandbox.requests') AND NOT ${internalPred}
       GROUP BY 1 ORDER BY 1
    `)) as any[];
    const hostRows = (await db.execute(sql`
      SELECT id, provider, provider_sku, provider_region, state, cpu_total, ram_total_mb, disk_total_gb,
             COALESCE(price_per_hour_cents,0)::int AS price_per_hour_cents,
             COALESCE(lifetime_cost_cents,0)::int AS lifetime_cost_cents
        FROM hosts WHERE state NOT IN ('lost','gone') ORDER BY price_per_hour_cents DESC NULLS LAST, id
    `)) as any[];
    return c.json({
      generated_at: new Date().toISOString(),
      window_hours: hours,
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
      internal: {
        spend_usd: internalSpendUsd,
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
    });
  })

  // Capacity dashboard — cluster aggregates + per-host utilization + recent
  // "no capacity" rejections + a 24-h trend of created sandboxes. The
  // recommendation field is what the operator looks at first: 🟢 / 🟡 / 🔴 +
  // a short reason. Designed for a polled-every-5-s admin tab.
  .get('/capacity.json', async (c) => {
    const [hostRows, statsRows, noCapRows, hourlyRows, poolRows] = await Promise.all([
      // Live hosts only — `lost` ones haven't heart-beated for >5 min and
      // shouldn't count toward capacity.
      // Health score: count of error-severity host_events in the last 5 min.
      // Surfaced so the admin UI can highlight unhealthy hosts (red badge)
      // before they accumulate enough failures to need draining. The 5-min
      // window matches the host-lost threshold — anything older is either
      // stale or already actioned by the failover path.
      db.execute(sql`
        SELECT h.id, h.region, h.zone, h.family, h.state, h.public_ip, h.last_heartbeat, h.agent_version,
               h.cpu_total, h.cpu_allocated, h.ram_total_mb, h.ram_allocated_mb,
               h.disk_total_gb, h.disk_allocated_gb,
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
      db.execute(sql`
        SELECT state, count(*)::int AS n
          FROM sandboxes
         WHERE deleted_at IS NULL
           AND org_id != 'org_pool_warm_internal'
         GROUP BY state
      `),
      // No-capacity rejections in the last hour — emitted by /v1/sandboxes
      // when the scheduler returns no placement.
      db.execute(sql`
        SELECT created_at, org_id, resource_id, ip
          FROM audit_events
         WHERE action = 'sandbox.create.no_capacity'
           AND created_at > NOW() - INTERVAL '1 hour'
         ORDER BY created_at DESC
         LIMIT 50
      `),
      // Hourly histogram of created sandboxes — last 24 h, includes the
      // current bucket. Excludes pool VMs (which would dwarf real activity).
      db.execute(sql`
        SELECT date_trunc('hour', created_at) AS hour, count(*)::int AS n
          FROM sandboxes
         WHERE org_id != 'org_pool_warm_internal'
           AND created_at > NOW() - INTERVAL '24 hours'
         GROUP BY 1
         ORDER BY 1
      `),
      // Warm-pool fill rate.
      db.execute(sql`
        SELECT count(*)::int AS n
          FROM sandboxes
         WHERE org_id = 'org_pool_warm_internal'
           AND deleted_at IS NULL
           AND state = 'running'
      `),
    ]);

    // Attach the PUBLIC region (eu-west) alongside the raw datacenter code
    // (fr-par / waw-3) so the admin shows "which region is this" at a glance —
    // the DC code alone wasn't obviously a region. family is the CPU-compat
    // group (e.g. intel-haswell-fr-par) now selected by the query above.
    const hosts = (hostRows as any[]).map((h) => ({ ...h, publicRegion: publicRegionForDatacenter(h.region) }));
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
    const realCpuVals = hosts.map(h => h.cpu_used_pct).filter(v => typeof v === 'number');
    const cpu_used_pct_avg = realCpuVals.length
      ? Math.round(realCpuVals.reduce((a, v) => a + v, 0) / realCpuVals.length)
      : null;
    const cpu_used_pct_max = realCpuVals.length ? Math.max(...realCpuVals) : null;

    // Same pair for MEASURED memory, and MAX is the one that matters: placement
    // is refused per-host, so a fleet average stays comfortable while one host
    // is already unplaceable. Both thresholds ride along so the UI can colour
    // against the live knob instead of a hardcoded copy that drifts the first
    // time an operator retunes it.
    const realMemVals = hosts.map(h => h.mem_used_pct).filter(v => typeof v === 'number');
    const mem_used_pct_avg = realMemVals.length
      ? Math.round(realMemVals.reduce((a, v) => a + v, 0) / realMemVals.length)
      : null;
    const mem_used_pct_max = realMemVals.length ? Math.max(...realMemVals) : null;

    // Headroom: how many more "standard" 256MB-1c sandboxes fit cluster-wide
    // and per-host. Standard size is operator-tunable via env var.
    const std_ram_mb = parseInt(process.env.PT_STD_SANDBOX_RAM_MB ?? '256');
    const std_cpu    = parseInt(process.env.PT_STD_SANDBOX_CPU   ?? '1');
    const ramFree    = ram_total_mb - ram_allocated_mb;
    const cpuFree    = cpu_total - cpu_allocated;
    const headroom_std = Math.min(
      std_ram_mb > 0 ? Math.floor(ramFree / std_ram_mb) : 0,
      std_cpu    > 0 ? Math.floor(cpuFree / std_cpu)    : 0,
    );

    // Recommendation logic. Tunable thresholds, but a 50k-star repo isn't
    // going to want this configured — defaults match what operators expect.
    const noCapLastHour = (noCapRows as any[]).length;
    const noCapLast5Min = (noCapRows as any[]).filter(r =>
      Date.now() - new Date(r.created_at).getTime() < 5 * 60 * 1000).length;
    const busiestRamPct = hosts.reduce((m, h) => Math.max(m,
      h.ram_total_mb ? Math.round(100 * h.ram_allocated_mb / h.ram_total_mb) : 0), 0);
    let action: 'ok' | 'consider' | 'buy_now' = 'ok';
    let reason = 'cluster has room';
    if (noCapLast5Min > 0 || ram_pct > 90 || (hosts_ready > 0 && hosts.every(h =>
        h.ram_total_mb && (100 * h.ram_allocated_mb / h.ram_total_mb) > 85))) {
      action = 'buy_now';
      reason = noCapLast5Min > 0
        ? `${noCapLast5Min} schedule rejection(s) in the last 5 min`
        : `cluster RAM at ${ram_pct}% allocated, every host above 85%`;
    } else if (ram_pct > 70 || busiestRamPct > 80 || noCapLastHour > 0) {
      action = 'consider';
      reason = noCapLastHour > 0
        ? `${noCapLastHour} schedule rejection(s) in the last hour`
        : `busiest host at ${busiestRamPct}%, cluster at ${ram_pct}% RAM`;
    }

    return c.json({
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
      recent_no_capacity: camelizeAll(noCapRows as any[]),
      hourly_created: (hourlyRows as any[]).map(r => ({ hour: r.hour, n: r.n })),
      recommendation: { action, reason },
    });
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

  // Per-org activity + storage attribution. The byte columns are deliberately
  // LOGICAL/source sizes: CAS chunks are shared across templates and hosts, so
  // summing them must never be presented as physically reclaimable disk.
  .get('/top-orgs.json', async (c) => {
    const rows = await db.execute(sql`
      WITH sandbox_activity AS (
        SELECT s.org_id,
               COUNT(*) FILTER (WHERE s.deleted_at IS NULL AND s.state = 'running')      ::int AS running,
               COUNT(*) FILTER (WHERE s.deleted_at IS NULL AND s.state = 'stopped')      ::int AS stopped,
               COUNT(*) FILTER (WHERE s.deleted_at IS NULL AND s.state = 'archived')     ::int AS archived,
               COUNT(*) FILTER (WHERE s.deleted_at IS NULL AND s.state = 'failed-start') ::int AS failed,
               COUNT(*) FILTER (WHERE s.created_at > NOW() - INTERVAL '1 hour')           ::int AS created_1h,
               COUNT(*) FILTER (WHERE s.created_at > NOW() - INTERVAL '24 hours')         ::int AS created_24h,
               COALESCE(SUM(s.ram_mb) FILTER (
                 WHERE s.deleted_at IS NULL AND s.state = 'running'), 0)::bigint AS ram_mb_live,
               COALESCE(SUM(s.cpu) FILTER (
                 WHERE s.deleted_at IS NULL AND s.state = 'running'), 0)::bigint AS cpu_live,
               COALESCE(SUM(s.disk_gb) FILTER (
                 WHERE s.deleted_at IS NULL), 0)::bigint AS logical_disk_gb,
               COALESCE(SUM(
                 COALESCE(s.snap_refs_rootfs_size, 0) +
                 COALESCE(s.snap_refs_mem_size, 0)
               ) FILTER (
                 WHERE s.deleted_at IS NULL AND s.state != 'archived'
               ), 0)::bigint AS snapshot_manifest_bytes
          FROM sandboxes s
         WHERE s.org_id != 'org_pool_warm_internal'
         GROUP BY s.org_id
      ), template_activity AS (
        SELECT t.org_id,
               COUNT(*) FILTER (WHERE t.state = 'ready')::int AS ready_templates,
               COALESCE(SUM(t.total_size_bytes) FILTER (
                 WHERE t.state = 'ready'), 0)::bigint AS ready_template_source_bytes,
               COUNT(*) FILTER (
                 WHERE t.state = 'ready'
                   AND COALESCE(t.last_used_at, t.created_at) < NOW() - INTERVAL '7 days'
               )::int AS inactive_ready_templates_7d,
               COUNT(*) FILTER (
                 WHERE t.state = 'ready'
                   AND COALESCE(t.last_used_at, t.created_at) < NOW() - INTERVAL '30 days'
               )::int AS inactive_ready_templates_30d,
               COUNT(*) FILTER (
                 WHERE t.state = 'ready' AND t.last_used_at IS NULL
               )::int AS never_used_ready_templates,
               COUNT(*) FILTER (
                 WHERE t.state = 'ready'
                   AND COALESCE(t.last_used_at, t.created_at) < NOW() - INTERVAL '7 days'
                   AND NOT EXISTS (
                     SELECT 1 FROM sandboxes ref
                      WHERE ref.template_id = t.id AND ref.deleted_at IS NULL
                   )
               )::int AS safe_inactive_ready_templates_7d,
               COALESCE(SUM(t.total_size_bytes) FILTER (
                 WHERE t.state = 'ready'
                   AND COALESCE(t.last_used_at, t.created_at) < NOW() - INTERVAL '7 days'
                   AND NOT EXISTS (
                     SELECT 1 FROM sandboxes ref
                      WHERE ref.template_id = t.id AND ref.deleted_at IS NULL
                   )
               ), 0)::bigint AS safe_inactive_ready_template_source_bytes
          FROM templates t
         WHERE t.org_id IS NOT NULL
           AND t.org_id != 'org_pool_warm_internal'
         GROUP BY t.org_id
      )
      SELECT COALESCE(s.org_id, t.org_id) AS org_id,
             o.name AS org_name,
             o.slug AS org_slug,
             COALESCE(s.running, 0)::int AS running,
             COALESCE(s.stopped, 0)::int AS stopped,
             COALESCE(s.archived, 0)::int AS archived,
             COALESCE(s.failed, 0)::int AS failed,
             COALESCE(s.created_1h, 0)::int AS created_1h,
             COALESCE(s.created_24h, 0)::int AS created_24h,
             COALESCE(s.ram_mb_live, 0)::bigint AS ram_mb_live,
             COALESCE(s.cpu_live, 0)::bigint AS cpu_live,
             COALESCE(s.logical_disk_gb, 0)::bigint AS logical_disk_gb,
             COALESCE(s.snapshot_manifest_bytes, 0)::bigint AS snapshot_manifest_bytes,
             COALESCE(t.ready_templates, 0)::int AS ready_templates,
             COALESCE(t.ready_template_source_bytes, 0)::bigint AS ready_template_source_bytes,
             COALESCE(t.inactive_ready_templates_7d, 0)::int AS inactive_ready_templates_7d,
             COALESCE(t.inactive_ready_templates_30d, 0)::int AS inactive_ready_templates_30d,
             COALESCE(t.never_used_ready_templates, 0)::int AS never_used_ready_templates,
             COALESCE(t.safe_inactive_ready_templates_7d, 0)::int AS safe_inactive_ready_templates_7d,
             COALESCE(t.safe_inactive_ready_template_source_bytes, 0)::bigint AS safe_inactive_ready_template_source_bytes
        FROM sandbox_activity s
        FULL OUTER JOIN template_activity t ON t.org_id = s.org_id
        -- LEFT so an org whose row was deleted still shows its activity (with a
        -- null name) instead of vanishing from the very view you'd use to chase
        -- a capacity spike.
   LEFT JOIN bauth_organization o ON o.id = COALESCE(s.org_id, t.org_id)
       ORDER BY running DESC, created_24h DESC, ready_template_source_bytes DESC
       LIMIT 100
    `);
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
  .get('/overview.json', async (c) => {
    const [hostRows, sbxRows, statsRows, tplRows, cmdRows] = await Promise.all([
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
      (c.req.query('include_lost') === 'true'
        ? db.execute(sql`SELECT * FROM hosts ORDER BY region, zone, id`)
        : db.execute(sql`SELECT * FROM hosts h
                          WHERE h.state != 'lost'
                             OR EXISTS (SELECT 1 FROM sandboxes s
                                         WHERE s.host_id = h.id AND s.deleted_at IS NULL)
                          ORDER BY region, zone, id`)),
      db.execute(sql`
        SELECT ${sql.raw(SANDBOX_LIST_COLS)} FROM sandboxes
         WHERE deleted_at IS NULL
           AND org_id != 'org_pool_warm_internal'
         ORDER BY created_at DESC LIMIT 200`),
      db.execute(sql`
        SELECT state, count(*)::int AS n FROM sandboxes
         WHERE deleted_at IS NULL
         GROUP BY state`),
      // Exclude build_logs — multi-KB blob each, ~60 KiB total wasted on a
      // 50-row list view that doesn't render it. /v1/templates does the same.
      db.execute(sql`SELECT id, org_id, name, version, region, kernel_path, rootfs_path,
                            default_cpu, default_ram_mb, default_disk_gb, state, content_hash,
                            image, entrypoint, ready_cmd, build_spec, created_at
                       FROM templates ORDER BY created_at DESC LIMIT 50`),
      // Excludes payload + result — tenant env and build logs, never rendered.
      // See HOST_COMMAND_COLS.
      db.execute(sql`SELECT ${sql.raw(HOST_COMMAND_LIST_COLS)} FROM host_commands ORDER BY created_at DESC LIMIT 50`),
    ]);
    const stats: Record<string, number> = {};
    for (const r of statsRows as any[]) stats[r.state] = r.n;
    return c.json({
      hosts:     camelizeAll(hostRows as any[]),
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
    });
  })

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
             sus.reason AS suspension_reason,
             sus.expires_at AS suspension_expires_at,
             sus.cleanup_grace_hours AS suspension_cleanup_grace_hours
        FROM bauth_organization o
   LEFT JOIN org_suspensions sus
          ON sus.org_id = o.id AND sus.expires_at > now()
   LEFT JOIN (
              SELECT org_id,
                     COUNT(*) FILTER (WHERE deleted_at IS NULL AND state NOT IN ('stopped','archived','failed-start','deleted')) AS active,
                     COALESCE(SUM(CASE WHEN deleted_at IS NULL AND state NOT IN ('stopped','archived','failed-start','deleted') THEN gpus ELSE 0 END), 0) AS gpus_in_use
                FROM sandboxes
               GROUP BY org_id
             ) s ON s.org_id = o.id
       WHERE o.id != 'org_pool_warm_internal'
       ORDER BY active DESC NULLS LAST, o.created_at DESC
       LIMIT 200
    `);
    return c.json(camelizeAll(rows as any[]));
  })

  // GPU feature toggle. Stored in bauth_organization.metadata.gpuEnabled
  // (jsonb merge so other future flags can coexist).
  //   POST /internal/admin/orgs/:id/gpu-enabled  {"enabled": true|false}
  .post('/orgs/:id/gpu-enabled', async (c) => {
    const id = c.req.param('id');
    let body: any;
    try { body = await c.req.json(); }
    catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (typeof body?.enabled !== 'boolean') {
      return c.json({ error: 'body must be {"enabled": true|false}' }, 400);
    }
    const r = await db.execute(sql`
      UPDATE bauth_organization
         SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('gpuEnabled', ${body.enabled}::boolean)
       WHERE id = ${id}
   RETURNING id, name,
             COALESCE((metadata->>'gpuEnabled')::boolean, false) AS gpu_enabled
    `);
    const row = (r as any[])[0];
    if (!row) return c.json({ error: 'org not found', org_id: id }, 404);
    // Audit so we can trace who flipped it and when.
    const auth = c.get('auth');
    await auditRaw({
      orgId: id, apiKeyId: auth?.apiKeyId ?? null,
      action: 'org.gpu_enabled_set', resourceType: 'org', resourceId: id,
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: { enabled: body.enabled, actor_role: auth?.role ?? 'unknown' },
    }, { sync: true });
    return c.json({ ok: true, org: camelize(row) });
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
    const r = await db.execute(sql`
      UPDATE bauth_organization
         SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('internal', ${body.enabled}::boolean)
       WHERE id = ${id}
   RETURNING id, name,
             COALESCE((metadata->>'internal')::boolean, false) AS internal
    `);
    const row = (r as any[])[0];
    if (!row) return c.json({ error: 'org not found', org_id: id }, 404);
    const auth = c.get('auth');
    await auditRaw({
      orgId: id, apiKeyId: auth?.apiKeyId ?? null,
      action: 'org.internal_set', resourceType: 'org', resourceId: id,
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: { enabled: body.enabled, actor_role: auth?.role ?? 'unknown' },
    }, { sync: true });
    return c.json({ ok: true, org: camelize(row) });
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
    // actually wants. suspended_at is left alone on conflict — the cleanup grace
    // clock runs from the ORIGINAL suspension, so editing the reason can't
    // silently hand the org a fresh grace window.
    await db.execute(sql`
      INSERT INTO org_suspensions (org_id, reason, suspended_by, expires_at, cleanup_grace_hours)
      VALUES (${id}, ${reason}, ${auth?.userId ?? 'admin_token'}, ${expires.toISOString()}::timestamptz,
              ${cleanupGraceHours ?? null})
      ON CONFLICT (org_id) DO UPDATE
        SET reason = EXCLUDED.reason,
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
      SELECT id FROM hosts WHERE state = 'ready'`) as any[];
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
      if (t.capture === 'stateful') {
        for (const hid of readyHostIds) {
          await enqueueHostCommand({ hostId: hid, sandboxId: null, op: 'template.drop_snapshot', payload: { name: `stateful-${t.id}` } });
          commandsEnqueued++;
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

  // Effective org policy is resolved server-side by the same function used by
  // create/snapshot/attach admission; the admin UI never reimplements policy.
  .get('/shared-volume-limits.json', (c) => {
    const orgId = c.req.query('org_id')?.trim();
    if (!orgId || !/^[A-Za-z0-9_-]+$/.test(orgId)) return c.json({ error: 'valid org_id is required' }, 400);
    return c.json({ org_id: orgId, granted: sharedVolumesGranted(orgId), effective: sharedVolumeLimits(orgId) });
  })

  // Effective Local Volume policy for one organization, plus what it is
  // currently holding. `over_limit` is what lets the Admin panel warn instead
  // of silently producing an org that can never allocate again: lowering a cap
  // below current usage blocks NEW allocations and deletes nothing.
  .get('/local-volume-limits.json', async (c) => {
    const orgId = c.req.query('org_id')?.trim();
    if (!orgId || !/^[A-Za-z0-9_-]+$/.test(orgId)) return c.json({ error: 'valid org_id is required' }, 400);
    const { localVolumeUsage } = await import('../localVolumeQuota');
    const usage = await localVolumeUsage(orgId);
    return c.json({
      org_id: orgId,
      granted: localVolumesGranted(orgId),
      effective: usage.limits,
      hard_ceilings: LOCAL_VOLUME_HARD_CEILINGS,
      usage: {
        count: usage.count,
        declared_gb: usage.declaredGb,
        remaining_count: usage.remainingCount,
        remaining_gb: usage.remainingGb,
        over_limit: usage.overLimit,
      },
    });
  })

  // The engine-independent capacity policy for one organization, resolved by
  // the SAME function admission calls, plus what that organization is holding.
  //
  // The panel exists so an operator can see the consequence of lowering the
  // maximum BEFORE a customer does. `over_limit_count` is that consequence:
  // volumes already larger than the new ceiling. They are untouched — they keep
  // working, stay attachable, and can still be resized down — but no new volume
  // may be created at their size, and an operator who cannot see the number
  // finds that out from a support ticket.
  //
  // Read-only, and deliberately no write path of its own: changes go through
  // the audited generic PUT /internal/admin/config/:key, which records old and
  // new, so this surface can never become a second, unaudited way to move the
  // same number.
  .get('/volume-capacity.json', async (c) => {
    const orgId = c.req.query('org_id')?.trim();
    if (!orgId || !/^[A-Za-z0-9_-]+$/.test(orgId)) return c.json({ error: 'valid org_id is required' }, 400);
    const { volumeCapacityUsage } = await import('../volumeCapacity');
    const usage = await volumeCapacityUsage(orgId);
    return c.json({
      org_id: orgId,
      granted: volumesEnabled(orgId, false),
      effective: {
        default_gib: usage.limits.defaultGib,
        max_gib: usage.limits.maxGib,
        unit: 'GiB',
        // Operator-only: which layer supplied max_gib. Never published to a
        // tenant, who has no action to take on the answer.
        source: usage.limits.source,
      },
      hard_ceilings: VOLUME_CAPACITY_HARD_CEILINGS,
      usage: {
        volume_count: usage.volumeCount,
        total_declared_gib: usage.totalDeclaredGib,
        largest_gib: usage.largestGib,
        over_limit_count: usage.overLimitCount,
      },
    });
  })

  // Per-host Local Volume capacity, so an operator can see WHY admission is
  // refusing before a customer reports it. Deliberately admin-only: it exposes
  // fleet disk topology that no tenant response ever includes.
  .get('/local-volume-host-capacity.json', async (c) => {
    const rows = await db.execute(sql`
      SELECT h.id, h.state, h.data_disk_free_gb, h.data_disk_total_gb,
             EXTRACT(EPOCH FROM (NOW() - h.data_disk_reported_at))::int AS telemetry_age_s,
             COALESCE((SELECT SUM(size_gb)::int FROM volumes
                        WHERE host_id = h.id AND type = 'local'
                          AND deletion_completed_at IS NULL), 0) AS volume_gb,
             COALESCE((SELECT SUM(size_gb)::int FROM volume_snapshots
                        WHERE host_id = h.id AND type = 'local'
                          AND deleted_at IS NULL), 0) AS snapshot_gb,
             COALESCE((SELECT SUM(size_gb)::int FROM local_volume_quota_reservations
                        WHERE host_id = h.id AND expires_at > NOW()
                          AND volume_id IS NULL), 0) AS reserved_gb
        FROM hosts h
       WHERE h.state <> 'gone'
       ORDER BY h.id
       LIMIT 200
    `) as Array<Record<string, unknown>>;
    return c.json({ hosts: rows });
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
    const auth = c.get('auth');
    try {
      const { old, value } = await setConfig(key, body.value, auth?.apiKeyId ?? auth?.role ?? 'admin');
      await auditRaw({
        orgId: null, apiKeyId: auth?.apiKeyId ?? null,
        action: 'config.set', resourceType: 'config', resourceId: key,
        actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
        metadata: { old, new: value, actor_role: auth?.role ?? 'unknown' },
      }, { sync: true });
      return c.json({ ok: true, key, old, value });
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
    const orgId = c.req.param('orgId');
    let body: any;
    try { body = await c.req.json(); }
    catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: 'body must be {set?: object, unset?: string[]}' }, 400);
    }
    const auth = c.get('auth');
    try {
      const result = await patchOrgOverride(orgId, { set: body.set, unset: body.unset }, auth?.apiKeyId ?? auth?.role ?? 'admin');
      await auditRaw({
        orgId, apiKeyId: auth?.apiKeyId ?? null,
        action: 'config.org_override_patch', resourceType: 'config', resourceId: `${K.ORG_OVERRIDES}:${orgId}`,
        actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
        metadata: { set_fields: Object.keys(body.set ?? {}), unset_fields: body.unset ?? [], actor_role: auth?.role ?? 'unknown' },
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
  // Templates outer-joined with their presence-by-host so the matrix is
  // "ready to render" with one map lookup per (host, template) cell.
  .get('/topology.json', async (c) => {
    const hostRows = await db.execute(sql`
      SELECT id, region, zone, public_ip, internal_ip, state,
             cpu_total, cpu_allocated, ram_total_mb, ram_allocated_mb,
             disk_total_gb, disk_allocated_gb, gpu_total, gpu_allocated,
             agent_version, last_heartbeat, metadata,
             EXTRACT(EPOCH FROM (now() - last_heartbeat))::int AS hb_age_s,
             (SELECT count(*)::int FROM sandboxes
                WHERE host_id = hosts.id
                  AND deleted_at IS NULL
                  AND state NOT IN ('deleted','archived')) AS sandbox_count
        FROM hosts
       WHERE state IN ('ready','draining','quarantined','lost','installing','verifying')
       ORDER BY region, zone, public_ip
    `);

    // Templates with per-template usage stats so the dashboard can sort by
    // "most-used" and surface "deletable orphans". live_sbx = active sandboxes
    // (excludes archived/deleted/failed-start). total_sbx = lifetime including
    // soft-deleted — useful for "kortix-computer 0.8.44 had 5618 sandboxes ever
    // but 0 today" deprecation context.
    const tplRows = await db.execute(sql`
      SELECT t.id, t.org_id, t.name, t.version, t.region, t.state, t.host_id, t.image,
             t.rootfs_path, t.manifest_s3_key, t.manifest_sha256,
             t.chunk_size, t.total_size_bytes, t.chunk_count, t.created_at,
             (SELECT count(*)::int FROM sandboxes s
                WHERE s.template_id = t.id AND s.deleted_at IS NULL
                  AND s.state IN ('running','provisioning','stopped','paused')) AS live_sbx,
             (SELECT count(*)::int FROM sandboxes s WHERE s.template_id = t.id) AS total_sbx,
             (SELECT max(s.created_at) FROM sandboxes s WHERE s.template_id = t.id) AS last_used_at
        FROM templates t
       WHERE t.state IN ('ready','building')
       ORDER BY (t.org_id IS NULL) DESC, t.name, t.created_at DESC
    `);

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
      hosts:     camelizeAll(hostRows as any[]),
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
    const { templates } = await import('../db/schema');
    const { eq } = await import('drizzle-orm');
    const { isPublicRegion, regionKeys, bucketForRegion } = await import('../regions');
    const { replicateTemplate } = await import('../templateResidency');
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
      const r = await replicateTemplate({ id: tpl.id, manifestS3Key: tpl.manifestS3Key, manifestS3Bucket: tpl.manifestS3Bucket ?? null }, region);
      await audit(c, 'template.replicated', { resourceType: 'template', resourceId: tpl.id,
        metadata: { region, bucket: r.bucket, chunksCopied: r.chunksCopied, chunksSkipped: r.chunksSkipped, bytesCopied: r.bytesCopied, ms: r.ms } });
      return c.json({ ok: true, ...r });
    } catch (e: any) {
      const msg = String(e?.message ?? e);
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
        SELECT id, metadata FROM hosts
         WHERE state = 'ready'
           AND last_heartbeat > now() - INTERVAL '60 seconds'
      `) as any[];
      for (const h of hostList) {
        const presence = (h.metadata as any)?.templatePresence;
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
  // GET /internal/admin/sandboxes/:id/events — per-sandbox timeline.
  // Useful for "why did this sandbox fail" investigations — joins the
  // failed_start + invm_unreachable + phantom_reaped events in one place.
  .get('/sandboxes/:id/events', async (c) => {
    const id = c.req.param('id');
    const rows = await db.execute(sql`
      SELECT id, ts, host_id, sandbox_id, kind, severity, message, context
        FROM host_events
       WHERE sandbox_id = ${id}
       ORDER BY ts DESC
       LIMIT 200
    `);
    return c.json(rows);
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
      orgId, email: body.email, role: body.role, inviterUserId,
    });
    if (!res.ok) {
      if (res.code === 'already_member') {
        return c.json({ error: `${res.email} is already a member of this org`, code: 'already_member', orgId, orgCreated }, 409);
      }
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
    await db.update(bauthInvitation).set({ status: 'cancelled' }).where(eq(bauthInvitation.id, id));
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

  // POST /internal/admin/orphan-backups/reap  body: { dryRun?: true, limit?: 100 }
  // dryRun defaults TRUE. Nothing else in the CP deletes these objects, and
  // nothing automatic ever will — an operator has to ask, twice.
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
      metadata: { s3_key: res.s3Key, template_id: body.templateId, cpu: res.cpu, ram_mb: res.ramMb, disk_gb: res.diskGb },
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
