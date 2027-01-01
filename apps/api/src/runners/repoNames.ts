// What the dashboard calls a repository: its current name.
//
// A repository is GitHub's repository id; its name is a label that can change.
// A rename on GitHub renames the org's runner_repos row and every history row
// that names it in place (service.ts carryRenames). Test history also carries
// the id (runner_test_*.repo_id), so a row resolves to its repository by id
// first: the row's own repo_id, else the id of the org's runner_repos row of
// that name. The current name of an id is the org's runner_repos row with it,
// the enabled one first, then the newest. Without an id, the stored name
// stands.
//
// `aliases` (names a rename retired, with the id they had) are an input of
// the pure resolution for callers that hold them; the org's own read passes
// none, since renames here move every row.

import { sql } from '../db/client';

// A postgres.js fragment (the client's own types do not name one).
type Frag = any;

type RepoRow = { full_name: string; repo_id: string | number | null; enabled: boolean; added_at: string | number };
type AliasRow = { full_name: string; repo_id: string | number; retired_at: string | number };

/** A row's repository as the dashboard shows it. */
export type CurrentRepo = { repo: string; repoId: number | null };

export type RepoNames = {
  /** The current name and id of the repository a row stored as `name` (with `repoId` when it has one; `at` when it was written) belongs to. */
  of(name: string, repoId?: number | string | null, at?: number | string | null): CurrentRepo;
  /** Every stored name and id rows of the repository now called `name` carry, for a filter. */
  namesOf(name: string): { names: string[]; ids: number[] };
  /** The current name of repository `id`, or null when the org has no row with it. */
  nameOf(id: number): string | null;
  /** Every name this org's rows may carry, with the repository id it stands for now. */
  idsByName(): Record<string, number>;
};

const num = (v: number | string | null | undefined) => v == null ? null : Number(v);

/** The name resolution for one org: its runner_repos rows, read once. */
export async function repoNames(orgId: string): Promise<RepoNames> {
  const repos = await sql<RepoRow[]>`
    SELECT full_name, repo_id, enabled, (extract(epoch FROM added_at) * 1000)::float8 AS added_at
    FROM runner_repos WHERE org_id = ${orgId}`;
  return buildRepoNames(repos);
}

/** The resolution over given rows (tests, and callers that already hold them). */
export function buildRepoNames(repos: readonly RepoRow[], aliases: readonly AliasRow[] = []): RepoNames {
  const byName = new Map<string, { id: number | null; addedAt: number }>();
  const current = new Map<number, { name: string; enabled: boolean; addedAt: number }>();
  const namesById = new Map<number, Set<string>>();
  const addName = (id: number, name: string) => {
    let s = namesById.get(id);
    if (!s) namesById.set(id, s = new Set());
    s.add(name);
  };
  for (const r of repos) {
    const id = num(r.repo_id), addedAt = Number(r.added_at);
    byName.set(r.full_name.toLowerCase(), { id, addedAt });
    if (id === null) continue;
    addName(id, r.full_name);
    const c = current.get(id);
    if (!c || (r.enabled && !c.enabled) || (r.enabled === c.enabled && (addedAt > c.addedAt || (addedAt === c.addedAt && r.full_name < c.name)))) {
      current.set(id, { name: r.full_name, enabled: r.enabled, addedAt });
    }
  }
  // A name can have been retired more than once (reused, renamed away again): oldest first.
  const retired = new Map<string, Array<{ id: number; at: number }>>();
  for (const a of [...aliases].sort((x, y) => Number(x.retired_at) - Number(y.retired_at))) {
    const k = a.full_name.toLowerCase();
    (retired.get(k) ?? retired.set(k, []).get(k)!).push({ id: Number(a.repo_id), at: Number(a.retired_at) });
  }
  for (const a of aliases) addName(Number(a.repo_id), a.full_name);

  /** The id `name` meant at `at`: its row's, unless that row is newer than the row and the name was retired before. */
  const idOfName = (name: string, at: number | null): number | null => {
    const k = name.toLowerCase();
    const row = byName.get(k);
    const old = retired.get(k);
    if (row?.id != null && (!old || at === null || row.addedAt <= at)) return row.id;
    if (old) {
      // The first retirement at or after the row was written: the name was that repository's then.
      const hit = at === null ? old[old.length - 1] : old.find(a => a.at >= at) ?? (row?.id == null ? old[old.length - 1] : undefined);
      if (hit) return hit.id;
    }
    return row?.id ?? null;
  };

  return {
    of(name, repoId, at) {
      const id = num(repoId) ?? idOfName(name, num(at));
      return { repo: (id !== null ? current.get(id)?.name : undefined) ?? name, repoId: id };
    },
    namesOf(name) {
      const id = idOfName(name, null);
      if (id === null) return { names: [name], ids: [] };
      // A retired name another repository has taken since is that repository's now.
      const names = [...(namesById.get(id) ?? [])].filter(n => {
        const row = byName.get(n.toLowerCase());
        return !row || row.id === null || row.id === id;
      });
      if (!names.includes(name)) names.push(name);
      return { names, ids: [id] };
    },
    nameOf(id) {
      return current.get(Number(id))?.name ?? null;
    },
    idsByName() {
      const out: Record<string, number> = {};
      for (const a of aliases) out[a.full_name] = Number(a.repo_id);
      for (const r of repos) if (r.repo_id != null) out[r.full_name] = Number(r.repo_id);
      return out;
    },
  };
}

/** The current-name link for a stored github.com URL: its `owner/name` prefix replaced. */
export function relinkRepo(url: string | null, stored: string, current: string): string | null {
  if (!url || stored === current) return url;
  const prefix = `https://github.com/${stored}/`;
  if (url.toLowerCase().startsWith(prefix.toLowerCase())) return `https://github.com/${current}/${url.slice(prefix.length)}`;
  if (url.toLowerCase() === prefix.slice(0, -1).toLowerCase()) return `https://github.com/${current}`;
  return url;
}

/**
 * A filter on a repository column for rows of the repositories now called
 * `names`: a row with an id matches by it, a row without by any name its
 * repository has had. `idCol` is omitted for a table without repo_id. `q`: the
 * tag to build it with (a transaction's: the pool's own cannot compose fragments).
 */
export function repoFilter(r: RepoNames, names: readonly string[], col: string, idCol?: string, q: any = sql): Frag {
  const all = new Set<string>(), ids = new Set<number>();
  for (const n of names) {
    const m = r.namesOf(n);
    for (const x of m.names) all.add(x);
    for (const x of m.ids) ids.add(x);
  }
  const byName = q`${q(col)} IN ${q([...all])}`;
  if (!idCol || !ids.size) return byName;
  return q`(${q(idCol)} IN ${q([...ids])} OR (${q(idCol)} IS NULL AND ${byName}))`;
}
