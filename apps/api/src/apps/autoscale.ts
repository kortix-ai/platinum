// The platform keeps the number of VMs that the CPU load of an app needs, in the range its owner chose (AppAutoscale).
//
// WHY CPU. Each host reports it for each VM every 30 s, averaged over them, so every control plane reads the same
// number, and reading it costs no write. Requests in flight are known only to the process that proxies them: a total
// over all of them would take a write per app, process and interval, and a socket or a long poll that does nothing would
// count as load. A visitor whom access control turns away never reaches a VM and uses no CPU there, so a flood of them
// adds none. What CPU does not show: an app that only waits for something else is given no more VMs.
//
// THE RULE. Load = average CPU x VMs: the same work on more VMs is the same load, so up and down go by one number.
//   up    the newest sample of every VM, together over the target: at once to what the load needs, at most to double
//   down  one VM at a time, once the highest load of ten minutes would leave the others well under the target
// A sample counts if it is not old and all of its time is after the newest of the VMs served: a program's own start is
// not load, and what a VM did before it had help says nothing about how it is now, however late its host reports. So a
// step up is judged only once every VM, old and new, was seen with all of them there: not twice for one spike.
// A VM nobody has heard of for five minutes is waited for no longer: the others can bring one more, but none is taken
// away for as long as that lasts, and the owner is told.
// A number outside the range is brought into it whatever the CPU: whoever wrote it may not have known of the range.
//
// It moves apps.replicas and nothing else. The deploy worker makes and drains the VMs, as for a number set by hand.
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { act, makeDue, pendingRelease, type Tx } from './deploys';
import { appRuntime, type AppAutoscale, type AppAutoscaleNote, type AppMetricPoint } from './schema';
import { moreVmsRefusal, spendRefusal } from './spend';
import { isRestarting, type AppRow, type DeploymentRow } from './state';
import { vmsNow, type VmRow } from './vms';

export const SCALE = {
  /** A sample whose time begins this long after a VM began to serve has no start in it. */
  warmMs: 15_000,
  /** A load has to have been low for this long, by one point a minute, of which this many are there. */
  calmMs: 10 * 60_000,
  calmPoints: 8,
  /** From one VM fewer to the next. */
  downMs: 2 * 60_000,
  /** How far under the target the VMs that stay are to be: else the next small rise brings the VM back. */
  spare: 0.85,
  /** VMs that do not serve this long after a step up are given back, and the next step waits as long. */
  arriveMs: 5 * 60_000,
  /** A VM whose CPU was not reported for this long is decided without. */
  silentMs: 5 * 60_000,
};

export type Look = {
  rule: AppAutoscale;
  /** How many there are to be now, how many serve, and what is known of their CPU (cpuNow). */
  replicas: number; serving: number; cpu: number | null; silent: number;
  /** All of them pass their checks. */
  well: boolean;
  points: AppMetricPoint[];
  note: AppAutoscaleNote;
  now: number;
};
/** `late`: VMs of the last step up never came. */
export type Step = { to: number; reason: string; late?: true };

const vmsOf = (n: number) => `${n} VM${n === 1 ? '' : 's'}`;
const ago = (at: string | undefined, now: number) => (at ? now - Date.parse(at) : Infinity);

const outside = (r: AppAutoscale, n: number) => n < r.min || n > r.max;

/** The next step, or null: it stays as it is. Everything that decides is in `x`. */
export function decide(x: Look): Step | null {
  const { rule: { min, max, cpu: target }, replicas: n, cpu, note, now } = x;
  if (outside(x.rule, n)) return { to: Math.min(max, Math.max(min, n)), reason: `the range is ${min} to ${max}` };
  if (note.adding && x.serving < n) {
    if (ago(note.adding, now) < SCALE.arriveMs) return null;
    const to = Math.max(min, x.serving);
    return to < n ? { to, reason: `${vmsOf(n - to)} did not start within ${SCALE.arriveMs / 60_000} minutes`, late: true } : null;
  }
  if (cpu === null || x.serving !== n) return null;
  const load = cpu * n;
  if (cpu > target) {
    if (n >= max || ago(note.gave_up, now) < SCALE.arriveMs) return null;
    return { to: Math.min(max, 2 * n, Math.max(n + 1, Math.ceil(load / target))), reason: `CPU was at ${Math.round(cpu)} % on ${x.silent ? `${n - x.silent} of ` : ''}${vmsOf(n)}` };
  }
  if (n <= min || !x.well || x.silent) return null;
  const last = note.last, since = ago(last?.at, now);
  if (since < SCALE.downMs || (last && last.to > last.from && since < SCALE.calmMs)) return null;
  const loads = x.points.flatMap((p) => (p.cpu_pct !== null && p.t * 1000 > now - SCALE.calmMs ? [p.cpu_pct * (p.vms || 1)] : []));
  const high = Math.max(load, ...loads);
  if (loads.length < SCALE.calmPoints || high > (n - 1) * target * SCALE.spare) return null;
  return { to: n - 1, reason: `CPU would have stayed under ${target} % on ${vmsOf(n - 1)} for ${SCALE.calmMs / 60_000} minutes` };
}

/** A VM that serves since `up`, and the last its host said of its CPU: the average from `since` to `at`. All in ms, 0 = never. */
export type Heard = { up: number; since: number; at: number; cpu: number | null };
/**
 * The average CPU of these VMs, null while one that can still be waited for has no sample that counts. `silent`: how
 * many are not in it, as nobody has heard of them for too long.
 */
export function cpuNow(vms: Heard[], now: number): { cpu: number | null; silent: number } {
  const all = Math.max(...vms.map((v) => v.up));
  const told = vms.filter((v) => v.cpu !== null && v.since - all >= SCALE.warmMs);
  const silent = vms.filter((v) => !told.includes(v) && now - Math.max(all, v.at) >= SCALE.silentMs).length;
  return { cpu: told.length && told.length + silent === vms.length ? told.reduce((sum, v) => sum + v.cpu!, 0) / told.length : null, silent };
}

async function cpuOf(vms: VmRow[], now: number): Promise<{ cpu: number | null; silent: number }> {
  const { liveUtil } = await import('../api/sandboxes');
  const rows = await db.select({ id: sandboxes.id, state: sandboxes.state, metadata: sandboxes.metadata, startedAt: sandboxes.startedAt }).from(sandboxes)
    .where(inArray(sandboxes.id, vms.map((v) => v.sandboxId!)));
  return cpuNow(vms.map((v) => {
    const s = rows.find((r) => r.id === v.sandboxId), res = (s?.metadata as any)?.res, ms = (t: unknown) => (typeof t === 'string' && Date.parse(t)) || 0;
    const at = ms(res?.at) <= now + 5_000 ? ms(res?.at) : 0;
    return { up: Math.max(v.stateAt.getTime(), s?.startedAt?.getTime() ?? 0), since: ms(res?.since), at, cpu: at && s ? liveUtil(s)?.cpu_pct ?? null : null };
  }), now);
}

/** Write what became of the range over what was `read` of it. False: another look has written since, and knows more. */
const noted = async (appId: string, read: AppAutoscaleNote | null, autoscale: AppAutoscaleNote, ex: Tx | typeof db = db): Promise<boolean> => (await ex.update(appRuntime).set({ autoscale })
  .where(and(eq(appRuntime.appId, appId), read ? sql`${appRuntime.autoscale} = ${JSON.stringify(read)}::jsonb` : isNull(appRuntime.autoscale))).returning({ id: appRuntime.appId })).length > 0;

/** Its owner took the range away: what became of it says nothing about the next one. */
export const forget = (tx: Tx, appId: string) => tx.update(appRuntime).set({ autoscale: null }).where(eq(appRuntime.appId, appId));

/**
 * One look at an app that scales by itself, with its live release `d`: called for each in every health pass (monitor.ts).
 * Nothing is written while nothing changes.
 */
export async function autoscale(app: AppRow, d: DeploymentRow, clock = () => new Date()): Promise<void> {
  const rule = app.autoscale;
  if (!rule || app.stoppedAt || d.source.kind === 'static') return;
  const vms = (await vmsNow(app.id)).filter((v) => v.deploymentId === d.id && v.state === 'serving' && v.sandboxId);
  if (!vms.length || vms.some((v) => v.health === 'sleeping')) return;
  // On its way down or up, or being brought back: what it uses says nothing. One that fails its check for the first
  // time may do so because it has too much to do, and that is when another is needed.
  if (!outside(rule, app.replicas) && vms.some((v) => isRestarting(v.restart) || (v.health !== 'healthy' && v.restarts > 0))) return;
  // A release on its way is not disturbed, but a number outside the range is one it would come up with.
  const busy = async (ex: Tx | typeof db) => !outside(rule, app.replicas) && !!await pendingRelease(app.id, ex);
  if (await busy(db)) return;
  const [rt] = await db.select({ points: appRuntime.metrics, note: appRuntime.autoscale }).from(appRuntime).where(eq(appRuntime.appId, app.id)).limit(1);
  if (!rt) return;
  const now = clock().getTime(), note = rt.note ?? {}, n = app.replicas;
  const well = vms.every((v) => v.health === 'healthy' && v.unhealthySince === null);
  const known = await cpuOf(vms, now);
  const step = decide({ rule, replicas: n, serving: vms.length, ...known, well, points: rt.points, note, now });
  const { adding, waits, ...kept } = note;
  if (!step) {
    // Those it added are here, or none is wanted any more.
    const says = known.silent ? `the CPU of ${vmsOf(known.silent)} was not reported for ${SCALE.silentMs / 60_000} minutes; until it is, none is taken away` : undefined;
    if (adding ? vms.length >= n : waits !== says) await noted(app.id, rt.note, says ? { ...kept, waits: says } : kept);
    return;
  }
  let to = step.to;
  if (to > n) {
    const no = await spendRefusal(app.orgId, app.createdBy) ?? await moreVmsRefusal(to - n, app);
    // Room for one of several is better than for none.
    if (no && (no.status !== 429 || to === n + 1 || await moreVmsRefusal(1, app))) {
      const why = String(no.body.error);
      if (why !== waits) await noted(app.id, rt.note, { ...note, waits: why });
      return;
    }
    if (no) to = n + 1;
  }
  const at = new Date(now).toISOString();
  const moved = await act(app.id, async (x) => {
    const a = x.app, r = a.autoscale;
    // Changed by its owner, or by a deploy, since it was read.
    if (a.replicas !== n || a.stoppedAt || a.currentDeploymentId !== d.id || !r || r.min !== rule.min || r.max !== rule.max || r.cpu !== rule.cpu || await busy(x.tx)) return false;
    const made = { ...kept, last: { at, from: n, to, reason: step.reason }, ...(to > n ? { adding: at } : {}), ...(step.late ? { gave_up: at } : {}) };
    if (!await noted(app.id, rt.note, made, x.tx)) return false;
    await x.save({ replicas: to });
    return true;
  });
  if (moved) await makeDue(d.id);
}
