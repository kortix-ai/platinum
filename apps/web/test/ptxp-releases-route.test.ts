// /ptxp/releases/… (app/ptxp/releases/[...path]/route.ts) serves ptxp
// releases from the public npm package without any secret, and from the
// GitHub release only when the deployment has a token.
import test from 'node:test';
import assert from 'node:assert/strict';
import { GET } from '../app/ptxp/releases/[...path]/route';

const realFetch = globalThis.fetch;

function withFetch(routes: Record<string, () => Response>, run: (seen: string[]) => Promise<void>) {
  return async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      seen.push(url);
      const hit = Object.entries(routes).find(([k]) => url === k);
      return hit ? hit[1]() : new Response('not found', { status: 404 });
    }) as typeof fetch;
    const token = process.env.PTXP_RELEASES_GITHUB_TOKEN;
    delete process.env.PTXP_RELEASES_GITHUB_TOKEN;
    try {
      await run(seen);
    } finally {
      globalThis.fetch = realFetch;
      if (token !== undefined) process.env.PTXP_RELEASES_GITHUB_TOKEN = token;
    }
  };
}

const get = (...path: string[]) => GET(new Request('https://platinum.dev/x'), { params: Promise.resolve({ path }) });
const json = (v: unknown) => () => new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } });
const REG = 'https://registry.npmjs.org/@platinum-dev%2fptxp-dist';

test(
  'latest is the npm package latest, no secret needed',
  withFetch({ [`${REG}/latest`]: json({ version: '0.2.3790' }) }, async (seen) => {
    const r = await get('latest');
    assert.equal(r.status, 200);
    assert.equal(await r.text(), '0.2.3790\n');
    assert.match(r.headers.get('cache-control') ?? '', /max-age=300/);
    assert.ok(seen.every((u) => !u.includes('api.github.com')), 'GitHub is not asked without a token');
  }),
);

test(
  "a release's file is a redirect to that version's file on the CDN",
  withFetch({ [`${REG}/0.2.3790`]: json({ version: '0.2.3790' }) }, async () => {
    for (const name of ['ptxp-x86_64-unknown-linux-musl.tar.gz', 'ptxp-aarch64-apple-darwin.tar.gz.sha256', 'SHA256SUMS']) {
      const r = await get('ptxp-v0.2.3790', name);
      assert.equal(r.status, 302, name);
      assert.equal(r.headers.get('location'), `https://cdn.jsdelivr.net/npm/@platinum-dev/ptxp-dist@0.2.3790/${name}`);
      assert.match(r.headers.get('cache-control') ?? '', /immutable/);
    }
  }),
);

test(
  'a version npm does not have is a 404 without a token; latest is a 503 when npm is down',
  withFetch({ [`${REG}/latest`]: () => new Response('down', { status: 500 }) }, async () => {
    assert.equal((await get('ptxp-v0.1.1', 'SHA256SUMS')).status, 404);
    assert.equal((await get('latest')).status, 503);
  }),
);

test(
  'anything else is not a release file',
  withFetch({}, async (seen) => {
    for (const p of [['ptxp-v0.2.1', '../etc/passwd'], ['v0.2.1', 'SHA256SUMS'], ['a', 'b', 'c'], ['ptxp-v0.2.1', 'ptxp.exe']]) {
      assert.equal((await get(...p)).status, 404, p.join('/'));
    }
    assert.equal(seen.length, 0, 'nothing fetched for a bad path');
  }),
);
