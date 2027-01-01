// GitHub's repository id on every runner_repos row.
//
// A repository is GitHub's numeric id; a row written before Platinum recorded
// ids (an import, an installation listing that predates the column) asks
// GitHub once (GET /repos/{full_name}, as the installation that grants it)
// and keeps the answer's id. A redirect is a rename (or transfer) on GitHub:
// the id is still this row's repository, and the row then takes the name
// GitHub gives it by the same rule as an installation sync (service.ts
// carryRenames), merging into a row already under that name. Rows without an
// installation have no credential and are not asked.
//
// Rate-limited (a pause between calls, a cap per pass), idempotent (a row
// with an id is never asked), and a row GitHub could not answer for is logged
// once and asked again a day later. Region leader only (service loops).

import { and, eq, isNull } from 'drizzle-orm';
import { db, sql } from '../db/client';
import { GitHubError } from '../github/client';
import { installationGh, type GhFn } from './github';
import { runnerRepos } from './schema';
import { carryRenames } from './service';
import { backfillAgain } from './repoIdBackfill';

/** GitHub calls per pass, and the pause between them: well under any installation's rate limit. */
export const FILL_PER_PASS = 50;
export const FILL_PAUSE_MS = 1_000;
/** A row GitHub could not answer for is asked again after this. */
export const FILL_RETRY_MS = 24 * 60 * 60_000;

type Answer = { full_name?: string; id?: number; owner?: { id?: number }; default_branch?: string };

// `${org}\n${name}` -> when GitHub last could not answer for it.
const unresolved = new Map<string, number>();
const warned = new Set<string>();
/** Tests: forget what was tried and warned about. */
export const resetRepoIdFill = () => { unresolved.clear(); warned.clear(); };

let pause = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
/** Tests: no real pauses. */
export const setFillPause = (fn: (ms: number) => Promise<void>) => { pause = fn; };

const warnOnce = (key: string, msg: string) => {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(`[runners] ${msg}`);
};

/** One pass. Returns how many rows got an id, how many could not be resolved, and the renames it applied. */
export async function fillRepoRowIds(opts: { signal?: AbortSignal; now?: number; ghFor?: (installationId: number) => GhFn } = {}) {
  const out = { filled: 0, unresolved: 0, renamed: [] as Array<{ org_id: string; from: string; to: string }> };
  const now = opts.now ?? Date.now();
  const ghFor = opts.ghFor ?? installationGh;
  const rows = await sql<Array<{ org_id: string; full_name: string; installation_id: string }>>`
    SELECT org_id, full_name, installation_id FROM runner_repos
    WHERE repo_id IS NULL AND installation_id IS NOT NULL ORDER BY added_at, full_name`;
  const todo = rows.filter(r => (unresolved.get(`${r.org_id}\n${r.full_name}`) ?? -Infinity) + FILL_RETRY_MS <= now).slice(0, FILL_PER_PASS);
  for (const [i, r] of todo.entries()) {
    if (opts.signal?.aborted) break;
    if (i) await pause(FILL_PAUSE_MS);
    const key = `${r.org_id}\n${r.full_name}`;
    const fail = (why: string) => {
      unresolved.set(key, now);
      out.unresolved++;
      warnOnce(`${key}\n${why}`, `repository id not learned from GitHub for ${r.org_id} ${r.full_name}: ${why}; the row keeps matching by name`);
    };
    let a: Answer;
    try {
      a = await ghFor(Number(r.installation_id))<Answer>('GET', `/repos/${r.full_name}`);
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      fail(e.status === 404 ? 'GitHub does not know the name (deleted, or no access)' : `GitHub answered ${e.status}`);
      continue;
    }
    if (typeof a.id !== 'number' || typeof a.full_name !== 'string') { fail('no id in the answer'); continue; }
    // GitHub names are case-insensitive: one name is one repository at a time.
    const same = a.full_name.toLowerCase() === r.full_name.toLowerCase();
    const id = a.id, current = a.full_name;
    // One row per repository: a row of the org that has the id already is
    // this repository under another name, merged by the next sync's rename.
    const [twin] = await sql<Array<{ full_name: string }>>`
      SELECT full_name FROM runner_repos WHERE org_id = ${r.org_id} AND repo_id = ${id} LIMIT 1`;
    if (twin) { fail(`another row of the org (${twin.full_name}) has its id ${id}`); continue; }
    const set = await db.transaction(async (tx) => {
      const won = await tx.update(runnerRepos).set({
        repoId: id,
        ...(same && typeof a.owner?.id === 'number' ? { ownerId: a.owner.id } : {}),
      }).where(and(eq(runnerRepos.orgId, r.org_id), eq(runnerRepos.fullName, r.full_name), isNull(runnerRepos.repoId)))
        .returning({ fullName: runnerRepos.fullName });
      if (!won.length) return false;
      if (same && a.default_branch) {
        await tx.update(runnerRepos).set({ defaultBranch: a.default_branch })
          .where(and(eq(runnerRepos.orgId, r.org_id), eq(runnerRepos.fullName, r.full_name), isNull(runnerRepos.defaultBranch)));
      }
      // Every row of the org with this id now takes GitHub's current name (merging a duplicate).
      await carryRenames(tx, r.org_id, [{ id, full_name: current }]);
      return true;
    });
    if (!set) continue;   // filled meanwhile (a sync, a webhook)
    out.filled++;
    unresolved.delete(key);
    if (!same) out.renamed.push({ org_id: r.org_id, from: r.full_name, to: current });
  }
  // Rows of history by these names may now take the id.
  if (out.filled) backfillAgain();
  return out;
}

/** The one-row-per-repository index on runner_repos (schema.ts runner_repos_org_repo_id_key). */
export const REPO_ID_INDEX = 'runner_repos_org_repo_id_key';

/**
 * Build REPO_ID_INDEX when apps/api/migrations/2026-11-23-runner-repo-id-indexes.sql could not (rows sharing an id then)
 * and the rows now allow it: concurrently, so runner_repos keeps taking
 * writes. One a failed build left invalid is dropped and built again.
 * Returns what it found or did.
 */
export async function ensureRepoIdIndex(): Promise<'present' | 'built' | 'duplicates'> {
  const [idx] = await sql<Array<{ valid: boolean }>>`
    SELECT i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
    WHERE c.relname = ${REPO_ID_INDEX} AND c.relnamespace = 'public'::regnamespace`;
  if (idx?.valid) return 'present';
  const dup = await sql`
    SELECT 1 FROM runner_repos WHERE repo_id IS NOT NULL GROUP BY org_id, repo_id HAVING count(*) > 1 LIMIT 1`;
  if (dup.length) {
    warnOnce('index-duplicates', `${REPO_ID_INDEX} not built: runner_repos has rows sharing a repository id (the next sync's rename merges them)`);
    return 'duplicates';
  }
  if (idx) await sql.unsafe(`DROP INDEX CONCURRENTLY IF EXISTS "${REPO_ID_INDEX}"`);
  await sql.unsafe(`CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "${REPO_ID_INDEX}" ON runner_repos (org_id, repo_id) WHERE repo_id IS NOT NULL`);
  return 'built';
}
