// A /start whose restore outlives the inline wait still ends in a start.
//
// PROD 2026-09-26, Kortix session ff9f5137: the wake's /start restored an
// archived box in 57 s against the 45 s inline wait, answered 202, and the box
// stayed stopped when the restore landed: the contract was "call /start again",
// and Kortix's wake never did. The user sat on "Waking the agent" with the disk
// already back on the host. startWhenRestored now finishes the start itself.
//
// The host is a stand-in: the unarchive command is completed through the real
// command queue, the way the host-agent reports it.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { UNARCHIVE_INLINE_WAIT_MS } from './_helpers';
import { sandboxesRoute, startWhenRestored } from './sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
let seq = 0;
const hostIds: string[] = [];
const sbxIds: string[] = [];
const owner = () => ({ role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null }) as any;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', owner()); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);

async function host(): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  await pg!`
    UPDATE hosts SET
      state = 'ready', cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000,
      gpu_total = 0, cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = ${`start-after-restore-${process.pid}-${seq++}`}, region = 'test-dc',
      secret_policy_v = 0, proxy_reachable = true, last_heartbeat = now(),
      metadata = jsonb_build_object(
        'cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true,
        'diskUsage', jsonb_build_object('fsTotalBytes', 10000000000000, 'fsAvailBytes', 9000000000000)
      )
    WHERE id = ${id}`;
  return id;
}

/** A box mid-restore, as /start leaves it after its 202: 'unarchiving' + a pending unarchive. */
async function restoring(hostId: string): Promise<{ id: string; unarchive: string }> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state: 'unarchiving' });
  sbxIds.push(id);
  await pg!`
    UPDATE sandboxes SET
      archive_s3_key = ${`archive/${id}.tar.zst`}, internal_ip = '10.42.9.26',
      vsock_cid = ${810_000 + sbxIds.length}, cpu = 1, ram_mb = 512, disk_gb = 2, region = 'test-dc',
      started_at = now() - interval '2 days', stopped_at = now() - interval '1 day'
    WHERE id = ${id}`;
  const unarchive = await makeHostCommand(pg!, { hostId, sandboxId: id }, {
    op: 'sandbox.unarchive', status: 'in_progress', maxAttempts: 1,
  });
  return { id, unarchive };
}

// The host reports the restore, and it is heartbeating while it does: a host
// silent for 60 s reads as dead, and /start would re-place the box instead.
const finish = async (cmdId: string, status: 'done' | 'failed') => {
  await pg!`UPDATE hosts SET last_heartbeat = now()
             WHERE id = (SELECT host_id FROM host_commands WHERE id = ${cmdId})`;
  await pg!`UPDATE host_commands SET status = ${status}, finished_at = now() WHERE id = ${cmdId}`;
};

const ops = async (id: string) =>
  (await pg!`SELECT op FROM host_commands WHERE sandbox_id = ${id} ORDER BY created_at`)
    .map((r: any) => r.op as string);

const state = async (id: string) =>
  ((await pg!`SELECT state FROM sandboxes WHERE id = ${id}`)[0] as any).state as string;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  await pg`UPDATE templates SET org_id = ${ORG} WHERE id = ${TPL}`;
});

afterAll(async () => {
  if (!pg) return;
  for (const id of sbxIds) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM host_events WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  for (const id of hostIds) {
    await pg`DELETE FROM host_commands WHERE host_id = ${id}`;
    await pg`DELETE FROM host_events WHERE host_id = ${id}`;
    await pg`DELETE FROM hosts WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

describe('a restore that outlived the inline wait finishes its start', () => {
  dbTest('the incident: POST /start answers 202, the restore lands later, the box starts', async () => {
    const h = await host();
    const id = (await restoring(h)).id;
    await pg!`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg!`UPDATE sandboxes SET state = 'archived' WHERE id = ${id}`;
    const res = await app.request(`/v1/sandboxes/${id}/start`, { method: 'POST' });
    // The host was slower than the inline wait, as on prod (57 s against 45 s).
    expect(res.status).toBe(202);
    expect(await ops(id)).toEqual(['sandbox.unarchive']);
    const [cmd] = await pg!`SELECT id FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.unarchive'`;
    await finish(cmd!.id, 'done');
    // No second call from the client. Before the fix this stayed ['sandbox.unarchive'].
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !(await ops(id)).includes('sandbox.start')) await Bun.sleep(100);
    expect(await ops(id)).toEqual(['sandbox.unarchive', 'sandbox.start']);
    expect(await state(id)).toBe('starting');
  }, UNARCHIVE_INLINE_WAIT_MS + 30_000);

  dbTest('the restore lands: the box is started without the caller asking again', async () => {
    const { id, unarchive } = await restoring(await host());
    const pending = startWhenRestored(id, unarchive, owner(), 'start');
    await Bun.sleep(50);
    expect(await ops(id)).toEqual(['sandbox.unarchive']);
    await finish(unarchive, 'done');
    await pending;
    expect(await ops(id)).toEqual(['sandbox.unarchive', 'sandbox.start']);
    expect(await state(id)).toBe('starting');
  });

  dbTest('the reconciler settled the row first: the start still goes out', async () => {
    const { id, unarchive } = await restoring(await host());
    await finish(unarchive, 'done');
    await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${id}`;
    await startWhenRestored(id, unarchive, owner(), 'start');
    expect(await ops(id)).toEqual(['sandbox.unarchive', 'sandbox.start']);
    expect(await state(id)).toBe('starting');
  });

  dbTest('the restore fails: nothing is started, the row is left to its reconciler', async () => {
    const { id, unarchive } = await restoring(await host());
    await finish(unarchive, 'failed');
    await startWhenRestored(id, unarchive, owner(), 'start');
    expect(await ops(id)).toEqual(['sandbox.unarchive']);
    expect(await state(id)).toBe('unarchiving');
  });

  dbTest('a delete during the restore wins: no start behind it', async () => {
    const { id, unarchive } = await restoring(await host());
    await pg!`UPDATE sandboxes SET state = 'stopping', deleted_at = now() WHERE id = ${id}`;
    await finish(unarchive, 'done');
    await startWhenRestored(id, unarchive, owner(), 'start');
    expect(await ops(id)).toEqual(['sandbox.unarchive']);
    expect(await state(id)).toBe('stopping');
  });

  dbTest('a caller that already started it again gets no second start', async () => {
    const { id, unarchive } = await restoring(await host());
    await finish(unarchive, 'done');
    await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${id}`;
    await startWhenRestored(id, unarchive, owner(), 'start');
    expect(await ops(id)).toEqual(['sandbox.unarchive']);
    expect(await state(id)).toBe('running');
  });
});

test('both routes that answer 202 for a restore schedule the start', () => {
  // Mutant: the continuation is dropped from the 202 path, and the box goes
  // back to staying stopped when its restore lands.
  const src = readFileSync(join(import.meta.dir, 'sandboxes.ts'), 'utf8');
  const fn = src.slice(src.indexOf('function stillUnarchiving('), src.indexOf('export const RESTORE_THEN_START_WAIT_MS'));
  expect(fn).toContain('startWhenRestored(id, commandId');
  expect(src.match(/return stillUnarchiving\(c, id, targetHostId, unCmd\)/g)?.length).toBe(2);
});
