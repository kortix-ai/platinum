// The admin panel's Runners view (app/admin/admin-runners.tsx): the shapes of
// /internal/admin/runners/*.json (apps/api/src/runners/admin.ts) and the pure
// helpers the view formats them with.

export interface RunnerVm {
  sandbox_id: string | null; key: string; org_id: string; org_name: string | null; repo: string; label: string;
  runner_name: string; state: string; pool: string; job_id: string | null; spawn_why: string | null; reason: string | null;
  created_at: string; ready_at: string | null; busy_at: string | null; age_ms: number;
  sandbox_state: string | null; host_id: string | null; stuck: string | null;
}
export interface QueuedJob {
  org_id: string; org_name: string | null; job_id: string; run_id: string; repo: string; workflow: string | null; name: string;
  label: string; status: string; created_at: string; seen_at: string | null; seen_via: string | null; age_ms: number;
  html_url: string | null; refusal: string | null;
}
export interface SpawnFailure {
  id: string; org_id: string; org_name: string | null; failed_at: string; repo: string; label: string;
  sandbox_id: string | null; attempts: number; reason: string; job_id: string | null;
}
export interface Count { key: string; n: number }
export interface LiveReport {
  generated_at: string;
  health: {
    window_ms: number; spawns: number; spawn_failures: number; refusals: number; spawn_failure_rate: number;
    queue_p90_ms: number | null; queue_samples: number;
    webhooks: { last_at: string | null; last_hour: number; last_day: number; by_kind: Array<{ kind: string; n: number; last_at: string | null }> };
  };
  vms: { by_state: Count[]; by_pool: Count[]; by_org: Count[]; live: RunnerVm[] };
  queue: QueuedJob[];
  failures: SpawnFailure[];
  failure_reasons: Array<{ reason: string; n: number; orgs: number; last_at: string | null }>;
}
export interface OrgUsage {
  org_id: string; org_name: string | null; installations: number; installations_suspended: number; repos: number; repos_enabled: number;
  live_vms: number; jobs: number; failed: number; cancelled: number; queue_p90_ms: number | null;
  job_minutes: number; vcpu_minutes: number; list_usd: number; vm_minutes: number;
  spawn_failures: number; refusals: number; last_delivery_at: string | null; last_job_at: string | null;
}
export interface OrgsReport { range: string; start: string; end: string; orgs: OrgUsage[] }

export interface AbuseFlag {
  id: string; org_id: string; org_name: string | null; org_suspended: boolean; sandbox_id: string; vm_state: string | null;
  repo: string; label: string; job_id: string | null; kind: string; detail: string; flagged_at: string;
  reviewed_at: string | null; reviewed_by: string | null; resolution: string | null;
}
export interface AbuseReport {
  flags: AbuseFlag[];
  fork_refusals: Array<{ org_id: string; org_name: string | null; refused: number; repos: number; last_at: string | null }>;
}
export const isAbuseReport = (v: unknown): v is AbuseReport =>
  !!v && typeof v === 'object' && Array.isArray((v as any).flags) && Array.isArray((v as any).fork_refusals);
/** What each flag kind means, for its badge's title. */
export const FLAG_KINDS: Record<string, string> = {
  cpu: 'every vCPU pinned and flat with disk and memory still: the shape of a miner (not stopped; review it)',
  job_time: 'a job ran past its org\'s time limit: its VM was stopped',
};
/** Open flags first, then newest. */
export const sortFlags = (fs: AbuseFlag[]): AbuseFlag[] =>
  [...fs].sort((a, b) => Number(a.reviewed_at !== null) - Number(b.reviewed_at !== null) || Date.parse(b.flagged_at) - Date.parse(a.flagged_at));

export const RANGES = ['1d', '7d', '30d'] as const;
export type RunnersRange = (typeof RANGES)[number];

const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
export const isLiveReport = (v: unknown): v is LiveReport =>
  obj(v) && obj(v.health) && obj(v.vms) && Array.isArray((v.vms as any).live) && Array.isArray(v.queue) && Array.isArray(v.failures);
export const isOrgsReport = (v: unknown): v is OrgsReport => obj(v) && Array.isArray(v.orgs);

/** A duration, two units at most: 45s, 4m 12s, 3h 05m, 2d 4h. */
export function dur(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** How long ago, from an ISO time: "4m 12s ago", or "—". */
export const since = (iso: string | null | undefined, now: number): string => {
  if (!iso) return '—';
  const t = Date.parse(iso);
  return Number.isFinite(t) ? `${dur(now - t)} ago` : '—';
};

export const pct = (x: number): string => `${Math.round(x * 100)}%`;
export const usd = (x: number): string => `$${x.toFixed(2)}`;
export const orgLabel = (o: { org_name: string | null; org_id: string }) => o.org_name || o.org_id;

export type Tone = 'ok' | 'warn' | 'bad';
/**
 * The three signals the health strip colours: spawns failing (a fifth of the
 * half hour's attempts and at least three), jobs waiting (p90 past 5 minutes
 * over at least three jobs), and webhooks gone quiet while jobs wait (no
 * delivery for an hour with something queued).
 */
export function healthTones(r: LiveReport, now: number): { spawns: Tone; queue: Tone; webhooks: Tone } {
  const h = r.health;
  const spawns: Tone = h.spawn_failures >= 3 && h.spawn_failure_rate >= 0.2 ? 'bad' : h.spawn_failures > 0 ? 'warn' : 'ok';
  const p90 = h.queue_p90_ms ?? 0;
  const queue: Tone = h.queue_samples >= 3 && p90 > 5 * 60_000 ? 'bad' : h.queue_samples >= 3 && p90 > 60_000 ? 'warn' : 'ok';
  const last = h.webhooks.last_at ? Date.parse(h.webhooks.last_at) : NaN;
  const quiet = !Number.isFinite(last) || now - last > 3_600_000;
  const webhooks: Tone = quiet && r.queue.length > 0 ? 'bad' : quiet ? 'warn' : 'ok';
  return { spawns, queue, webhooks };
}

/** The live VMs, stuck ones first, then oldest first; narrowed by org, state or pool when set. */
export function visibleVms(vms: RunnerVm[], f: { org?: string; state?: string; pool?: string }): RunnerVm[] {
  return vms
    .filter((v) => (!f.org || v.org_id === f.org) && (!f.state || v.state === f.state) && (!f.pool || v.pool === f.pool))
    .sort((a, b) => Number(!!b.stuck) - Number(!!a.stuck) || b.age_ms - a.age_ms);
}

// ─── shared runner cache (GET /internal/admin/runners/cache-storage.json) ───
// Shapes of apps/api/src/runners/sharedcache/policy.ts: every org (no ?org),
// or one org's nodes, repositories and retention. Times are epoch ms.

export interface CacheTotals {
  entries: number; bytes: number; durableEntries: number; durableBytes: number;
  pendingEntries: number; pendingBytes: number; oldestPendingAt: number | null;
}
export interface CacheNode {
  node: string; entries: number; bytes: number; pendingEntries: number; pendingBytes: number;
  oldestPendingAt: number | null; lastError: string | null;
}
export interface CacheRepo { repoId: number; repo: string | null; entries: number; bytes: number; durableBytes: number; pendingEntries: number; lastUsedAt: number | null }
export interface CacheOrg extends CacheTotals { orgId: string; orgName: string | null; retentionDays: number | null }
export interface CachePolicy { retentionDays: number; plan: string | null; updatedAt: number }
export interface CacheOverview { totals: CacheTotals; nodes: CacheNode[]; orgs: CacheOrg[] }
export interface CacheOrgState { orgId: string; totals: CacheTotals; nodes: CacheNode[]; repos: CacheRepo[]; policy: CachePolicy | null }

export const isCacheOverview = (v: unknown): v is CacheOverview => obj(v) && obj(v.totals) && Array.isArray(v.nodes) && Array.isArray(v.orgs);
export const isCacheOrgState = (v: unknown): v is CacheOrgState => obj(v) && typeof v.orgId === 'string' && obj(v.totals) && Array.isArray(v.nodes) && Array.isArray(v.repos);

/** Bytes in binary units, one decimal past bytes: 0 B, 512 B, 1.5 KiB, 3.2 GiB. */
export function fmtBytes(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || n < 0) return '—';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let i = 0, v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return i === 0 ? `${v} B` : `${v.toFixed(1)} ${units[i]}`;
}

/** How long ago, from epoch ms: "4m 12s ago", or "—". */
export const sinceMs = (t: number | null | undefined, now: number): string => (t == null || !Number.isFinite(t) ? '—' : `${dur(now - t)} ago`);

/** The share of some bytes that is in object storage. */
export const durablePct = (durable: number, total: number): string => (total > 0 ? pct(durable / total) : '—');
