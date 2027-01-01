// Runners shared cache: the control plane's side of a runner cache of several
// nodes that keep entry metadata in this Postgres and blobs in S3
// (schema.ts). The cache nodes write the entries; the control plane only
// reads them and writes retention, always for one org:
//
//   cacheState(org)      the org's entries: how much is durable (in S3) and
//                        how much still lives only on one node's disk, per
//                        node and per repository
//   cacheOverview()      the same totals for every org, for the operator view
//   setCachePolicy(org)  retention days; the nodes' next sweep applies it
//   checkLag()           orgs whose uploads to S3 are behind, logged once per
//                        episode (runners/maintenance.ts, every minute)
//
// GET /internal/admin/runners/cache-storage.json serves the first two to
// operators only: it names cache nodes and their S3 errors. With a cache that
// keeps its entries on each host (apps/runner-cache, SQLite) the tables stay
// empty and the view says so; nothing else changes.

import { sql } from '../../db/client';
import { repoNames } from '../repoNames';

/** An entry committed this long ago and still not in S3 is "behind". */
export const UPLOAD_LAG_WARN_MS = 15 * 60_000;
/** The retention an operator may set, in days. */
export const RETENTION_MAX_DAYS = 3650;

export type CachePolicy = { retentionDays: number; plan: string | null; updatedAt: number };

export async function cachePolicy(orgId: string): Promise<CachePolicy | null> {
  const [p] = await sql<Array<{ retention_days: number; plan: string | null; updated_at: string | number }>>`
    SELECT retention_days, plan, updated_at FROM runner_cache_policies WHERE org_id = ${orgId}`;
  return p ? { retentionDays: Number(p.retention_days), plan: p.plan, updatedAt: Number(p.updated_at) } : null;
}

export class InvalidRetention extends Error {}

/** Set an org's retention. The cache's next sweep (within a minute) applies it. */
export async function setCachePolicy(orgId: string, p: { retentionDays: number; plan?: string | null }): Promise<CachePolicy> {
  if (!Number.isInteger(p.retentionDays) || p.retentionDays < 1 || p.retentionDays > RETENTION_MAX_DAYS) {
    throw new InvalidRetention(`retention must be 1 to ${RETENTION_MAX_DAYS} days, got ${p.retentionDays}`);
  }
  await sql`INSERT INTO runner_cache_policies (org_id, retention_days, plan, updated_at)
            VALUES (${orgId}, ${p.retentionDays}, ${p.plan ?? null}, ${Date.now()})
            ON CONFLICT (org_id) DO UPDATE SET retention_days = EXCLUDED.retention_days, plan = EXCLUDED.plan, updated_at = EXCLUDED.updated_at`;
  return (await cachePolicy(orgId))!;
}

/** Back to the cache's own default retention. */
export async function clearCachePolicy(orgId: string): Promise<void> {
  await sql`DELETE FROM runner_cache_policies WHERE org_id = ${orgId}`;
}

export type Totals = {
  entries: number; bytes: number; durableEntries: number; durableBytes: number;
  pendingEntries: number; pendingBytes: number; oldestPendingAt: number | null;
};
export type NodeState = {
  node: string; entries: number; bytes: number;
  /** Committed on this node and not in S3 yet: what losing the node now would lose. */
  pendingEntries: number; pendingBytes: number; oldestPendingAt: number | null; lastError: string | null;
};
export type RepoState = { repoId: number; repo: string | null; entries: number; bytes: number; durableBytes: number; pendingEntries: number; lastUsedAt: number | null };
export type CacheState = { orgId: string; totals: Totals; nodes: NodeState[]; repos: RepoState[]; policy: CachePolicy | null };
export type OrgState = Totals & { orgId: string; orgName: string | null; retentionDays: number | null };
export type CacheOverview = { totals: Totals; nodes: NodeState[]; orgs: OrgState[] };

// postgres.js reads int8 and COUNT back as strings: these are numbers on the wire.
const n = (v: unknown) => (v == null ? null : Number(v));
const totalsOf = (r: Record<string, unknown> | undefined): Totals => ({
  entries: n(r?.entries) ?? 0, bytes: n(r?.bytes) ?? 0, durableEntries: n(r?.durable_entries) ?? 0, durableBytes: n(r?.durable_bytes) ?? 0,
  pendingEntries: n(r?.pending_entries) ?? 0, pendingBytes: n(r?.pending_bytes) ?? 0, oldestPendingAt: n(r?.oldest_pending_at),
});
const nodeOf = (r: Record<string, unknown>): NodeState => ({
  node: String(r.node), entries: n(r.entries) ?? 0, bytes: n(r.bytes) ?? 0, pendingEntries: n(r.pending_entries) ?? 0,
  pendingBytes: n(r.pending_bytes) ?? 0, oldestPendingAt: n(r.oldest_pending_at), lastError: (r.last_error as string | null) ?? null,
});

// The totals and the per-node view, over committed entries: one org's, or
// (org null) every org's. Written out, not composed: the client's wrappers
// bind an interpolated fragment as a parameter.
async function totals(orgId: string | null): Promise<Totals> {
  const [t] = await sql`
    SELECT COUNT(*) AS entries, COALESCE(SUM(size), 0) AS bytes,
           COUNT(*) FILTER (WHERE s3_at IS NOT NULL) AS durable_entries,
           COALESCE(SUM(size) FILTER (WHERE s3_at IS NOT NULL), 0) AS durable_bytes,
           COUNT(*) FILTER (WHERE s3_at IS NULL) AS pending_entries,
           COALESCE(SUM(size) FILTER (WHERE s3_at IS NULL), 0) AS pending_bytes,
           MIN(committed_at) FILTER (WHERE s3_at IS NULL) AS oldest_pending_at
    FROM runner_cache_entries WHERE state = 'committed' AND (${orgId}::text IS NULL OR org_id = ${orgId})`;
  return totalsOf(t);
}

async function nodeStates(orgId: string | null): Promise<NodeState[]> {
  const rows = await sql`
    SELECT node, COUNT(*) AS entries, COALESCE(SUM(size), 0) AS bytes,
           COUNT(*) FILTER (WHERE s3_at IS NULL) AS pending_entries,
           COALESCE(SUM(size) FILTER (WHERE s3_at IS NULL), 0) AS pending_bytes,
           MIN(committed_at) FILTER (WHERE s3_at IS NULL) AS oldest_pending_at,
           (array_agg(s3_error ORDER BY s3_next_at DESC) FILTER (WHERE s3_at IS NULL AND s3_error IS NOT NULL))[1] AS last_error
    FROM runner_cache_entries
    WHERE state = 'committed' AND node IS NOT NULL AND (${orgId}::text IS NULL OR org_id = ${orgId})
    GROUP BY node ORDER BY node`;
  return rows.map(nodeOf);
}

/** One org's shared cache, as the operator view shows it. */
export async function cacheState(orgId: string): Promise<CacheState> {
  const repos = await sql`
    SELECT repo_id, COUNT(*) AS entries, COALESCE(SUM(size), 0) AS bytes,
           COALESCE(SUM(size) FILTER (WHERE s3_at IS NOT NULL), 0) AS durable_bytes,
           COUNT(*) FILTER (WHERE s3_at IS NULL) AS pending_entries,
           MAX(COALESCE(last_access_at, committed_at)) AS last_used_at
    FROM runner_cache_entries WHERE org_id = ${orgId} AND state = 'committed'
    GROUP BY repo_id ORDER BY bytes DESC, repo_id`;
  // Each repository by its current name (a renamed one keeps its id).
  const names = repos.length ? await repoNames(orgId) : null;
  return {
    orgId,
    totals: await totals(orgId),
    nodes: await nodeStates(orgId),
    repos: repos.map((r) => ({
      repoId: Number(r.repo_id), repo: names?.nameOf(Number(r.repo_id)) ?? null,
      entries: Number(r.entries), bytes: Number(r.bytes), durableBytes: Number(r.durable_bytes),
      pendingEntries: Number(r.pending_entries), lastUsedAt: n(r.last_used_at),
    })),
    policy: await cachePolicy(orgId),
  };
}

/** Every org's shared cache in one view, largest first. */
export async function cacheOverview(): Promise<CacheOverview> {
  const orgs = await sql`
    SELECT e.org_id, o.name AS org_name, p.retention_days,
           COUNT(*) AS entries, COALESCE(SUM(e.size), 0) AS bytes,
           COUNT(*) FILTER (WHERE e.s3_at IS NOT NULL) AS durable_entries,
           COALESCE(SUM(e.size) FILTER (WHERE e.s3_at IS NOT NULL), 0) AS durable_bytes,
           COUNT(*) FILTER (WHERE e.s3_at IS NULL) AS pending_entries,
           COALESCE(SUM(e.size) FILTER (WHERE e.s3_at IS NULL), 0) AS pending_bytes,
           MIN(e.committed_at) FILTER (WHERE e.s3_at IS NULL) AS oldest_pending_at
    FROM runner_cache_entries e
    LEFT JOIN bauth_organization o ON o.id = e.org_id
    LEFT JOIN runner_cache_policies p ON p.org_id = e.org_id
    WHERE e.state = 'committed'
    GROUP BY e.org_id, o.name, p.retention_days ORDER BY bytes DESC, e.org_id`;
  return {
    totals: await totals(null),
    nodes: await nodeStates(null),
    orgs: orgs.map((r) => ({ ...totalsOf(r), orgId: String(r.org_id), orgName: (r.org_name as string | null) ?? null, retentionDays: n(r.retention_days) })),
  };
}

export type Lagging = { orgId: string; entries: number; bytes: number; oldest: number; nodes: string[] };

/** Orgs with an entry committed before `before` and still not in S3. */
export async function lagging(before: number): Promise<Lagging[]> {
  const rows = await sql`
    SELECT org_id, COUNT(*) AS entries, COALESCE(SUM(size), 0) AS bytes,
           MIN(committed_at) AS oldest, array_agg(DISTINCT node) AS nodes
    FROM runner_cache_entries WHERE state = 'committed' AND s3_at IS NULL AND committed_at < ${before}
    GROUP BY org_id`;
  return rows.map((r) => ({ orgId: String(r.org_id), entries: Number(r.entries), bytes: Number(r.bytes), oldest: Number(r.oldest), nodes: (r.nodes as string[]).filter(Boolean) }));
}

// Orgs currently warned about, so the line is written once per episode, not per tick.
const warned = new Set<string>();

/** Log the orgs whose uploads to S3 fell behind, and those that caught up. Returns the orgs behind. */
export async function checkLag(now = Date.now(), log: (line: string) => void = (l) => console.warn(l)): Promise<string[]> {
  const rows = await lagging(now - UPLOAD_LAG_WARN_MS);
  const lag = new Set(rows.map((r) => r.orgId));
  for (const r of rows) {
    if (warned.has(r.orgId)) continue;
    warned.add(r.orgId);
    log(`[runners] cache uploads to S3 are behind: org=${r.orgId} entries=${r.entries} bytes=${r.bytes} oldest_min=${Math.round((now - r.oldest) / 60_000)} nodes=${r.nodes.join(',')}`);
  }
  for (const o of [...warned]) {
    if (lag.has(o)) continue;
    warned.delete(o);
    log(`[runners] cache uploads to S3 caught up: org=${o}`);
  }
  return [...lag];
}
export const resetLag = () => warned.clear();
