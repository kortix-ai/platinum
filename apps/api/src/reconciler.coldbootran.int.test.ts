// The cold-boot retry (reconcileFailedColdBoots) re-creates a failed-start
// sandbox from its template on another host. That is only sound for a sandbox
// that never ran: one created earlier whose resume or unarchive just failed
// with a boot-liveness error matched too (its latest CREATE command is the
// original one), and was booted from a fresh template, its own disk and
// memory gone. Measured on the rig: an unarchive placed on a host that held
// the guest's IP failed "ch api.sock never reached pingable", and the next
// reconcile cycle cold-booted the sandbox from the template.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from './test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from './test/factories';

const pg = intPg();
let orgId = '';
let hostA = '';
let hostB = '';
let templateId = '';
const made: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostA = await makeHost(pg, { state: 'ready' });
  hostB = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg, {});
  // hostB can take a placement, so the retry is not held back by capacity.
  await pg`UPDATE hosts SET cpu_total = 32, ram_total_mb = 65536, disk_total_gb = 1000, proxy_reachable = true,
             metadata = '{"cpu_used_pct": 5}'::jsonb, last_heartbeat = now() WHERE id = ${hostB}`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const s of made) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${s}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${s}`;
    await pg`DELETE FROM sandboxes WHERE id = ${s}`;
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  for (const h of [hostA, hostB]) await pg`DELETE FROM hosts WHERE id = ${h}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('a sandbox that ran is never cold-booted from its template after a failed start', async () => {
  const { reconcileFailedColdBoots } = await import('./reconciler');
  const err = 'ch api.sock never reached pingable state (cloud-hypervisor exited after 21ms)';
  // Ran before: created hours ago, archived, and its unarchive start just failed.
  const ran = await makeSandbox(pg, { orgId, templateId, hostId: hostA }, { state: 'failed-start' });
  made.push(ran);
  await pg`UPDATE sandboxes SET started_at = now() - interval '2 hours', stopped_at = now(), error_message = ${err},
             archive_s3_key = 'archives/x.tar.zst' WHERE id = ${ran}`;
  await makeHostCommand(pg, { hostId: hostA, sandboxId: ran }, { op: 'sandbox.create', status: 'done', createdAt: new Date(Date.now() - 7_200_000) });
  await makeHostCommand(pg, { hostId: hostA, sandboxId: ran }, { op: 'sandbox.start', status: 'failed', errorMessage: err });
  // Never ran: its first boot failed. This one is still retried elsewhere.
  const fresh = await makeSandbox(pg, { orgId, templateId, hostId: hostA }, { state: 'failed-start' });
  made.push(fresh);
  await pg`UPDATE sandboxes SET started_at = NULL, stopped_at = now(), error_message = ${err} WHERE id = ${fresh}`;
  await makeHostCommand(pg, { hostId: hostA, sandboxId: fresh }, { op: 'sandbox.create', status: 'failed', errorMessage: err });

  await reconcileFailedColdBoots();

  const rows = await pg`SELECT id, state, host_id FROM sandboxes WHERE id IN (${ran}, ${fresh})`;
  const by = new Map(rows.map((r: any) => [r.id, r]));
  expect(by.get(ran).state).toBe('failed-start');
  expect(by.get(ran).host_id).toBe(hostA);
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${ran} AND op = 'sandbox.create' AND status = 'pending'`;
  expect(n).toBe(0);
  // The never-ran sandbox may be re-driven (when a host fits); it is never
  // left pointing back at the host that failed it.
  if (by.get(fresh).state === 'provisioning') expect(by.get(fresh).host_id).not.toBe(hostA);
});
