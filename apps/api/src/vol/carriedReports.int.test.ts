// A BOOT'S MOUNTED REPORTS RIDE ITS COMPLETION.
//
// A create or start with volumes used to send one mounted report per mount
// (a host round trip to the control plane, two statements there) and only then
// its completion. The host now carries them in the completion's result
// (host-agent vol_carry.go), when the enqueue asked for that (volReportsInDone).
// The completion applies them beside its own transaction and wakes the boot's
// waiters only once they have landed, so a create or start answers with its
// mounts mounted, as before.
//
// Drives the real POST /internal/hosts/:id/commands/complete against real
// Postgres.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } = await import('../test/factories');
const { newCommitId, newVolumeId } = await import('./paths');
const { hostsRoute } = await import('../api/hosts');
const { carriedMountReports } = await import('./hostApi');

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'e'.repeat(64);
let ORG = '', HOST = '', TPL = '', VOL = '', HEAD = '';
const sbxIds: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId: HOST, scopes: ['host:*'] });
  await next();
});
app.route('/internal/hosts', hostsRoute);
const post = (path: string, body: unknown) => app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 16, vol_config_fingerprint = ${FP} WHERE id = ${HOST}`;
  VOL = newVolumeId(); HEAD = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq, sync_mode)
           VALUES (${VOL}, ${ORG}, ${VOL.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 2, 1, 'drive')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${HEAD}, ${VOL}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${HEAD} WHERE id = ${VOL}`;
  // A slow write of the mounted row: the completion must still have landed it
  // when it answers (its waiters are woken after that).
  await pg.unsafe(`CREATE OR REPLACE FUNCTION slow_carried_${VOL.toLowerCase()}() RETURNS trigger AS $$
    BEGIN IF NEW.volume_id = '${VOL}' AND NEW.state = 'mounted' AND OLD.state = 'pending' THEN PERFORM pg_sleep(0.3); END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
  await pg.unsafe(`CREATE TRIGGER slow_carried_${VOL.toLowerCase()} BEFORE UPDATE ON volume_mounts FOR EACH ROW EXECUTE FUNCTION slow_carried_${VOL.toLowerCase()}()`);
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  await pg.unsafe(`DROP TRIGGER IF EXISTS slow_carried_${VOL.toLowerCase()} ON volume_mounts`);
  await pg.unsafe(`DROP FUNCTION IF EXISTS slow_carried_${VOL.toLowerCase()}()`);
  await pg`DELETE FROM volume_mounts WHERE volume_id = ${VOL}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM volume_commits WHERE volume_id = ${VOL}`;
  await pg`DELETE FROM volumes WHERE id = ${VOL}`;
  if (sbxIds.length) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${pg(sbxIds)}`;
    await pg`DELETE FROM sandboxes WHERE id IN ${pg(sbxIds)}`;
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${ORG}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

/** A sandbox booting on HOST with one pending mount, and its boot command in flight. */
async function booting(op: 'sandbox.start' | 'sandbox.create'): Promise<{ sbx: string; mountId: string; cmdId: string }> {
  const sbx = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: op === 'sandbox.start' ? 'starting' : 'provisioning' });
  sbxIds.push(sbx);
  const mountId = `vm_carry_${Math.floor(Math.random() * 1e9)}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, state, generation, base_commit_id, mounted_commit_id)
           VALUES (${mountId}, ${VOL}, ${ORG}, ${sbx}, ${HOST}, '/data', 'pending', 1, ${HEAD}, ${HEAD})`;
  const cmdId = `cmd_carry_${Math.floor(Math.random() * 1e9)}`;
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, picked_at)
           VALUES (${cmdId}, ${HOST}, ${sbx}, ${op}, ${pg.json({ sandboxId: sbx, volReportsInDone: true })}, 'in_progress', now())`;
  return { sbx, mountId, cmdId };
}

const mounted = (mountId: string) => ({ mountId, state: 'mounted', dirtyBytes: 0, generation: 1, mountedCommitId: HEAD, baseCommitId: HEAD, deviceId: 'vol-vm-g1', serial: 'pv-carried' });

for (const op of ['sandbox.start', 'sandbox.create'] as const) {
  dbTest(`a ${op} that ends running answers once its carried mounted reports have landed`, async () => {
    const { sbx, mountId, cmdId } = await booting(op);
    const t0 = performance.now();
    const pending = post(`/internal/hosts/${HOST}/commands/complete`, {
      commandId: cmdId, status: 'done', errorMessage: '',
      result: { ok: true, volMounted: [mounted(mountId)] },
      sandboxStateUpdate: { sandboxId: sbx, state: 'running', internalIp: '10.42.0.9' },
    });
    // Mid-way through the slow mounted write, another reader (another
    // control plane process, say) must not see the box running yet.
    await Bun.sleep(150);
    const [mid] = await pg`SELECT state FROM sandboxes WHERE id = ${sbx}`;
    expect(mid.state).not.toBe('running');
    const res = await pending;
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).volMountedHandled).toBe(true);
    expect(performance.now() - t0).toBeGreaterThanOrEqual(290); // waited out the slow mounted write
    const [row] = await pg`SELECT state, device_id, serial, generation, mounted_commit_id FROM volume_mounts WHERE id = ${mountId}`;
    expect(row).toMatchObject({ state: 'mounted', device_id: 'vol-vm-g1', serial: 'pv-carried', generation: 1, mounted_commit_id: HEAD });
    const [s] = await pg`SELECT state FROM sandboxes WHERE id = ${sbx}`;
    expect(s.state).toBe('running');
  }, 30_000);
}

dbTest('a boot that fails applies none of what it carried', async () => {
  const { sbx, mountId, cmdId } = await booting('sandbox.start');
  const res = await post(`/internal/hosts/${HOST}/commands/complete`, {
    commandId: cmdId, status: 'failed', errorMessage: 'guest not ready post-resume',
    result: { volMounted: [mounted(mountId)] },
    sandboxStateUpdate: { sandboxId: sbx, state: 'failed-start', errorMessage: 'guest not ready post-resume' },
  });
  expect(res.status).toBe(200);
  const [row] = await pg`SELECT state, device_id FROM volume_mounts WHERE id = ${mountId}`;
  expect(row.device_id).toBeNull();
  expect(row.state).not.toBe('mounted');
}, 30_000);

dbTest('only well-formed mounted reports of a running boot op are carried', () => {
  const ok = { status: 'done', sandboxStateUpdate: { state: 'running' }, result: { volMounted: [mounted('vm_a')] } };
  expect(carriedMountReports('sandbox.create', ok).map((r) => r.mountId)).toEqual(['vm_a']);
  expect(carriedMountReports('volume.mount', ok)).toEqual([]);
  expect(carriedMountReports('sandbox.start', { ...ok, sandboxStateUpdate: { state: 'failed-start' } })).toEqual([]);
  expect(carriedMountReports('sandbox.start', { ...ok, status: 'failed' })).toEqual([]);
  expect(carriedMountReports('sandbox.start', { ...ok, result: { volMounted: [{ ...mounted('vm_b'), state: 'unmounted' }, { state: 'mounted' }, 'x'] } })).toEqual([]);
});

// A completion is resent for up to 30 minutes. A late copy must not bring
// back a mount the control plane parked since (a stop), nor one of a boot it
// already failed (the reaper).
dbTest('a resent completion leaves a parked mount parked', async () => {
  const { sbx, mountId, cmdId } = await booting('sandbox.start');
  const body = { commandId: cmdId, status: 'done', errorMessage: '', result: { volMounted: [mounted(mountId)] },
    sandboxStateUpdate: { sandboxId: sbx, state: 'running' } };
  expect((await post(`/internal/hosts/${HOST}/commands/complete`, body)).status).toBe(200);
  await pg`UPDATE volume_mounts SET state = 'parked', device_id = NULL WHERE id = ${mountId}`;
  const res = await post(`/internal/hosts/${HOST}/commands/complete`, body);
  expect(((await res.json()) as any)).toMatchObject({ duplicate: true, volMountedHandled: true });
  const [row] = await pg`SELECT state, device_id FROM volume_mounts WHERE id = ${mountId}`;
  expect(row).toMatchObject({ state: 'parked', device_id: null });
}, 30_000);

dbTest('a late completion of a reaped boot applies nothing', async () => {
  const { sbx, mountId, cmdId } = await booting('sandbox.create');
  await pg`UPDATE host_commands SET status = 'failed', finished_at = now() WHERE id = ${cmdId}`;
  const res = await post(`/internal/hosts/${HOST}/commands/complete`, {
    commandId: cmdId, status: 'done', errorMessage: '', result: { volMounted: [mounted(mountId)] },
    sandboxStateUpdate: { sandboxId: sbx, state: 'running' },
  });
  expect(((await res.json()) as any)).toMatchObject({ duplicate: true, volMountedHandled: true });
  const [row] = await pg`SELECT state, device_id FROM volume_mounts WHERE id = ${mountId}`;
  expect(row).toMatchObject({ state: 'pending', device_id: null });
}, 30_000);
