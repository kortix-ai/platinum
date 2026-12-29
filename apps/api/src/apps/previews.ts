// Previews: an app of its own for each pull request of another app's repository. The app says that it is one
// (apps.preview_of), and app_pull_requests what there is to do for a pull request (schema.ts), which previewPass.ts does.
// Here is what is written down of GitHub's messages, what a preview has of that app, how many there may be, when one is
// to go, and how one is deleted.
//
// Who holds more than one of these takes them in this order: the preview's app lock, its row, the row of the app it is
// of, the admission lock, the pull request's row, a release's row, app_vms. Whoever holds the row of an app asks for
// none of its previews.
import { and, count, eq, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { appAuthority, appScheme } from '../appDomain';
import { auditRaw } from '../audit';
import { appsEnabled } from '../config';
import { isHomeRegion } from '../cpRegion';
import { GLOBAL_DB_IS_SEPARATE, dbGlobal } from '../db/global';
import { withRetry } from '../db/retry';
import { isTransientDbConnectionError } from '../dbErrors';
import { effectiveOrgPool, regionSupply } from '../orgPool';
import { AppGone, PreviewRefused, configOf, newestRelease, type Acting, type Tx } from './deploys';
import type { AppRepo } from './github';
import { previewSlug } from './previewName';
import { deleteApp } from './remove';
import { appDeployments, appPullRequests, apps, gitConnections, type AppPreviews } from './schema';
import { vmSize, type Size } from './size';
import { PENDING, type AppRow, type DeploymentRow } from './state';

const HOUR = 3_600_000;
/** What is called `all…` is of every organization together, the rest of one of them, unless it says otherwise. */
export const PREVIEWS = {
  /** A preview goes when nothing was deployed to it for so long, and sleeps after so many idle minutes at the latest. */
  keepMs: 14 * 24 * HOUR, sleepMinutes: 15,
  /** The most pull requests that have a row. And of one row: the most apps it speaks of, the most JSON in it, and how long it stays after its last message. */
  rows: 1_000, allRows: 20_000, rowApps: 20, rowBytes: 8 * 1024, rowKeepMs: 24 * HOUR,
  /** The most previews that are there, also of one app. And with those that were deleted, which are counted until their rows go. */
  appLive: 10, live: 20, allLive: 500, made: 300, allMade: 10_000,
  /** The most deploys at work. One that has ended still is, until its build and its VM are given back. */
  atWork: 1, allAtWork: 20,
  /** In 24 hours: the most deploys, and how long their builds may have taken when another starts. Each build is ended after `buildMaxMs`. */
  dayDeploys: 100, dayBuildMs: 4 * HOUR, buildMaxMs: HOUR / 2,
  /** How much of the organization's pool (orgPool.ts) its previews may take together, with two VMs each. */
  poolShare: 1 / 2,
};

export type PullRequest = typeof appPullRequests.$inferSelect;
export type Key = Pick<PullRequest, 'repositoryId' | 'number' | 'orgId'>;
/** Who works on a pull request: the token its row was taken with, and its `gen` then. Whoever takes it next has another token, and each message adds 1 to `gen`. */
export type Claim = Key & { token: string; gen: number };

/**
 * Whether this control plane has previews: that of the home region, on the global database. Only there are a preview,
 * its release and its pull request's row written in one transaction.
 */
export const previewsHere = (): boolean => isHomeRegion() && !GLOBAL_DB_IS_SEPARATE;

// ── what GitHub tells ───────────────────────────────────────────────────────

/** What is written of a message, or of a person who asks for a deploy: that there is something to do now. */
export const heard = { gen: sql`${appPullRequests.gen} + 1`, eventAt: sql`now()`, nextAt: sql`now()`, attempts: 0 };
/** What can change whether a pull request has a preview, or of which commit. */
const MOVES = ['opened', 'reopened', 'synchronize', 'closed'];
const isId = (v: unknown): v is number => Number.isSafeInteger(v);

/**
 * Write down a message that GitHub sent the App, before it is answered: GitHub sends none again by itself. Of a pull
 * request it is no more than that one came. It can be late, a second time, or older than the one before, so whoever does
 * the work asks GitHub. A pull request that has a row takes every message, whatever else is so.
 */
export async function previewMessage(event: 'pull_request' | 'installation', p: any): Promise<{ ignored: string } | { rows: number }> {
  const { action, number, changes, pull_request: pr } = p, repo = { repositoryId: p.repository?.id, installationId: p.installation?.id };
  const gone = event === 'installation' && action === 'deleted';
  // An edit counts when the pull request goes to another branch now: `changes` has what there was before.
  const moved = event === 'pull_request' && isId(repo.repositoryId) && isId(number) && (MOVES.includes(action) || (action === 'edited' && !!changes?.base));
  if (!previewsHere() || !isId(repo.installationId) || !(gone || moved)) return { ignored: event };
  // A fork gets no preview, and neither does a branch whose repository GitHub does not name: that one is gone.
  const mayHaveOne = moved && pr?.state === 'open' && pr.head?.repo?.id === repo.repositoryId;
  // Again after a dropped connection, or when two messages wanted the same rows in another order. Twice does no harm.
  return withRetry(async () => {
    const had = await dbGlobal.update(appPullRequests).set(gone ? { ...heard, gone } : heard)
      .where(gone ? eq(appPullRequests.installationId, repo.installationId) : and(eq(appPullRequests.repositoryId, repo.repositoryId), eq(appPullRequests.number, number)))
      .returning({ orgId: appPullRequests.orgId, installationId: appPullRequests.installationId });
    return { rows: had.length + (mayHaveOne ? await newRows(repo, number, had.filter((r) => r.installationId === repo.installationId).map((r) => r.orgId)) : 0) };
  }, { alsoRetry: isTransientDbConnectionError });
}

/**
 * While there is room, a row for each organization that has previews on for the repository through that installation, and
 * is not in `had`. One that names another, as from before the App was installed again, takes this one. Returns how many.
 */
async function newRows(repo: AppRepo, number: number, had: string[]): Promise<number> {
  const on = await dbGlobal.selectDistinct({ orgId: apps.orgId }).from(apps).where(onFor(repo));
  const orgs = on.map((a) => a.orgId).filter((id) => !had.includes(id) && appsEnabled(id));
  return orgs.length ? dbGlobal.transaction((tx) => addRows(tx, repo, number, orgs)) : 0;
}
/** The same for these organizations. */
export async function addRows(tx: Tx, repo: AppRepo, number: number, orgs: string[]): Promise<number> {
  await admission(tx);
  const rows = new Map((await tx.select({ orgId: appPullRequests.orgId, n: count() }).from(appPullRequests).groupBy(appPullRequests.orgId)).map((r) => [r.orgId, r.n]));
  const all = [...rows.values()].reduce((sum, n) => sum + n, 0);
  const room = orgs.filter((id) => (rows.get(id) ?? 0) < PREVIEWS.rows).slice(0, Math.max(0, PREVIEWS.allRows - all));
  if (room.length < orgs.length) console.warn(`[apps] pull request ${number} of repository ${repo.repositoryId}: no room for its row in ${orgs.length - room.length} organization(s)`);
  if (!room.length) return 0;
  await tx.insert(appPullRequests).values(room.map((orgId) => ({ ...repo, number, orgId, eventAt: heard.eventAt, nextAt: heard.nextAt })))
    .onConflictDoUpdate({ target: [appPullRequests.repositoryId, appPullRequests.number, appPullRequests.orgId], set: { ...heard, installationId: repo.installationId, gone: false } });
  return room.length;
}

/** The apps that have previews on for a repository, through that installation. */
export const onFor = (repo: AppRepo): SQL => and(isNull(apps.deletedAt), sql`${apps.previews}->>'on_since' IS NOT NULL`,
  sql`${apps.previews}->'repo'->>'repositoryId' = ${String(repo.repositoryId)}`, sql`${apps.previews}->'repo'->>'installationId' = ${String(repo.installationId)}`)!;

/** One at a time on the whole platform, for what has a limit on the whole platform. Held for milliseconds, until the transaction ends. */
export const admission = (tx: Tx) => tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('app-previews'))`);

/** Write what a pull request's row, which `tx` holds, is to say now. More than a row may hold is not written: it ends the transaction. */
export async function record(tx: Tx, pr: PullRequest, now: Partial<Pick<PullRequest, 'said' | 'saidAt' | 'eventAt' | 'apps' | 'comment'>>): Promise<void> {
  const { said, apps: of, comment } = { ...pr, ...now }, bytes = Buffer.byteLength(JSON.stringify([said, of, comment])), n = Object.keys(of).length;
  if (n > PREVIEWS.rowApps || bytes > PREVIEWS.rowBytes) throw new Error(`the row of pull request ${pr.number} of repository ${pr.repositoryId} would speak of ${n} apps in ${bytes} bytes`);
  await tx.update(appPullRequests).set(now).where(at(pr));
}

/**
 * Delete the rows that no message has come for in a day (PREVIEWS.rowKeepMs): the next one makes another. Never a row
 * that names a preview, which is there or still to be deleted, nor within a day of when that went: its comment is still
 * to say so. Nor one that holds a commit back, while the pull request is open and the app has previews on, or the next
 * message would start it again. Returns how many went.
 */
export async function dropPullRequests(): Promise<number> {
  if (!previewsHere()) return 0;
  // One that somebody has just now is left for the next time: this waits for nobody.
  return (await dbGlobal.execute(sql`
    DELETE FROM app_pull_requests WHERE ctid = ANY (ARRAY(
      SELECT p.ctid FROM app_pull_requests p
       WHERE GREATEST(COALESCE(p.event_at, p.created_at), (p.comment->>'went')::timestamptz) < now() - ${`${PREVIEWS.rowKeepMs} milliseconds`}::interval
         AND NOT jsonb_path_exists(p.apps, '$.*.preview')
         AND (p.gone OR NOT COALESCE((p.said->>'open')::boolean, true) OR NOT EXISTS (
           SELECT 1 FROM jsonb_each(p.apps) e JOIN apps a ON a.id = e.key
            WHERE e.value ? 'held' AND a.deleted_at IS NULL AND a.previews->>'on_since' IS NOT NULL))
         FOR UPDATE OF p SKIP LOCKED)) RETURNING 1`) as any[]).length;
}

// ── what a preview is, and how many there may be ────────────────────────────

/**
 * What a preview has of the app it is of, as that is now. It is given this again at each deploy, and nothing else: of
 * variables only those that were chosen for previews, never the app's own, and no volume, release command or token.
 */
export function given(of: AppRow, number: number) {
  const { previews: on, source } = of;
  if (!on || source.kind !== 'git') throw new Error(`app ${of.id} has no previews`);
  const about = { PT_PREVIEW_PR: { value: String(number) }, PT_PREVIEW_URL: { value: `${appScheme()}://${appAuthority(previewSlug(of, number))}` } };
  return {
    // Which commit is said by each release, so no branch is named here.
    source: { kind: 'git' as const, repo: on.address, connection_id: on.connection_id, subdir: source.subdir, dockerfile: source.dockerfile },
    // One that was chosen under the same name wins, as with PORT.
    runtimeEnv: { ...about, ...on.runtime_env }, buildEnv: { ...about, ...on.build_env },
    port: of.port, healthPath: of.healthPath, healthAllowAuth: of.healthAllowAuth, startCmd: of.startCmd, ports: of.ports,
    cpu: of.cpu, ramMb: of.ramMb, diskGb: of.diskGb, region: of.region, accessMode: of.accessMode, accessSecretEnc: of.accessSecretEnc,
    sleepAfterMinutes: sleepsAfter(of),
    replicas: 1, volumes: {}, releaseCmd: null, autoDeploy: false, autoDeployHold: null,
  };
}

/**
 * App `of` as its preview is made from it: without its other port where the address of that is the name of an app from
 * before "--" was kept free (api/apps.ts). The proxy would send that app's visitors to the preview.
 */
export async function withFreePorts(tx: Pick<Tx, 'select'>, of: AppRow, number: number): Promise<AppRow> {
  const names = Object.keys(of.ports ?? {}).map((name) => `${previewSlug(of, number)}--${name}`);
  const held = names.length > 0 && await tx.select({ id: apps.id }).from(apps).where(and(inArray(sql`lower(${apps.slug})`, names), isNull(apps.deletedAt))).limit(1);
  return held && held[0] ? { ...of, ports: null } : of;
}

/** After how many idle minutes the previews of an app sleep: as soon as it does itself, and none is always on. */
export const sleepsAfter = (of: Pick<AppRow, 'sleepAfterMinutes'>): number => Math.min(of.sleepAfterMinutes || PREVIEWS.sleepMinutes, PREVIEWS.sleepMinutes);

/** The row of a new preview. A column that is added to apps does not compile here until somebody says what a preview has of it. */
export const previewRow = (of: AppRow, pr: Pick<PullRequest, 'repositoryId' | 'number'>, id: string): Required<typeof apps.$inferInsert> => ({
  ...given(of, pr.number),
  id, orgId: of.orgId, slug: previewSlug(of, pr.number), name: null, createdBy: of.previews!.on_by,
  previewOf: of.id, previewRepository: pr.repositoryId, previewNumber: pr.number, previews: null, alerts: {},
  state: 'created', currentDeploymentId: null, currentSandboxId: null, currentSeq: null, stoppedAt: null, createdAt: new Date(), updatedAt: new Date(), deletedAt: null,
});

/**
 * What a preview waits for before it is deployed: a limit (PREVIEWS) of its app, its organization or all of them that is
 * reached, or `old_vm`: a VM it had is still to go.
 */
export type NoRoom = 'app_live' | 'live' | 'all_live' | 'made' | 'all_made' | 'day_deploys' | 'day_builds' | 'pool' | 'old_vm' | 'at_work' | 'all_at_work';
/**
 * What a commit in line can wait for (previewPass.ts): that, its turn, another app that has the name of its preview, or
 * the start of the app it is to be a preview of. And for the organization's money, of which spend.ts has the codes.
 */
export type Waits = NoRoom | 'turn' | 'name_taken' | 'app_stopped';

const SIZE = ['cpu', 'ram_mb', 'disk_gb'] as const;
/** What the previews of an organization may take of its pool, all of them together. */
async function shareOf(orgId: string, ex: Pick<Tx, 'execute'>): Promise<Size> {
  const pool = effectiveOrgPool(orgId, await regionSupply(ex)), share = PREVIEWS.poolShare;
  return { cpu: pool.maxTotalCpu * share, ram_mb: pool.maxTotalRamMb * share, disk_gb: pool.maxTotalDiskGb * share };
}
/** How many previews app `of` can have at once, as large as it is now, while no other app of its organization has any. */
export async function mostAtOnce(of: AppRow): Promise<number> {
  const share = await shareOf(of.orgId, dbGlobal), size = vmSize(configOf(of));
  return Math.min(PREVIEWS.appLive, PREVIEWS.live, ...SIZE.map((f) => Math.floor(share[f] / (2 * size[f]))));
}

/** How long a release has been building. The build of one that was cancelled ended with it. */
function builtMs({ steps, finishedAt }: Pick<DeploymentRow, 'steps' | 'finishedAt'>): number {
  const b = steps.find((s) => s.name === 'build');
  return b?.started_at ? (b.finished_at ? Date.parse(b.finished_at) : finishedAt?.getTime() ?? Date.now()) - Date.parse(b.started_at) : 0;
}

/**
 * What preview `id` of app `of` has to wait for before it is deployed, whether it is there yet or not; null = nothing.
 * Asked in the transaction that queues its release, before it does: no other can start until that one ends, so of two at
 * once the second counts the first. Nothing is counted for this alone: releases and VMs have their rows anyway.
 *
 * Only a deploy waits. A preview that wakes, or is given another VM for one it lost, does not: each counts with two VMs
 * from its first deploy until it is deleted, awake or not, and with more while it has more.
 */
export async function noRoom(tx: Tx, of: AppRow, id: string): Promise<NoRoom | null> {
  await admission(tx);
  // One that was deleted has its row until nothing is left of it.
  const made = await tx.select({
    id: apps.id, of: apps.previewOf, deletedAt: apps.deletedAt, cpu: apps.cpu, ram_mb: apps.ramMb, disk_gb: apps.diskGb,
    vms: sql<number>`(SELECT count(*) FROM app_vms v WHERE v.app_id = apps.id)::int`,
  }).from(apps).where(and(eq(apps.orgId, of.orgId), isNotNull(apps.previewOf)));
  // One that began is kept for a day after its end (worker.ts), whatever became of its preview.
  const { appId, status, config, steps, finishedAt, vmRetiredAt } = appDeployments, today = sql<boolean>`${appDeployments.createdAt} > now() - interval '24 hours'`;
  const releases = !made.length ? [] : await tx.select({ appId, status, config, steps, finishedAt, vmRetiredAt, today }).from(appDeployments)
    .where(and(inArray(appId, made.map((p) => p.id)), or(isNull(vmRetiredAt), today)));

  const others = made.filter((p) => p.id !== id), own = made.find((p) => p.id === id), live = others.filter((p) => !p.deletedAt);
  if (live.filter((p) => p.of === of.id).length >= PREVIEWS.appLive) return 'app_live';
  if (live.length >= PREVIEWS.live) return 'live';
  if (others.length >= PREVIEWS.made) return 'made';

  const day = releases.filter((d) => d.today);
  if (day.length >= PREVIEWS.dayDeploys) return 'day_deploys';
  if (day.reduce((ms, d) => ms + builtMs(d), 0) >= PREVIEWS.dayBuildMs) return 'day_builds';

  // Each takes two VMs, or as many as it has, of the largest size that one of them can have.
  const kept = releases.filter((d) => !d.vmRetiredAt), its = (p?: { id: string }) => kept.filter((d) => d.appId === p?.id);
  const takes = [{ vms: Math.max(2, own?.vms ?? 0), sizes: [configOf(of), ...its(own).map((d) => d.config)] },
    ...others.map((p) => ({ vms: Math.max(!p.deletedAt && its(p).length ? 2 : 0, p.vms), sizes: [p, ...its(p).map((d) => d.config)] }))];
  const share = await shareOf(of.orgId, tx);
  if (SIZE.some((f) => takes.reduce((sum, t) => sum + t.vms * Math.max(...t.sizes.map((s) => vmSize(s ?? {})[f])), 0) > share[f])) return 'pool';

  if ((own?.vms ?? 0) > 1) return 'old_vm';
  if (kept.filter((d) => d.status !== 'live' || made.find((p) => p.id === d.appId)!.deletedAt).length >= PREVIEWS.atWork) return 'at_work';
  // Of every organization. Whatever is at work is due (worker.ts), and few releases are.
  const [every] = await tx.execute(sql`SELECT count(*)::int AS made, count(*) FILTER (WHERE deleted_at IS NULL)::int AS live, (
      SELECT count(*) FROM app_deployments d JOIN apps a ON a.id = d.app_id
       WHERE d.run_at IS NOT NULL AND a.preview_of IS NOT NULL AND d.vm_retired_at IS NULL AND NOT (a.deleted_at IS NULL AND d.status = 'live'))::int AS at_work
    FROM apps WHERE preview_of IS NOT NULL AND id <> ${id}`) as any[];
  return every.live >= PREVIEWS.allLive ? 'all_live' : every.made >= PREVIEWS.allMade ? 'all_made' : every.at_work >= PREVIEWS.allAtWork ? 'all_at_work' : null;
}

// ── when a preview goes, and how ────────────────────────────────────────────

export type NoPreview = 'app_deleted' | 'off' | 'moved' | 'disconnected' | 'uninstalled' | 'closed' | 'fork' | 'other_base' | 'idle';
/** What decides of the app that a preview is of: no variable does. */
export type OfApp = Pick<AppRow, 'id' | 'source' | 'deletedAt'> & { previews: Omit<AppPreviews, 'runtime_env' | 'build_env'> | null };
/**
 * Why app `of` is to have no preview of a pull request, by what is written; null: nothing is against one. The one place
 * that says so. What the code host was not heard to say is no reason: no answer is not a pull request that was closed.
 * No `pr`: why it is to have none at all. `disconnected`: the organization removed the connection. `last`: the newest
 * release of the preview, if there is one.
 */
export function noPreview({ of, pr, disconnected, last }: { of: OfApp; pr?: Pick<PullRequest, 'repositoryId' | 'installationId' | 'gone' | 'said' | 'apps'>; disconnected: boolean; last?: Pick<DeploymentRow, 'status' | 'createdAt'> | null }): NoPreview | null {
  const { previews: on, source } = of, said = pr?.said;
  if (of.deletedAt) return 'app_deleted';
  if (!on?.on_since) return 'off';
  // It builds from something else than when previews were turned on, or they were turned on again for something else.
  if (source.kind !== 'git' || source.repo !== on.address || source.connection_id !== on.connection_id || (pr && pr.repositoryId !== on.repo.repositoryId)) return 'moved';
  if (disconnected) return 'disconnected';
  if (!pr) return null;
  // The one that reaches the repository now is another: a repository has one installation at a time.
  if (pr.gone || pr.installationId !== on.repo.installationId) return 'uninstalled';
  if (said && !said.open) return 'closed';
  if (said?.fork) return 'fork';
  if (said && said.base !== (source.ref || said.default_branch)) return 'other_base';
  // One that waits for a deploy somebody asked for is not idle.
  if (last && !(PENDING as string[]).includes(last.status) && !pr.apps[of.id]?.asked && last.createdAt.getTime() < Date.now() - PREVIEWS.keepMs) return 'idle';
  return null;
}

export const at = (k: Key) => and(eq(appPullRequests.repositoryId, k.repositoryId), eq(appPullRequests.number, k.number), eq(appPullRequests.orgId, k.orgId));
/** A pull request's row, held until the transaction ends. */
export const rowOf = async (tx: Tx, k: Key): Promise<PullRequest | undefined> => (await tx.select().from(appPullRequests).where(at(k)).for('update'))[0];
/** The same for whoever has claimed it; undefined when a message came since, or somebody else has taken it. */
export async function claimed(tx: Tx, claim: Claim): Promise<PullRequest | undefined> {
  const pr = await rowOf(tx, claim);
  return pr?.leaseToken === claim.token && pr.gen === claim.gen ? pr : undefined;
}
/** Whether the organization removed the connection that app `of` has previews through. */
export async function disconnected(tx: Pick<Tx, 'select'>, of: AppRow): Promise<boolean> {
  if (!of.previews) return false;
  const [c] = await tx.select({ deletedAt: gitConnections.deletedAt }).from(gitConnections).where(eq(gitConnections.id, of.previews.connection_id));
  return !!c?.deletedAt;
}

/** The pull request's row names no preview of app `of` any more. `held`: a commit that is not started again by itself. */
async function forget(tx: Tx, pr: PullRequest, of: string, held?: string): Promise<void> {
  const { [of]: _, ...rest } = pr.apps;
  await tx.update(appPullRequests).set({
    apps: held ? { ...rest, [of]: { held } } : rest, ...(pr.comment && { comment: { ...pr.comment, went: new Date().toISOString() } }),
  }).where(at(pr));
}

/** `first` is done in the delete's own transaction, before anything else is written: what it throws ends the delete. */
function remove(id: string, first: (x: Acting) => Promise<void>): Promise<string[]> {
  if (!previewsHere()) throw new PreviewRefused('this app is a preview of a pull request and runs in another region: delete it through the API of that region');
  return deleteApp(id, first);
}

/** A person deletes a preview: it goes whatever is written of it, and its commit is held, so that nothing brings it back but another commit or a person. */
export const deletePreview = (id: string): Promise<string[]> => remove(id, async ({ app, tx }) => {
  const pr = await rowOf(tx, { repositoryId: app.previewRepository!, number: app.previewNumber!, orgId: app.orgId });
  // A row that names another preview says nothing of this one.
  if (pr && (pr.apps[app.previewOf!]?.preview ?? id) === id) await forget(tx, pr, app.previewOf!, pr.said?.sha);
});

/** Ends a delete with nothing done. */
class Stays extends Error {}

/**
 * Delete preview `id` when no person asked for it, for whoever holds `claim`. Asked in the delete's own transaction,
 * before anything is written: is the pull request still theirs to act on, is `id` the preview that its row names, and is
 * there a reason (noPreview). One no, and nothing is done. Answers whether the preview is gone.
 */
export async function dropPreview(id: string, claim: Claim): Promise<boolean> {
  let why = null as NoPreview | null;
  try {
    await remove(id, async (x) => {
      const { of, pr } = await held(x, claim), last = await newestRelease(id, x.tx);
      why = noPreview({ of, pr, disconnected: await disconnected(x.tx, of), last });
      if (!why) throw new Stays('there is no reason any more');
      // The commit that nobody added to, and not one that was pushed just now.
      await forget(x.tx, pr, of.id, why === 'idle' ? last?.commit?.sha : undefined);
    });
  } catch (e) {
    if (e instanceof AppGone) return true;
    if (!(e instanceof Stays)) throw e;
    console.warn(`[apps] preview ${id} of pull request ${claim.number} stays: ${e.message}`);
    return false;
  }
  console.log(`[apps] preview ${id} of pull request ${claim.number} is gone: ${why}`);
  void auditRaw({ orgId: claim.orgId, action: 'app.preview_delete', resourceType: 'app', resourceId: id, actorType: 'system', status: 'ok', metadata: { why, pull_request: claim.number } });
  return true;
}

/**
 * Delete the rows of deleted previews of which nothing is left: neither a release, the last of which goes a day after it
 * ended, with its image and its VMs gone (worker.ts), nor a VM. Until then they count (noRoom). Returns how many went.
 */
export async function erasePreviews(): Promise<number> {
  if (!previewsHere()) return 0;
  return (await dbGlobal.execute(sql`
    DELETE FROM apps a WHERE a.preview_of IS NOT NULL AND a.deleted_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM app_deployments d WHERE d.app_id = a.id) AND NOT EXISTS (SELECT 1 FROM app_vms v WHERE v.app_id = a.id)
    RETURNING 1`) as any[]).length;
}

/** The app that preview `app` is of, and its pull request's row, both held: if the claim still counts, and all three belong together. */
async function held({ app, tx }: Acting, claim: Claim): Promise<{ of: AppRow; pr: PullRequest }> {
  if (!app.previewOf) throw new Stays('it is no preview');
  // An edit of that app waits until this is done.
  const [of] = await tx.select().from(apps).where(eq(apps.id, app.previewOf)).for('share'), pr = await claimed(tx, claim);
  if (!pr) throw new Stays('the pull request changed, or somebody else works on it');
  const itsOwn = app.orgId === pr.orgId && app.previewRepository === pr.repositoryId && app.previewNumber === pr.number;
  if (!itsOwn || of?.orgId !== app.orgId || pr.apps[of.id]?.preview !== app.id) throw new Stays('the pull request does not name it');
  return { of, pr };
}
