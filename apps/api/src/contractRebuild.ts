// The rebuild a GUEST_CONTRACT raise causes (guestContract.ts): the platform
// changed what it puts into a guest, so an image the org already had built is
// built once more, behind the old copy (api/templates.ts
// resolveImageSpecToTemplate). The org did not ask for it, so:
//
//   limit   while the old copy is there it counts and the new one does not:
//           one image, one place in the org's template limit;
//   bill    the first build of the new copy is not metered. One, because a
//           build step can run anything: a second (the new copy was deleted, or
//           its first build failed) is billed as any build is;
//   end     the old copy goes OLD_COPY_KEEP_DAYS after the last create from it,
//           once no sandbox needs it.
//
// What is one is decided here from the rows alone, and written into build_spec
// by the server, as derived_from is: a build route keeps of a caller's body only
// the fields it knows.
//   rebuild_of  on the new copy: the old one's id;
//   on_us       on the new copy: this build is not metered;
//   rebuilt_as  on the old copy: the name its rebuild was given for nothing.
import { sql, type SQL } from 'drizzle-orm';
import type { AuthCtx } from './auth';
import { dbGlobal } from './db/global';
import { sandboxes } from './db/schema';
import { servedHere } from './crossRegionProxy';
import { SANDBOX_PINS_TEMPLATE } from './templatePins';

/** Rows of `templates` (no alias) that take a place in their org's template limit. */
export const COUNTS_IN_TEMPLATE_LIMIT: SQL = sql`(
  state IN ('ready', 'building')
  -- a derived warm seed has a cap of its own; an app keeps a bounded number of its releases itself
  -- (apps/worker.ts): counted, the cap stopped every app of an org after about ten deploys in all
  AND build_spec->>'derived_from' IS NULL AND app_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM templates old WHERE old.id = templates.build_spec->>'rebuild_of' AND old.state = 'ready')
)`;

type Tx = { execute: (q: SQL) => Promise<unknown> };

/** What the build_spec of a template that replaces an old copy says. */
export type Rebuild = { rebuild_of: string; on_us?: true };

/** In the admission of `name`: what it is as the replacement of `oldId`, or null when that copy is not there (a
 *  build like any other). The old copy stays as it is until the admission is over. */
export async function rebuildOf(tx: Tx, orgId: string, oldId: string, name: string): Promise<Rebuild | null> {
  const [old] = await tx.execute(sql`
    SELECT build_spec->>'rebuilt_as' AS rebuilt_as FROM templates
     WHERE id = ${oldId} AND org_id = ${orgId} AND state = 'ready' FOR UPDATE`) as { rebuilt_as: string | null }[];
  return !old ? null : old.rebuilt_as === name ? { rebuild_of: oldId } : { rebuild_of: oldId, on_us: true };
}
/** The build is admitted: `name` has had its one build for nothing. */
export async function markRebuilt(tx: Tx, oldId: string, name: string): Promise<void> {
  await tx.execute(sql`UPDATE templates SET build_spec = build_spec || jsonb_build_object('rebuilt_as', ${name}::text) WHERE id = ${oldId}`);
}

/** Whether this template's build is one the org does not pay for. */
export async function buildIsOnUs(templateId: string): Promise<boolean> {
  const [t] = await dbGlobal.execute(sql`SELECT (build_spec->'on_us') = 'true'::jsonb AS on_us FROM templates WHERE id = ${templateId}`) as { on_us: boolean | null }[];
  return t?.on_us === true;
}

/** A failed rebuild, and one refused before it began (no build host, too many builds started), is tried again
 *  behind the old copy at most this often, so not at every create. */
export const REBUILD_BACKOFF_MS = 15 * 60_000;
const refusedAt = new Map<string, number>();
export function rebuildRefused(key: string): void {
  if (refusedAt.size >= 10_000) refusedAt.clear(); // unbounded-growth backstop
  refusedAt.set(key, Date.now());
}
export const rebuildWaits = (key: string): boolean => Date.now() - (refusedAt.get(key) ?? 0) < REBUILD_BACKOFF_MS;
/** Test seam. */
export const __forgetRefusedRebuildsForTests = (): void => refusedAt.clear();

/** Kept this long after the last create from it: taking a contract back makes the old copy the current one again. */
export const OLD_COPY_KEEP_DAYS = 7;
const SWEEP_EVERY_MS = 3_600_000;
const SWEEP_MOST = 20;
let sweptAt = 0;

/**
 * Delete old copies whose rebuild is ready, through DELETE /v1/templates/:id, which frees the hosts' disks too.
 * Hourly, SWEEP_MOST at a time. Not one that other templates were derived from: that delete takes them along.
 * Returns the ids deleted, or null when it was not due.
 */
export async function sweepRebuiltTemplates(now = Date.now()): Promise<string[] | null> {
  if (now - sweptAt < SWEEP_EVERY_MS) return null;
  sweptAt = now; // before the reads: a pass that fails is tried again in an hour, not at every tick
  const rows = await dbGlobal.execute(sql`
    SELECT id, org_id, region FROM templates
     WHERE state = 'ready' AND org_id IS NOT NULL AND build_spec->>'rebuilt_as' IS NOT NULL
       AND COALESCE(last_used_at, created_at) < now() - make_interval(days => ${OLD_COPY_KEEP_DAYS})
       AND EXISTS (SELECT 1 FROM templates new WHERE new.build_spec->>'rebuild_of' = templates.id AND new.state = 'ready')
       AND NOT EXISTS (SELECT 1 FROM templates child WHERE child.build_spec->>'derived_from' = templates.id AND child.state IN ('ready', 'building'))
       AND NOT EXISTS (SELECT 1 FROM ${sandboxes} WHERE template_id = templates.id AND ${SANDBOX_PINS_TEMPLATE})
     ORDER BY COALESCE(last_used_at, created_at)`) as { id: string; org_id: string; region: string | null }[];
  const { internalRequest } = await import('./compat/core/dispatch');
  const gone: string[] = [];
  for (const t of rows.filter((r) => servedHere(r.region)).slice(0, SWEEP_MOST)) {
    const auth: AuthCtx = { orgId: t.org_id, role: 'org', apiKeyId: null, scopes: ['sandboxes:write'] }; // what the route is graded on
    const r = await internalRequest<{ error?: string }>(auth, 'DELETE', `/v1/templates/${t.id}`);
    if (r.status < 400) gone.push(t.id);
    else console.warn(`[templates] old copy ${t.id}: not deleted (${r.status}: ${r.body?.error ?? ''})`);
  }
  if (gone.length) console.log(`[templates] deleted ${gone.length} old cop${gone.length === 1 ? 'y' : 'ies'} replaced by a contract rebuild: ${gone.join(', ')}`);
  return gone;
}
/** Test seam: the next sweep is due. */
export const __sweepIsDueForTests = (): void => { sweptAt = 0; };
