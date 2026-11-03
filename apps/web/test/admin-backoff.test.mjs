// The admin panel backs off only on a rate limit (app/admin/admin-backoff.ts).
// Prod 2026-11-03: top-orgs.json answered 503 at the 30 s statement timeout and
// the panel's breaker turned every other call into "panel backing off" for 20 s.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PANEL_BACKOFF_MS, tripsPanelBackoff } from '../app/admin/admin-backoff.ts';

test('a rate limit backs the whole panel off', () => {
  assert.equal(tripsPanelBackoff(429, 'application/json'), true);
  assert.equal(tripsPanelBackoff(429, null), true);
});

test('the edge refusing the client (an HTML 403/503) backs the panel off', () => {
  assert.equal(tripsPanelBackoff(403, 'text/html; charset=utf-8'), true);
  assert.equal(tripsPanelBackoff(503, 'text/html'), true);
  assert.equal(tripsPanelBackoff(503, null), true);
});

test("one endpoint's JSON 503 or 403 from our API stays with that request", () => {
  // apiOnError.ts: c.json({ error: 'database unavailable, retry', code: 'unavailable' }, 503)
  assert.equal(tripsPanelBackoff(503, 'application/json'), false);
  assert.equal(tripsPanelBackoff(403, 'application/json; charset=UTF-8'), false);
  assert.equal(tripsPanelBackoff(500, 'application/json'), false);
  assert.equal(tripsPanelBackoff(200, 'application/json'), false);
});

test('apiFetch asks the module, and the window is unchanged', () => {
  const src = readFileSync(new URL('../app/admin/admin-app.tsx', import.meta.url), 'utf8');
  assert.match(src, /if \(tripsPanelBackoff\(r\.status, r\.headers\.get\('content-type'\)\)\) _apiBackoffUntil = Date\.now\(\) \+ PANEL_BACKOFF_MS;/);
  assert.doesNotMatch(src, /r\.status === 429 \|\| r\.status === 403 \|\| r\.status === 503/);
  assert.equal(PANEL_BACKOFF_MS, 20_000);
});
