// What the repository picker is given: a page at once, the rest when asked, and a search over all of what the
// connection reaches and nothing else. GitHub's API is stood in for at fetch. Run: bun test src/apps/githubRepos.test.ts
import { afterAll, beforeEach, expect, mock, spyOn, test } from 'bun:test';

process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
const { encryptJson } = await import('../secrets');
const config = { ...await import('../config') };
const { generateKeyPairSync } = await import('node:crypto');
const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
mock.module('../config', () => ({ ...config, cfgString: (k: string) => (k === config.K.GITHUB_APP_ID ? '1' : k === config.K.GITHUB_APP_PRIVATE_KEY ? pem : '') }));
const { connectionRepos } = await import('./github');

let has: string[] = [], pages: number[] = [], down = false, cut = 0, atOnce = 0, most = 0;
const spy = spyOn(globalThis, 'fetch').mockImplementation((async (to: any) => {
  const u = new URL(String(to)), app = u.pathname === '/installation/repositories';
  if (u.pathname === '/app/installations/7/access_tokens') return Response.json({ token: 't', expires_at: new Date(Date.now() + 3_600_000) });
  // Any other address, GitHub's own search among them, would answer for more than the connection reaches.
  expect([u.origin, app || u.pathname === '/user/repos', u.searchParams.get('per_page')]).toEqual(['https://api.github.com', true, '100']);
  const page = Number(u.searchParams.get('page')), last = Math.max(1, Math.ceil(has.length / 100));
  pages.push(page);
  most = Math.max(most, ++atOnce); await Bun.sleep(1); atOnce--;
  if (down) return Response.json({ message: 'unavailable' }, { status: 503 });
  // The connection is lost on the way: the start of a list, and nothing that says it is not whole.
  if (cut === page) return new Response(app ? `{"total_count":${has.length},"repositories":[{"full_name":"acme/r0` : '[{"full_name":"acme/r0', { headers: { 'content-type': 'application/json' } });
  const rows = has.slice((page - 1) * 100, page * 100).map((full_name) => ({ full_name, private: true, default_branch: 'main', clone_url: `https://github.com/${full_name}.git` }));
  const at = (n: number, rel: string) => `<${u.origin}${u.pathname}?per_page=100&page=${n}>; rel="${rel}"`;
  return Response.json(app ? { total_count: has.length, repositories: rows } : rows, { headers: page < last ? { link: `${at(page + 1, 'next')}, ${at(last, 'last')}` } : {} });
}) as any);
afterAll(() => { spy.mockRestore(); mock.module('../config', () => config); });

let n = 0;
const pat = () => ({ id: `gc_${++n}`, kind: 'pat', tokenEnc: encryptJson({ pat: 'made-up' }) }) as any;
const app = () => ({ id: `gc_${++n}`, kind: 'github_app_installation', installationId: 7 }) as any;
const many = (count: number) => Array.from({ length: count }, (_, i) => `acme/r${i}`);
const names = (r: { repos: { full_name: string }[] }) => r.repos.map((x) => x.full_name);
beforeEach(() => { has = []; pages = []; down = false; cut = 0; most = 0; });

for (const [kind, conn] of [['a token', pat], ['the GitHub App', app]] as const) {
  test(`${kind}: one page a request, and the cursor reaches every repository`, async () => {
    for (const count of [0, 30, 100, 2351]) {
      has = many(count); pages = [];
      const c = conn(), seen: string[] = [];
      for (let cursor: number | null = 1; cursor;) {
        const r = await connectionRepos(c, { cursor });
        seen.push(...names(r)); cursor = r.next;
        expect(pages.length).toBe(Math.ceil(seen.length / 100) || 1);
      }
      expect(seen).toEqual(has);
    }
  });

  test(`${kind}: a search finds what is past the first thousand, ten pages a request`, async () => {
    has = many(2351); has[2340] = 'acme/Billing-API';
    const c = conn(), found: string[] = [];
    for (let cursor: number | null = 1; cursor;) {
      const before = pages.length, r = await connectionRepos(c, { q: 'billing', cursor });
      expect(pages.length - before).toBeLessThanOrEqual(10);
      found.push(...names(r)); cursor = r.next;
    }
    expect(found).toEqual(['acme/Billing-API']);
    expect(most).toBeLessThanOrEqual(10);
    // The next letter reads the same pages, and asks GitHub nothing.
    const asked = pages.length;
    expect(names(await connectionRepos(c, { q: 'billing-', cursor: 21 }))).toEqual(['acme/Billing-API']);
    expect(pages.length).toBe(asked);
  });

  test(`${kind}: an answer that breaks off is no empty page, and is asked for again`, async () => {
    has = many(250);
    const c = conn(), no = "GitHub's answer has no list of repositories";
    cut = 1; await expect(connectionRepos(c)).rejects.toThrow(no);
    cut = 2; await expect(connectionRepos(c, { q: 'r199' })).rejects.toThrow(no); // where it is
    cut = 0; expect(names(await connectionRepos(c, { q: 'r199' }))).toEqual(['acme/r199']);
    expect(pages).toEqual([1, 1, 2, 3, 2]); // only that one: the others came whole
  });
}

test('two connections share nothing, and opening the list again reads it again', async () => {
  const a = pat(), b = pat();
  has = ['acme/secret']; expect(names(await connectionRepos(a))).toEqual(['acme/secret']);
  has = ['other/open']; expect(names(await connectionRepos(b, { q: 'e' }))).toEqual(['other/open']);
  expect(names(await connectionRepos(a, { q: 'other' }))).toEqual([]);
  expect(names(await connectionRepos(a))).toEqual(['other/open']);
});

test('a page GitHub did not answer is asked for again', async () => {
  has = many(5); down = true;
  const c = pat();
  await expect(connectionRepos(c, { q: 'r1' })).rejects.toThrow('GitHub 503');
  down = false;
  expect(names(await connectionRepos(c, { q: 'r1' }))).toEqual(['acme/r1']);
});
