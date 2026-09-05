// THE EDGE'S WAKE, THROUGH THE WHOLE SERVER — auth, host confinement, the /v1
// scope middleware, the handler. A route-level test proved the handler; on dev
// the wake still never produced a sandbox.resume audit row, so some layer in
// front refuses a host credential. This boots the real server and asks it with
// a real pt_live_ host key bound to the sandbox's host.
import { beforeAll, afterAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';

process.env.PORT = '0';
let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', HOST_A = '', HOST_B = '', SBX = '', KEY_A = '', KEY_B = '', KEY_LEGACY = '';
let srv: { port: number; stop?: (force?: boolean) => void } | null = null;
const keyIds: string[] = [];

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
/** A pt_live_ key with host scope; bound to a host when `hostId` is given (the register path), legacy-unbound otherwise. */
async function mintHostKey(hostId: string | null, tag: string): Promise<string> {
  const pub = `rh${tag}${Math.random().toString(36).slice(2, 10)}`;
  const token = `pt_live_${pub}_${Math.random().toString(36).slice(2, 18)}`;
  const id = 'key_' + pub; keyIds.push(id);
  await pg!`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name, host_id)
            VALUES (${id}, ${ORG}, ${'pt_live_' + pub}, ${await sha256Hex(token)}, ${pg!.json(['host:*'])}, ${'host key ' + tag}, ${hostId})`;
  return token;
}
const resume = (token: string, id: string) => fetch(`http://127.0.0.1:${srv!.port}/v1/sandboxes/${id}/resume`, {
  method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
});
// The edge's post-wake state poll (apps/edge routeViaCP): GET the sandbox until
// state=running with an internal_ip. Same key, same pin.
const getSbx = (token: string, id: string) => fetch(`http://127.0.0.1:${srv!.port}/v1/sandboxes/${id}`, {
  headers: { authorization: `Bearer ${token}` },
});

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg); TPL = await makeTemplate(pg);
  HOST_A = await makeHost(pg, { state: 'ready' }); HOST_B = await makeHost(pg, { state: 'ready' });
  for (const [i, h] of [HOST_A, HOST_B].entries()) await pg`
    UPDATE hosts SET cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
      cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = 'x86', region = 'test-dc', secret_policy_v = 0, proxy_reachable = true,
      public_ip = ${'198.51.100.' + (30 + i)}, last_heartbeat = now(),
      metadata = jsonb_build_object('cpu_used_pct', 1, 'load1', 0.5, 's3Configured', true, 'dataRoot', '/var/platinum/data')
    WHERE id = ${h}`;
  SBX = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST_A }, { state: 'stopped' });
  KEY_A = await mintHostKey(HOST_A, 'a'); KEY_B = await mintHostKey(HOST_B, 'b'); KEY_LEGACY = await mintHostKey(null, 'l');
  srv = (await import('../server')).default as any;
});
afterAll(async () => {
  if (!pg) return;
  try { srv?.stop?.(true); } catch {}
  await pg`DELETE FROM host_commands WHERE sandbox_id = ${SBX}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM api_keys WHERE id = ANY(${keyIds}::text[])`;
  await pg`DELETE FROM hosts WHERE id IN (${HOST_A}, ${HOST_B})`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest("another host's bound key gets 404 through the full server — the sandbox is not its to wake", async () => {
  const r = await resume(KEY_B, SBX);
  expect(r.status, await r.text()).toBe(404);
});

dbTest('a legacy host key with no binding and no host-shaped name cannot wake anything (no host id to pin to)', async () => {
  const r = await resume(KEY_LEGACY, SBX);
  expect([403, 404]).toContain(r.status);
  expect((await pg!`SELECT state FROM sandboxes WHERE id = ${SBX}`)[0].state).toBe('stopped');
});

dbTest("the host's own bound key wakes its stopped sandbox through auth, confinement, scope and handler — 200, starting, start enqueued for that host", async () => {
  const r = await resume(KEY_A, SBX);
  expect(r.status, await r.text()).toBe(200);
  expect((await pg!`SELECT state FROM sandboxes WHERE id = ${SBX}`)[0].state).toBe('starting');
  const cmds = await pg!`SELECT host_id FROM host_commands WHERE sandbox_id = ${SBX} AND op = 'sandbox.start'`;
  expect(cmds.length).toBe(1);
  expect(cmds[0].host_id).toBe(HOST_A);
});

// dev, 2026-09-05 01:18:31Z: resume → 200, the VM resumed from its stop snapshot
// in 778 ms, and the edge served a 404 thirty seconds later — its state poll
// was refused (GET /v1/sandboxes/:id was outside the host allowlist), so the
// wake was fired and never observed. The poll must pass the same four layers
// the resume does, and be pinned the same way.
dbTest("the host's own bound key reads its sandbox: 200 with the state and the internal ip field the edge polls for", async () => {
  const r = await getSbx(KEY_A, SBX);
  expect(r.status, await r.clone().text()).toBe(200);
  const body: any = await r.json();
  expect(body.id).toBe(SBX);
  expect(typeof body.state).toBe('string');
  // The edge reads `internalIp ?? internal_ip`; the field has to be THERE
  // (null while stopped is fine) or a running sandbox never satisfies it.
  expect('internalIp' in body || 'internal_ip' in body).toBe(true);
});

dbTest("another host's bound key reading the sandbox gets 404 — not its to observe either", async () => {
  const r = await getSbx(KEY_B, SBX);
  expect(r.status, await r.text()).toBe(404);
});

dbTest('a legacy host key with no binding reads nothing', async () => {
  const r = await getSbx(KEY_LEGACY, SBX);
  expect([403, 404]).toContain(r.status);
});
