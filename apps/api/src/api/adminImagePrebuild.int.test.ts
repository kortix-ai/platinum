// POST /internal/admin/orgs/:orgId/images/prebuild (adminImagePrebuild.ts) on real Postgres, with a ready build
// host that never runs the build. The operator's prebuild leaves exactly the inline template a region-less image
// create of that org resolves (same name, same org scope), so that create is a cache hit; a second call never
// starts a second build; a non-public image, another region, an unknown org and a non-operator are refused, and
// every call that names an org is audited.
import { afterAll, beforeAll, beforeEach, expect, mock } from 'bun:test';
import type postgres from 'postgres';
import type { PullAnswer } from '../registryProbe';

// This control plane serves eu-west (and its datacenters); us-east is another control plane's.
const realRegions = await import('../regions');
mock.module('../regions', () => ({
  ...realRegions,
  myDatacenters: () => ['eu-west', 'fr-par', 'nl-ams'],
  apiOriginForRegion: (r: string) => `https://${r}.api.example`,
}));
const { Hono } = await import('hono');
const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { makeOrg, makeHost, cleanupOrg } = await import('../test/factories');
const { flushAudit } = await import('../audit');
const { makeAdminImagePrebuildRoute } = await import('./adminImagePrebuild');
const { resolveImageSpecToTemplate } = await import('./templates');

let pg: ReturnType<typeof postgres> | null = null;
let HOST = '', ORG = '';
let pull: PullAnswer = { public: true };
let role: 'admin' | 'org' = 'admin';
const pulled: string[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role, orgId: role === 'admin' ? 'org_operator' : ORG, apiKeyId: 'key_operator' }); await next(); });
let creditBlock: string | null = null;
const deps = (over: Record<string, unknown> = {}) => ({
  pull: async (ref: string) => { pulled.push(ref); return pull; },
  resolve: resolveImageSpecToTemplate,
  hereRegion: () => 'eu-west',
  creditGate: async () => creditBlock,
  ...over,
}) as any;
app.route('/internal/admin', makeAdminImagePrebuildRoute(deps()));
// The same route on a us-east control plane (its own region, which this org is not granted).
const east = new Hono<{ Variables: { auth: any } }>();
east.use('*', async (c, next) => { c.set('auth', { role: 'admin', orgId: 'org_operator', apiKeyId: 'key_operator' }); await next(); });
east.route('/internal/admin', makeAdminImagePrebuildRoute(deps({ hereRegion: () => 'us-east' })));
const prebuild = (body: unknown, org = ORG, on: { request: typeof app.request } = app) => on.request(`/internal/admin/orgs/${org}/images/prebuild`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const NO_ORG = 'org_01JNOSUCHORGPREBUILD0000';
const inlineRows = async (org = ORG) =>
  (await pg!`SELECT id, name, state FROM templates WHERE org_id = ${org} AND name LIKE 'inline-%'`) as unknown as { id: string; name: string; state: string }[];
const audits = async () => {
  await flushAudit();
  return (await pg!`SELECT status, resource_id, metadata FROM audit_events WHERE org_id = ${ORG} AND action = 'template.prebuild' ORDER BY created_at`) as unknown as any[];
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 40, ram_total_mb = 32768, disk_total_gb = 500,
                           metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
});
beforeEach(async () => {
  pull = { public: true }; role = 'admin'; pulled.length = 0; creditBlock = null;
  if (DB_READY && !ORG) ORG = await makeOrg(pg!);
});
afterAll(async () => {
  if (!pg) return;
  await flushAudit().catch(() => {});
  await pg`DELETE FROM templates WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM audit_events WHERE org_id = ${ORG} OR (action = 'template.prebuild' AND org_id IS NULL AND metadata->>'target_org' = ${NO_ORG})`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  if (ORG) await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

dbTest('a prebuild starts the org\'s inline build (202), is idempotent while it builds and once ready (200), and a region-less create of the org resolves the same template', async () => {
  const first = await prebuild({ image: 'ubuntu:24.04' });
  expect(first.status).toBe(202);
  const a = await first.json() as any;
  expect(a).toMatchObject({ org_id: ORG, image: 'ubuntu:24.04', region: 'eu-west', state: 'building', started: true });
  expect(a.template_id).toMatch(/^tpl_/);
  expect(pulled).toEqual(['ubuntu:24.04']);
  const rows = await inlineRows();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ id: a.template_id, state: 'building' });
  expect(a.name).toBe(rows[0].name);
  const builds = async () => (await pg!`SELECT count(*)::int AS n FROM host_commands WHERE host_id = ${HOST} AND op = 'template.build_from_spec'`)[0].n;
  expect(await builds()).toBe(1);

  // Polling while it builds joins the same build.
  const again = await prebuild({ image: 'ubuntu:24.04' });
  expect(again.status).toBe(202);
  expect(await again.json()).toMatchObject({ template_id: a.template_id, started: false });
  expect(await builds()).toBe(1);

  // The host finishes the build: the call answers 200 with the same id, and starts nothing.
  await pg!`UPDATE templates SET state = 'ready' WHERE id = ${a.template_id}`;
  const done = await prebuild({ image: 'ubuntu:24.04', region: 'eu-west' });
  expect(done.status).toBe(200);
  expect(await done.json()).toMatchObject({ template_id: a.template_id, state: 'ready', started: false });
  expect(await builds()).toBe(1);

  // What the create route resolves for `{"image":{"base_image":"ubuntu:24.04"}}` from this org (CreateBody's
  // ImageSpecZ fills steps: []; a region-less create adds region: undefined): the prebuilt template, ready, no build.
  const create = await resolveImageSpecToTemplate({ base_image: 'ubuntu:24.04', steps: [], region: undefined } as any,
    { role: 'org', orgId: ORG, apiKeyId: 'key_of_the_org' } as any, { waitTimeoutMs: 0 });
  expect(create).toMatchObject({ templateId: a.template_id, built: false });
  expect(await builds()).toBe(1);

  const rowsAudited = await audits();
  expect(rowsAudited.map((r) => r.status)).toEqual(['ok', 'ok', 'ok']);
  expect(rowsAudited[0]).toMatchObject({ resource_id: a.template_id });
  expect(rowsAudited[0].metadata).toMatchObject({ image: 'ubuntu:24.04', state: 'building', started: true });
}, 30_000);

dbTest('a failed build is answered with its log, not rebuilt by a poll; rebuild: true builds it again', async () => {
  const builds = async () => (await pg!`SELECT count(*)::int AS n FROM host_commands WHERE host_id = ${HOST} AND op = 'template.build_from_spec'`)[0].n;
  const first = await prebuild({ image: 'debian:12-slim' });
  expect(first.status).toBe(202);
  const { template_id: failedId } = await first.json() as any;
  await pg!`UPDATE templates SET state = 'failed', build_logs = 'pull: manifest unknown for linux/amd64' WHERE id = ${failedId}`;
  const n = await builds();
  for (let i = 0; i < 2; i++) {
    const poll = await prebuild({ image: 'debian:12-slim' });
    expect(poll.status).toBe(422);
    expect(await poll.json()).toMatchObject({ code: 'image_build_failed', template_id: failedId, build_logs: 'pull: manifest unknown for linux/amd64', retryable: false });
  }
  expect(await builds()).toBe(n);
  expect((await pg!`SELECT state FROM templates WHERE id = ${failedId}`)[0]?.state).toBe('failed');
  const again = await prebuild({ image: 'debian:12-slim', rebuild: true });
  expect(again.status).toBe(202);
  const b = await again.json() as any;
  expect(b).toMatchObject({ state: 'building', started: true });
  expect(b.template_id).not.toBe(failedId);
  expect(await builds()).toBe(n + 1);
}, 30_000);

dbTest('refused before any build: a region the org is not granted, an org its credit gate blocks', async () => {
  const before = (await inlineRows()).length;
  const r = await prebuild({ image: 'ubuntu:24.04' }, ORG, east);
  expect(r.status).toBe(403);
  expect(await r.json()).toMatchObject({ code: 'region_not_enabled', region: 'us-east' });
  creditBlock = 'org_suspended';
  const s = await prebuild({ image: 'alpine:3.20' });
  expect(s.status).toBe(403);
  expect(await s.json()).toMatchObject({ code: 'organization_suspended' });
  expect(pulled).toEqual([]);
  expect((await inlineRows()).length).toBe(before);
});

dbTest('an image an anonymous pull cannot read is refused before any build, and audited', async () => {
  pull = { public: false, status: 401, reason: 'an anonymous pull cannot read docker.io/team/private:1 (401)' };
  const before = (await inlineRows()).length;
  const r = await prebuild({ image: 'team/private:1' });
  expect(r.status).toBe(422);
  expect(await r.json()).toMatchObject({ code: 'image_not_public', registry_status: 401 });
  expect((await inlineRows()).length).toBe(before);
  pull = { public: null, reason: 'registry-1.docker.io did not answer' };
  const u = await prebuild({ image: 'team/maybe:1' });
  expect(u.status).toBe(503);
  expect(await u.json()).toMatchObject({ code: 'image_check_unavailable' });
  expect((await inlineRows()).length).toBe(before);
  const denied = (await audits()).filter((a) => a.status === 'denied').map((a) => a.metadata.code);
  expect(denied).toEqual(expect.arrayContaining(['image_not_public', 'image_check_unavailable']));
});

dbTest('refused: a floating tag, a malformed body, an unknown org, a non-operator; nothing is built', async () => {
  const before = (await inlineRows()).length;
  const f = await prebuild({ image: 'ubuntu:latest' });
  expect(f.status).toBe(400);
  expect(await f.json()).toMatchObject({ code: 'floating_tag_rejected' });
  expect((await prebuild({ image: 'ubuntu:24.04', steps: ['RUN x'] })).status).toBe(400);
  await pg!`DELETE FROM audit_events WHERE action = 'template.prebuild' AND org_id IS NULL AND metadata->>'target_org' = ${NO_ORG}`;
  expect((await prebuild({}, NO_ORG)).status).toBe(404);
  await flushAudit();
  // Recorded without an org: the audit row's foreign key names only organizations that exist.
  const orphan = await pg!`SELECT org_id FROM audit_events WHERE action = 'template.prebuild' AND metadata->>'target_org' = ${NO_ORG}`;
  expect(orphan.map((r: any) => r.org_id)).toEqual([null]);
  // Another control plane's region: built there, so the call names where to send it.
  const w = await prebuild({ image: 'ubuntu:24.04', region: 'us-east' });
  expect(w.status).toBe(409);
  expect(await w.json()).toMatchObject({ code: 'wrong_region', region: 'us-east', api_url: 'https://us-east.api.example' });
  expect((await prebuild({ image: 'ubuntu:24.04', region: 'mars-1' })).status).toBe(400);
  role = 'org';
  expect((await prebuild({ image: 'ubuntu:24.04' })).status).toBe(403);
  expect(pulled).toEqual([]);
  expect((await inlineRows()).length).toBe(before);
});
