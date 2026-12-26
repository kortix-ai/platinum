// AN INLINE IMAGE THE BUILD REFUSES MUST ANSWER THE REFUSAL, NOT A BARE 502.
//
// POST /v1/sandboxes {"image":{"base_image":"alpine:latest"}} answered
// `502 text/plain "error code: 502"` in 0.12 s on prod (2026-11-17). The build
// prelude (templates.ts pickBuildHost) refuses a floating tag with a 400
// floating_tag_rejected Response, but the inline path (buildInlineTemplate)
// turned every Response it did not adopt into a thrown Error, and the create
// answered that 502, whose body Cloudflare replaces with its own page. A 4xx
// refusal of the spec now keeps its status and body (InlineSpecRejectedError);
// a 503 (no healthy host) is still an Error. Real router, real Postgres.
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeHost, makeTemplate, cleanupOrg } from '../test/factories';
import { K, loadConfig, setConfig } from '../config';
import { sandboxesRoute } from './sandboxes';
import { resolveImageSpecToTemplate } from './templates';

let pg: ReturnType<typeof postgres> | null = null;
let HOST = '';
let ORG = '';                     // the org the router's auth stands for
const orgs: string[] = [];
let savedOverrides: Array<{ key: string; value: unknown; updated_by: string | null }> = [];

const authOf = (orgId: string) => ({ role: 'org', orgId, apiKeyId: null, userId: 'u_inline_spec_rejected', scopes: undefined }) as any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', authOf(ORG)); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);

const create = (body: Record<string, unknown>) => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ cpu: 1, ram_mb: 512, disk_gb: 2, ...body }),
});
const freshOrg = async () => { const id = await makeOrg(pg!); orgs.push(id); return id; };
const templatesOf = async (orgId: string) =>
  (await pg!`SELECT count(*)::int AS n FROM templates WHERE org_id = ${orgId}`)[0].n as number;
const commandsOnHost = async () =>
  (await pg!`SELECT count(*)::int AS n FROM host_commands WHERE host_id = ${HOST}`)[0].n as number;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 40, ram_total_mb = 32768, disk_total_gb = 500,
                           metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
  savedOverrides = await pg`SELECT key, value, updated_by FROM app_config WHERE key = ${K.ORG_OVERRIDES}`;
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM app_config WHERE key = ${K.ORG_OVERRIDES}`.catch(() => {});
  for (const r of savedOverrides) {
    await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${r.key}, ${pg.json(r.value as any)}, ${r.updated_by})`.catch(() => {});
  }
  await loadConfig().catch(() => {});
  for (const org of orgs) {
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`.catch(() => {});
    await pg`DELETE FROM templates WHERE org_id = ${org}`.catch(() => {});
  }
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  for (const org of orgs) await cleanupOrg(pg, org).catch(() => {});
  await pg.end();
});

dbTest('POST /v1/sandboxes with a floating-tag image: 400 floating_tag_rejected, JSON, not a 502', async () => {
  ORG = await freshOrg();
  const t0 = Date.now();
  const r = await create({ image: { base_image: 'alpine:latest' } });
  const text = await r.text();
  expect(r.status, text.slice(0, 300)).toBe(400);
  expect(r.headers.get('content-type') ?? '').toContain('application/json');
  const body = JSON.parse(text);
  expect(body.code).toBe('floating_tag_rejected');
  expect(body.rejected).toBe('alpine:latest');
  expect(body.error).toContain('pinned');
  expect(Date.now() - t0).toBeLessThan(10_000);  // refused up front, no build wait
  // Nothing was built or queued.
  expect(await templatesOf(ORG)).toBe(0);
  expect(await commandsOnHost()).toBe(0);
}, 20_000);

dbTest('resolveImageSpecToTemplate throws InlineSpecRejectedError carrying the 400 and its body', async () => {
  const org = await freshOrg();
  const err = await resolveImageSpecToTemplate({ base_image: 'node:lts' }, authOf(org), { waitTimeoutMs: 5_000 })
    .then(() => { throw new Error('resolved a floating tag'); }, (e) => e);
  expect(err.name).toBe('InlineSpecRejectedError');
  expect(err.status).toBe(400);
  expect(err.body).toMatchObject({ code: 'floating_tag_rejected', rejected: 'node:lts' });
  expect(await templatesOf(org)).toBe(0);
}, 20_000);

dbTest('a spec over the org template size cap: 400 template_size_cap_exceeded with max_size_mb', async () => {
  // The other 4xx the build prelude answers for a bad spec passes through too.
  ORG = await freshOrg();
  await setConfig(K.ORG_OVERRIDES, { [ORG]: { maxTemplateSizeMb: 512 } }, 'inline-spec-rejected.int');
  await loadConfig();
  try {
    const r = await create({ image: { base_image: 'alpine:3.20', size_mb: 1024 } });
    const body = await r.json() as any;
    expect(r.status, JSON.stringify(body).slice(0, 300)).toBe(400);
    expect(body).toEqual({ error: 'size_mb exceeds per-org cap of 512 MB', code: 'template_size_cap_exceeded', max_size_mb: 512 });
    expect(await templatesOf(ORG)).toBe(0);
  } finally {
    await pg!`DELETE FROM app_config WHERE key = ${K.ORG_OVERRIDES}`;
    await loadConfig();
  }
}, 20_000);

dbTest('no healthy build host (a 503) is not a spec refusal: still a plain Error', async () => {
  // The only host is in fr-par (eu-west); us-east has none, so the prelude
  // answers 503 unavailable. That stays what it was.
  const org = await freshOrg();
  const err = await resolveImageSpecToTemplate({ base_image: 'alpine:3.20', region: 'us-east' }, authOf(org), { waitTimeoutMs: 5_000 })
    .then(() => { throw new Error('resolved with no host'); }, (e) => e);
  expect(err.name).toBe('Error');
  expect(err.message).toStartWith('No build host: ');
  expect(err.message).toContain('"code":"unavailable"');
}, 20_000);

dbTest('a default create whose configured default image is refused: 503, not retryable, ours', async () => {
  // The caller sent no image (no registered pt-base: the create builds
  // PT_DEFAULT_IMAGE inline), so a refusal of it is a platform misconfiguration.
  ORG = await freshOrg();
  const prev = process.env.PT_DEFAULT_IMAGE;
  process.env.PT_DEFAULT_IMAGE = 'python:latest';
  try {
    const r = await create({});
    const body = await r.json() as any;
    expect(r.status, JSON.stringify(body).slice(0, 300)).toBe(503);
    expect(body.code).toBe('image_build_unavailable');
    expect(body.retryable).toBe(false);
    expect(body.error).toBe('default template build failed');
    expect(body.detail).toContain('pinned');
  } finally {
    if (prev === undefined) delete process.env.PT_DEFAULT_IMAGE; else process.env.PT_DEFAULT_IMAGE = prev;
  }
}, 20_000);

dbTest('POST /v1/sandboxes with an untagged image: 400 floating_tag_rejected (it is :latest), no build', async () => {
  // The prod repro (2026-11-17): `alpine` with no tag answered 201 and built
  // alpine:latest, because the tag was read as `image.split(':')[1]`.
  ORG = await freshOrg();
  const res = create({ image: { base_image: 'alpine', steps: [] } });
  const r = await Promise.race([res, Bun.sleep(10_000).then(() => null)]);
  expect(await templatesOf(ORG), 'the create started a build of an untagged image').toBe(0);
  expect(r, 'the create is still waiting on a build').not.toBeNull();
  const body = await r!.json() as any;
  expect(r!.status, JSON.stringify(body).slice(0, 300)).toBe(400);
  expect(body).toEqual({
    error: 'image tag must be pinned: "alpine" has no tag, so it builds :latest, which moves. Pin a tag like alpine:3.20, or a @sha256 digest',
    code: 'floating_tag_rejected',
    rejected: 'alpine',
  });
  expect(await commandsOnHost()).toBe(0);
}, 20_000);

dbTest('an org at its template quota: 429 org_template_quota_exceeded, JSON, not a 502', async () => {
  // Dev 2026-11-27: with the org at 40/40 templates, an inline-image create answered `502 "error code: 502"` in
  // 0.08 s while POST /v1/templates/from-spec answered the 429. The admission refusal was thrown as a plain Error.
  ORG = await freshOrg();
  const tpl = await makeTemplate(pg!, { state: 'ready' });
  await pg!`UPDATE templates SET org_id = ${ORG} WHERE id = ${tpl}`;
  await setConfig(K.ORG_OVERRIDES, { [ORG]: { templates: 1 } }, 'inline-spec-rejected.int');
  await loadConfig();
  try {
    const r = await create({ image: { base_image: 'python:3.13-slim', steps: [{ op: 'env', key: 'LOG_LEVEL', value: 'info' }] } });
    const text = await r.text();
    expect(r.status, text.slice(0, 300)).toBe(429);
    expect(r.headers.get('content-type') ?? '').toContain('application/json');
    expect(JSON.parse(text)).toMatchObject({ code: 'org_template_quota_exceeded', quota: 1, used: 1 });
    expect(await templatesOf(ORG)).toBe(1);   // nothing new built
    expect(await commandsOnHost()).toBe(0);
  } finally {
    await pg!`DELETE FROM app_config WHERE key = ${K.ORG_OVERRIDES}`;
    await loadConfig();
  }
}, 20_000);
