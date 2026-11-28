// One-time import of runner history from the CI-runner service's own database
// (the source) into Platinum's runner tables (src/runners/schema.ts).
//
//   cd apps/api
//   SOURCE_DATABASE_URL=… DATABASE_URL=… bun scripts/runners-import.ts --orgs map.json            # dry run
//   SOURCE_DATABASE_URL=… DATABASE_URL=… bun scripts/runners-import.ts --orgs map.json --execute
//   …                                                    --orgs map.json --execute --since 2026-11-22T10:00:00Z
//
// --orgs     JSON object: source org id -> Platinum org id, e.g. {"1": "org_abc"}.
//            Nothing is guessed: rows of a source org not in the file are
//            skipped and counted. Every Platinum org it names must exist.
// --dry-run  (the default) read both sides and print, per table, what would
//            be inserted, updated, left alone and skipped, with reasons. Writes nothing.
// --execute  write. Each batch is one destination transaction.
// --since    ISO time or epoch ms: runs and jobs updated, VMs finished (or
//            created) and spawn failures recorded at or after it. Installations
//            and repositories are always read in full (one row each).
// --batch N  rows per page (default 1000). Memory is one page plus the
//            installation ids per org.
// --repo-id  one GitHub repository id: only that repository's rows (its
//            installation, its repos rows under every name it had, and the
//            runs, jobs, VMs and spawn failures recorded under those names or
//            that id). The cutover (scripts/runners-cutover.ts) moves one
//            repository at a time this way.
// --json     print the summary as JSON instead of a table.
//
// Zero downtime: run it with --execute while the source keeps serving, then
// again with --since (the start time the previous run printed) until the
// cutover; each run catches up the rows written since. Re-running is safe:
// every row is upserted on its Platinum key (GitHub ids plus org), a row that
// matches is left alone, and a run or job is only overwritten by a newer
// source version (updated_at), so a row Platinum itself wrote later wins.
//
// The source is opened read-only (default_transaction_read_only), so no
// statement of this script can write to it.
//
// Mapping (source -> Platinum):
//   installations (+ installation_links) -> runner_installations, link_method 'legacy',
//     linked_by NULL (source users are not Platinum users). An installation
//     Platinum already links to another org is skipped.
//   repos     -> runner_repos (with its sticky disk and debug-hold settings, from
//     the source's org_settings and sticky_repos: repoSettingsReader), always disabled: a repository is served by one
//     system at a time and is switched on in Platinum one by one at cutover.
//     The summary lists the ones the source has enabled. A re-run never
//     changes an existing row's enabled state, nor replaces the installation
//     Platinum already has for it. A row whose repository id Platinum holds
//     under another name (renamed since) is skipped. A parked rename row
//     (`name~<id>`) is skipped. A repository whose installation did not land
//     in the same Platinum org keeps no installation.
//   runs      -> runner_runs, as recorded.
//   jobs      -> runner_jobs, labels as recorded (the old label prefix is an alias).
//   runners   -> runner_vms, finished ones only (done/failed): a live VM is the
//     source's to reap; a later --since run imports it once it finishes.
//   spawn_failures -> runner_spawn_failures, id rsf_import_<source id>.
//   Times are epoch milliseconds in the source and timestamptz here.

import postgres from 'postgres';
import { readFileSync } from 'node:fs';

type Sql = ReturnType<typeof postgres>;
type Row = Record<string, unknown>;

export type TableStats = {
  read: number; insert: number; update: number; unchanged: number;
  newer: number;                    // Platinum's row is newer than the source's: kept
  skip: Record<string, number>;     // not imported, by reason
  notes: Record<string, number>;    // imported with a change, by reason
  enabledInSource?: string[];       // runner_repos: "<Platinum org> <owner/name>" the source serves
};
export type Summary = { mode: 'dry-run' | 'execute'; since: string | null; startedAt: string; tables: Record<string, TableStats> };

const LIVE_VM_STATES = new Set(['creating', 'booting', 'idle', 'busy', 'reaping']);
const DONE_VM_STATES = new Set(['done', 'failed']);
const PARKED = /~\d+$/;

/** Source columns read, per table. Checked before anything is read. */
const SOURCE_COLUMNS: Record<string, string[]> = {
  orgs: ['id', 'slug', 'name'],
  installations: ['id', 'org_id', 'account_login', 'account_id', 'account_type', 'created_at', 'suspended_at'],
  repos: ['full_name', 'org_id', 'private', 'installation_id', 'owner_type', 'enabled', 'added_at', 'repo_id', 'owner_id', 'default_branch'],
  runs: ['id', 'org_id', 'repo', 'workflow', 'run_number', 'run_attempt', 'event', 'title', 'actor', 'actor_avatar', 'head_branch',
    'head_sha', 'pr_number', 'status', 'conclusion', 'html_url', 'created_at', 'started_at', 'completed_at', 'updated_at'],
  jobs: ['id', 'org_id', 'run_id', 'repo', 'workflow', 'name', 'label', 'status', 'conclusion', 'html_url', 'head_branch', 'head_sha',
    'created_at', 'started_at', 'completed_at', 'runner_name', 'sandbox_id', 'seen_at', 'seen_via', 'updated_at'],
  runners: ['sandbox_id', 'org_id', 'repo', 'label', 'runner_name', 'state', 'created_at', 'ready_at', 'finished_at', 'reason', 'job_id',
    'pool_requested', 'pool', 'gh_runner_id', 'busy_at', 'held_at', 'decided_at', 'create_requested_at', 'running_at', 'spawn_why', 'guest_vcpu'],
  spawn_failures: ['id', 'org_id', 't', 'repo', 'label', 'sandbox_id', 'attempts', 'reason'],
};
// Optional: who linked each installation and how (absent before the source had onboarding).
const LINK_COLUMNS = ['installation_id', 'repository_selection', 'linked_at', 'suspended_repos'];

/** How a destination table is written. */
type Target = {
  table: string;
  key: string[];
  cols: string[];              // every column the importer inserts
  update: string[];            // the columns an existing row takes from the source
  keepDest?: string[];         // of those, the ones whose existing non-null value is kept
  globalKey?: boolean;         // the key has no org in it: a row of another org is a conflict
  newerBy?: string;            // only a strictly newer source row overwrites
};

const TARGETS = {
  installations: {
    table: 'runner_installations', key: ['installation_id'], globalKey: true,
    cols: ['installation_id', 'org_id', 'account_login', 'account_id', 'account_type', 'repository_selection', 'link_method',
      'linked_by', 'linked_at', 'suspended_at', 'suspended_repos', 'created_at'],
    update: ['account_login', 'account_id', 'account_type', 'repository_selection', 'suspended_at', 'suspended_repos'],
  },
  repos: {
    table: 'runner_repos', key: ['org_id', 'full_name'],
    cols: ['org_id', 'full_name', 'repo_id', 'owner_id', 'owner_type', 'private', 'default_branch', 'installation_id', 'enabled', 'added_at',
      'sticky_disk', 'debug_hold_minutes'],
    // Not `enabled` nor the settings: Platinum owns them once the row exists.
    update: ['repo_id', 'owner_id', 'owner_type', 'private', 'default_branch', 'installation_id'],
    // The installation Platinum links (through its runner App) is Platinum's once set.
    keepDest: ['installation_id'],
  },
  runs: {
    table: 'runner_runs', key: ['org_id', 'id'], newerBy: 'updated_at',
    cols: ['org_id', 'id', 'repo', 'workflow', 'run_number', 'run_attempt', 'event', 'title', 'actor', 'actor_avatar', 'head_branch',
      'head_sha', 'pr_number', 'status', 'conclusion', 'html_url', 'created_at', 'started_at', 'completed_at', 'updated_at'],
    update: ['repo', 'workflow', 'run_number', 'run_attempt', 'event', 'title', 'actor', 'actor_avatar', 'head_branch', 'head_sha',
      'pr_number', 'status', 'conclusion', 'html_url', 'created_at', 'started_at', 'completed_at', 'updated_at'],
  },
  jobs: {
    table: 'runner_jobs', key: ['org_id', 'id'], newerBy: 'updated_at',
    cols: ['org_id', 'id', 'run_id', 'repo', 'workflow', 'name', 'label', 'status', 'conclusion', 'html_url', 'head_branch', 'head_sha',
      'created_at', 'started_at', 'completed_at', 'runner_name', 'sandbox_id', 'seen_at', 'seen_via', 'updated_at'],
    update: ['run_id', 'repo', 'workflow', 'name', 'label', 'status', 'conclusion', 'html_url', 'head_branch', 'head_sha',
      'created_at', 'started_at', 'completed_at', 'runner_name', 'sandbox_id', 'seen_at', 'seen_via', 'updated_at'],
  },
  vms: {
    table: 'runner_vms', key: ['sandbox_id'], globalKey: true,
    cols: ['sandbox_id', 'org_id', 'repo', 'label', 'runner_name', 'state', 'decided_at', 'created_at', 'create_requested_at',
      'running_at', 'ready_at', 'busy_at', 'held_at', 'finished_at', 'reason', 'spawn_why', 'job_id', 'gh_runner_id',
      'pool_requested', 'pool', 'guest_vcpu'],
    update: ['repo', 'label', 'runner_name', 'state', 'decided_at', 'created_at', 'create_requested_at', 'running_at', 'ready_at',
      'busy_at', 'held_at', 'finished_at', 'reason', 'spawn_why', 'job_id', 'gh_runner_id', 'pool_requested', 'pool', 'guest_vcpu'],
  },
  spawn_failures: {
    table: 'runner_spawn_failures', key: ['id'], globalKey: true,
    cols: ['id', 'org_id', 'failed_at', 'repo', 'label', 'sandbox_id', 'attempts', 'reason', 'job_id'],
    update: ['failed_at', 'repo', 'label', 'sandbox_id', 'attempts', 'reason'],
  },
} satisfies Record<string, Target>;

const ms = (v: unknown): string | null => (v == null ? null : new Date(Number(v)).toISOString());
const q = (c: string) => `"${c}"`;
const tuple = (alias: string, cols: string[]) => `(${cols.map((c) => `${alias}.${q(c)}`).join(', ')})`;
/** Parameter `$n`, a JSON array of strings, as a Postgres text[] (the caller casts it further). */
const arr = (n: number) => `ARRAY(SELECT jsonb_array_elements_text($${n}::text::jsonb))`;

function newStats(): TableStats {
  return { read: 0, insert: 0, update: 0, unchanged: 0, newer: 0, skip: {}, notes: {} };
}
const bump = (m: Record<string, number>, reason: string, n = 1) => { m[reason] = (m[reason] ?? 0) + n; };
const skip = (s: TableStats, reason: string) => bump(s.skip, reason);

/**
 * Classify one batch against the destination (insert / update / unchanged /
 * kept because Platinum's row is newer / held by another org), and in execute
 * mode upsert it. The upsert's WHERE repeats every guard, so a row that
 * changed between the two statements is still never written across orgs or
 * backwards in time.
 */
async function writeBatch(dst: Sql, t: Target, rows: Row[], s: TableStats, execute: boolean): Promise<Set<string> | void> {
  if (rows.length === 0) return;
  const payload = JSON.stringify(rows);
  const src = `jsonb_populate_recordset(null::${t.table}, $1::text::jsonb)`;
  const on = t.key.map((k) => `d.${q(k)} = i.${q(k)}`).join(' AND ');
  const newer = (a: string, b: string) => (t.newerBy ? `${a}.${q(t.newerBy)} > ${b}.${q(t.newerBy)}` : 'true');
  const keep = new Set(t.keepDest ?? []);
  // What the row would hold after the update: the source's columns, except a kept column's existing value.
  const incoming = (src: string, cur: string) =>
    `(${t.update.map((c) => (keep.has(c) ? `COALESCE(${cur}.${q(c)}, ${src}.${q(c)})` : `${src}.${q(c)}`)).join(', ')})`;
  const differs = (cur: string, src: string) => `${tuple(cur, t.update)} IS DISTINCT FROM ${incoming(src, cur)}`;
  const k0 = q(t.key[0]!);
  const run = async (tx: Sql) => {
    const [c] = await tx.unsafe(`
      SELECT count(*) FILTER (WHERE d.${k0} IS NULL)::int AS ins,
             count(*) FILTER (WHERE d.${k0} IS NOT NULL AND d.org_id IS DISTINCT FROM i.org_id)::int AS other,
             count(*) FILTER (WHERE d.org_id = i.org_id AND ${differs('d', 'i')} AND ${newer('i', 'd')})::int AS upd,
             count(*) FILTER (WHERE d.org_id = i.org_id AND ${differs('d', 'i')} AND NOT (${newer('i', 'd')}))::int AS newer
      FROM ${src} i LEFT JOIN ${t.table} d ON ${on}`, [payload]);
    s.insert += c!.ins;
    s.update += c!.upd;
    s.newer += c!.newer;
    if (c!.other) bump(s.skip, 'its key is held by another Platinum org', c!.other);
    s.unchanged += rows.length - c!.ins - c!.upd - c!.newer - c!.other;
    if (!execute) return;
    const target = q(t.table);
    await tx.unsafe(`
      INSERT INTO ${t.table} (${t.cols.map(q).join(', ')})
      SELECT ${t.cols.map(q).join(', ')} FROM ${src}
      ON CONFLICT (${t.key.map(q).join(', ')}) DO UPDATE SET ${t.update.map((c) =>
        `${q(c)} = ${keep.has(c) ? `COALESCE(${target}.${q(c)}, excluded.${q(c)})` : `excluded.${q(c)}`}`).join(', ')}
      WHERE ${target}.org_id = excluded.org_id AND ${differs(target, 'excluded')} AND ${newer('excluded', target)}`, [payload]);
  };
  if (execute) await dst.begin((tx) => run(tx as unknown as Sql));
  else await run(dst);
}

/** Keyset pages over a source table, in key order: one page in memory at a time. */
async function* pages(src: Sql, from: string, key: string, where: string, params: unknown[], batch: number, cols: string): AsyncGenerator<Row[]> {
  let last: string | null = null;
  for (;;) {
    const after = last == null ? '' : ` AND x.${key} > $${params.length + 1}`;
    const rows: Row[] = await src.unsafe(
      `SELECT ${cols} FROM ${from} WHERE (${where})${after} ORDER BY x.${key} LIMIT ${batch}`,
      (last == null ? params : [...params, last]) as never[]);
    if (rows.length === 0) return;
    yield rows;
    if (rows.length < batch) return;
    last = String(rows[rows.length - 1]![key]);
  }
}

export type Options = {
  sourceUrl: string; destUrl: string; orgMap: Record<string, string>;
  execute: boolean; since: Date | null; batch: number; log?: (line: string) => void;
  /** Only this GitHub repository id's rows (--repo-id). */
  repoId?: string | null;
};

/** The source's default hold, and Platinum's ceiling on one (runners/debugShell.ts MAX_HOLD_MINUTES). */
const SOURCE_HOLD_MINUTES = 15;
const MAX_HOLD_MINUTES = 60;

/**
 * A repository's sticky disk and debug-hold settings as the source has them:
 *   sticky_disk         sticky.enabled is not off, and the repository opted in
 *                       (sticky_repos, by id or by name) or, with no row for it,
 *                       sticky.allRepos is on
 *   debug_hold_minutes  ssh.holdOnFailure is on, or ssh.holdRepos lists it (by
 *                       name or id:<repository id>): ssh.holdMinutes (default 15),
 *                       at most 60; else 0
 */
export async function repoSettingsReader(src: Sql, cols: Map<string, Set<string>>) {
  const has = (t: string, cs: string[]) => cs.every((c) => cols.get(t)?.has(c));
  const orgSet = new Map<string, Map<string, unknown>>();
  if (has('org_settings', ['org_id', 'feature', 'key', 'value'])) {
    for (const r of await src<{ org_id: string; k: string; value: unknown }[]>`
      SELECT org_id::text, feature || '.' || key AS k, value FROM org_settings WHERE feature IN ('sticky', 'ssh')`) {
      (orgSet.get(r.org_id) ?? orgSet.set(r.org_id, new Map()).get(r.org_id)!).set(r.k, r.value);
    }
  }
  const optIn = new Map<string, boolean>();   // `${org}\n${name}` and `${org}\nid:${repo_id}`
  if (has('sticky_repos', ['org_id', 'repo', 'enabled'])) {
    const withId = has('sticky_repos', ['repo_id']);
    for (const r of await src.unsafe<{ org_id: string; repo: string; repo_id: string | null; enabled: boolean }[]>(
      `SELECT org_id::text, repo, ${withId ? 'repo_id::text' : 'NULL::text AS repo_id'}, enabled FROM sticky_repos`)) {
      if (r.repo_id) optIn.set(`${r.org_id}\nid:${r.repo_id}`, r.enabled);
      optIn.set(`${r.org_id}\n${r.repo}`, r.enabled);
    }
  }
  return (org: string, name: string, repoId: string | null) => {
    const get = (k: string) => orgSet.get(org)?.get(k);
    const opted = (repoId ? optIn.get(`${org}\nid:${repoId}`) : undefined) ?? optIn.get(`${org}\n${name}`);
    const sticky = get('sticky.enabled') !== false && (opted ?? get('sticky.allRepos') === true);
    const listed = String(get('ssh.holdRepos') ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean)
      .some((e) => e === name.toLowerCase() || (repoId !== null && e === `id:${repoId}`));
    const hold = get('ssh.holdOnFailure') === true || listed;
    const minutes = Number(get('ssh.holdMinutes') ?? SOURCE_HOLD_MINUTES);
    return {
      sticky_disk: sticky,
      debug_hold_minutes: hold ? Math.min(MAX_HOLD_MINUTES, Math.max(1, Number.isFinite(minutes) ? Math.round(minutes) : SOURCE_HOLD_MINUTES)) : 0,
    };
  };
}

/**
 * One repository as the source records it: the names its rows have (parked
 * ones included: history recorded under a name stays under it) plus the names
 * a rename retired (repo_aliases, where the source has it), the orgs those
 * rows are in, and the installations that serve them.
 */
export async function repoScope(src: Sql, cols: Map<string, Set<string>>, repoId: string) {
  const rows = await src<{ full_name: string; org_id: string; installation_id: string | null }[]>`
    SELECT full_name, org_id::text, installation_id::text FROM repos WHERE repo_id = ${repoId}::bigint ORDER BY full_name`;
  const names = new Set(rows.map((r) => r.full_name));
  const orgs = new Set(rows.map((r) => r.org_id));
  if (['full_name', 'org_id', 'repo_id'].every((c) => cols.get('repo_aliases')?.has(c))) {
    for (const a of await src<{ full_name: string; org_id: string }[]>`
      SELECT full_name, org_id::text FROM repo_aliases WHERE repo_id = ${repoId}::bigint`) {
      names.add(a.full_name);
      orgs.add(a.org_id);
    }
  }
  return {
    names: [...names], orgs: [...orgs],
    installations: [...new Set(rows.flatMap((r) => (r.installation_id ? [r.installation_id] : [])))],
  };
}

export async function runImport(o: Options): Promise<Summary> {
  const log = o.log ?? (() => {});
  const startedAt = new Date();
  // Read-only at the session level: the server refuses any write this script could send.
  const src = postgres(o.sourceUrl, { max: 1, onnotice: () => {}, connection: { default_transaction_read_only: true, application_name: 'runners-import' } as never });
  const dst = postgres(o.destUrl, { max: 1, onnotice: () => {}, connection: { application_name: 'runners-import' } });
  try {
    // Refuse both URLs naming one database: the destination session's random
    // name is visible from the source only if they share it.
    const token = `runners-import-${crypto.randomUUID()}`;
    await dst.unsafe(`SET application_name = '${token}'`);
    const [shared] = await src`SELECT 1 FROM pg_stat_activity WHERE application_name = ${token} AND datname = current_database()`;
    if (shared) throw new Error('SOURCE_DATABASE_URL and DATABASE_URL are the same database');

    // Every column the importer reads must be there, before a single row is read.
    const have = await src<{ table_name: string; column_name: string }[]>`
      SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema()`;
    const cols = new Map<string, Set<string>>();
    for (const r of have) (cols.get(r.table_name) ?? cols.set(r.table_name, new Set()).get(r.table_name)!).add(r.column_name);
    const missing = Object.entries(SOURCE_COLUMNS).flatMap(([t, cs]) => cs.filter((c) => !cols.get(t)?.has(c)).map((c) => `${t}.${c}`));
    if (missing.length) throw new Error(`the source database lacks columns this importer reads: ${missing.join(', ')}`);
    const links = LINK_COLUMNS.every((c) => cols.get('installation_links')?.has(c));

    // One repository (--repo-id): every name it was recorded under (its rows,
    // and the names a rename retired), their orgs and installations.
    const scope = o.repoId ? await repoScope(src, cols, o.repoId) : null;
    /** The history tables' filter: the base WHERE, narrowed to the repository when scoped. */
    const scoped = (table: string, base: string, params: unknown[]): [string, unknown[]] => {
      if (!scope) return [base, params];
      const n = params.length;
      const byName = `x.repo = ANY(${arr(n + 2)})`;
      const byId = cols.get(table)?.has('repo_id') ? ` OR x.repo_id = $${n + 3}::bigint` : '';
      return [`(${base}) AND x.org_id = ANY(${arr(n + 1)}::bigint[]) AND (${byName}${byId})`,
        [...params, JSON.stringify(scope.orgs), JSON.stringify(scope.names), ...(byId ? [o.repoId] : [])]];
    };
    if (scope) log(`repository ${o.repoId}: ${scope.names.length ? scope.names.join(', ') : 'not in the source'}`);

    // The mapping: every source org named must exist, and every Platinum org too.
    const srcOrgs = new Map((await src<{ id: string; slug: string; name: string }[]>`SELECT id::text, slug, name FROM orgs ORDER BY id`)
      .map((r) => [r.id, r]));
    for (const id of Object.keys(o.orgMap)) if (!srcOrgs.has(id)) throw new Error(`--orgs names source org ${id}, which the source does not have`);
    const targets = [...new Set(Object.values(o.orgMap))];
    const found = new Map((await dst<{ id: string; name: string }[]>`SELECT id, name FROM bauth_organization WHERE id = ANY(${targets})`).map((r) => [r.id, r.name]));
    const absent = targets.filter((t) => !found.has(t));
    if (absent.length) throw new Error(`--orgs names Platinum orgs that do not exist: ${absent.join(', ')}`);
    for (const [s, p] of Object.entries(o.orgMap)) log(`org ${s} (${srcOrgs.get(s)!.slug}) -> ${p} (${found.get(p)})`);
    for (const [id, r] of srcOrgs) if (!o.orgMap[id]) log(`org ${id} (${r.slug}) is not mapped: its rows are skipped`);

    const tables: Record<string, TableStats> = {};
    const orgOf = (s: TableStats, sourceOrg: unknown): string | null => {
      const p = o.orgMap[String(sourceOrg)];
      if (!p) skip(s, `source org ${sourceOrg} not mapped`);
      return p ?? null;
    };
    const since = o.since ? o.since.getTime() : null;

    // Installations. Which ones end up in which Platinum org decides the repositories' links.
    const instOrg = new Map<string, string>();
    {
      const s = (tables.runner_installations = newStats());
      const sel = links
        ? `x.id, x.org_id, x.account_login, x.account_id, x.account_type, x.created_at, x.suspended_at,
           l.repository_selection, l.linked_at, l.suspended_repos`
        : `x.id, x.org_id, x.account_login, x.account_id, x.account_type, x.created_at, x.suspended_at,
           NULL::text AS repository_selection, NULL::bigint AS linked_at, NULL::text[] AS suspended_repos`;
      const from = links ? 'installations x LEFT JOIN installation_links l ON l.installation_id = x.id' : 'installations x';
      const [where, params] = scope ? [`x.id = ANY(${arr(1)}::bigint[])`, [JSON.stringify(scope.installations)]] : ['true', []];
      for await (const page of pages(src, from, 'id', where, params, o.batch, sel)) {
        s.read += page.length;
        const out: Row[] = [];
        for (const r of page) {
          const org = orgOf(s, r.org_id);
          if (!org) continue;
          out.push({
            installation_id: r.id, org_id: org, account_login: r.account_login, account_id: r.account_id, account_type: r.account_type,
            repository_selection: r.repository_selection, link_method: 'legacy', linked_by: null,
            linked_at: ms(r.linked_at ?? r.created_at), suspended_at: ms(r.suspended_at), suspended_repos: r.suspended_repos ?? [],
            created_at: ms(r.created_at),
          });
        }
        await writeBatch(dst, TARGETS.installations, out, s, o.execute);
        // Where each installation is (or, in a dry run, would be) in Platinum.
        const ids = out.map((r) => String(r.installation_id));
        const existing = await dst<{ id: string; org_id: string }[]>`
          SELECT installation_id::text AS id, org_id FROM runner_installations WHERE installation_id = ANY(${ids}::bigint[])`;
        const at = new Map(existing.map((r) => [r.id, r.org_id]));
        for (const r of out) instOrg.set(String(r.installation_id), at.get(String(r.installation_id)) ?? String(r.org_id));
      }
    }

    // Each repository's runner settings, from the source's per-org settings
    // (org_settings: sticky.enabled / sticky.allRepos, ssh.holdOnFailure /
    // ssh.holdRepos / ssh.holdMinutes) and its per-repository sticky opt-ins
    // (sticky_repos). Either table missing reads as the defaults: no sticky
    // disk, no hold.
    const settings = await repoSettingsReader(src, cols);

    {
      const s = (tables.runner_repos = { ...newStats(), enabledInSource: [] });
      const sel = 'x.full_name, x.org_id, x.private, x.installation_id, x.owner_type, x.enabled, x.added_at, x.repo_id, x.owner_id, x.default_branch';
      const [where, params] = scope ? ['x.repo_id = $1::bigint', [o.repoId]] : ['true', []];
      for await (const page of pages(src, 'repos x', 'full_name', where, params, o.batch, sel)) {
        s.read += page.length;
        const out: Row[] = [];
        // Repository ids Platinum already has a row for, by (org, id): one under another name is a rename since.
        const ids = page.filter((r) => r.repo_id != null).map((r) => String(r.repo_id));
        const held = new Map((await dst<{ k: string; full_name: string }[]>`
          SELECT org_id || ' ' || repo_id AS k, full_name FROM runner_repos WHERE repo_id = ANY(${ids}::bigint[])`).map((r) => [r.k, r.full_name]));
        for (const r of page) {
          const org = orgOf(s, r.org_id);
          if (!org) continue;
          if (PARKED.test(String(r.full_name))) { skip(s, 'parked rename row (name~id)'); continue; }
          const other = r.repo_id == null ? undefined : held.get(`${org} ${r.repo_id}`);
          if (other !== undefined && other !== r.full_name) { skip(s, 'Platinum has this repository id under another name'); continue; }
          let inst = r.installation_id == null ? null : String(r.installation_id);
          if (inst && instOrg.get(inst) !== org) {
            bump(s.notes, 'its installation is not in the same Platinum org: imported unlinked');
            inst = null;
          }
          if (r.enabled) {
            bump(s.notes, 'enabled in the source, imported disabled (switch on in Platinum when moved)');
            s.enabledInSource!.push(`${org} ${r.full_name}`);
          }
          // Always disabled: a repository is served by one system at a time, and
          // switching it on in Platinum is the cutover step, never the import's.
          const set = settings(String(r.org_id), String(r.full_name), r.repo_id == null ? null : String(r.repo_id));
          if (set.sticky_disk) bump(s.notes, 'sticky disk on in the source');
          if (set.debug_hold_minutes) bump(s.notes, 'failed jobs held for a debug shell in the source');
          out.push({
            org_id: org, full_name: r.full_name, repo_id: r.repo_id, owner_id: r.owner_id, owner_type: r.owner_type,
            private: r.private, default_branch: r.default_branch, installation_id: inst, enabled: false, added_at: ms(r.added_at),
            ...set,
          });
        }
        await writeBatch(dst, TARGETS.repos, out, s, o.execute);
      }
    }

    {
      const s = (tables.runner_runs = newStats());
      const sel = SOURCE_COLUMNS.runs!.map((c) => `x.${c}`).join(', ');
      const [where, params] = scoped('runs', '$1::bigint IS NULL OR x.updated_at >= $1::bigint', [since]);
      for await (const page of pages(src, 'runs x', 'id', where, params, o.batch, sel)) {
        s.read += page.length;
        const out: Row[] = [];
        for (const r of page) {
          const org = orgOf(s, r.org_id);
          if (!org) continue;
          out.push({
            ...r, org_id: org, created_at: ms(r.created_at), started_at: ms(r.started_at), completed_at: ms(r.completed_at),
            updated_at: ms(r.updated_at),
          });
        }
        await writeBatch(dst, TARGETS.runs, out, s, o.execute);
      }
    }

    {
      const s = (tables.runner_jobs = newStats());
      const sel = SOURCE_COLUMNS.jobs!.map((c) => `x.${c}`).join(', ');
      const [where, params] = scoped('jobs', '$1::bigint IS NULL OR x.updated_at >= $1::bigint', [since]);
      for await (const page of pages(src, 'jobs x', 'id', where, params, o.batch, sel)) {
        s.read += page.length;
        const out: Row[] = [];
        for (const r of page) {
          const org = orgOf(s, r.org_id);
          if (!org) continue;
          out.push({
            ...r, org_id: org, created_at: ms(r.created_at), started_at: ms(r.started_at), completed_at: ms(r.completed_at),
            seen_at: ms(r.seen_at), updated_at: ms(r.updated_at),
          });
        }
        await writeBatch(dst, TARGETS.jobs, out, s, o.execute);
      }
    }

    {
      const s = (tables.runner_vms = newStats());
      const sel = SOURCE_COLUMNS.runners!.map((c) => `x.${c}`).join(', ');
      const [where, params] = scoped('runners', '$1::bigint IS NULL OR COALESCE(x.finished_at, x.created_at) >= $1::bigint', [since]);
      for await (const page of pages(src, 'runners x', 'sandbox_id', where, params, o.batch, sel)) {
        s.read += page.length;
        const out: Row[] = [];
        for (const r of page) {
          const org = orgOf(s, r.org_id);
          if (!org) continue;
          const state = String(r.state);
          if (LIVE_VM_STATES.has(state)) { skip(s, 'live in the source (a later --since run imports it once finished)'); continue; }
          if (!DONE_VM_STATES.has(state)) { skip(s, `unknown state '${state}'`); continue; }
          if (String(r.sandbox_id).startsWith('pending:')) { skip(s, 'never got a sandbox (pending id)'); continue; }
          out.push({
            ...r, org_id: org, decided_at: ms(r.decided_at), created_at: ms(r.created_at), create_requested_at: ms(r.create_requested_at),
            running_at: ms(r.running_at), ready_at: ms(r.ready_at), busy_at: ms(r.busy_at), held_at: ms(r.held_at),
            finished_at: ms(r.finished_at),
          });
        }
        await writeBatch(dst, TARGETS.vms, out, s, o.execute);
      }
    }

    {
      const s = (tables.runner_spawn_failures = newStats());
      const sel = SOURCE_COLUMNS.spawn_failures!.map((c) => `x.${c}`).join(', ');
      const [where, params] = scoped('spawn_failures', '$1::bigint IS NULL OR x.t >= $1::bigint', [since]);
      for await (const page of pages(src, 'spawn_failures x', 'id', where, params, o.batch, sel)) {
        s.read += page.length;
        const out: Row[] = [];
        for (const r of page) {
          const org = orgOf(s, r.org_id);
          if (!org) continue;
          out.push({
            id: `rsf_import_${r.id}`, org_id: org, failed_at: ms(r.t), repo: r.repo, label: r.label, sandbox_id: r.sandbox_id,
            attempts: r.attempts, reason: r.reason, job_id: null,
          });
        }
        await writeBatch(dst, TARGETS.spawn_failures, out, s, o.execute);
      }
    }

    return { mode: o.execute ? 'execute' : 'dry-run', since: o.since?.toISOString() ?? null, startedAt: startedAt.toISOString(), tables };
  } finally {
    await Promise.all([src.end(), dst.end()]);
  }
}

function render(s: Summary): string {
  const lines = [`${s.mode}${s.since ? ` since ${s.since}` : ''}`];
  const w = 24;
  lines.push(`${'table'.padEnd(w)}${['read', 'insert', 'update', 'unchanged', 'newer-kept', 'skipped'].map((h) => h.padStart(11)).join('')}`);
  for (const [t, x] of Object.entries(s.tables)) {
    const skipped = Object.values(x.skip).reduce((a, b) => a + b, 0);
    lines.push(`${t.padEnd(w)}${[x.read, x.insert, x.update, x.unchanged, x.newer, skipped].map((n) => String(n).padStart(11)).join('')}`);
    for (const [why, n] of Object.entries(x.skip)) lines.push(`${''.padEnd(w)}  skipped ${n}: ${why}`);
    for (const [why, n] of Object.entries(x.notes)) lines.push(`${''.padEnd(w)}  note ${n}: ${why}`);
    for (const r of x.enabledInSource ?? []) lines.push(`${''.padEnd(w)}    enabled in the source: ${r}`);
  }
  // Catch-up from a few minutes before this run started: a row written while it ran is read again, never missed.
  const next = new Date(Date.parse(s.startedAt) - 5 * 60_000).toISOString();
  lines.push(s.mode === 'execute' ? `catch up later with: --execute --since ${next}` : 'dry run: nothing was written (add --execute)');
  return lines.join('\n');
}

function parseSince(v: string): Date {
  const d = /^\d+$/.test(v) ? new Date(Number(v)) : new Date(v);
  if (Number.isNaN(d.getTime())) throw new Error(`--since: not a time: ${v}`);
  return d;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const flag = (n: string) => argv.includes(`--${n}`);
  const val = (n: string): string | undefined => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const die = (m: string): never => { console.error(`[runners-import] ${m}`); process.exit(2); };
  try {
    const sourceUrl = process.env.SOURCE_DATABASE_URL ?? die('SOURCE_DATABASE_URL is required');
    const destUrl = process.env.DATABASE_URL ?? die('DATABASE_URL is required');
    if (sourceUrl === destUrl) die('SOURCE_DATABASE_URL and DATABASE_URL are the same');
    if (flag('execute') && flag('dry-run')) die('--execute and --dry-run together');
    const mapFile = val('orgs') ?? die('--orgs <mapping.json> is required');
    const raw = JSON.parse(readFileSync(mapFile, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) die('--orgs: expected a JSON object {"<source org id>": "<Platinum org id>"}');
    const orgMap: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!/^\d+$/.test(k) || typeof v !== 'string' || !v) die(`--orgs: bad entry ${JSON.stringify(k)}: ${JSON.stringify(v)}`);
      orgMap[k] = v as string;
    }
    if (Object.keys(orgMap).length === 0) die('--orgs: the mapping is empty');
    const batch = Number(val('batch') ?? 1000);
    if (!Number.isInteger(batch) || batch < 1 || batch > 10_000) die('--batch: 1..10000');
    const repoId = val('repo-id') ?? null;
    if (repoId !== null && !/^[1-9]\d{0,18}$/.test(repoId)) die('--repo-id: a GitHub repository id (digits)');
    const s = await runImport({
      sourceUrl, destUrl, orgMap, execute: flag('execute'), since: val('since') ? parseSince(val('since')!) : null, batch, repoId,
      log: (l) => console.error(l),
    });
    console.log(flag('json') ? JSON.stringify(s) : render(s));
  } catch (e) {
    die((e as Error).message);
  }
}
