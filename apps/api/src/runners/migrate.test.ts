// Migrating a repository (runners/migrateRepo.ts) against a repository in memory: every workflow read
// and rewritten, one branch and commit, one pull request (reused when open),
// and GitHub's refusals turned into answers the page can explain.
import { beforeEach, describe, expect, test } from 'bun:test';
import { GitHubError } from '../github/client';
import type { GhFn } from './github';
import { BRANCH, installationSettingsUrl, MigrateError, openMigrationPr, planRepo, PR_TITLE, type MigrateRepo } from './migrateRepo';
import { migrateWorkflow, yamlProblem } from './migrate';

const REPO: MigrateRepo = { full_name: 'acme/app', installation_id: 42, owner_type: 'Organization' };

const CI = `name: CI
on: [push]
jobs:
  test:
    runs-on: ubuntu-latest # the main suite
    steps: [{ run: make test }]
  mac:
    runs-on: macos-latest
    steps: [{ run: xcodebuild }]
`;
const DOCS = 'jobs:\n  build:\n    runs-on: platinum-2vcpu-ubuntu-2404\n';

/** Just enough of GitHub's contents, git data and pulls APIs, over one repository. */
class FakeRepo {
  files = new Map<string, string>([['.github/workflows/ci.yml', CI], ['.github/workflows/docs.yaml', DOCS], ['.github/workflows/README.md', 'x']]);
  refs = new Map<string, string>([['heads/main', 'c0']]);
  commits = new Map<string, { tree: string; parents: string[]; message: string }>([['c0', { tree: 't0', parents: [], message: 'init' }]]);
  trees = new Map<string, { base: string; files: Record<string, string> }>();
  pulls: Array<{ number: number; head: string; base: string; title: string; body: string; state: string }> = [];
  calls: string[] = [];
  /** method+path prefixes GitHub refuses with this status. */
  refuse: Array<{ match: string; status: number }> = [];
  private seq = 0;

  gh: GhFn = async <T>(method: string, path: string, body?: any): Promise<T> => {
    const call = `${method} ${path}`;
    this.calls.push(call);
    const no = this.refuse.find(r => call.startsWith(r.match));
    if (no) throw new GitHubError(no.status, `GitHub ${call}: ${no.status}`);
    const R = '/repos/acme/app';
    const u = new URL(`https://x${path}`);
    const p = u.pathname;
    const ok = (v: unknown) => v as T;
    if (method === 'GET' && p === R) return ok({ default_branch: 'main' });
    if (method === 'GET' && p === `${R}/contents/.github/workflows`) {
      if (![...this.files.keys()].some(k => k.startsWith('.github/workflows/'))) throw new GitHubError(404, 'not found');
      return ok([...this.files.keys()].map(k => ({ type: 'file', name: k.split('/').pop(), path: k })));
    }
    if (method === 'GET' && p.startsWith(`${R}/contents/`)) {
      const f = this.files.get(decodeURIComponent(p.slice(`${R}/contents/`.length)));
      if (f === undefined) throw new GitHubError(404, 'not found');
      return ok({ encoding: 'base64', content: Buffer.from(f).toString('base64') });
    }
    if (method === 'GET' && p.startsWith(`${R}/git/ref/`)) return ok({ object: { sha: this.refs.get(p.slice(`${R}/git/ref/`.length))! } });
    if (method === 'GET' && p.startsWith(`${R}/git/commits/`)) return ok({ tree: { sha: this.commits.get(p.split('/').pop()!)!.tree } });
    if (method === 'POST' && p === `${R}/git/trees`) {
      const sha = `t${++this.seq}`;
      this.trees.set(sha, { base: body.base_tree, files: Object.fromEntries(body.tree.map((e: any) => [e.path, e.content])) });
      return ok({ sha });
    }
    if (method === 'POST' && p === `${R}/git/commits`) {
      const sha = `c${++this.seq}`;
      this.commits.set(sha, { tree: body.tree, parents: body.parents, message: body.message });
      return ok({ sha });
    }
    if (method === 'POST' && p === `${R}/git/refs`) {
      const ref = body.ref.replace(/^refs\//, '');
      if (this.refs.has(ref)) throw new GitHubError(422, 'Reference already exists');
      this.refs.set(ref, body.sha);
      return ok({});
    }
    if (method === 'PATCH' && p.startsWith(`${R}/git/refs/`)) {
      this.refs.set(p.slice(`${R}/git/refs/`.length), body.sha);
      return ok({});
    }
    if (method === 'GET' && p === `${R}/pulls`) {
      const head = u.searchParams.get('head');
      return ok(this.pulls.filter(x => x.state === 'open' && `acme:${x.head}` === head)
        .map(x => ({ number: x.number, html_url: `https://github.com/acme/app/pull/${x.number}` })));
    }
    if (method === 'POST' && p === `${R}/pulls`) {
      const number = this.pulls.length + 1;
      this.pulls.push({ number, head: body.head, base: body.base, title: body.title, body: body.body, state: 'open' });
      return ok({ number, html_url: `https://github.com/acme/app/pull/${number}` });
    }
    if (method === 'PATCH' && p.startsWith(`${R}/pulls/`)) {
      this.pulls.find(x => x.number === Number(p.split('/').pop()))!.body = body.body;
      return ok({});
    }
    throw new Error(`fake GitHub: no route for ${call}`);
  };

  /** The files the branch's commit wrote. */
  branchFiles() {
    const c = this.commits.get(this.refs.get(`heads/${BRANCH}`)!)!;
    return this.trees.get(c.tree)!.files;
  }
}

let gh: FakeRepo;
beforeEach(() => { gh = new FakeRepo(); });

const code = async (p: Promise<unknown>) => {
  try { await p; } catch (e) { return e instanceof MigrateError ? e.code : `other: ${e}`; }
  return 'resolved';
};

describe('plan', () => {
  test('every workflow on the default branch, rewritten; other files ignored', async () => {
    const plan = await planRepo(gh.gh, REPO, 4);
    expect(plan.base).toBe('main');
    expect(plan.files.map(f => f.path)).toEqual(['.github/workflows/ci.yml', '.github/workflows/docs.yaml']);
    const ci = plan.files[0]!;
    expect(ci.changes).toEqual([{ line: 5, from: 'ubuntu-latest', to: 'platinum-4vcpu-ubuntu-2404' }]);
    expect(ci.skipped.map(s => s.value)).toEqual(['macos-latest']);
    // The comment survives; nothing else moves.
    expect(ci.after).toBe(CI.replace('runs-on: ubuntu-latest #', 'runs-on: platinum-4vcpu-ubuntu-2404 #'));
    expect(plan.files[1]!.changes).toEqual([]);
    expect(gh.calls.every(c => c.startsWith('GET '))).toBe(true);
  });

  test('no workflows directory', async () => {
    gh.files.clear();
    expect(await code(planRepo(gh.gh, REPO, 2))).toBe('no_workflows');
  });

  test('Contents: read refused', async () => {
    gh.refuse.push({ match: 'GET /repos/acme/app/contents', status: 403 });
    expect(await code(planRepo(gh.gh, REPO, 2))).toBe('permission');
  });
});

describe('pull request', () => {
  test('one branch off the default branch, one commit with only the changed files, one pull request', async () => {
    const pr = await openMigrationPr(gh.gh, REPO, 2);
    expect(pr).toEqual({ url: 'https://github.com/acme/app/pull/1', number: 1, created: true, files: 1, jobs: 1 });
    const c = gh.commits.get(gh.refs.get(`heads/${BRANCH}`)!)!;
    expect(c.parents).toEqual(['c0']);
    expect(gh.trees.get(c.tree)!.base).toBe('t0');
    expect(Object.keys(gh.branchFiles())).toEqual(['.github/workflows/ci.yml']);
    expect(gh.branchFiles()['.github/workflows/ci.yml']).toContain('runs-on: platinum-2vcpu-ubuntu-2404 # the main suite');
    const [p] = gh.pulls;
    expect(p).toMatchObject({ title: PR_TITLE, head: BRANCH, base: 'main' });
    expect(p!.body).toContain('line 5: `ubuntu-latest` → `platinum-2vcpu-ubuntu-2404`');
    expect(p!.body).toContain('`macos-latest` stays (Windows and macOS runners are not offered yet)');
    expect(p!.body).toContain('Unchanged: `.github/workflows/docs.yaml`.');
    // The default branch is never written.
    expect(gh.refs.get('heads/main')).toBe('c0');
  });

  test('again while it is open: the branch moves, the same pull request answers', async () => {
    await openMigrationPr(gh.gh, REPO, 2);
    const again = await openMigrationPr(gh.gh, REPO, 8);
    expect(again).toMatchObject({ number: 1, created: false });
    expect(gh.pulls.length).toBe(1);
    expect(gh.branchFiles()['.github/workflows/ci.yml']).toContain('platinum-8vcpu-ubuntu-2404');
    expect(gh.pulls[0]!.body).toContain('platinum-8vcpu-ubuntu-2404');
  });

  test('a leftover branch with no open pull request is reused', async () => {
    await openMigrationPr(gh.gh, REPO, 2);
    gh.pulls[0]!.state = 'closed';
    const pr = await openMigrationPr(gh.gh, REPO, 2);
    expect(pr).toMatchObject({ number: 2, created: true });
    expect(gh.calls.some(c => c.startsWith(`PATCH /repos/acme/app/git/refs/heads/${BRANCH}`))).toBe(true);
  });

  test('nothing to change: no branch, no pull request', async () => {
    gh.files.set('.github/workflows/ci.yml', DOCS);
    expect(await code(openMigrationPr(gh.gh, REPO, 2))).toBe('nothing_to_change');
    expect(gh.calls.filter(c => !c.startsWith('GET '))).toEqual([]);
  });

  test('without write permissions: an answer, and nothing half-made shows as a pull request', async () => {
    gh.refuse.push({ match: 'POST /repos/acme/app/git/trees', status: 403 });
    expect(await code(openMigrationPr(gh.gh, REPO, 2))).toBe('permission');
    expect(gh.pulls).toEqual([]);
    gh.refuse = [{ match: 'POST /repos/acme/app/pulls', status: 403 }];
    expect(await code(openMigrationPr(gh.gh, REPO, 2))).toBe('permission');
  });

  test('another GitHub failure is not a permission answer', async () => {
    gh.refuse.push({ match: 'POST /repos/acme/app/git/commits', status: 500 });
    expect(await code(openMigrationPr(gh.gh, REPO, 2))).toStartWith('other:');
  });
});

test('where the owner grants permissions', () => {
  expect(installationSettingsUrl(REPO)).toBe('https://github.com/organizations/acme/settings/installations/42');
  expect(installationSettingsUrl({ ...REPO, owner_type: 'User' })).toBe('https://github.com/settings/installations/42');
  expect(installationSettingsUrl({ ...REPO, installation_id: null })).toBeNull();
});

// The paste converter says when a pasted workflow can't be read, rather than "0 jobs moved".
test('a valid workflow has no problem', () => {
  expect(yamlProblem('name: CI\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n')).toBeNull();
});

test('invalid YAML, no jobs and an empty paste each say why', () => {
  expect(yamlProblem('jobs: [unclosed')).toMatch(/isn't valid YAML/);
  expect(yamlProblem('name: CI\non: push\n')).toMatch(/no jobs/);
  expect(yamlProblem('   ')).toMatch(/Paste a workflow/);
});

describe('runs-on rewrite', () => {
  test('GitHub-hosted labels, larger runners and other clouds map to Platinum labels; the rest stays, with why', () => {
    const yaml = [
      'jobs:',
      '  a: { runs-on: ubuntu-latest }',
      '  b:',
      '    runs-on: ubuntu-22.04',
      '  c:',
      "    runs-on: 'ubuntu-24.04-arm' # arm",
      '  d:',
      '    runs-on: ubuntu-latest-8-cores',
      '  e:',
      '    runs-on: other-12vcpu-ubuntu-2204',
      '  f:',
      '    runs-on: windows-latest',
      '  g:',
      '    runs-on: ${{ vars.RUNNER }}',
      '  h:',
      '    runs-on: platinum-4vcpu-ubuntu-2404',
    ].join('\n');
    const m = migrateWorkflow(yaml, 4);
    expect(m.changes.map((c) => [c.from, c.to])).toEqual([
      ['ubuntu-22.04', 'platinum-4vcpu-ubuntu-2204'],
      ["'ubuntu-24.04-arm'", 'platinum-4vcpu-ubuntu-2404-arm'],
      ['ubuntu-latest-8-cores', 'platinum-8vcpu-ubuntu-2404'],
      ['other-12vcpu-ubuntu-2204', 'platinum-16vcpu-ubuntu-2204'],
    ]);
    expect(m.skipped.map((s) => s.why)).toEqual([
      'Windows and macOS runners are not offered yet', 'expression: set the variable it reads to a Platinum label instead', 'already on Platinum',
    ]);
    expect(m.yaml).toContain("runs-on: platinum-4vcpu-ubuntu-2404-arm # arm");
  });
});
