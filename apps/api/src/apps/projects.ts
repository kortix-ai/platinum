// Projects: apps of an organization that belong together, a site with its API and its worker, say.
// Read and written through dbGlobal only, where apps are (db/ownership.ts).
import { and, asc, count, eq, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { dbGlobal } from '../db/global';
import { appProjects } from './schema';
import type { Tx } from './deploys';

export type ProjectRow = typeof appProjects.$inferSelect;

/** The most projects an organization has. */
export const MAX_PROJECTS = 50;
export class TooManyProjects extends Error {
  constructor() { super(`an organization can have at most ${MAX_PROJECTS} projects; delete one first`); }
}
export class ProjectGone extends Error { constructor() { super('project not found'); } }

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

/** The project's row, and no app. */
export const deleteProject = (orgId: string, id: string): Promise<void> =>
  onProject(orgId, id, async (p, tx) => { await tx.delete(appProjects).where(eq(appProjects.id, p.id)); });
