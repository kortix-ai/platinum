// Runners: the runner_images table (runners/schema.ts): recording builds,
// promoting, rolling back, pruning, and what the controller should boot per
// image key. pipeline.ts and warm.ts drive it; image.ts reads what is promoted.

import { and, asc, desc, eq, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { db } from '../../db/client';
import type { DbTx } from '../../db/global';
import { runnerImageRequests, runnerImages } from '../schema';

export type ImageStatus = 'building' | 'testing' | 'promoted' | 'failed' | 'interrupted' | 'retired';
export type Smoke = { ok: boolean; output: string; ms: number };
export type ImageRow = typeof runnerImages.$inferSelect & { status: ImageStatus; smoke: Smoke | null; tools: Record<string, unknown> };

export class ImageError extends Error {}

const at = (now: number) => new Date(now);

/** `2026.11.25`, or `2026.11.25.2` (and so on) when that day already has a build of this image. */
export async function nextVersion(image: string, now = Date.now()): Promise<string> {
  const d = new Date(now);
  const day = `${d.getUTCFullYear()}.${String(d.getUTCMonth() + 1).padStart(2, '0')}.${String(d.getUTCDate()).padStart(2, '0')}`;
  const rows = await db.select({ version: runnerImages.version }).from(runnerImages)
    .where(and(eq(runnerImages.image, image), or(eq(runnerImages.version, day), sql`${runnerImages.version} LIKE ${day + '.%'}`)));
  return rows.length ? `${day}.${rows.length + 1}` : day;
}

export async function record(r: {
  image: string; version: string; template: string; status: ImageStatus; source: string;
  spec?: string | null; orgId?: string | null; tools?: Record<string, unknown>;
}, now = Date.now()): Promise<ImageRow> {
  const [row] = await db.insert(runnerImages).values({
    image: r.image, version: r.version, template: r.template, status: r.status, source: r.source,
    spec: r.spec ?? null, orgId: r.orgId ?? null, tools: r.tools ?? {}, createdAt: at(now), updatedAt: at(now),
  }).returning();
  return row as ImageRow;
}

export async function update(id: number, patch: { status?: ImageStatus; smoke?: Smoke; error?: string | null; templateId?: string }, now = Date.now()): Promise<ImageRow | null> {
  const [row] = await db.update(runnerImages).set({
    ...(patch.status ? { status: patch.status } : {}),
    ...(patch.smoke ? { smoke: patch.smoke } : {}),
    ...(patch.error !== undefined ? { error: patch.error } : {}),
    ...(patch.templateId ? { templateId: patch.templateId } : {}),
    updatedAt: at(now),
  }).where(eq(runnerImages.id, id)).returning();
  return (row as ImageRow) ?? null;
}

export const byId = async (id: number) =>
  ((await db.select().from(runnerImages).where(eq(runnerImages.id, id)))[0] as ImageRow | undefined) ?? null;

export const history = async (image: string, limit = 30) =>
  (await db.select().from(runnerImages).where(eq(runnerImages.image, image))
    .orderBy(desc(runnerImages.createdAt), desc(runnerImages.id)).limit(limit)) as ImageRow[];

export const promotedRow = async (image: string, tx: DbTx | typeof db = db) =>
  ((await tx.select().from(runnerImages).where(and(eq(runnerImages.image, image), eq(runnerImages.status, 'promoted'))))[0] as ImageRow | undefined) ?? null;

/**
 * Make `id` what its image boots. Allowed from `testing` with a passing boot
 * check (the pipeline, or an operator overriding a wait) and from `retired`
 * while its template still exists (a manual rollback to any older version).
 * The one it replaces becomes `retired`, kept for rollback. One transaction,
 * the image's rows locked, so two promotions cannot both win.
 */
export async function promote(id: number, now = Date.now()): Promise<ImageRow> {
  return db.transaction(async (tx) => {
    const [target] = await tx.select().from(runnerImages).where(eq(runnerImages.id, id)).for('update') as ImageRow[];
    if (!target) throw new ImageError(`no image version ${id}`);
    await tx.select({ id: runnerImages.id }).from(runnerImages).where(eq(runnerImages.image, target.image)).for('update');
    if (target.status === 'promoted') return target;
    if (target.deletedAt) throw new ImageError(`${target.template} was deleted; it cannot be promoted`);
    const okTesting = target.status === 'testing' && target.smoke?.ok;
    if (!okTesting && target.status !== 'retired') {
      throw new ImageError(`${target.image} ${target.version} is ${target.status}${target.status === 'testing' ? ' without a passing boot check' : ''}; only a checked or retired version can be promoted`);
    }
    await tx.update(runnerImages).set({ status: 'retired', retiredAt: at(now), updatedAt: at(now) })
      .where(and(eq(runnerImages.image, target.image), eq(runnerImages.status, 'promoted')));
    const [p] = await tx.update(runnerImages).set({ status: 'promoted', promotedAt: at(now), retiredAt: null, updatedAt: at(now) })
      .where(eq(runnerImages.id, id)).returning();
    return p as ImageRow;
  });
}

/**
 * Back to the version that was live before the current one. The current one
 * is marked failed ("rolled back"), so a second rollback goes further back
 * rather than bouncing between the two. Refuses when there is nothing to go
 * back to (no retired version whose template still exists).
 */
export async function rollback(image: string, why = 'rolled back', now = Date.now()): Promise<ImageRow> {
  return db.transaction(async (tx) => {
    await tx.select({ id: runnerImages.id }).from(runnerImages).where(eq(runnerImages.image, image)).for('update');
    const cur = await promotedRow(image, tx);
    const [prev] = await tx.select().from(runnerImages).where(and(
      eq(runnerImages.image, image), eq(runnerImages.status, 'retired'), isNull(runnerImages.deletedAt),
      cur ? ne(runnerImages.id, cur.id) : undefined,
    )).orderBy(sql`${runnerImages.promotedAt} DESC NULLS LAST`, desc(runnerImages.id)).limit(1) as ImageRow[];
    if (!prev) throw new ImageError(`no earlier ${image} version to roll back to`);
    if (cur) {
      await tx.update(runnerImages).set({ status: 'failed', error: why, retiredAt: at(now), updatedAt: at(now) })
        .where(eq(runnerImages.id, cur.id));
    }
    const [p] = await tx.update(runnerImages).set({ status: 'promoted', promotedAt: at(now), retiredAt: null, updatedAt: at(now) })
      .where(eq(runnerImages.id, prev.id)).returning();
    return p as ImageRow;
  });
}

/** Image key -> the promoted row's template name and id. `prefix`: only keys that start with it. */
export async function promotedTemplates(prefix?: string): Promise<Map<string, { template: string; templateId: string | null }>> {
  const rows = await db.select({ image: runnerImages.image, template: runnerImages.template, templateId: runnerImages.templateId })
    .from(runnerImages).where(and(eq(runnerImages.status, 'promoted'), prefix ? sql`${runnerImages.image} LIKE ${prefix + '%'}` : undefined));
  return new Map(rows.map((r) => [r.image, { template: r.template, templateId: r.templateId }]));
}

/**
 * Templates past the keep window: retired versions retired more than
 * `keepMs` ago, and failed or interrupted ones that old, whose template
 * still exists. The promoted version is never in the list. `warm`: only warm
 * keys (true) or only image keys (false).
 */
export async function prunable(keepMs: number, now = Date.now(), warm?: boolean): Promise<ImageRow[]> {
  const before = at(now - keepMs);
  return await db.select().from(runnerImages).where(and(
    isNull(runnerImages.deletedAt),
    or(
      and(eq(runnerImages.status, 'retired'), lt(runnerImages.retiredAt, before)),
      and(inArray(runnerImages.status, ['failed', 'interrupted']), lt(runnerImages.updatedAt, before)),
    ),
    warm === undefined ? undefined : warm ? sql`${runnerImages.image} LIKE 'warm:%'` : sql`${runnerImages.image} NOT LIKE 'warm:%'`,
  )).orderBy(asc(runnerImages.id)) as ImageRow[];
}

export const markDeleted = (id: number, now = Date.now()) =>
  db.update(runnerImages).set({ deletedAt: at(now), updatedAt: at(now) }).where(eq(runnerImages.id, id));

/** True when no other row (live or kept) still uses this template name. */
export async function templateUnused(template: string, exceptId: number): Promise<boolean> {
  const rows = await db.select({ id: runnerImages.id }).from(runnerImages).where(and(
    eq(runnerImages.template, template), ne(runnerImages.id, exceptId), isNull(runnerImages.deletedAt),
    inArray(runnerImages.status, ['building', 'testing', 'promoted', 'retired']),
  )).limit(1);
  return rows.length === 0;
}

/**
 * Builds that stopped moving (the leader died or restarted mid-build):
 * `interrupted`, not `failed`, so the next pass starts over at once instead
 * of waiting out the failed-build backoff.
 */
export async function interruptStale(staleMs: number, now = Date.now()): Promise<ImageRow[]> {
  return await db.update(runnerImages)
    .set({ status: 'interrupted', error: 'interrupted: no progress (leader changed or restarted mid-build)', updatedAt: at(now) })
    .where(and(inArray(runnerImages.status, ['building', 'testing']), lt(runnerImages.updatedAt, at(now - staleMs))))
    .returning() as ImageRow[];
}

const maxCreated = async (image: string, statuses: ImageStatus[]): Promise<number | null> => {
  const [r] = await db.select({ t: sql<string | null>`max(${runnerImages.createdAt})` }).from(runnerImages)
    .where(and(eq(runnerImages.image, image), inArray(runnerImages.status, statuses)));
  return r?.t ? new Date(r.t).getTime() : null;
};

/** When this image's last build that ran to completion (promoted, possibly since replaced) started, or null. */
export const lastCompletedAt = (image: string) => maxCreated(image, ['promoted', 'retired']);

/**
 * The last failed build: retried after FAILED_RETRY_MS (pipeline.ts). An
 * interrupted build (a restart or a leadership change, not the build's
 * fault) is not a failure and not counted.
 */
export const lastFailedAt = (image: string) => maxCreated(image, ['failed']);

export async function requestRebuild(image: string, by: string, force = false, now = Date.now()): Promise<void> {
  await db.insert(runnerImageRequests).values({ image, requestedAt: at(now), requestedBy: by, force })
    .onConflictDoUpdate({
      target: runnerImageRequests.image,
      // A forced request stays forced until it is served.
      set: { requestedAt: at(now), requestedBy: by, force: sql`${runnerImageRequests.force} OR excluded.force` },
    });
}

export const rebuildRequests = () => db.select().from(runnerImageRequests).orderBy(asc(runnerImageRequests.requestedAt));
export const clearRequest = (image: string) => db.delete(runnerImageRequests).where(eq(runnerImageRequests.image, image));
