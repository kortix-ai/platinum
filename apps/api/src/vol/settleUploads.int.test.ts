// A commit stored behind its ack is recorded with every changed block counted
// whole, and the stored-bytes budgets held that until the next daily sweep: 64
// MiB of blocks that stored 11,994 bytes refused a direct save (#5647). With
// volSettleUploads the writer's last flush report replaces the whole count
// with what the write uploaded, once, and only when that is certain.
import { afterAll, beforeAll, expect } from 'bun:test';
import { eq } from 'drizzle-orm';
import { db } from '../db/client';
import { volumes } from '../db/schema';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';

process.env.PT_S3_BUCKET ??= 'settle-test';
process.env.PT_S3_ENDPOINT ??= 'http://127.0.0.1:9';
process.env.PT_S3_ACCESS_KEY ??= 'test';
process.env.PT_S3_SECRET_KEY ??= 'test';

const pg = intPg();
const MIB = 1024 ** 2, GIB = 1024 ** 3;
const RAW = 64 * MIB, STORED = 11_994;
const FP = 'd'.repeat(64);
let org = '', host = '', other = '';
const vols: string[] = [];
let n = 0;
const sha = () => (++n).toString(16).padStart(64, '0');
const shas = (k: number) => Array.from({ length: k }, sha);

const grant = async (on: boolean | null) => {
  const { patchOrgOverride } = await import('../config');
  await patchOrgOverride(org, on === null ? { unset: ['volSettleUploads'] } : { set: { volSettleUploads: on } }, 'settle-test');
};

beforeAll(async () => {
  if (!DB_READY) return;
  const { __setVolCopyImpl } = await import('./s3');
  __setVolCopyImpl(async () => {});
  await (await import('../config')).loadConfig();
  org = await makeOrg(pg);
  host = await makeHost(pg, { state: 'ready' });
  other = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 17, vol_config_fingerprint = ${FP} WHERE id IN (${host}, ${other})`;
  await grant(true);
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  (await import('./s3')).__setVolCopyImpl(null);
  await grant(null);
  for (const t of ['volume_pending_commits', 'volume_commit_meta', 'volume_merge_jobs', 'volume_commit_intents', 'volume_mounts', 'volume_commits']) {
    await pg`DELETE FROM ${pg(t)} WHERE volume_id = ANY(${vols})`;
  }
  await pg`DELETE FROM volume_billing_intervals WHERE resource_id = ANY(${vols})`;
  await pg`DELETE FROM volumes WHERE id = ANY(${vols})`;
  await pg`DELETE FROM host_commands WHERE host_id IN (${host}, ${other})`;
  await pg`DELETE FROM hosts WHERE id IN (${host}, ${other})`;
  await cleanupOrg(pg, org);
  await pg.end();
});

/** A 1 GiB format 2 volume (stored budget 4 GiB) swept an hour ago at `measured` bytes, mounted on `host`. */
async function volume(measured = 0, writer = host): Promise<{ id: string; head: string; mount: string }> {
  const id = newVolumeId(), head = newCommitId(), mount = newMountId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, durable_seq, unique_bytes, swept_bytes, swept_at)
           VALUES (${id}, ${org}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, ${GIB}, ${FP}, ${other}, 2, 1, 1,
                   ${measured}, ${measured}, now() - interval '1 hour')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at)
           VALUES (${head}, ${id}, ${org}, 1, true, 'init', 'system', ${sha()}, ${sha()}, ${GIB}, true, now() - interval '2 hours')`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${mount}, ${id}, ${org}, ${'sbx_' + mount.slice(3)}, ${writer}, '/data', 1, ${head}, ${head}, 'mounted')`;
  return { id, head, mount };
}

/** A commit of `blocks` stored behind the ack, as the host records it. */
async function commit(v: { id: string; head: string; mount: string }, blocks: string[], o: { settles?: boolean; base?: string; extra?: number; writer?: string } = {}) {
  const { submitCommit } = await import('./commits');
  const id = newCommitId();
  await submitCommit({ volumeId: v.id, commitId: id, baseCommitId: o.base ?? v.head, mountId: v.mount, hostId: o.writer ?? host, authorKind: 'sandbox',
    imageSha: sha(), indexSha: sha(), sizeBytes: GIB, logicalBytes: 0, fileCount: 0,
    stats: { uploaded_bytes: blocks.length * MIB + (o.extra ?? 0), ...(o.settles === false ? {} : { settles_behind: true }) }, pendingBlocks: blocks, l2Node: 'l2-1' });
  return id;
}
const report = async (commitId: string, blocks: string[], storedBytes?: unknown, from = host) => {
  const { hostReports } = await import('./hostApi');
  const r = await hostReports(from, { flushed: [{ commitId, shas: blocks, ...(storedBytes === undefined ? {} : { storedBytes }) }] });
  expect(r.status).toBe(200);
  expect((r.body as any).flushed[0].status).toBe(200);
};
const counted = async (c: string) => Number((await pg`SELECT uploaded_bytes FROM volume_commit_uploads WHERE commit_id = ${c}`)[0]?.uploaded_bytes ?? -1);
const record = async (id: string) => (await db.select().from(volumes).where(eq(volumes.id, id)))[0]!;
const estimate = async (id: string) => (await import('./service')).storedBytesEstimate(await record(id));
/** A direct file save's own budget step (vol/files.ts). */
const save = async (id: string, head: string) => (await import('./service'))
  .reserveStoredBytes(await record(id), MIB, { hostId: other, commitId: newCommitId(), baseCommitId: head });

dbTest('a settled commit stops refusing direct saves under the same budget, and only the budget changes', async () => {
  const v = await volume(4 * GIB - 32 * MIB);
  const sibling = await volume(5 * MIB);
  const { orgStoredBytes } = await import('./service');
  const orgBefore = await orgStoredBytes(org);
  const blocks = shas(64);
  const c = await commit(v, blocks);
  expect(await estimate(v.id)).toBe(4 * GIB - 32 * MIB + RAW);
  await expect(save(v.id, c)).rejects.toMatchObject({ status: 403, extra: { limit: 'stored_bytes', scope: 'volume', max: 4 * GIB } });

  await report(c, blocks, STORED);
  expect(await counted(c)).toBe(STORED);
  expect(await estimate(v.id)).toBe(4 * GIB - 32 * MIB + STORED);
  expect(await orgStoredBytes(org)).toBe(orgBefore + STORED);
  expect(await estimate(sibling.id)).toBe(5 * MIB);
  await save(v.id, c);
  // The bill's own weight, the head and its durability are as without it.
  const [row] = await pg`SELECT c.stats, v.head_commit_id, v.durable_seq::int AS d, v.commit_seq::int AS s FROM volume_commits c JOIN volumes v ON v.id = c.volume_id WHERE c.id = ${c}`;
  expect(row).toMatchObject({ stats: { uploaded_bytes: RAW }, head_commit_id: c, d: 2, s: 2 });

  // The budget still holds: real growth past it is refused.
  await commit(v, shas(40), { base: c });
  await expect(save(v.id, c)).rejects.toMatchObject({ extra: { scope: 'volume' } });
});

dbTest('the org budget and a client\'s own retention maximum admit a save once the commit settles, and keep their caps', async () => {
  const { patchOrgOverride } = await import('../config');
  const { orgStoredBytes } = await import('./service');
  const v = await volume(), sibling = await volume();
  // Another volume fills the org to 32 MiB under a whole-GiB cap.
  const before = await orgStoredBytes(org), capGiB = Math.ceil(before / GIB) + 1;
  await volume(capGiB * GIB - before - 32 * MIB);
  await patchOrgOverride(org, { set: { volMaxStoredGiB: capGiB } }, 'settle-test');
  try {
    const blocks = shas(64);
    const c = await commit(v, blocks);
    for (const x of [{ id: v.id, head: c }, sibling]) {
      await expect(save(x.id, x.head)).rejects.toMatchObject({ status: 403, extra: { limit: 'stored_bytes', scope: 'org', max: capGiB * GIB } });
    }
    await report(c, blocks, STORED);
    await save(sibling.id, sibling.head);
    await save(v.id, c);
  } finally { await patchOrgOverride(org, { unset: ['volMaxStoredGiB'] }, 'settle-test'); }

  const kept = await volume(2 * GIB - 32 * MIB);
  const retention = { mode: 'never_expire', max_stored_bytes: 2 * GIB };
  await pg`UPDATE volumes SET retention = ${pg.json(retention)} WHERE id = ${kept.id}`;
  const blocks = shas(64);
  const c = await commit(kept, blocks);
  const refused = { status: 403, extra: { limit: 'stored_bytes', scope: 'volume', max: 2 * GIB, retention: 'never_expire' } };
  await expect(save(kept.id, c)).rejects.toMatchObject(refused);
  await report(c, blocks, STORED);
  await save(kept.id, c);
  expect((await record(kept.id)).retention as unknown).toEqual(retention);
  await commit(kept, shas(40), { base: c });
  await expect(save(kept.id, c)).rejects.toMatchObject(refused);
});

dbTest('only the report that ends the commit settles it, once, and bytes stored before the ack stay counted', async () => {
  const v = await volume();
  const blocks = shas(64);
  const c = await commit(v, blocks, { extra: 7_000 });
  await report(c, blocks.slice(0, 40), STORED);
  expect(await counted(c)).toBe(RAW + 7_000);
  await report(c, blocks.slice(40), STORED);
  expect(await counted(c)).toBe(STORED + 7_000);
  // The answer was lost: the host sends both again, in the other order.
  await report(c, blocks.slice(40), STORED);
  await report(c, blocks, STORED);
  expect(await counted(c)).toBe(STORED + 7_000);
  // A late index report rewrites the stats and keeps the uploads.
  await pg`UPDATE volume_commits SET stats = stats || '{"index_late": true}'::jsonb WHERE id = ${c}`;
  expect(await counted(c)).toBe(STORED + 7_000);
});

dbTest('concurrent reports through two control planes settle a commit exactly once, split ones included', async () => {
  const { settledUploads } = await import('./fastack');
  const v = await volume();
  let base = v.head;
  const at = { ...settledUploads };
  const rounds: Array<(b: string[]) => string[][]> = [
    (b) => [b, b, [...b].reverse()],
    (b) => [b, b.slice(0, 5), b, [...b].reverse()],
    (b) => [b.slice(0, 5), b.slice(3)],
    (b) => [b.slice(0, 4), b.slice(4), b.slice(2, 6)],
  ];
  for (let i = 0; i < 24; i++) {
    const blocks = shas(8);
    const c = base = await commit(v, blocks, { base });
    await Promise.all(rounds[i % 4]!(blocks).map((part) => report(c, part, 500)));
    expect((await pg`SELECT 1 FROM volume_pending_commits WHERE commit_id = ${c}`).length).toBe(0);
    expect(await counted(c)).toBe(500);
  }
  expect({ settled: settledUploads.settled - at.settled, kept: settledUploads.keptWhole - at.keptWhole, freed: settledUploads.freedBytes - at.freedBytes })
    .toEqual({ settled: 24, kept: 0, freed: 24 * (8 * MIB - 500) });
});

// Two reports that each name a part, neither seeing the other: the second
// waits on the row, shrinks what is left of it to nothing, and the row goes in
// a statement of its own. That statement ends the commit as the usual one does.
dbTest('two halves reported at the same moment settle the commit, and without a certain figure keep it whole', async () => {
  const { settledUploads } = await import('./fastack');
  const v = await volume();
  let base = v.head;
  for (const figure of [500, undefined]) {
    const blocks = shas(8);
    const c = base = await commit(v, blocks, { base });
    const at = { ...settledUploads };
    const hold = intPg();
    let halves: Promise<void[]> | undefined;
    try {
      await hold.begin(async (tx) => {
        await tx`SELECT 1 FROM volume_pending_commits WHERE commit_id = ${c} FOR UPDATE`;
        halves = Promise.all([report(c, blocks.slice(0, 4), figure), report(c, blocks.slice(4), figure)]);
        for (let i = 0; ; i++) { // both have read the full row and wait for it
          const [w] = await pg`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'WITH before AS%'`;
          if (w!.n === 2) break;
          if (i > 200) throw new Error(`${w!.n} of 2 reports waiting`);
          await new Promise((r) => setTimeout(r, 20));
        }
      });
    } finally { await hold.end(); }
    await halves;
    expect((await pg`SELECT 1 FROM volume_pending_commits WHERE commit_id = ${c}`).length).toBe(0);
    expect(await counted(c)).toBe(figure ?? 8 * MIB);
    expect([settledUploads.settled - at.settled, settledUploads.keptWhole - at.keptWhole]).toEqual(figure ? [1, 0] : [0, 1]);
  }
});

dbTest('anything not proven keeps the whole count', async () => {
  const v = await volume();
  let base = v.head;
  const next = async (o?: Parameters<typeof commit>[2]) => { const blocks = shas(4); const c = base = await commit(v, blocks, { ...o, base }); return { c, blocks }; };
  const whole = async (c: string) => expect(await counted(c)).toBe(4 * MIB);

  const old = await next({ settles: false }); // a host that never said it may settle
  await report(old.c, old.blocks, 10); await whole(old.c);
  const silent = await next(); // no figure (an old host, a retried or resumed write)
  await report(silent.c, silent.blocks); await whole(silent.c);
  for (const bad of [-1, 1.5, '12', 4 * MIB, 5 * MIB]) { // malformed, or no less than the whole count
    const x = await next();
    await report(x.c, x.blocks, bad); await whole(x.c);
  }
  const foreign = await next(); // not the writer
  await report(foreign.c, foreign.blocks, 10, other); await whole(foreign.c);
  const healed = await next(); // found in S3 without the writer's word
  const { blocksFlushed } = await import('./fastack');
  await blocksFlushed(host, healed.blocks, null, null, { volumeId: v.id, orgId: org });
  await report(healed.c, healed.blocks, 10); await whole(healed.c);

  for (const off of [null, false]) { // the org does not have it on
    await grant(off);
    const x = await next();
    await report(x.c, x.blocks, 10); await whole(x.c);
  }
  await grant(true);
  const on = await next();
  await report(on.c, on.blocks, 10);
  expect(await counted(on.c)).toBe(10);
});

dbTest('blocks handed to another host to copy whole keep the whole count, whenever the writer comes back', async () => {
  const { blocksToCopy, reconcileFastAck, __setHeartbeatWatch } = await import('./fastack');
  const writer = await makeHost(pg, { state: 'ready' });
  try {
    await pg`UPDATE hosts SET regional_cache_enabled = true, region = 'settle-test', last_heartbeat = now() WHERE id IN (${host}, ${other}, ${writer})`;
    const a = await volume(0, writer), b = await volume(0, writer);
    const ab = shas(4), bb = shas(4);
    const ca = await commit(a, ab, { writer });
    const cb = await commit(b, bb, { writer });
    // A commit that may still settle is never read into a copy, whenever it landed.
    expect(await blocksToCopy({ volume_id: a.id, host_id: writer, l2_node: 'l2-1' })).toEqual([]);
    await report(cb, bb, 10, writer); // b settled before the writer went silent
    await pg`UPDATE volume_pending_commits SET created_at = now() - interval '1 minute' WHERE commit_id = ${ca}`;
    await pg`UPDATE hosts SET last_heartbeat = now() - interval '5 minutes' WHERE id = ${writer}`;
    __setHeartbeatWatch(Date.now() - 60_000);
    await reconcileFastAck();
    const cmds = await pg`SELECT payload FROM host_commands WHERE op = 'volume.flush_l2' AND payload->>'fromHostId' = ${writer}`;
    expect(cmds.map((x: any) => [x.payload.volumeId, [...x.payload.blocks].sort()])).toEqual([[a.id, [...ab].sort()]]);
    await report(ca, ab, 10, writer);
    expect(await counted(ca)).toBe(4 * MIB);
    expect(await counted(cb)).toBe(10);
  } finally {
    __setHeartbeatWatch(null);
    await pg`DELETE FROM host_commands WHERE payload->>'fromHostId' = ${writer}`;
    await pg`UPDATE hosts SET state = 'gone' WHERE id = ${writer}`;
  }
});

dbTest('a sweep between the commit and its report: nothing is subtracted from the measurement, and later growth stays', async () => {
  const { recordSweep } = await import('./service');
  const v = await volume(3 * MIB);
  const early = shas(4);
  const c1 = await commit(v, early);
  const cutoff = new Date(Number((await pg`SELECT EXTRACT(EPOCH FROM created_at) * 1000 AS t FROM volume_commits WHERE id = ${c1}`)[0]!.t) + 1);
  await new Promise((r) => setTimeout(r, 20));
  const late = shas(4);
  const c2 = await commit(v, late, { base: c1 });
  // The sweep measured c1 and not c2, and records it beside both reports.
  const [busy] = await Promise.all([recordSweep([{ id: v.id, bytes: 9 * MIB }], cutoff), report(c1, early, 100), report(c2, late, 200)]);
  expect(busy).toEqual([]);
  expect(await estimate(v.id)).toBe(9 * MIB + 200);
  // c1's report repeated after the cutoff passed it.
  await report(c1, early, 100);
  expect(await estimate(v.id)).toBe(9 * MIB + 200);
});

dbTest('a sweep bills a settled volume exactly as an unsettled one', async () => {
  const { recordSweep } = await import('./service');
  const at = new Date(Date.now() - 30 * 60_000);
  const make = async (settled: boolean) => {
    const v = await volume();
    const blocks = shas(8);
    const c = await commit(v, blocks);
    await pg`UPDATE volume_commits SET created_at = ${at.toISOString()}::timestamptz WHERE id = ${c}`;
    await report(c, blocks, settled ? 100 : undefined);
    expect(await counted(c)).toBe(settled ? 100 : 8 * MIB);
    expect(await recordSweep([{ id: v.id, bytes: 6 * MIB }], new Date())).toEqual([]);
    const [r] = await pg`SELECT unique_bytes::bigint AS u, swept_bytes::bigint AS s FROM volumes WHERE id = ${v.id}`;
    const slices = await pg`SELECT billable_bytes::bigint AS b, started_at FROM volume_billing_intervals WHERE resource_id = ${v.id} AND ended_at IS NOT NULL AND billable_bytes > 0 ORDER BY 1, 2`;
    return { u: Number(r!.u), s: Number(r!.s), slices: slices.map((x: any) => [Number(x.b), new Date(x.started_at).getTime()]) };
  };
  const on = await make(true);
  expect(on).toEqual(await make(false));
  expect(on.u).toBe(6 * MIB);
});
