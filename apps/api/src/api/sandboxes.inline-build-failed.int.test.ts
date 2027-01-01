// AN INLINE IMAGE THAT DOES NOT BUILD MUST SAY WHY, NOT TIME OUT A 502.
//
// POST /v1/sandboxes with `image` waits for the build. The wait returned false
// both when the template row went `failed` (it carries build_logs) and when the
// deadline passed, so a build that failed in 20 s threw "did not reach ready
// within 240000ms", and the create answered 502 with that as the detail.
// Cloudflare in front of the API replaces a 502's body with its own page, so
// the caller saw neither the detail nor the log (Harbor integration build,
// 2026-11-16). A failed build now answers 422 image_build_failed with the tail
// of its log (503 when the fault is ours: a lost build host, or the platform's
// default image); a wait that runs out is a retryable 503 image_build_pending
// (it was a 502, and the edge cut it at ~90 s anyway). Real router, real
// Postgres, a ready build host that never runs the command: the test plays the
// host by flipping the row to `failed`.
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { hashImageSpec, resolveImageSpecToTemplate } from './templates';
import { inlineTemplateName } from '../inlineTemplateName';
import { PT_REGION, PT_HOME_REGION } from '../cpRegion';
import { publicRegionForDatacenter } from '../regions';

let pg: ReturnType<typeof postgres> | null = null;
let HOST = '';
let ORG = '';                     // the org the router's auth stands for
const orgs: string[] = [];
const globalTemplates: string[] = [];

const authOf = (orgId: string) => ({ role: 'org', orgId, apiKeyId: null, userId: 'u_inline_build_failed', scopes: undefined }) as any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', authOf(ORG)); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);

const create = (body: Record<string, unknown>) => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ cpu: 1, ram_mb: 512, disk_gb: 2, ...body }),
});

const freshOrg = async () => { const id = await makeOrg(pg!); orgs.push(id); return id; };
// The inline template name a create computes for `spec` (templates.ts).
const inlineName = (spec: { base_image: string; steps?: unknown[] }) =>
  inlineTemplateName(hashImageSpec(spec as any), publicRegionForDatacenter(PT_REGION), PT_HOME_REGION);
// A `building` inline row the next resolve for `spec` in `orgId` waits on.
const buildingRow = async (orgId: string | null, spec: { base_image: string; steps?: unknown[] }) => {
  const id = await makeTemplate(pg!, { state: 'building', hostId: null });
  await pg!`UPDATE templates SET org_id = ${orgId}, name = ${inlineName(spec)}, image = ${spec.base_image} WHERE id = ${id}`;
  if (orgId === null) globalTemplates.push(id);
  return id;
};
// What the host-agent reports when the image does not build.
const failBuild = (id: string, logs: string) =>
  pg!`UPDATE templates SET state = 'failed', build_logs = ${logs} WHERE id = ${id}`;
const until = async <T>(f: () => Promise<T>, ok: (v: T) => boolean, ms = 10_000): Promise<T> => {
  const end = Date.now() + ms;
  let v = await f();
  while (!ok(v) && Date.now() < end) { await Bun.sleep(50); v = await f(); }
  return v;
};
// The row a create's own build inserted (each test that builds has its own org).
const ownBuilding = (orgId: string) =>
  until(async () => (await pg!`SELECT id, name FROM templates WHERE org_id = ${orgId} AND state = 'building'`)[0] as { id: string; name: string } | undefined, Boolean);

// A log longer than the tail, with its head and its last line telling apart
// "the tail" from "the head" or "all of it".
const LONG_LOG = 'STEP 1/2: FROM alpine:3.20\n' + 'x'.repeat(6000) + '\nERROR: unable to select packages: nosuchpkg (no such package)\n';
const TAIL = LONG_LOG.slice(-4000);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 40, ram_total_mb = 32768, disk_total_gb = 500,
                           metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
});
afterAll(async () => {
  if (!pg) return;
  for (const org of orgs) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`.catch(() => {});
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`.catch(() => {});
    await pg`DELETE FROM templates WHERE org_id = ${org}`.catch(() => {});
  }
  if (globalTemplates.length) await pg`DELETE FROM templates WHERE id IN ${pg(globalTemplates)}`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  for (const org of orgs) await cleanupOrg(pg, org).catch(() => {});
  await pg.end();
});

dbTest('the wait reports a failed build as a build failure with its log tail, at once, not as a timeout', async () => {
  const org = await freshOrg();
  const spec = { base_image: 'alpine:3.20', steps: [] };
  const tpl = await buildingRow(org, spec);
  const t0 = Date.now();
  const waiting = resolveImageSpecToTemplate(spec, authOf(org), { waitTimeoutMs: 60_000 }).then(
    () => { throw new Error('resolved a failed build'); }, (e) => e);
  await Bun.sleep(300);
  await failBuild(tpl, LONG_LOG);
  const err = await waiting;
  expect(err.message).not.toContain('did not reach ready');
  expect(err.name).toBe('InlineBuildFailedError');
  expect(err.templateId).toBe(tpl);
  expect(err.buildLogs).toBe(TAIL);             // the last 4000 characters, not the head
  expect(Date.now() - t0).toBeLessThan(10_000);  // seen on the next poll, not at the deadline
}, 20_000);

dbTest('a wait that runs out is still the timeout error', async () => {
  const org = await freshOrg();
  const spec = { base_image: 'alpine:3.20', steps: [] };
  const tpl = await buildingRow(org, spec);
  const err = await resolveImageSpecToTemplate(spec, authOf(org), { waitTimeoutMs: 700 }).then(
    () => { throw new Error('resolved a build that never finished'); }, (e) => e);
  expect(err.name).toBe('InlineBuildPendingError');
  expect(err.message).toBe(`Template ${tpl} did not reach ready within 700ms`);
}, 20_000);

dbTest('a failed build the caller does not own (a global row it adopted) fails without its log', async () => {
  // Build logs go to the owning org only (templates.ts ownsTemplate). A create
  // whose spec matches a global row that is still building waits on that row.
  const org = await freshOrg();
  const spec = { base_image: 'alpine:3.19', steps: [] };
  const tpl = await buildingRow(null, spec);
  const waiting = resolveImageSpecToTemplate(spec, authOf(org), { waitTimeoutMs: 60_000 }).then(
    () => { throw new Error('resolved a failed build'); }, (e) => e);
  await Bun.sleep(300);
  await failBuild(tpl, 'global build output');
  const err = await waiting;
  expect(err.name).toBe('InlineBuildFailedError');
  expect(err.templateId).toBe(tpl);
  expect(err.buildLogs).toBeNull();
}, 20_000);

dbTest('POST /v1/sandboxes with an image that does not build: 422 image_build_failed with the log tail', async () => {
  ORG = await freshOrg();
  const res = create({ image: { base_image: 'alpine:3.20', steps: [{ op: 'run', cmd: 'apk add --no-cache nosuchpkg' }] } });
  const row = await ownBuilding(ORG);
  expect(row, 'the create never started its build').toBeTruthy();
  expect(row!.name.startsWith('inline-')).toBe(true);
  await failBuild(row!.id, LONG_LOG);
  const r = await res;
  const body = await r.json() as any;
  expect(r.status, JSON.stringify(body).slice(0, 300)).toBe(422);
  expect(body).toEqual({
    error: 'inline-image build failed',
    code: 'image_build_failed',
    template_id: row!.id,
    build_logs: TAIL,
  });
}, 30_000);

dbTest('a default create whose default image does not build: 503, not retryable, under the default wording', async () => {
  // No template and no registered default: the create builds the default image
  // inline (defaultTemplate.ts), and says so in `error`.
  ORG = await freshOrg();
  const res = create({});
  const row = await ownBuilding(ORG);
  expect(row, 'the create never started the default build').toBeTruthy();
  await failBuild(row!.id, 'ERROR: pull python:3.12-slim: manifest unknown\n');
  const r = await res;
  const body = await r.json() as any;
  // The caller sent no image, so they cannot fix it, and it fails the same way
  // again: ours (503), and the SDKs must not retry it.
  expect(r.status, JSON.stringify(body).slice(0, 300)).toBe(503);
  expect(body).toEqual({
    error: 'default template build failed',
    code: 'image_build_unavailable',
    retryable: false,
    template_id: row!.id,
    build_logs: 'ERROR: pull python:3.12-slim: manifest unknown\n',
  });
}, 30_000);

// The reconciler's own words when it fails a build whose host died (reconciler.ts).
const HOST_LOST = 'Step 3/7 : RUN pip install numpy\n'
  + '\n[reconcile] build host host_dead lost and no healthy replacement host became available within the capacity-wait deadline'
  + ' — terminalized to failed so callers stop polling forever (see host_commands for the underlying command).';

dbTest('a build the reconciler failed because its host was lost: 503 retryable, with the log', async () => {
  ORG = await freshOrg();
  const res = create({ image: { base_image: 'alpine:3.20', steps: [{ op: 'run', cmd: 'true' }] } });
  const row = await ownBuilding(ORG);
  expect(row, 'the create never started its build').toBeTruthy();
  await failBuild(row!.id, HOST_LOST);
  const r = await res;
  const body = await r.json() as any;
  expect(r.status, JSON.stringify(body).slice(0, 300)).toBe(503);
  expect(body).toEqual({
    error: 'inline-image build failed',
    code: 'image_build_unavailable',
    retryable: true,
    template_id: row!.id,
    build_logs: HOST_LOST,
  });
}, 30_000);

dbTest('a build the reconciler failed for going silent on a live host stays the caller\'s 422', async () => {
  // A RUN that hangs looks the same to the reconciler, so retrying is no fix.
  ORG = await freshOrg();
  const res = create({ image: { base_image: 'alpine:3.20', steps: [{ op: 'run', cmd: 'read x' }] } });
  const row = await ownBuilding(ORG);
  expect(row, 'the create never started its build').toBeTruthy();
  const silent = '\n[reconcile] build produced no output for > 20 min while the host stayed live — terminalized as a stalled/wedged build';
  await failBuild(row!.id, silent);
  const r = await res;
  const body = await r.json() as any;
  expect(r.status, JSON.stringify(body).slice(0, 300)).toBe(422);
  expect(body.code).toBe('image_build_failed');
}, 30_000);

dbTest('a create whose build wait ends without a failed build answers a retryable 503, inside the edge budget', async () => {
  // The create waits at most 70 s for a build (the edge answers its own 504
  // page at ~90-100 s; Dev 2026-12-04, the first node:22 create). A row that
  // disappears mid-wait ends the wait through the same `false` the deadline
  // does, so it pins the status and body the deadline answers with.
  ORG = await freshOrg();
  const spec = { base_image: 'alpine:3.18', steps: [] };
  const tpl = await buildingRow(ORG, spec);
  const res = create({ image: spec });
  await Bun.sleep(1500);                         // the create is polling the row
  await pg!`DELETE FROM templates WHERE id = ${tpl}`;
  const r = await res;
  const body = await r.json() as any;
  expect(r.status, JSON.stringify(body).slice(0, 300)).toBe(503);
  expect(r.headers.get('retry-after')).toBe('5');
  expect(body).toEqual({
    error: 'the image is still building; retry the create',
    code: 'image_build_pending', retryable: true, retry_after: 5,
    template_id: tpl,
    detail: `Template ${tpl} did not reach ready within 70000ms`,
  });
  // It waited on the row it found; it did not start a build of its own.
  expect((await pg!`SELECT count(*)::int AS n FROM templates WHERE org_id = ${ORG}`)[0].n).toBe(0);
}, 30_000);
