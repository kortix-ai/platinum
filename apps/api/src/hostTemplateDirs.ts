// What the heartbeat tells a host about the template directories it holds:
// which ones no template row names (reapTemplates), and the S3 manifest of the
// ready ones (templateManifests). Both are answered for the names the host
// REPORTED, inside the query.
//
// They used to read the whole fleet's answer and filter it here. Prod
// 2026-11-05: 3,442 template rows, 5,420 distinct directory names, ~1,100 held
// per host, every host reporting every 30 s. The keep-set read returned ~440 KB
// of directory names per presence beat to reap nothing (no host held an
// orphan), and the manifest read ~270 KB to use ~280 rows of it: ~115 KB/s of
// PlanetScale egress (Frankfurt -> Paris, $0.06/GB) for answers a host's own
// list bounds to a few KB. Same statements, same snapshot, same decision; only
// the rows that cannot change the answer stay in the database.
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { dbGlobal, GLOBAL_DB_IS_SEPARATE } from './db/global';
import { pgTextArray } from './scheduler';

type Exec = Pick<typeof db, 'execute'>;

// The directory a template's rootfs lives in, as the host names it in
// templatePresence: the path component right after `/templates/` in
// rootfs_path (`/var/platinum/data/templates/<dir>/rootfs.ext4` → `<dir>`).
// Empty when rootfs_path has no `/templates/` segment (legacy `/x/rootfs.ext4`
// fixtures), so callers can filter it out.
const templateDirFromRootfsPath = sql`split_part(split_part(rootfs_path, '/templates/', 2), '/', 1)`;

// How a fresh build names its directory: `org__name`, or the bare name for a
// global (org-less) template.
const templateDirFromName = sql`CASE WHEN org_id IS NULL THEN name ELSE lower(org_id) || '__' || name END`;

/**
 * The names in `present` that NO template row names, in `present`'s order.
 *
 * The keep-set is keyed TWO ways, and both are load-bearing. `org__name` is how
 * a fresh build names its directory — but a template's on-disk dir is whatever
 * `rootfs_path` says, and the two drift the moment a template is renamed (Kortix
 * CI: 25 ready `kortix-ci-v14-*` rows whose rootfs_path still points at
 * `…__kortix-ci-v12-*-base/`). A dir named by ANY row's rootfs_path is not an
 * orphan.
 *
 * Fail-closed: when the keep-set is empty (no template rows at all) nothing is
 * an orphan, so a broken or emptied table can never tell a host to wipe its
 * templates. That guard is evaluated in the same statement as the keep-set.
 *
 * Outside the home region `templates` is a replicated copy, and a copy that
 * lags reads as "no row". So there it only nominates: the host deletes a
 * directory once the home database has no row for it either. Prod 2026-12-20:
 * us-east's copy had been frozen for 27 h, and each heartbeat deleted the
 * output directory of the template being built (`truncate: cannot open
 * …/rootfs.ext4`), on every retry. The home database is asked only about the
 * nominees, so a beat without one costs no cross-region read; when it cannot
 * answer this throws, and the caller reaps nothing.
 */
export async function orphanTemplateDirs(present: readonly string[], exec: Exec = db): Promise<string[]> {
  const orphans = await dirsWithoutRow(present, exec);
  return GLOBAL_DB_IS_SEPARATE ? dirsWithoutRow(orphans, dbGlobal) : orphans;
}

async function dirsWithoutRow(present: readonly string[], exec: Exec): Promise<string[]> {
  if (present.length === 0) return [];
  const rows = await exec.execute(sql`
    WITH keep AS (
      SELECT ${templateDirFromName} AS dir FROM templates
      UNION ALL
      SELECT ${templateDirFromRootfsPath} AS dir FROM templates
       WHERE ${templateDirFromRootfsPath} <> ''
    )
    SELECT p.dir
      FROM unnest(${pgTextArray([...new Set(present)])}::text[]) AS p(dir)
     WHERE EXISTS (SELECT 1 FROM keep)
       AND NOT EXISTS (SELECT 1 FROM keep k WHERE k.dir = p.dir)`) as unknown as Array<{ dir: string }>;
  const orphan = new Set(rows.map((r) => r.dir));
  return present.filter((n) => orphan.has(n));
}

/**
 * The manifest key of each name in `present` that a ready, chunked template's
 * directory is called — by `org__name` or by its rootfs_path dir, the same two
 * keys as the keep-set, so a renamed template's rootfs stays evictable under
 * the directory the host actually holds. In `present`'s order.
 *
 * Only rows naming a reported directory are returned. Every other row could
 * only have filled a map entry no reported name is ever looked up under, so the
 * answer is the one the whole-table read gave. path_dir comes back NULL when it
 * equals dir (the common, never-renamed case): setting the same key under the
 * same name twice in a row is the same map as setting it once.
 */
export async function templateManifestsFor(
  present: readonly string[],
  exec: Exec = db,
): Promise<Array<{ name: string; manifestS3Key: string }>> {
  if (present.length === 0) return [];
  const rows = await exec.execute(sql`
    WITH p AS (SELECT unnest(${pgTextArray([...new Set(present)])}::text[]) AS name)
    SELECT t.key, t.dir, NULLIF(t.path_dir, t.dir) AS path_dir
      FROM (SELECT manifest_s3_key AS key,
                   ${templateDirFromName} AS dir,
                   ${templateDirFromRootfsPath} AS path_dir
              FROM templates
             WHERE state = 'ready' AND manifest_s3_key IS NOT NULL) t
     WHERE t.dir IN (SELECT name FROM p) OR t.path_dir IN (SELECT name FROM p)`) as unknown as Array<{ key: string | null; dir: string | null; path_dir: string | null }>;
  const byDir = new Map<string, string>();
  for (const r of rows) {
    if (!r.key) continue;
    if (r.dir) byDir.set(r.dir, r.key);
    if (r.path_dir) byDir.set(r.path_dir, r.key);
  }
  const out: Array<{ name: string; manifestS3Key: string }> = [];
  for (const n of present) {
    const k = byDir.get(n);
    if (k) out.push({ name: n, manifestS3Key: k });
  }
  return out;
}
