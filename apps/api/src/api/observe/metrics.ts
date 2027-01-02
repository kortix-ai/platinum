// GET /v1/apps/:id/metrics: CPU, memory and disk of an app's VMs. The last hour and day are kept with the app itself
// (apps/monitor.ts) and need no telemetry store: from it come longer times, one VM alone, and how full the disks are.
import { eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/client';
import { sandboxes } from '../../db/schema';
import { metricPoints } from '../../apps/monitor';
import { appRuntime } from '../../apps/schema';
import { servingVms } from '../../apps/serving';
import type { AppRow } from '../../apps/state';
import { query, telemetryOn } from '../../telemetry/store';
import { gate, loadApp } from '../apps';
import { liveUtil } from '../sandboxes';
import { VmZ, keptSince } from './params';
import { answer, inTime } from './read';
import { RANGES, type Range, stepsOf } from './requests';

/** For what only the store has. */
const READ_MS = 6_000;
/** For the disks beside what is known without the store: past it the answer goes out without them. */
export const DISK_MS = 1_000;

export type AppMetrics = {
  /** The oldest first. A time nothing was measured in, as while the app was asleep, has none. */
  points: Array<{
    /** Epoch seconds. */ t: number;
    cpu_pct: number | null; mem_mb: number | null; vms?: number; mem_limit_mb?: number | null; mem_own_mb?: number; mem_own_limit_mb?: number;
    /** Of the VM whose disk was fullest. */ disk_used_mb: number | null; disk_limit_mb: number | null;
  }>;
  step_s: number;
  /** The store that knows how full the disks are did not say so now: the points' `disk_used_mb` is null for that, whatever the disks hold. */
  disk_unavailable: boolean;
  /** Of the VMs that run now. */
  mem_limit_mb: number | null; vms: number;
};
type Step = { t_s: number; cpu_avg: number | null; mem_avg: number | null; vms_max: number; mem_of_avg: number | null; disk_most: number | null; disk_most_of: number | null };

async function stored(app: AppRow, range: Range, vm: string, signal: AbortSignal, ms: number): Promise<Step[]> {
  const now = Date.now(), { step, from } = stepsOf(range, Math.floor(now / 1000)), time = AbortSignal.timeout(ms);
  return inTime(time, signal, () => query<Step>(app.orgId, 'samples_by_time', {
    app: app.id, since: new Date(Math.max(from * 1000, keptSince('metrics', now))), until: new Date(now + 60_000), step, vm,
  }, { signal: AbortSignal.any([signal, time]) }));
}

/** The VMs that run now, or that one of them: how many, and what they can hold together, as their hosts report it; a VM's size until its has. */
async function runningNow(app: AppRow, vm?: string): Promise<Pick<AppMetrics, 'mem_limit_mb' | 'vms'>> {
  const vms = (await servingVms(app)).filter((v) => !vm || v.id === vm), up = vms.filter((v) => v.state === 'running');
  const of = (up.length ? up : vms).map((v) => v.id);
  const sizes = of.length ? await db.select({ state: sandboxes.state, metadata: sandboxes.metadata, ramMb: sandboxes.ramMb }).from(sandboxes).where(inArray(sandboxes.id, of)).limit(of.length) : [];
  return { mem_limit_mb: sizes.length ? sizes.reduce((sum, v) => sum + (liveUtil(v)?.mem_limit_mb ?? v.ramMb), 0) : null, vms: up.length };
}

/** What is kept with the app, and its disks if the store says them in time. */
async function recent(app: AppRow, range: '1h' | '24h', signal: AbortSignal): Promise<AppMetrics> {
  let disk_unavailable = false;
  const [now, [rt], steps] = await Promise.all([
    runningNow(app),
    db.select({ points: appRuntime.metrics }).from(appRuntime).where(eq(appRuntime.appId, app.id)).limit(1),
    telemetryOn() ? stored(app, range, '', signal, DISK_MS).catch(() => { disk_unavailable = true; return []; }) : [],
  ]);
  const step_s = RANGES[range][1], disks = new Map(steps.map((s) => [s.t_s, s]));
  return {
    points: metricPoints(rt?.points ?? [], range, Math.floor(Date.now() / 1000)).map(({ cpu_missing: _, ...p }) => {
      // Of the same minute, or quarter of an hour, or not known: an older one says nothing about this one.
      const d = disks.get(Math.floor(p.t / step_s) * step_s);
      return { ...p, disk_used_mb: d?.disk_most ?? null, disk_limit_mb: d?.disk_most_of ?? null };
    }),
    step_s, disk_unavailable, ...now,
  };
}

const round = (n: number | null, digits = 0): number | null => (n === null ? null : Math.round(n * 10 ** digits) / 10 ** digits);
async function history(app: AppRow, range: Range, vm: string | undefined, signal: AbortSignal): Promise<AppMetrics> {
  const [steps, now] = await Promise.all([stored(app, range, vm ?? '', signal, READ_MS), runningNow(app, vm)]);
  return {
    points: steps.map((s) => ({
      t: s.t_s, cpu_pct: round(s.cpu_avg, 2), mem_mb: round(s.mem_avg), vms: s.vms_max, mem_limit_mb: round(s.mem_of_avg), disk_used_mb: s.disk_most, disk_limit_mb: s.disk_most_of,
    })),
    step_s: RANGES[range][1], disk_unavailable: false, ...now,
  };
}

const VmParam = z.object({ vm: VmZ.optional() });
export async function appMetrics(c: any): Promise<Response> {
  const g = gate(c); if (g) return g;
  const { app } = await loadApp(c);
  if (!app) return c.json({ error: 'app not found' }, 404);
  const range = c.req.query('range') ?? '1h', { vm } = VmParam.parse(c.req.query()), short = range === '1h' || range === '24h';
  if (!short && !(telemetryOn() && Object.hasOwn(RANGES, range))) return c.json({ error: `range must be ${telemetryOn() ? '1h, 6h, 24h, 7d or 30d' : '1h or 24h'}`, code: 'bad_request' }, 400);
  if (vm && !telemetryOn()) return c.json({ error: 'this installation keeps no metrics of one VM alone: leave out `vm`', code: 'bad_request' }, 400);
  if (short && !vm) return c.json(await recent(app, range, c.req.raw.signal));
  return answer(c, app, (signal) => history(app, range as Range, vm, signal));
}
