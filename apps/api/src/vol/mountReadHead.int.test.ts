// A mount response already joins its volume. An exact head match at that
// snapshot needs no advisory stale query; everything else keeps the probe.
import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { inArray } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { db } from '../db/client';
import { volumeMounts } from '../db/schema';
import { mountsWithNames, staleMountIds } from './mounts';
import { newCommitId, newMountId, newVolumeId } from './paths';

const pg = intPg();
let org = '', host = '';
const vols: string[] = [];
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  host = await makeHost(pg, { state: 'ready' });
});
afterAll(async () => {
  if (DB_READY) {
    for (const v of vols) {
      await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
      await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
      await pg`DELETE FROM volumes WHERE id = ${v}`;
    }
    await pg`DELETE FROM hosts WHERE id = ${host}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});

async function fixture() {
  const v = newVolumeId(), b = newCommitId(), h = newCommitId(), m = newMountId();
  vols.push(v);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, gateway_host_id, vol_format, commit_seq)
    VALUES (${v}, ${org}, ${v.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${'b'.repeat(64)}, ${host}, 1, 2)`;
  for (const [i, c] of [b, h].entries()) {
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, sub_path, image_sha, index_sha, size_bytes, s3_written)
      VALUES (${c}, ${v}, ${org}, ${i + 1}, true, ${i ? 'fast' : 'init'}, 'api_key', '', ${'1'.repeat(64)}, ${'2'.repeat(64)}, 1073741824, true)`;
  }
  await pg`UPDATE volumes SET head_commit_id = ${h} WHERE id = ${v}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
    VALUES (${m}, ${v}, ${org}, ${'sbx_' + m.slice(3)}, ${host}, '/data', 1, ${b}, ${h}, 'mounted')`;
  return { v, b, h, m };
}

async function read(ids: string[], probes: number) {
  const execute = spyOn(db, 'execute');
  try {
    const result = await mountsWithNames(inArray(volumeMounts.id, ids));
    expect(execute.mock.calls.length).toBe(probes);
    // Internal join evidence never leaks into the public mount shape.
    for (const r of result) expect(r).not.toHaveProperty('headCommitId');
    return result;
  } finally { execute.mockRestore(); }
}

dbTest('exact mounted and sub-current heads reuse the joined snapshot', async () => {
  const a = await fixture(), b = await fixture();
  await pg`UPDATE volume_mounts SET mounted_commit_id = ${b.b}, sub_path = '/folder', sub_current_commit_id = ${b.h} WHERE id = ${b.m}`;
  const result = await read([a.m, b.m], 0);
  expect(result.length).toBe(2);
  expect(result.every((r) => !r.stale)).toBe(true);
});

dbTest('a head advance is observed on the next read, alongside exact-current rows', async () => {
  const a = await fixture(), b = await fixture();
  await pg`UPDATE volume_mounts SET mounted_commit_id = ${b.b} WHERE id = ${b.m}`;
  const result = await read([a.m, b.m], 1);
  expect(result.find((r) => r.id === a.m)!.stale).toBe(false);
  expect(result.find((r) => r.id === b.m)!.stale).toBe(true);
  const rows = await db.select().from(volumeMounts).where(inArray(volumeMounts.id, [a.m, b.m]));
  expect([...await staleMountIds(rows)]).toEqual([b.m]);
  await pg`UPDATE volume_mounts SET mounted_commit_id = ${b.h} WHERE id = ${b.m}`;
  expect((await read([a.m, b.m], 0)).every((r) => !r.stale)).toBe(true);
});

dbTest('a volume head change is not cached across reads', async () => {
  const a = await fixture();
  await pg`UPDATE volumes SET head_commit_id = ${a.b} WHERE id = ${a.v}`;
  await pg`UPDATE volume_mounts SET mounted_commit_id = ${a.b} WHERE id = ${a.m}`;
  expect((await read([a.m], 0))[0]!.stale).toBe(false);
  await pg`UPDATE volumes SET head_commit_id = ${a.h} WHERE id = ${a.v}`;
  expect((await read([a.m], 1))[0]!.stale).toBe(true);
});

dbTest('a full own-commit probe still walks for later news, with walk failure best-effort', async () => {
  const a = await fixture();
  // Commit 2 and the next 64 are this mount's own; news is past the probe.
  await pg`UPDATE volume_commits SET mount_id = ${a.m}, generation = 1 WHERE id = ${a.h}`;
  let head = a.h;
  for (let seq = 3; seq <= 67; seq++) {
    head = newCommitId();
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, mount_id, generation, sub_path, image_sha, index_sha, size_bytes, s3_written)
      VALUES (${head}, ${a.v}, ${org}, ${seq}, true, 'fast', 'api_key', ${seq < 67 ? a.m : null}, 1, '', ${'1'.repeat(64)}, ${'2'.repeat(64)}, 1073741824, true)`;
  }
  await pg`UPDATE volumes SET head_commit_id = ${head}, commit_seq = 67 WHERE id = ${a.v}`;
  await pg`UPDATE volume_mounts SET mounted_commit_id = ${a.b} WHERE id = ${a.m}`;
  expect((await mountsWithNames(inArray(volumeMounts.id, [a.m])))[0]!.stale).toBe(true);
  const transaction = spyOn(db, 'transaction').mockRejectedValueOnce(new Error('walk capped'));
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect((await mountsWithNames(inArray(volumeMounts.id, [a.m])))[0]!.stale).toBe(false);
    expect(transaction.mock.calls.length).toBe(1);
    expect(warn.mock.calls[0]![0]).toContain('stale walk failed');
  } finally { transaction.mockRestore(); warn.mockRestore(); }
});

dbTest('null heads are unknown, not a null-equals-null shortcut', async () => {
  const a = await fixture();
  await pg`UPDATE volumes SET head_commit_id = null WHERE id = ${a.v}`;
  expect((await read([a.m], 1))[0]!.stale).toBe(false);
  await pg`UPDATE volume_mounts SET mounted_commit_id = null WHERE id = ${a.m}`;
  // The existing staleCandidates exclusion still applies without a mount commit.
  expect((await read([a.m], 0))[0]!.stale).toBe(false);
});

dbTest('ended, pinned and node mounts retain their never-stale exclusion', async () => {
  for (const kind of ['ended', 'pinned', 'node']) {
    const a = await fixture();
    await pg`UPDATE volume_mounts SET mounted_commit_id = ${a.b},
      unmounted_at = ${kind === 'ended' ? new Date() : null},
      pinned_commit_id = ${kind === 'pinned' ? a.b : null},
      share_effective = ${kind === 'node' ? 'node' : 'private'} WHERE id = ${a.m}`;
    expect((await read([a.m], 0))[0]!.stale).toBe(false);
  }
});

dbTest('failed advisory probes still return the mount, not a failed read', async () => {
  const a = await fixture();
  await pg`UPDATE volume_mounts SET mounted_commit_id = ${a.b} WHERE id = ${a.m}`;
  const execute = spyOn(db, 'execute').mockRejectedValueOnce(new Error('advisory lookup failed'));
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const result = await mountsWithNames(inArray(volumeMounts.id, [a.m]));
    expect(result[0]!.stale).toBe(false);
    expect(execute.mock.calls.length).toBe(1);
    expect(warn.mock.calls[0]![0]).toContain('stale lookup failed');
  } finally { execute.mockRestore(); warn.mockRestore(); }
});

dbTest('an empty mount read never probes', async () => {
  expect(await read(['vm_no_such_mount'], 0)).toEqual([]);
});
