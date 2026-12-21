// Releases as rows: queueing one, cancelling one, and the public shape.
//
// Postgres is the queue. Everything here only writes rows; apps/worker.ts does
// the work, on any control plane, and picks up where a dead one stopped.
import { and, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { GLOBAL_DB_IS_SEPARATE, dbGlobal } from '../db/global';
import { canonicalJson, sha256hex } from '../idempotency';
import { maskEnv } from './env';
import { resolveCommit } from './git';
import { apps, appDeployments, appRuntime } from './schema';
import type { AppSource, DeployCommit, DeployError, DeployTrigger, ReleaseConfig } from './schema';
import { ACTIVE, PENDING, endedSteps, newSteps, refreshAppState, runningStep, type AppRow, type DeploymentRow } from './state';

/** How long a replaced release's VM keeps running, for its open requests and for an instant rollback. */
export const DRAIN_MS = 60_000;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
/** One writer at a time on an app's releases, across control planes. */
export const lockApp = (tx: Tx, appId: string) => tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`app-deploy:${appId}`}))`);

/** Wakes the worker in this process; set by apps/worker.ts (which imports this file). */
let wake: () => void = () => {};
export const onEnqueued = (fn: () => void): void => { wake = fn; };

/** A source without its credentials: what decides what gets built. */
function buildSource(source: AppSource): unknown {
  if (source.kind !== 'git') return source;
  const { repo, subdir, dockerfile } = source;
  return { kind: 'git', repo, subdir: subdir ?? null, dockerfile: dockerfile ?? null };
}
/** Two releases with the same key would build the same thing. A secret's key is its ciphertext: kept, it is the same. */
export function buildKeyOf(source: AppSource, commit: DeployCommit | null, buildEnv: DeploymentRow['buildEnv']): string {
  const ref = source.kind === 'git' && !commit ? source.ref ?? null : null;
  return sha256hex(canonicalJson([buildSource(source), commit?.sha ?? null, ref, buildEnv ?? {}])).slice(0, 32);
}

export const configOf = (a: AppRow): ReleaseConfig => ({
  port: a.port, health_path: a.healthPath, health_allow_auth: a.healthAllowAuth,
  cpu: a.cpu, ram_mb: a.ramMb, disk_gb: a.diskGb, region: a.region,
});

/** Equal values as one string: jsonb gives an object back with its keys in another order. */
export const sameAs = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);

/** A release's own shape; one from before it was recorded ran as the app is now. */
export const releaseConfig = (d: DeploymentRow, a: AppRow): ReleaseConfig => d.config ?? configOf(a);
/** Everything a release is made from. */
type Made = Pick<DeploymentRow, 'source' | 'envSnapshot' | 'buildEnv'> & { config: ReleaseConfig };
/** The app as it is now. */
const madeOfApp = (a: AppRow): Made => ({ source: a.source, envSnapshot: a.runtimeEnv, buildEnv: a.buildEnv, config: configOf(a) });
/** A release again, as it was made: never an edit saved since (one a failed deploy carried, say). */
const madeOfRelease = (d: DeploymentRow, a: AppRow): Made =>
  ({ source: d.source, envSnapshot: d.envSnapshot ?? a.runtimeEnv, buildEnv: d.buildEnv ?? a.buildEnv, config: releaseConfig(d, a) });

/** Whether the app says something else than this release was made from. A kept secret is the same ciphertext. */
export const editedSince = (d: DeploymentRow, a: AppRow): boolean => !sameAs(madeOfRelease(d, a), madeOfApp(a));

export class AppGone extends Error { constructor() { super('the app was deleted'); } }

type QueueOpts = {
  trigger: DeployTrigger;
  createdBy: string | null;
  commit?: DeployCommit | null;
  /** Restore this release: its template, its VM when that still runs, and everything it was made from. */
  restore?: DeploymentRow;
  /** Recorded as a rollback to `restore` (a rebuild of the live release restores it without being one). */
  rollbackOf?: string | null;
};

/** One action's hold on an app. */
export type Acting = {
  /** The app as it is, and stays until the action ends. */
  app: AppRow;
  tx: Tx;
  save(patch: Partial<typeof apps.$inferInsert>): Promise<AppRow>;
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

/**
 * One action on an app at a time, each decided on the app and its releases as
 * they are then: whichever takes the lock later wins. All of it is written, or
 * none. Nothing in it may call a VM or a repository, or use a connection but
 * `tx`: it writes what is wanted, and what follows is done after it.
 *
 * With the global database elsewhere the app's row commits there just before
 * its releases do here. What is lost between the two, the next edit or a retry
 * puts right: it compares the app with its newest release (shipEdit).
 */
export async function act<T>(appId: string, work: (x: Acting) => Promise<T>): Promise<T> {
  let asked: { ref: unknown; commit: DeployCommit | null } | null = null;
  for (;;) {
    let wrote = false;
    try {
      const out = await db.transaction(async (tx) => {
        await lockApp(tx, appId);
        const onApp = async (g: Tx): Promise<T> => {
          // Not FOR UPDATE: a release row that names the app is written meanwhile.
          const [app] = await g.select().from(apps).where(and(eq(apps.id, appId), isNull(apps.deletedAt))).for('no key update').limit(1);
          if (!app) throw new AppGone();
          const x: Acting = {
            app, tx,
            save: async (patch) => {
              wrote = true;
              const [row] = await g.update(apps).set({ ...patch, updatedAt: new Date() }).where(eq(apps.id, appId)).returning();
              return x.app = row!;
            },
            commitOf: async (source) => {
              if (source.kind !== 'git') return null;
              if (!asked || !sameAs(asked.ref, refOf(source))) throw new AskRepository(app.orgId, source);
              return asked.commit;
            },
            queue: (o) => { wrote = true; return queue(tx, x.app, o); },
          };
          return work(x);
        };
        return GLOBAL_DB_IS_SEPARATE ? dbGlobal.transaction(onApp) : onApp(tx);
      });
      if (wrote) { await refreshAppState(appId); wake(); }
      return out;
    } catch (e) {
      if (!(e instanceof AskRepository)) throw e;
      asked = { ref: refOf(e.source), commit: await resolveCommit(e.orgId, e.source) };
    }
  }
}

/** Queue a release and nothing else. */
export const enqueueDeploy = (appId: string, o: QueueOpts): Promise<DeploymentRow> => act(appId, (x) => x.queue(o));

/**
 * Whether the VM of release `d` should be up or down now; null when it is not
 * what the app runs any more. Asked just before the VM is, by whatever has
 * waited since it last knew. The moment between is the monitor's to correct.
 */
export const wanted = (appId: string, d: DeploymentRow): Promise<'up' | 'down' | null> =>
  act(appId, async ({ app }) => (app.currentDeploymentId !== d.id ? null : app.stoppedAt ? 'down' as const : 'up' as const))
    .catch((e) => { if (e instanceof AppGone) return null; throw e; });

/** Boot release `d` again, its VM lost, if the app should still run it. A deploy under way brings its own VM. */
export const rebuild = (appId: string, d: DeploymentRow): Promise<DeploymentRow | null> => act(appId, async ({ app, tx, queue }) => {
  if (app.stoppedAt || app.currentDeploymentId !== d.id) return null;
  return await pendingRelease(appId, tx) ?? await queue({ trigger: 'manual', createdBy: d.createdBy, commit: d.commit, restore: d });
});

/**
 * A release of the app as it was edited. The same code as before: an edited
 * variable must not also ship whatever the branch holds now. Another source is
 * at its own branch's commit.
 */
export async function queueEdited(x: Acting, createdBy: string | null, moved = false): Promise<DeploymentRow> {
  const base = moved ? null : await baseRelease(x.app, x.tx);
  return base && sameAs(base.source, x.app.source) ? x.queue({ trigger: 'env', createdBy, commit: base.commit })
    : x.queue({ trigger: 'manual', createdBy, commit: await x.commitOf(x.app.source) });
}

/** Queue what an edit made of the app, unless its newest release is that already; null = nothing to ship, or not yet. */
export async function shipEdit(x: Acting, createdBy: string | null, moved: boolean): Promise<DeploymentRow | null> {
  const last = await newestRelease(x.app.id, x.tx);
  // An app that never deployed waits for its first deploy; a stopped one for its start.
  return last && !x.app.stoppedAt && editedSince(last, x.app) ? queueEdited(x, createdBy, moved) : null;
}

/** The number is taken under the app's lock, so two deploys in the same instant get two. */
async function queue(tx: Tx, app: AppRow, o: QueueOpts): Promise<DeploymentRow> {
  const made = o.restore ? madeOfRelease(o.restore, app) : madeOfApp(app);
  const commit = o.commit ?? null;
  const last = await newestRelease(app.id, tx);
  await supersedeQueued(tx, app.id);
  const adopted = o.restore ? await adoptVm(tx, o.restore.id) : null;
  const [d] = await tx.insert(appDeployments).values({
    id: `dpl_${ulid()}`, appId: app.id, orgId: app.orgId, seq: (last?.seq ?? 0) + 1,
    source: made.source, commit, envSnapshot: made.envSnapshot, buildEnv: made.buildEnv, config: made.config,
    buildKey: buildKeyOf(made.source, commit, made.buildEnv),
    templateId: o.restore?.templateId ?? null, sandboxId: adopted, rollbackOf: o.rollbackOf ?? null,
    status: 'queued', trigger: o.trigger, steps: newSteps(), createdBy: o.createdBy, runAt: sql`now()`,
  }).returning();
  return d!;
}

const finish = (d: Pick<DeploymentRow, 'steps'>, as: 'failed' | 'skipped') => ({ steps: endedSteps(d.steps, as), finishedAt: new Date(), attempts: 0 });

async function supersedeQueued(tx: Tx, appId: string): Promise<void> {
  const waiting = await tx.select().from(appDeployments).where(and(eq(appDeployments.appId, appId), eq(appDeployments.status, 'queued')));
  // run_at stays due: the worker gives back whatever the row holds.
  for (const d of waiting) {
    await tx.update(appDeployments).set({ status: 'superseded', ...finish(d, 'skipped'), runAt: sql`now()` })
      .where(and(eq(appDeployments.id, d.id), eq(appDeployments.status, 'queued')));
  }
}

/**
 * Take over a replaced release's VM while it still drains, so going back to it
 * boots nothing. The VM changes hands in one statement, guarded on the retire
 * not having started; null = too late, boot one from its template.
 */
async function adoptVm(tx: Tx, deploymentId: string): Promise<string | null> {
  const [d] = await tx.update(appDeployments).set({ vmRetiredAt: new Date() }).where(and(
    eq(appDeployments.id, deploymentId), eq(appDeployments.status, 'superseded'), isNull(appDeployments.vmRetiredAt),
    sql`${appDeployments.runAt} > now() + interval '2 seconds'`, isNull(appDeployments.leaseOwner),
  )).returning({ sandboxId: appDeployments.sandboxId });
  return d?.sandboxId ?? null;
}

const cancelledBy = (d: DeploymentRow, message: string): DeployError =>
  ({ code: 'cancelled', step: runningStep(d.steps), message, hint: null });

/**
 * Stop a release that has not begun switching. Its row ends here; the worker
 * then stops its build and deletes what it made. False = too late, or over.
 */
export async function cancelDeploy(d: DeploymentRow, message = 'cancelled'): Promise<boolean> {
  if (!await cancelRow(db, d, message)) return false;
  await refreshAppState(d.appId);
  wake();
  return true;
}
async function cancelRow(ex: Tx | typeof db, d: DeploymentRow, message: string): Promise<boolean> {
  const error = cancelledBy(d, message);
  const done = await ex.update(appDeployments).set({
    status: 'cancelled', ...finish(d, 'skipped'), error, errorMessage: message, runAt: sql`now()`,
  }).where(and(
    eq(appDeployments.id, d.id), inArray(appDeployments.status, PENDING as string[]), isNull(appDeployments.switchingAt),
  )).returning({ id: appDeployments.id });
  return done.length > 0;
}

/** Cancel whatever of the app's is queued or running (Stop, a rollback). */
export async function cancelPending({ app, tx }: Acting, message: string): Promise<void> {
  const rows = await tx.select().from(appDeployments)
    .where(and(eq(appDeployments.appId, app.id), inArray(appDeployments.status, PENDING as string[])));
  for (const d of rows) await cancelRow(tx, d, message);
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
    }).where(and(eq(appDeployments.id, d.id), eq(appDeployments.status, d.status)));
  }
  await db.delete(appRuntime).where(eq(appRuntime.appId, appId));
  wake();
}

/** The release an app runs, with everything it was made from; null before the first. */
export async function liveRelease(a: AppRow, ex: Tx | typeof db = db): Promise<DeploymentRow | null> {
  if (!a.currentDeploymentId) return null;
  const [d] = await ex.select().from(appDeployments).where(eq(appDeployments.id, a.currentDeploymentId)).limit(1);
  return d ?? null;
}
async function newestRelease(appId: string, ex: Tx, only?: SQL): Promise<DeploymentRow | null> {
  const [d] = await ex.select().from(appDeployments).where(and(eq(appDeployments.appId, appId), only)).orderBy(desc(appDeployments.seq)).limit(1);
  return d ?? null;
}
const pendingRelease = (appId: string, ex: Tx) => newestRelease(appId, ex, inArray(appDeployments.status, PENDING as string[]));

/** The app's newest release that is queued or running, else the live one, else its newest. */
const baseRelease = async (a: AppRow, ex: Tx): Promise<DeploymentRow | null> =>
  await pendingRelease(a.id, ex) ?? await liveRelease(a, ex) ?? newestRelease(a.id, ex);

// ── the public shape ──────────────────────────────────────────────────────

/** Strip a source's stored token before returning it (has_token says there is one). */
export function maskSource(source: AppSource): unknown {
  if (source?.kind !== 'git') return source;
  const { token_enc, ...rest } = source;
  return { ...rest, has_token: !!token_enc };
}

const iso = (d: Date | null) => d?.toISOString() ?? null;

/** A failed release from before errors were structured still says what went wrong. */
const errorOf = (d: DeploymentRow): DeployError | null => d.error
  ?? (d.status === 'failed' ? { code: 'internal', step: null, message: d.errorMessage ?? 'the deploy failed', hint: null } : null);

export function deploymentView(d: DeploymentRow) {
  return {
    id: d.id, appId: d.appId, orgId: d.orgId, seq: d.seq, status: d.status, source: maskSource(d.source),
    templateId: d.templateId, sandboxId: d.sandboxId, errorMessage: d.errorMessage,
    createdAt: d.createdAt, createdBy: d.createdBy, env_snapshot: maskEnv(d.envSnapshot),
    trigger: d.trigger, commit: d.commit, rollback_of: d.rollbackOf,
    steps: d.steps, error: errorOf(d),
    started_at: iso(d.startedAt), finished_at: iso(d.finishedAt),
    duration_ms: d.startedAt ? (d.finishedAt ?? new Date()).getTime() - d.startedAt.getTime() : null,
    // A superseded release can be restored while its template is kept.
    can_rollback: d.status === 'superseded' && !!d.templateId && !d.templateDeletedAt,
  };
}

/** What a mutation that queued a release says about it. */
export const deploymentRef = (d: DeploymentRow) => ({ id: d.id, seq: d.seq, status: d.status });

/** For ?wait_for_state=live: the release once it ended (or as it is when the wait ran out). */
export async function waitForEnd(id: string, maxMs = 20 * 60_000): Promise<DeploymentRow> {
  const until = Date.now() + maxMs;
  for (;;) {
    const [d] = await db.select().from(appDeployments).where(eq(appDeployments.id, id)).limit(1);
    if (!d) throw new AppGone();
    if (!(PENDING as string[]).includes(d.status) || Date.now() > until) return d;
    await Bun.sleep(1000);
  }
}

export { ACTIVE };
