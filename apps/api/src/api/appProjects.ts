// /v1/apps/projects: the projects an organization groups its apps in (apps/projects.ts). Mounted ahead of
// /v1/apps, whose /:id would take the word for an app's id. Under it on purpose: a project then has the
// access rules of apps, with the same grant, scopes and spend gate.
import { Hono } from 'hono';
import { z } from 'zod';
import { act, behindIn, catchUp, deploymentRef, isRelease } from '../apps/deploys';
import { EnvEditZ, EnvInZ, UnknownEnvKey, editEnv, maskEnv, patchEnv, sealEnv } from '../apps/env';
import { MAX_SHARED_BYTES, ProjectGone, ProjectHasApps, SharesTooMuch, TooManyProjects, appsIn, createProject, deleteProject, onProject, projectOf, projectsOf, saveProject, type AppIn, type ProjectRow } from '../apps/projects';
import type { DeploymentRow } from '../apps/state';
import { spendRefusal } from '../apps/spend';
import { olderRuns } from '../apps/vms';
import { audit } from '../audit';
import type { AuthCtx } from '../auth';
import { db } from '../db/client';
import { isUniqueViolation } from '../db/pgErrors';
import { gate, refusals } from './apps';

/** The most apps that one call to deploy a project makes a release for or is refused for. It says where the next goes on. */
export const DEPLOY = { atOnce: 100 };

const NameZ = z.string().trim().min(1).max(64).refine((s) => !s.includes('\0'), 'must not contain NUL');
const CreateBody = z.object({ name: NameZ, runtime_env: EnvInZ.optional(), build_env: EnvInZ.optional() }).strict();
/** The variables as an app's own are edited (PATCH /v1/apps/:id). */
const PatchBody = z.object({ name: NameZ.optional(), runtime_env: EnvEditZ.optional(), build_env: EnvEditZ.optional(), env_mode: z.enum(['replace', 'merge']).optional() }).strict();

/** One from before projects would release an app without what its project shares, and by a rollback give it that as its own. */
class OlderRuns extends Error { constructor() { super('the platform is being updated, and part of it does not know the variables of a project yet; try again in a few minutes'); } }
/** Where it cannot be told, they are shared: then only the release made in those minutes is without them, and its app says so. */
const mayShare = async (): Promise<void> => { if (await olderRuns(db, undefined, 'env')) throw new OlderRuns(); };
const sets = (...envs: Array<object | undefined>) => envs.some((env) => Object.values(env ?? {}).some((v) => v !== null));
/** `after`: the `next` of the call before. */
const DeployQuery = z.object({ after: z.string().max(64).default('') });

const view = (p: ProjectRow, apps: AppIn[]) => ({
  id: p.id, name: p.name, runtime_env: maskEnv(p.runtimeEnv), build_env: maskEnv(p.buildEnv),
  apps: apps.flatMap((a) => (a.projectId === p.id ? [{ id: a.id, slug: a.slug, name: a.name }] : [])),
  created_at: p.createdAt, created_by: p.createdBy, updated_at: p.updatedAt,
});
/** One project, which also says of each app whether an edit of either waits for the app's next release. */
async function viewOf(p: ProjectRow) {
  const [inside, behind] = await Promise.all([appsIn(p.orgId, p.id), behindIn(p)]), v = view(p, inside);
  return { ...v, apps: v.apps.map((a) => ({ ...a, changes_not_deployed: behind.has(a.id) })) };
}

async function answered(c: any, work: (auth: AuthCtx) => Promise<Response>): Promise<Response> {
  const g = gate(c); if (g) return g;
  try { return await work(c.get('auth')); }
  catch (e) {
    if (e instanceof ProjectGone) return c.json({ error: e.message, code: 'project_not_found' }, 404);
    if (e instanceof ProjectHasApps) return c.json({ error: e.message, code: 'project_has_apps', apps: e.apps.map((a) => a.slug) }, 409);
    if (e instanceof SharesTooMuch) return c.json({ error: e.message, code: 'project_env_too_large', max: MAX_SHARED_BYTES, bytes: e.bytes }, 400);
    if (e instanceof OlderRuns) return c.json({ error: e.message, code: 'update_in_progress' }, 409);
    if (e instanceof UnknownEnvKey) return c.json({ error: e.message, code: 'env_key_not_stored', key: e.key }, 400);
    if (e instanceof TooManyProjects) return c.json({ error: e.message, code: 'project_limit_exceeded' }, 429);
    if (isUniqueViolation(e)) return c.json({ error: 'the organization has a project with this name', code: 'project_name_taken' }, 409);
    throw e;
  }
}

export const appProjectsRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .post('/', (c) => answered(c, async (auth) => {
    const body = CreateBody.parse(await c.req.json());
    if (sets(body.runtime_env, body.build_env)) await mayShare();
    const p = await createProject({ orgId: auth.orgId, name: body.name, createdBy: auth.userId ?? null, runtimeEnv: sealEnv(body.runtime_env), buildEnv: sealEnv(body.build_env) });
    await audit(c, 'app_project.create', { resourceType: 'app_project', resourceId: p.id, sync: true });
    return c.json(await viewOf(p), 201);
  }))
  .get('/', (c) => answered(c, async (auth) => {
    const [projects, apps] = await Promise.all([projectsOf(auth.orgId), appsIn(auth.orgId)]);
    return c.json(projects.map((p) => view(p, apps)));
  }))
  .get('/:id', (c) => answered(c, async (auth) => {
    const p = await projectOf(auth.orgId, c.req.param('id'));
    if (!p) throw new ProjectGone();
    return c.json(await viewOf(p));
  }))
  .patch('/:id', (c) => answered(c, async (auth) => {
    const body = PatchBody.parse(await c.req.json());
    if (sets(body.runtime_env, body.build_env)) await mayShare();
    const edit = (stored: ProjectRow['runtimeEnv'], to: z.infer<typeof EnvEditZ>) => (body.env_mode === 'merge' ? patchEnv(stored, to) : editEnv(stored, to));
    // Made to the project as it then is: two people each adding a variable both keep theirs.
    const p = await onProject(auth.orgId, c.req.param('id'), (p, tx) => saveProject(tx, p, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.runtime_env ? { runtimeEnv: edit(p.runtimeEnv, body.runtime_env) } : {}),
      ...(body.build_env ? { buildEnv: edit(p.buildEnv, body.build_env) } : {}),
    }));
    await audit(c, 'app_project.update', { resourceType: 'app_project', resourceId: p.id, sync: true });
    return c.json(await viewOf(p));
  }))
  // Deploys the apps that an edit of the project waits for, each with the code it has. One that is refused, or fails,
  // keeps none of the others from it. Of more than one call takes, it says after which app the next goes on: asked from the
  // first again, those refused would be refused again, and with enough of them no call got past.
  .post('/:id/deploy', (c) => answered(c, async (auth) => {
    const { after } = DeployQuery.parse(c.req.query()), p = await projectOf(auth.orgId, c.req.param('id'));
    if (!p) throw new ProjectGone();
    const behind = await behindIn(p), deployments: object[] = [], refused: object[] = [];
    // Ordered here, as `after` is compared: the database may sort a hyphen in another way.
    const waiting = (await appsIn(auth.orgId, p.id)).filter((a) => behind.has(a.id) && a.slug > after).sort((a, b) => (a.slug < b.slug ? -1 : 1));
    let asked = 0;
    for (const { id, slug } of waiting) {
      if (deployments.length + refused.length >= DEPLOY.atOnce) break;
      asked++;
      const got: { release?: DeploymentRow | null; spent?: Awaited<ReturnType<typeof spendRefusal>> } = {};
      const r = await refusals(c, async () => {
        // Before each: the ones before it may have used up what was left.
        got.spent = await spendRefusal(auth.orgId, auth.userId ?? null);
        if (got.spent) return Response.json(got.spent.body, { status: got.spent.status });
        await act(id, async (x) => { got.release = await catchUp(x, p.id, auth); });
        return Response.json(null);
      }).catch(async (e: unknown) => {
        console.error(`[apps] ${id} was not deployed with its project:`, e);
        // It may have failed after the release was made.
        if (got.release && await isRelease(got.release.id).catch(() => false)) return Response.json(null);
        return Response.json({ error: 'something went wrong on our side and the app was not deployed; try again', code: 'internal' }, { status: 500 });
      });
      if (!r.ok) {
        // Nothing was done yet, and it is not about this app.
        if (got.spent && !deployments.length && !refused.length) return c.json(got.spent.body, got.spent.status);
        refused.push({ app_id: id, slug, ...await r.json() as object });
      } else if (got.release) {
        await audit(c, 'app.deploy', { resourceType: 'app', resourceId: id, metadata: { project: p.id }, sync: true });
        deployments.push({ app_id: id, slug, deployment: deploymentRef(got.release) });
      }
    }
    const left = waiting.length - asked;
    return c.json({ deployments, refused, ...(left ? { not_asked: left, next: waiting[asked - 1]!.slug } : {}) }, deployments.length ? 202 : refused.length ? 409 : 200);
  }))
  .delete('/:id', (c) => answered(c, async (auth) => {
    const id = c.req.param('id');
    await deleteProject(auth.orgId, id);
    await audit(c, 'app_project.delete', { resourceType: 'app_project', resourceId: id, sync: true });
    return c.json({ id, deleted: true });
  }));
