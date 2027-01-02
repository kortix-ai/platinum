// Releases as rows: queueing one, cancelling one, and the public shape.
//
// Postgres is the queue. Everything here only writes rows; apps/worker.ts does
// the work, on any control plane, and picks up where a dead one stopped.
import { and, desc, eq, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { GLOBAL_DB_IS_SEPARATE, dbGlobal } from '../db/global';
import { sandboxes, templates } from '../db/schema';
import { canonicalJson, sha256hex } from '../idempotency';
import { appRouteChanged, forgetAppRoute } from '../previewRouteCache';
import { plainRepoUrl } from '../repoUrl';
import { appAuthority, appScheme, appsDomain } from '../appDomain';
import { SERVING } from './domainChecks';
import { uploadExpired } from './siteUpload';
import { maskEnv, sameEnv, sameSource } from './env';
import { withoutPassword } from './imageLogin';
import { waitMs } from './limits';
import { resolveCommit } from './git';
import { holdProject, sharedBy, type ProjectRow, type Shared } from './projects';
import { apps, appAlertEvents, appAlertState, appCustomDomains, appDeployments, appLogTargets, appRuntime, appVms, isSite } from './schema';
import type { AuthCtx } from '../auth';
import { GUEST_AWAIT_CAP } from '../vol/mounts';
import { admitAppVolumes } from './volumes';
import type { AppSource, DeployCommit, DeployError, DeployTrigger, ReleaseConfig } from './schema';
import { ACTIVE, PENDING, endedSteps, newSteps, refreshAppState, restorable, runningStep, type AppRow, type DeploymentRow } from './state';

/** How long a replaced release's VM keeps running, for its open requests and for an instant rollback. */
export const DRAIN_MS = 60_000;

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
/** One writer at a time on an app's releases, across control planes. */
export const lockApp = (tx: Tx, appId: string) => tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`app-deploy:${appId}`}))`);

/**
 * Release `d` as the worker that read it still holds it: its lease not over, in
 * the same status, its VMs not given back since. Read FOR UPDATE it stays so until
 * the transaction ends: a cancel waits, and no other worker takes it.
 */
export const heldAs = (d: DeploymentRow): SQL => and(
  eq(appDeployments.id, d.id), eq(appDeployments.leaseOwner, d.leaseOwner ?? ''), eq(appDeployments.status, d.status),
  sql`${appDeployments.leaseExpiresAt} > clock_timestamp()`,
  // A static release never had one to give back, and says so from the start.
  d.vmRetiredAt === null ? isNull(appDeployments.vmRetiredAt) : undefined)!;

/** Wakes the worker in this process; set by apps/worker.ts (which imports this file). */
let wake: () => void = () => {};
export const onEnqueued = (fn: () => void): void => { wake = fn; };

/** A source without its credentials: what decides what gets built. */
function buildSource(source: AppSource): unknown {
  if (source.kind === 'image') return { kind: 'image', image: source.image };
  if (source.kind !== 'git') return source;
  const { repo, subdir, dockerfile, static_dir } = source;
  // Not named where there is none, so that the key of what was built before stays what it was.
  return { kind: 'git', repo, subdir: subdir ?? null, dockerfile: dockerfile ?? null, ...(static_dir !== undefined ? { static_dir } : {}) };
}
/** What gets built, without the build variables. */
const builtFrom = (source: AppSource, commit: DeployCommit | null) => [buildSource(source), commit?.sha ?? null, source.kind === 'git' && !commit ? source.ref ?? null : null];
/**
 * Two releases with the same key would build the same thing. A secret is in it as it is sealed, so two with another key
 * may still: sameBuild tells. Kept as it always was, for a control plane from before that, which goes by the key alone.
 */
export function buildKeyOf(source: AppSource, commit: DeployCommit | null, buildEnv: DeploymentRow['buildEnv']): string {
  return sha256hex(canonicalJson([...builtFrom(source, commit), buildEnv ?? {}])).slice(0, 32);
}
type Build = Pick<DeploymentRow, 'source' | 'commit' | 'buildEnv'>;
/** Whether two releases would build the same thing, each secret by its value. */
export const sameBuild = (a: Build, b: Build): boolean => sameAs(builtFrom(a.source, a.commit), builtFrom(b.source, b.commit)) && sameEnv(a.buildEnv, b.buildEnv);

/**
 * The app's shape for its next release. Not in the build key: a change of
 * volumes, of the start or health command or of ports boots the template already
 * built, and a release command runs on it. None of one is no field, so a release
 * from before apps had them still equals the app it ran.
 */
export const configOf = (a: AppRow): ReleaseConfig => ({
  port: a.port, health_path: a.healthPath, health_allow_auth: a.healthAllowAuth,
  cpu: a.cpu, ram_mb: a.ramMb, disk_gb: a.diskGb, region: a.region,
  sleep_after_minutes: a.sleepAfterMinutes ?? null,
  ...(a.volumes && Object.keys(a.volumes).length ? { volumes: a.volumes } : {}),
  ...(a.releaseCmd?.length ? { release_cmd: a.releaseCmd } : {}),
  ...(a.startCmd?.length ? { start_cmd: a.startCmd } : {}),
  ...(a.healthCmd?.length ? { health_cmd: a.healthCmd } : {}),
  ...(a.ports && Object.keys(a.ports).length ? { ports: a.ports } : {}),
  ...(a.startTimeoutMinutes ? { start_timeout_minutes: a.startTimeoutMinutes } : {}),
  ...(a.releaseTimeoutMinutes ? { release_timeout_minutes: a.releaseTimeoutMinutes } : {}),
});

/**
 * A release's shape without its sleep policy: what a VM must be rebuilt or
 * booted again for. The policy is set on the live VM in place (apps/monitor.ts),
 * where its traces go and what its address was are no edit of its owner's, and how long a start may take changes
 * nothing that runs: the next release has it. A variable is the same whether the app or its project gave it.
 */
const runShape = (c: ReleaseConfig): Omit<ReleaseConfig, 'sleep_after_minutes' | 'sleep_replaces' | 'traces_to' | 'app_url' | 'project_env' | 'start_timeout_minutes' | 'release_timeout_minutes'> => {
  const { sleep_after_minutes: _sleep, sleep_replaces: _was, traces_to: _ours, app_url: _at, project_env: _from, start_timeout_minutes: _start, release_timeout_minutes: _release, ...shape } = c;
  return shape;
};

/** Equal values as one string: jsonb gives an object back with its keys in another order. */
export const sameAs = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);

/**
 * A release's own shape; one from before it was recorded ran as the app is now,
 * except that it never slept, had no volumes, no command of its own and no second
 * port, and was asked over HTTP: it is older than all of them.
 */
export const releaseConfig = (d: DeploymentRow, a: AppRow): ReleaseConfig => d.config ?? runShape(configOf({ ...a, volumes: {}, releaseCmd: null, startCmd: null, healthPath: a.healthPath ?? '/', healthCmd: null, ports: null }));
/**
 * What a release of this source mounts. A static site has no VM, so nothing: the app's volumes stay in its config,
 * for a rollback to leave the app with them, but no one has to be allowed them, and they need not exist.
 */
export const mountsOf = (source: AppSource, config: Pick<ReleaseConfig, 'volumes'>): ReleaseConfig['volumes'] => (isSite(source) ? undefined : config.volumes);
/** Whether a VM of this release holds a volume. Two of them at once can be worse than none. */
export const hasVolumes = (d: DeploymentRow, a: AppRow): boolean => Object.keys(mountsOf(d.source, releaseConfig(d, a)) ?? {}).length > 0;
/** Everything a release is made from. */
type Made = Pick<DeploymentRow, 'source' | 'envSnapshot' | 'buildEnv'> & { config: ReleaseConfig };
/** The app as it is now, with what its project gives it. */
const madeOfApp = (a: AppRow, shared: Shared): Made => {
  const given = (own: object, all: object) => Object.keys(all).filter((k) => !Object.hasOwn(own, k)).sort();
  const from = { runtime_env: given(a.runtimeEnv, shared.runtimeEnv), build_env: given(a.buildEnv, shared.buildEnv) };
  return {
    source: withoutPassword(a.source), envSnapshot: { ...shared.runtimeEnv, ...a.runtimeEnv }, buildEnv: { ...shared.buildEnv, ...a.buildEnv },
    config: { ...configOf(a), ...(from.runtime_env.length || from.build_env.length ? { project_env: from } : {}) },
  };
};
/**
 * For a rollback to `d`. `own`: all that `d` ran with but those a project gave it, which are never the app's own: the
 * project may have dropped or rotated one since. `gone`: the names of those that no project gives the app now. `d` still
 * runs with them, and the release after it does not.
 */
export const envBackTo = (d: DeploymentRow, a: AppRow, shared: Shared) => {
  const from = d.config?.project_env ?? { runtime_env: [], build_env: [] };
  const own = <V>(env: Record<string, V>, given: string[]) => Object.fromEntries(Object.entries(env).filter(([k]) => !given.includes(k)));
  const gone = (given: string[], now: object) => given.filter((k) => !Object.hasOwn(now, k));
  return {
    own: { runtimeEnv: own(d.envSnapshot ?? a.runtimeEnv, from.runtime_env), buildEnv: own(d.buildEnv ?? a.buildEnv, from.build_env) },
    gone: { runtime_env: gone(from.runtime_env, shared.runtimeEnv), build_env: gone(from.build_env, shared.buildEnv) },
  };
};
/** A release again, as it was made: never an edit saved since (one a failed deploy carried, say). */
const madeOfRelease = (d: DeploymentRow, a: AppRow): Made => {
  // Not that it was itself a rollback: that took effect when it went live.
  const { sleep_replaces: _done, ...config } = releaseConfig(d, a);
  return { source: d.source, envSnapshot: d.envSnapshot ?? a.runtimeEnv, buildEnv: d.buildEnv ?? a.buildEnv, config };
};

/**
 * Whether the app, or what its project shares, says something else than this release was made from. A secret is
 * compared by its value. Not the sleep policy: the live VM is given it in place.
 */
export const editedSince = (d: DeploymentRow, a: AppRow, shared: Shared): boolean => {
  const was = madeOfRelease(d, a), is = madeOfApp(a, shared);
  return !(sameAs(runShape(was.config), runShape(is.config)) && sameSource(was.source, is.source) && sameEnv(was.envSnapshot, is.envSnapshot) && sameEnv(was.buildEnv, is.buildEnv));
};

export class AppGone extends Error { constructor() { super('the app was deleted'); } }
export class PreviewRefused extends Error { constructor(why = 'this app is a preview of a pull request. It follows the pull request and the app it was made from, and cannot be changed by itself') { super(why); } }
export class SourceMoving extends Error { constructor() { super('the app was given another source each time its repository was read; try again'); } }

/** What would be deployed is code that the app does not run, and is not about to. */
export class SourceNotLive extends Error { constructor() { super('the app has another source than the one it runs, or the commit it runs is not known. Its project is deployed without new code: deploy this app by itself'); } }

/** A release that is not to be restored: why, and what to do instead. */
export class RestoreRefused extends Error {
  constructor(why = 'neither its VM nor its image is left') {
    super(`this release has a release command, and ${why}. Built again it could be other code, which the command never ran for. Deploy the app again: that builds it and runs the command.`);
  }
}
/**
 * Whether going back to `d` would have to build it again though it has a release
 * command. A restore does not run the command, and what a tag, a branch or a
 * base image names can have moved since: only what was built then is known to
 * be what the command ran for. Without a command there is nothing to have missed,
 * and a static site's files are never built again: they are there, or it says so.
 * Inside an action, `ex` is its transaction.
 */
export async function mustNotRestore(d: DeploymentRow, a: AppRow, ex: Tx | typeof db = db): Promise<boolean> {
  if (isSite(d.source) || !releaseConfig(d, a).release_cmd?.length) return false;
  if (d.templateId && !d.templateDeletedAt) {
    const [t] = await ex.select({ state: templates.state }).from(templates).where(eq(templates.id, d.templateId)).limit(1);
    if (t?.state === 'ready') return false;
  }
  if (!d.sandboxId || d.vmRetiredAt) return true;
  const [vm] = await ex.select({ state: sandboxes.state, deletedAt: sandboxes.deletedAt }).from(sandboxes).where(eq(sandboxes.id, d.sandboxId)).limit(1);
  return vm?.state !== 'running' || !!vm.deletedAt;
}

/** An image that starts the app once its volumes are mounted, by what its first VM said (worker.ts mayRun). */
export const WAITS_FOR_VOLUMES = sql<boolean>`COALESCE(${templates.guestCaps} ? ${GUEST_AWAIT_CAP}, false)`;
/**
 * Whether the image of `d` would start the app before its volumes are mounted, as those do that were built before
 * images could wait. Whoever asks for such a release again gets it built again. Not so the platform itself, bringing
 * back an app that is down: that image is what it has.
 */
export async function startsEarly(d: DeploymentRow, a: AppRow, ex: Tx | typeof db = db): Promise<boolean> {
  if (!d.templateId || !hasVolumes(d, a)) return false;
  const [t] = await ex.select({ waits: WAITS_FOR_VOLUMES }).from(templates).where(eq(templates.id, d.templateId)).limit(1);
  return t?.waits === false;
}

type QueueOpts = {
  /** Who asks: their key must allow mounting what the release mounts. null: the platform (a push, a recovery). */
  by: AuthCtx | null;
  trigger: DeployTrigger;
  createdBy: string | null;
  commit?: DeployCommit | null;
  /** Another source than the app has saved. */
  source?: AppSource;
  /** Restore this release: its template or its site, its VM when that still runs, and everything it was made from. */
  restore?: DeploymentRow;
  /** Recorded as a rollback to `restore` (a rebuild of the live release restores it without being one). */
  rollbackOf?: string | null;
};

/** One action's hold on an app. */
export type Acting = {
  /** The app as it is, and stays until the action ends. */
  app: AppRow;
  /** What its project gives it, as it is now. */
  shared: Shared;
  tx: Tx;
  /** Every save gives the row another updated_at. */
  save(patch: Partial<typeof apps.$inferInsert>): Promise<AppRow>;
  /** Take an app that never was one back: its row, with no trace of it. */
  unmake(): Promise<void>;
  /** Take the app's custom domains from it, and return them: they are written where its row is. */
  dropDomains(): Promise<string[]>;
  /** Take away the places where the logs of this app alone are sent. Those of all apps of its organization stay. */
  dropLogTargets(): Promise<void>;
  /** The commit a source's branch holds now. The repository is asked with nothing held, and the action begins again. */
  commitOf(source: AppSource): Promise<DeployCommit | null>;
  /**
   * Queue a release of the app as it is now, or with `restore`, of that release
   * again as it was made. It replaces any release still waiting, which is
   * marked superseded: when the one running ends, the newest goes next.
   */
  queue(o: QueueOpts): Promise<DeploymentRow>;
};
class AskRepository extends Error { constructor(readonly orgId: string, readonly source: AppSource) { super('ask the repository first'); } }
const refOf = (s: AppSource): unknown => (s.kind === 'git' ? [s.repo, s.ref ?? null] : null);

/** What was written is done, whatever becomes of this: the worker looks by itself, and the monitor refreshes every app. */
async function afterwards(appId: string): Promise<void> {
  wake();
  await refreshAppState(appId).catch((e) => console.warn(`[apps] state of ${appId}: ${e?.message ?? e}`));
}

/**
 * One action on an app at a time, each decided on the app and its releases as
 * they are then: whichever takes the lock later wins. All of it is written, or
 * none. Nothing in it may call a VM or a repository, or use a connection but
 * `tx`: it writes what is wanted, and what follows is done after it.
 *
 * With the global database elsewhere the app's row commits there just before
 * its releases do here. What is lost between the two, the next edit or a retry
 * puts right: it compares the app with its newest release (shipEdit).
 *
 * A preview follows its pull request, so an action on one is refused, unless whoever asks says that it may be one
 * (`preview`). An action that is written later is refused too, until somebody decides otherwise.
 */
export async function act<T>(appId: string, work: (x: Acting) => Promise<T>, o: { preview?: true; make?: (g: Tx) => Promise<unknown> } = {}): Promise<T> {
  let asked: { ref: unknown; commit: DeployCommit | null } | null = null;
  for (let asks = 0; ; asks++) {
    const wrote: AppRow[] = [];
    try {
      const out = await db.transaction(async (tx) => {
        await lockApp(tx, appId);
        const onApp = async (g: Tx): Promise<T> => {
          await o.make?.(g);
          // Not FOR UPDATE: a release row that names the app is written meanwhile.
          const [app] = await g.select().from(apps).where(and(eq(apps.id, appId), isNull(apps.deletedAt))).for('no key update').limit(1);
          if (!app) throw new AppGone();
          if (app.previewOf && !o.preview) throw new PreviewRefused();
          const x: Acting = {
            app, shared: await sharedBy(g, app.projectId), tx,
            save: async (patch) => {
              if (patch.projectId) await holdProject(g, x.app.orgId, patch.projectId);
              wrote.push(x.app);
              const [row] = await g.update(apps).set({ ...patch, updatedAt: new Date(Math.max(Date.now(), x.app.updatedAt.getTime() + 1)) }).where(eq(apps.id, appId)).returning();
              if (row!.projectId !== x.app.projectId) x.shared = await sharedBy(g, row!.projectId);
              return x.app = row!;
            },
            unmake: async () => { await g.delete(apps).where(eq(apps.id, appId)); },
            dropDomains: async () => (await g.delete(appCustomDomains).where(eq(appCustomDomains.appId, appId)).returning({ hostname: appCustomDomains.hostname })).map((r) => r.hostname),
            dropLogTargets: async () => { await g.delete(appLogTargets).where(eq(appLogTargets.appId, appId)); },
            commitOf: async (source) => {
              if (source.kind !== 'git') return null;
              if (!asked || !sameAs(asked.ref, refOf(source))) throw new AskRepository(app.orgId, source);
              return asked.commit;
            },
            queue: (o) => { wrote.push(x.app); return queue(tx, g, x.app, x.shared, o); },
          };
          return work(x);
        };
        return GLOBAL_DB_IS_SEPARATE ? dbGlobal.transaction(onApp) : onApp(tx);
      });
      if (wrote[0]) {
        // Its address may answer something else now: the next request here asks.
        appRouteChanged(wrote[0]);
        await afterwards(appId);
      }
      return out;
    } catch (e) {
      if (!(e instanceof AskRepository)) throw e;
      if (asks === 3) throw new SourceMoving();
      asked = { ref: refOf(e.source), commit: await resolveCommit(e.orgId, e.source) };
    }
  }
}

/**
 * Make an app and queue its first release (`first`; none for an app with no
 * source yet), both or neither. With the global database elsewhere its row has
 * to be there first; it is taken back only while nothing was released from it.
 */
export async function createApp(row: typeof apps.$inferInsert, first: Pick<QueueOpts, 'by' | 'createdBy'> | null): Promise<DeploymentRow | null> {
  const make = async (g: Tx) => {
    if (row.projectId) await holdProject(g, row.orgId, row.projectId);
    await g.insert(apps).values(row);
  };
  if (!first) { await dbGlobal.transaction(make); return null; }
  const ship = async (x: Acting) => x.queue({ ...first, trigger: 'create', commit: await x.commitOf(x.app.source) });
  if (!GLOBAL_DB_IS_SEPARATE) return act(row.id, ship, { make });
  await dbGlobal.transaction(make);
  try { return await act(row.id, ship); }
  catch (e) {
    await act(row.id, async (x) => { if (!await newestRelease(row.id, x.tx)) await x.unmake(); })
      .catch((left) => console.warn(`[apps] ${row.id} was not made and is left: ${left?.message ?? left}`));
    throw e;
  }
}

/** The app as its owner last wrote it, with no action on it half done; null = deleted. */
export const asItIs = (appId: string): Promise<AppRow | null> =>
  act(appId, async ({ app }) => app, { preview: true }).catch((e) => { if (e instanceof AppGone) return null; throw e; });

/**
 * Whether the VM of release `d` should be up or down now; null when it is not
 * what the app runs any more. Asked just before the VM is, by whatever has
 * waited since it last knew. The moment between is the monitor's to correct.
 */
export const wanted = async (appId: string, d: DeploymentRow): Promise<'up' | 'down' | null> => {
  const app = await asItIs(appId);
  return app?.currentDeploymentId !== d.id ? null : app.stoppedAt ? 'down' : 'up';
};

/** Have the deploy worker look at a live release's VMs (apps/worker.ts tend). */
export async function makeDue(deploymentId: string): Promise<void> {
  await db.update(appDeployments).set({ runAt: sql`now()`, attempts: 0 }).where(and(eq(appDeployments.id, deploymentId), eq(appDeployments.status, 'live')));
  wake();
}

/** The live release `d` again, in VMs of its own. A deploy under way brings its own. */
export const restoreLive = async ({ app, tx, queue }: Acting, d: DeploymentRow, by: AuthCtx | null): Promise<DeploymentRow> =>
  await pendingRelease(app.id, tx) ?? await queue({ by, trigger: 'manual', createdBy: d.createdBy, commit: d.commit, restore: d });
/** Boot release `d` again, its VM lost, if the app should still run it. */
export const rebuild = (appId: string, d: DeploymentRow, by: AuthCtx | null): Promise<DeploymentRow | null> =>
  act(appId, async (x) => (x.app.stoppedAt || x.app.currentDeploymentId !== d.id ? null : restoreLive(x, d, by)), { preview: true });

/** The code that an edited app is deployed with. `kept`: that of the live release, and the app's saved source is not live. */
type Code = { source: AppSource; commit: DeployCommit | null; kept: boolean };
/**
 * The code for a release of the app as it was edited, which is never newer than what was deployed before: an edited variable
 * must not also ship whatever the branch holds now. A saved source that did not go live has a release that tried. That one
 * failed: the same commit again, as the edit can be the repair. It was cancelled: what is live stays, until somebody deploys
 * the source. Null when no release tried it: it was saved while the app was stopped.
 */
export async function codeOf({ app, tx }: Acting): Promise<Code | null> {
  const base = await baseRelease(app, tx);
  if (!base) return null;
  if (sameSource(base.source, app.source)) return { source: app.source, commit: base.commit, kept: false };
  const tried = await lastTry(app, tx);
  if (tried && (tried.status === 'failed' || !app.currentDeploymentId)) return { source: app.source, commit: tried.commit, kept: false };
  return tried?.status === 'cancelled' ? kept(base) : null;
}
const kept = (d: DeploymentRow): Code => ({ source: d.source, commit: d.commit, kept: true });
/** The newest release of the source that the app has saved, if that was not saved after it. */
async function lastTry(app: AppRow, tx: Tx): Promise<DeploymentRow | null> {
  const rows = await tx.select().from(appDeployments).where(eq(appDeployments.appId, app.id)).orderBy(desc(appDeployments.seq)).limit(200);
  for (const d of rows) {
    if (sameSource(d.source, app.source)) return d;
    // These go on with the code that was live and say nothing of what was saved: an edit, and a lost VM brought back.
    if (d.trigger !== 'env' && !(d.restoreOf && !d.rollbackOf)) return null;
  }
  return null;
}

/** A release of the app as it was edited, with this code (codeOf); null = the commit that its source's branch holds now. */
export const queueEdited = async (x: Acting, by: AuthCtx, createdBy: string | null, code: Code | null): Promise<DeploymentRow> =>
  (code ? x.queue({ by, trigger: 'env', createdBy, source: code.source, commit: code.commit }) : x.queue({ by, trigger: 'manual', createdBy, commit: await x.commitOf(x.app.source) }));

/**
 * Whether the app's newest release is this commit with everything the app says now, and is on its way or serving:
 * another would build and boot the same again. One that failed or was cancelled is no reason not to try again.
 */
export async function alreadyShips(x: Acting, commit: DeployCommit): Promise<boolean> {
  const last = await newestRelease(x.app.id, x.tx);
  return last?.commit?.sha === commit.sha && ['live', ...PENDING].includes(last.status) && !editedSince(last, x.app, x.shared);
}

/**
 * Which of these apps, all of one project or of none, say something else than what they run, or are about to: that waits
 * for their next release. Not one that was never deployed: its first has it all.
 */
export async function appsBehind(of: AppRow[], shared: Shared): Promise<Set<string>> {
  if (!of.length) return new Set();
  const live = of.flatMap((a) => a.currentDeploymentId ?? []), byId = new Map(of.map((a) => [a.id, a]));
  const newest = await db.selectDistinctOn([appDeployments.appId]).from(appDeployments)
    .where(and(inArray(appDeployments.appId, of.map((a) => a.id)), or(inArray(appDeployments.status, PENDING as string[]), live.length ? inArray(appDeployments.id, live) : undefined)))
    .orderBy(appDeployments.appId, desc(appDeployments.seq));
  return new Set(newest.flatMap((d) => (editedSince(d, byId.get(d.appId)!, shared) ? [d.appId] : [])));
}
/** Those of project `p`. */
export const behindIn = async (p: ProjectRow): Promise<Set<string>> =>
  appsBehind(await dbGlobal.select().from(apps).where(and(eq(apps.projectId, p.id), isNull(apps.deletedAt))), p);

/**
 * A release of an app of project `id` as it and the project are now, of the code it has; null when what it runs, or is
 * about to, is that already. Nor of one that is stopped, which has it all when it starts, or that was never deployed.
 * No repository is asked: one whose saved source never went live, its release cancelled say, is for its owner to deploy.
 */
export async function catchUp(x: Acting, id: string, by: AuthCtx): Promise<DeploymentRow | null> {
  if (x.app.projectId !== id || x.app.stoppedAt) return null;
  const base = await pendingRelease(x.app.id, x.tx) ?? await liveRelease(x.app, x.tx);
  if (!base || !editedSince(base, x.app, x.shared)) return null;
  if (!sameSource(base.source, x.app.source) || (base.source.kind === 'git' && !base.commit)) throw new SourceNotLive();
  return x.queue({ by, trigger: 'env', createdBy: by.userId ?? null, commit: base.commit });
}

export const isRelease = async (id: string): Promise<boolean> => (await db.select({ id: appDeployments.id }).from(appDeployments).where(eq(appDeployments.id, id))).length > 0;

/**
 * Queue what an edit made of the app, unless its newest release is that already; `d` null = nothing to ship, or not yet.
 * `kept`: the saved source is not live, and was not deployed with this.
 */
export async function shipEdit(x: Acting, by: AuthCtx, moved: boolean): Promise<{ d: DeploymentRow | null; kept: boolean }> {
  const last = await newestRelease(x.app.id, x.tx);
  // An app that never deployed waits for its first deploy; a stopped one for its start.
  if (!last || x.app.stoppedAt) return { d: null, kept: false };
  const live = await liveRelease(x.app, x.tx);
  // While an app runs, a change of its source makes a release. None is there any more: that was long ago, and what its
  // branch holds now is not for an edit to ship. An image or an upload has no such commit.
  const code = moved ? null : await codeOf(x) ?? (live && x.app.source.kind === 'git' ? kept(live) : null);
  // With the saved source left out, or each edit would differ from what runs, also one that changes nothing.
  const edited = editedSince(last, code?.kept ? { ...x.app, source: last.source } : x.app, x.shared);
  return { d: edited ? await queueEdited(x, by, by.userId ?? null, code) : null, kept: !!code?.kept };
}

/** Where the app answers: at the first of its custom domains that serves, else at its own address. */
async function addressOf(g: Pick<Tx, 'select'>, app: AppRow): Promise<string | undefined> {
  if (app.accessMode === 'none') return undefined;   // nobody reaches it, at its own hostname either
  const [own] = await g.select({ hostname: appCustomDomains.hostname }).from(appCustomDomains)
    .where(and(eq(appCustomDomains.appId, app.id), inArray(appCustomDomains.status, SERVING))).orderBy(appCustomDomains.createdAt, appCustomDomains.id).limit(1);
  return own ? `https://${own.hostname}` : appsDomain() ? `${appScheme()}://${appAuthority(app.slug)}` : undefined;
}

/** The number is taken under the app's lock, so two deploys in the same instant get two. */
async function queue(tx: Tx, g: Tx, app: AppRow, shared: Shared, o: QueueOpts): Promise<DeploymentRow> {
  if (o.restore && await mustNotRestore(o.restore, app, tx)) throw new RestoreRefused();
  const made = o.restore ? madeOfRelease(o.restore, app) : madeOfApp(o.source ? { ...app, source: o.source } : app, shared);
  await admitAppVolumes(app.orgId, o.by, mountsOf(made.source, made.config), tx);
  const commit = o.commit ?? null;
  const last = await newestRelease(app.id, tx);
  await supersedeQueued(tx, app.id);
  const adopted = o.restore ? await adoptVm(tx, o.restore.id) : null;
  const early = !!o.restore && !!o.by && !adopted && await startsEarly(o.restore, app, tx);
  if (early && made.config.release_cmd?.length) throw new RestoreRefused('its image was built before an app could wait for its volumes');
  const { app_url: was, ...config } = made.config;
  // The live release booted again is told what it was, and a VM that is taken over knows it. A rollback is told where the app is now.
  const at = isSite(made.source) ? undefined : adopted || (o.restore && !o.rollbackOf) ? was : await addressOf(g, app);
  const siteId = made.source.kind === 'static' ? await siteOf(tx, app.id, made.source.bundle_s3_key, o.restore?.id)
    : isSite(made.source) && !o.restore?.templateDeletedAt ? o.restore?.siteId ?? null : null;
  const [d] = await tx.insert(appDeployments).values({
    id: `dpl_${ulid()}`, appId: app.id, orgId: app.orgId, seq: (last?.seq ?? 0) + 1,
    source: made.source, commit, envSnapshot: made.envSnapshot, buildEnv: made.buildEnv,
    // A rollback brings the release's sleep policy too, as it goes live: what serves until then sleeps
    // and wakes by its own. One from before the policy was always on. Booting the live release again
    // changes nothing about the app: its policy stays what the owner last set, in place.
    config: { ...config, ...(o.restore && o.rollbackOf ? { sleep_after_minutes: config.sleep_after_minutes ?? null, sleep_replaces: app.sleepAfterMinutes } : {}), ...(at ? { app_url: at } : {}) },
    buildKey: buildKeyOf(made.source, commit, made.buildEnv),
    templateId: early ? null : o.restore?.templateId ?? null, sandboxId: adopted, siteId, rollbackOf: o.rollbackOf ?? null, restoreOf: o.restore?.id ?? null,
    status: 'queued', trigger: o.trigger, steps: newSteps(), createdBy: o.createdBy, runAt: sql`now()`,
  }).returning();
  if (adopted) await tx.update(appVms).set({ deploymentId: d!.id, state: 'checking', stateAt: sql`now()`, drainUntil: null }).where(eq(appVms.sandboxId, adopted));
  return d!;
}

/**
 * The site an upload was already unpacked into for this app, `prefer`red from one release: a rollback, a changed
 * setting or a second deploy of the same upload serves it, and reads nothing. Under the app's lock, as is the last
 * release that needs a site giving it back (apps/worker.ts), so a site found here is not being removed.
 */
async function siteOf(tx: Pick<Tx, 'execute'>, appId: string, key: string, prefer?: string): Promise<string | null> {
  const [r] = await tx.execute(sql`SELECT site_id FROM app_deployments
    WHERE app_id = ${appId} AND source->>'bundle_s3_key' = ${key} AND site_id IS NOT NULL AND template_deleted_at IS NULL
    ORDER BY (id = ${prefer ?? ''}) DESC, seq DESC LIMIT 1`) as any[];
  return r?.site_id ?? null;
}
/** Whether a deploy of this source would find nothing to serve: its upload is too old, and the app has no site from it. */
export async function uploadGone(appId: string | null, source: AppSource | undefined, on: Pick<Tx, 'execute'> = db): Promise<boolean> {
  if (source?.kind !== 'static' || !uploadExpired(source.bundle_s3_key)) return false;
  return !appId || await siteOf(on, appId, source.bundle_s3_key) === null;
}

const finish = (d: Pick<DeploymentRow, 'steps'>, as: 'failed' | 'skipped') => ({ steps: endedSteps(d.steps, as), finishedAt: new Date(), attempts: 0 });

async function supersedeQueued(tx: Tx, appId: string): Promise<void> {
  const waiting = await tx.select().from(appDeployments).where(and(eq(appDeployments.appId, appId), eq(appDeployments.status, 'queued')));
  // run_at stays due: the worker gives back whatever the row holds.
  for (const d of waiting) {
    await tx.update(appDeployments).set({ status: 'superseded', ...finish(d, 'skipped'), errorMessage: null, runAt: sql`now()` })
      .where(and(eq(appDeployments.id, d.id), eq(appDeployments.status, 'queued')));
  }
}

/**
 * Take over a replaced release's VM while it still drains, so going back to it
 * boots nothing. The VM changes hands under the release's row lock, guarded on
 * the retire not having started; null = too late, or the VM is not running (it
 * fell asleep): boot one from its template.
 */
async function adoptVm(tx: Tx, deploymentId: string): Promise<string | null> {
  const [d] = await tx.select({ sandboxId: appDeployments.sandboxId }).from(appDeployments).where(and(
    eq(appDeployments.id, deploymentId), eq(appDeployments.status, 'superseded'), isNull(appDeployments.vmRetiredAt),
    sql`${appDeployments.runAt} > now() + interval '2 seconds'`, isNull(appDeployments.leaseOwner),
  )).for('update').limit(1);
  if (!d?.sandboxId) return null;
  // Of several VMs none is taken back: the rest would have to be made anyway. Nor is one whose
  // drain is over: its delete was sent, whether or not that worked.
  const rows = await tx.select({ sandboxId: appVms.sandboxId, drains: sql<boolean>`${appVms.drainUntil} > now() + interval '2 seconds'` })
    .from(appVms).where(eq(appVms.deploymentId, deploymentId)).for('update');
  if (rows.length > 1 || (rows[0] && (rows[0].sandboxId !== d.sandboxId || !rows[0].drains))) return null;
  // Always on until it is live again, as a VM a deploy boots is (platform.ts
  // createVm): asleep before its health check, it would fail the rollback. Not one
  // whose program was asked to end (platform.ts askToEnd): the app is over there.
  const [vm] = await tx.update(sandboxes).set({ autoStopMinutes: 0 })
    .where(and(eq(sandboxes.id, d.sandboxId), eq(sandboxes.state, 'running'), isNull(sandboxes.deletedAt), sql`${sandboxes.metadata}->>'app_asked' IS NULL`)).returning({ id: sandboxes.id });
  if (!vm) return null;
  await tx.update(appDeployments).set({ vmRetiredAt: new Date() }).where(eq(appDeployments.id, deploymentId));
  return vm.id;
}

const cancelledBy = (d: DeploymentRow, message: string): DeployError =>
  ({ code: 'cancelled', step: runningStep(d.steps), message, hint: null });

/** End those of these releases that have not begun to switch, as they are now; the worker then stops the build and deletes what was made. */
async function cancelRows(tx: Tx, which: SQL, message: string): Promise<boolean> {
  const rows = await tx.select().from(appDeployments)
    .where(and(which, inArray(appDeployments.status, PENDING as string[]), isNull(appDeployments.switchingAt))).for('update');
  for (const d of rows) {
    await tx.update(appDeployments).set({ status: 'cancelled', ...finish(d, 'skipped'), error: cancelledBy(d, message), errorMessage: message, runAt: sql`now()` })
      .where(eq(appDeployments.id, d.id));
  }
  return rows.length > 0;
}
/** Stop a release. False = it is switching, or over. */
export async function cancelDeploy(d: Pick<DeploymentRow, 'id' | 'appId'>): Promise<boolean> {
  if (!await db.transaction((tx) => cancelRows(tx, eq(appDeployments.id, d.id), 'cancelled'))) return false;
  await afterwards(d.appId);
  return true;
}
/** Cancel whatever of the app's is queued or running (Stop, a rollback). */
export const cancelPending = ({ app, tx }: Acting, message: string): Promise<boolean> => cancelRows(tx, eq(appDeployments.appId, app.id), message);

/** The app's releases that are queued or running now. */
export async function pendingIds(appId: string, ex: Tx): Promise<string[]> {
  return (await ex.select({ id: appDeployments.id }).from(appDeployments)
    .where(and(eq(appDeployments.appId, appId), inArray(appDeployments.status, PENDING as string[])))).map((d) => d.id);
}
/**
 * Whether this release ended without going live after its release command had
 * been sent, so that what the command changes may be done. By what is written on
 * it, whoever ended it: the run is taken on the row a cancel writes
 * (apps/worker.ts claimReleaseRun), so without the mark no command is ever sent.
 */
const ENDED_EARLY = ['cancelled', 'failed'];
const mayHaveRun = (d: DeploymentRow) => (d.releaseSentAt && ENDED_EARLY.includes(d.status) ? { release_cmd_may_have_run: true } : {});
/** The same of any of these releases. */
export async function commandMayHaveRun(ids: string[]): Promise<boolean> {
  if (!ids.length) return false;
  return (await db.select({ id: appDeployments.id }).from(appDeployments).where(and(
    inArray(appDeployments.id, ids), inArray(appDeployments.status, ENDED_EARLY), isNotNull(appDeployments.releaseSentAt))).limit(1)).length > 0;
}

/**
 * Every release of a deleted app gives up its VM and its template. Run by the
 * delete, and again by the leader's sweep for a delete that died half way, so
 * it must be safe to repeat.
 */
export async function releaseDeletedApp(appId: string): Promise<void> {
  const rows = await db.select().from(appDeployments).where(and(eq(appDeployments.appId, appId),
    sql`(${appDeployments.vmRetiredAt} IS NULL OR ${appDeployments.templateDeletedAt} IS NULL)`));
  for (const d of rows) {
    const pending = (PENDING as string[]).includes(d.status);
    await db.update(appDeployments).set({
      runAt: sql`clock_timestamp()`,
      ...(pending ? { status: 'cancelled', ...finish(d, 'skipped'), error: cancelledBy(d, 'the app was deleted'), errorMessage: 'the app was deleted' } : {}),
      ...(d.status === 'live' ? { status: 'superseded' } : {}),
      // Not only the step it was read at: the worker can have moved it on since, and then it would run on.
    }).where(and(eq(appDeployments.id, d.id), pending ? inArray(appDeployments.status, PENDING as string[]) : eq(appDeployments.status, d.status)));
  }
  // A soft delete fires no cascade.
  for (const t of [appRuntime, appAlertState]) await db.delete(t).where(eq(t.appId, appId));
  await (await import('./alertNotify')).endAlerts(appId);
  wake();
}

/** The release an app runs, with everything it was made from; null before the first. */
export async function liveRelease(a: AppRow, ex: Tx | typeof db = db): Promise<DeploymentRow | null> {
  if (!a.currentDeploymentId) return null;
  const [d] = await ex.select().from(appDeployments).where(eq(appDeployments.id, a.currentDeploymentId)).limit(1);
  return d ?? null;
}
export async function newestRelease(appId: string, ex: Tx | typeof db, only?: SQL): Promise<DeploymentRow | null> {
  const [d] = await ex.select().from(appDeployments).where(and(eq(appDeployments.appId, appId), only)).orderBy(desc(appDeployments.seq)).limit(1);
  return d ?? null;
}
export const pendingRelease = (appId: string, ex: Tx | typeof db) => newestRelease(appId, ex, inArray(appDeployments.status, PENDING as string[]));

/** The app's newest release that is queued or running, else the live one, else its newest. */
const baseRelease = async (a: AppRow, ex: Tx): Promise<DeploymentRow | null> =>
  await pendingRelease(a.id, ex) ?? await liveRelease(a, ex) ?? newestRelease(a.id, ex);

// ── the public shape ──────────────────────────────────────────────────────

/** Strip a source's stored token before returning it (has_token says there is one). */
export function maskSource(source: AppSource): unknown {
  if (source?.kind !== 'git' && source?.kind !== 'image') return source;
  const { token_enc, ...rest } = source;
  if (rest.kind === 'image') return token_enc ? { ...rest, has_token: true } : rest;
  // Only a plain address is accepted (api/apps.ts repoRefusal); no response shows more of any other.
  return { ...rest, repo: plainRepoUrl(rest.repo), has_token: !!token_enc };
}

const iso = (d: Date | null) => d?.toISOString() ?? null;

/** Why a release ended, as it is told: a cancel does not take back a release command that was sent. */
const told = (d: DeploymentRow, message: string): string =>
  d.status === 'cancelled' && d.releaseSentAt ? `${message}; its release command had been sent, and may have run` : message;

/** A failed release from before errors were structured still says what went wrong. */
export function errorOf(d: DeploymentRow): DeployError | null {
  if (d.error) return { ...d.error, message: told(d, d.error.message) };
  return d.status === 'failed' ? { code: 'internal', step: null, message: d.errorMessage ?? 'the deploy failed', hint: null } : null;
}

/** A release's commit without GitHub's number of its repository, which is no part of the API: `source` says which one it is. */
function commitView(c: DeployCommit | null): Omit<DeployCommit, 'repo'> | null {
  if (!c) return null;
  const { repo: _repo, ...shown } = c;
  return shown;
}

export function deploymentView(d: DeploymentRow) {
  return {
    id: d.id, appId: d.appId, orgId: d.orgId, seq: d.seq, status: d.status, source: maskSource(d.source),
    templateId: d.templateId, sandboxId: d.sandboxId, errorMessage: d.errorMessage && told(d, d.errorMessage),
    createdAt: d.createdAt, createdBy: d.createdBy, env_snapshot: maskEnv(d.envSnapshot), project_env: d.config?.project_env ?? null,
    trigger: d.trigger, commit: commitView(d.commit), rollback_of: d.rollbackOf,
    steps: d.steps, error: errorOf(d), ...mayHaveRun(d),
    started_at: iso(d.startedAt), finished_at: iso(d.finishedAt),
    duration_ms: d.startedAt ? (d.finishedAt ?? new Date()).getTime() - d.startedAt.getTime() : null,
    // How long who waits for it does, by the limits it was queued with: as ?wait_for_state=live (waitForEnd).
    wait_ms: waitMs(d.config),
    // One that served can be restored while its template, or its static site, is there.
    can_rollback: d.status === 'superseded' && restorable(d),
  };
}

/** What a mutation that queued a release says about it. */
export const deploymentRef = (d: DeploymentRow) => ({ id: d.id, seq: d.seq, status: d.status, ...mayHaveRun(d) });

/**
 * For ?wait_for_state=live: the release once it ended (or as it is when the wait ran out). Another process may have
 * done the switch, so this one forgets the app's route: who is told it is live and asks again here gets that release.
 */
export async function waitForEnd({ id, config }: Pick<DeploymentRow, 'id' | 'config'>, gone = () => false): Promise<DeploymentRow> {
  const until = Date.now() + waitMs(config);
  for (;;) {
    const [d] = await db.select().from(appDeployments).where(eq(appDeployments.id, id)).limit(1);
    if (!d) throw new AppGone();
    if (!(PENDING as string[]).includes(d.status) || gone() || Date.now() > until) {
      const [a] = await db.select({ id: apps.id, slug: apps.slug }).from(apps).where(eq(apps.id, d.appId)).limit(1);
      if (a) forgetAppRoute(a);
      return { ...d, errorMessage: d.errorMessage && told(d, d.errorMessage) };
    }
    await Bun.sleep(1000);
  }
}

export { ACTIVE };
