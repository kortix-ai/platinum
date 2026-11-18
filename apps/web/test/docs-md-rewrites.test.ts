// A guide's .md twin must answer for every published page, nested ones included.
// The control plane only serves a top-level guide's raw file (server.ts
// `/docs/:slug{[a-zA-Z0-9_-]+\.md}`), so /docs/sdk/daytona.md and every
// /docs/compare/<page>.md were proxied there and answered 404 on prod
// (2026-11-17): answer engines and the GEO judge, which reads the .md twin, got
// nothing for exactly the compare pages written for them. These rules are run
// through Next's own path-to-regexp, as next.config's rewrites are.
import { test, expect } from 'bun:test';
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
  expect(rewrite('/docs/quickstart.md')).toBe(`${API}/docs/quickstart.md`);
  expect(isApiProxyPath('/docs/quickstart.md')).toBe(true);
});

test('a nested guide .md is the web /md route, at depth 2 and 3', () => {
  expect(rewrite('/docs/sdk/daytona.md')).toBe('/md/sdk/daytona');
  expect(rewrite('/docs/compare/daytona-alternative.md')).toBe('/md/compare/daytona-alternative');
  expect(rewrite('/docs/self-hosting/ops/backups.md')).toBe('/md/self-hosting/ops/backups');
  // The web serves these itself, so it observes them (the control plane never sees them).
  expect(isApiProxyPath('/docs/sdk/daytona.md')).toBe(false);
});

test('nothing else is rewritten: HTML pages, traversal, odd characters', () => {
  expect(rewrite('/docs/sdk/daytona')).toBeNull();           // the HTML page route
  expect(rewrite('/docs/../internal/x.md')).toBeNull();
  expect(rewrite('/docs/sdk/%2e%2e/x.md')).toBeNull();
  expect(rewrite('/docs/a/b/c/d.md')).toBeNull();           // deeper than any published page
  expect(rewrite('/docs/sdk/day tona.md')).toBeNull();
});
