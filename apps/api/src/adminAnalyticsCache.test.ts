import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The admin panel's heavy reads come from the analytics cache, refreshed behind
// the request (analyticsCache.ts staleMs). Prod 2026-11-03: uncached, they ran on
// the request pool on every poll (capacity.json 21 s, top-orgs.json 30 s and 503,
// capacity-plan.json 4.6 s p90) and stalled /v1 GETs 13:34-13:36.

const src = readFileSync(join(import.meta.dir, 'api/admin.ts'), 'utf8');
const route = (path: string) => src.slice(src.indexOf(`.get('${path}'`), src.indexOf('.get(', src.indexOf(`.get('${path}'`) + 5));

test.each([
  ['/capacity-plan.json', 'admin:capacity-plan'],
  ['/top-orgs.json', 'admin:top-orgs'],
])('%s reads through cachedAnalytics with a stale window', (path, key) => {
  const body = route(path);
  expect(body).toContain(`cachedAnalytics('${key}'`);
  expect(body).toMatch(/staleMs: [A-Z_]+_STALE_MS/);
});

test('capacity.json keeps its history reads cached with a stale window', () => {
  const body = route('/capacity.json');
  for (const key of ['admin:capacity:states', 'admin:capacity:rejections', 'admin:capacity:hourly']) expect(body).toContain(`cachedAnalytics('${key}'`);
  expect(body.match(/staleMs: CAPACITY_HISTORY_STALE_MS/g)?.length).toBe(3);
});
