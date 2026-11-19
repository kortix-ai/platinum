// A guide's .md twin must answer for every published page, nested ones included.
// The control plane only serves a top-level guide's raw file (server.ts
// `/docs/:slug{[a-zA-Z0-9_-]+\.md}`), so /docs/sdk/daytona.md and every
// /docs/compare/<page>.md were proxied there and answered 404 on prod
// (2026-11-17): answer engines and the GEO judge, which reads the .md twin, got
// nothing for exactly the compare pages written for them. These rules are run
// through Next's own path-to-regexp, as next.config's rewrites are.
import test from 'node:test';
import assert from 'node:assert/strict';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { match, compile } = require('next/dist/compiled/path-to-regexp');
import { apiRewrites, isApiProxyPath } from '../lib/api-proxy';

const API = 'https://api.example.test';
const rules = apiRewrites(API).filter((r) => r.source.startsWith('/docs/'));

// The first rule whose source matches, as Next applies rewrites in order.
function rewrite(pathname: string): string | null {
  for (const r of rules) {
    const m = match(r.source, { decode: decodeURIComponent })(pathname);
    if (m) {
      const isExternal = r.destination.startsWith('http');
      const dest = isExternal ? r.destination.slice(API.length) : r.destination;
      const out = compile(dest, { encode: encodeURIComponent })(m.params);
      return isExternal ? API + out : out;
    }
  }
  return null;
}

test('a top-level guide .md still comes from the control plane', () => {
  assert.equal(rewrite('/docs/quickstart.md'), `${API}/docs/quickstart.md`);
  assert.equal(isApiProxyPath('/docs/quickstart.md'), true);
});

test('a nested guide .md is the web /md route, at depth 2 and 3', () => {
  assert.equal(rewrite('/docs/sdk/daytona.md'), '/md/sdk/daytona');
  assert.equal(rewrite('/docs/compare/daytona-alternative.md'), '/md/compare/daytona-alternative');
  assert.equal(rewrite('/docs/self-hosting/ops/backups.md'), '/md/self-hosting/ops/backups');
  // The web serves these itself, so it observes them (the control plane never sees them).
  assert.equal(isApiProxyPath('/docs/sdk/daytona.md'), false);
});

test('nothing else is rewritten: HTML pages, traversal, odd characters', () => {
  assert.equal(rewrite('/docs/sdk/daytona'), null);           // the HTML page route
  assert.equal(rewrite('/docs/../internal/x.md'), null);
  assert.equal(rewrite('/docs/sdk/%2e%2e/x.md'), null);
  assert.equal(rewrite('/docs/a/b/c/d.md'), null);           // deeper than any published page
  assert.equal(rewrite('/docs/sdk/day tona.md'), null);
});
