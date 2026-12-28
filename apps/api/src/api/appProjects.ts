// /v1/apps/projects: the projects an organization groups its apps in (apps/projects.ts). Mounted ahead of
// /v1/apps, whose /:id would take the word for an app's id. Under it on purpose: a project then has the
// access rules of apps, with the same grant, scopes and spend gate.
import { Hono } from 'hono';
import { z } from 'zod';
import { act, appsBehind, catchUp, deploymentRef } from '../apps/deploys';
import { EnvEditZ, EnvInZ, UnknownEnvKey, editEnv, maskEnv, patchEnv, sealEnv } from '../apps/env';
import { MAX_SHARED_BYTES, ProjectGone, ProjectHasApps, SharesTooMuch, TooManyProjects, appsIn, createProject, deleteProject, onProject, projectOf, projectsOf, saveProject, type AppIn, type ProjectRow } from '../apps/projects';
import { spendRefusal } from '../apps/spend';
import { audit } from '../audit';
import type { AuthCtx } from '../auth';
import { isUniqueViolation } from '../db/pgErrors';
import { gate, refusals } from './apps';

const NameZ = z.string().trim().min(1).max(64).refine((s) => !s.includes('\0'), 'must not contain NUL');
const CreateBody = z.object({ name: NameZ, runtime_env: EnvInZ.optional(), build_env: EnvInZ.optional() }).strict();
/** The variables as an app's own are edited (PATCH /v1/apps/:id). */
const PatchBody = z.object({ name: NameZ.optional(), runtime_env: EnvEditZ.optional(), build_env: EnvEditZ.optional(), env_mode: z.enum(['replace', 'merge']).optional() }).strict();

const view = (p: ProjectRow, apps: AppIn[]) => ({
  id: p.id, name: p.name, runtime_env: maskEnv(p.runtimeEnv), build_env: maskEnv(p.buildEnv),
  apps: apps.flatMap((a) => (a.projectId === p.id ? [{ id: a.id, slug: a.slug, name: a.name }] : [])),
  created_at: p.createdAt, created_by: p.createdBy, updated_at: p.updatedAt,
});
/** One project, which also says of each app whether an edit of either waits for the app's next release. */
async function viewOf(p: ProjectRow) {
  const [inside, behind] = await Promise.all([appsIn(p.orgId, p.id), appsBehind(p)]), v = view(p, inside);
  return { ...v, apps: v.apps.map((a) => ({ ...a, changes_not_deployed: behind.has(a.id) })) };
}

async function answered(c: any, work: (auth: AuthCtx) => Promise<Response>): Promise<Response> {
  const g = gate(c); if (g) return g;
  try { return await work(c.get('auth')); }
  catch (e) {
    if (e instanceof ProjectGone) return c.json({ error: e.message, code: 'project_not_found' }, 404);
    if (e instanceof ProjectHasApps) return c.json({ error: e.message, code: 'project_has_apps', apps: e.apps.map((a) => a.slug) }, 409);
    if (e instanceof SharesTooMuch) return c.json({ error: e.message, code: 'project_env_too_large', max: MAX_SHARED_BYTES, bytes: e.bytes }, 400);
    if (e instanceof UnknownEnvKey) return c.json({ error: e.message, code: 'env_key_not_stored', key: e.key }, 400);
    if (e instanceof TooManyProjects) return c.json({ error: e.message, code: 'project_limit_exceeded' }, 429);
    if (isUniqueViolation(e)) return c.json({ error: 'the organization has a project with this name', code: 'project_name_taken' }, 409);
    throw e;
  }
}

export const appProjectsRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .post('/', (c) => answered(c, async (auth) => {
    const body = CreateBody.parse(await c.req.json());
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
  // Deploys the apps that an edit of the project waits for, each with the code it has. One that is refused keeps none of
  // the others from it.
  .post('/:id/deploy', (c) => answered(c, async (auth) => {
    const p = await projectOf(auth.orgId, c.req.param('id'));
    if (!p) throw new ProjectGone();
    const no = await spendRefusal(auth.orgId, auth.userId ?? null);
    if (no) return c.json(no.body, no.status);
    const behind = await appsBehind(p), deployments: object[] = [], refused: object[] = [];
    for (const { id, slug } of (await appsIn(auth.orgId, p.id)).filter((a) => behind.has(a.id))) {
      const r = await refusals(c, async () => {
        const d = await act(id, (x) => catchUp(x, p.id, auth));
        if (d) await audit(c, 'app.deploy', { resourceType: 'app', resourceId: id, metadata: { project: p.id }, sync: true });
        return Response.json(d && { deployment: deploymentRef(d) });
      });
      const said = await r.json() as { deployment: object } | null;
      if (!r.ok) refused.push({ app_id: id, slug, ...said });
      else if (said) deployments.push({ app_id: id, slug, ...said });
    }
    return c.json({ deployments, refused }, deployments.length ? 202 : refused.length ? 409 : 200);
  }))
  .delete('/:id', (c) => answered(c, async (auth) => {
    const id = c.req.param('id');
    await deleteProject(auth.orgId, id);
    await audit(c, 'app_project.delete', { resourceType: 'app_project', resourceId: id, sync: true });
    return c.json({ id, deleted: true });
  }));
