// A volume.logapply's carried rows do not come back from the database when its
// host completes it (COMPLETION_COMMAND_COLUMNS).
//
// Prod 2026-11-05: 0.46-0.58 logapply completions a second, each payload 43.9 KB
// of which 127 bytes are not `entries`. POST /commands/complete read the row
// whole (the command it finishes) and returned it whole (RETURNING * for the
// waiters): the entries crossed the wire twice, ~40-50 KB/s of billed database
// egress, and nothing on the completion path reads them.
//
// Real Postgres, the real route.

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { eq } from 'drizzle-orm';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { hostsRoute, COMPLETION_COMMAND_COLUMNS } from './hosts';
import { db } from '../db/client';
import { hostCommands } from '../db/schema';
import { waitForCommandRow } from '../sandboxEvents';
import { newCommitId, newVolumeId } from '../vol/paths';
import { newReplicaId } from '../vol/nodeReplicas';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '';
const VOLS: string[] = [];
const FP = 'a'.repeat(64);
const sha = (c: string) => c.repeat(64).slice(0, 64);

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId: HOST, scopes: ['host:*'] });
  await next();
});
app.onError((err: any, c) => c.json({ error: String(err?.message ?? err) }, 500));
app.route('/', hostsRoute);

const complete = (commandId: string, result: unknown) => app.request(`/${HOST}/commands/complete`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ commandId, status: 'done', result }),
});

/** Carried log rows the size the host gets them (a few KB here; up to 256 KB on prod). */
const ENTRIES = Array.from({ length: 40 }, (_, i) => ({ seq: 10 + i, op: 'create', path: `/src/file-${i}.ts`, vid: sha(String(i % 10)), size: 1234 }));

let n = 0;
async function command(op: string, payload: Record<string, unknown>): Promise<string> {
  const id = `cmd_test_cpl_${process.pid}_${n++}_${Date.now()}`;
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, picked_at, acked_at)
            VALUES (${id}, ${HOST}, NULL, ${op}, ${pg!.json(payload as any)}, 'in_progress', now(), now())`;
  return id;
}

async function until<T>(f: () => Promise<T | null | undefined>, ms = 5_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v != null) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 1, vol_config_fingerprint = ${FP} WHERE id = ${HOST}`;
});
afterAll(async () => {
  if (!pg) return;
  try {
    await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
    for (const v of VOLS) {
      await pg`DELETE FROM volume_node_replicas WHERE volume_id = ${v}`;
      await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
      await pg`DELETE FROM volumes WHERE id = ${v}`;
    }
    await pg`DELETE FROM hosts WHERE id = ${HOST}`;
    await cleanupOrg(pg, ORG);
  } finally {
    await pg.end();
  }
});

dbTest('the completion columns leave a logapply\'s entries in the database, and every other payload whole', async () => {
  const logapply = await command('volume.logapply', { sandboxId: 'sbx_x', mountId: 'vm_x', from: 10, prev: 9, last: 49, entries: ENTRIES });
  // Any other op keeps its payload as written, an `entries` key included.
  const other = await command('volume.flush_l2', { orgId: ORG, volumeId: 'vol_x', entries: ENTRIES, blocks: ['a'] });
  const read = async (id: string) => (await db.select(COMPLETION_COMMAND_COLUMNS).from(hostCommands).where(eq(hostCommands.id, id)))[0]!;

  const la = await read(logapply);
  expect(la.payload).toEqual({ sandboxId: 'sbx_x', mountId: 'vm_x', from: 10, prev: 9, last: 49 });
  expect(la.op).toBe('volume.logapply');
  expect(la.status).toBe('in_progress');
  expect(la.pickedAt).toBeInstanceOf(Date);
  expect((await read(other)).payload).toEqual({ orgId: ORG, volumeId: 'vol_x', entries: ENTRIES, blocks: ['a'] });
  // Every column of the table is still there, under its own name.
  expect(Object.keys(la).sort()).toEqual(Object.keys((await db.select().from(hostCommands).where(eq(hostCommands.id, logapply)))[0]!).sort());
  // The stored command is untouched: only the read leaves the rows out.
  expect((await pg!`SELECT payload FROM host_commands WHERE id = ${logapply}`)[0]!.payload.entries).toEqual(ENTRIES);
});

dbTest('POST /commands/complete hands the waiters a finalized logapply without its entries, and stores the result', async () => {
  const id = await command('volume.logapply', { sandboxId: 'sbx_y', mountId: 'vm_y', from: 10, prev: 9, last: 49, entries: ENTRIES });
  const woke = waitForCommandRow<any>(id, 5_000);
  const res = await complete(id, { applied: 40, cursor: 49 });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
  const row = (await woke).payload;
  expect(row.id).toBe(id);
  expect(row.status).toBe('done');
  expect(row.result).toEqual({ applied: 40, cursor: 49 });
  expect(row.payload).toEqual({ sandboxId: 'sbx_y', mountId: 'vm_y', from: 10, prev: 9, last: 49 });
  const [db_] = await pg!`SELECT status, result, finished_at, payload FROM host_commands WHERE id = ${id}`;
  expect(db_!.status).toBe('done');
  expect(db_!.finished_at).not.toBeNull();
  expect(db_!.payload.entries).toEqual(ENTRIES);
  // A resend is still the duplicate it was.
  expect(await (await complete(id, { applied: 40, cursor: 49 })).json()).toEqual({ ok: true, duplicate: true });
});

dbTest('a replica\'s logapply that carried rows still records the cursor it reached (mountId and epoch survive)', async () => {
  const volumeId = newVolumeId();
  VOLS.push(volumeId);
  await pg!`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, gateway_host_id, vol_format, commit_seq)
            VALUES (${volumeId}, ${ORG}, ${volumeId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 10, ${10 * 2 ** 30}, ${FP}, ${HOST}, 1, 1)`;
  const head = newCommitId();
  await pg!`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
            VALUES (${head}, ${volumeId}, ${ORG}, 1, true, 'init', 'system', ${sha('a')}, ${sha('b')}, 1024, true)`;
  const replica = newReplicaId();
  await pg!`INSERT INTO volume_node_replicas (id, volume_id, org_id, host_id, epoch, state) VALUES (${replica}, ${volumeId}, ${ORG}, ${HOST}, 3, 'open')`;
  const id = await command('volume.logapply', { replicaId: replica, mountId: replica, epoch: 3, from: 10, prev: 9, last: 49, entries: ENTRIES });
  const res = await complete(id, { applied: 40, kept: 0, skipped: 0, cursor: 49 });
  expect(res.status).toBe(200);
  const applied = await until(async () => {
    const [r] = await pg!`SELECT applied_seq FROM volume_node_replicas WHERE id = ${replica}`;
    return r?.applied_seq == null ? null : Number(r.applied_seq);
  });
  expect(applied).toBe(49);
});
