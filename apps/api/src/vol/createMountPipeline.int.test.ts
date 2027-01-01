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
  // Mount writer triggers create retained billing history even after the
  // fixture volume is deleted. Clear our org's rows before its NO ACTION FK.
  await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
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

// The create snapshot is a transaction-local value, not a cache. It travels
// behind queued checks while their replies are still held, and is read once.
dbTest('create captures its boot snapshot behind writer checks and reuses it at enqueue', async () => {
  const { enqueueHostCommand } = await import('../hostCommandPolicy');
  const s = await box(), p = await mount();
  let reads = 0, scratchReads = 0, checksSent = false, release!: () => void, snapshotSent!: () => void;
  const heldReply = new Promise<void>((r) => { release = r; });
  const dispatched = new Promise<void>((r) => { snapshotSent = r; });
  try {
    await db.transaction(async (tx) => {
      const wrapped = new Proxy(tx, { get(target, prop, receiver) {
        if (prop !== 'execute') return Reflect.get(target, prop, receiver);
        return (query: any) => {
          const text = (tx as any).dialect.sqlToQuery(query).sql;
          const result = tx.execute(query);
          // The mount check also reads sync_mode while Git mounts can migrate, and the head for a sole writer.
          if (/SELECT deleted_at(?:, sync_mode)?(?:, fs_type)?(?:, head_commit_id)? FROM volumes WHERE id = /.test(text)) {
            checksSent = true;
            return Promise.resolve(result).then(async (rows) => { await heldReply; return rows; });
          }
          if (text.includes('UPDATE sandbox_scratch_disks')) { expect(checksSent).toBe(true); scratchReads++; }
          if (text.includes('AS mounts,')) {
            expect(checksSent).toBe(true); reads++; snapshotSent();
          }
          return result;
        };
      }});
      const pending = writeCreateMounts(wrapped, s, org, host, [p], tpl, [], false);
      try {
        await Promise.race([dispatched, Bun.sleep(2000).then(() => { throw new Error('snapshot not dispatched beside held check reply'); })]);
        expect(scratchReads).toBe(1);
      } finally { release(); await pending.catch(() => {}); }
      const result = await pending;
      expect(result.bootSnapshot?.data.rows.map((m) => m.mountPath)).toEqual(['/work']);
      expect(result.bootSnapshot?.data.rows[0]?.createdAt).toBeInstanceOf(Date);
      await enqueueHostCommand({ hostId: host, sandboxId: s, op: 'sandbox.create', payload: {},
        createBootSnapshot: result.bootSnapshot,
        replayKnown: { metadata: {}, hasLiveSecrets: false, hasVolMounts: true, secretPolicyV: 0 },
      }, wrapped);
      expect(reads).toBe(1); expect(scratchReads).toBe(1);
    });
    const [cmd] = await pg`SELECT payload FROM host_commands WHERE sandbox_id = ${s}`;
    expect(cmd!.payload.volMounts.map((m: any) => m.mountPath)).toEqual(['/work']);
  } finally { release(); await pg`DELETE FROM host_commands WHERE sandbox_id = ${s}`; }
});

dbTest('a boot snapshot failure rolls back its rows and the connection remains reusable', async () => {
  for (const failedSql of ['AS mounts,', 'UPDATE sandbox_scratch_disks']) {
  const s = await box(), p = await mount();
  const err = await errorOf(db.transaction(async (tx) => {
    const wrapped = new Proxy(tx, { get(target, prop, receiver) {
      if (prop !== 'execute') return Reflect.get(target, prop, receiver);
      return (query: any) => tx.execute((tx as any).dialect.sqlToQuery(query).sql.includes(failedSql) ? sql`SELECT 1 / 0` : query);
    }});
    await writeCreateMounts(wrapped, s, org, host, [p], tpl, [], false);
  }));
  expect(err?.code).toBe('22012'); expect(await count(s)).toBe(0);
  const ok = await db.transaction((tx) => writeCreateMounts(tx, s, org, host, [p], tpl, [], false));
  expect(ok.bootSnapshot?.data.rows).toHaveLength(1);
  }
});

dbTest('only the successful optional pass publishes its snapshot, with held rows', async () => {
  const s = await box(), p = { ...await mount('/a'), optional: true }, h = held(await mount('/held'));
  const r = await db.transaction((tx) => writeCreateMounts(tx, s, org, host, [p], tpl, [h], false));
  expect(r.bootSnapshot?.data.rows.map((m) => m.mountPath)).toEqual(['/a', '/held']);
  expect(r.bootSnapshot?.data.rows.find((m) => m.mountPath === '/held')?.retryAt).toBeInstanceOf(Date);
  const { volMountsForCommand } = await import('./mounts');
  await expect(volMountsForCommand(db, 'wrong_box', host, 'sandbox.create', true, r.bootSnapshot)).rejects.toThrow('does not belong');
  await expect(volMountsForCommand(db, s, host, 'sandbox.start', true, r.bootSnapshot)).rejects.toThrow('does not belong');
});

dbTest('root, exclusive and ownership-changing sets keep the later enqueue snapshot', async () => {
  for (const mode of ['root', 'exclusive', 'ownership', 'unknown']) {
    const s = await box(), p = await mount(mode === 'root' ? '/' : '/work');
    if (mode === 'exclusive') p.exclusive = true;
    if (mode === 'ownership') p.vol.deleteWithSandbox = true;
    if (mode === 'unknown') delete (p.vol as any).deleteWithSandbox;
    const r = await db.transaction((tx) => writeCreateMounts(tx, s, org, host, [p], tpl, [], false));
    expect(r.bootSnapshot).toBeUndefined();
  }
});

dbTest('a writer refusal wins over a queued snapshot SQL failure and drains its scope', async () => {
  const s = await box(), p = await mount();
  await pg`UPDATE volumes SET deleted_at = now() WHERE id = ${p.vol.id}`;
  const err = await errorOf(db.transaction(async (tx) => {
    const wrapped = new Proxy(tx, { get(target, prop, receiver) {
      if (prop !== 'execute') return Reflect.get(target, prop, receiver);
      return (query: any) => tx.execute((tx as any).dialect.sqlToQuery(query).sql.includes('AS mounts,') ? sql`SELECT 1 / 0` : query);
    }});
    await writeCreateMounts(wrapped, s, org, host, [p], tpl, [], false);
  }));
  expect(err?.code).toBe('volume_not_found'); expect(await count(s)).toBe(0);
  await pg`UPDATE volumes SET deleted_at = NULL WHERE id = ${p.vol.id}`;
  await db.transaction((tx) => writeCreateMounts(tx, s, org, host, [p], tpl, [], false));
  expect(await count(s)).toBe(1);
});

dbTest('optional lock timeout discards its snapshot before recovery adds held rows', async () => {
  const s = await box(), good = await mount('/good'), blocked = { ...await mount('/blocked'), optional: true };
  const blocker = await pg.reserve();
  try {
    await blocker`BEGIN`;
    await blocker`SELECT pg_advisory_xact_lock(hashtext(${`rootvol:${blocked.vol.id}`}))`;
    const r = await db.transaction((tx) => writeCreateMounts(tx, s, org, host, [good, blocked], tpl, [], false));
    expect(r.bootSnapshot).toBeUndefined();
    expect(r.prepared.map((p) => p.mountPath)).toEqual(['/good']);
    expect(r.held.map((h) => h.spec.mountPath)).toContain('/blocked');
    const rows = await pg`SELECT mount_path, retry_at FROM volume_mounts WHERE sandbox_id = ${s} ORDER BY mount_path`;
    expect(rows).toHaveLength(2); expect(rows[0]!.retry_at).not.toBeNull();
  } finally { await blocker`ROLLBACK`; blocker.release(); }
});
