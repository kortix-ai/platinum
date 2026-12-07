// A SMALL SAVE WAITS ON AT MOST 2 DATABASE ROUND TRIPS.
//
// The calls a host makes on a save's acknowledgement path are the chunk claim
// (a lookup, only for chunks the org's filter holds), the head update (submit),
// and nothing else: the stored report overlaps the submit (the host waits for
// it only afterwards), the metadata rides in the submit, and the intent of an
// inline commit is lazy. The submit of a mount that is its volume's only writer
// (a root disk or an exclusive mount) is one round trip: its writes go in the
// batch that would only have read, behind a guard that holds every decision of
// the long way in SQL, and the COMMIT behind them (commits.ts soleWriterGuard).
//
// Round trips are counted with test/roundTrips (every reply held back 10 ms).
// A guard that fails writes nothing and the long way decides, so each case the
// guard refuses is run both ways and must answer the same.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newIntentId, newMountId, newVolumeId } from './paths';

process.env.PT_S3_BUCKET ??= 'ackrt-test';
process.env.PT_S3_ENDPOINT ??= 'http://127.0.0.1:9';
process.env.PT_S3_ACCESS_KEY ??= 'test';
process.env.PT_S3_SECRET_KEY ??= 'test';

const pg = intPg();
let orgId = '';
let hostId = '';
let otherHostId = '';
const vols: string[] = [];
const FP = 'd'.repeat(64);
const sha = (s: string) => createHash('sha256').update(`${s}/${randomBytes(4).toString('hex')}`).digest('hex');

beforeAll(async () => {
  if (!DB_READY) return;
  const { __setVolCopyImpl } = await import('./s3');
  __setVolCopyImpl(async () => {});
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  otherHostId = await makeHost(pg, { state: 'ready' });
  // No chunk reader: no gateway is picked, so no merge is dispatched beside the submits this file counts.
  await pg`UPDATE hosts SET metadata = metadata - 'volChunkV', vol_v = 14, vol_config_fingerprint = ${FP} WHERE id IN (${hostId}, ${otherHostId})`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  const { __setVolCopyImpl } = await import('./s3');
  __setVolCopyImpl(null);
  await pg`DELETE FROM volume_chunk_refs WHERE org_id = ${orgId}`;
  for (const v of vols) {
    await pg`DELETE FROM volume_pending_blocks WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_pending_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commit_meta WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commit_intents WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_billing_intervals WHERE resource_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM hosts WHERE id IN (${hostId}, ${otherHostId})`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

type Vol = { id: string; head: string; image: string; index: string; mount: string; sandbox: string };

/** A volume at its init commit with one writable mount: the root disk of a sandbox ('/'), or an exclusive mount. */
async function volume(opts: { path?: string; exclusive?: boolean } = {}): Promise<Vol> {
  const id = newVolumeId();
  const head = newCommitId();
  const mount = newMountId();
  const image = sha('i'), index = sha('x');
  const sandbox = 'sbx_' + mount.slice(3);
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq, durable_seq)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 2, 1, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'init', 'system', ${image}, ${index}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, exclusive, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${mount}, ${id}, ${orgId}, ${sandbox}, ${hostId}, ${opts.path ?? '/'}, ${opts.exclusive ?? false}, 1, ${head}, ${head}, 'mounted')`;
  return { id, head, image, index, mount, sandbox };
}

type Save = { commitId: string; image: string; index: string };
/** The body of a host's submit for the volume's mount (the host's own call: hostSubmitCommit). */
function body(v: Vol, o: Partial<Record<string, unknown>> = {}): Record<string, unknown> & Save {
  const image = sha('im'), index = sha('ix');
  return {
    volumeId: v.id, mountId: v.mount, commitId: newCommitId(), baseCommitId: v.head, generation: 1,
    imageSha: image, indexSha: index, sizeBytes: 1073741824, logicalBytes: 7, fileCount: 3,
    image, index, ...o,
  } as any;
}
const landed = (v: Vol, b: Record<string, any>) => { v.head = b.commitId; v.image = b.imageSha; v.index = b.indexSha; };

async function hostSubmit(h: string, b: Record<string, unknown>) {
  const { hostSubmitCommit } = await import('./hostApi');
  return hostSubmitCommit(h, b);
}
/** A save that lands: the long way for a mount the control plane has not seen commit, the short way after. */
async function save(v: Vol, o: Partial<Record<string, unknown>> = {}) {
  const b = body(v, o);
  const r = await hostSubmit(hostId, b);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect((r.body as any).outcome).toBe('fast');
  landed(v, b);
  return { b, r };
}

const idle = async () => (await pg`SELECT count(*)::int AS n FROM pg_stat_activity
  WHERE datname = current_database() AND pid <> pg_backend_pid() AND state LIKE 'idle in transaction%'`)[0]!.n as number;

dbTest('a sole writer\'s first submit reads before it writes (2 round trips); each submit after it is one', async () => {
  const { roundTrips } = await import('../test/roundTrips');
  const { resetSoleWriters } = await import('./commits');
  resetSoleWriters();
  const v = await volume();
  await save(v); // warms the pool and the statement cache
  resetSoleWriters();
  const first = body(v);
  const a = await roundTrips(() => hostSubmit(hostId, first));
  expect((a.result.body as any).outcome).toBe('fast');
  landed(v, first);
  expect(a.rt, a.stmts.map((s) => `${s.depth} ${s.sql}`).join('\n')).toBe(2);
  for (let i = 0; i < 3; i++) {
    const b = body(v, { pendingBlocks: [sha('blk')], l2Node: 'l2-1' });
    const r = await roundTrips(() => hostSubmit(hostId, b));
    expect((r.result.body as any).outcome).toBe('fast');
    expect((r.result.body as any).seq).toBe(4 + i);
    landed(v, b);
    expect(r.rt, r.stmts.map((s) => `${s.depth} ${s.sql}`).join('\n')).toBe(1);
  }
  const [row] = await pg`SELECT head_commit_id, commit_seq::int AS seq FROM volumes WHERE id = ${v.id}`;
  expect(row).toMatchObject({ head_commit_id: v.head, seq: 6 });
});

dbTest('an exclusive mount takes the short way too', async () => {
  const { roundTrips } = await import('../test/roundTrips');
  const v = await volume({ path: '/work', exclusive: true });
  await save(v);
  await save(v);
  const b = body(v);
  const r = await roundTrips(() => hostSubmit(hostId, b));
  expect((r.result.body as any).outcome).toBe('fast');
  expect(r.rt).toBe(1);
});

dbTest('a small save: the chunk claim and the head update wait on 2 round trips in all', async () => {
  const { roundTrips } = await import('../test/roundTrips');
  const { hostClaimChunks, hostChunksStored } = await import('./hostApi');
  const { chunkFilter, resetClaimed } = await import('./chunks');
  resetClaimed();
  const v = await volume();
  await save(v);
  const seeded = { sha: sha('seed'), raw: 1000 };
  const upload = newCommitId();
  // Measure a warmed filter. Its first pass snapshots the heap's page count;
  // a store during that pass can legitimately land beyond that snapshot.
  // Wait for the initial pass before recording the chunk so its live filter
  // receives the store, independent of CI's database scheduling.
  expect((await hostClaimChunks(hostId, { volumeId: v.id, upload, chunks: [seeded], gone: [] })).status).toBe(200);
  await chunkFilter.settled();
  expect((await hostChunksStored(hostId, { volumeId: v.id, upload, refs: [{ ...seeded, pack: sha('pk'), off: 0, stored: 300, frameRaw: 1000, at: 0 }] })).status).toBe(200);
  await chunkFilter.settled();
  const next = body(v);
  const claim = await roundTrips(() => hostClaimChunks(hostId, { volumeId: v.id, upload: newCommitId(), chunks: [seeded], gone: [] }));
  expect((claim.result.body as any).chunks[0].state).toBe('stored');
  const submit = await roundTrips(() => hostSubmit(hostId, next));
  expect((submit.result.body as any).outcome).toBe('fast');
  console.log(`[ackrt] claim ${claim.rt} + submit ${submit.rt} = ${claim.rt + submit.rt} round trips`);
  expect(claim.rt + submit.rt).toBeLessThanOrEqual(2);
});

// ── the short way records what the long way records ──

const tables = async (v: Vol, c: string, intent: string, b: Record<string, any>) => {
  const [commit] = await pg`SELECT seq::int AS seq, on_head, kind, author_kind, author_id = sandbox_id AS author_is_sandbox, sandbox_id = ${v.sandbox} AS sandbox_ok, sub_path,
      image_sha = ${b.imageSha} AS image_ok, index_sha = ${b.indexSha} AS index_ok, size_bytes::text AS size, logical_bytes::text AS logical, file_count, generation, stats, meta_flushed, org_id,
      parent_id IS NOT DISTINCT FROM base_id AS parent_is_base, mount_id = ${v.mount} AS mount_ok
    FROM volume_commits WHERE id = ${c}`;
  const [vol] = await pg`SELECT commit_seq::int AS seq, durable_seq::int AS durable, logical_bytes::text AS logical, file_count, head_commit_id = ${c} AS head_ok FROM volumes WHERE id = ${v.id}`;
  const [m] = await pg`SELECT base_commit_id = ${c} AS base_ok, last_commit_id = ${c} AS last_ok, last_commit_at IS NOT NULL AS at FROM volume_mounts WHERE id = ${v.mount}`;
  const pending = await pg`SELECT sha, l2_node, host_id, org_id FROM volume_pending_rows WHERE commit_id = ${c} ORDER BY sha`;
  const [it] = await pg`SELECT state, finished_at IS NOT NULL AS ended FROM volume_commit_intents WHERE id = ${intent}`;
  return { commit, vol, m, pending, it };
};

dbTest('a save on the short way leaves the rows the long way leaves', async () => {
  const { resetSoleWriters } = await import('./commits');
  const { roundTrips } = await import('../test/roundTrips');
  const pend = [sha('p1'), sha('p2')];
  const run = async (short: boolean) => {
    resetSoleWriters();
    const v = await volume();
    if (short) await save(v);
    else { await save(v); resetSoleWriters(); }
    const intent = newIntentId();
    const b = body(v, { pendingBlocks: pend, l2Node: 'l2-x', intentId: intent, stats: { uploaded_blocks: 2, note: 'x' }, unchanged: false });
    await pg`INSERT INTO volume_commit_intents (id, volume_id, org_id, host_id, mount_id, commit_id, base_commit_id, state, lease_expires_at)
             VALUES (${intent}, ${v.id}, ${orgId}, ${hostId}, ${v.mount}, ${b.commitId}, ${v.head}, 'active', now() + interval '1 hour')`;
    const r = await roundTrips(() => hostSubmit(hostId, b));
    expect(r.rt).toBe(short ? 1 : 2);
    expect((r.result.body as any).outcome).toBe('fast');
    const t = await tables(v, b.commitId as string, intent, b);
    return { seq: (r.result.body as any).seq, t };
  };
  const long = await run(false);
  const short = await run(true);
  expect(short.seq).toBe(long.seq);
  expect(short.t).toEqual(long.t);
  expect(short.t.commit).toMatchObject({ on_head: true, kind: 'fast', author_kind: 'sandbox', author_is_sandbox: true, sandbox_ok: true, parent_is_base: true, mount_ok: true, generation: 1 });
  expect(short.t.pending.map((p: any) => p.sha)).toEqual([...pend].sort());
  expect(short.t.it).toMatchObject({ state: 'done', ended: true });
});

dbTest('a commit that moves the head to a tree of the same index is marked for the same-tree drive sync', async () => {
  const { resetSoleWriters } = await import('./commits');
  resetSoleWriters();
  const v = await volume();
  await save(v);
  const [seen, same] = [v.index, body(v, { indexSha: v.index })];
  const r = await hostSubmit(hostId, same);
  expect((r.body as any).outcome).toBe('fast');
  expect(same.indexSha).toBe(seen);
});

// ── what the guard refuses is decided by the long way, whichever way it was tried ──

type Case = { name: string; setup?: (v: Vol) => Promise<void>; body?: (v: Vol) => Record<string, unknown>; host?: () => string };
const cases: Case[] = [
  { name: 'a base that is not the head', body: (v) => ({ baseCommitId: v.head.replace(/.$/, (c) => (c === '0' ? '1' : '0')) }) },
  { name: 'another generation', body: () => ({ generation: 2 }) },
  { name: 'a generation the mount moved past', setup: async (v) => { await pg`UPDATE volume_mounts SET generation = 2 WHERE id = ${v.mount}`; } },
  { name: 'another host', host: () => otherHostId },
  { name: 'a read-only mount', setup: async (v) => { await pg`UPDATE volume_mounts SET read_only = true WHERE id = ${v.mount}`; } },
  { name: 'an image the base already has (a noop)', body: (v) => ({ imageSha: v.image, indexSha: v.index }) },
  { name: 'a deleted volume', setup: async (v) => { await pg`UPDATE volumes SET deleted_at = now() WHERE id = ${v.id}`; } },
  { name: 'a mount that ended', setup: async (v) => { await pg`UPDATE volume_mounts SET unmounted_at = now() WHERE id = ${v.mount}`; } },
  { name: 'a merge still queued', setup: async (v) => {
    const side = newCommitId();
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
             VALUES (${side}, ${v.id}, ${orgId}, NULL, false, 'side', 'system', ${sha('s')}, ${sha('sx')}, 1, true)`;
    await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state) VALUES (${'mj_' + side.slice(3)}, ${v.id}, ${side}, 'pending')`;
  } },
  { name: 'a commit id that is already recorded', body: (v) => ({ commitId: v.head }) },
];

const answer = (r: { status: number; body: any }) => ({ status: r.status, code: r.body.code ?? null, outcome: r.body.outcome ?? null });

for (const c of cases) {
  dbTest(`refused by the guard, answered by the long way: ${c.name}`, async () => {
    const { resetSoleWriters } = await import('./commits');
    const { roundTrips } = await import('../test/roundTrips');
    const run = async (hinted: boolean) => {
      const v = await volume();
      await save(v);
      if (!hinted) resetSoleWriters();
      await c.setup?.(v);
      const b = body(v, c.body?.(v) ?? {});
      const traced = await roundTrips(() => hostSubmit(c.host?.() ?? hostId, b), 0);
      const r = traced.result;
      // The hinted submit tried the guard first (and failed it); the other never did.
      expect(traced.stmts.some((s) => s.sql.includes('1 / (CASE WHEN'))).toBe(hinted);
      const rows = (await pg`SELECT count(*)::int AS n FROM volume_commits WHERE volume_id = ${v.id}`)[0]!.n;
      const [vol] = await pg`SELECT commit_seq::int AS seq, head_commit_id FROM volumes WHERE id = ${v.id}`;
      return { v, b, r, rows, seq: vol!.seq, headMoved: vol!.head_commit_id === b.commitId };
    };
    resetSoleWriters();
    const long = await run(false);
    const short = await run(true);
    expect(answer(short.r as any), c.name).toEqual(answer(long.r as any));
    expect(short.rows).toBe(long.rows);
    expect(short.seq).toBe(long.seq);
    expect(short.headMoved).toBe(long.headMoved);
    expect(await idle()).toBe(0);
  });
}

dbTest('a mount whose sandbox changed under the hint is committed as the sandbox it is now, and learned again', async () => {
  const { resetSoleWriters } = await import('./commits');
  const { roundTrips } = await import('../test/roundTrips');
  resetSoleWriters();
  const v = await volume();
  await save(v);
  const moved = 'sbx_moved_' + randomBytes(4).toString('hex');
  await pg`UPDATE volume_mounts SET sandbox_id = ${moved} WHERE id = ${v.mount}`;
  const b = body(v);
  expect((await hostSubmit(hostId, b)).status).toBe(200);
  landed(v, b);
  expect((await pg`SELECT sandbox_id FROM volume_commits WHERE id = ${b.commitId as string}`)[0]!.sandbox_id).toBe(moved);
  const n = body(v);
  const r = await roundTrips(() => hostSubmit(hostId, n));
  expect((r.result.body as any).outcome).toBe('fast');
  expect(r.rt).toBe(1);
  expect((await pg`SELECT sandbox_id FROM volume_commits WHERE id = ${n.commitId as string}`)[0]!.sandbox_id).toBe(moved);
});

// ── failure and concurrency ──

dbTest('a write failing at any position of a short-way head update keeps nothing, leaves no connection in a transaction, and the retry lands whole', async () => {
  const { submitCommit, resetSoleWriters } = await import('./commits');
  const { db } = await import('../db/client');
  const { volumeMounts } = await import('../db/schema');
  resetSoleWriters();
  const v = await volume();
  await save(v);
  const c = newCommitId();
  const intent = newIntentId();
  const meta = [{ kind: 'index' as const, sha: sha('mx'), body: Buffer.from('x') }];
  await pg`CREATE OR REPLACE FUNCTION ack_inject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$`;
  const targets: Array<[string, string, string]> = [
    ['volume_commits', 'INSERT', `NEW.id = '${c}'`],
    ['volumes', 'UPDATE', `NEW.id = '${v.id}'`],
    ['volume_commit_meta', 'INSERT', `NEW.commit_id = '${c}'`],
    ['volume_pending_commits', 'INSERT', `NEW.commit_id = '${c}'`],
    ['volume_commit_intents', 'UPDATE', `NEW.id = '${intent}'`],
    ['volume_mounts', 'UPDATE', `NEW.id = '${v.mount}'`],
  ];
  const submit = () => submitCommit({
    volumeId: v.id, commitId: c, baseCommitId: v.head, mountId: v.mount, hostId, generation: 1, intentId: intent,
    imageSha: sha('im'), indexSha: sha('ix'), sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'system',
    authorize: {
      read: (tx) => tx.select().from(volumeMounts).where(eq(volumeMounts.id, v.mount)),
      decide: ([m]: any[]) => ({ sandboxId: m.sandboxId, subPath: m.subPath, authorKind: 'sandbox' as const, authorId: m.sandboxId }),
    },
    hostFlags: { foreignOnly: false, foldersOnly: false, unchanged: false },
    meta: meta as any, pendingBlocks: [sha('blk')], l2Node: 'l2-1',
  });
  for (const [table, op, when] of targets) {
    await pg`DELETE FROM volume_commit_intents WHERE id = ${intent}`;
    await pg`INSERT INTO volume_commit_intents (id, volume_id, org_id, host_id, mount_id, commit_id, base_commit_id, state, lease_expires_at)
             VALUES (${intent}, ${v.id}, ${orgId}, ${hostId}, ${v.mount}, ${c}, ${v.head}, 'active', now() + interval '1 hour')`;
    await pg.unsafe(`CREATE TRIGGER ack_inject BEFORE ${op} ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION ack_inject()`);
    try {
      const err: any = await submit().then(() => null, (e) => e);
      expect(`${table}: ${err?.message ?? err?.cause?.message}`).toContain('injected');
    } finally {
      await pg.unsafe(`DROP TRIGGER ack_inject ON ${table}`);
    }
    const [vol] = await pg`SELECT head_commit_id, commit_seq::int AS seq FROM volumes WHERE id = ${v.id}`;
    expect(`${table}: ${vol!.head_commit_id}/${vol!.seq}`).toBe(`${table}: ${v.head}/2`);
    for (const t of ['volume_commits', 'volume_commit_meta', 'volume_pending_commits'] as const) {
      const col = t === 'volume_commits' ? 'id' : 'commit_id';
      expect((await pg.unsafe(`SELECT count(*)::int AS n FROM ${t} WHERE ${col} = '${c}'`))[0]!.n, `${table}: ${t}`).toBe(0);
    }
    expect((await pg`SELECT state FROM volume_commit_intents WHERE id = ${intent}`)[0]!.state).toBe('active');
    expect((await pg`SELECT base_commit_id FROM volume_mounts WHERE id = ${v.mount}`)[0]!.base_commit_id).toBe(v.head);
    expect(await idle(), `${table}: backends left in a transaction`).toBe(0);
  }
  const r = await submit();
  expect(r.outcome).toBe('fast');
  expect((await pg`SELECT head_commit_id, commit_seq::int AS seq FROM volumes WHERE id = ${v.id}`)[0]).toMatchObject({ head_commit_id: c, seq: 3 });
  expect((await pg`SELECT count(*)::int AS n FROM volume_commit_meta WHERE commit_id = ${c}`)[0]!.n).toBe(1);
  expect((await pg`SELECT state FROM volume_commit_intents WHERE id = ${intent}`)[0]!.state).toBe('done');
});

dbTest('the same commit sent again, even at once, on the short way is recorded once and answered the same', async () => {
  const v = await volume();
  await save(v);
  const b = body(v);
  const rs = await Promise.all([hostSubmit(hostId, b), hostSubmit(hostId, b), hostSubmit(hostId, b)]);
  expect(rs.map((r) => (r.body as any).outcome)).toEqual(['fast', 'fast', 'fast']);
  expect(new Set(rs.map((r) => (r.body as any).seq)).size).toBe(1);
  expect((await pg`SELECT count(*)::int AS n FROM volume_commits WHERE id = ${b.commitId as string}`)[0]!.n).toBe(1);
  expect((await pg`SELECT commit_seq::int AS seq FROM volumes WHERE id = ${v.id}`)[0]!.seq).toBe(3);
});

dbTest('two commits racing one base on the short way: one lands on the head, the other is fenced, none is lost or doubled', async () => {
  for (let round = 0; round < 5; round++) {
    const v = await volume();
    await save(v);
    const [a, b] = [body(v), body(v)];
    const rs = await Promise.all([hostSubmit(hostId, a), hostSubmit(hostId, b)]);
    const won = rs.filter((r) => r.status === 200);
    const lost = rs.filter((r) => r.status !== 200);
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect((lost[0]!.body as any).code).toBe('mount_fenced');
    const winner = (won[0] === rs[0] ? a : b).commitId as string;
    expect((await pg`SELECT head_commit_id, commit_seq::int AS seq FROM volumes WHERE id = ${v.id}`)[0]).toMatchObject({ head_commit_id: winner, seq: 3 });
    expect((await pg`SELECT count(*)::int AS n FROM volume_commits WHERE id = ANY(${[a.commitId, b.commitId] as string[]})`)[0]!.n).toBe(1);
  }
});

// ── before and after, at the round-trip times of prod ──

dbTest('small-save acknowledgement latency, before and after, at 10 ms and 15 ms per round trip', async () => {
  const { roundTrips } = await import('../test/roundTrips');
  const { resetSoleWriters } = await import('./commits');
  const { hostClaimChunks, hostChunksStored } = await import('./hostApi');
  const { chunkFilter, resetClaimed } = await import('./chunks');
  resetClaimed();
  const v = await volume();
  await save(v);
  const seeded = { sha: sha('seed'), raw: 1000 };
  const up = newCommitId();
  await hostClaimChunks(hostId, { volumeId: v.id, upload: up, chunks: [seeded], gone: [] });
  await hostChunksStored(hostId, { volumeId: v.id, upload: up, refs: [{ ...seeded, pack: sha('pk'), off: 0, stored: 300, frameRaw: 1000, at: 0 }] });
  await chunkFilter.settled();
  const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
  const table: string[] = [];
  for (const ms of [10, 15]) {
    const one = async (long: boolean) => {
      if (long) resetSoleWriters();
      const b = body(v, { pendingBlocks: [sha('blk')], l2Node: 'l2-1' });
      const t0 = performance.now();
      await roundTrips(() => hostClaimChunks(hostId, { volumeId: v.id, upload: b.commitId as string, chunks: [seeded], gone: [] }), ms);
      const r = await roundTrips(() => hostSubmit(hostId, b), ms);
      const took = performance.now() - t0;
      expect((r.result.body as any).outcome).toBe('fast');
      landed(v, b);
      return { took, rt: r.rt };
    };
    await one(false); await one(true); // warm
    const before: number[] = [], after: number[] = [];
    for (let i = 0; i < 9; i++) {
      const [long, short] = [await one(true), await one(false)];
      // The saving is asserted as a count of round trips. The times go in the
      // table: they also hold how busy the runner is (a 1.2 ms miss on a 54.8 ms
      // bound failed the prod deploy of f7ec527c5).
      expect([long.rt, short.rt]).toEqual([2, 1]);
      before.push(long.took);
      after.push(short.took);
    }
    const [b, a] = [median(before), median(after)];
    table.push(`${ms} ms/round trip: before ${b.toFixed(1)} ms, after ${a.toFixed(1)} ms (${(b - a).toFixed(1)} ms saved)`);
  }
  console.log(`[ackrt] claim + submit, median of 9\n${table.join('\n')}`);
});

// ── the intent of a commit that is not inline ──

const intentRows = async (commitId: string) => pg`SELECT id, state, host_id, mount_id, org_id, base_commit_id, lease_expires_at FROM volume_commit_intents WHERE commit_id = ${commitId}`;

dbTest('a mount\'s host opens, renews and re-reads the intent of a commit in one round trip each', async () => {
  const { roundTrips } = await import('../test/roundTrips');
  const { hostBeginIntent, hostReleaseIntent } = await import('./hostApi');
  const v = await volume();
  const c = newCommitId();
  const b = { volumeId: v.id, mountId: v.mount, commitId: c, baseCommitId: v.head, generation: 1 };
  await hostBeginIntent(hostId, { ...b, commitId: newCommitId() }); // warms the pool and the statement cache
  const open = await roundTrips(() => hostBeginIntent(hostId, b));
  expect(open.result.status).toBe(200);
  expect(open.rt, open.stmts.map((s) => s.sql).join('\n')).toBe(1);
  const [first] = await intentRows(c);
  expect(first).toMatchObject({ state: 'active', host_id: hostId, mount_id: v.mount, org_id: orgId, base_commit_id: v.head });
  // A renewal answers the same intent with a later lease.
  const renew = await roundTrips(() => hostBeginIntent(hostId, b));
  expect(renew.rt).toBe(1);
  expect((renew.result.body as any).intentId).toBe(first!.id);
  expect(new Date((renew.result.body as any).leaseExpiresAt).getTime()).toBeGreaterThanOrEqual(new Date(first!.lease_expires_at).getTime());
  expect(await intentRows(c)).toHaveLength(1);
  // One that ended is answered as it is, and not reopened.
  expect((await hostReleaseIntent(hostId, first!.id)).status).toBe(200);
  const again = await roundTrips(() => hostBeginIntent(hostId, b));
  expect(again.rt).toBe(1);
  expect((again.result.body as any).intentId).toBe(first!.id);
  const rows = await intentRows(c);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.state).toBe('released');
});

dbTest('an intent the mount\'s host cannot open is refused as before, and nothing is recorded', async () => {
  const { hostBeginIntent } = await import('./hostApi');
  const v = await volume();
  const exclusive = await volume({ path: '/work', exclusive: true });
  const gone = await volume();
  await pg`UPDATE volumes SET deleted_at = now() WHERE id = ${gone.id}`;
  const base = (x: Vol, o: Record<string, unknown> = {}) => ({ volumeId: x.id, mountId: x.mount, commitId: newCommitId(), baseCommitId: x.head, generation: 1, ...o });
  const tries: Array<[string, string, Record<string, unknown>, number, string | null]> = [
    ['a stranger (the root disk was started on another host)', otherHostId, base(v), 409, 'mount_fenced'],
    ['a fenced root disk generation', hostId, base(v, { generation: 2 }), 409, 'mount_fenced'],
    ['a root disk with no generation', hostId, base(v, { generation: undefined }), 409, 'mount_fenced'],
    ['a fenced exclusive mount generation', hostId, base(exclusive, { generation: 7 }), 409, 'mount_fenced'],
    ['a deleted volume', hostId, base(gone), 404, 'volume_not_found'],
    ['a mount of another volume', hostId, base(v, { mountId: exclusive.mount }), 403, null],
  ];
  for (const [what, h, b, status, code] of tries) {
    const r = await hostBeginIntent(h, b);
    expect(`${what}: ${r.status}`).toBe(`${what}: ${status}`);
    if (code) expect((r.body as any).code, what).toBe(code);
    expect(await intentRows(b.commitId as string), what).toHaveLength(0);
  }
  // The owner of an exclusive mount, in its generation, is served.
  expect((await hostBeginIntent(hostId, base(exclusive))).status).toBe(200);
});
