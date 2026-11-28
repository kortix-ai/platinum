// Move one repository's CI runners from the previous runner service to
// Platinum, with every job served by exactly one of the two: never by both
// (two VMs for one job), never by neither for longer than the hand-over.
//
//   cd apps/api
//   SOURCE_DATABASE_URL=… DATABASE_URL=… bun scripts/runners-cutover.ts <platinum org id> <github repo id>             # dry run
//   SOURCE_DATABASE_URL=… DATABASE_URL=… bun scripts/runners-cutover.ts <platinum org id> <github repo id> --execute
//   …                                                                    <platinum org id> <github repo id> --rollback --execute
//
// --dry-run       (the default) read both sides, print what would happen and
//                 the history import's dry run. Writes nothing.
// --execute       do it.
// --rollback      the reverse: switch the repository off in Platinum, wait
//                 for its Platinum VMs to finish, switch it back on in the
//                 previous service.
// --wait-timeout  seconds to wait for the side being switched off to finish
//                 its live VMs (default 900). On timeout that side is switched
//                 back on, nothing else changes, and the script refuses (exit 3).
// --poll          seconds between checks while waiting (default 5).
// --json          print the result as JSON.
//
// Cutover, step by step (each step is skipped when already true, so a re-run
// after any interruption picks up where it stopped, and a re-run after a
// finished cutover changes nothing):
//   1. Read both sides. Refuse unless Platinum has the repository (by GitHub
//      id, in that org) granted by an installation the org linked through the
//      runner GitHub App, not suspended, and not already switched on while the
//      previous service still serves it.
//   2. Import the repository's history (runners-import.ts, scoped to this
//      repository id; upserts, so idempotent), while the previous service still serves.
//   3. Switch it off in the previous service: through its API when
//      SOURCE_API_URL is set, else in its database. From here its webhooks are
//      ignored for the repository and it starts no VM for it.
//   4. Wait until the previous service has no live VM for the repository (a
//      VM mid-job finishes it; an idle or booting one is reaped).
//   5. Import again: the jobs and VMs that finished meanwhile, and the jobs
//      still queued, which Platinum's safety poll then admits.
//   6. Switch it on in Platinum.
// A job queued on GitHub between 3 and 6 waits in GitHub's queue: it is
// delayed by the wait, never dropped (GitHub keeps a queued job 24 hours).
//
// Environment (never printed):
//   SOURCE_DATABASE_URL    the previous service's Postgres. Read for state and
//                          history; written only to switch the repository
//                          (repos.enabled, plus an activity event), and only
//                          when SOURCE_API_URL is unset.
//   DATABASE_URL           Platinum's Postgres.
//   SOURCE_API_URL         optional: the previous service's base URL. Its
//                          repository switch (PATCH /api/repos/:owner/:name
//                          {"enabled": bool}) is used instead of a database write.
//   SOURCE_API_COOKIE      with SOURCE_API_URL: the Cookie header of a signed-in
//                          owner or admin of the repository's org there.
//   SOURCE_API_ORG_HEADER  optional, "<header>: <org slug>": the request header
//                          that names the org, when the session's active org is another.
//
// Exit: 0 done, already done, or a dry run that would proceed; 3 refused; 2 bad input or error.

import postgres from 'postgres';
import { repoScope, runImport, type Summary as ImportSummary } from './runners-import';

type Sql = ReturnType<typeof postgres>;

/** Runner VM states that are still a VM (both sides use the same names). */
const LIVE = ['creating', 'booting', 'idle', 'busy', 'reaping'];
const PARKED = /~\d+$/;

export type SourceState = {
  repo: string | null;              // the row that serves (or would serve) it
  org: string | null;               // its org id there
  installation: string | null;
  enabled: boolean;                 // any row of the repository is switched on
  enabledRows: string[];
  liveVms: number; queuedJobs: number; runningJobs: number;
};
export type PlatinumState = {
  repo: string | null;
  installation: string | null;
  enabled: boolean;
  /** Why it cannot be switched on, or null. */
  blocked: string | null;
  liveVms: number; queuedJobs: number; runningJobs: number;
};
export type Result = {
  action: 'cutover' | 'rollback';
  mode: 'dry-run' | 'execute';
  org: string; repoId: string;
  outcome: 'done' | 'already' | 'would' | 'refused';
  reason: string | null;
  switchVia: 'api' | 'database';
  steps: string[];
  before: { source: SourceState; platinum: PlatinumState };
  after: { source: SourceState; platinum: PlatinumState };
  imports: ImportSummary[];
};

export type Options = {
  sourceUrl: string; destUrl: string; org: string; repoId: string;
  execute: boolean; rollback: boolean; waitMs: number; pollMs: number;
  api?: { url: string; cookie: string; orgHeader?: [string, string] } | null;
  log?: (line: string) => void;
};

async function columns(src: Sql): Promise<Map<string, Set<string>>> {
  const cols = new Map<string, Set<string>>();
  for (const r of await src<{ table_name: string; column_name: string }[]>`
    SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema()`) {
    (cols.get(r.table_name) ?? cols.set(r.table_name, new Set()).get(r.table_name)!).add(r.column_name);
  }
  return cols;
}

async function sourceState(src: Sql, cols: Map<string, Set<string>>, repoId: string): Promise<SourceState> {
  const rows = await src<{ full_name: string; org_id: string; installation_id: string | null; enabled: boolean; added_at: string }[]>`
    SELECT full_name, org_id::text, installation_id::text, enabled, added_at::text FROM repos WHERE repo_id = ${repoId}::bigint`;
  // The serving row: granted by an installation, then switched on, then the newest. Never a parked rename row.
  const serving = rows.filter((r) => !PARKED.test(r.full_name)).sort((a, b) =>
    Number(b.installation_id !== null) - Number(a.installation_id !== null) || Number(b.enabled) - Number(a.enabled)
    || Number(b.added_at) - Number(a.added_at))[0];
  const scope = await repoScope(src, cols, repoId);
  const match = (table: string) => src`x.org_id = ANY(${scope.orgs}::bigint[])
    AND (x.repo = ANY(${scope.names}::text[]) ${cols.get(table)?.has('repo_id') ? src`OR x.repo_id = ${repoId}::bigint` : src``})`;
  const [vms] = await src<{ n: number }[]>`SELECT count(*)::int AS n FROM runners x WHERE x.state = ANY(${LIVE}::text[]) AND ${match('runners')}`;
  const [jobs] = await src<{ q: number; r: number }[]>`
    SELECT count(*) FILTER (WHERE x.status = 'queued')::int AS q, count(*) FILTER (WHERE x.status = 'in_progress')::int AS r
    FROM jobs x WHERE x.status IN ('queued', 'in_progress') AND ${match('jobs')}`;
  const on = rows.filter((r) => r.enabled).map((r) => r.full_name).sort();
  return {
    repo: serving?.full_name ?? null, org: serving?.org_id ?? null, installation: serving?.installation_id ?? null,
    enabled: on.length > 0, enabledRows: on, liveVms: vms!.n, queuedJobs: jobs!.q, runningJobs: jobs!.r,
  };
}

async function platinumState(dst: Sql, org: string, repoId: string): Promise<PlatinumState> {
  const [r] = await dst<{ full_name: string; enabled: boolean; installation_id: string | null; suspended_at: Date | null; link_method: string | null; inst_org: string | null }[]>`
    SELECT r.full_name, r.enabled, r.installation_id::text, i.suspended_at, i.link_method, i.org_id AS inst_org
    FROM runner_repos r LEFT JOIN runner_installations i ON i.installation_id = r.installation_id
    WHERE r.org_id = ${org} AND r.repo_id = ${repoId}::bigint`;
  const name = r?.full_name ?? null;
  const [vms] = await dst<{ n: number }[]>`
    SELECT count(*)::int AS n FROM runner_vms WHERE org_id = ${org} AND state = ANY(${LIVE}::text[])
      AND (repo_id = ${repoId}::bigint OR repo = ${name ?? ''})`;
  const [jobs] = await dst<{ q: number; r: number }[]>`
    SELECT count(*) FILTER (WHERE status = 'queued')::int AS q, count(*) FILTER (WHERE status = 'in_progress')::int AS r
    FROM runner_jobs WHERE org_id = ${org} AND status IN ('queued', 'in_progress') AND (repo_id = ${repoId}::bigint OR repo = ${name ?? ''})`;
  const blocked = !r
    ? `Platinum has no repository ${repoId} in org ${org}: install the runner GitHub App on it, link the installation from the dashboard, and sync`
    : r.installation_id === null
      ? `${r.full_name} is not granted by a linked installation of the runner GitHub App: grant it on GitHub, then sync`
      : r.inst_org !== org
        ? `${r.full_name}'s installation is not this org's`
        : r.link_method === 'legacy'
          ? `${r.full_name}'s installation ${r.installation_id} was imported from the previous service, not linked: link it from the dashboard first`
          : r.suspended_at
            ? `${r.full_name}'s installation ${r.installation_id} is suspended on GitHub`
            : null;
  return {
    repo: name, installation: r?.installation_id ?? null, enabled: r?.enabled ?? false, blocked,
    liveVms: vms!.n, queuedJobs: jobs!.q, runningJobs: jobs!.r,
  };
}

/** Switch rows of the repository in the previous service. Returns the names switched. */
async function switchSource(o: Options, src: Sql, cols: Map<string, Set<string>>, names: string[], org: string, on: boolean): Promise<string[]> {
  if (!names.length) return [];
  if (o.api) {
    for (const name of names) {
      const [owner, repo] = name.split('/') as [string, string];
      const headers: Record<string, string> = { 'content-type': 'application/json', cookie: o.api.cookie };
      if (o.api.orgHeader) headers[o.api.orgHeader[0]] = o.api.orgHeader[1];
      const res = await fetch(`${o.api.url.replace(/\/+$/, '')}/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
        method: 'PATCH', headers, body: JSON.stringify({ enabled: on }), redirect: 'manual', signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`the previous service refused to switch ${name} ${on ? 'on' : 'off'}: HTTP ${res.status}`);
    }
    // The API answers 200 for a row it found; the database says whether it took.
    const now = await src<{ n: number }[]>`
      SELECT count(*)::int AS n FROM repos WHERE org_id = ${org}::bigint AND full_name = ANY(${names}::text[]) AND enabled = ${on}`;
    if (now[0]!.n !== names.length) throw new Error(`the previous service's API answered, but ${names.join(', ')} is not switched ${on ? 'on' : 'off'} in its database`);
    return names;
  }
  return src.begin(async (tx) => {
    const done = await tx<{ full_name: string }[]>`
      UPDATE repos SET enabled = ${on} WHERE org_id = ${org}::bigint AND full_name = ANY(${names}::text[]) AND enabled <> ${on}
      RETURNING full_name`;
    // The same entry in the org's activity feed as its own switch writes.
    if (['org_id', 't', 'level', 'msg', 'data'].every((c) => cols.get('events')?.has(c))) {
      for (const d of done) {
        await tx`INSERT INTO events (org_id, t, level, msg, data) VALUES (${org}::bigint, ${Date.now()}, 'info',
          ${on ? 'repository enabled' : 'repository disabled'}, ${tx.json({ repo: d.full_name, by: 'runners-cutover' })})`;
      }
    }
    return done.map((d) => d.full_name);
  }) as Promise<string[]>;
}

async function switchPlatinum(dst: Sql, org: string, repoId: string, on: boolean): Promise<string | null> {
  return dst.begin(async (tx) => {
    const [r] = await tx<{ full_name: string }[]>`
      UPDATE runner_repos SET enabled = ${on}
      WHERE org_id = ${org} AND repo_id = ${repoId}::bigint AND enabled <> ${on} AND (${!on} OR installation_id IS NOT NULL)
      RETURNING full_name`;
    if (r) {
      await tx`INSERT INTO audit_events (id, org_id, action, resource_type, resource_id, metadata, actor_type, status, source)
        VALUES (${`audit_${Date.now().toString(36)}${crypto.randomUUID().slice(0, 8)}`}, ${org}, 'runner.repo.update', 'runner_repo',
                ${r.full_name}, ${tx.json({ enabled: on, via: 'runners-cutover', repo_id: repoId })}, 'system', 'ok', 'cli')`;
    }
    return r?.full_name ?? null;
  }) as Promise<string | null>;
}

/** Poll until `live()` reads 0, or the deadline. Returns the last count. */
async function drain(live: () => Promise<number>, o: Options, what: string): Promise<number> {
  const log = o.log ?? (() => {});
  const deadline = Date.now() + o.waitMs;
  for (;;) {
    const n = await live();
    if (n === 0 || Date.now() >= deadline) return n;
    log(`waiting: ${n} live VM(s) for the repository in ${what}`);
    await Bun.sleep(Math.max(1, Math.min(o.pollMs, deadline - Date.now())));
  }
}

export async function runCutover(o: Options): Promise<Result> {
  const log = o.log ?? (() => {});
  const writeSource = o.execute && !o.api;
  const src = postgres(o.sourceUrl, {
    max: 1, onnotice: () => {},
    connection: { application_name: 'runners-cutover', ...(writeSource ? {} : { default_transaction_read_only: true }) } as never,
  });
  const dst = postgres(o.destUrl, { max: 1, onnotice: () => {}, connection: { application_name: 'runners-cutover' } });
  const steps: string[] = [];
  const imports: ImportSummary[] = [];
  const step = (s: string) => { steps.push(s); log(s); };
  try {
    const [org] = await dst<{ id: string }[]>`SELECT id FROM bauth_organization WHERE id = ${o.org}`;
    if (!org) throw new Error(`Platinum has no org ${o.org}`);
    // One cutover or rollback of a repository at a time (session lock, released on exit).
    if (o.execute) {
      const [l] = await dst<{ ok: boolean }[]>`SELECT pg_try_advisory_lock(hashtext('runners-cutover'), hashtext(${o.repoId})) AS ok`;
      if (!l!.ok) throw new Error(`another cutover or rollback of repository ${o.repoId} is running`);
    }
    const cols = await columns(src);
    const read = async () => ({ source: await sourceState(src, cols, o.repoId), platinum: await platinumState(dst, o.org, o.repoId) });
    const b = await read();
    const finish = async (outcome: Result['outcome'], reason: string | null = null): Promise<Result> => ({
      action: o.rollback ? 'rollback' : 'cutover', mode: o.execute ? 'execute' : 'dry-run', org: o.org, repoId: o.repoId,
      outcome, reason, switchVia: o.api ? 'api' : 'database', steps, before: b, after: await read(), imports,
    });
    const refuse = (why: string) => finish('refused', why);

    if (!b.source.repo || !b.source.org) return await refuse(`the previous service has no repository ${o.repoId}`);
    const srcOrg = b.source.org;
    const importOnce = async (why: string) => {
      const s = await runImport({
        sourceUrl: o.sourceUrl, destUrl: o.destUrl, orgMap: { [srcOrg]: o.org }, execute: o.execute, since: null, batch: 1000,
        repoId: o.repoId, log: (l) => log(`  import: ${l}`),
      });
      imports.push(s);
      const n = Object.values(s.tables).reduce((a, t) => a + t.insert + t.update, 0);
      step(`${o.execute ? 'imported' : 'would import'} history (${why}): ${n} row(s) ${o.execute ? 'written' : 'to write'}`);
    };

    if (b.source.enabled && b.platinum.enabled) {
      return await refuse('both services serve this repository now, so each job can get two VMs: switch it off on one side at once '
        + '(--rollback --execute gives it back to the previous service)');
    }

    if (!o.rollback) {
      if (b.platinum.enabled) {
        // Done before: catch up history that finished since, nothing else.
        step('already cut over: on in Platinum, off in the previous service');
        await importOnce('catch-up');
        return await finish('already');
      }
      if (b.platinum.blocked) return await refuse(b.platinum.blocked);
      if (!o.execute) {
        await importOnce('before the switch');
        step(b.source.enabled ? `would switch ${b.source.enabledRows.join(', ')} off in the previous service (${o.api ? 'API' : 'database'})`
          : 'already off in the previous service');
        step(`would wait up to ${o.waitMs / 1000}s for its ${b.source.liveVms} live VM(s) there to finish`);
        step('would import again (jobs finished or still queued at the switch)');
        step(`would switch ${b.platinum.repo} on in Platinum`);
        return await finish('would');
      }
      await importOnce('before the switch');
      const off = await switchSource(o, src, cols, b.source.enabledRows, srcOrg, false);
      step(off.length ? `switched ${off.join(', ')} off in the previous service` : 'already off in the previous service');
      const left = await drain(async () => (await sourceState(src, cols, o.repoId)).liveVms, o, 'the previous service');
      if (left > 0) {
        const back = await switchSource(o, src, cols, off, srcOrg, true);
        if (back.length) step(`switched ${back.join(', ')} back on in the previous service`);
        return await refuse(`the previous service still has ${left} live VM(s) for the repository after ${o.waitMs / 1000}s: `
          + 'a job is running there; nothing was switched (run again when it has finished, or raise --wait-timeout)');
      }
      step('the previous service has no live VM for the repository');
      await importOnce('after the switch');
      const on = await switchPlatinum(dst, o.org, o.repoId, true);
      if (!on) throw new Error('Platinum did not switch the repository on: its row changed meanwhile; run again');
      step(`switched ${on} on in Platinum`);
      return await finish('done');
    }

    // Rollback.
    if (!b.platinum.enabled && b.source.enabled) { step('already with the previous service: on there, off in Platinum'); return await finish('already'); }
    if (!b.source.installation) return await refuse(`the previous service has no installation for ${b.source.repo}: it cannot serve it`);
    if (!o.execute) {
      step(b.platinum.enabled ? `would switch ${b.platinum.repo} off in Platinum` : 'already off in Platinum');
      step(`would wait up to ${o.waitMs / 1000}s for its ${b.platinum.liveVms} live VM(s) in Platinum to finish`);
      step(`would switch ${b.source.repo} on in the previous service (${o.api ? 'API' : 'database'})`);
      return await finish('would');
    }
    const off = await switchPlatinum(dst, o.org, o.repoId, false);
    step(off ? `switched ${off} off in Platinum` : 'already off in Platinum');
    const left = await drain(async () => (await platinumState(dst, o.org, o.repoId)).liveVms, o, 'Platinum');
    if (left > 0) {
      if (off && await switchPlatinum(dst, o.org, o.repoId, true)) step(`switched ${off} back on in Platinum`);
      return await refuse(`Platinum still has ${left} live VM(s) for the repository after ${o.waitMs / 1000}s: nothing was switched`);
    }
    step('Platinum has no live VM for the repository');
    const on = await switchSource(o, src, cols, [b.source.repo], srcOrg, true);
    step(on.length ? `switched ${on.join(', ')} on in the previous service` : 'already on in the previous service');
    return await finish('done');
  } finally {
    await Promise.all([src.end(), dst.end()]);
  }
}

function sideLine(label: string, s: SourceState | PlatinumState): string {
  return `  ${label.padEnd(18)}${(s.repo ?? '-').padEnd(32)}${(s.enabled ? 'on' : 'off').padEnd(6)}`
    + `${String(s.liveVms).padStart(9)}${String(s.queuedJobs).padStart(8)}${String(s.runningJobs).padStart(9)}`;
}

export function render(r: Result): string {
  const head = `  ${''.padEnd(18)}${'repository'.padEnd(32)}${'state'.padEnd(6)}${'live VMs'.padStart(9)}${'queued'.padStart(8)}${'running'.padStart(9)}`;
  const lines = [`${r.action} of repository ${r.repoId} into ${r.org} (${r.mode}, previous service switched via ${r.switchVia})`, '', 'before', head,
    sideLine('previous service', r.before.source), sideLine('Platinum', r.before.platinum), '', 'steps', ...r.steps.map((s) => `  ${s}`), '',
    'after', head, sideLine('previous service', r.after.source), sideLine('Platinum', r.after.platinum), ''];
  lines.push(r.outcome === 'refused' ? `REFUSED: ${r.reason}` : r.outcome === 'would' ? 'dry run: nothing was changed (add --execute)'
    : r.outcome === 'already' ? 'nothing to switch: already done' : 'done');
  return lines.join('\n');
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const flag = (n: string) => argv.includes(`--${n}`);
  const val = (n: string): string | undefined => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const die = (m: string): never => { console.error(`[runners-cutover] ${m}`); process.exit(2); };
  const valued = new Set(['--wait-timeout', '--poll']);
  const positional = argv.filter((a, i) => !a.startsWith('--') && !valued.has(argv[i - 1] ?? ''));
  try {
    const [org, repoId] = positional;
    if (!org || !repoId || positional.length !== 2) die('usage: runners-cutover.ts <platinum org id> <github repo id> [--execute] [--rollback]');
    if (!/^[1-9]\d{0,18}$/.test(repoId!)) die('<github repo id>: digits');
    if (flag('execute') && flag('dry-run')) die('--execute and --dry-run together');
    const sourceUrl = process.env.SOURCE_DATABASE_URL || die('SOURCE_DATABASE_URL is required');
    const destUrl = process.env.DATABASE_URL || die('DATABASE_URL is required');
    if (sourceUrl === destUrl) die('SOURCE_DATABASE_URL and DATABASE_URL are the same');
    const secs = (n: string, d: number, max: number) => {
      const v = Number(val(n) ?? d);
      if (!Number.isFinite(v) || v < 0 || v > max) die(`--${n}: 0..${max} seconds`);
      return v * 1000;
    };
    let api: Options['api'] = null;
    if (process.env.SOURCE_API_URL) {
      const cookie = process.env.SOURCE_API_COOKIE || die('SOURCE_API_URL is set: SOURCE_API_COOKIE is required too');
      const h = process.env.SOURCE_API_ORG_HEADER;
      const m = h ? /^([A-Za-z0-9-]+):\s*(.+)$/.exec(h) : null;
      if (h && !m) die('SOURCE_API_ORG_HEADER: "<header>: <org slug>"');
      api = { url: process.env.SOURCE_API_URL, cookie, ...(m ? { orgHeader: [m[1]!, m[2]!.trim()] as [string, string] } : {}) };
    }
    const r = await runCutover({
      sourceUrl, destUrl, org: org!, repoId: repoId!, execute: flag('execute'), rollback: flag('rollback'),
      waitMs: secs('wait-timeout', 900, 86_400), pollMs: Math.max(100, secs('poll', 5, 600)), api, log: (l) => console.error(l),
    });
    console.log(flag('json') ? JSON.stringify(r) : render(r));
    process.exit(r.outcome === 'refused' ? 3 : 0);
  } catch (e) {
    die((e as Error).message);
  }
}
