// GET /v1/apps/:id/previews: the previews that an app has of its pull requests (apps/previews.ts), what waits to be one
// and for what, and what a preview is given, costs and is held to. The latter also of an app that has none turned on:
// that is what its owner decides by. And POST /v1/apps/:id/previews/:number/deploy, for what does not come by itself.
import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { audit } from '../audit';
import { seesValues } from '../appScope';
import type { AuthCtx } from '../auth';
import { quotedPrices } from '../billingFinalize';
import { meterCpuMicros, meterCpuSecs, meterRamGibSecs, meterRamMicros, meterStorageGibSecs, meterStorageMicros } from '../billingMeter';
import { K } from '../config';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { meterPrice } from '../meterCharge';
import { plainRepoUrl } from '../repoUrl';
import { configOf, deploymentView } from '../apps/deploys';
import { maskEnv } from '../apps/env';
import { deployByHand } from '../apps/previewPass';
import { PREVIEWS, disconnected, mostAtOnce, noPreview, previewsHere, sleepsAfter, type NoPreview, type Waits } from '../apps/previews';
import { appDeployments, appPullRequests, apps, type PullRequestApp } from '../apps/schema';
import { vmSize } from '../apps/size';
import type { SpendCode } from '../apps/spend';
import type { AppRow } from '../apps/state';
import { gate, loadApp, refusals, viewsOf } from './apps';

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
/** The most pull requests in one answer. An organization has rows for more (PREVIEWS.rows). */
const LIST_MAX = 200;

/**
 * What a commit waits for, in words. The members of the organization read this, so it says which limit it is. The
 * comment on the pull request, which everybody can read, does not (apps/previewComment.ts).
 */
const WAITS: Record<Waits | SpendCode, string> = {
  turn: 'It is in line: what came before it starts first.',
  at_work: 'An organization has one preview deployed at a time, and one is being deployed now.',
  all_at_work: 'The platform is deploying as many previews as it does at a time.',
  old_vm: 'A VM of its last deploy has still to end.',
  app_live: `The app has ${PREVIEWS.appLive} previews, which is the most it can have.`,
  live: `The organization has ${PREVIEWS.live} previews, which is the most it can have.`,
  all_live: 'The platform has as many previews as it can have.',
  made: `With those deleted in the last day or so the organization has ${PREVIEWS.made} previews, which is the most it can have.`,
  all_made: 'With those deleted in the last day or so the platform has as many previews as it can have.',
  pool: 'The previews of an organization can take half of its pool, each with two VMs, and there is no room for one more of this size.',
  day_deploys: `Previews of the organization were deployed ${PREVIEWS.dayDeploys} times in the last 24 hours, which is the most they can be.`,
  day_builds: `Builds of the organization's previews took ${PREVIEWS.dayBuildMs / HOUR} hours in the last 24, which is the most they can take.`,
  name_taken: 'Another app has the name that its preview is to have.',
  app_stopped: 'The app is stopped. Its previews are deployed again once it is started.',
  insufficient_credits: 'The organization has no credits left.',
  usage_limit_exceeded: 'The organization has reached its usage limit.',
  user_usage_limit_exceeded: 'Whoever turned previews on has reached their own usage limit.',
  organization_suspended: 'The organization is suspended.',
  organization_deleted: 'The organization was deleted.',
};
/** For a code that this control plane does not know: another version wrote it. */
const LATER = 'It cannot be deployed yet.';

/** What a preview of this app costs now, by what the meters charge a VM of its size and a build (billingMeter.ts, buildMetering.ts). */
function estimateOf(app: AppRow) {
  const size = vmSize(configOf(app)), of = { cpu: size.cpu, ramMb: size.ram_mb, diskGb: size.disk_gb }, p = quotedPrices(), usd = (micros: number) => micros / 1_000_000;
  const disk = (secs: number) => meterStorageMicros(meterStorageGibSecs(secs, of), p);
  return {
    ...size,
    running_usd_per_hour: usd(meterCpuMicros(meterCpuSecs(3600, of), p) + meterRamMicros(meterRamGibSecs(3600, of), p) + disk(3600)),
    asleep_usd_per_day: usd(disk(24 * 3600)),
    build_usd_per_minute: usd(meterPrice(K.BUILD_MINUTE_PRICE)),
    note: "An estimate at today's prices, for a VM of this size. A draft pull request has a preview too, every push builds, and a build that is cancelled is charged for the time it ran. Traffic to the internet is charged besides. There is no monthly maximum.",
  };
}

/** What the previews of this app are held to, a day's together with those of the organization's other apps. */
const limitsOf = async (app: AppRow) => ({
  at_once: await mostAtOnce(app), organization_at_once: PREVIEWS.live,
  deploys_per_day: PREVIEWS.dayDeploys, build_minutes_per_day: PREVIEWS.dayBuildMs / MINUTE, minutes_per_build: PREVIEWS.buildMaxMs / MINUTE,
  sleep_after_minutes: sleepsAfter(app), keep_days: PREVIEWS.keepMs / DAY,
});

/**
 * The pull requests that have a preview, then those whose commit waits for one, in the order in which they start, and
 * then those whose commit is held back. `on`: the app has previews now. If not nothing waits, and what is there is on its
 * way out. `only`: this one alone, whatever is written of it.
 */
async function pullRequestsOf(app: AppRow, to: AuthCtx, on: boolean, only?: number) {
  if (!app.previews) return { total: 0, pull_requests: [] };
  const { repositoryId, number, orgId, said, eventAt } = appPullRequests, its = sql<PullRequestApp | null>`${appPullRequests.apps}->${app.id}::text`;
  const rows = await dbGlobal.select({ number, said, eventAt, its, preview: apps, total: sql<number>`(count(*) OVER ())::int` }).from(appPullRequests)
    .leftJoin(apps, and(eq(apps.previewOf, app.id), eq(apps.previewRepository, repositoryId), eq(apps.previewNumber, number), isNull(apps.deletedAt)))
    // One that is closed has nothing to wait for, whatever is still written of it.
    .where(and(eq(repositoryId, app.previews.repo.repositoryId), eq(orgId, app.orgId), only ? eq(number, only)
      : or(isNotNull(apps.id), on ? sql`${its} ?| '{waits,held}' AND COALESCE((${said}->>'open')::boolean, true)` : undefined)))
    .orderBy(sql`${apps.id} IS NULL`, sql`CASE WHEN ${apps.id} IS NULL AND ${its} ? 'waits' THEN ${eventAt} END`, desc(eventAt), number)
    .limit(LIST_MAX);

  const there = rows.flatMap((r) => r.preview ?? []), live = there.flatMap((p) => p.currentDeploymentId ?? []);
  const [views, newest, serves] = !there.length ? [[], [], []] : await Promise.all([
    viewsOf(there, to),
    db.selectDistinctOn([appDeployments.appId]).from(appDeployments).where(inArray(appDeployments.appId, there.map((p) => p.id))).orderBy(appDeployments.appId, desc(appDeployments.seq)),
    live.length ? db.select({ appId: appDeployments.appId, commit: appDeployments.commit }).from(appDeployments).where(inArray(appDeployments.id, live)) : [],
  ]);
  const values = seesValues(to, app.id), page = plainRepoUrl(app.previews.address).replace(/(\.git)?\/*$/i, '');
  return {
    total: rows[0]?.total ?? 0,
    pull_requests: rows.map(({ number, said, eventAt, its, preview: p }) => {
      const view = views.find((v) => v.id === p?.id), d = newest.find((d) => d.appId === p?.id), code = on ? its?.waits : undefined;
      return {
        number, url: `${page}/pull/${number}`, title: said?.title ?? null, author: said?.author ?? null, branch: said?.branch ?? null, sha: said?.sha ?? null,
        updated_at: eventAt?.toISOString() ?? null,
        preview: view ? {
          id: view.id, slug: view.slug, url: view.url, port_urls: view.port_urls, state: view.state, health: view.health,
          live_sha: serves.find((s) => s.appId === view.id)?.commit?.sha ?? null, deployment: d ? deploymentView(d, values) : null,
        } : null,
        // Its row goes then, if it names no preview (apps/previews.ts dropPullRequests).
        waits: code ? { code, message: WAITS[code as Waits] ?? LATER, until: !p && eventAt ? new Date(eventAt.getTime() + PREVIEWS.rowKeepMs).toISOString() : null } : null,
        held: !!its?.held,
      };
    }),
  };
}

/** Which variables of the app's own its previews are not given, by name. */
const missing = (own: object, chosen: object = {}): string[] => Object.keys(own).filter((k) => !Object.hasOwn(chosen, k)).sort();

export const NOT_HERE = { error: 'pull request previews are not available in this region yet', code: 'region_unsupported' };

export async function appPreviews(c: any): Promise<Response> {
  const g = gate(c); if (g) return g;
  const { app, auth } = await loadApp(c);
  if (!app) return c.json({ error: 'app not found' }, 404);
  if (!previewsHere()) return c.json(NOT_HERE, 409);
  const values = seesValues(auth, app.id);
  const why = noPreview({ of: app, disconnected: await disconnected(db, app) }), { runtime_env, build_env } = app.previews ?? {};
  return c.json({
    enabled: !why, paused_by: why === 'off' ? null : why,
    runtime_env: maskEnv(runtime_env, values), build_env: maskEnv(build_env, values),
    missing: { runtime_env: missing(app.runtimeEnv, runtime_env), build_env: missing(app.buildEnv, build_env) },
    estimate: estimateOf(app), limits: await limitsOf(app),
    ...await pullRequestsOf(app, auth, !why),
  });
}

/** Why a pull request is not deployed though somebody asks for it. The rest cannot be, right after GitHub was asked. */
const REFUSED: Record<Exclude<NoPreview, 'app_deleted' | 'uninstalled' | 'idle'> | 'rows', string> = {
  off: 'previews are not turned on for this app',
  moved: 'the app is built from another repository, or through another connection, than when its previews were turned on',
  disconnected: 'the connection that its previews were turned on for was removed',
  closed: 'the pull request is closed',
  fork: 'the pull request comes from a fork, and those get no preview',
  other_base: 'the pull request goes into another branch than the one that the app is built from',
  rows: 'there are as many pull requests with a preview, or waiting for one, as there can be',
};

/** Deploy the newest commit of a pull request, whatever became of it. It gets in line, and waits as any other does. */
export const deployPreview = (c: any): Promise<Response> => refusals(c, async () => {
  const g = gate(c); if (g) return g;
  const { app, auth } = await loadApp(c), n = c.req.param('number'), number = /^\d+$/.test(n) ? Number(n) : 0;
  if (!app) return c.json({ error: 'app not found' }, 404);
  if (!previewsHere()) return c.json(NOT_HERE, 409);
  // No column holds a greater one.
  const why = number > 0 && number < 2 ** 31 ? await deployByHand(app, number) : 'not_found';
  if (why === 'not_found') return c.json({ error: 'the GitHub App has no access to the repository, or there is no pull request of that number', code: 'pull_request_not_found' }, 404);
  if (why) return c.json({ error: REFUSED[why as keyof typeof REFUSED] ?? LATER, code: 'no_preview', reason: why }, 409);
  await audit(c, 'app.preview_deploy', { resourceType: 'app', resourceId: app.id, metadata: { pull_request: number }, sync: true });
  return c.json((await pullRequestsOf(app, auth, true, number)).pull_requests[0], 202);
});
