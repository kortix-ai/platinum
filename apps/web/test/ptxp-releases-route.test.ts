// /ptxp/releases/… (app/ptxp/releases/[...path]/route.ts): PTXP is a feature
// flag, so releases go only to a signed-in caller whose org has PTXP, never
// cached where another caller could read them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { GET } from '../app/ptxp/releases/[...path]/route';

const realFetch = globalThis.fetch;
const ME = 'https://api.platinum.dev/v1/auth/me';
const GH = 'https://api.github.com/repos/kortix-ai/platinum';

function withFetch(routes: Record<string, (init?: RequestInit) => Response>, run: (seen: string[]) => Promise<void>, token: string | undefined = 'ghs_test') {
  return async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      seen.push(url);
      const hit = routes[url];
      return hit ? hit(init) : new Response('not found', { status: 404 });
    }) as typeof fetch;
    const was = process.env.PTXP_RELEASES_GITHUB_TOKEN;
    if (token === undefined) delete process.env.PTXP_RELEASES_GITHUB_TOKEN;
    else process.env.PTXP_RELEASES_GITHUB_TOKEN = token;
    try {
      await run(seen);
    } finally {
      globalThis.fetch = realFetch;
      if (was === undefined) delete process.env.PTXP_RELEASES_GITHUB_TOKEN;
      else process.env.PTXP_RELEASES_GITHUB_TOKEN = was;
    }
  };
}

const get = (auth: string | null, ...path: string[]) =>
  GET(new Request('https://platinum.dev/x', { headers: auth ? { authorization: auth } : {} }), { params: Promise.resolve({ path }) });
const json = (v: unknown, status = 200) => () => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
const me = (ptxpEnabled: boolean) => (init?: RequestInit) => {
  const h = new Headers(init?.headers);
  return h.get('authorization') === 'Bearer pt_good' ? json({ features: { ptxpEnabled } })() : new Response('no', { status: 401 });
};
const releases = json([{ tag_name: 'ptxp-v0.2.3791', draft: false, prerelease: false, assets: [] }]);

test(
  'no key, a bad key, or an org without PTXP: refused, and GitHub is never asked',
  withFetch({ [ME]: me(false), [`${GH}/releases?per_page=100`]: releases }, async (seen) => {
    assert.equal((await get(null, 'latest')).status, 401);
    assert.equal((await get('Bearer pt_bad', 'latest')).status, 401);
    const r = await get('Bearer pt_good', 'ptxp-v0.2.3791', 'SHA256SUMS');
    assert.equal(r.status, 403);
    assert.match(await r.text(), /not enabled/);
    assert.ok(seen.every((u) => !u.startsWith('https://api.github.com')));
  }),
);

test(
  'a signed-in caller with PTXP gets the newest release, privately',
  withFetch({ [ME]: me(true), [`${GH}/releases?per_page=100`]: releases }, async () => {
    const r = await get('Bearer pt_good', 'latest');
    assert.equal(r.status, 200);
    assert.equal(await r.text(), '0.2.3791\n');
    assert.equal(r.headers.get('cache-control'), 'private, no-store');
  }),
);

test(
  'a file is passed through from the private GitHub release, never publicly cached',
  withFetch(
    {
      [ME]: me(true),
      [`${GH}/releases/tags/ptxp-v0.2.3791`]: json({ tag_name: 'ptxp-v0.2.3791', assets: [{ id: 7, name: 'SHA256SUMS', size: 4 }] }),
      [`${GH}/releases/assets/7`]: () => new Response('sums'),
    },
    async () => {
      const r = await get('Bearer pt_good', 'ptxp-v0.2.3791', 'SHA256SUMS');
      assert.equal(r.status, 200);
      assert.equal(await r.text(), 'sums');
      assert.equal(r.headers.get('cache-control'), 'private, no-store');
    },
  ),
);

test(
  'anything else is not a release file, and nothing is fetched for it',
  withFetch({}, async (seen) => {
    for (const p of [['ptxp-v0.2.1', '../etc/passwd'], ['v0.2.1', 'SHA256SUMS'], ['a', 'b', 'c'], ['ptxp-v0.2.1', 'ptxp.exe']]) {
      assert.equal((await get('Bearer pt_good', ...p)).status, 404, p.join('/'));
    }
    assert.equal(seen.length, 0);
  }),
);
