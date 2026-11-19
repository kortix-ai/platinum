// The heartbeat's stale list must not name a sandbox its own host is booting.
//
// Prod node-5, 2026-10-29: sbx_01M63SFM4253J2ZW050YDR24PX was resumed by
// sandbox.start at 13:07:51 (CH resumed in 283 ms, guest ready in 226 ms). At
// 13:08:04, with that start still remounting the sandbox's volumes, the
// heartbeat answer listed it as stale; the agent committed its volumes and
// killed the VM, the remount died on a closed vsock, and the start failed with
// volume_mount_failed.
//
// The stale list is "owned by the host, but not a live row on this host". A row
// stops being live mid-start on more than one road (a delete accepted while the
// start runs stamps deleted_at at once and queues its own sandbox.delete behind
// the start; a CH-death report or a reconciler pass flips it to failed-start),
// and every one of them is answered by something that runs after the start:
// the queued delete, the start's own completion, the next beat. None needs the
// VM killed under the start. So a sandbox with an in-flight boot command ON THIS
// HOST is deferred, and named again on the first beat after the command ends.
//
// Run:
//   DATABASE_URL=... bun test src/hosts.staleDuringStart.int.test.ts

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHostCommand, cleanupOrg } from './test/factories';
import { hostsRoute, _resetPhantomTrackingForTests } from './api/hosts';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '';
let TEMPLATE = '';
const RUN = `${process.pid}_${Date.now().toString(36)}`;
const SBX: string[] = [];
const HOSTS: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'host', hostId: c.req.header('x-test-host-id'), apiKeyId: 'key_stalestart', orgId: 'org_admin' });
  await next();
});
app.route('/h', hostsRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TEMPLATE = await makeTemplate(pg);
  _resetPhantomTrackingForTests();
});

afterAll(async () => {
  if (!pg) return;
  if (SBX.length) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ANY(${SBX})`.catch(() => {});
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${SBX})`.catch(() => {});
    await pg`DELETE FROM sandboxes WHERE id = ANY(${SBX})`.catch(() => {});
  }
  if (HOSTS.length) {
    await pg`DELETE FROM host_commands WHERE host_id = ANY(${HOSTS})`.catch(() => {});
    await pg`DELETE FROM host_events WHERE host_id = ANY(${HOSTS})`.catch(() => {});
    await pg`DELETE FROM hosts WHERE id = ANY(${HOSTS})`.catch(() => {});
  }
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TEMPLATE}`.catch(() => {});
  await pg.end();
});

async function seedHost(tag: string): Promise<string> {
  const id = `host_stalestart_${RUN}_${tag}`;
  await pg!`INSERT INTO hosts
      (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at, metadata)
    VALUES (${id}, 'test-dc-stalestart', 'tz', '203.0.113.61', 'ready', 64, 262144, 4000, now(), now(),
            ${pg!.json({ cpu_used_pct: 5 })})`;
  HOSTS.push(id);
  return id;
}

async function seedSbx(tag: string, hostId: string, state: string, deleted = false): Promise<string> {
  const id = `sbx_stalestart_${RUN}_${tag}`;
  await pg!`INSERT INTO sandboxes
      (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at, started_at, runtime, deleted_at)
    VALUES (${id}, ${ORG}, ${TEMPLATE}, ${hostId}, ${state}, 1, 512, 2,
            now() - interval '1 hour', now() - interval '1 hour', 'microvm',
            ${deleted ? pg!`now()` : null})`;
  SBX.push(id);
  return id;
}

async function staleFor(hostId: string, owned: string[]): Promise<string[]> {
  const res = await app.request(`/h/${hostId}/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-host-id': hostId },
    body: JSON.stringify({ ownedSandboxes: owned }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as any).stale as string[];
}

dbTest('a sandbox deleted while its own host resumes it is not reaped under the start', async () => {
  const H = await seedHost('del');
  // The delete handler's write: 'stopping' + deleted_at, its sandbox.delete
  // queued behind the start the host is still running.
  const S = await seedSbx('del', H, 'stopping', true);
  const start = await makeHostCommand(pg!, { hostId: H, sandboxId: S }, { op: 'sandbox.start', status: 'in_progress' });
  await makeHostCommand(pg!, { hostId: H, sandboxId: S }, { op: 'sandbox.delete', status: 'pending' });

  expect(await staleFor(H, [S])).not.toContain(S);

  // The start ends (either way): the next beat names it, and the reap proceeds.
  await pg!`UPDATE host_commands SET status = 'failed', finished_at = now() WHERE id = ${start}`;
  expect(await staleFor(H, [S])).toContain(S);
});

dbTest('a row flipped to failed-start mid-resume is not reaped while the start runs', async () => {
  const H = await seedHost('fs');
  const S = await seedSbx('fs', H, 'failed-start');
  const start = await makeHostCommand(pg!, { hostId: H, sandboxId: S }, { op: 'sandbox.start', status: 'in_progress' });

  expect(await staleFor(H, [S])).not.toContain(S);

  await pg!`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${start}`;
  expect(await staleFor(H, [S])).toContain(S);
});

dbTest('every boot op defers the reap, a non-boot op does not', async () => {
  const H = await seedHost('ops');
  for (const op of ['sandbox.create', 'sandbox.restore', 'sandbox.restore_from_backup', 'sandbox.restore_clone',
                    'sandbox.resize_boot', 'sandbox.clone']) {
    const S = await seedSbx(`ops_${op.split('.')[1]}`, H, 'stopping', true);
    await makeHostCommand(pg!, { hostId: H, sandboxId: S }, { op, status: 'in_progress' });
    expect(await staleFor(H, [S]), op).not.toContain(S);
  }
  // A backup in flight on a deleted sandbox is not a boot: the VM is reaped.
  const B = await seedSbx('ops_backup', H, 'stopping', true);
  await makeHostCommand(pg!, { hostId: H, sandboxId: B }, { op: 'sandbox.backup', status: 'in_progress' });
  expect(await staleFor(H, [B])).toContain(B);
});

dbTest('a boot in flight on ANOTHER host does not shield this host\'s copy', async () => {
  // restore_from_backup moved the sandbox to B while A still runs the old VM:
  // A's copy is exactly what the stale list exists to reap.
  const A = await seedHost('movA');
  const B = await seedHost('movB');
  const S = await seedSbx('mov', B, 'resuming');
  await makeHostCommand(pg!, { hostId: B, sandboxId: S }, { op: 'sandbox.restore_from_backup', status: 'in_progress' });

  expect(await staleFor(A, [S])).toContain(S);
});

dbTest('a deleted sandbox with nothing in flight is still reaped at once', async () => {
  const H = await seedHost('plain');
  const S = await seedSbx('plain', H, 'stopping', true);
  await makeHostCommand(pg!, { hostId: H, sandboxId: S }, { op: 'sandbox.start', status: 'done', finishedAt: new Date() });

  expect(await staleFor(H, [S])).toContain(S);
});

async function complete(hostId: string, body: Record<string, unknown>): Promise<any> {
  const res = await app.request(`/h/${hostId}/commands/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-host-id': hostId },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
  return res.json();
}

dbTest('a CH-death flip mid-resume, then the start completing running: never named stale', async () => {
  const H = await seedHost('synth');
  const S = await seedSbx('synth', H, 'starting');
  const start = await makeHostCommand(pg!, { hostId: H, sandboxId: S },
    { op: 'sandbox.start', status: 'in_progress', createdAt: new Date(Date.now() - 10_000) });

  // A death report lands while the start is still remounting.
  expect((await complete(H, {
    commandId: `synthetic-death-${S}`, status: 'failed', errorMessage: 'CH process exited unexpectedly',
    sandboxStateUpdate: { sandboxId: S, state: 'failed-start', errorMessage: 'host-agent: CH process exited' },
  })).applied).toBe(true);
  expect((await pg!`SELECT state FROM sandboxes WHERE id = ${S}`)[0].state).toBe('failed-start');
  expect(await staleFor(H, [S])).not.toContain(S);

  // The start finishes: the host's 'done' + running disproves the verdict, and
  // the command's end and the row's revival are seen together.
  await complete(H, { commandId: start, status: 'done', sandboxStateUpdate: { sandboxId: S, state: 'running' } });
  expect((await pg!`SELECT state FROM sandboxes WHERE id = ${S}`)[0].state).toBe('running');
  expect(await staleFor(H, [S])).not.toContain(S);
});

dbTest('owned ids for rows that no longer exist are still named stale', async () => {
  const H = await seedHost('gone');
  const ghost = `sbx_stalestart_${RUN}_ghost`;
  expect(await staleFor(H, [ghost])).toEqual([ghost]);
});

// Rig 2026-11-01 (bug 03): the beat that answered a delete's pick named the
// same sandbox stale, and the agent ran its reap beside the delete. The reap's
// final commits froze a guest the delete had just stopped, a mount's close
// stalled behind it, and new mounts of the volume were refused
// volume_flushing for 26 s (107 s in the bench) after the last commit landed.
// A teardown in flight on this host already does everything the reap would.
dbTest('a sandbox its own host is deleting, stopping or archiving is not reaped beside it', async () => {
  const H = await seedHost('td');
  for (const op of ['sandbox.delete', 'sandbox.stop', 'sandbox.archive']) {
    const S = await seedSbx(`td_${op.split('.')[1]}`, H, 'stopping', true);
    const cmd = await makeHostCommand(pg!, { hostId: H, sandboxId: S }, { op, status: 'in_progress' });
    expect(await staleFor(H, [S]), op).not.toContain(S);
    // Once it ends, the next beat names it (a teardown that left the VM behind).
    await pg!`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${cmd}`;
    expect(await staleFor(H, [S]), op).toContain(S);
  }
});
