// INSERTs must precede the writer batch on the SAME connection, including
// RETURNING mapping, savepoint recovery and failures before the checks run.
import { afterAll, beforeAll, expect } from 'bun:test';
import { sql } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { db } from '../db/client';
import { insertMountRows, type PreparedMount, type HeldMount } from './mounts';
import { writeCreateMounts } from './createMounts';
import { newCommitId, newVolumeId } from './paths';

const pg = intPg();
let org = '', host = '', tpl = '';
const sbxs: string[] = [];
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); host = await makeHost(pg); tpl = await makeTemplate(pg);
});
afterAll(async () => {
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_mounts WHERE org_id = ${org}`;
  await pg`UPDATE volumes SET attached_to = NULL WHERE org_id = ${org}`;
  await pg`DELETE FROM volume_commits WHERE org_id = ${org}`;
  await pg`DELETE FROM volumes WHERE org_id = ${org}`;
  for (const s of sbxs) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${s}`;
    await pg`DELETE FROM sandboxes WHERE id = ${s}`;
  }
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await cleanupOrg(pg, org); await pg.end();
});
async function box() {
  const id = await makeSandbox(pg, { orgId: org, hostId: host, templateId: tpl }, { state: 'provisioning' });
  sbxs.push(id); return id;
}
async function mount(path = '/work'): Promise<PreparedMount> {
  const id = newVolumeId(), head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq)
    VALUES (${id}, ${org}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${'e'.repeat(64)}, 1, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
    VALUES (${head}, ${id}, ${org}, 1, true, 'init', 'system', ${'1'.repeat(64)}, ${'2'.repeat(64)}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  const [vol] = await pg`SELECT * FROM volumes WHERE id = ${id}`;
  return { vol: { ...vol, id, name: id.toLowerCase(), deleteWithSandbox: false } as any, mountPath: path, subPath: '', readOnly: false,
    baseCommitId: head, commit: { commitId: head, imageSha: '1'.repeat(64), indexSha: '2'.repeat(64), sizeBytes: 1073741824 } };
}
function held(p: PreparedMount): HeldMount {
  return { vol: p.vol, spec: { volume: p.vol.id, mountPath: p.mountPath, subdir: '', readOnly: false, required: false },
    state: 'pending', code: 'volume_locked', error: 'retry', detail: {}, cause: new Error('retry'), mayCreateSubdirs: false } as HeldMount;
}
const count = async (s: string) => Number((await pg`SELECT count(*)::int AS n FROM volume_mounts WHERE sandbox_id = ${s}`)[0]!.n);
const errorOf = (p: Promise<unknown>) => p.then(() => null, (e: any) => e);

dbTest('prepared and held INSERTs are visible to checks and RETURNING keeps their order and types', async () => {
  const s = await box(), a = await mount('/a'), b = await mount('/b'); let called = 0;
  const rows = await db.transaction(async (tx) => insertMountRows(tx, s, org, host, [a], tpl, [held(b)], async () => {
    called++;
    const seen = await tx.execute(sql`SELECT mount_path FROM volume_mounts WHERE sandbox_id = ${s} ORDER BY mount_path`);
    expect(seen.map((r: any) => r.mount_path)).toEqual(['/a', '/b']);
    expect(await count(s)).toBe(0); // not committed on another connection
  }));
  expect(called).toBe(1);
  expect(rows.map((r) => r.mountPath)).toEqual(['/a', '/b']);
  expect(rows[0]!.createdAt).toBeInstanceOf(Date);
  expect(rows.map((r) => r.required)).toEqual([true, false]);
  expect(rows[1]!.errorCode).toBe('volume_locked');
  expect(await count(s)).toBe(2);
});

dbTest('the callback runs exactly once for empty input and unresolved holds', async () => {
  const s = await box(), p = await mount();
  for (const holds of [[], [{ ...held(p), vol: null }]]) {
    let n = 0;
    expect(await db.transaction((tx) => insertMountRows(tx, s, org, host, [], tpl, holds, async () => { n++; }))).toEqual([]);
    expect(n).toBe(1);
  }
});

dbTest('a synchronous callback throw joins inserts then rolls back, and the connection is reusable', async () => {
  const s = await box(), p = await mount(), refusal = new Error('sync check refusal');
  expect(await errorOf(db.transaction((tx) => insertMountRows(tx, s, org, host, [p], tpl, [], () => { throw refusal; })))).toBe(refusal);
  expect(await count(s)).toBe(0);
  await db.transaction((tx) => insertMountRows(tx, s, org, host, [p], tpl));
  expect(await count(s)).toBe(1);
});

dbTest('a failed INSERT wins over its checks and leaves no rows (prepared and held positions)', async () => {
  for (const heldFails of [false, true]) {
    const s = await box(), p = await mount('/same'), h = held(await mount('/same'));
    // Both INSERTs use the same active sandbox path: second one fails 23505.
    // For first-position failure duplicate the prepared input instead.
    const err = await errorOf(db.transaction((tx) => insertMountRows(tx, s, org, host,
      heldFails ? [p] : [p, p], tpl, heldFails ? [h] : [], async () => {
        await tx.execute(sql`SELECT 1`); throw new Error('later callback refusal');
      })));
    expect(err?.code).toBe('23505');
    expect(await count(s)).toBe(0);
    await db.transaction((tx) => insertMountRows(tx, s, org, host, [p], tpl));
    expect(await count(s)).toBe(1);
  }
});

dbTest('a callback failure in a savepoint rolls back only that pass and permits a later insert', async () => {
  const s = await box(), a = await mount('/bad'), b = await mount('/good');
  await db.transaction(async (tx) => {
    const err = await errorOf(tx.transaction((sp) => insertMountRows(sp, s, org, host, [a], tpl, [], async () => {
      await sp.execute(sql`SELECT 1 / 0`);
    })));
    expect(err?.code).toBe('22012');
    await insertMountRows(tx, s, org, host, [b], tpl);
  });
  expect((await pg`SELECT mount_path FROM volume_mounts WHERE sandbox_id = ${s}`).map((r) => r.mount_path)).toEqual(['/good']);
});

dbTest('the writer checks include this pass: exclusive/root mounts refuse an existing shared mount', async () => {
  for (const root of [false, true]) {
    const p = await mount(), shared = await box(), s = await box();
    await db.transaction((tx) => insertMountRows(tx, shared, org, host, [p], tpl));
    const sole = { ...p, mountPath: root ? '/' : '/work', exclusive: !root };
    const err = await errorOf(db.transaction((tx) => writeCreateMounts(tx, s, org, host, [sole], tpl, [], false)));
    expect(err?.code).toBe(root ? 'root_volume_in_use' : 'volume_in_use');
    expect(await count(s)).toBe(0);
    expect(await count(shared)).toBe(1);
  }
});

dbTest('a sole root/exclusive mount succeeds and retains its own newly inserted row', async () => {
  for (const root of [false, true]) {
    const p = await mount(root ? '/' : '/work'), s = await box();
    const result = await db.transaction((tx) => writeCreateMounts(tx, s, org, host, [{ ...p, exclusive: !root }], tpl, [], false));
    expect(result.prepared).toHaveLength(1);
    expect(await count(s)).toBe(1);
  }
});
