// /internal/admin/runners/*: the operator view of Runners across every org
// (runners/admin.ts). Mounted inside adminRoute, behind the admin gate; each
// handler also refuses anyone who is not a platform admin, so a mount
// elsewhere cannot open it.
//
//   GET  /runners/live.json                     health, live VMs, queued jobs, spawn failures
//   GET  /runners/orgs.json?range=1d|7d|30d     usage per org
//   POST /runners/vms/:key/stop      {reason}   stop one runner VM (the controller reaps it)
//   POST /runners/jobs/:orgId/:jobId/resync     re-read one job from GitHub
//   GET  /runners/jobs/:jobId/trace             one job's start trace, queued to first step (runners/trace.ts)
//   GET  /runners/abuse.json                    abuse flags and fork refusals (runners/abuse.ts)
//   POST /runners/abuse/:id/review {resolution} close one flag: confirmed | dismissed
//   GET  /runners/ops.json                      readiness, component health and its measurements (runners/ops/status.ts)
//   GET  /runners/incidents                     every Runners incident, newest first
//   POST /runners/incidents  {title, body, impact?, status?, components?}   open one
//   GET  /runners/incidents/:id                 one incident with its updates
//   PATCH /runners/incidents/:id {body?, status?, title?, impact?, components?}  post an update (resolve with status)
//   POST /runners/maintenance/:task             run one background task now (runners/maintenance.ts)
//   GET  /runners/images.json                   each runner image: what it boots, its versions, pending requests
//   POST /runners/images/rebuild {images?, force?, by?}   ask the leader to rebuild (runners/images/pipeline.ts)
//   POST /runners/images/promote {id}           promote a checked or retired version
//   POST /runners/images/rollback {image}       back to the version live before the current one
//   GET  /runners/cache-storage.json[?org=]     the shared runner cache: every org, or one (runners/sharedcache)
//   PUT  /runners/cache-storage/:orgId/policy {retentionDays}   an org's cache retention
//   DELETE /runners/cache-storage/:orgId/policy                back to the cache's default

import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthCtx } from '../auth';
import { audit } from '../audit';
import { cachedAnalytics } from '../analyticsCache';
import { isRange } from '../runners/insights';
import { RESOLUTIONS, adminAbuse, reviewAbuseFlag } from '../runners/abuse';
import { AdminRunnerError, adminRunnersLive, adminRunnersOrgs, resyncRunnerJob, stopRunnerVm } from '../runners/admin';
import { allIncidents, getIncident, InvalidInput, openIncident, updateIncident } from '../runners/ops/incidents';
import { opsOverview } from '../runners/ops/status';
import { isTask, LEADER_ONLY_TASKS, runOnce, TASKS } from '../runners/maintenance';
import { BUILDABLE } from '../runners/labels';
import { jobTrace } from '../runners/trace';
// Loaded when an image route is called: the pipeline reaches the whole API.
const pipeline = () => import('../runners/images/pipeline');
const imageStore = () => import('../runners/images/store');
import { cacheOverview, cacheState, clearCachePolicy, InvalidRetention, setCachePolicy } from '../runners/sharedcache/policy';

/** orgs.json is a polled aggregate over every org's jobs: one read per range per half minute. */
const ORGS_TTL_MS = 30_000;

const StopBody = z.object({ reason: z.string().trim().min(1).max(300) }).strict();
const ReviewBody = z.object({ resolution: z.enum(RESOLUTIONS) }).strict();
const PolicyBody = z.object({ retentionDays: z.number().int() }).strict();
const RebuildBody = z.object({
  images: z.array(z.enum(BUILDABLE as [string, ...string[]])).max(16).optional(),
  force: z.boolean().optional(),
  // Who asks, for the row's source: `schedule` from the scheduled workflow.
  by: z.string().trim().min(1).max(100).optional(),
}).strict();

const notAdmin = (c: any) => c.get('auth')?.role !== 'admin';
const jsonObject = async (c: any): Promise<Record<string, unknown>> => {
  const b = await c.req.json().catch(() => null);
  return b && typeof b === 'object' && !Array.isArray(b) ? b : {};
};
const denied = (c: any) => c.json({ error: 'admin only' }, 403);

/** A task's result as the audit log keeps it: an error of GitHub's ("GitHub 502: <what it wrote>") is its status alone. */
const withoutGitHubText = (result: unknown): unknown =>
  JSON.parse(JSON.stringify(result ?? null, (_, v) => typeof v === 'string' ? v.replace(/^(GitHub \d+): [^]*$/, '$1') : v));

async function answer(c: any, fn: () => Promise<unknown>) {
  try { return c.json(await fn(), 200); }
  catch (e) {
    if (e instanceof AdminRunnerError) return c.json({ error: e.message, code: e.code }, e.status);
    throw e;
  }
}

export const adminRunnersRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .get('/runners/live.json', async (c) => {
    if (notAdmin(c)) return denied(c);
    c.header('Cache-Control', 'no-store');
    return c.json(await adminRunnersLive());
  })

  .get('/runners/jobs/:jobId/trace', async (c) => {
    if (notAdmin(c)) return denied(c);
    const jobId = c.req.param('jobId');
    if (!/^\d{1,20}$/.test(jobId)) return c.json({ error: 'jobId is a GitHub job id', code: 'bad_request' }, 400);
    c.header('Cache-Control', 'no-store');
    const t = await jobTrace(jobId);
    return t ? c.json(t) : c.json({ error: 'no job or trace with this id', code: 'not_found' }, 404);
  })

  .get('/runners/orgs.json', async (c) => {
    if (notAdmin(c)) return denied(c);
    const range = c.req.query('range') ?? '7d';
    if (!isRange(range)) return c.json({ error: 'range is one of 1d, 7d, 30d', code: 'bad_request' }, 400);
    c.header('Cache-Control', 'no-store');
    return c.json(await cachedAnalytics(`admin:runners:orgs:${range}`, ORGS_TTL_MS, () => adminRunnersOrgs(range)));
  })

  .post('/runners/vms/:key/stop', async (c) => {
    if (notAdmin(c)) return denied(c);
    const key = c.req.param('key');
    const parsed = StopBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      await audit(c, 'admin.runner.vm.stop', { resourceType: 'runner_vm', resourceId: key, status: 'error', metadata: { error: 'bad_request' }, sync: true });
      return c.json({ error: 'reason is required (1-300 characters)', code: 'bad_request' }, 400);
    }
    const res = await answer(c, () => stopRunnerVm(key, parsed.data.reason));
    const body = res.status < 400 ? await res.clone().json() as { orgId?: string; runnerName?: string; jobId?: number | null } : {};
    await audit(c, 'admin.runner.vm.stop', {
      orgId: body.orgId, resourceType: 'runner_vm', resourceId: key, status: res.status < 400 ? 'ok' : 'error',
      metadata: { reason: parsed.data.reason, runner_name: body.runnerName ?? null, job_id: body.jobId ?? null, http_status: res.status },
      sync: true,
    });
    return res;
  })

  .post('/runners/jobs/:orgId/:jobId/resync', async (c) => {
    if (notAdmin(c)) return denied(c);
    const orgId = c.req.param('orgId');
    const jobId = Number(c.req.param('jobId'));
    if (!Number.isSafeInteger(jobId) || jobId <= 0) {
      await audit(c, 'admin.runner.job.resync', { resourceType: 'runner_job', resourceId: c.req.param('jobId'), status: 'error', metadata: { error: 'bad_request' }, sync: true });
      return c.json({ error: 'the job id is a positive integer', code: 'bad_request' }, 400);
    }
    const res = await answer(c, () => resyncRunnerJob(orgId, jobId));
    const body = res.status < 400 ? await res.clone().json() as Record<string, unknown> : {};
    await audit(c, 'admin.runner.job.resync', {
      orgId, resourceType: 'runner_job', resourceId: String(jobId), status: res.status < 400 ? 'ok' : 'error',
      metadata: { before: body.before ?? null, after: body.after ?? null, woke: body.woke ?? null, http_status: res.status },
      sync: true,
    });
    return res;
  })

  .get('/runners/abuse.json', async (c) => {
    if (notAdmin(c)) return denied(c);
    c.header('Cache-Control', 'no-store');
    return c.json(await adminAbuse());
  })

  .post('/runners/abuse/:id/review', async (c) => {
    if (notAdmin(c)) return denied(c);
    const id = c.req.param('id');
    const parsed = ReviewBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      await audit(c, 'admin.runner.abuse.review', { resourceType: 'runner_abuse_flag', resourceId: id, status: 'error', metadata: { error: 'bad_request' }, sync: true });
      return c.json({ error: 'resolution is confirmed or dismissed', code: 'bad_request' }, 400);
    }
    const auth = c.get('auth');
    const row = await reviewAbuseFlag(id, parsed.data.resolution, auth.userId ?? 'admin_token');
    await audit(c, 'admin.runner.abuse.review', {
      orgId: row?.orgId, resourceType: 'runner_abuse_flag', resourceId: id, status: row ? 'ok' : 'error',
      metadata: { resolution: parsed.data.resolution, sandbox_id: row?.sandboxId ?? null, kind: row?.kind ?? null }, sync: true,
    });
    return row ? c.json({ ok: true, id, resolution: parsed.data.resolution }) : c.json({ error: 'no open flag with that id', code: 'not_found' }, 404);
  })
  .get('/runners/ops.json', async (c) => {
    if (notAdmin(c)) return denied(c);
    c.header('Cache-Control', 'no-store');
    return c.json(await opsOverview());
  })

  .get('/runners/incidents', async (c) => {
    if (notAdmin(c)) return denied(c);
    return c.json({ incidents: await allIncidents() });
  })

  .post('/runners/incidents', async (c) => {
    if (notAdmin(c)) return denied(c);
    const body = await jsonObject(c);
    const author = c.get('auth').userId ?? 'admin_token';
    try {
      const i = await openIncident(body, author);
      await audit(c, 'admin.runner.incident.open', { resourceType: 'runner_incident', resourceId: String(i.id), status: 'ok', metadata: { impact: i.impact, components: i.components }, sync: true });
      return c.json(i, 201);
    } catch (e) {
      if (!(e instanceof InvalidInput)) throw e;
      await audit(c, 'admin.runner.incident.open', { resourceType: 'runner_incident', resourceId: null, status: 'error', metadata: { error: e.message }, sync: true });
      return c.json({ error: e.message, code: 'bad_request' }, 400);
    }
  })

  .get('/runners/incidents/:id', async (c) => {
    if (notAdmin(c)) return denied(c);
    const i = await getIncident(Number(c.req.param('id')));
    return i ? c.json(i) : c.json({ error: 'no such incident', code: 'not_found' }, 404);
  })

  .patch('/runners/incidents/:id', async (c) => {
    if (notAdmin(c)) return denied(c);
    const id = c.req.param('id');
    const body = await jsonObject(c);
    const author = c.get('auth').userId ?? 'admin_token';
    try {
      const i = await updateIncident(Number(id), body, author);
      await audit(c, 'admin.runner.incident.update', { resourceType: 'runner_incident', resourceId: id, status: i ? 'ok' : 'error', metadata: { status: i?.status ?? null }, sync: true });
      return i ? c.json(i) : c.json({ error: 'no such incident', code: 'not_found' }, 404);
    } catch (e) {
      if (!(e instanceof InvalidInput)) throw e;
      await audit(c, 'admin.runner.incident.update', { resourceType: 'runner_incident', resourceId: id, status: 'error', metadata: { error: e.message }, sync: true });
      return c.json({ error: e.message, code: 'bad_request' }, 400);
    }
  })

  .post('/runners/maintenance/:task', async (c) => {
    if (notAdmin(c)) return denied(c);
    const task = c.req.param('task');
    if (!isTask(task)) {
      await audit(c, 'admin.runner.maintenance', { resourceType: 'runner_task', resourceId: task, status: 'error', metadata: { error: 'unknown task' }, sync: true });
      return c.json({ error: `unknown task: one of ${Object.keys(TASKS).join(', ')}`, code: 'bad_request' }, 400);
    }
    if (LEADER_ONLY_TASKS.has(task)) {
      return c.json({ error: `${task} runs on the region leader only; ask for a rebuild with POST /internal/admin/runners/images/rebuild`, code: 'leader_only' }, 409);
    }
    const out = await runOnce(task);
    await audit(c, 'admin.runner.maintenance', { resourceType: 'runner_task', resourceId: task, status: 'ok', metadata: { result: withoutGitHubText(out) }, sync: true });
    return c.json({ task, result: out });
  })

  // Runner images (runners/images/pipeline.ts): what each image boots, its
  // versions, and the three operator actions. A rebuild is a request the
  // region leader's task picks up within a minute; builds run nowhere else.
  .get('/runners/images.json', async (c) => {
    if (notAdmin(c)) return denied(c);
    c.header('Cache-Control', 'no-store');
    return c.json(await (await pipeline()).imagesOverview());
  })

  .post('/runners/images/rebuild', async (c) => {
    if (notAdmin(c)) return denied(c);
    const parsed = RebuildBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: `images: some of ${BUILDABLE.join(', ')}; force: a boolean; by: who asks`, code: 'bad_request' }, 400);
    const images = parsed.data.images?.length ? parsed.data.images : BUILDABLE;
    const by = parsed.data.by ?? 'operator';
    const { requestRebuild } = await imageStore();
    for (const image of images) await requestRebuild(image, by, parsed.data.force ?? false);
    await audit(c, 'admin.runner.images.rebuild', { resourceType: 'runner_image', metadata: { images, force: parsed.data.force ?? false, by }, sync: true });
    return c.json({ queued: images, force: parsed.data.force ?? false }, 202);
  })

  .post('/runners/images/promote', async (c) => {
    if (notAdmin(c)) return denied(c);
    const id = Number((await jsonObject(c)).id);
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: 'id: an image version id', code: 'bad_request' }, 400);
    try {
      const row = await (await imageStore()).promote(id);
      await audit(c, 'admin.runner.images.promote', { resourceType: 'runner_image', resourceId: String(id), metadata: { image: row.image, version: row.version, template: row.template }, sync: true });
      return c.json(row);
    } catch (e) {
      if (e instanceof (await imageStore()).ImageError) return c.json({ error: e.message, code: 'conflict' }, 409);
      throw e;
    }
  })

  .post('/runners/images/rollback', async (c) => {
    if (notAdmin(c)) return denied(c);
    const image = String((await jsonObject(c)).image ?? '');
    if (!BUILDABLE.includes(image)) return c.json({ error: `image: one of ${BUILDABLE.join(', ')}`, code: 'bad_request' }, 400);
    try {
      const row = await (await imageStore()).rollback(image, 'rolled back by an operator');
      await audit(c, 'admin.runner.images.rollback', { resourceType: 'runner_image', resourceId: image, metadata: { to: row.version, template: row.template }, sync: true });
      return c.json(row);
    } catch (e) {
      if (e instanceof (await imageStore()).ImageError) return c.json({ error: e.message, code: 'conflict' }, 409);
      throw e;
    }
  })

  .get('/runners/cache-storage.json', async (c) => {
    if (notAdmin(c)) return denied(c);
    c.header('Cache-Control', 'no-store');
    const org = c.req.query('org');
    return c.json(org ? await cacheState(org) : await cacheOverview());
  })

  .put('/runners/cache-storage/:orgId/policy', async (c) => {
    if (notAdmin(c)) return denied(c);
    const orgId = c.req.param('orgId');
    const parsed = PolicyBody.safeParse(await c.req.json().catch(() => ({})));
    try {
      if (!parsed.success) throw new InvalidRetention('retentionDays is a whole number of days');
      const p = await setCachePolicy(orgId, { retentionDays: parsed.data.retentionDays });
      await audit(c, 'admin.runner.cache.policy', { orgId, resourceType: 'runner_cache_policy', resourceId: orgId, status: 'ok', metadata: { retention_days: p.retentionDays }, sync: true });
      return c.json(p);
    } catch (e) {
      if (!(e instanceof InvalidRetention)) throw e;
      await audit(c, 'admin.runner.cache.policy', { orgId, resourceType: 'runner_cache_policy', resourceId: orgId, status: 'error', metadata: { error: e.message }, sync: true });
      return c.json({ error: e.message, code: 'bad_request' }, 400);
    }
  })

  .delete('/runners/cache-storage/:orgId/policy', async (c) => {
    if (notAdmin(c)) return denied(c);
    const orgId = c.req.param('orgId');
    await clearCachePolicy(orgId);
    await audit(c, 'admin.runner.cache.policy', { orgId, resourceType: 'runner_cache_policy', resourceId: orgId, status: 'ok', metadata: { retention_days: null }, sync: true });
    return c.json({ ok: true });
  });
