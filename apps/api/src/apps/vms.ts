// The VMs an app runs on: one row each in app_vms, which says what is made,
// what serves and what is going away.
//
//   starting ─▶ checking ─▶ ready ─▶ serving ─▶ draining ─▶ (row deleted)
//      VM is made   answers?   waits for the switch      its VM is deleted
//
// WHO DECIDES. While an app has one VM, the columns from before this table do:
// apps.current_deployment_id and current_sandbox_id say what serves, the
// release's sandbox_id which VM is its, and app_runtime holds the health, the
// recoveries and a restart that is wanted. Its row here follows them, worked
// out under the app's lock before anything is decided on it (vmsOf). So a
// control plane from before this table can deploy, roll back, restart and
// recover the app beside this one, or after a revert, and neither misses what
// the other did.
// Above one VM those columns cannot say it, and the rows decide:
// app_runtime.per_vm, written in the one transaction in which the app gets a
// second row, or finds its last one alone, with none of the others left to be
// deleted (rowsDecide). No control plane from before this table may run while an
// app has it, so none is given its second VM while one does (olderRuns). Should
// one come later and put a release live, that release has no row, and the
// columns are right about it: for what is served at once (state.ts byRows), for
// everything else once the app is looked at (vmsOf).
//
// Rows are added, and change who serves, only under the app's lock (withVms)
// and in no transaction that calls a VM. The VMs themselves are made, checked
// and deleted by the deploy worker, under the lease of the release they belong
// to (apps/worker.ts); apps/monitor.ts writes the health of those that serve.
//
// A row is one VM and never another: one given up drains, and a new row takes
// its place (replaceVm). A VM's id is written in the transaction that makes the
// VM, on a row that is still `starting`, for a release still held by whoever
// asks (apps/platform.ts createVm). A row that drains can take none, so once it
// has, what it names is all there is to delete.
//
// Who holds more than one of these takes them in this order: the app's lock,
// its row, a release's row, app_vms.
import { and, asc, eq, getTableColumns, gt, inArray, isNotNull, isNull, lt, ne, or, sql, type SQL } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { GLOBAL_DB_IS_SEPARATE, dbGlobal } from '../db/global';
import { sandboxes } from '../db/schema';
import { lockApp, pendingRelease, type Tx } from './deploys';
import { appRouteChanged } from '../previewRouteCache';
import { Refused } from './platform';
import type { KeepApart } from '../scheduler';
import { appDeployments, appRuntime, appVms, apps } from './schema';
import { COLD_RESTART, PENDING, RESTARTING, isRestarting, replicasOf, type AppRow, type DeploymentRow } from './state';

/** `perVm`: the rows decide, and hold their own health. Else a row that serves reads here as app_runtime has it. */
export type VmRow = typeof appVms.$inferSelect & { perVm: boolean };
export type VmPatch = Partial<Omit<typeof appVms.$inferInsert, 'id' | 'appId' | 'stateAt' | 'drainUntil'>> & { stateAt?: any; drainUntil?: any };
type Runtime = Omit<typeof appRuntime.$inferSelect, 'metrics' | 'autoscale'>;
const { metrics: _, autoscale: _note, ...columns } = getTableColumns(appRuntime);
/** Without the metrics, which can be 20 kB, and what autoscale.ts keeps: no decision here needs them. */
export const RUNTIME = columns;

/** VMs of one app that could not be deleted, before it is given no new ones. */
export const MAX_STUCK = 20;

/** The app's row on the connection its lock is held on, or where apps are written when that is elsewhere. */
const onApps = (tx: Tx) => (GLOBAL_DB_IS_SEPARATE ? dbGlobal : tx);
const RUNTIME_HEALTH = ['health', 'checkedAt', 'healthySince', 'unhealthySince', 'restarts', 'nextRestartAt'] as const;
/** A row with the health of its VM, from where that is kept. */
export function withHealth(v: typeof appVms.$inferSelect, rt: Runtime | null): VmRow {
  if (rt?.perVm) return { ...v, perVm: true };
  if (!rt || v.state !== 'serving') return { ...v, perVm: false };
  const restart = rt.detail === COLD_RESTART ? 'cold' : rt.detail === RESTARTING ? 'start' : null;
  return { ...v, perVm: false, ...Object.fromEntries(RUNTIME_HEALTH.map((k) => [k, rt[k]])), restart, detail: restart ? null : rt.detail } as VmRow;
}
/** The other way round: what app_runtime is to say for `patch` of the one VM `v`. Its restart and its detail share a column there. */
export function runtimePatch(v: Pick<VmRow, 'restart' | 'detail'>, patch: VmPatch): Partial<Runtime> {
  const out: Record<string, unknown> = {};
  for (const k of RUNTIME_HEALTH) if (k in patch) out[k] = patch[k];
  if ('restart' in patch || 'detail' in patch) {
    const restart = 'restart' in patch ? patch.restart : v.restart, detail = 'detail' in patch ? patch.detail : v.detail;
    // What is said of a VM takes the place of a restart that was wanted, unless it is said with one.
    const said = !!patch.detail && !isRestarting(patch.restart);
    out.detail = said ? patch.detail : restart === 'cold' ? COLD_RESTART : restart === 'start' ? RESTARTING : detail ?? (restart === 'check' ? RESTARTING : null);
  }
  return out;
}

/** The app's rows, or those of them that are `which`, the oldest first. No lock of its own: without the app's, what is read may have changed since. */
export const rowsOf = async (ex: Tx | typeof db, appId: string, which?: SQL): Promise<VmRow[]> =>
  (await ex.select({ v: appVms, rt: RUNTIME }).from(appVms).leftJoin(appRuntime, eq(appRuntime.appId, appVms.appId))
    .where(and(eq(appVms.appId, appId), which)).orderBy(asc(appVms.createdAt), asc(appVms.id))).map((r) => withHealth(r.v, r.rt));
/** Whether the rows of the app decide (above). */
export async function perVmOf(ex: Tx | typeof db, appId: string): Promise<boolean> {
  const [rt] = await ex.select({ perVm: appRuntime.perVm }).from(appRuntime).where(eq(appRuntime.appId, appId)).limit(1);
  return !!rt?.perVm;
}

/** A release's first VM: the name a control plane from before this table makes it under too (apps/platform.ts). */
export const firstVmId = (d: Pick<DeploymentRow, 'id'>) => d.id.replace(/^dpl_/, 'avm_');

/** Decide on the app's VMs as they and the app are now. Null for a deleted app. */
export async function withVms<T>(appId: string, work: (tx: Tx, app: AppRow) => Promise<T>): Promise<T | null> {
  let app: AppRow | undefined, moved = false;
  const out = await db.transaction(async (tx) => {
    await lockApp(tx, appId);
    [app] = await onApps(tx).select().from(apps).where(and(eq(apps.id, appId), isNull(apps.deletedAt))).limit(1);
    const out = app ? await work(tx, app) : null;
    moved = regrouped.has(tx);
    return out;
  });
  // Once it is written, and not before: the next visitor would read, and keep, what served until now.
  if (app && moved) appRouteChanged(app);
  return out;
}
/** Transactions that changed which VMs serve an app. */
const regrouped = new WeakSet<Tx>();

/** Every row of the app that is not deleted yet. No lock: what is read may have changed since. */
export const vmsNow = (appId: string): Promise<VmRow[]> => rowsOf(db, appId);
/** The same, and when a sample of what they use was last kept (epoch seconds), in one read: a monitor's look at an app begins with it. */
export async function vmsAndSample(appId: string): Promise<{ rows: VmRow[]; sampledAt: number | null }> {
  const read = await db.select({ v: appVms, rt: RUNTIME, at: sql<number | null>`(${appRuntime.metrics}->-1->>'t')::int` }).from(appVms).leftJoin(appRuntime, eq(appRuntime.appId, appVms.appId))
    .where(eq(appVms.appId, appId)).orderBy(asc(appVms.createdAt), asc(appVms.id));
  return { rows: read.map((r) => withHealth(r.v, r.rt)), sampledAt: read[0]?.at ?? null };
}

/** Whether the rows already say what decides about the app: nothing for vmsOf to put right. */
export function agree(rows: VmRow[], app: AppRow): boolean {
  const serving = rows.filter((r) => r.state === 'serving');
  if (serving.some((r) => r.deploymentId !== app.currentDeploymentId)) return false;
  if (app.currentSandboxId && !rows.some((r) => r.deploymentId === app.currentDeploymentId)) return false;
  return !!rows[0]?.perVm || (app.currentSandboxId ? serving.length === 1 && serving[0]!.sandboxId === app.currentSandboxId : !serving.length);
}

/**
 * Whether a control plane that knows an app's one VM only works on this database, or null: it cannot be told. Every one
 * of them holds a connection of this name, all the time (db/client.ts CONTROL_POOL). app_vms and the releases are here
 * and not where apps are written, so one that works on them is seen here, whichever region it is in.
 *
 * It cannot be told behind a transaction pooler, where a backend has the name of whoever used it last, nor where this
 * control plane does not see its own name. No app is given its second VM unless the answer is no.
 */
export async function olderRuns(ex: Tx | typeof db = db, dbUrl?: string): Promise<boolean | null> {
  const client: Partial<typeof import('../db/client')> = await import('../db/client');
  if (client.isTransactionPooler?.(dbUrl ?? client.url ?? '')) return null;
  const [r] = await ex.execute(sql`SELECT bool_or(application_name ~ '^platinum-cp-ctl-[0-9]+$') AS older, bool_or(pid = pg_backend_pid() AND application_name LIKE 'platinum-cp%') AS seen
    FROM pg_stat_activity WHERE datname = current_database()`) as any[];
  return r?.older ? true : r?.seen ? false : null;
}

/** The states a row passes through before it drains, in order. */
const ORDER = ['starting', 'checking', 'ready', 'serving'];

/**
 * The app's rows, `tx` holding its lock. Whoever decides anything on them reads
 * them here. First the VM of the live release, unless the rows decide, and that
 * of a release on its way get the row and the state their release says: another
 * control plane may have booted, checked, switched to or gone back to it and
 * known nothing of the row. Then whatever another release still had serving
 * drains, whether or not the live VM is there: what was replaced never serves again.
 */
export async function vmsOf(tx: Tx, app: AppRow, drainMs = 60_000): Promise<VmRow[]> {
  const live = app.currentDeploymentId;
  let rows = await rowsOf(tx, app.id);
  let perVm = rows[0]?.perVm ?? await perVmOf(tx, app.id);
  // Put live by a control plane that knows no rows (above).
  if (perVm && live && app.currentSandboxId && !rows.some((r) => r.deploymentId === live)) {
    await tx.update(appRuntime).set({ perVm: false }).where(eq(appRuntime.appId, app.id));
    perVm = false;
    rows = await rowsOf(tx, app.id);
  }
  const named = await tx.select({ id: appDeployments.id, sandboxId: appDeployments.sandboxId, status: appDeployments.status, switchingAt: appDeployments.switchingAt }).from(appDeployments).where(and(
    eq(appDeployments.appId, app.id), isNull(appDeployments.vmRetiredAt), isNotNull(appDeployments.sandboxId),
    or(eq(appDeployments.id, live ?? ''), inArray(appDeployments.status, PENDING as string[]))));
  for (const d of named) {
    if (d.id !== live) rows = await follow(tx, rows, app.id, d.id, d.sandboxId!, d.status === 'booting' ? 'starting' : d.switchingAt ? 'ready' : 'checking');
    else if (!perVm && app.currentSandboxId) rows = await follow(tx, rows, app.id, d.id, app.currentSandboxId, 'serving');
  }
  if (!rows.some((r) => r.state === 'serving' && r.deploymentId !== live)) return rows;
  await drain(tx, sql`${appVms.appId} = ${app.id} AND ${appVms.state} = 'serving' AND ${appVms.deploymentId} IS DISTINCT FROM ${live}`, drainMs);
  return rowsOf(tx, app.id);
}

/** Release `d` runs on VM `vm`, which has got at least as far as `state`: have the row say so. */
async function follow(tx: Tx, rows: VmRow[], appId: string, d: string, vm: string, state: 'starting' | 'checking' | 'ready' | 'serving'): Promise<VmRow[]> {
  const first = firstVmId({ id: d });
  // Its own, or the release's first, laid out here and then made there: under the one name (apps/platform.ts).
  const at = rows.find((r) => r.sandboxId === vm) ?? rows.find((r) => r.id === first && r.state === 'starting' && !r.sandboxId);
  if (at?.sandboxId && at.deploymentId === d && (at.state === 'draining' ? state !== 'serving' : ORDER.indexOf(at.state) >= ORDER.indexOf(state))) return rows;
  // Another release's: taken over from it only if that one gave it up, as going back to a VM that still runs does (deploys.ts adoptVm).
  if (at && at.deploymentId !== d) {
    const [had] = await tx.select({ gaveUp: sql<boolean>`${appDeployments.vmRetiredAt} IS NOT NULL` }).from(appDeployments).where(eq(appDeployments.id, at.deploymentId)).limit(1);
    if (had && !had.gaveUp) return rows;
  }
  const now = { appId, deploymentId: d, sandboxId: vm, state, stateAt: sql`now()`, drainUntil: null, restart: null, error: null };
  regrouped.add(tx);
  if (at) await tx.update(appVms).set(now).where(eq(appVms.id, at.id));
  else await tx.insert(appVms).values({ id: rows.some((r) => r.id === first) ? `avm_${ulid()}` : first, ...now });
  return rowsOf(tx, appId);
}

/**
 * Change who decides about the app (above), `tx` holding its lock: from here it
 * is the rows, each with its own health, or the columns again, for the one VM
 * `v` that is left. With it goes what is known of that VM, a restart its owner
 * waits for included. The caller lays out, or drains, the others in the same transaction.
 */
async function rowsDecide(tx: Tx, app: AppRow, yes: boolean, v: VmRow | undefined): Promise<void> {
  regrouped.add(tx);
  // Read again, and held until this is written: a look at the VM writes its health without the app's lock.
  if (yes) {
    if (v) {
      const [rt] = await tx.select(RUNTIME).from(appRuntime).where(eq(appRuntime.appId, app.id)).for('update');
      const known = withHealth(v, rt ?? null);
      await tx.update(appVms).set({ ...Object.fromEntries(RUNTIME_HEALTH.map((k) => [k, known[k]])), detail: known.detail, restart: known.restart }).where(eq(appVms.id, v.id));
    }
    await tx.insert(appRuntime).values({ appId: app.id, perVm: true }).onConflictDoUpdate({ target: appRuntime.appId, set: { perVm: true } });
    return;
  }
  const [row] = v ? await tx.select().from(appVms).where(eq(appVms.id, v.id)).for('update') : [];
  if (row) v = { ...row, perVm: true };
  const known = v ? { ...Object.fromEntries(RUNTIME_HEALTH.map((k) => [k, v[k]])), ...runtimePatch(v, { restart: v.restart, detail: v.detail }) } : {};
  await tx.insert(appRuntime).values({ appId: app.id, ...known }).onConflictDoUpdate({ target: appRuntime.appId, set: { ...known, perVm: false } });
  if (!v?.sandboxId) return;
  // Its row keeps none of it: what a look that is under way concludes would go there, and be lost.
  await tx.update(appVms).set({ health: 'unknown', detail: null, restart: null, checkedAt: null, healthySince: null, unhealthySince: null, restarts: 0, nextRestartAt: null }).where(eq(appVms.id, v.id));
  await onApps(tx).update(apps).set({ currentSandboxId: v.sandboxId }).where(and(eq(apps.id, app.id), eq(apps.currentDeploymentId, v.deploymentId), isNull(apps.deletedAt)));
  await tx.update(appDeployments).set({ sandboxId: v.sandboxId }).where(eq(appDeployments.id, v.deploymentId));
}

/** These rows' VMs get no new requests, and are deleted after `ms`. One that has no VM yet has nothing to finish. */
export async function drain(tx: Tx, which: ReturnType<typeof sql>, ms: number): Promise<void> {
  const went = await tx.update(appVms)
    .set({ state: 'draining', stateAt: sql`now()`, drainUntil: sql`CASE WHEN ${appVms.sandboxId} IS NULL THEN now() ELSE now() + ${`${Math.round(ms)} milliseconds`}::interval END` })
    .where(and(which, ne(appVms.state, 'draining'))).returning({ id: appVms.id });
  if (went.length) regrouped.add(tx);
}

/**
 * Before another VM is made for the live release `d`, those of its own that still drain are taken back: they run, were
 * well when last looked at, and serve again once they pass a check. Rows without a VM make way. False = there was none.
 */
async function takeBack(tx: Tx, d: DeploymentRow, all: VmRow[], want: number): Promise<boolean> {
  const own = all.filter((r) => r.deploymentId === d.id), mine = own.filter((r) => r.state !== 'draining'), empty = mine.filter((r) => !r.sandboxId);
  const lacks = want - (mine.length - empty.length);
  if (lacks < 1 || mine.length === own.length) return false;
  const back = await tx.update(appVms).set({ state: 'checking', stateAt: sql`now()`, drainUntil: null }).where(sql`${appVms.id} IN (
    SELECT v.id FROM app_vms v JOIN sandboxes s ON s.id = v.sandbox_id AND s.state = 'running' AND s.deleted_at IS NULL
     WHERE v.deployment_id = ${d.id} AND v.state = 'draining' AND v.drain_until > now() AND v.healthy_since IS NOT NULL AND v.unhealthy_since IS NULL
     ORDER BY v.created_at, v.id LIMIT ${lacks})`).returning({ id: appVms.id });
  const over = back.length && mine.length + back.length - want;
  if (over > 0) await tx.delete(appVms).where(inArray(appVms.id, empty.slice(-over).map((r) => r.id)));
  return back.length > 0;
}

/**
 * Give up on the VM of row `v`: it is deleted, and a new row takes its place
 * with what recovery the old one had left, and `patch`. False = the row is not
 * as it was read. `tx` holds the app's lock.
 */
export async function replaceVm(tx: Tx, v: VmRow, patch: VmPatch = {}): Promise<boolean> {
  const was = await setVm(v, { state: 'draining', drainUntil: sql`now()` }, tx);
  if (!was) return false;
  regrouped.add(tx);
  // Too many are still to be deleted: layOut says so, and fills the place once they are not.
  if (stuckIn(await rowsOf(tx, v.appId)) >= MAX_STUCK) return true;
  await tx.insert(appVms).values({ id: `avm_${ulid()}`, appId: v.appId, deploymentId: v.deploymentId, restarts: was.restarts, unhealthySince: was.unhealthySince, ...patch });
  return true;
}
const stuckIn = (rows: VmRow[]): number => rows.filter((r) => r.deleteFailures > 0).length;

/**
 * The `n` of a release's VMs that go when its app wants fewer: those that are not healthy, then, one after the other, one
 * on the host that has the most of those left, so that the ones kept are on as many hosts as can be. Of equals the newest.
 */
async function surplus(tx: Tx, rows: VmRow[], n: number): Promise<string[]> {
  const hosts = new Map((await tx.select({ id: sandboxes.id, host: sandboxes.hostId }).from(sandboxes)
    .where(inArray(sandboxes.id, rows.flatMap((r) => r.sandboxId ?? [])))).map((s) => [s.id, s.host]));
  // One without a host shares it with none.
  const hostOf = (r: VmRow) => hosts.get(r.sandboxId ?? '') ?? r.id;
  const bad = (r: VmRow) => (r.state !== 'serving' || r.unhealthySince ? 1 : 0);
  const left = [...rows].reverse(), go: string[] = [];
  while (go.length < n) {
    const beside = (r: VmRow) => left.filter((o) => hostOf(o) === hostOf(r)).length;
    const next = left.reduce((a, b) => ((bad(b) - bad(a) || beside(b) - beside(a)) > 0 ? b : a));
    left.splice(left.indexOf(next), 1);
    go.push(next.id);
  }
  return go;
}

/**
 * As many rows for release `d` as the app wants VMs, `tx` holding its lock.
 * More are added; of too many, `surplus` says which go. Only the live release
 * is given fewer: one on its way gives them up once it is live.
 * The live release's second VM changes who decides (above),
 * and so does being down to one with no other row left; it waits for as long as a
 * control plane that cannot tell still runs. `d` as the caller holds it. Returns
 * the release's rows. `most`: one on its way gets no more than this for now, and
 * gives up the rows over it that have no VM.
 */
export async function layOut(tx: Tx, app: AppRow, d: DeploymentRow, drainMs: number, most = Infinity): Promise<VmRow[]> {
  const all = await vmsOf(tx, app, drainMs);
  let mine = all.filter((r) => r.deploymentId === d.id && r.state !== 'draining');
  let want = Math.min(replicasOf(app, d), most);
  const live = d.id === app.currentDeploymentId;
  if (want > 1 && mine.length < want && !all[0]?.perVm && await olderRuns(tx) !== false) want = Math.max(1, mine.length);
  const now = async () => (await rowsOf(tx, app.id)).filter((r) => r.deploymentId === d.id && r.state !== 'draining');
  if (live && await takeBack(tx, d, all, want)) mine = await now();
  if (mine.length < want) {
    const stuck = stuckIn(all);
    if (stuck >= MAX_STUCK) throw new Refused('quota', `${stuck} VMs this app no longer uses could not be deleted yet`, 'Nothing is wrong with the app. They are being deleted again; contact support if this lasts.');
    if (live && !all[0]?.perVm) await rowsDecide(tx, app, true, mine[0]);
    // The first VM's name makes a VM once: a release that had one has used it.
    const first = !d.sandboxId && !all.some((r) => r.id === firstVmId(d));
    await tx.insert(appVms).values(Array.from({ length: want - mine.length }, (_, i) => (
      { id: i === 0 && first ? firstVmId(d) : `avm_${ulid()}`, appId: app.id, deploymentId: d.id })));
    return now();
  }
  if (!live) {
    const empty = mine.filter((r) => !r.sandboxId), over = empty.slice(Math.max(0, most - (mine.length - empty.length)));
    if (!over.length) return mine;
    await tx.delete(appVms).where(inArray(appVms.id, over.map((r) => r.id)));
    return now();
  }
  if (mine.length > want) {
    const go = await surplus(tx, mine, mine.length - want);
    await drain(tx, sql`${appVms.id} IN (${sql.join(go.map((id) => sql`${id}`), sql`, `)})`, drainMs);
  }
  // Until the others are deleted the columns could not say that they are there.
  const alone = want <= 1 && all.length === want && all.every((r) => r.state === 'serving');
  const handed = alone && (all[0] ? all[0].perVm : await perVmOf(tx, app.id));
  if (handed) await rowsDecide(tx, app, false, all[0]);
  return handed || mine.length > want ? now() : mine;
}

/** The rows of a release other than `d` that gave its VM back without them: a control plane from before this table did it. */
export const orphansOf = (d: string) => sql`${appVms.deploymentId} <> ${d}
  AND NOT EXISTS (SELECT 1 FROM app_deployments o WHERE o.id = ${appVms.deploymentId} AND o.vm_retired_at IS NULL)`;
/** The draining rows the live release `d` deletes: its own and orphans. Any other release deletes its own. */
export const drainsOf = (d: string) => sql`${appVms.state} = 'draining' AND (${appVms.deploymentId} = ${d} OR (${orphansOf(d)}))`;

/**
 * What the VM made for row `v` of release `d`, one of the `of` that it has, is kept apart from: the release's others. It
 * goes to the host with the fewest of them, one with none if that has room (scheduler.ts KEPT APART). Only this release's:
 * another's are deleted once this one serves, and until then would take the free hosts away from it, so that two of its
 * own share one. Those that drain do not count either.
 *
 * Undefined: it goes where any sandbox would, which is to the host that has the image. So does the only VM of a release.
 * And so does one where a host may be there that cannot start it, as one that cannot fetch the image:
 * - of a release on its way, if one since the live release failed as it started its VMs: that one may have met such a
 *   host, and this one would again. Deploying again is then what it was without any of this, until a release is live;
 * - of the live release, in place of a VM that did not come up (worker.ts again marks the row), and at the last of the
 *   `maxTries` a row has.
 */
export async function keptApart(app: AppRow, d: DeploymentRow, v: VmRow, of: number, maxTries: number): Promise<KeepApart | undefined> {
  if (of < 2 || v.health === 'unhealthy' || v.restarts >= maxTries - 1) return undefined;
  if (d.status !== 'live') {
    const [failed] = await db.select({ id: appDeployments.id }).from(appDeployments).where(and(eq(appDeployments.appId, app.id), eq(appDeployments.status, 'failed'),
      gt(appDeployments.seq, app.currentSeq ?? 0), lt(appDeployments.seq, d.seq), sql`${appDeployments.error}->>'code' = 'boot_failed'`)).limit(1);
    if (failed) return undefined;
  }
  return { group: d.id, hosts: sql`SELECT s.host_id FROM app_vms v JOIN sandboxes s ON s.id = v.sandbox_id WHERE v.deployment_id = ${d.id} AND v.state <> 'draining'` };
}

/** Whether the live release has VMs to add, to finish or to delete: work for the deploy worker. */
export async function unsettled(app: AppRow, live: DeploymentRow, rows: VmRow[], maxTries: number): Promise<boolean> {
  const d = live.id;
  if (rows.some((r) => r.state === 'draining' || r.deploymentId !== d)) {
    const [due] = await db.select({ id: appVms.id }).from(appVms).where(and(eq(appVms.appId, app.id),
      sql`((${drainsOf(d)} AND ${appVms.drainUntil} <= now()) OR (${appVms.state} <> 'draining' AND ${orphansOf(d)}))`)).limit(1);
    if (due) return true;
  }
  const mine = rows.filter((r) => r.deploymentId === d && r.state !== 'draining');
  if (app.stoppedAt) return mine.some((r) => r.state !== 'serving');
  // Waiting for its next try, or given up on until its owner acts.
  const waits = (r: VmRow) => !r.sandboxId && (r.restarts >= maxTries || (r.nextRestartAt?.getTime() ?? 0) > Date.now());
  // Down to one, that one serves, and no other is left: the columns are to decide again. So are they for a static site once none is left.
  const want = replicasOf(app, live);
  const hand = want === 0 ? !rows.length && await perVmOf(db, app.id) : want === 1 && rows.length === 1 && !!mine[0]?.perVm && mine[0].state === 'serving';
  if (!hand && mine.length === want && mine.every((r) => r.state === 'serving' || waits(r))) return false;
  return !await pendingRelease(app.id, db);
}

/** Point current_sandbox_id, which control planes from before this table serve, at a VM that serves. `tx` holds the app's lock. */
export async function repoint(tx: Tx, app: AppRow): Promise<void> {
  const serving = (await rowsOf(tx, app.id)).filter((r) => r.state === 'serving' && r.sandboxId && r.deploymentId === app.currentDeploymentId);
  if (!serving.length || serving.some((r) => r.sandboxId === app.currentSandboxId)) return;
  const to = serving.find((r) => !r.unhealthySince) ?? serving[0]!;
  await onApps(tx).update(apps).set({ currentSandboxId: to.sandboxId }).where(and(eq(apps.id, app.id), isNull(apps.deletedAt)));
}

/** Write to a row that is still in the state it was read in, and only `when`. Null = it is not. Health goes with it only where the rows hold it. */
export async function setVm(v: VmRow, patch: VmPatch, ex: Tx | typeof db = db, when?: SQL): Promise<VmRow | null> {
  const moved = patch.state !== undefined && patch.state !== v.state ? { stateAt: sql`now()` } : {};
  const [row] = await ex.update(appVms).set({ ...patch, ...moved })
    .where(and(eq(appVms.id, v.id), eq(appVms.state, v.state), when)).returning();
  if (row && patch.state === 'serving' && ex !== db) regrouped.add(ex as Tx);
  return row ? { ...row, perVm: v.perVm } : null;
}
