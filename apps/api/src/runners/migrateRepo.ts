// Migrating a repository: read every workflow in it, rewrite its runs-on
// lines (migrate.ts), and open one pull request with all of them, as the
// runner GitHub App's installation. Reading needs Contents: read; the pull
// request needs Contents, Pull requests and Workflows: write (GitHub refuses
// an App a commit that touches .github/workflows/ without the last). A
// missing permission is an answer here, not an error: the dashboard says
// what to grant and keeps the paste converter.
//
// POST /v1/runners/migrate/plan is the dry run (reads only); POST
// /v1/runners/migrate/pr writes a branch and a pull request, never the
// default branch.

import { GitHubError } from '../github/client';
import type { GhFn } from './github';
import { migrateWorkflow, type Change, type Skip } from './migrate';
import type { Vcpu } from './labels';

export const BRANCH = 'platinum/migrate-runners';
export const PR_TITLE = 'ci: run jobs on Platinum runners';
const DIR = '.github/workflows';

/** The repository as the migration needs it: its name and the installation that grants it. */
export type MigrateRepo = { full_name: string; installation_id: number | null; owner_type: string };
export type FilePlan = { path: string; before: string; after: string; changes: Change[]; skipped: Skip[] };
export type RepoPlan = { repo: string; base: string; files: FilePlan[] };
export type OpenedPr = { url: string; number: number; created: boolean; files: number; jobs: number };

/** Why a step was refused, for the dashboard to explain. */
export class MigrateError extends Error {
  constructor(readonly code: 'permission' | 'no_workflows' | 'nothing_to_change', message: string) { super(message); }
}

const refused = (e: unknown) => e instanceof GitHubError && (e.status === 403 || e.status === 404);
const enc = (path: string) => path.split('/').map(encodeURIComponent).join('/');

/** Every workflow on the default branch, each with its rewrite. Files nothing changes are included, so the dashboard can say why. */
export async function planRepo(gh: GhFn, repo: MigrateRepo, vcpu: Vcpu): Promise<RepoPlan> {
  const r = await gh<{ default_branch: string }>('GET', `/repos/${repo.full_name}`);
  const base = r.default_branch;
  let list: Array<{ type: string; name: string; path: string }>;
  try {
    list = await gh('GET', `/repos/${repo.full_name}/contents/${DIR}?ref=${encodeURIComponent(base)}`);
  } catch (e) {
    // 404 is both "no such directory" and "cannot read contents"; the repository read above succeeded, so it is the directory.
    if (e instanceof GitHubError && e.status === 404) throw new MigrateError('no_workflows', `${repo.full_name} has no ${DIR} on ${base}`);
    if (refused(e)) throw new MigrateError('permission', 'reading workflows needs the Contents: read permission');
    throw e;
  }
  const files: FilePlan[] = [];
  for (const f of Array.isArray(list) ? list : []) {
    if (f.type !== 'file' || !/\.ya?ml$/.test(f.name)) continue;
    const file = await gh<{ content?: string; encoding?: string }>('GET',
      `/repos/${repo.full_name}/contents/${enc(f.path)}?ref=${encodeURIComponent(base)}`);
    const before = file.encoding === 'base64' ? Buffer.from(file.content ?? '', 'base64').toString('utf8') : file.content ?? '';
    const m = migrateWorkflow(before, vcpu);
    files.push({ path: f.path, before, after: m.yaml, changes: m.changes, skipped: m.skipped });
  }
  if (!files.length) throw new MigrateError('no_workflows', `${repo.full_name} has no workflow files in ${DIR}`);
  return { repo: repo.full_name, base, files };
}

function prBody(plan: RepoPlan, changed: FilePlan[]): string {
  const lines = ['Moves these jobs onto Platinum runners. Only `runs-on:` lines change.', ''];
  for (const f of changed) {
    lines.push(`**${f.path}**`);
    for (const c of f.changes) lines.push(`- line ${c.line}: \`${c.from}\` → \`${c.to}\``);
    for (const s of f.skipped) lines.push(`- line ${s.line}: \`${s.value}\` stays (${s.why})`);
    lines.push('');
  }
  const untouched = plan.files.filter(f => !f.changes.length).map(f => `\`${f.path}\``);
  if (untouched.length) lines.push(`Unchanged: ${untouched.join(', ')}.`, '');
  lines.push('Opened from the Platinum dashboard.');
  return lines.join('\n');
}

/**
 * One branch, one commit with every rewritten workflow, one pull request.
 * Re-running while that pull request is open moves its branch to a fresh
 * commit on the default branch and answers the same pull request; a leftover
 * branch with no open pull request is reused the same way.
 */
export async function openMigrationPr(gh: GhFn, repo: MigrateRepo, vcpu: Vcpu): Promise<OpenedPr> {
  const plan = await planRepo(gh, repo, vcpu);
  const changed = plan.files.filter(f => f.changes.length);
  if (!changed.length) throw new MigrateError('nothing_to_change', 'every runs-on is already on Platinum or cannot move');
  const R = `/repos/${repo.full_name}`;
  const owner = repo.full_name.split('/')[0]!;
  try {
    const head = await gh<{ object: { sha: string } }>('GET', `${R}/git/ref/heads/${enc(plan.base)}`);
    const parent = await gh<{ tree: { sha: string } }>('GET', `${R}/git/commits/${head.object.sha}`);
    const tree = await gh<{ sha: string }>('POST', `${R}/git/trees`, {
      base_tree: parent.tree.sha,
      tree: changed.map(f => ({ path: f.path, mode: '100644', type: 'blob', content: f.after })),
    });
    const commit = await gh<{ sha: string }>('POST', `${R}/git/commits`, {
      message: `${PR_TITLE}\n\nRewrites runs-on in ${changed.map(f => f.path).join(', ')}.`,
      tree: tree.sha, parents: [head.object.sha],
    });
    try {
      await gh('POST', `${R}/git/refs`, { ref: `refs/heads/${BRANCH}`, sha: commit.sha });
    } catch (e) {
      if (!(e instanceof GitHubError && e.status === 422)) throw e; // 422: the branch exists
      await gh('PATCH', `${R}/git/refs/heads/${BRANCH}`, { sha: commit.sha, force: true });
    }
    const jobs = changed.reduce((n, f) => n + f.changes.length, 0);
    const open = await gh<Array<{ html_url: string; number: number }>>('GET',
      `${R}/pulls?state=open&head=${encodeURIComponent(`${owner}:${BRANCH}`)}`);
    if (open[0]) {
      await gh('PATCH', `${R}/pulls/${open[0].number}`, { body: prBody(plan, changed) });
      return { url: open[0].html_url, number: open[0].number, created: false, files: changed.length, jobs };
    }
    const pr = await gh<{ html_url: string; number: number }>('POST', `${R}/pulls`,
      { title: PR_TITLE, head: BRANCH, base: plan.base, body: prBody(plan, changed) });
    return { url: pr.html_url, number: pr.number, created: true, files: changed.length, jobs };
  } catch (e) {
    if (refused(e)) throw new MigrateError('permission', 'opening the pull request needs Contents, Pull requests and Workflows: write');
    throw e;
  }
}

/** Where the account's owner changes what the App may do. */
export const installationSettingsUrl = (repo: MigrateRepo) =>
  !repo.installation_id ? null
    : repo.owner_type === 'Organization'
      ? `https://github.com/organizations/${repo.full_name.split('/')[0]}/settings/installations/${repo.installation_id}`
      : `https://github.com/settings/installations/${repo.installation_id}`;
