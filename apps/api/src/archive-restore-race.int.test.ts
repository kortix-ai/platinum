// The archived-restore path, both halves of the 2026-07-27 prod defect.
//
// What happened: /start on an archived sandbox enqueues sandbox.unarchive and
// waits 60 s. waitForCommand returns NULL on timeout and the only guard was
// `cmd?.status === 'failed'` — which null does not match — so a timeout fell
// THROUGH to the start. CH then opened a rootfs.ext4 tar had not written yet:
//   Fatal error: VmRestore(... Cannot open disk path ... No such file or
//   directory (os error 2))
// The row landed in failed-start and the ~40 GB extract was stranded on disk
// forever, because the jaildir reaper deliberately KEEPS 'archived' rows.
//
// Not an edge case: 23 of 29 prod unarchives ran past that wait (p50 111 s,
// p90 167 s, max 1985 s), and 3 leaked dirs were found on prod .121.
//
// Two fences, one per half:
//   1. /start + /resume must not boot unless the unarchive is DONE.
//   2. the reaper must reclaim an 'archived' jaildir once S3 holds the master —
//      but never while an unarchive is in flight (tar is mid-write).
//
// Real Postgres; owns its fixtures; cleaned after.

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { hostsRoute } from './api/hosts';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';
const sbxIds: string[] = [];

const S3KEY = 'prod/archives/test.tar.zst';

// IDs must match the route's own `^sbx_[A-Z0-9]+$` dir filter — the factory's
// lowercase ids are dropped before the keep-query even runs, which silently
// empties reapDisk and makes every `not.toContain` assertion pass for free.
let seq = 0;
const upperId = () => `sbx_01TEST${Date.now().toString(36).toUpperCase().replace(/[^A-Z0-9]/g, '')}${seq++}`;

async function sbx(state: string, s3key: string | null): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state, id: upperId() });
  await pg!`UPDATE sandboxes SET state = ${state}, archive_s3_key = ${s3key} WHERE id = ${id}`;
  sbxIds.push(id);
  return id;
}

// Mount the real hostsRoute with a host credential, so the reap keep-query runs
// against real SQL — the fence is SQL-shaped and a source-only check can't see it.
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'host', hostId: c.req.header('x-test-host-id') ?? '', apiKeyId: 'key_test', orgId: 'org_admin' });
  await next();
});
app.route('/h', hostsRoute);

/** Heartbeat as the host, offering `dirs` on disk; returns the reapDisk set. */
async function reapFor(dirs: string[]): Promise<Set<string>> {
  const res = await app.request(`/h/${HOST}/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-host-id': HOST },
    body: JSON.stringify({ vms: [], diskJailDirs: dirs }),
  });
  expect(res.status).toBe(200);
  return new Set(((await res.json()) as any).reapDisk ?? []);
}

async function unarchiveCmd(sandboxId: string, status: string): Promise<void> {
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, max_attempts)
            VALUES (${'cmd_un_' + Math.random().toString(36).slice(2)}, ${HOST}, ${sandboxId},
                    'sandbox.unarchive', '{}'::jsonb, ${status}, now(), 3)`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  TPL = await makeTemplate(pg);
});
afterAll(async () => {
  if (!pg) return;
  for (const id of sbxIds) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg`DELETE FROM audit_events WHERE org_id = ${ORG}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

// ── half 2: the leak. These are the assertions that fail on the old keep-query.

dbTest('archived + S3 master → jaildir is reapable (the stranded-extract leak)', async () => {
  const id = await sbx('archived', S3KEY);
  expect(await reapFor([id])).toContain(id);
});

dbTest('archived WITHOUT an S3 key → never reaped (local-only archive is the master)', async () => {
  const id = await sbx('archived', null);
  expect(await reapFor([id])).not.toContain(id);
});

dbTest('archived + S3 master but unarchive IN FLIGHT → kept (tar is mid-write)', async () => {
  for (const status of ['pending', 'in_progress']) {
    const id = await sbx('archived', S3KEY);
    await unarchiveCmd(id, status);
    expect(await reapFor([id])).not.toContain(id);
  }
});

dbTest('a finished unarchive stops protecting the dir', async () => {
  const id = await sbx('archived', S3KEY);
  await unarchiveCmd(id, 'done');
  expect(await reapFor([id])).toContain(id);
});

dbTest('stopped / running / unarchiving jaildirs are still never reaped', async () => {
  for (const state of ['stopped', 'running', 'unarchiving']) {
    const id = await sbx(state, S3KEY); // S3 key set on all three: state is what protects them
    expect(await reapFor([id])).not.toContain(id);
  }
});

dbTest('the reap decision is per-dir, not all-or-nothing', async () => {
  const leaked = await sbx('archived', S3KEY);
  const live = await sbx('stopped', S3KEY);
  const reap = await reapFor([leaked, live]);
  expect(reap).toContain(leaked);
  expect(reap).not.toContain(live);
});
