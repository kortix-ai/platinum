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

// Prod 2026-11-09: the templates tab's first open after a quiet minute took
// 14.5-17.9 s, all of it the per-template usage aggregate on the request pool.
test('topology.json reads its template counts through cachedAnalytics with a stale window, on the admin pool', () => {
  const body = route('/topology.json');
  expect(body).toContain("cachedAnalytics('admin:topology:templates', TOPOLOGY_TEMPLATES_TTL_MS");
  expect(body).toContain('{ staleMs: TOPOLOGY_TEMPLATES_STALE_MS }');
  expect(body).toContain('() => adminReadDb().execute(topologyTemplatesQuery())');
  // Prod 2026-11-10: with the host and activity reads also on the one-connection
  // admin pool, a topology.json waited behind an analytics refresh (18.8 s against
  // 0.15-0.23 s warm). Only the cached aggregate belongs there.
  expect(body.match(/adminReadDb\(\)/g)?.length).toBe(1);
  expect(body).toContain('const hostRows = await db.execute(sql`');
  expect(body).toContain('const actRows = await db.execute(sql`');
  // live_sbx is one grouped read, not a correlated subquery per template.
  const query = src.slice(src.indexOf('export function topologyTemplatesQuery'), src.indexOf('export function topologyHostMetadata'));
  expect(query).toContain('WITH live AS (');
  expect(query).not.toMatch(/SELECT count\(\*\)::int FROM sandboxes s\s+WHERE s\.template_id = t\.id AND s\.deleted_at IS NULL/);
});

// Prod 2026-11-09: the exact count of 70,701 live sandboxes took 838 ms warm and
// 2.4-7.5 s on a first load; the page of 50 rows took 41 ms.
test('sandboxes.json bounds its total like every other admin list', () => {
  const body = route('/sandboxes.json');
  expect(body).not.toContain('SELECT count(*)::int AS count FROM sandboxes');
  expect(body).toContain('await pageRows(');
  expect(body).toContain('await boundedCount(');
  expect(body).toContain("{ table: 'sandboxes_org_live_count_idx' }");
  expect(body).toContain('total_exact: exact');
});

test('the top-orgs warmer fills the SAME cache entry the route reads', () => {
  const warmer = src.slice(src.indexOf('export function startAdminWarmers'), src.indexOf('export function startAdminWarmers') + 900);
  const body = route('/top-orgs.json');
  const call = "cachedAnalytics('admin:top-orgs', TOP_ORGS_TTL_MS, () => adminReadDb().execute(topOrgsQuery()), { staleMs: TOP_ORGS_STALE_MS })";
  expect(body).toContain(call);
  expect(warmer).toContain(call);
  // Inside the stale window, so a warm entry never expires between two warms.
  expect(warmer).toMatch(/setInterval\(warm, 50 \* 60_000\)/);
  expect(src).toContain('const TOP_ORGS_STALE_MS = 60 * 60_000;');
});
