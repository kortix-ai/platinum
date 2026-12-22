// Every repository a connection reaches is offered, not GitHub's first page.
// GitHub's API is stood in for at fetch. Run: bun test src/apps/githubRepos.test.ts
import { afterEach, expect, spyOn, test } from 'bun:test';

process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
const { encryptJson } = await import('../secrets');
const { connectionRepos } = await import('./github');

let calls = 0, has = 0;
const spy = spyOn(globalThis, 'fetch').mockImplementation((async (to: any) => {
  calls++;
  const u = new URL(String(to)), per = Number(u.searchParams.get('per_page') ?? 30), page = Number(u.searchParams.get('page') ?? 1);
  expect([u.origin, u.pathname, u.searchParams.get('sort')]).toEqual(['https://api.github.com', '/user/repos', 'updated']);
  const names = Array.from({ length: has }, (_, i) => `acme/r${i}`).slice((page - 1) * per, page * per);
  return Response.json(names.map((full_name) => ({ full_name, private: true, default_branch: 'main', clone_url: `https://github.com/${full_name}.git` })));
}) as any);
afterEach(() => { calls = 0; });

const conn = { kind: 'pat', tokenEnc: encryptJson({ pat: 'made-up' }) } as any;

test('all pages, no call more than it takes, and never more than ten', async () => {
  for (const [n, listed, asked] of [[0, 0, 1], [30, 30, 1], [151, 151, 2], [1500, 1000, 10]] as const) {
    has = n; calls = 0;
    const repos = await connectionRepos(conn);
    expect([n, repos.length, new Set(repos.map((r) => r.full_name)).size, calls]).toEqual([n, listed, listed, asked]);
  }
  spy.mockRestore();
});
