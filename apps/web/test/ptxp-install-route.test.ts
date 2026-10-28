// /ptxp/install.sh (app/ptxp/install.sh/route.ts) serves ptxp/install.sh
// byte for byte, as text a shell pipe takes, never shared-cached (it is private).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GET, dynamic } from '../app/ptxp/install.sh/route';

test('serves the repo installer verbatim as text/plain', async () => {
  const res = GET();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  const body = await res.text();
  assert.equal(body, readFileSync(join(__dirname, '..', '..', '..', 'ptxp', 'install.sh'), 'utf8'));
  assert.ok(body.startsWith('#!/bin/sh\n'));
  // A pipe cut short runs nothing: the script is functions until `main "$@"`.
  assert.equal(body.trimEnd().split('\n').at(-1), 'main "$@"');
});

test('is prerendered, not run per request', () => {
  assert.equal(dynamic, 'force-static');
});
