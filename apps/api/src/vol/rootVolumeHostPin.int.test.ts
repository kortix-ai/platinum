// A tenant must not pick the host its sandbox lands on. ?host=<target> on the
// start/resume of a root-volume sandbox (startRootVolumeSandbox) was placement
// onto ANY ready host in the org's pool tiers — general ⊆ every tier, so any
// shared-fleet host, across regions too (scheduleOnHost applies no region
// fence) — gated only by the root-volume feature flag, with no admin check.
// That is deterministic targeted placement: a tenant could park its box on a
// host already running another org's sandboxes (co-residence stops being
// opportunistic) and read back fleet topology via the returned host_id.
//
// Naming a target host is an operator primitive, exactly as /migrate and /move
// are (both admin-only). No SDK/CLI/web client sends ?host=. So the pin is now
// rejected for a non-admin caller (403), while a normal start and an operator
// (admin) pin keep working.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeCreditAccount, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';
import { sandboxesRoute } from '../api/sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let templateId = '';
let pinHost = ''; // a ready, placeable host the tenant tries to pin onto
let ownHost = ''; // the sandbox's own ready host (a normal start lands here)
const FP = 'b'.repeat(64);
const sha = (c: string) => c.repeat(64).slice(0, 64);
const madeVols: string[] = [];
const madeSbx: string[] = [];

const appAs = (role: 'org' | 'admin') => {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => { c.set('auth', { orgId, apiKeyId: null, role }); await next(); });
  app.onError((e, c) => c.json({ error: String(e) }, 500));
  app.route('/', sandboxesRoute);
  return app;
};
const orgApp = appAs('org');
const adminApp = appAs('admin');

/** Make a ready host that scheduleOnHost / schedule will actually place onto. */
async function placeableHost(): Promise<string> {
  const h = await makeHost(pg!, { state: 'ready' });
  await pg!`UPDATE hosts SET pool = 'general', cpu_total = 16, ram_total_mb = 32768, disk_total_gb = 200,
             vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1',
             metadata = '{"cpu_used_pct":0,"volChunkV":1}'::jsonb, last_heartbeat = now() WHERE id = ${h}`;
  return h;
}

/** A stopped root-volume sandbox on `ownHost`, its root mount parked (startable). */
async function stoppedRootSandbox(): Promise<string> {
  const vid = newVolumeId();
  const head = newCommitId();
  madeVols.push(vid);
  await pg!`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes,
             storage_config_fingerprint, gateway_host_id, vol_format, commit_seq, mount_path, created_at)
           VALUES (${vid}, ${orgId}, ${vid.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824,
             ${FP}, ${ownHost}, 2, 1, '/', now())`;
  await pg!`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${vid}, ${orgId}, 1, true, 'init', 'system', ${sha('1')}, ${sha('2')}, 1073741824, true)`;
  await pg!`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${vid}`;
  const sbx = await makeSandbox(pg!, { orgId, templateId, hostId: ownHost }, { state: 'stopped' });
  madeSbx.push(sbx);
  await pg!`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only,
             generation, base_commit_id, mounted_commit_id, state)
           VALUES (${newMountId()}, ${vid}, ${orgId}, ${sbx}, ${ownHost}, '/', '', false, 1, ${head}, ${head}, 'parked')`;
  return sbx;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  await makeCreditAccount(pg, orgId, 1_000_000_000); // positive balance: the /start credit gate must pass
  templateId = await makeTemplate(pg, {});
  pinHost = await placeableHost();
  ownHost = await placeableHost();
});

afterAll(async () => {
  if (!pg) return;
  for (const s of madeSbx) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${s}`;
    await pg`DELETE FROM volume_mounts WHERE sandbox_id = ${s}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${s}`;
    await pg`DELETE FROM sandboxes WHERE id = ${s}`;
  }
  for (const v of madeVols) {
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  for (const h of [pinHost, ownHost]) await pg`DELETE FROM hosts WHERE id = ${h}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('a non-admin ?host= pin on a root-volume start is refused, and the box is left stopped', async () => {
  const sbx = await stoppedRootSandbox();
  const res = await orgApp.request(`/${sbx}/start?host=${pinHost}`, { method: 'POST' });
  const body = await res.json().catch(() => ({})) as any;
  expect(res.status).toBe(403);
  expect(body.code).toBe('forbidden');
  // The claim the route took (stopped -> starting) was given back, so the box
  // is startable again — the refusal must not strand it.
  const [row] = await pg!`SELECT state FROM sandboxes WHERE id = ${sbx}`;
  expect(row!.state).toBe('stopped');
});

dbTest('a non-admin start with NO ?host= is NOT refused — it places normally', async () => {
  const sbx = await stoppedRootSandbox();
  const res = await orgApp.request(`/${sbx}/start`, { method: 'POST' });
  const body = await res.json().catch(() => ({})) as any;
  // Whatever placement decides (here: provisioning on a ready host), it is not
  // this gate — the normal path is untouched.
  expect(res.status).not.toBe(403);
  expect(body.code).not.toBe('forbidden');
  // It reached placement and booted on a host (not the 403 early-out).
  expect(res.status).toBe(200);
  expect(body.state).toBe('provisioning');
  expect(typeof body.host_id).toBe('string');
});

dbTest('an operator (admin) ?host= pin still works and lands on the named host', async () => {
  const sbx = await stoppedRootSandbox();
  const res = await adminApp.request(`/${sbx}/start?host=${pinHost}`, { method: 'POST' });
  const body = await res.json().catch(() => ({})) as any;
  expect(res.status).not.toBe(403);
  expect(body.code).not.toBe('forbidden');
  expect(res.status).toBe(200);
  expect(body.host_id).toBe(pinHost);
});
