// Runners: the start trace. One trace per runner job, `job-<GitHub job id>`,
// from GitHub queuing it to its first step, as spans read where each thing
// happens:
//
//   github   the job queued (created_at), started, its first step (the
//            deliveries' own timestamps: whole seconds)
//   cp       the webhook received and the job recorded; the controller pass
//            that started a VM for it; the VM's row; the sandbox create
//            answered; the sandbox seen running; the JIT config minted;
//            run-job.sh started and fed its stdin; the host command acked and
//            finished (host_commands.acked_at, finished_at)
//   db       the host command queued and picked (host_commands.created_at,
//            picked_at: the database's now())
//   host     the create reaching the host-agent's handler, the template
//            materialize, the CH launch, the guest's first vsock answer and
//            ready ping, the create done (the create's completion carries
//            them: host-agent createtrace.go)
//   guest    the kernel's boot and its PID 1 task (from /proc), init's exec
//            (the kernel's "Run ... as init process" line), and each phase
//            of run-job.sh up to the runner listening and taking its job
//            (run-job.sh's ci_trace lines in /run/ci-trace)
//
// A VM is started for a pool, not a job: its row takes the trace of the
// oldest queued job of its repository and label that no other VM has taken
// (startSpawn), and its spans go there. GitHub may hand that VM another job
// of the pool; the job's trace (jobTrace) then reads the spans of the VM that
// ran it too.
//
// Clocks. Every span keeps the clock it was read on, as read. Each clock's
// offset to the control plane's is a span of its own, `clock.<clock>`, measured
// when the trace is collected and applied when it is read:
//   db     one SELECT clock_timestamp(), offset from the round trip's midpoint
//   guest  one exec reading the guest's clock, offset from the round trip's
//          midpoint (error at most half the round trip, recorded)
//   host   bounded by the command's own times: the host got it after the
//          database marked it picked and finished it before the control plane
//          recorded it finished. Inside the bounds the clocks are taken to
//          agree (0); outside, the nearest bound.
//   github not corrected (whole seconds).
//
// Cost. The control plane's spans are buffered in memory and written in
// batches (FLUSH_MS); the host's ride on a completion that is sent anyway;
// collecting a trace is one exec per VM once run-job.sh has exited, in the
// pass that reaps it (the one round trip that needs the VM), then one SELECT,
// one host_commands read and the writes in the background. runners.start_trace
// off: none of it.

import { and, eq, inArray, or, sql, desc } from 'drizzle-orm';
import { db } from '../db/client';
import { cfgBool, K } from '../config';
import { hostCommands } from '../db/schema';
import { runnerJobs, runnerTraceSpans, runnerVms } from './schema';

export const traceIdOf = (jobId: number | string): string => `job-${jobId}`;
export const traceOn = (): boolean => cfgBool(K.RUNNERS_START_TRACE);

export type Source = 'cp' | 'db' | 'host' | 'guest' | 'github';
export type SpanRow = {
  traceId: string; span: string; orgId: string | null; at: Date; source: Source; clock: string; attrs: Record<string, unknown> | null;
};

// ── recording ──────────────────────────────────────────────────────────────

/** How long a span waits in memory before its batch is written, and the largest batch. */
export const FLUSH_MS = 250;
const FLUSH_MAX = 500;
/** Spans held at most: past it (the database is gone), new ones are dropped. */
const PENDING_MAX = 20_000;

const pending: SpanRow[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;

/**
 * Record one span. Never throws and never waits: the span is written with the
 * next batch. A span already recorded under the trace keeps its first value.
 */
export function span(
  traceId: string | null | undefined, name: string, at: Date | number | string | null | undefined,
  o: { orgId?: string | null; source?: Source; clock?: string; attrs?: Record<string, unknown> | null } = {},
): void {
  if (!traceId || at == null || !traceOn()) return;
  const d = at instanceof Date ? at : new Date(at);
  if (!Number.isFinite(d.getTime()) || pending.length >= PENDING_MAX) return;
  const source = o.source ?? 'cp';
  pending.push({ traceId, span: name, orgId: o.orgId ?? null, at: d, source, clock: o.clock ?? source, attrs: o.attrs ?? null });
  if (pending.length >= FLUSH_MAX) void flushSpans();
  else if (!timer) {
    timer = setTimeout(() => { timer = null; void flushSpans(); }, FLUSH_MS);
    (timer as any).unref?.();
  }
}

/** Write every buffered span now. Returns how many were written (or tried). */
export async function flushSpans(): Promise<number> {
  if (timer) { clearTimeout(timer); timer = null; }
  const batch = pending.splice(0, pending.length);
  for (let i = 0; i < batch.length; i += FLUSH_MAX) {
    await db.insert(runnerTraceSpans).values(batch.slice(i, i + FLUSH_MAX)).onConflictDoNothing()
      .catch((e: any) => console.warn(`[runners] trace: ${Math.min(FLUSH_MAX, batch.length - i)} span(s) not recorded: ${e?.message ?? e}`));
  }
  return batch.length;
}

/** Spans waiting to be written (tests). */
export const pendingSpans = (): number => pending.length;

/**
 * The trace a new VM's row takes, as a subquery of its INSERT (no round trip
 * of its own): the oldest queued job of its repository and label whose trace
 * no VM of the last day has taken. Null when there is none, or tracing is off.
 */
export function traceForSpawn(orgId: string, repo: { fullName: string; repoId: number | null }, label: string) {
  if (!traceOn()) return null;
  const sameRepo = repo.repoId != null ? sql`(j.repo = ${repo.fullName} OR j.repo_id = ${repo.repoId})` : sql`j.repo = ${repo.fullName}`;
  return sql`(SELECT 'job-' || j.id FROM ${runnerJobs} j
    WHERE j.org_id = ${orgId} AND j.label = ${label} AND j.status = 'queued' AND ${sameRepo}
      AND NOT EXISTS (SELECT 1 FROM ${runnerVms} v WHERE v.org_id = j.org_id AND v.created_at > now() - interval '1 day' AND v.trace_id = 'job-' || j.id)
    ORDER BY j.created_at, j.id LIMIT 1)`;
}

// ── collecting: the database's, the host's and the guest's spans ───────────

/** Host create trace, as host-agent createtrace.go sends it in result.trace. */
type HostTrace = { v?: number; marks?: Record<string, number>; attempts?: number; dials?: number };

/**
 * What the guest is asked once run-job.sh has exited: its clock now, its
 * uptime, when the kernel made its PID 1 task (clock ticks after boot), when
 * that task exec'd init, and run-job.sh's trace lines. A template whose
 * run-job.sh writes no trace still gives the first four.
 *
 * PID 1's start time is the kernel thread's creation (rest_init), before the
 * kernel's driver initcalls and the root mount: an exec keeps it, so it is
 * NOT when init (the in-VM agent) began. That is the kernel's own "Run <path>
 * as init process" log line, whose timestamp is the kernel's local clock in
 * seconds since boot (within a few ms of the uptime clock's origin).
 *
 * The job's steps can run as root, so /run/ci-trace is untrusted: at most
 * GUEST_TRACE_BYTES of it are read, and parseGuestTrace keeps at most
 * GUEST_MARKS_MAX marks, the first of each name.
 */
export const GUEST_TRACE_BYTES = 16_384;
export const GUEST_MARKS_MAX = 64;
export const GUEST_TRACE_CMD = ['/bin/bash', '-c',
  'echo "now $EPOCHREALTIME"; read -r up _ </proc/uptime; echo "uptime $up"; '
  + 'echo "pid1 $(cut -d" " -f22 /proc/1/stat 2>/dev/null) $(getconf CLK_TCK 2>/dev/null)"; '
  + 'echo "initexec $(dmesg 2>/dev/null | sed -n \'s/^\\[ *\\([0-9.]*\\)\\] Run .* as init process.*/\\1/p\' | head -n 1)"; '
  + `head -c ${GUEST_TRACE_BYTES} /run/ci-trace 2>/dev/null; true`];

/** boot: the kernel's (now − uptime); pid1: its PID 1 task made; init: that task's exec of init. */
export type GuestTrace = { now: number | null; boot: number | null; pid1: number | null; init: number | null; marks: Array<[string, number]> };

/** Parse GUEST_TRACE_CMD's output: every time in ms on the guest's clock. */
export function parseGuestTrace(out: string): GuestTrace {
  let now: number | null = null, up: number | null = null, initTicks: number | null = null, tck: number | null = null, initExec: number | null = null;
  const marks: Array<[string, number]> = [];
  const named = new Set<string>();
  for (const line of out.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f.length < 2 || !f[0]) continue;
    const v = Number(f[1]!.replace(',', '.'));
    if (f[0] === 'now') { if (Number.isFinite(v)) now = v * 1000; continue; }
    if (f[0] === 'uptime') { if (Number.isFinite(v)) up = v * 1000; continue; }
    if (f[0] === 'pid1') { initTicks = Number(f[1]); tck = Number(f[2]); continue; }
    if (f[0] === 'initexec') { if (Number.isFinite(v) && v >= 0 && v < 3600) initExec = v * 1000; continue; }
    if (marks.length < GUEST_MARKS_MAX && !named.has(f[0]) && /^[a-z][a-z0-9_.-]{0,63}$/.test(f[0]) && Number.isFinite(v) && v > 1e9) {
      named.add(f[0]);
      marks.push([f[0], v * 1000]);
    }
  }
  const boot = now !== null && up !== null ? now - up : null;
  const pid1 = boot !== null && initTicks !== null && tck && Number.isFinite(initTicks) && Number.isFinite(tck) ? boot + (initTicks / tck) * 1000 : null;
  const init = boot !== null && initExec !== null ? boot + initExec : null;
  return { now, boot, pid1, init, marks };
}

/**
 * A clock's offset to the control plane's from one round trip: the reading
 * `remote` taken between `sent` and `got` (control plane ms). Add it to a
 * remote reading to put it on the control plane's clock.
 */
export const rttOffset = (sent: number, got: number, remote: number) => ({ offsetMs: (sent + got) / 2 - remote, errMs: (got - sent) / 2 });

/**
 * The host clock's offset from the bounds its command gives: the host got it
 * no earlier than `picked` and finished it no later than `finished` (both on
 * the control plane's clock), and read `recv` and `done` on its own. 0 when
 * the bounds allow it (the clocks agree as far as can be told).
 */
export function boundedOffset(picked: number, recv: number, finished: number, done: number): { offsetMs: number; lo: number; hi: number } {
  const lo = picked - recv, hi = finished - done;
  if (lo > hi) return { offsetMs: (lo + hi) / 2, lo, hi };
  return { offsetMs: Math.min(Math.max(0, lo), hi), lo, hi };
}

export type TracedVm = { sandboxId: string; orgId: string; runnerName: string; traceId: string | null };
type Exec = (cmd: string[]) => Promise<{ status: number; body: any }>;

/** VMs collected by this process, so a VM's trace is read once. */
const collected = new Set<string>();
/** Collections still writing (filing) in the background. */
const filing = new Set<Promise<void>>();

/**
 * Read a finished VM's start trace before the VM is reaped. Called from the
 * controller's pass (passOrg), whose org's next spawn waits for it, so only
 * what needs the VM is awaited: the one guest exec. Its host's and the
 * database's spans, the writes and the breakdown line follow in the
 * background (traceCollectionsSettled). Best effort: whatever cannot be read
 * is left out.
 */
export async function collectTrace(vm: TracedVm, exec: Exec): Promise<void> {
  if (!vm.traceId || !traceOn() || collected.has(vm.sandboxId)) return;
  collected.add(vm.sandboxId);
  if (collected.size > 5_000) collected.delete(collected.values().next().value!);
  // The guest: one exec, its clock read in the middle of a round trip.
  const g0 = Date.now();
  const out = await exec(GUEST_TRACE_CMD).then(
    (res) => (res.status < 400 && typeof res.body?.result?.stdout === 'string' ? res.body.result.stdout as string : ''),
    (e: any) => { console.warn(`[runners] trace ${vm.traceId} (${vm.runnerName}): guest not read: ${e?.message ?? e}`); return ''; });
  const g1 = Date.now();
  const p = fileTrace(vm, out, g0, g1).finally(() => { filing.delete(p); });
  filing.add(p);
}

/** Every collection's background part has been written (tests, drain). */
export async function traceCollectionsSettled(): Promise<void> {
  while (filing.size) await Promise.allSettled([...filing]);
}

/** collectTrace's background part: the database's clock, the host command's spans, the guest's, then the log line. */
async function fileTrace(vm: TracedVm, guestOut: string, g0: number, g1: number): Promise<void> {
  const t = vm.traceId!, o = { orgId: vm.orgId };
  try {
    const g = parseGuestTrace(guestOut);
    if (g.now !== null) {
      const clock = `guest:${vm.sandboxId}`, go = { ...o, source: 'guest' as const, clock };
      const off = rttOffset(g0, g1, g.now);
      span(t, `clock.${clock}`, g1, { ...o, attrs: { offset_ms: off.offsetMs, err_ms: off.errMs, method: 'rtt' } });
      span(t, 'guest.kernel', g.boot, go);
      span(t, 'guest.pid1', g.pid1, go);
      span(t, 'guest.init', g.init, go);
      for (const [name, ms] of g.marks) span(t, `guest.${name}`, ms, go);
    }

    // The database's clock: one round trip.
    const s0 = Date.now();
    const [r] = (await db.execute(sql`SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS ms`)) as unknown as Array<{ ms: number }>;
    const s1 = Date.now();
    const dbClock = r ? rttOffset(s0, s1, Number(r.ms)) : { offsetMs: 0, errMs: 0 };
    span(t, 'clock.db', s1, { ...o, attrs: { offset_ms: dbClock.offsetMs, err_ms: dbClock.errMs, method: 'rtt' } });

    // The host command that made the sandbox, and the host's own marks.
    const [cmd] = await db.select({
      hostId: hostCommands.hostId, createdAt: hostCommands.createdAt, pickedAt: hostCommands.pickedAt, ackedAt: hostCommands.ackedAt,
      finishedAt: hostCommands.finishedAt, attempts: hostCommands.attempts, trace: sql<HostTrace | null>`${hostCommands.result} -> 'trace'`,
    }).from(hostCommands)
      .where(and(eq(hostCommands.sandboxId, vm.sandboxId), eq(hostCommands.op, 'sandbox.create')))
      .orderBy(desc(hostCommands.createdAt)).limit(1);
    if (cmd) {
      span(t, 'hostcmd.queued', cmd.createdAt, { ...o, source: 'db' });
      span(t, 'hostcmd.picked', cmd.pickedAt, { ...o, source: 'db' });
      span(t, 'hostcmd.acked', cmd.ackedAt, o);
      span(t, 'hostcmd.finished', cmd.finishedAt, { ...o, attrs: { attempts: cmd.attempts } });
      const marks = cmd.trace?.marks ?? {};
      const clock = `host:${cmd.hostId}`;
      for (const [name, us] of Object.entries(marks)) {
        if (typeof us === 'number') span(t, `host.${name}`, us / 1000, { ...o, source: 'host', clock });
      }
      const recv = marks.recv, done = marks.done;
      if (cmd.pickedAt && cmd.finishedAt && typeof recv === 'number' && typeof done === 'number') {
        const b = boundedOffset(cmd.pickedAt.getTime() + dbClock.offsetMs, recv / 1000, cmd.finishedAt.getTime(), done / 1000);
        span(t, `clock.${clock}`, s1, { ...o, attrs: { offset_ms: b.offsetMs, lo_ms: b.lo, hi_ms: b.hi, method: 'bounds', attempts: cmd.trace?.attempts ?? null, dials: cmd.trace?.dials ?? null } });
      }
    }
  } catch (e: any) {
    console.warn(`[runners] trace ${t} (${vm.runnerName}): not collected: ${e?.message ?? e}`);
  }
  await flushSpans();
  const tr = await jobTrace(t.slice('job-'.length), { traceOnly: true }).catch(() => null);
  if (tr) console.log(`[runners] trace ${t} ${vm.runnerName}: ${breakdownLine(tr)}`);
}

// ── reading ────────────────────────────────────────────────────────────────

/** The stages in the order a start goes through them; a segment is two neighbours both present. */
export const STAGES = [
  'github.queued', 'webhook.received', 'job.recorded', 'controller.pass', 'spawn.row', 'spawn.paced', 'spawn.retry.pass', 'spawn.retry',
  'sandbox.create.answered',
  'hostcmd.queued', 'hostcmd.picked', 'host.recv', 'hostcmd.acked', 'host.materialize.start', 'host.materialize.end',
  'host.launch', 'host.launched', 'guest.kernel', 'guest.pid1', 'guest.init', 'host.guest.answer', 'host.guest.ready', 'host.done',
  'hostcmd.finished', 'jit.minted', 'sandbox.running.seen', 'runjob.started', 'guest.runjob.start', 'runjob.fed',
  'guest.runjob.stdin', 'guest.cache_probe', 'guest.hooks', 'guest.tmp', 'guest.sysctl', 'guest.bbr', 'guest.rcvbuf',
  'guest.remount', 'guest.docker_config', 'guest.sticky', 'guest.dockerd_spawned', 'guest.env', 'guest.runner_exec',
  'guest.runner.listening', 'guest.dockerd_ready', 'guest.ready', 'guest.runner.job', 'github.started', 'webhook.in_progress.received',
  'github.setup', 'github.first_step', 'guest.runner_exit',
] as const;

export type TraceSpan = { span: string; at: string; aligned: string; t_ms: number; source: string; clock: string; attrs: Record<string, unknown> | null };
export type Trace = {
  traceId: string; jobId: string; job: Record<string, unknown> | null; vms: Array<Record<string, unknown>>;
  clocks: Record<string, Record<string, unknown>>; origin: string | null; spans: TraceSpan[];
  segments: Array<{ from: string; to: string; ms: number }>; total_ms: number | null;
};

/** Put spans on the control plane's clock and in stage order, and the segments between neighbouring stages. */
export function assemble(traceId: string, rows: Array<Pick<SpanRow, 'span' | 'at' | 'source' | 'clock' | 'attrs'>>): Pick<Trace, 'clocks' | 'origin' | 'spans' | 'segments' | 'total_ms'> {
  const clocks: Record<string, Record<string, unknown>> = {};
  for (const r of rows) if (r.span.startsWith('clock.')) clocks[r.span.slice('clock.'.length)] = r.attrs ?? {};
  const offsetOf = (clock: string) => {
    const v = Number(clocks[clock]?.offset_ms);
    return Number.isFinite(v) ? v : 0;
  };
  const spans = rows.filter((r) => !r.span.startsWith('clock.')).map((r) => ({ ...r, ms: r.at.getTime() + offsetOf(r.clock) }));
  const byName = new Map(spans.map((s) => [s.span, s]));
  const originSpan = byName.get('github.queued') ?? byName.get('webhook.received') ?? [...spans].sort((a, b) => a.ms - b.ms)[0];
  const origin = originSpan?.ms ?? null;
  const rank = new Map<string, number>(STAGES.map((s, i) => [s, i]));
  spans.sort((a, b) => (rank.get(a.span) ?? 1e3) - (rank.get(b.span) ?? 1e3) || a.ms - b.ms);
  const segments: Array<{ from: string; to: string; ms: number }> = [];
  const staged = spans.filter((s) => rank.has(s.span));
  for (let i = 1; i < staged.length; i++) segments.push({ from: staged[i - 1]!.span, to: staged[i]!.span, ms: Math.round(staged[i]!.ms - staged[i - 1]!.ms) });
  const end = byName.get('github.first_step') ?? byName.get('guest.runner.job') ?? byName.get('guest.runner.listening');
  return {
    clocks, origin: origin === null ? null : new Date(origin).toISOString(),
    spans: spans.map((s) => ({
      span: s.span, at: s.at.toISOString(), aligned: new Date(s.ms).toISOString(), t_ms: origin === null ? 0 : Math.round(s.ms - origin),
      source: s.source, clock: s.clock, attrs: s.attrs ?? null,
    })),
    segments, total_ms: end && origin !== null ? Math.round(end.ms - origin) : null,
  };
}

/** One line: the total and every segment, in stage order. */
export function breakdownLine(t: Pick<Trace, 'segments' | 'total_ms'>): string {
  const ms = (n: number) => (Math.abs(n) >= 1000 ? `${(n / 1000).toFixed(2)}s` : `${n}ms`);
  const short = (s: string) => s.replace(/^(guest|host|hostcmd)\./, '$1:');
  return `total ${t.total_ms === null ? '?' : ms(t.total_ms)} | ` + t.segments.map((s) => `${short(s.from)}→${short(s.to)} ${ms(s.ms)}`).join(', ');
}

/**
 * A job's start trace (GET /internal/admin/runners/jobs/:id/trace): its own
 * spans, the spans of every VM that took its trace or ran it, the clocks'
 * offsets, and the segments between neighbouring stages. Null when there is
 * neither a job row nor a span.
 */
export async function jobTrace(jobId: string, opts: { traceOnly?: boolean } = {}): Promise<Trace | null> {
  if (!/^\d{1,20}$/.test(jobId)) return null;
  const traceId = traceIdOf(jobId);
  const [job] = opts.traceOnly ? [] : await db.select({
    orgId: runnerJobs.orgId, repo: runnerJobs.repo, label: runnerJobs.label, status: runnerJobs.status, createdAt: runnerJobs.createdAt,
    startedAt: runnerJobs.startedAt, completedAt: runnerJobs.completedAt, runnerName: runnerJobs.runnerName, seenAt: runnerJobs.seenAt, seenVia: runnerJobs.seenVia,
  }).from(runnerJobs).where(eq(runnerJobs.id, Number(jobId))).limit(1);
  const vms = await db.select({
    sandboxId: runnerVms.sandboxId, runnerName: runnerVms.runnerName, traceId: runnerVms.traceId, state: runnerVms.state, spawnWhy: runnerVms.spawnWhy,
    createdAt: runnerVms.createdAt, runningAt: runnerVms.runningAt, readyAt: runnerVms.readyAt, busyAt: runnerVms.busyAt, jobId: runnerVms.jobId,
  }).from(runnerVms).where(or(
    eq(runnerVms.traceId, traceId), eq(runnerVms.jobId, Number(jobId)),
    job?.runnerName ? eq(runnerVms.runnerName, job.runnerName) : undefined,
  )).limit(10);
  const ids = [...new Set([traceId, ...vms.map((v) => v.traceId).filter((x): x is string => !!x)])];
  const rows = await db.select().from(runnerTraceSpans).where(inArray(runnerTraceSpans.traceId, ids));
  if (!job && !rows.length) return null;
  // The job's own spans win over a VM's that ran another job's trace.
  const seen = new Set<string>();
  const merged = [...rows].sort((a, b) => Number(b.traceId === traceId) - Number(a.traceId === traceId))
    .filter((r) => (seen.has(r.span) ? false : (seen.add(r.span), true)));
  if (job && !seen.has('github.queued')) merged.push({ span: 'github.queued', at: job.createdAt, source: 'github', clock: 'github', attrs: { from: 'runner_jobs.created_at' } } as any);
  if (job?.startedAt && !seen.has('github.started')) merged.push({ span: 'github.started', at: job.startedAt, source: 'github', clock: 'github', attrs: { from: 'runner_jobs.started_at' } } as any);
  const a = assemble(traceId, merged as any);
  return { traceId, jobId, job: job ? { ...job } : null, vms: vms.map((v) => ({ ...v })), ...a };
}

/** Spans older than this go (pruneSpans, from the leader's maintenance). */
export const TRACE_KEEP_DAYS = 14;

/**
 * Delete spans recorded more than TRACE_KEEP_DAYS ago, oldest first, a batch
 * at a time with a pause between, until none is left, `budgetMs` ran out or
 * `signal` aborts (leadership lost). One batch an hour was less than a busy
 * fleet records in one. What a run leaves, the next takes. Returns how many went.
 */
export async function pruneSpans(
  signal?: AbortSignal,
  { batch = 5_000, pauseMs = 250, budgetMs = 60_000 }: { batch?: number; pauseMs?: number; budgetMs?: number } = {},
): Promise<number> {
  const started = Date.now();
  let n = 0;
  while (!signal?.aborted && Date.now() - started < budgetMs) {
    const r = await db.execute(sql`DELETE FROM ${runnerTraceSpans} WHERE ctid IN (
      SELECT ctid FROM ${runnerTraceSpans} WHERE recorded_at < now() - make_interval(days => ${TRACE_KEEP_DAYS})
       ORDER BY recorded_at LIMIT ${batch})`);
    const gone = Number((r as any)?.count ?? (r as any)?.rowCount ?? 0);
    n += gone;
    if (gone < batch) break;
    await Bun.sleep(pauseMs);
  }
  return n;
}

/** Forget what this process collected (tests). */
export function resetTrace(): void {
  pending.length = 0; collected.clear(); filing.clear();
  if (timer) { clearTimeout(timer); timer = null; }
}

