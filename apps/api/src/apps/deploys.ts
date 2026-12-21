// Releases as rows: queueing one, cancelling one, and the public shape.
//
// Postgres is the queue. Everything here only writes rows; apps/worker.ts does
// the work, on any control plane, and picks up where a dead one stopped.
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { canonicalJson, sha256hex } from '../idempotency';
import { maskEnv, secretsOf, sourceSecrets } from './env';
import { plainRepoUrl, redact } from './redact';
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

/** A release's source as its app holds it: without the tokens only a release records (schema.ts given_enc). */
export function appSource(source: AppSource): AppSource {
  if (source.kind !== 'git' || !source.given_enc) return source;
  const { given_enc: _, ...rest } = source;
  return rest;
}
/** `source` for a release that runs the image `from` was built into: the tokens of that build are its as well. */
export function withTokensOf(source: AppSource, from: AppSource): AppSource {
  if (source.kind !== 'git' || from.kind !== 'git') return source;
  const all = [...(source.given_enc ?? []), ...(from.token_enc ? [from.token_enc] : []), ...(from.given_enc ?? [])];
  const given = all.filter((t, i) => t.c !== source.token_enc?.c && all.findIndex((u) => u.c === t.c) === i);
  return given.length ? { ...source, given_enc: given } : source;
}

export class AppGone extends Error { constructor() { super('the app was deleted'); } }

/**
 * Queue a release of the app as it is now, or with `restore`, of that release
 * again as it was made. It replaces any release still
 * waiting, which is marked superseded: when the one running ends, the newest
 * goes next. The number is taken under the app's lock, so two deploys in the
 * same instant get two numbers (they used to read the same one, and the loser
 * disappeared after its caller was told 202).
 */
export async function enqueueDeploy(appId: string, o: {
  trigger: DeployTrigger;
  createdBy: string | null;
  commit?: DeployCommit | null;
  /** Restore this release: its template, its VM when that still runs, and everything it was made from. */
  restore?: DeploymentRow;
  /** Recorded as a rollback to `restore` (a rebuild of the live release restores it without being one). */
  rollbackOf?: string | null;
}): Promise<DeploymentRow> {
  const row = await db.transaction(async (tx) => {
    await lockApp(tx, appId);
    // Read under the lock: an edit saved before this call is in this release.
    const [app] = await dbGlobal.select().from(apps).where(and(eq(apps.id, appId), isNull(apps.deletedAt))).limit(1);
    if (!app) throw new AppGone();
    const made = o.restore ? madeOfRelease(o.restore, app) : madeOfApp(app);
    const commit = o.commit ?? null;
    const [last] = await tx.select({ seq: appDeployments.seq }).from(appDeployments)
      .where(eq(appDeployments.appId, appId)).orderBy(desc(appDeployments.seq)).limit(1);
    await supersedeQueued(tx, appId);
    const adopted = o.restore ? await adoptVm(tx, o.restore.id) : null;
    const [d] = await tx.insert(appDeployments).values({
      id: `dpl_${ulid()}`, appId, orgId: app.orgId, seq: (last?.seq ?? 0) + 1,
      source: made.source, commit, envSnapshot: made.envSnapshot, buildEnv: made.buildEnv, config: made.config,
      buildKey: buildKeyOf(made.source, commit, made.buildEnv),
      templateId: o.restore?.templateId ?? null, sandboxId: adopted, rollbackOf: o.rollbackOf ?? null,
      status: 'queued', trigger: o.trigger, steps: newSteps(), createdBy: o.createdBy, runAt: sql`now()`,
    }).returning();
    return d!;
  });
  await refreshAppState(appId);
  wake();
  return row;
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
  const error = cancelledBy(d, message);
  const done = await db.update(appDeployments).set({
    status: 'cancelled', ...finish(d, 'skipped'), error, errorMessage: message, runAt: sql`now()`,
  }).where(and(
    eq(appDeployments.id, d.id), inArray(appDeployments.status, PENDING as string[]), isNull(appDeployments.switchingAt),
  )).returning({ id: appDeployments.id });
  if (!done.length) return false;
  await refreshAppState(d.appId);
  wake();
  return true;
}

/** Cancel whatever of the app's is queued or running (Stop, a rollback). */
export async function cancelPending(appId: string, message: string): Promise<void> {
  const rows = await db.select().from(appDeployments)
    .where(and(eq(appDeployments.appId, appId), inArray(appDeployments.status, PENDING as string[])));
  for (const d of rows) await cancelDeploy(d, message);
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
export async function liveRelease(a: AppRow): Promise<DeploymentRow | null> {
  if (!a.currentDeploymentId) return null;
  const [d] = await db.select().from(appDeployments).where(eq(appDeployments.id, a.currentDeploymentId)).limit(1);
  return d ?? null;
}

/** The app's newest release that is queued or running, else the live one, else its newest. */
export async function baseRelease(a: AppRow): Promise<DeploymentRow | null> {
  const [pending] = await db.select().from(appDeployments)
    .where(and(eq(appDeployments.appId, a.id), inArray(appDeployments.status, PENDING as string[]))).orderBy(desc(appDeployments.seq)).limit(1);
  if (pending) return pending;
  const live = await liveRelease(a);
  if (live) return live;
  const [any] = await db.select().from(appDeployments).where(eq(appDeployments.appId, a.id)).orderBy(desc(appDeployments.seq)).limit(1);
  return any ?? null;
}

// ── the public shape ──────────────────────────────────────────────────────

/** Strip a source's stored tokens, and any credential in its URL, before returning it (has_token says it has a token of its own). */
export function maskSource(source: AppSource): unknown {
  if (source?.kind !== 'git') return source;
  const { token_enc, given_enc: _, ...rest } = source;
  return { ...rest, repo: plainRepoUrl(rest.repo), has_token: !!token_enc };
}

const iso = (d: Date | null) => d?.toISOString() ?? null;

/** What a release or its app printed, as it may be shown: without the secrets of either, whenever it was kept. */
export const withoutSecrets = (text: string, d: DeploymentRow | null, a?: AppRow): string =>
  redact(text, [...secretsOf(d?.buildEnv, d?.envSnapshot, a?.buildEnv, a?.runtimeEnv), ...sourceSecrets(d?.source), ...sourceSecrets(a?.source)]);

/** Why a release ended, for a response. An app just created has only what its release has, so it can be left out. */
export const errorText = (d: DeploymentRow, a?: AppRow): string | null => d.errorMessage && withoutSecrets(d.errorMessage, d, a);

/** A failed release from before errors were structured still says what went wrong. */
function errorOf(d: DeploymentRow, a: AppRow): DeployError | null {
  if (d.error) return { ...d.error, message: withoutSecrets(d.error.message, d, a), hint: d.error.hint && withoutSecrets(d.error.hint, d, a) };
  return d.status === 'failed' ? { code: 'internal', step: null, message: errorText(d, a) ?? 'the deploy failed', hint: null } : null;
}

/** A superseded release can be restored while its template is kept. */
export const canRollBack = (d: DeploymentRow): boolean => d.status === 'superseded' && !!d.templateId && !d.templateDeletedAt;

export function deploymentView(d: DeploymentRow, a: AppRow) {
  return {
    id: d.id, appId: d.appId, orgId: d.orgId, seq: d.seq, status: d.status, source: maskSource(d.source),
    templateId: d.templateId, sandboxId: d.sandboxId, errorMessage: errorText(d, a),
    createdAt: d.createdAt, createdBy: d.createdBy, env_snapshot: maskEnv(d.envSnapshot),
    trigger: d.trigger, commit: d.commit, rollback_of: d.rollbackOf,
    steps: d.steps, error: errorOf(d, a),
    started_at: iso(d.startedAt), finished_at: iso(d.finishedAt),
    duration_ms: d.startedAt ? (d.finishedAt ?? new Date()).getTime() - d.startedAt.getTime() : null,
    can_rollback: canRollBack(d),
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
