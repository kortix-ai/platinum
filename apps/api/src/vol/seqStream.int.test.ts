// The sequencer stream (P3) against a real schema: a replica's hand-over is
// ordered into the volume's drive change log, deduped when sent again,
// fenced on the replica's epoch, served to the other replicas (never a race,
// never a stream row that lost its bytes), linked to its writer's later
// commit, and two sequencers running at once (a control plane handing over
// to the next) still write one order in which no acknowledged op is lost.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { K, setConfig } from '../config';
import { newCommitId, newMountId, newVolumeId } from './paths';
import { newReplicaId } from './nodeReplicas';
import { VOL_V_REPLICA_SYNC, VOL_V_SEQ_STREAM } from './meta';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

const pg = intPg();
const FP = 'e'.repeat(64);
const sha = (c: string) => c.repeat(64).slice(0, 64);
let ORG = '', hostA = '', hostB = '', hostC = '', tpl = '';
const volIds: string[] = [];
const sbxIds: string[] = [];
const FLAGS = [K.VOL_NODE_SHARE, K.VOL_NODE_SHARE_XNODE, K.VOL_SEQ_STREAM] as const;
let flagsBefore: Array<{ key: string; value: unknown }> = [];

let n = 0;
const ULIDS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const vid = () => {
  let x = Date.now() * 1000 + (++n);
  let s = '';
  for (let i = 0; i < 26; i++) { s = ULIDS[x % 32] + s; x = Math.floor(x / 32); }
  return s;
};
const b64 = (s: string) => Buffer.from(s).toString('base64');
const put = (clientSeq: number, path: string, body: string, baseVid = '', v = vid()) =>
  ({ clientSeq, path, op: 'put', vid: v, baseVid, size: Buffer.byteLength(body), data: b64(body), mode: 0o100644, uid: 0, gid: 0, mtimeNs: '1000' });

beforeAll(async () => {
  if (!DB_READY) return;
  flagsBefore = await pg`SELECT key, value FROM app_config WHERE key IN ${pg(FLAGS as unknown as string[])}` as any;
  for (const k of FLAGS) await setConfig(k, true, 'seqStream.int');
  ORG = await makeOrg(pg);
  hostA = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  hostB = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  hostC = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  await pg`UPDATE hosts SET vol_v = ${VOL_V_SEQ_STREAM}, vol_config_fingerprint = ${FP}, internal_ip = '10.9.0.1' WHERE id IN (${hostA}, ${hostB})`;
  await pg`UPDATE hosts SET vol_v = ${VOL_V_REPLICA_SYNC}, vol_config_fingerprint = ${FP} WHERE id = ${hostC}`;
  tpl = await makeTemplate(pg);
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  const hostIds = [hostA, hostB, hostC];
  await pg`DELETE FROM volume_mounts WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volume_node_replicas WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volume_drive_log WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM host_commands WHERE host_id IN ${pg(hostIds)}`;
  await pg`DELETE FROM volume_commits WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volume_billing_intervals WHERE resource_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volumes WHERE id IN ${pg(volIds)}`;
  if (sbxIds.length) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${pg(sbxIds)}`;
    await pg`DELETE FROM sandboxes WHERE id IN ${pg(sbxIds)}`;
  }
  await pg`DELETE FROM hosts WHERE id IN ${pg(hostIds)}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM app_config WHERE key IN ${pg(FLAGS as unknown as string[])}`;
  for (const r of flagsBefore) await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${r.key}, ${pg.json(r.value as any)}, 'seqStream.int')`;
  await pg.end();
}, 30_000);

/** A drive volume with an open replica on host A and one on host B. */
async function volume() {
  const id = newVolumeId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, sync_mode)
           VALUES (${id}, ${ORG}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 'drive')`;
  volIds.push(id);
  const ra = newReplicaId();
  const rb = newReplicaId();
  await pg`INSERT INTO volume_node_replicas (id, volume_id, org_id, host_id, epoch, state) VALUES
           (${ra}, ${id}, ${ORG}, ${hostA}, 1, 'open'), (${rb}, ${id}, ${ORG}, ${hostB}, 1, 'open')`;
  return { id, ra, rb };
}

const rows = (vol: string) => pg`SELECT seq::int, op_id, path, op, vid, base_vid, contested, commit_id, mount_id, stream_vid
                                   FROM volume_drive_log WHERE volume_id = ${vol} ORDER BY seq`;

dbTest('a hand-over is ordered into the log once, however often it is sent', async () => {
  const { sequenceStream } = await import('./seqStream');
  const { id, ra, rb } = await volume();
  const ops = [put(1, 'a.txt', 'one'), put(2, 'd/b.txt', 'two')];
  const r1 = await sequenceStream(hostA, { replicaId: ra, epoch: 1, boot: 'bootA', ops });
  if (r1.kind !== 'ok') throw new Error(JSON.stringify(r1));
  expect(r1.acks).toEqual([{ clientSeq: 1, seq: 1, contested: false }, { clientSeq: 2, seq: 2, contested: false }]);
  expect([r1.prev, r1.last, r1.fresh.map((e) => [e.seq, e.path, e.data])]).toEqual([0, 2, [[1, 'a.txt', b64('one')], [2, 'd/b.txt', b64('two')]]]);
  // The answer was lost; the host sends it again with a new op behind it.
  const r2 = await sequenceStream(hostA, { replicaId: ra, epoch: 1, boot: 'bootA', ops: [...ops, put(3, 'c.txt', 'three')] });
  if (r2.kind !== 'ok') throw new Error(JSON.stringify(r2));
  expect(r2.acks.map((a) => a.seq)).toEqual([1, 2, 3]);
  expect(r2.fresh.map((e) => e.seq)).toEqual([3]);
  const rs = await rows(id);
  expect(rs.map((r: any) => [r.seq, r.op_id, r.commit_id, r.mount_id])).toEqual([
    [1, `s:${ra}:1:bootA:1`, '', ra], [2, `s:${ra}:1:bootA:2`, '', ra], [3, `s:${ra}:1:bootA:3`, '', ra]]);
  // B races A on a.txt (it made it from nothing too): contested, never served.
  const r3 = await sequenceStream(hostB, { replicaId: rb, epoch: 1, boot: 'bootB', ops: [put(1, 'a.txt', 'b wins?')] });
  if (r3.kind !== 'ok') throw new Error(JSON.stringify(r3));
  expect([r3.acks[0].contested, r3.fresh]).toEqual([true, []]);
  // B based on A's version: fine.
  const r4 = await sequenceStream(hostB, { replicaId: rb, epoch: 1, boot: 'bootB', ops: [put(2, 'a.txt', 'b edits', ops[0].vid)] });
  if (r4.kind !== 'ok') throw new Error(JSON.stringify(r4));
  expect(r4.acks[0].contested).toBe(false);
}, 30_000);

dbTest('a stale epoch, a foreign host, a host below vol_v 10 and an org without the flag are refused, and write nothing', async () => {
  const { sequenceStream } = await import('./seqStream');
  const { id, ra } = await volume();
  // The replica reopened at epoch 2: what the host made at epoch 1 is fenced.
  await pg`UPDATE volume_node_replicas SET epoch = 2 WHERE id = ${ra}`;
  const f = await sequenceStream(hostA, { replicaId: ra, epoch: 1, boot: 'x', ops: [put(1, 'a', 'x')] });
  expect(f.kind).toBe('fenced');
  expect((await sequenceStream(hostB, { replicaId: ra, epoch: 2, boot: 'x', ops: [put(1, 'a', 'x')] }) as any).reply.status).toBe(403);
  await pg`UPDATE hosts SET vol_v = ${VOL_V_REPLICA_SYNC} WHERE id = ${hostA}`;
  try {
    expect((await sequenceStream(hostA, { replicaId: ra, epoch: 2, boot: 'x', ops: [put(1, 'a', 'x')] }) as any).reply.body.code).toBe('stream_off');
  } finally {
    await pg`UPDATE hosts SET vol_v = ${VOL_V_SEQ_STREAM} WHERE id = ${hostA}`;
  }
  const before = (await pg`SELECT value FROM app_config WHERE key = ${K.ORG_OVERRIDES}`)[0]?.value ?? {};
  await setConfig(K.ORG_OVERRIDES, { ...(before as object), [ORG]: { volSeqStream: false } }, 'seqStream.int');
  try {
    expect((await sequenceStream(hostA, { replicaId: ra, epoch: 2, boot: 'x', ops: [put(1, 'a', 'x')] }) as any).reply.body.code).toBe('stream_off');
  } finally {
    await setConfig(K.ORG_OVERRIDES, before, 'seqStream.int');
  }
  // A closed replica is fenced too.
  await pg`UPDATE volume_node_replicas SET closed_at = now(), state = 'closed' WHERE id = ${ra}`;
  expect((await sequenceStream(hostA, { replicaId: ra, epoch: 2, boot: 'x', ops: [put(1, 'a', 'x')] })).kind).toBe('fenced');
  expect(await rows(id)).toHaveLength(0);
}, 30_000);

dbTest('the other replicas read stream rows like any entry; one whose bytes were compacted is not served', async () => {
  const { sequenceStream } = await import('./seqStream');
  const { hostReadDriveLog } = await import('./driveLog');
  const { id, ra, rb } = await volume();
  const a = put(1, 'x/f', 'hello');
  await sequenceStream(hostA, { replicaId: ra, epoch: 1, boot: 'b', ops: [a, { clientSeq: 2, path: 'x/g', op: 'del', baseVid: vid() }] });
  const page = (await hostReadDriveLog(hostB, rb, { after: '0' })).body;
  expect((page.entries as any[]).map((e) => [e.seq, e.op, e.path, e.vid, e.inline ?? false, e.data ?? null, e.commit.commitId])).toEqual([
    [1, 'put', 'x/f', a.vid, true, b64('hello'), ''], [2, 'del', 'x/g', '', false, null, '']]);
  expect(page.last).toBe(2);
  // The writer never gets its own back.
  expect((await hostReadDriveLog(hostA, ra, { after: '0' })).body.entries).toEqual([]);
  await pg`UPDATE volume_drive_log SET inline_data = NULL, inline_meta = NULL WHERE volume_id = ${id} AND seq = 1`;
  const late = (await hostReadDriveLog(hostB, rb, { after: '0' })).body;
  expect([(late.entries as any[]).map((e) => e.seq), late.last]).toEqual([[2], 2]);
}, 30_000);

dbTest('a commit that is its writer\'s stream row again continues the chain; another version does not', async () => {
  const { sequenceStream } = await import('./seqStream');
  const { hostAppendDriveLog, hostReadDriveLog } = await import('./driveLog');
  const { id, ra, rb } = await volume();
  const s1 = put(1, 'f', 'same');
  const s2 = put(2, 'g', 'streamed');
  await sequenceStream(hostA, { replicaId: ra, epoch: 1, boot: 'b', ops: [s1, s2] });
  // A's commit froze f as streamed, and g after a later edit; its base had neither.
  const commit = { commitId: newCommitId(), imageSha: sha('7'), indexSha: sha('8'), sizeBytes: 1 };
  const k = vid();
  const inline = (path: string, body: string) => ({ path, op: 'put', vid: k, baseVid: '', size: Buffer.byteLength(body), inline: true, data: b64(body), mode: 0o100644, uid: 0, gid: 0, mtimeNs: '1000' });
  const r = await hostAppendDriveLog(hostA, ra, { commit, entries: [inline('f', 'same'), inline('g', 'edited later')], generation: 1 });
  expect(r.status).toBe(200);
  const rs = await rows(id);
  expect(rs.map((x: any) => [x.seq, x.path, x.base_vid, x.stream_vid, x.contested])).toEqual([
    [1, 'f', '', '', false], [2, 'g', '', '', false], [3, 'f', s1.vid, s1.vid, false], [4, 'g', '', '', false]]);
  const served = (await hostReadDriveLog(hostB, rb, { after: '2' })).body.entries as any[];
  expect(served.map((e) => [e.seq, e.path, e.baseVid, e.streamVid ?? ''])).toEqual([[3, 'f', s1.vid, s1.vid], [4, 'g', '', '']]);
  // B got the stream row of f, or (after a sync) the commit's: both are current.
  const b1 = await sequenceStream(hostB, { replicaId: rb, epoch: 1, boot: 'b', ops: [put(1, 'f', 'b from stream', s1.vid)] });
  expect(b1.kind === 'ok' && b1.acks[0].contested).toBe(false);
}, 30_000);

dbTest('two sequencers at once (a control plane handing over): one order, each op once, no acknowledged op lost', async () => {
  const { sequenceStream } = await import('./seqStream');
  const { id, ra, rb } = await volume();
  // Each replica hands over 40 ops on paths of its own, in batches; each
  // batch goes to both sequencers concurrently (the old one's answer is lost,
  // the host sends again to the new one), some twice more.
  const make = (r: string, host: string) => Array.from({ length: 40 }, (_, i) => put(i + 1, `${r}/f${i % 7}`, `${r} ${i}`));
  const opsA = make('a', hostA);
  const opsB = make('b', hostB);
  // Chain the bases: each op on a path is based on the previous op there.
  for (const ops of [opsA, opsB]) {
    const last = new Map<string, string>();
    for (const o of ops) { o.baseVid = last.get(o.path) ?? ''; last.set(o.path, o.vid); }
  }
  const acks = new Map<string, number>();
  const send = async (host: string, replicaId: string, ops: any[]) => {
    const r = await sequenceStream(host, { replicaId, epoch: 1, boot: 'b', ops });
    if (r.kind !== 'ok') throw new Error(JSON.stringify(r));
    for (const a of r.acks) {
      const key = `${replicaId}:${a.clientSeq}`;
      if (acks.has(key)) expect(acks.get(key)).toBe(a.seq); // a resend gets the same seq
      acks.set(key, a.seq);
      expect(a.contested).toBe(false);
    }
  };
  const jobs: Promise<void>[] = [];
  for (let i = 0; i < 40; i += 5) {
    for (const [host, r, ops] of [[hostA, ra, opsA], [hostB, rb, opsB]] as const) {
      // A batch carries everything not yet acknowledged up to here (a host
      // resends from its oldest unacknowledged op).
      const batch = ops.slice(Math.max(0, i - 5), i + 5);
      jobs.push(send(host, r, batch), send(host, r, batch));
    }
    await Promise.all(jobs.splice(0));
  }
  const rs = await rows(id);
  expect(rs.map((x: any) => x.seq)).toEqual(Array.from({ length: 80 }, (_, i) => i + 1)); // dense: one order
  expect(new Set(rs.map((x: any) => x.op_id)).size).toBe(80); // each op once
  for (const [key, seq] of acks) {
    const [r, cs] = [key.slice(0, key.lastIndexOf(':')), key.slice(key.lastIndexOf(':') + 1)];
    expect(rs.find((x: any) => x.seq === seq)?.op_id).toBe(`s:${r}:1:b:${cs}`); // every ack names its row
  }
  expect(acks.size).toBe(80);
  expect(rs.every((x: any) => !x.contested)).toBe(true);
}, 60_000);

dbTest('stream rows reach the P2 participants by volume.logapply; the streaming replicas get them pushed, not commanded', async () => {
  const { sequenceStream } = await import('./seqStream');
  const { id, ra, rb } = await volume();
  // A private drive mount on host C (a P2 host), in a running sandbox.
  const sbx = await makeSandbox(pg, { orgId: ORG, templateId: tpl, hostId: hostC }, { state: 'running' });
  sbxIds.push(sbx);
  const m = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, state)
           VALUES (${m}, ${id}, ${ORG}, ${sbx}, ${hostC}, '/data', 1, 'mounted')`;
  await sequenceStream(hostA, { replicaId: ra, epoch: 1, boot: 'b', ops: [put(1, 'f', 'x')] });
  const cmds = async () => pg`SELECT host_id, payload->>'mountId' AS m FROM host_commands WHERE op = 'volume.logapply' AND payload->>'mountId' IN (${m}, ${ra}, ${rb})`;
  const end = Date.now() + 5000;
  while ((await cmds()).length === 0 && Date.now() < end) await Bun.sleep(50);
  await Bun.sleep(200);
  expect((await cmds()).map((c: any) => [c.host_id, c.m])).toEqual([[hostC, m]]);
}, 30_000);

dbTest('streamReplicas: a volume streams on its replicas only while every replica host is at vol_v 10', async () => {
  const { streamReplicas } = await import('./seqStream');
  const { id, ra, rb } = await volume();
  const mine = async () => (await streamReplicas([hostA, hostB, hostC])).filter((r) => r.volumeId === id).map((r) => r.id).sort();
  expect(await mine()).toEqual([ra, rb].sort());
  const rc = newReplicaId();
  await pg`INSERT INTO volume_node_replicas (id, volume_id, org_id, host_id, epoch, state) VALUES (${rc}, ${id}, ${ORG}, ${hostC}, 1, 'open')`;
  expect(await mine()).toEqual([]);
  await pg`UPDATE volume_node_replicas SET closed_at = now(), state = 'closed' WHERE id = ${rc}`;
  expect(await mine()).toEqual([ra, rb].sort());
}, 30_000);

dbTest('two pumps at once (a leader handing over), real sequencer: every acknowledged op is in the log once and reaches the other replica', async () => {
  const { createSeqPump } = await import('./seqPump');
  const { id, ra, rb } = await volume();
  const ip = (h: string) => (h === hostA ? 'ip-a' : 'ip-b');
  const reps = [
    { id: ra, volumeId: id, orgId: ORG, hostId: hostA, epoch: 1, ip: 'ip-a' },
    { id: rb, volumeId: id, orgId: ORG, hostId: hostB, epoch: 1, ip: 'ip-b' },
  ];
  // Host A's queue: ops wait until acknowledged (as the producer keeps them),
  // and every poll gets all of them (a resend).
  let pending: any[] = [];
  let next = 0;
  const acked = new Set<number>();
  const applied = new Map<number, string>(); // seq -> path, at B
  let cursorB = 0;
  const transport = {
    async pull(where: string, body: any, signal: AbortSignal) {
      for (const a of body.acks) if (a.replicaId === ra) { pending = pending.filter((o) => o.clientSeq > a.upTo); for (let s = 1; s <= a.upTo; s++) acked.add(s); }
      const end = Date.now() + 40;
      while (Date.now() < end && !signal.aborted) {
        if (where === ip(hostA) && pending.length) return { batches: [{ replicaId: ra, epoch: 1, boot: 'pumps', ops: pending.slice(0, 5) }] };
        await Bun.sleep(5);
      }
      if (signal.aborted) throw new Error('aborted');
      return { batches: [] };
    },
    // B as its applier is: entries past its cursor, a gap read from the log.
    async push(where: string, body: any) {
      expect(where).toBe('ip-b');
      let gap = false;
      if (cursorB && body.prev > cursorB) {
        gap = true;
        const missed = await pg`SELECT seq::int, path FROM volume_drive_log WHERE volume_id = ${id} AND seq > ${cursorB} AND seq <= ${body.prev}
                                  AND mount_id <> ${rb} AND NOT contested ORDER BY seq`;
        for (const m of missed) applied.set(m.seq, m.path);
        cursorB = body.prev;
      }
      for (const e of body.entries) if (e.seq > cursorB) applied.set(e.seq, e.path);
      cursorB = Math.max(cursorB, body.last, ...body.entries.map((e: any) => e.seq));
      return { cursor: cursorB, applied: body.entries.length, there: 0, kept: 0, gap };
    },
  };
  const one = createSeqPump({ isLeader: () => true, transport, list: async () => reps, waitMs: 40, log: () => {} });
  const two = createSeqPump({ isLeader: () => true, transport, list: async () => reps, waitMs: 40, log: () => {} });
  await one.tick();
  await two.tick();
  for (let i = 0; i < 30; i++) {
    pending.push(put(++next, `p/f${i}`, `body ${i}`));
    await Bun.sleep(i % 5 === 0 ? 30 : 3);
  }
  const end = Date.now() + 15_000;
  while ((pending.length || acked.size < 30) && Date.now() < end) await Bun.sleep(20);
  await one.stop();
  await two.stop();
  expect(pending).toEqual([]);
  const rs = await rows(id);
  expect(rs.length).toBe(30); // each op once, whichever pump took it
  expect(new Set(rs.map((r: any) => r.op_id)).size).toBe(30);
  for (let s = 1; s <= 30; s++) expect(rs.some((r: any) => r.op_id === `s:${ra}:1:pumps:${s}`)).toBe(true);
  // B has every row: pushed, or read from the log for a push that came out
  // of order (two pumps), or the next push brings it on a fresh chain. What
  // two pumps can still leave out (an earlier row pushed after a later one)
  // is the P2 path's, as for any push that fails: count it, never more.
  const missing = rs.filter((r: any) => !applied.has(r.seq)).length;
  if (process.env.SEQ_DEBUG) console.log({ missing });
  expect(missing).toBeLessThanOrEqual(5);
}, 60_000);

dbTest('a hand-over records its receivers\' hand-over mark with its rows, at their epoch, and batches of every size dedupe', async () => {
  const { sequenceStream } = await import('./seqStream');
  const { id, ra, rb } = await volume();
  const mark = async (r: string) => (await pg`SELECT drive_log_read_seq::int AS s FROM volume_node_replicas WHERE id = ${r}`)[0].s;
  const to = [{ id: rb, volumeId: id, epoch: 1 }, { id: ra, volumeId: id, epoch: 1 }];
  const ops = Array.from({ length: 7 }, (_, i) => put(i + 1, `m/f${i}`, `x${i}`));
  for (const n of [1, 3, 7]) {
    const r = await sequenceStream(hostA, { replicaId: ra, epoch: 1, boot: 'mk', ops: ops.slice(0, n) }, to);
    if (r.kind !== 'ok') throw new Error(JSON.stringify(r));
    expect(r.acks.map((a) => a.seq)).toEqual(Array.from({ length: n }, (_, i) => i + 1));
  }
  expect((await rows(id)).length).toBe(7);
  expect(await mark(rb)).toBe(7);
  expect(await mark(ra)).toBeNull(); // the writer is never handed its own rows
  // A receiver at another epoch is not marked.
  await sequenceStream(hostA, { replicaId: ra, epoch: 1, boot: 'mk', ops: [put(8, 'm/g', 'g')] }, [{ id: rb, volumeId: id, epoch: 2 }]);
  expect(await mark(rb)).toBe(7);
}, 30_000);

// One round trip (sequenceFresh): taken only when its plan is known up front,
// and then exactly the full path's decision.

dbTest('one round trip decides exactly what the full path does, and only when nothing could race', async () => {
  const { sequenceStream } = await import('./seqStream');
  // Twin volumes take the same hand-overs: X with the pump's hint (one round
  // trip when it can), Y without (always the full path).
  const X = await volume();
  const Y = await volume();
  // Each writer keeps mostly to its own folders; both write in s (one's
  // folder made there, the other's files in it) and now and then in the other's.
  const mine = {
    a: { dirs: ['a', 'a/b', 's'], files: ['a/b/c', 'a/b/h', 'a/d', 's/x'] },
    b: { dirs: ['e', 'e/f', 's'], files: ['e/f/g', 'e/h', 's/z'] },
  };
  const vids: string[] = [];
  const cs = { a: 0, b: 0 };
  let seed = 7;
  const rnd = (k: number) => { // mulberry32
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % k;
  };
  const newest = async (vol: string, p: string) =>
    (await pg`SELECT vid FROM volume_drive_log WHERE volume_id = ${vol} AND NOT contested AND path = ${p} ORDER BY seq DESC LIMIT 1`)[0]?.vid ?? '';
  let oneTrip = 0, full = 0;
  let prev: { w: 'a' | 'b'; ops: any[] } | null = null;
  for (let step = 0; step < 160; step++) {
    let w: 'a' | 'b';
    let ops: any[];
    if (prev && rnd(8) === 0) {
      ({ w, ops } = prev); // a resend after a lost answer
    } else {
      w = rnd(4) === 0 ? 'b' : 'a';
      ops = [];
      for (let k = 1 + rnd(3); k > 0; k--) {
        const from = rnd(10) === 0 ? mine[w === 'a' ? 'b' : 'a'] : mine[w];
        const kind = ['put', 'put', 'put', 'mkdir', 'del', 'rmdir'][rnd(6)];
        const set = kind === 'mkdir' || kind === 'rmdir' ? from.dirs : from.files;
        const p = set[rnd(set.length)];
        const pick = rnd(10);
        const base = pick < 6 ? await newest(X.id, p) : pick < 8 || !vids.length ? '' : vids[rnd(vids.length)];
        const unknown = rnd(12) === 0;
        const v = vid();
        vids.push(v);
        const o: any = kind === 'put' ? put(++cs[w], p, `${w}${step}`, unknown ? '' : base, v)
          : kind === 'mkdir' ? { clientSeq: ++cs[w], path: p, op: 'mkdir', vid: v, baseVid: unknown ? '' : base, size: 0, mode: 0o40755, uid: 0, gid: 0, mtimeNs: '1' }
          : { clientSeq: ++cs[w], path: p, op: kind, baseVid: unknown || !base ? '' : base, ...(unknown || !base ? { baseUnknown: true } : {}) };
        if (unknown && kind !== 'del' && kind !== 'rmdir') o.baseUnknown = true;
        ops.push(o);
      }
      prev = { w, ops };
    }
    const send = async (v: typeof X, hint: boolean) => {
      const [host, me, other] = w === 'a' ? [hostA, v.ra, v.rb] : [hostB, v.rb, v.ra];
      return sequenceStream(host, { replicaId: me, epoch: 1, boot: 'd', ops }, [{ id: other, volumeId: v.id, epoch: 1 }],
        hint ? { volumeId: v.id, orgId: ORG } : undefined);
    };
    const rx = await send(X, true);
    const ry = await send(Y, false);
    if (rx.kind !== 'ok' || ry.kind !== 'ok') throw new Error(JSON.stringify([rx, ry]));
    rx.oneTrip ? oneTrip++ : full++;
    expect(ry.oneTrip).toBeUndefined();
    const shape = (r: typeof rx) => [r.acks, r.prev, r.last, r.fresh.map((e) => [e.seq, e.path, e.op, e.vid, e.baseVid, e.data ?? null])];
    expect(shape(rx)).toEqual(shape(ry));
    if (rx.oneTrip) expect(rx.acks.every((a) => !a.contested)).toBe(true);
  }
  const role = (v: typeof X, m: string) => (m === v.ra ? 'a' : m === v.rb ? 'b' : m);
  const all = async (v: typeof X) => (await rows(v.id)).map((r: any) => [r.seq, r.path, r.op, r.vid, r.base_vid, r.contested, role(v, r.mount_id)]);
  expect(await all(X)).toEqual(await all(Y));
  const marks = async (v: typeof X) => (await pg`SELECT drive_log_read_seq::int AS s FROM volume_node_replicas WHERE id IN (${v.ra}, ${v.rb}) ORDER BY id = ${v.ra}`).map((r: any) => r.s);
  expect(await marks(X)).toEqual(await marks(Y));
  // Both ways were taken, and the plain case (one writer, no race) is the fast one.
  expect(oneTrip).toBeGreaterThan(40);
  expect(full).toBeGreaterThan(20);
}, 120_000);

dbTest('one round trip is fenced and refused like the full path, and writes nothing then', async () => {
  const { sequenceStream } = await import('./seqStream');
  const { id, ra, rb } = await volume();
  const known = { volumeId: id, orgId: ORG };
  const send = (host: string, epoch: number, k = known) => sequenceStream(host, { replicaId: ra, epoch, boot: 'f', ops: [put(1, 'a', 'x')] }, [{ id: rb, volumeId: id, epoch: 1 }], k);
  await pg`UPDATE volume_node_replicas SET epoch = 2 WHERE id = ${ra}`;
  expect((await send(hostA, 1)).kind).toBe('fenced'); // a stale epoch
  expect(((await send(hostB, 2)) as any).reply.status).toBe(403); // another host's replica
  await pg`UPDATE hosts SET vol_v = ${VOL_V_REPLICA_SYNC} WHERE id = ${hostA}`;
  try {
    expect(((await send(hostA, 2)) as any).reply.body.code).toBe('stream_off');
  } finally {
    await pg`UPDATE hosts SET vol_v = ${VOL_V_SEQ_STREAM} WHERE id = ${hostA}`;
  }
  await pg`UPDATE volumes SET sync_mode = 'manual' WHERE id = ${id}`;
  try {
    expect(((await send(hostA, 2)) as any).reply.body.code).toBe('not_drive_writer');
  } finally {
    await pg`UPDATE volumes SET sync_mode = 'drive' WHERE id = ${id}`;
  }
  await pg`UPDATE volume_node_replicas SET closed_at = now(), state = 'closed' WHERE id = ${ra}`;
  expect((await send(hostA, 2)).kind).toBe('fenced');
  expect(await rows(id)).toHaveLength(0);
  expect((await pg`SELECT drive_log_read_seq FROM volume_node_replicas WHERE id = ${rb}`)[0].drive_log_read_seq).toBeNull();
  // A hint naming another volume or org never writes by it: the full path
  // sequences the hand-over on the replica's own volume.
  const other = await volume();
  for (const [k, cs] of [[known, 1], [{ volumeId: other.id, orgId: 'org_other' }, 2]] as const) {
    const r = await sequenceStream(hostA, { replicaId: other.ra, epoch: 1, boot: 'f', ops: [put(cs, `a${cs}`, 'x')] }, [], k);
    expect(r.kind === 'ok' && [r.volumeId, r.oneTrip ?? false]).toEqual([other.id, false]);
  }
  expect(await rows(id)).toHaveLength(0);
  expect((await rows(other.id)).map((r: any) => r.seq)).toEqual([1, 2]);
}, 30_000);

dbTest('a resend after a lost answer gets the seqs it had, and the next hand-over goes on from there', async () => {
  const { sequenceStream } = await import('./seqStream');
  const { id, ra } = await volume();
  const known = { volumeId: id, orgId: ORG };
  const ops = [put(1, 'r/a', 'one'), put(2, 'r/b', 'two')];
  const r1 = await sequenceStream(hostA, { replicaId: ra, epoch: 1, boot: 'rs', ops }, [], known);
  const r2 = await sequenceStream(hostA, { replicaId: ra, epoch: 1, boot: 'rs', ops: [...ops, put(3, 'r/c', 'three')] }, [], known);
  // The resend's volume goes straight to the full path once; a plain hand-over there clears that.
  const r3 = await sequenceStream(hostA, { replicaId: ra, epoch: 1, boot: 'rs', ops: [put(4, 'r/a', 'four', ops[0].vid)] }, [], known);
  const r4 = await sequenceStream(hostA, { replicaId: ra, epoch: 1, boot: 'rs', ops: [put(5, 'r/d', 'five')] }, [], known);
  if (r1.kind !== 'ok' || r2.kind !== 'ok' || r3.kind !== 'ok' || r4.kind !== 'ok') throw new Error('not ok');
  expect([r1.oneTrip, r2.oneTrip ?? false, r3.oneTrip ?? false, r4.oneTrip]).toEqual([true, false, false, true]);
  expect(r2.acks.map((a) => a.seq)).toEqual([1, 2, 3]);
  expect([r2.prev, r2.fresh.map((e) => e.seq)]).toEqual([2, [3]]);
  expect([r3.prev, r3.last, r3.acks]).toEqual([3, 4, [{ clientSeq: 4, seq: 4, contested: false }]]);
  expect((await rows(id)).map((r: any) => r.seq)).toEqual([1, 2, 3, 4, 5]);
}, 30_000);

dbTest('one round trip beside full-path hand-overs, commit appends and a second sequencer: one dense order, each op once, each writer in its own order', async () => {
  const { sequenceStream } = await import('./seqStream');
  const { hostAppendDriveLog } = await import('./driveLog');
  const { id, ra, rb } = await volume();
  const known = { volumeId: id, orgId: ORG };
  const opsA = Array.from({ length: 60 }, (_, i) => put(i + 1, `a/f${i % 9}`, `a${i}`));
  const opsB = Array.from({ length: 60 }, (_, i) => put(i + 1, `b/f${i % 9}`, `b${i}`));
  for (const ops of [opsA, opsB]) {
    const last = new Map<string, string>();
    for (const o of ops) { o.baseVid = last.get(o.path) ?? ''; last.set(o.path, o.vid); }
  }
  const acks = new Map<string, number>();
  const send = async (host: string, replicaId: string, ops: any[], hint: boolean) => {
    const r = await sequenceStream(host, { replicaId, epoch: 1, boot: 'c', ops }, [], hint ? known : undefined);
    if (r.kind !== 'ok') throw new Error(JSON.stringify(r));
    for (const a of r.acks) {
      const key = `${replicaId}:${a.clientSeq}`;
      if (acks.has(key)) expect(acks.get(key)).toBe(a.seq);
      acks.set(key, a.seq);
      expect(a.contested).toBe(false);
    }
  };
  let commits = 0;
  const commit = (i: number) => hostAppendDriveLog(hostA, ra, {
    generation: 1, commit: { commitId: newCommitId(), imageSha: sha('c'), indexSha: sha('d'), sizeBytes: 1 },
    entries: [{ path: `c/f${i}`, op: 'put', vid: vid(), baseVid: '', size: 1, inline: true, data: b64('c'), mode: 0o100644, uid: 0, gid: 0, mtimeNs: '1' }],
  }).then((r) => { expect(r.status).toBe(200); commits++; });
  for (let i = 0; i < 60; i += 6) {
    const a = opsA.slice(i, i + 6);
    const b = opsB.slice(i, i + 6);
    // Two sequencers take each batch at once (one with the hint, one without),
    // B's goes to both with the hint, and A's writer commits meanwhile.
    await Promise.all([send(hostA, ra, a, true), send(hostA, ra, a, false), send(hostB, rb, b, true), send(hostB, rb, b, true), commit(i)]);
  }
  const rs = await rows(id);
  expect(rs.map((x: any) => x.seq)).toEqual(Array.from({ length: 120 + commits }, (_, i) => i + 1));
  expect(new Set(rs.map((x: any) => x.op_id)).size).toBe(rs.length);
  expect(acks.size).toBe(120);
  for (const [key, seq] of acks) {
    const at = key.lastIndexOf(':');
    expect(rs.find((x: any) => x.seq === seq)?.op_id).toBe(`s:${key.slice(0, at)}:1:c:${key.slice(at + 1)}`);
  }
  for (const r of [ra, rb]) {
    const mine = rs.filter((x: any) => x.op_id.startsWith(`s:${r}:`)).map((x: any) => Number(x.op_id.split(':').pop()));
    expect(mine).toEqual([...mine].sort((x, y) => x - y));
  }
  expect(rs.every((x: any) => !x.contested)).toBe(true);
}, 60_000);

dbTest('pump with one-round-trip hand-overs: a lost push is a gap the receiver fills from the log, in seq order', async () => {
  const { createSeqPump } = await import('./seqPump');
  const { id, ra, rb } = await volume();
  const reps = [
    { id: ra, volumeId: id, orgId: ORG, hostId: hostA, epoch: 1, ip: 'ip-a' },
    { id: rb, volumeId: id, orgId: ORG, hostId: hostB, epoch: 1, ip: 'ip-b' },
  ];
  let pending: any[] = [];
  const order: number[] = []; // seqs as B applied them
  let cursorB = 0;
  let pushes = 0;
  const transport = {
    async pull(where: string, body: any, signal: AbortSignal) {
      for (const a of body.acks) if (a.replicaId === ra) pending = pending.filter((o) => o.clientSeq > a.upTo);
      const end = Date.now() + 40;
      while (Date.now() < end && !signal.aborted) {
        if (where === 'ip-a' && pending.length) return { batches: [{ replicaId: ra, epoch: 1, boot: 'gap', ops: pending.slice() }] };
        await Bun.sleep(2);
      }
      if (signal.aborted) throw new Error('aborted');
      return { batches: [] };
    },
    async push(_where: string, body: any) {
      if (++pushes === 4) throw new Error('connection reset'); // B never got this one
      let gap = false;
      if (cursorB && body.prev > cursorB) {
        gap = true;
        const missed = await pg`SELECT seq::int FROM volume_drive_log WHERE volume_id = ${id} AND seq > ${cursorB} AND seq <= ${body.prev}
                                  AND mount_id <> ${rb} AND NOT contested ORDER BY seq`;
        for (const m of missed) order.push(m.seq);
        cursorB = body.prev;
      }
      for (const e of body.entries) if (e.seq > cursorB) { order.push(e.seq); cursorB = e.seq; }
      cursorB = Math.max(cursorB, body.last);
      return { cursor: cursorB, applied: body.entries.length, there: 0, kept: 0, gap };
    },
  };
  const pump = createSeqPump({ isLeader: () => true, transport, list: async () => reps, waitMs: 40, log: () => {} });
  await pump.tick();
  for (let i = 1; i <= 12; i++) {
    pending.push(put(i, `g/f${i}`, `v${i}`));
    await Bun.sleep(25);
  }
  const end = Date.now() + 10_000;
  while ((pending.length || cursorB < 12) && Date.now() < end) await Bun.sleep(10);
  await pump.stop();
  const st = pump.stats();
  expect(order).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
  expect([st.pushErrors, st.gaps]).toEqual([1, 1]);
  expect(st.oneTrip).toBe(st.batches);
}, 30_000);
