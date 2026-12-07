// AN ORG GRANTED inlineStateful GETS WARM INLINE-IMAGE TEMPLATES (config.ts inlineStatefulEnabled).
//
// An inline-image template (`inline-<spec hash>`, built for POST /v1/sandboxes with an `image`) was always
// capture='none': every create from it cold-booted the disk. A granted org's new inline builds are
// capture='stateful' (the seed baker then captures a warm memory image, and creates restore it), its spec's
// ready_cmd being the capture condition; and an inline template it built before the grant is made stateful the
// next time a create resolves it. Every other org keeps capture='none'. Real Postgres, a ready build host that
// never runs the build.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from '../test/factories';
import { hashImageSpec, resolveImageSpecToTemplate } from './templates';
import { inlineTemplateName } from '../inlineTemplateName';
import { PT_REGION, PT_HOME_REGION } from '../cpRegion';
import { publicRegionForDatacenter } from '../regions';
import { K, __setConfigValueForTest } from '../config';

let pg: ReturnType<typeof postgres> | null = null;
let HOST = '';
const orgs: string[] = [];
const authOf = (orgId: string) => ({ role: 'org', orgId, apiKeyId: null, userId: 'u_inline_stateful', scopes: undefined }) as any;
const freshOrg = async () => { const id = await makeOrg(pg!); orgs.push(id); return id; };
const grant = (...ids: string[]) => __setConfigValueForTest(K.ORG_OVERRIDES, Object.fromEntries(ids.map((id) => [id, { inlineStateful: true }])));
const inlineName = (spec: { base_image: string; steps?: unknown[] }) =>
  inlineTemplateName(hashImageSpec(spec as any), publicRegionForDatacenter(PT_REGION), PT_HOME_REGION);
const rowOf = async (orgId: string) =>
  (await pg!`SELECT id, capture, capture_condition FROM templates WHERE org_id = ${orgId} AND name LIKE 'inline-%' ORDER BY created_at DESC LIMIT 1`)[0] as
    { id: string; capture: string; capture_condition: unknown } | undefined;
const until = async <T>(f: () => Promise<T>, ok: (v: T) => boolean, ms = 5_000): Promise<T> => {
  const end = Date.now() + ms;
  let v = await f();
  while (!ok(v) && Date.now() < end) { await Bun.sleep(50); v = await f(); }
  return v;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 40, ram_total_mb = 32768, disk_total_gb = 500,
                           metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
});
afterAll(async () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  if (!pg) return;
  for (const org of orgs) await pg`DELETE FROM templates WHERE org_id = ${org}`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  for (const org of orgs) await cleanupOrg(pg, org).catch(() => {});
  await pg.end();
});

dbTest('a granted org builds its inline template stateful, with its ready_cmd as the capture condition; another org builds it cold', async () => {
  const granted = await freshOrg(), other = await freshOrg();
  grant(granted);
  const spec = { base_image: 'ubuntu:24.04', steps: [], ready_cmd: 'test -e /etc/os-release' } as any;
  await resolveImageSpecToTemplate(spec, authOf(granted), { waitTimeoutMs: 0 });
  await resolveImageSpecToTemplate(spec, authOf(other), { waitTimeoutMs: 0 });
  const g = await rowOf(granted), o = await rowOf(other);
  expect(g?.capture).toBe('stateful');
  expect(g?.capture_condition).toEqual({ cmd: 'test -e /etc/os-release' });
  expect(o?.capture).toBe('none');
  // No ready_cmd: stateful, taken as soon as the guest answers (no condition).
  const plain = await freshOrg();
  grant(granted, plain);
  await resolveImageSpecToTemplate({ base_image: 'alpine:3.20', steps: [] } as any, authOf(plain), { waitTimeoutMs: 0 });
  const p = await rowOf(plain);
  expect(p?.capture).toBe('stateful');
  expect(p?.capture_condition ?? null).toBeNull();
}, 20_000);

dbTest('an inline template built before the grant is made stateful when a create resolves it; an ungranted org keeps it cold', async () => {
  const granted = await freshOrg(), other = await freshOrg();
  const spec = { base_image: 'ubuntu:24.04', steps: [] } as any;
  const ids: Record<string, string> = {};
  for (const org of [granted, other]) {
    ids[org] = await makeTemplate(pg!, { state: 'ready', hostId: null });
    await pg!`UPDATE templates SET org_id = ${org}, name = ${inlineName(spec)}, image = ${spec.base_image}, capture = 'none' WHERE id = ${ids[org]}`;
  }
  grant(granted);
  const r1 = await resolveImageSpecToTemplate(spec, authOf(granted), { waitTimeoutMs: 0 });
  const r2 = await resolveImageSpecToTemplate(spec, authOf(other), { waitTimeoutMs: 0 });
  // The cached template still serves the create at once: nothing is rebuilt.
  expect(r1).toMatchObject({ templateId: ids[granted], built: false });
  expect(r2).toMatchObject({ templateId: ids[other], built: false });
  const g = await until(() => rowOf(granted), (r) => r?.capture === 'stateful');
  expect(g?.capture).toBe('stateful');
  await Bun.sleep(200);
  expect((await rowOf(other))?.capture).toBe('none');
}, 20_000);

dbTest('a template the seed baker gave up on (capture none, "stateful capture unmet" in its log) is never made stateful again', async () => {
  const granted = await freshOrg();
  const spec = { base_image: 'debian:12', steps: [] } as any;
  const id = await makeTemplate(pg!, { state: 'ready', hostId: null });
  await pg!`UPDATE templates SET org_id = ${granted}, name = ${inlineName(spec)}, image = ${spec.base_image}, capture = 'none',
                   build_logs = 'stateful capture unmet 3x (ready cmd) — serving COLD (no warm snapshot, NOT failed)' WHERE id = ${id}`;
  grant(granted);
  const r = await resolveImageSpecToTemplate(spec, authOf(granted), { waitTimeoutMs: 0 });
  expect(r).toMatchObject({ templateId: id, built: false });
  await Bun.sleep(300);
  expect((await rowOf(granted))?.capture).toBe('none');
}, 20_000);
