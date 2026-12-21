// Where the files of static sites live, and how they go away.
//
// A SITE is one upload, unpacked once: a row in app_sites, one app_site_files row
// per file, and the bytes under a storage prefix that is the site's alone,
//
//   apps/sites/<org>/site_<ulid>/<sha256>
//
// All of it, in the bucket, is under a folder named for this installation
// (bucketKey): two that share a bucket cannot see each other's sites, so neither
// can take them for strays.
//
// It is never changed after it was made, and its id is never used again. Every
// release made from the upload points at it; going back to one moves a pointer.
// Nothing is shared between sites, not even a file that is the same in two: that
// costs some storage (an app keeps ten releases), and it is what makes deleting
// one safe. A delete names keys no other site ever had, so one that is slow, is
// sent twice, or lands after its database transaction was lost cannot take a
// file from a site that is still served.
//
// The order is always objects first, then the rows, so whatever is left to
// delete has a row that says so. What the rows cannot say (a write that landed
// after its site was removed, a process that died before it had a release) is
// swept: sweepSites.
import { sql } from 'drizzle-orm';
import { decodeTime, ulid } from 'ulid';
import { db } from '../db/client';
import { makeClient, s3Cfg } from '../s3';
import { withS3Retry } from '../vol/s3';

const SITES = 'apps/sites/';
export const orgSitesPrefix = (orgId: string): string => `${SITES}${orgId}/`;
export const sitePrefix = (orgId: string, siteId: string): string => `${orgSitesPrefix(orgId)}${siteId}/`;
const SITE_ID = /^site_([0-9A-HJKMNP-TV-Z]{26})$/;

/** Nothing takes this long to become part of a release: what is older and in none was abandoned. */
export const ABANDONED_MS = 24 * 3600_000;

// ── storage ───────────────────────────────────────────────────────────────

export type SiteStorage = {
  /** What is under `prefix`, one page: keys, and with `folders` the folders directly in it instead of their contents. */
  list(prefix: string, o?: { folders?: boolean; after?: string }): Promise<{ keys: string[]; folders: string[]; next?: string }>;
  /** Deleting a key that is not there is success. */
  delete(key: string): Promise<void>;
};
/** This control plane has no object storage (now): retried, never taken for "there is nothing to do". */
export class NoSiteStorage extends Error { constructor() { super('object storage is not configured (PT_S3_*)'); } }

const HOME = 'static_sites.installation';
let home: Promise<string> | null = null;
/**
 * This installation's folder: `static-sites/<id>/`, the id made once, before its first site, and kept in its own
 * database. A database that has sites and no id has lost it: with a new one their files could not be reached, nor
 * ever be swept, so that is an error and not a new id.
 *
 * Limit: a copy of the database has the same id. A backup restored beside the original, on the same bucket and
 * prefix, shares this folder with it, and its sweep deletes the sites the original made since. A copy needs a
 * PT_S3_PREFIX or a bucket of its own before it is started.
 */
export function siteHome(): Promise<string> {
  home ??= (async () => {
    await db.execute(sql`INSERT INTO region_state (key, value, updated_by) SELECT ${HOME}, to_jsonb(${ulid()}::text), 'apps'
      WHERE NOT EXISTS (SELECT 1 FROM app_sites) ON CONFLICT (key) DO NOTHING`);
    const [r] = await db.execute(sql`SELECT value #>> '{}' AS id FROM region_state WHERE key = ${HOME}`) as any[];
    if (!r) throw new Error(`region_state ${HOME} is missing, and this database has static sites: restore the id their folder in the bucket is named after`);
    if (!/^[0-9A-Z]{26}$/.test(r.id ?? '')) throw new Error(`region_state ${HOME} is not an installation id`);
    return `static-sites/${r.id}/`;
  })().catch((e) => { home = null; throw e; });
  return home;
}
/** Test seam: ask the database again, as another process does. */
export const __forgetSiteHomeForTests = (): void => { home = null; };
/** A key as it is in the bucket. */
export const bucketKey = async (cfg: { prefix: string }, key: string): Promise<string> => `${cfg.prefix ? `${cfg.prefix}/` : ''}${await siteHome()}${key}`;

/** A call that has said nothing for this long is given up, and tried again if it may be. */
const CALL_MS = 30_000;
const inTime = <T>(work: Promise<T>): Promise<T> => {
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([work, new Promise<never>((_, no) => { t = setTimeout(() => no(new Error('object storage timed out')), CALL_MS); })]).finally(() => clearTimeout(t));
};

function s3Storage(): SiteStorage {
  const cfg = s3Cfg();
  if (!cfg) throw new NoSiteStorage();
  const s3 = makeClient(cfg);
  const at = (key: string) => bucketKey(cfg, key);
  return {
    async list(prefix, o = {}) {
      const root = (await at('')).length, back = (key: unknown) => String(key).slice(root);
      const r: any = await inTime(s3.list({ prefix: await at(prefix), maxKeys: 1000, ...(o.folders ? { delimiter: '/' } : {}), ...(o.after ? { continuationToken: o.after } : {}) }));
      return {
        keys: (r.contents ?? []).map((x: any) => back(x.key)),
        folders: (r.commonPrefixes ?? []).map((x: any) => back(x.prefix)),
        next: r.isTruncated ? r.nextContinuationToken : undefined,
      };
    },
    async delete(key) { await inTime(s3.delete(await at(key))); },
  };
}
let testStorage: SiteStorage | null = null;
/** Test seam: stand in for object storage. */
export function __setSiteStorageForTests(s: SiteStorage | null): void { testStorage = s; }
/** Throws NoSiteStorage when there is none. Every call can be repeated, so one that failed for a reason that passes is. */
export function siteStorage(): SiteStorage {
  const st = testStorage ?? s3Storage();
  return {
    list: (prefix, o) => withS3Retry(() => st.list(prefix, o)),
    delete: (key) => withS3Retry(() => st.delete(key)),
  };
}

// ── removing ──────────────────────────────────────────────────────────────

const DELETES_AT_ONCE = 16;

/** Delete everything under a prefix that nothing writes to any more. */
async function deletePrefix(prefix: string): Promise<void> {
  const st = siteStorage();
  for (;;) {
    // From the start each time: the page before is gone.
    const { keys, next } = await st.list(prefix);
    for (let i = 0; i < keys.length; i += DELETES_AT_ONCE) {
      const done = await Promise.allSettled(keys.slice(i, i + DELETES_AT_ONCE).map((k) => st.delete(k)));
      const bad = done.find((x) => x.status === 'rejected');
      if (bad) throw (bad as PromiseRejectedResult).reason;
    }
    if (!next) return;
  }
}

/** Remove a site no release needs: its objects, then its rows. Repeating it finishes one that failed. */
export async function removeSite(s: { id: string; orgId: string }): Promise<void> {
  await deletePrefix(sitePrefix(s.orgId, s.id));
  await db.execute(sql`DELETE FROM app_sites WHERE id = ${s.id}`);
}

/**
 * Remove what was abandoned more than ABANDONED_MS ago: sites that never became
 * a release's or whose releases are gone, and objects of a site that has no row.
 * Run by the region's leader; what fails is tried again by the next run.
 */
export async function sweepSites(now = Date.now()): Promise<{ sites: number; strays: number }> {
  const cutoff = now - ABANDONED_MS;
  const out = { sites: 0, strays: 0 };
  const attempt = async (what: string, work: () => Promise<void>) => {
    try { await work(); return 1; } catch (e: any) { console.warn(`[apps] sweep of ${what}: ${e?.message ?? e}`); return 0; }
  };
  const unused = await db.execute(sql`
    SELECT s.id, s.org_id FROM app_sites s
     WHERE s.created_at < ${new Date(cutoff).toISOString()}::timestamptz
       AND NOT EXISTS (SELECT 1 FROM app_deployments d WHERE d.app_id = s.app_id AND d.site_id = s.id AND d.template_deleted_at IS NULL)
     ORDER BY s.created_at LIMIT 500`) as any[];
  for (const s of unused) out.sites += await attempt(s.id, () => removeSite({ id: s.id, orgId: s.org_id }));

  const st = siteStorage();
  const foldersOf = async function* (prefix: string): AsyncGenerator<string[]> {
    for (let after: string | undefined; ;) {
      const page = await st.list(prefix, { folders: true, after });
      yield page.folders;
      if (!(after = page.next)) return;
    }
  };
  for await (const orgs of foldersOf(SITES)) for (const org of orgs) for await (const page of foldersOf(org)) {
    // Only what is certainly a site's, and certainly old: its id says when it was made.
    const old = page.flatMap((folder) => {
      const id = folder.slice(org.length, -1);
      const born = SITE_ID.exec(id);
      return born && decodeTime(born[1]!) < cutoff ? [{ id, folder }] : [];
    });
    if (!old.length) continue;
    const known = new Set((await db.execute(sql`SELECT id FROM app_sites WHERE id IN (${sql.join(old.map((x) => sql`${x.id}`), sql`, `)})`) as any[]).map((r) => r.id));
    for (const x of old) if (!known.has(x.id)) out.strays += await attempt(x.folder, () => deletePrefix(x.folder));
  }
  if (out.sites || out.strays) console.log(`[apps] swept ${out.sites} unused static sites and ${out.strays} stray folders`);
  return out;
}
