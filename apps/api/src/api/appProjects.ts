// /v1/apps/projects: the projects an organization groups its apps in (apps/projects.ts). Mounted ahead of
// /v1/apps, whose /:id would take the word for an app's id. Under it on purpose: a project then has the
// access rules of apps, with the same grant, scopes and spend gate.
import { Hono } from 'hono';
import { z } from 'zod';
import { ProjectGone, ProjectHasApps, TooManyProjects, appsIn, createProject, deleteProject, onProject, projectOf, projectsOf, saveProject, type AppIn, type ProjectRow } from '../apps/projects';
import { audit } from '../audit';
import type { AuthCtx } from '../auth';
import { isUniqueViolation } from '../db/pgErrors';
import { gate } from './apps';

const NameZ = z.string().trim().min(1).max(64).refine((s) => !s.includes('\0'), 'must not contain NUL');
/** A release has what its project shares, but not one that a control plane from before that makes. */
const NoneYetZ = z.never({ message: 'not available yet; set the variable on each app' }).optional();
const none = { runtime_env: NoneYetZ, build_env: NoneYetZ };
const CreateBody = z.object({ name: NameZ, ...none }).strict();
const PatchBody = z.object({ name: NameZ.optional(), ...none }).strict();

const view = (p: ProjectRow, apps: AppIn[]) => ({
  id: p.id, name: p.name, apps: apps.flatMap((a) => (a.projectId === p.id ? [{ id: a.id, slug: a.slug, name: a.name }] : [])),
  created_at: p.createdAt, created_by: p.createdBy, updated_at: p.updatedAt,
});

async function answered(c: any, work: (auth: AuthCtx) => Promise<Response>): Promise<Response> {
  const g = gate(c); if (g) return g;
  try { return await work(c.get('auth')); }
  catch (e) {
    if (e instanceof ProjectGone) return c.json({ error: e.message, code: 'project_not_found' }, 404);
    if (e instanceof ProjectHasApps) return c.json({ error: e.message, code: 'project_has_apps', apps: e.apps.map((a) => a.slug) }, 409);
    if (e instanceof TooManyProjects) return c.json({ error: e.message, code: 'project_limit_exceeded' }, 429);
    if (isUniqueViolation(e)) return c.json({ error: 'the organization has a project with this name', code: 'project_name_taken' }, 409);
    throw e;
  }
}

export const appProjectsRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .post('/', (c) => answered(c, async (auth) => {
    const { name } = CreateBody.parse(await c.req.json());
    const p = await createProject(auth.orgId, name, auth.userId ?? null);
    await audit(c, 'app_project.create', { resourceType: 'app_project', resourceId: p.id, sync: true });
    return c.json(view(p, []), 201);
  }))
  .get('/', (c) => answered(c, async (auth) => {
    const [projects, apps] = await Promise.all([projectsOf(auth.orgId), appsIn(auth.orgId)]);
    return c.json(projects.map((p) => view(p, apps)));
  }))
  .get('/:id', (c) => answered(c, async (auth) => {
    const p = await projectOf(auth.orgId, c.req.param('id'));
    if (!p) throw new ProjectGone();
    return c.json(view(p, await appsIn(auth.orgId, p.id)));
  }))
  .patch('/:id', (c) => answered(c, async (auth) => {
    const body = PatchBody.parse(await c.req.json());
    const p = await onProject(auth.orgId, c.req.param('id'), (p, tx) => saveProject(tx, p, { name: body.name }));
    await audit(c, 'app_project.update', { resourceType: 'app_project', resourceId: p.id, sync: true });
    return c.json(view(p, await appsIn(auth.orgId, p.id)));
  }))
  .delete('/:id', (c) => answered(c, async (auth) => {
    const id = c.req.param('id');
    await deleteProject(auth.orgId, id);
    await audit(c, 'app_project.delete', { resourceType: 'app_project', resourceId: id, sync: true });
    return c.json({ id, deleted: true });
  }));
