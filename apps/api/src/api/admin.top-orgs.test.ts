// Focused contract test for GET /internal/admin/top-orgs.json.
// Verifies the attribution query keeps the safety/caveat-defining predicates and
// that database snake_case metrics are exposed as the camelCase admin API shape.

import { test, expect, mock, beforeEach } from 'bun:test';
import { Hono } from 'hono';

let renderedSql = '';
let rows: any[] = [];

mock.module('../db/client', () => ({
  db: {
    execute: async (query: any) => {
      renderedSql = String(query);
      return rows;
    },
    select: () => ({ from() { return this; }, where() { return this; }, limit() { return Promise.resolve([]); } }),
    insert: () => ({ values: async () => undefined }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
  },
  sql: {},
  url: '',
}));

mock.module('../hostCommandPolicy', () => ({
  enqueueHostCommand: async () => 'cmd_x',
  // hosts.ts -> migration.ts statically imports stageCloneBudgetS; this mock
  // replaces the whole module, so the name must exist or the import fails to
  // link with "Export named 'stageCloneBudgetS' not found in module".
  stageCloneBudgetS: () => 0,
}));
mock.module('../audit', () => ({
  deleteAuditTail: () => ({ token: 'delete-audit-test', query: {} as any, finish: async () => {} }),
  auditRaw: async () => undefined,
  ctxActor: () => ({ actorUserId: null, actorType: 'admin_token', source: null, ip: '127.0.0.1', apiKeyId: null }),
  audit: async () => undefined,
}));
mock.module('drizzle-orm', () => ({
  notInArray: () => ({}),
  isNotNull: () => ({}),
  sql: Object.assign((strings: TemplateStringsArray, ...values: any[]) => {
    let out = strings[0] ?? '';
    for (let i = 0; i < values.length; i++) out += String(values[i]) + (strings[i + 1] ?? '');
    return out;
  }, { raw: (s: string) => s, join: () => '' }),
  eq: () => ({}), asc: () => ({}), and: () => ({}), gt: () => ({}), lt: () => ({}), ne: () => ({}), or: () => ({}), inArray: () => ({}), isNull: () => ({}),
  desc: () => ({}),
  // billingFinalize reaches db/pipeline through adminRoute's import graph.
  is: () => false,
  SQL: class {},
  fillPlaceholders: (params: unknown[]) => params,
}));

const { adminRoute } = await import('./admin');
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { userId: 'usr_admin', orgId: 'org_admin', role: 'admin', apiKeyId: null });
  await next();
});
app.route('/', adminRoute);

beforeEach(() => { renderedSql = ''; rows = []; });

test('top-orgs attributes lifecycle, logical storage, and safe inactive templates', async () => {
  rows = [{
    org_id: 'org_1', org_name: 'Acme', org_slug: 'acme', running: 2, stopped: 3,
    archived: 4, failed: 1, created_1h: 5, created_24h: 9, ram_mb_live: 4096,
    cpu_live: 6, logical_disk_gb: 80, snapshot_manifest_bytes: 1234,
    ready_templates: 7, ready_template_source_bytes: 8000,
    inactive_ready_templates_7d: 4, inactive_ready_templates_30d: 2,
    never_used_ready_templates: 1, safe_inactive_ready_templates_7d: 3,
    safe_inactive_ready_template_source_bytes: 4000,
    // Raw per-datacenter rows (jsonb_agg output): two DCs fold into eu-west.
    regions: [
      { region: 'us-east', running: 2, cpu: 4, ram: 2048 },
      { region: 'nl-ams', running: 1, cpu: 2, ram: 1024 },
      { region: 'fr-par', running: 1, cpu: 2, ram: 1024 },
    ],
  }];

  const res = await app.request('/top-orgs.json');
  expect(res.status).toBe(200);
  const body = await res.json() as any[];
  expect(body[0]).toMatchObject({
    orgId: 'org_1', running: 2, stopped: 3, archived: 4, failed: 1,
    created1h: 5, created24h: 9, ramMbLive: 4096, cpuLive: 6,
    logicalDiskGb: 80, snapshotManifestBytes: 1234, readyTemplates: 7,
    readyTemplateSourceBytes: 8000, inactiveReadyTemplates7d: 4,
    inactiveReadyTemplates30d: 2, neverUsedReadyTemplates: 1,
    safeInactiveReadyTemplates7d: 3, safeInactiveReadyTemplateSourceBytes: 4000,
  });

  // DC codes fold up to the public region the admin UI shows, summed per region.
  expect(body[0].regions).toEqual([
    { region: 'us-east', running: 2, cpu: 4, ram: 2048 },
    { region: 'eu-west', running: 2, cpu: 4, ram: 2048 },
  ]);

  expect(renderedSql).toContain("x.state = 'failed-start'");
  // Two index ranges, never `!=`: that reads every live row from the heap.
  expect(renderedSql).toContain("s.state < 'archived'");
  expect(renderedSql).toContain("s.state > 'archived'");
  expect(renderedSql).not.toContain("!= 'archived'");
  expect(renderedSql).toContain('snap_refs_rootfs_size');
  expect(renderedSql).toContain('snap_refs_mem_size');
  expect(renderedSql).toContain("NOW() - INTERVAL '7 days'");
  expect(renderedSql).toContain("NOW() - INTERVAL '30 days'");
  expect(renderedSql).toContain('ref.template_id = t.id AND ref.deleted_at IS NULL');
  // One warm-pool guard per source: live, archived, created, template_activity, region_breakdown.
  expect(renderedSql.match(/org_pool_warm_internal/g)?.length).toBe(5);
  expect(renderedSql).toContain('LEFT JOIN template_activity');
  expect(renderedSql).toContain('region_breakdown');
  expect(renderedSql).toContain("GROUP BY s.org_id, COALESCE(s.region, 'unknown')");
  expect(renderedSql).toContain('org_tombstones');
  expect(renderedSql).toContain('jsonb_agg');
});
