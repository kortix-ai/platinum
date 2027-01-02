// Projects: apps of an organization that belong together, a site with its API and its worker, say.
// Read and written through dbGlobal only, where apps are (db/ownership.ts).
import { and, asc, count, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { dbGlobal } from '../db/global';
import { appProjects, apps } from './schema';
import type { Tx } from './deploys';

export type ProjectRow = typeof appProjects.$inferSelect;

/** The most projects an organization has. */
export const MAX_PROJECTS = 50;
export class TooManyProjects extends Error {
  constructor() { super(`an organization can have at most ${MAX_PROJECTS} projects; delete one first`); }
}
export class ProjectGone extends Error { constructor() { super('project not found'); } }
export class ProjectHasApps extends Error {
  constructor(readonly apps: AppIn[]) { super(`the project still has ${apps.length === 1 ? 'an app' : `${apps.length} apps`}; take ${apps.length === 1 ? 'it' : 'them'} out or delete ${apps.length === 1 ? 'it' : 'them'} first`); }
}

/** Throws a unique violation when the organization has a project of that name, in capitals or not. */
export const createProject = (orgId: string, name: string, createdBy: string | null): Promise<ProjectRow> => dbGlobal.transaction(async (tx) => {
  // Two at once would both count one too few.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`app-projects:${orgId}`}))`);
  const [{ n }] = await tx.select({ n: count() }).from(appProjects).where(eq(appProjects.orgId, orgId)) as [{ n: number }];
  if (n >= MAX_PROJECTS) throw new TooManyProjects();
  return (await tx.insert(appProjects).values({ id: `prj_${ulid()}`, orgId, name, createdBy }).returning())[0]!;
});

export const projectsOf = (orgId: string): Promise<ProjectRow[]> =>
  dbGlobal.select().from(appProjects).where(eq(appProjects.orgId, orgId)).orderBy(asc(sql`lower(${appProjects.name})`)).limit(MAX_PROJECTS);

export async function projectOf(orgId: string, id: string): Promise<ProjectRow | null> {
  const [p] = id.includes('\0') ? [] : await dbGlobal.select().from(appProjects).where(and(eq(appProjects.id, id), eq(appProjects.orgId, orgId))).limit(1);
  return p ?? null;
}

/** One action on a project at a time, on the project as it is then. Throws ProjectGone. */
export const onProject = <T>(orgId: string, id: string, work: (p: ProjectRow, tx: Tx) => Promise<T>): Promise<T> => dbGlobal.transaction(async (tx) => {
  const [p] = id.includes('\0') ? [] : await tx.select().from(appProjects).where(and(eq(appProjects.id, id), eq(appProjects.orgId, orgId))).for('update').limit(1);
  if (!p) throw new ProjectGone();
  return work(p, tx);
});

export const saveProject = async (tx: Tx, p: ProjectRow, patch: Partial<Pick<ProjectRow, 'name'>>): Promise<ProjectRow> =>
  (await tx.update(appProjects).set({ ...patch, updatedAt: new Date() }).where(eq(appProjects.id, p.id)).returning())[0]!;

/** An app of a project, as the project shows it. */
export type AppIn = { id: string; slug: string; name: string | null; projectId: string | null; stoppedAt: Date | null };
/** The apps of an organization that are in a project, or those in `id` only. */
export const appsIn = (orgId: string, id?: string, on: Pick<Tx, 'select'> = dbGlobal): Promise<AppIn[]> =>
  on.select({ id: apps.id, slug: apps.slug, name: apps.name, projectId: apps.projectId, stoppedAt: apps.stoppedAt }).from(apps)
    .where(and(eq(apps.orgId, orgId), isNull(apps.deletedAt), id ? eq(apps.projectId, id) : isNotNull(apps.projectId))).orderBy(asc(apps.slug));

/** For an app that is put in it: the project is one of `orgId`, and is not deleted before `g` ends. Throws ProjectGone. */
export async function holdProject(g: Tx, orgId: string, id: string): Promise<void> {
  const [p] = id.includes('\0') ? [] : await g.select({ id: appProjects.id }).from(appProjects).where(and(eq(appProjects.id, id), eq(appProjects.orgId, orgId))).for('key share').limit(1);
  if (!p) throw new ProjectGone();
}

/** The variables a project gives each of its apps. An app's own value of the same name wins. */
export type Shared = Pick<ProjectRow, 'runtimeEnv' | 'buildEnv'>;
/** Those of project `id`; none for an app in no project. */
export async function sharedBy(g: Pick<Tx, 'select'>, id: string | null): Promise<Shared> {
  const [p] = id ? await g.select({ runtimeEnv: appProjects.runtimeEnv, buildEnv: appProjects.buildEnv }).from(appProjects).where(eq(appProjects.id, id)).limit(1) : [];
  return p ?? { runtimeEnv: {}, buildEnv: {} };
}

/** A project with no app in it: deleting one deletes no app, and changes none. */
export const deleteProject = (orgId: string, id: string): Promise<void> => onProject(orgId, id, async (p, tx) => {
  const left = await appsIn(orgId, p.id, tx);
  if (left.length) throw new ProjectHasApps(left);
  await tx.delete(appProjects).where(eq(appProjects.id, p.id));
});
