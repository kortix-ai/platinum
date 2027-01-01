// Runners: per-job CPU and memory, and the machine a job should ask for.
//
// Every runner VM serves exactly one job, so a job's resource graph is its
// VM's. A runner VM is an ordinary sandbox: the host's heartbeat writes its
// CPU (cgroup usage as 0-100 of the VM's vCPUs) and memory onto the sandbox
// row, and the runner guard (runners/abuse.ts) already reads that for every
// busy VM every GUARD_MS. It hands each new sample to record() here, which
// keeps it in runner_metric_points (vCPUs busy, memory and disk in bytes) for
// RETENTION_DAYS. Memory is the VM's cgroup memory.current on the host, which
// counts page cache from the guest's disk IO, so it reads high.
//
// Right-sizing (hint): the smallest size whose vCPU and RAM both cover the
// peak with HEADROOM to spare. Bigger is suggested when the job ran into its
// ceiling: CPU busy at CPU_BOUND of its vCPUs (p95), or memory within
// MEM_BOUND of the total. Rightsize groups runs by (repository, workflow,
// job, label) over a window and judges each group on its worst run: one run
// is an anecdote, the worst of twenty is what the size has to cover.

import { sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import type { AuthCtx } from '../auth';
import { orgSpecLimits } from '../config';
import { quotedPrices } from '../billingFinalize';
import { parseLabel, pricePerMinute, sizeFor, VCPUS, type Vcpu } from './labels';

export const HEADROOM = 1.25;
/** p95 CPU at this share of the vCPUs: the job is CPU-bound and a bigger size would speed it up. */
export const CPU_BOUND = 0.85;
/** Peak memory at this share of the total: one more dependency from an OOM. */
export const MEM_BOUND = 0.9;
/** Fewer samples than this is too little to judge: two minutes at the guard's 30 s. */
export const MIN_SAMPLES = 4;
/** How long a VM's samples are kept. */
export const RETENTION_DAYS = 14;
/** The time between two samples of one VM: the guard's pass (abuse.ts GUARD_MS). */
export const SAMPLE_MS = 30_000;

const MiB = 1024 ** 2, GiB = 1024 ** 3;
const rows = async <T>(q: SQL): Promise<T[]> => (await db.execute(q)) as unknown as T[];
const at = (t: number) => sql`${new Date(t).toISOString()}::timestamptz`;
const num = (v: unknown) => (v == null ? null : Number(v));
const fmt = (x: number) => (x >= 10 ? x.toFixed(0) : x.toFixed(1));
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);

// ── recording (the guard calls this) ──────────────────────────────────────

export type Sample = { sandboxId: string; orgId: string; t: number; cpuPct: number; vcpus: number; memBytes: number | null; diskUsedBytes: number | null };

/** Keep one heartbeat sample of a busy runner VM; the same heartbeat twice is kept once. */
export async function record(s: Sample): Promise<void> {
  if (!(s.vcpus > 0) || !Number.isFinite(s.cpuPct)) return;
  const busy = Math.min(s.vcpus, Math.max(0, (s.cpuPct / 100) * s.vcpus));
  await db.execute(sql`
    INSERT INTO runner_metric_points (sandbox_id, org_id, t, cpu, vcpus, mem_bytes, disk_used_bytes)
    VALUES (${s.sandboxId}, ${s.orgId}, ${at(s.t)}, ${busy}, ${Math.round(s.vcpus)},
            ${s.memBytes == null ? null : Math.round(s.memBytes)}, ${s.diskUsedBytes == null ? null : Math.round(s.diskUsedBytes)})
    ON CONFLICT (sandbox_id, t) DO NOTHING`);
}

/** Drop samples older than RETENTION_DAYS. Returns how many went. */
export async function prune(now = Date.now()): Promise<number> {
  const r = await db.execute(sql`DELETE FROM runner_metric_points WHERE t < ${at(now - RETENTION_DAYS * 86_400_000)}`) as any;
  return Number(r?.count ?? 0);
}

// ── the hint ──────────────────────────────────────────────────────────────

export type HintInput = {
  label: string;
  /** Highest sample of vCPUs busy, and the 95th percentile when known. */
  peakCpu: number | null; p95Cpu?: number | null;
  peakMemBytes: number | null;
  samples: number;
  /** The VM's real vCPUs when above the label's; absent or null: the label's. */
  guestVcpu?: number | null;
  /** The org's largest machine (orgSpecLimits maxCpu): never suggest past it. */
  maxVcpu?: number;
};

export type Hint = {
  kind: 'downsize' | 'upsize' | 'ok' | 'unknown';
  message: string;
  /** The label to try instead, when there is one. */
  suggest: string | null;
  vcpu: number; ram_bytes: number; guest_vcpu: number;
};

/** `label` with its size swapped for `vcpu` (prefix and image kept). */
export const withVcpu = (label: string, vcpu: number) => label.replace(/-(\d+)vcpu-/, `-${vcpu}vcpu-`);

/** The smallest size covering this CPU and memory with headroom. */
export function fitFor(cpu: number, memBytes: number): Vcpu {
  return VCPUS.find((v) => v >= cpu * HEADROOM && sizeFor(v).ramMb * MiB >= memBytes * HEADROOM) ?? VCPUS[VCPUS.length - 1]!;
}

export function hint(x: HintInput): Hint {
  const parsed = parseLabel(x.label);
  const vcpu = parsed?.vcpu ?? 0;
  const ramBytes = (parsed?.size.ramMb ?? 0) * MiB;
  const guestVcpu = Math.max(vcpu, x.guestVcpu && Number.isInteger(x.guestVcpu) && x.guestVcpu > 0 ? x.guestVcpu : 0);
  const base = { vcpu, ram_bytes: ramBytes, guest_vcpu: guestVcpu };
  if (!parsed) return { ...base, kind: 'unknown', message: `Not a runner label: ${x.label}`, suggest: null };
  if (x.peakCpu == null || x.peakMemBytes == null || x.samples < MIN_SAMPLES) {
    return { ...base, kind: 'unknown', message: 'Not enough samples to size this job yet.', suggest: null };
  }
  const cpuOf = guestVcpu > vcpu ? `${guestVcpu} vCPU (${vcpu} billed)` : `${vcpu} vCPU`;
  const used = `peaked at ${fmt(x.peakCpu)} of ${cpuOf} and ${fmt(x.peakMemBytes / GiB)} of ${ramBytes / GiB} GiB`;
  const cpuBound = (x.p95Cpu ?? x.peakCpu) >= guestVcpu * CPU_BOUND;
  const memBound = x.peakMemBytes >= ramBytes * MEM_BOUND;
  const most = x.maxVcpu ?? VCPUS[VCPUS.length - 1]!;
  // More CPU only helps above the cores the VM already has.
  const bigger = VCPUS.find((v) => v > (cpuBound ? guestVcpu : vcpu) && v <= most);
  if ((cpuBound || memBound) && bigger) {
    const why = memBound ? 'memory is nearly full' : 'CPU-bound';
    return { ...base, kind: 'upsize', suggest: withVcpu(x.label, bigger), message: `${cap(used)}: ${why}. Try ${withVcpu(x.label, bigger)}.` };
  }
  const fit = fitFor(x.peakCpu, x.peakMemBytes);
  if (fit < vcpu) {
    const saves = Math.round((1 - fit / vcpu) * 100);
    return { ...base, kind: 'downsize', suggest: withVcpu(x.label, fit), message: `${cap(used)}: try ${withVcpu(x.label, fit)} (about ${saves}% cheaper per minute).` };
  }
  return { ...base, kind: 'ok', suggest: null, message: `${cap(used)}: the size fits.` };
}

/** The q-quantile of xs (nearest rank), null when empty. */
export function quantile(xs: number[], q: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))]!;
}

// ── reads ─────────────────────────────────────────────────────────────────

/**
 * GET /v1/runners/rightsize?days=14: one row per (repository, workflow, job,
 * label) with samples in the window, judged on its highest peak, most saved
 * first. `monthly_usd` is what the suggested size would change a month at the
 * window's pace (runs a month x minutes per run x the per-minute price
 * difference); negative is a saving.
 */
export async function rightsize(auth: AuthCtx, days = RETENTION_DAYS, now = Date.now()) {
  const orgId = auth.orgId;
  const d = Math.min(Math.max(1, Math.floor(days) || RETENTION_DAYS), RETENTION_DAYS);
  const since = now - d * 86_400_000;
  const prices = quotedPrices();
  const maxVcpu = orgSpecLimits(orgId).maxCpu;
  type G = { repo: string; workflow: string | null; name: string; label: string; runs: number; peak_cpu: number | null; peak_mem: string | null;
    last_at: string; samples: string; p95_cpu: number | null; latest_job: string | null; guest_vcpu: number | null };
  const [groups, pace] = await Promise.all([
    rows<G>(sql`
      WITH k AS (
        SELECT sandbox_id, max(cpu) AS peak_cpu, max(mem_bytes) AS peak_mem, count(*) AS samples, max(vcpus) AS vcpus
        FROM runner_metric_points WHERE org_id = ${orgId} AND t >= ${at(since)} GROUP BY sandbox_id)
      SELECT j.repo, j.workflow, j.name, j.label, count(*)::int AS runs, max(k.peak_cpu) AS peak_cpu, max(k.peak_mem) AS peak_mem,
             max(j.created_at) AS last_at, sum(k.samples) AS samples,
             percentile_disc(0.95) WITHIN GROUP (ORDER BY k.peak_cpu) AS p95_cpu,
             (array_agg(j.id ORDER BY j.created_at DESC))[1] AS latest_job,
             (array_agg(k.vcpus ORDER BY j.created_at DESC))[1] AS guest_vcpu
      FROM k JOIN runner_jobs j ON j.org_id = ${orgId} AND j.sandbox_id = k.sandbox_id
      GROUP BY j.repo, j.workflow, j.name, j.label ORDER BY max(j.created_at) DESC LIMIT 200`),
    // Pace and length from every finished job of the group in the window, not only the ones with samples.
    rows<{ repo: string; workflow: string | null; name: string; label: string; n: number; minutes: number | null }>(sql`
      SELECT repo, workflow, name, label, count(*)::int AS n,
             avg(ceil(extract(epoch FROM completed_at - started_at)) / 60.0)::float8 AS minutes
      FROM runner_jobs WHERE org_id = ${orgId} AND created_at >= ${at(since)} AND status = 'completed'
        AND started_at IS NOT NULL AND completed_at IS NOT NULL AND completed_at > started_at
      GROUP BY repo, workflow, name, label`),
  ]);
  const key = (x: { repo: string; workflow: string | null; name: string; label: string }) => `${x.repo}\u0000${x.workflow ?? ''}\u0000${x.name}\u0000${x.label}`;
  const paceOf = new Map(pace.map((p) => [key(p), p]));
  const out = groups.map((g) => {
    const p = paceOf.get(key(g));
    const peakMem = num(g.peak_mem);
    const h = hint({ label: g.label, guestVcpu: num(g.guest_vcpu), peakCpu: num(g.peak_cpu), p95Cpu: num(g.p95_cpu), peakMemBytes: peakMem, samples: Number(g.samples), maxVcpu });
    const from = parseLabel(g.label)?.vcpu, to = h.suggest ? parseLabel(h.suggest)?.vcpu : undefined;
    const minutesPerRun = p?.minutes ?? null;
    const runsInWindow = p?.n ?? g.runs;
    const monthly = from && to && minutesPerRun != null
      ? runsInWindow * (30 / d) * minutesPerRun * (pricePerMinute(to, prices) - pricePerMinute(from, prices)) : null;
    return {
      repo: g.repo, workflow: g.workflow, name: g.name, label: g.label, runs: g.runs,
      peak_cpu: num(g.peak_cpu), p95_cpu: num(g.p95_cpu), peak_mem_bytes: peakMem, last_at: new Date(g.last_at).toISOString(),
      latest_job_id: num(g.latest_job), minutes_per_run: minutesPerRun == null ? null : Math.round(minutesPerRun * 100) / 100,
      monthly_usd: monthly == null ? null : Math.round(monthly * 100) / 100, hint: h,
    };
  });
  return { days: d, sample_ms: SAMPLE_MS, groups: out };
}

/**
 * GET /v1/runners/jobs/:id/resources: one job's VM series (vCPUs busy,
 * memory, disk in use), its peaks and its hint. Null when the org has no such job.
 */
export async function jobResources(auth: AuthCtx, jobId: number) {
  const orgId = auth.orgId;
  const [j] = await rows<{ id: string; name: string; repo: string; workflow: string | null; label: string; status: string; conclusion: string | null;
    sandbox_id: string | null; started_at: string | null; completed_at: string | null; html_url: string | null; run_id: string }>(sql`
    SELECT id, name, repo, workflow, label, status, conclusion, sandbox_id, started_at, completed_at, html_url, run_id
    FROM runner_jobs WHERE org_id = ${orgId} AND id = ${jobId}`);
  if (!j) return null;
  const pts = j.sandbox_id ? await rows<{ t: string; cpu: number; vcpus: number; mem_bytes: string | null; disk_used_bytes: string | null }>(sql`
    SELECT t, cpu, vcpus, mem_bytes, disk_used_bytes FROM runner_metric_points
    WHERE org_id = ${orgId} AND sandbox_id = ${j.sandbox_id} ORDER BY t`) : [];
  const points = pts.map((p) => ({ t: new Date(p.t).getTime(), cpu: Number(p.cpu), mem: num(p.mem_bytes), disk: num(p.disk_used_bytes) }));
  const parsed = parseLabel(j.label);
  const guest = pts.length ? Math.max(...pts.map((p) => Number(p.vcpus))) : null;
  const peakCpu = points.length ? Math.max(...points.map((p) => p.cpu)) : null;
  const mems = points.map((p) => p.mem).filter((m): m is number => m != null);
  const peakMem = mems.length ? Math.max(...mems) : null;
  const iso = (d: string | null) => (d == null ? null : new Date(d).toISOString());
  return {
    job: {
      id: Number(j.id), run_id: Number(j.run_id), name: j.name, repo: j.repo, workflow: j.workflow, label: j.label, status: j.status,
      conclusion: j.conclusion, sandbox_id: j.sandbox_id, started_at: iso(j.started_at), completed_at: iso(j.completed_at), html_url: j.html_url,
    },
    vm: parsed ? {
      vcpu: parsed.vcpu, guest_vcpu: Math.max(parsed.vcpu, guest ?? 0), ram_bytes: parsed.size.ramMb * MiB, sample_ms: SAMPLE_MS,
      peak_cpu: peakCpu, peak_mem_bytes: peakMem,
    } : null,
    points,
    hint: hint({ label: j.label, guestVcpu: guest, peakCpu, p95Cpu: quantile(points.map((p) => p.cpu), 0.95), peakMemBytes: peakMem,
      samples: points.length, maxVcpu: orgSpecLimits(orgId).maxCpu }),
  };
}
