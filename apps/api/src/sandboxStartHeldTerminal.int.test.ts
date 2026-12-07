// Held optional mounts may be prepared before the claim, but only an exact
// post-COMMIT owner can atomically book, repoint and publish their command.
import { beforeAll, afterAll, expect } from 'bun:test';
import { sql } from 'drizzle-orm';
import { claimResidentStart } from './sandboxStartClaim';
import { prepareResidentTerminal } from './sandboxStartTerminal';
import { readSandboxStartOpening } from './sandboxStartOpening';
import { DB_READY, dbTest, intPg } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { newMountId, newVolumeId } from './vol/paths';
const pg = intPg();
let org = '', host = '', tpl = '';
const ids: string[] = [];
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); host = await makeHost(pg); tpl = await makeTemplate(pg);
  await pg`UPDATE hosts SET state = 'ready', cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000,
    cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
    vol_v = 14, vol_config_fingerprint = ${'d'.repeat(64)}, secret_policy_v = 3,
    proxy_reachable = true, last_heartbeat = now(), metadata = '{"cpu_used_pct":1,"mem_used_pct":1,"volChunkV":1}' WHERE id = ${host}`;
});
afterAll(async () => {
  if (DB_READY) {
    await pg`DELETE FROM host_commands WHERE sandbox_id IN ${pg(ids)}`;
    await pg`DELETE FROM volume_mounts WHERE org_id = ${org}`;
    await pg`DELETE FROM volumes WHERE org_id = ${org}`;
    await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await pg`DELETE FROM templates WHERE id = ${tpl}`;
    await pg`DELETE FROM hosts WHERE id = ${host}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});
async function fixture() {
  const id = await makeSandbox(pg, { orgId: org, hostId: host, templateId: tpl }, { state: 'stopped' }); ids.push(id);
  const gen = '1786663000123-0123456789abcdef0123456789abcdef', prefix = `vms/${id}/generations/${gen}`;
  await pg`UPDATE sandboxes SET started_at = now() - interval '1 day', stopped_at = now() - interval '1 hour',
    cpu = 1, ram_mb = 512, disk_gb = 2, env_vars = '{"TEST":"held-terminal"}',
    internal_ip = ${`10.42.198.${ids.length}`}, vsock_cid = ${970000 + ids.length},
    snap_refs_generation = ${gen}, snap_refs_rootfs_key = ${`${prefix}/rootfs.manifest`}, snap_refs_rootfs_size = 4096,
    snap_refs_mem_key = ${`${prefix}/memory.manifest`}, snap_refs_mem_size = 8192,
    snap_refs_sidecar_key = ${`${prefix}/sidecar.tar`}, snap_refs_sidecar_size = 1024,
    snap_refs_descriptor_key = ${`${prefix}/resume-v2.json`}, snap_refs_descriptor_etag = 'etag',
    snap_refs_bucket = 'test', snap_refs_uploaded_at = now() WHERE id = ${id}`;
  const vol = newVolumeId(), mount = newMountId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes,
    storage_config_fingerprint, gateway_host_id, vol_format, sync_mode)
    VALUES (${vol}, ${org}, ${vol.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824,
      ${'d'.repeat(64)}, ${host}, 2, 'git')`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, state,
    generation, required, retry_at) VALUES (${mount}, ${vol}, ${org}, ${id}, NULL, '/data', 'parked',
    1, false, now() + interval '1 day')`;
  const row = await readSandboxStartOpening(org, id);
  const terminal = await prepareResidentTerminal(row!);
  expect(terminal).toBeDefined();
  return { id, vol, mount, terminal: terminal! };
}
const claim = (id: string) => sql`UPDATE sandboxes SET state = 'starting', lifecycle_claimed_at = now()
  WHERE id = ${id} AND state = 'stopped' AND deleted_at IS NULL
  RETURNING id, state, extract(epoch from lifecycle_claimed_at)::text AS claim_token`;
const commands = (id: string) => pg`SELECT payload FROM host_commands WHERE sandbox_id = ${id}`;
const mountRow = (id: string) => pg`SELECT state, host_id, retry_at, generation FROM volume_mounts WHERE id = ${id}`;
dbTest('held terminal wave atomically books, repoints and publishes only after its durable claim', async () => {
  const f = await fixture();
  const before = (await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`)[0]!.cpu_allocated;
  const out = await claimResidentStart(f.id, claim(f.id), true, f.terminal);
  if (out.publication?.status === 'rejected') throw out.publication.reason;
  expect(out.publication?.status).toBe('fulfilled');
  expect(out.publication?.status === 'fulfilled' && out.publication.value).toHaveLength(1);
  expect((await commands(f.id))[0]!.payload).toMatchObject({ sandboxId: f.id, envVars: { TEST: 'held-terminal' }, volMounts: [], volReportsInDone: true });
  expect((await mountRow(f.mount))[0]).toMatchObject({ state: 'pending', host_id: host, generation: 1 });
  expect((await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`)[0]!.cpu_allocated).toBe(before + 1);
  const loser = await claimResidentStart(f.id, claim(f.id), true, f.terminal);
  expect(loser.claimed).toHaveLength(0);
  expect(await commands(f.id)).toHaveLength(1);
});
for (const change of ['detach', 'generation', 'required', 'device', 'attach', 'fingerprint', 'host', 'env'] as const) dbTest(`held terminal ${change} race cannot book, repoint or publish`, async () => {
  const f = await fixture();
  const before = (await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`)[0]!.cpu_allocated;
  if (change === 'detach') await pg`UPDATE volume_mounts SET unmounted_at = now() WHERE id = ${f.mount}`;
  if (change === 'generation') await pg`UPDATE volume_mounts SET generation = 2 WHERE id = ${f.mount}`;
  if (change === 'required') await pg`UPDATE volume_mounts SET required = true WHERE id = ${f.mount}`;
  if (change === 'device') await pg`UPDATE volume_mounts SET state = 'mounted', retry_at = NULL WHERE id = ${f.mount}`;
  if (change === 'attach') await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, mount_path, state,
    generation, required, retry_at) VALUES (${newMountId()}, ${f.vol}, ${org}, ${f.id}, '/new', 'pending', 1, false, now())`;
  if (change === 'fingerprint') await pg`UPDATE volumes SET storage_config_fingerprint = ${'e'.repeat(64)} WHERE id = ${f.vol}`;
  if (change === 'host') await pg`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 1}'::jsonb, vol_v = 0 WHERE id = ${host}`;
  if (change === 'env') await pg`UPDATE sandboxes SET env_vars = '{"NEW":"env"}' WHERE id = ${f.id}`;
  const mountBefore = await mountRow(f.mount);
  try {
    const out = await claimResidentStart(f.id, claim(f.id), true, f.terminal);
    if (out.publication?.status === 'rejected') throw out.publication.reason;
    expect(out.publication?.status === 'fulfilled' && out.publication.value).toHaveLength(0);
    expect(await commands(f.id)).toHaveLength(0);
    expect((await mountRow(f.mount))[0]).toEqual(mountBefore[0]);
    expect((await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`)[0]!.cpu_allocated).toBe(before);
  } finally { await pg`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 1}'::jsonb, vol_v = 14 WHERE id = ${host}`; }
});
