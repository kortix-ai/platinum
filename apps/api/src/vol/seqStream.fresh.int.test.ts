// The sequencer stream's one-round-trip hand-over (seqStream.ts
// sequenceFresh) where it could go wrong: its statement must run behind the
// volume's lock and inside its transaction (a refused BEGIN runs nothing),
// and decide exactly what the full path decides when other writers' commit
// appends (mkdir, mv, del, rmdir, a folder version '') sit at its paths and
// parent folders, or race it.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { url as dbUrl } from '../db/client';
import { cleanupOrg, makeHost, makeOrg, makeTemplate } from '../test/factories';
import { K, setConfig } from '../config';
import { newCommitId, newVolumeId } from './paths';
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
  for (const k of FLAGS) await setConfig(k, true, 'seqStream.fresh.int');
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
  for (const r of flagsBefore) await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${r.key}, ${pg.json(r.value as any)}, 'seqStream.fresh.int')`;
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

let cseq = 1000;
const commitAs = async (host: string, mount: string, entries: any[]) => {
  const { hostAppendDriveLog } = await import('./driveLog');
  const cid = newCommitId();
  if (entries.some((e) => e.op === 'mv')) {
    const [{ volume_id }] = await pg`SELECT volume_id FROM volume_node_replicas WHERE id = ${mount}`;
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
             VALUES (${cid}, ${volume_id}, ${ORG}, ${++cseq}, false, 'fast', 'system', ${sha('c')}, ${sha('d')}, 1, true)`;
  }
  const r = await hostAppendDriveLog(host, mount, { generation: 1, commit: { commitId: cid, imageSha: sha('c'), indexSha: sha('d'), sizeBytes: 1 }, entries });
  if (r.status !== 200) throw new Error(JSON.stringify(r));
  return r;
};
const imk = (path: string, v: string) => ({ path, op: 'mkdir', vid: v, baseVid: '', size: 0, inline: true, mode: 0o40755, uid: 0, gid: 0, mtimeNs: '1' });
const iput = (path: string, v: string, baseVid = '') => ({ path, op: 'put', vid: v, baseVid, size: 1, inline: true, data: b64('c'), mode: 0o100644, uid: 0, gid: 0, mtimeNs: '1' });
const shape = (rs: any[], v: any) => rs.map((r: any) => [r.seq, r.path, r.op, r.contested, r.mount_id === v.ra ? 'a' : 'b']);

// Runs `scenario` on twin volumes: X with the pump's hint, Y without.
async function twin(scenario: (v: any, hint: any) => Promise<any[]>) {
  const X = await volume();
  const Y = await volume();
  const rx = await scenario(X, { volumeId: X.id, orgId: ORG });
  const ry = await scenario(Y, undefined);
  return { X, Y, rx, ry, lx: shape(await rows(X.id), X), ly: shape(await rows(Y.id), Y) };
}

dbTest('the guarded statement runs behind the lock: a row committed while it waits is seen, and races it', async () => {
  const { sequenceStream } = await import('./seqStream');
  for (let i = 0; i < 6; i++) {
    const { id, ra, rb } = await volume();
    let p: any;
    await pg.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`vol_drive_log:${id}`}))`;
      p = sequenceStream(hostA, { replicaId: ra, epoch: 1, boot: 'wo', ops: [put(1, 'w', 'x')] }, [], { volumeId: id, orgId: ORG });
      await Bun.sleep(300);
      await tx`INSERT INTO volume_drive_log (volume_id, seq, op_id, path, op, commit_id, image_sha, index_sha, vid, mount_id)
               VALUES (${id}, 50, ${'probe' + i}, 'w', 'put', 'cx', 'i', 'x', ${vid()}, ${rb})`;
    });
    const r = await p;
    const rs = await rows(id);
    expect(r.oneTrip).toBeUndefined();
    expect(r.acks[0].contested).toBe(true);
  }
}, 60_000);

dbTest('a parent folder another writer made with an empty version is gone: a file beneath it races', async () => {
  const { sequenceStream } = await import('./seqStream');
  const t = await twin(async (v, hint) => {
    await commitAs(hostB, v.rb, [imk('a', '')]);
    return [await sequenceStream(hostA, { replicaId: v.ra, epoch: 1, boot: 'p1', ops: [put(1, 'a/b', 'x')] }, [], hint)];
  });
  expect(t.rx[0].acks).toEqual(t.ry[0].acks);
});

dbTest('a parent folder another writer moved away, then made again', async () => {
  const { sequenceStream } = await import('./seqStream');
  const t = await twin(async (v, hint) => {
    const out: any[] = [];
    const d1 = vid();
    await commitAs(hostB, v.rb, [imk('a', d1)]);
    await commitAs(hostB, v.rb, [{ path: 'z', op: 'mv', srcPath: 'a', srcBaseVid: d1, vid: vid(), baseVid: '', size: 0 }]);
    out.push(await sequenceStream(hostA, { replicaId: v.ra, epoch: 1, boot: 'p2', ops: [put(1, 'a/b', 'x')] }, [], hint));
    await commitAs(hostB, v.rb, [imk('a', vid())]);
    out.push(await sequenceStream(hostA, { replicaId: v.ra, epoch: 1, boot: 'p2', ops: [put(2, 'a/c', 'y')] }, [], hint));
    return out;
  });
  expect(t.rx.map((r) => r.acks)).toEqual(t.ry.map((r) => r.acks));
  expect(t.lx).toEqual(t.ly);
});

dbTest('another writer\'s rename over a path the writer streamed', async () => {
  const { sequenceStream } = await import('./seqStream');
  const t = await twin(async (v, hint) => {
    const out: any[] = [];
    const p1 = put(1, 'p', 'one');
    out.push(await sequenceStream(hostA, { replicaId: v.ra, epoch: 1, boot: 'p3', ops: [p1] }, [], hint));
    const q = vid();
    await commitAs(hostB, v.rb, [iput('q', q)]);
    await commitAs(hostB, v.rb, [{ path: 'p', op: 'mv', srcPath: 'q', srcBaseVid: q, vid: vid(), baseVid: p1.vid, size: 1 }]);
    out.push(await sequenceStream(hostA, { replicaId: v.ra, epoch: 1, boot: 'p3', ops: [put(2, 'p', 'two', p1.vid)] }, [], hint));
    out.push(await sequenceStream(hostA, { replicaId: v.ra, epoch: 1, boot: 'p3', ops: [put(3, 'q', 'three', '')] }, [], hint));
    return out;
  });
  expect(t.rx.map((r) => r.acks)).toEqual(t.ry.map((r) => r.acks));
  expect(t.lx).toEqual(t.ly);
});

dbTest('an rmdir racing another writer\'s create beneath it: at most one is served', async () => {
  const { sequenceStream } = await import('./seqStream');
  let bad = 0;
  for (let i = 0; i < 40; i++) {
    const v = await volume();
    const d = put(1, 'x', 'x'); // warm
    const mk = { clientSeq: 2, path: 'd', op: 'mkdir', vid: vid(), baseVid: '', size: 0, mode: 0o40755, uid: 0, gid: 0, mtimeNs: '1' };
    await sequenceStream(hostA, { replicaId: v.ra, epoch: 1, boot: 'p4', ops: [d, mk] }, [], { volumeId: v.id, orgId: ORG });
    const rm = { clientSeq: 3, path: 'd', op: 'rmdir', baseVid: mk.vid };
    const viaStream = i % 2 === 0;
    await Promise.all([
      sequenceStream(hostA, { replicaId: v.ra, epoch: 1, boot: 'p4', ops: [rm] }, [], { volumeId: v.id, orgId: ORG }),
      viaStream ? sequenceStream(hostB, { replicaId: v.rb, epoch: 1, boot: 'p4b', ops: [put(1, 'd/f', 'f')] }, [], { volumeId: v.id, orgId: ORG })
                : commitAs(hostB, v.rb, [iput('d/f', vid())]),
    ]);
    const rs = await rows(v.id);
    const rmRow = rs.find((x: any) => x.op === 'rmdir');
    const fRow = rs.find((x: any) => x.path === 'd/f');
    if (!rmRow || !fRow) throw new Error(`rows missing: ${JSON.stringify(rs)}`);
    if (!rmRow.contested && !fRow.contested) bad++;
  }
  expect(bad).toBe(0);
}, 120_000);

dbTest('random hand-overs beside another writer\'s commit appends (mkdir, put, mv, del, rmdir; files where folders were): the same acks and rows as the full path', async () => {
  const { sequenceStream } = await import('./seqStream');
  const { hostAppendDriveLog } = await import('./driveLog');
  for (const seed0 of [1, 2, 3, 4, 5]) {
    const X = await volume();
    const Y = await volume();
    let seed = seed0 * 7919;
    const rnd = (k: number) => { let t = (seed += 0x6d2b79f5); t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) % k; };
    const dirs = ['a', 'a/b', 's', 'a/b/c'];
    const files = ['a/x', 'a/b/y', 's/z', 'a', 's', 'a/b/c/w', 'q'];
    const newest = async (vol: string, p: string) =>
      (await pg`SELECT CASE WHEN op IN ('del','rmdir') OR (op = 'mv' AND src_path = ${p}) THEN '' ELSE vid END AS v FROM volume_drive_log WHERE volume_id = ${vol} AND NOT contested AND (path = ${p} OR src_path = ${p}) ORDER BY seq DESC LIMIT 1`)[0]?.v ?? '';
    let cs = 0, fast = 0, full = 0;
    for (let step = 0; step < 120; step++) {
      if (rnd(3) === 0) {
        const entries: any[] = [];
        for (let k = 1 + rnd(2); k > 0; k--) {
          const kind = ['mkdir', 'put', 'mv', 'del', 'rmdir'][rnd(5)];
          const set = kind === 'mkdir' || kind === 'rmdir' ? dirs : files;
          const p = set[rnd(set.length)];
          const base = rnd(4) ? await newest(X.id, p) : '';
          if (kind === 'mkdir') entries.push(imk(p, vid()));
          else if (kind === 'put') entries.push(iput(p, vid(), base));
          else if (kind === 'mv') { const src = files[rnd(files.length)]; if (src === p) continue; entries.push({ path: p, op: 'mv', srcPath: src, srcBaseVid: (await newest(X.id, src)) || vid(), vid: vid(), baseVid: base, size: 1 }); }
          else entries.push({ path: p, op: kind, vid: '', baseVid: base, size: 0 });
        }
        if (!entries.length || new Set(entries.map((e) => e.path)).size !== entries.length) continue;
        const cid = newCommitId();
        for (const v of [X, Y]) {
          await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
                   VALUES (${cid + (v === Y ? 'y' : '')}, ${v.id}, ${ORG}, ${++cseq}, false, 'fast', 'system', ${sha('c')}, ${sha('d')}, 1, true)`;
          const r = await hostAppendDriveLog(hostB, v.rb, { generation: 1, commit: { commitId: cid + (v === Y ? 'y' : ''), imageSha: sha('c'), indexSha: sha('d'), sizeBytes: 1 }, entries: structuredClone(entries) });
          if (r.status !== 200) throw new Error(JSON.stringify(r));
        }
      } else {
        const ops: any[] = [];
        for (let k = 1 + rnd(3); k > 0; k--) {
          const kind = ['put', 'put', 'mkdir', 'del', 'rmdir'][rnd(5)];
          const set = kind === 'mkdir' || kind === 'rmdir' ? dirs : files;
          const p = set[rnd(set.length)];
          const base = rnd(5) ? await newest(X.id, p) : '';
          const v = vid();
          ops.push(kind === 'put' ? put(++cs, p, `s${step}`, base, v)
            : kind === 'mkdir' ? { clientSeq: ++cs, path: p, op: 'mkdir', vid: v, baseVid: base, size: 0, mode: 0o40755, uid: 0, gid: 0, mtimeNs: '1' }
            : { clientSeq: ++cs, path: p, op: kind, baseVid: base, ...(base ? {} : { baseUnknown: true }) });
        }
        const rx = await sequenceStream(hostA, { replicaId: X.ra, epoch: 1, boot: 'r', ops }, [{ id: X.rb, volumeId: X.id, epoch: 1 }], { volumeId: X.id, orgId: ORG });
        const ry = await sequenceStream(hostA, { replicaId: Y.ra, epoch: 1, boot: 'r', ops }, [{ id: Y.rb, volumeId: Y.id, epoch: 1 }]);
        if (rx.kind !== 'ok' || ry.kind !== 'ok') throw new Error(JSON.stringify([rx, ry]));
        rx.oneTrip ? fast++ : full++;
        expect(rx.acks).toEqual(ry.acks);
      }
    }
    const sx = shape(await rows(X.id), X), sy = shape(await rows(Y.id), Y);
    expect(sx).toEqual(sy);
  }
}, 300_000);

dbTest('a refused BEGIN: nothing behind it commits on its own, the op is in the log once, and the receiver is pushed it', async () => {
  const proc = Bun.spawn({
    cmd: [process.execPath, `${import.meta.dir}/../test/seqRefusedBeginProbe.ts`],
    env: { ...process.env, REAL_URL: dbUrl },
    stdout: 'pipe', stderr: 'pipe',
  });
  const out = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  expect(await proc.exited).toBe(0);
  const line = out.trim().split('\n').filter((l) => l.startsWith('{')).pop();
  if (!line) throw new Error(`probe printed nothing: ${err.slice(-2000)}`);
  const r = JSON.parse(line);
  expect(r.refused).toBe(1);
  expect(r.rows).toEqual([[1, 'warm'], [2, 'x']]);
  expect(r.pushed).toEqual([1, 2]);
}, 60_000);
