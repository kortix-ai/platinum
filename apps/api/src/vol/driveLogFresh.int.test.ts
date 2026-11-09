// The drive change log's one-round-trip append (driveLog.ts appendFresh) and
// its fan-out with the rows inline (fanOutFresh), against a real schema: the
// same decisions as the full path, fenced and refused the same way, one dense
// order beside other writers, and a receiver's volume.logapply that carries
// exactly what its log read would serve.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { K, setConfig } from '../config';
import { newCommitId, newMountId, newVolumeId } from './paths';
import { newReplicaId } from './nodeReplicas';
import { VOL_V_DRIVE_LOG_INLINE, VOL_V_DRIVE_LOG_SUBDIR } from './meta';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

const pg = intPg();
const FP = 'f'.repeat(64);
const sha = (c: string) => c.repeat(64).slice(0, 64);
const b64 = (s: string) => Buffer.from(s).toString('base64');
let orgId = '', hostA = '', hostB = '', hostC = '', templateId = '';
const volIds: string[] = [];
const sandboxIds: string[] = [];
const FLAGS = [K.VOL_NODE_SHARE, K.VOL_NODE_SHARE_XNODE] as const;
let flagsBefore: Array<{ key: string; value: unknown }> = [];

let n = 0;
const ULIDS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const vid = () => {
  let x = Date.now() * 1000 + (++n);
  let s = '';
  for (let i = 0; i < 26; i++) { s = ULIDS[x % 32] + s; x = Math.floor(x / 32); }
  return s;
};

beforeAll(async () => {
  if (!DB_READY) return;
  flagsBefore = await pg`SELECT key, value FROM app_config WHERE key IN ${pg(FLAGS as unknown as string[])}` as any;
  for (const k of FLAGS) await setConfig(k, true, 'driveLogFresh.int');
  orgId = await makeOrg(pg);
  hostA = await makeHost(pg, { state: 'ready' });
  hostB = await makeHost(pg, { state: 'ready' });
  hostC = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = ${VOL_V_DRIVE_LOG_INLINE}, vol_config_fingerprint = ${FP} WHERE id IN (${hostA}, ${hostB})`;
  await pg`UPDATE hosts SET vol_v = ${VOL_V_DRIVE_LOG_SUBDIR}, vol_config_fingerprint = ${FP} WHERE id = ${hostC}`;
  templateId = await makeTemplate(pg);
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  const hostIds = [hostA, hostB, hostC];
  await pg`DELETE FROM volume_drive_log WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volume_mounts WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volume_node_replicas WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volume_merge_jobs WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volume_commits WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volume_billing_intervals WHERE resource_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volumes WHERE id IN ${pg(volIds)}`;
  await pg`DELETE FROM host_commands WHERE host_id IN ${pg(hostIds)}`;
  if (sandboxIds.length) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${pg(sandboxIds)}`;
    await pg`DELETE FROM sandboxes WHERE id IN ${pg(sandboxIds)}`;
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id IN ${pg(hostIds)}`;
  await cleanupOrg(pg, orgId);
  await pg`DELETE FROM app_config WHERE key IN ${pg(FLAGS as unknown as string[])}`;
  for (const r of flagsBefore) await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${r.key}, ${pg.json(r.value as any)}, 'driveLogFresh.int')`;
  await pg.end();
}, 30_000);

async function volume(): Promise<string> {
  const id = newVolumeId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, sync_mode)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 'drive')`;
  volIds.push(id);
  return id;
}
/** A mounted drive mount of a running sandbox on `host`. */
async function mount(vol: string, host: string, subPath = '', readOnly = false): Promise<string> {
  const sid = await makeSandbox(pg, { orgId, templateId, hostId: host }, { state: 'running' });
  sandboxIds.push(sid);
  const id = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, generation, state)
           VALUES (${id}, ${vol}, ${orgId}, ${sid}, ${host}, '/data', ${subPath}, ${readOnly}, 1, 'mounted')`;
  return id;
}
async function commit(vol: string, salt: string) {
  const id = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, kind, author_kind, image_sha, index_sha, size_bytes)
           VALUES (${id}, ${vol}, ${orgId}, 'side', 'sandbox', ${sha(salt)}, ${sha(salt + '1')}, 1)`;
  return { commitId: id, imageSha: sha(salt), indexSha: sha(salt + '1'), sizeBytes: 1 };
}
const unrecorded = (salt: string) => ({ commitId: newCommitId(), imageSha: sha(salt), indexSha: sha(salt + '1'), sizeBytes: 1 });
const inline = (path: string, body: string, baseVid = '') =>
  ({ path, op: 'put', vid: vid(), baseVid, size: Buffer.byteLength(body), inline: true, data: b64(body), mode: 0o100644, uid: 0, gid: 0, mtimeNs: '7' });
const rows = (vol: string) => pg`SELECT seq::int, op_id, path, op, vid, base_vid, contested, mount_id, src_path, commit_sub_path, inline_data
                                   FROM volume_drive_log WHERE volume_id = ${vol} ORDER BY seq`;
const oneTrips = async () => (await import('./driveLog')).appendStats.oneTrip;

dbTest('one round trip decides exactly what the full path does, and only when nothing could race', async () => {
  const { hostAppendDriveLog, forgetMountFacts } = await import('./driveLog');
  // Twin volumes take the same appends: X remembers its mounts (one round
  // trip when it can), Y forgets them before each (always the full path).
  const twin = async () => {
    const v = await volume();
    return { v, w: { a: await mount(v, hostA), s: await mount(v, hostA, 'sub'), b: await mount(v, hostB) } };
  };
  const X = await twin();
  const Y = await twin();
  const mine = {
    a: { dirs: ['a', 'a/b', 'sub'], files: ['a/b/c', 'a/d', 'sub/x', 'top'] },
    s: { dirs: ['k'], files: ['k/f', 'g'] }, // under sub/
    b: { dirs: ['e', 'sub'], files: ['e/f', 'sub/y', 'top'] },
  };
  let seed = 11;
  const rnd = (k: number) => { let t = (seed += 0x6d2b79f5); t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) % k; };
  const newest = async (vol: string, p: string) =>
    (await pg`SELECT vid FROM volume_drive_log WHERE volume_id = ${vol} AND NOT contested AND path = ${p} ORDER BY seq DESC LIMIT 1`)[0]?.vid ?? '';
  const vids: string[] = [];
  const before = await oneTrips();
  let full = 0;
  let prev: { w: 'a' | 's' | 'b'; entries: any[]; rec: boolean; salt: string } | null = null;
  for (let step = 0; step < 150; step++) {
    let w: 'a' | 's' | 'b', entries: any[], rec: boolean, salt: string;
    if (prev && rnd(6) === 0) {
      // Sent again (a lost answer), or the same commit's later append that
      // names its inline entries again beside the rest.
      ({ w, entries, rec, salt } = prev);
      if (rnd(2) === 0) entries = [...entries, inline(`${w}late${step}`, 'late')];
    } else {
      w = (['a', 'a', 's', 'b'] as const)[rnd(4)];
      rec = rnd(3) !== 0;
      salt = `s${step}`;
      entries = [];
      for (let k = 1 + rnd(3); k > 0; k--) {
        const kind = ['put', 'put', 'putref', 'mkdir', 'del', 'rmdir', 'mv'][rnd(7)];
        const from = rnd(8) === 0 ? mine[w === 'b' ? 'a' : 'b'] : mine[w];
        const set = kind === 'mkdir' || kind === 'rmdir' ? from.dirs : from.files;
        const p = set[rnd(set.length)];
        const abs = w === 's' ? `sub/${p}` : p;
        const pick = rnd(10);
        const base = pick < 6 ? await newest(X.v, abs) : pick < 8 || !vids.length ? '' : vids[rnd(vids.length)];
        const v = vid();
        vids.push(v);
        if (kind === 'put') entries.push({ ...inline(p, `${w}${step}`, base), vid: v });
        else if (kind === 'putref') entries.push({ path: p, op: 'put', vid: v, baseVid: base, size: 9 });
        else if (kind === 'mkdir') entries.push({ path: p, op: 'mkdir', vid: v, baseVid: base, size: 0, inline: true, mode: 0o40755, uid: 0, gid: 0, mtimeNs: '1' });
        else if (kind === 'mv') {
          const src = set[rnd(set.length)];
          if (src === p) continue;
          entries.push({ path: p, op: 'mv', vid: v, baseVid: base, srcPath: src, srcBaseVid: await newest(X.v, w === 's' ? `sub/${src}` : src), size: 3 });
        } else entries.push({ path: p, op: kind, vid: '', baseVid: base || vids[0] || v, size: 0 });
      }
      if (!entries.length) continue;
    }
    prev = { w, entries, rec, salt };
    const send = async (t: typeof X) => {
      const c = rec ? (await pg`SELECT id FROM volume_commits WHERE volume_id = ${t.v} AND image_sha = ${sha(salt)}`)[0]?.id : null;
      const cm = rec ? (c ? { commitId: c, imageSha: sha(salt), indexSha: sha(salt + '1'), sizeBytes: 1 } : await commit(t.v, salt)) : { ...unrecorded(salt), commitId: `vc_${t === X ? 'x' : 'y'}${salt}` };
      if (t === Y) forgetMountFacts(t.w[w]);
      return hostAppendDriveLog(w === 'b' ? hostB : hostA, t.w[w], { generation: 1, commit: cm, entries });
    };
    const k0 = await oneTrips();
    const rx = await send(X);
    const k1 = await oneTrips();
    const ry = await send(Y);
    expect(await oneTrips()).toBe(k1); // Y never takes it
    if (k1 === k0) full++;
    expect([rx.status, rx.body]).toEqual([ry.status, ry.body]);
  }
  const role = (t: typeof X, m: string) => Object.entries(t.w).find(([, id]) => id === m)?.[0] ?? m;
  const all = async (t: typeof X) => (await rows(t.v)).map((r: any) =>
    [r.seq, r.op_id.slice(r.op_id.indexOf(':')), r.path, r.op, r.vid, r.base_vid, r.contested, role(t, r.mount_id), r.src_path, r.commit_sub_path, r.inline_data ? Buffer.from(r.inline_data).toString() : null]);
  expect(await all(X)).toEqual(await all(Y));
  const fast = (await oneTrips()) - before;
  expect(fast).toBeGreaterThan(15);
  expect(full).toBeGreaterThan(20);
}, 120_000);

dbTest('one round trip is fenced and refused like the full path, and writes nothing then', async () => {
  const { hostAppendDriveLog } = await import('./driveLog');
  const v = await volume();
  const m = await mount(v, hostA);
  const append = (host: string, gen: number, cm: any, entries: any[] = [inline('f', 'x')]) => hostAppendDriveLog(host, m, { generation: gen, commit: cm, entries });
  expect((await append(hostA, 1, unrecorded('w'))).status).toBe(200); // the mount is remembered now
  const base = (await rows(v)).length;
  const before = await oneTrips();
  await pg`UPDATE volume_mounts SET generation = 3 WHERE id = ${m}`;
  expect((await append(hostA, 2, unrecorded('g'))).body.code).toBe('mount_fenced');
  expect((await append(hostB, 3, unrecorded('h'))).status).toBe(403);
  const other = await volume();
  const elsewhere = await commit(other, 'o');
  expect((await append(hostA, 3, elsewhere)).body.code).toBe('commit_unknown');
  const mine = await commit(v, 'm');
  expect((await append(hostA, 3, { ...mine, indexSha: sha('z') })).body.code).toBe('commit_mismatch');
  expect((await append(hostA, 3, unrecorded('u'), [{ path: 'big', op: 'put', vid: vid(), baseVid: '', size: 9 }])).body.code).toBe('commit_unknown');
  await pg`UPDATE hosts SET vol_v = 4 WHERE id = ${hostA}`;
  try {
    expect((await append(hostA, 3, unrecorded('o'))).body).toEqual({ enabled: false });
  } finally {
    await pg`UPDATE hosts SET vol_v = ${VOL_V_DRIVE_LOG_INLINE} WHERE id = ${hostA}`;
  }
  await pg`UPDATE volumes SET sync_mode = 'manual' WHERE id = ${v}`;
  try {
    expect((await append(hostA, 3, unrecorded('d'))).body.code).toBe('not_drive_writer');
  } finally {
    await pg`UPDATE volumes SET sync_mode = 'drive' WHERE id = ${v}`;
  }
  await pg`UPDATE volume_mounts SET read_only = true WHERE id = ${m}`;
  expect((await append(hostA, 3, unrecorded('r'))).body.code).toBe('not_drive_writer');
  await pg`UPDATE volume_mounts SET read_only = false, unmounted_at = now() WHERE id = ${m}`;
  expect((await append(hostA, 3, unrecorded('e'))).body.code).toBe('mount_ended');
  expect((await rows(v)).length).toBe(base);
  expect(await oneTrips()).toBe(before);
  // A node replica: fenced on its epoch.
  const r = newReplicaId();
  await pg`INSERT INTO volume_node_replicas (id, volume_id, org_id, host_id, epoch, state) VALUES (${r}, ${v}, ${orgId}, ${hostA}, 2, 'open')`;
  const rep = (epoch: number, salt: string) => hostAppendDriveLog(hostA, r, { generation: epoch, commit: unrecorded(salt), entries: [inline(`r${salt}`, salt)] });
  expect((await rep(2, 'r1')).status).toBe(200);
  const k = await oneTrips();
  expect((await rep(2, 'r2')).status).toBe(200);
  expect(await oneTrips()).toBe(k + 1);
  expect((await rep(1, 'r3')).body.code).toBe('mount_fenced');
  await pg`UPDATE volume_node_replicas SET closed_at = now(), state = 'closed' WHERE id = ${r}`;
  expect((await rep(2, 'r4')).body.code).toBe('mount_ended');
  expect(await oneTrips()).toBe(k + 1);
  expect((await rows(v)).length).toBe(base + 2);
}, 30_000);

dbTest('one round trip beside full-path appends and stream hand-overs: one dense order, each entry once, each writer in its own order', async () => {
  const { hostAppendDriveLog, forgetMountFacts } = await import('./driveLog');
  const v = await volume();
  const ma = await mount(v, hostA);
  const mb = await mount(v, hostB);
  const warm = async (m: string, host: string) => expect((await hostAppendDriveLog(host, m, { generation: 1, commit: unrecorded('w' + m), entries: [inline(`w/${m}`, 'w')] })).status).toBe(200);
  await warm(ma, hostA);
  await warm(mb, hostB);
  const jobs: Promise<unknown>[] = [];
  const order = new Map<string, number[]>();
  for (let i = 0; i < 20; i++) {
    for (const [m, host] of [[ma, hostA], [mb, hostB]] as const) {
      const cm = unrecorded(`${m}${i}`);
      const body = { generation: 1, commit: cm, entries: [inline(`${m}/f${i % 5}`, `${i}`), inline(`${m}/g${i}`, `${i}`)] };
      if (i % 4 === 3) forgetMountFacts(m);
      // Sent twice at once (a retry racing the first), one of them maybe the full path.
      jobs.push(hostAppendDriveLog(host, m, body).then((r) => { expect(r.status).toBe(200); order.set(`${m}:${i}`, r.body.seqs as number[]); }),
        hostAppendDriveLog(host, m, body).then((r) => expect(r.status).toBe(200)));
    }
    if (i % 2 === 1) await Promise.all(jobs.splice(0));
  }
  await Promise.all(jobs);
  const rs = await rows(v);
  expect(rs.map((r: any) => r.seq)).toEqual(Array.from({ length: rs.length }, (_, i) => i + 1));
  expect(rs.length).toBe(2 + 20 * 2 * 2);
  expect(new Set(rs.map((r: any) => r.op_id)).size).toBe(rs.length);
  expect(rs.every((r: any) => !r.contested)).toBe(true);
  for (const [key, seqs] of order) {
    const [m] = key.split(':');
    for (const s of seqs) expect(rs.find((r: any) => r.seq === s)?.mount_id).toBe(m);
  }
}, 60_000);

dbTest('the fan-out carries the rows to a receiver at VOL_V_DRIVE_LOG_INLINE exactly as its read would serve them; older hosts read; the hand-over mark moves with the rows', async () => {
  const { hostAppendDriveLog, hostReadDriveLog } = await import('./driveLog');
  const v = await volume();
  const w = await mount(v, hostA);
  const rb = await mount(v, hostB); // at VOL_V_DRIVE_LOG_INLINE: inline
  const rc = await mount(v, hostC); // vol_v 7: a plain command
  const rep = newReplicaId();
  await pg`INSERT INTO volume_node_replicas (id, volume_id, org_id, host_id, epoch, state) VALUES (${rep}, ${v}, ${orgId}, ${hostB}, 1, 'open')`;
  const cmds = async () => {
    const end = Date.now() + 5000;
    for (;;) {
      const cs = await pg`SELECT id, host_id, status, payload FROM host_commands WHERE op = 'volume.logapply' AND payload->>'mountId' IN (${rb}, ${rc}, ${rep}) ORDER BY created_at, id`;
      if (cs.length >= 3 || Date.now() > end) return cs as any[];
      await Bun.sleep(20);
    }
  };
  const marks = async () => Object.fromEntries((await pg`SELECT id, drive_log_read_seq::int AS s FROM volume_mounts WHERE id IN (${rb}, ${rc})
                                                         UNION ALL SELECT id, drive_log_read_seq::int FROM volume_node_replicas WHERE id = ${rep}`).map((x: any) => [x.id, x.s]));
  const send = (salt: string, entries: any[]) => hostAppendDriveLog(hostA, w, { generation: 1, commit: unrecorded(salt), entries });
  expect((await send('1', [inline('x/a', 'one')])).status).toBe(200); // remembered
  await cmds();
  await pg`DELETE FROM host_commands WHERE payload->>'mountId' IN (${rb}, ${rc}, ${rep})`;
  const k = await oneTrips();
  const r = await send('2', [inline('x/b', 'two'), { path: 'x/a', op: 'del', vid: '', baseVid: 'V', size: 0 }]);
  expect([r.status, await oneTrips()]).toEqual([200, k + 1]);
  const cs = await cmds();
  // The rows went out in the commands: those receivers' marks moved with
  // them, as a read's would; the plain command's receiver reads first.
  await pg`DELETE FROM host_commands WHERE id IN ${pg(cs.map((c) => c.id))}`;
  expect(await marks()).toEqual({ [rb]: 3, [rc]: null, [rep]: 3 });
  const by = (m: string) => cs.find((c) => c.payload.mountId === m)!.payload;
  for (const m of [rb, rep]) {
    const p = by(m);
    expect([p.prev, p.last, p.from]).toEqual([1, 3, 2]);
    const read = await hostReadDriveLog(hostB, m, { after: String(p.prev) });
    expect(p.entries).toEqual(read.body.entries); // created_at included: the same clock
  }
  expect(by(rc).entries).toBeUndefined();
  expect(by(rc).from).toBe(2);
  expect(await marks()).toEqual({ [rb]: 3, [rep]: 3, [rc]: null });
}, 30_000);

dbTest('per receiver type, the rows a command carries are exactly the page a log read after its prev serves that receiver', async () => {
  const { hostAppendDriveLog, hostReadDriveLog } = await import('./driveLog');
  const v = await volume();
  const whole = await mount(v, hostA);
  const sub = await mount(v, hostA, 'sub');
  const rw = await mount(v, hostB);
  const ro = await mount(v, hostB, '', true);
  const old = await mount(v, hostC); // below VOL_V_DRIVE_LOG_INLINE
  const rep = newReplicaId();
  await pg`INSERT INTO volume_node_replicas (id, volume_id, org_id, host_id, epoch, state) VALUES (${rep}, ${v}, ${orgId}, ${hostB}, 1, 'open')`;
  const receivers = { rw, ro, rep, old };
  // The commands of the append whose first row is `from` (a warm-up's
  // full-path fan-out may land late, with its own from).
  const cmds = async (from: number) => {
    const end = Date.now() + 5000;
    for (;;) {
      const cs = await pg`SELECT payload FROM host_commands WHERE op = 'volume.logapply' AND payload->>'mountId' IN ${pg(Object.values(receivers))}
                           AND (payload->>'from')::int = ${from}` as any[];
      if (cs.length >= 4 || Date.now() > end) return cs.map((c) => c.payload);
      await Bun.sleep(20);
    }
  };
  const clear = () => pg`DELETE FROM host_commands WHERE op = 'volume.logapply' AND payload->>'mountId' IN ${pg(Object.values(receivers))}`;
  // Warm both writers (remembered, so their next appends take one round trip),
  // and let their fan-outs land before they are cleared.
  for (const [m, salt] of [[whole, 'w0'], [sub, 's0']] as const) {
    const r = await hostAppendDriveLog(hostA, m, { generation: 1, commit: unrecorded(salt), entries: [inline(`${salt}/warm`, 'w')] });
    expect(r.status).toBe(200);
    await cmds((r.body.seqs as number[])[0]);
    await clear();
  }
  const appends: Array<[string, any]> = [
    // A whole-volume writer: puts with bytes, a put by reference to its commit, a folder, a removal, a move.
    [whole, { generation: 1, commit: await commit(v, 'c1'), entries: [
      inline('a/x', 'one'), { path: 'a/ref', op: 'put', vid: vid(), baseVid: '', size: 9 },
      { path: 'a/d', op: 'mkdir', vid: vid(), baseVid: '', size: 0, inline: true, mode: 0o40755, uid: 1, gid: 2, mtimeNs: '9' },
      { path: 'a/gone', op: 'del', vid: '', baseVid: 'V0', size: 0 },
      { path: 'a/to', op: 'mv', vid: vid(), baseVid: '', srcPath: 'a/from', srcBaseVid: 'V1', size: 3 },
    ] }],
    // A sub_path writer: its paths under its subdir, its commit rooted there.
    [sub, { generation: 1, commit: await commit(v, 'c2'), entries: [inline('k/f', 'sub one'), { path: 'k/r', op: 'put', vid: vid(), baseVid: '', size: 4 }] }],
  ];
  for (const [w, body] of appends) {
    const k = await oneTrips();
    const r = await hostAppendDriveLog(hostA, w, body);
    expect([r.status, await oneTrips()]).toEqual([200, k + 1]);
    const cs = await cmds((r.body.seqs as number[])[0]);
    await clear();
    const by = (m: string) => cs.find((c) => c.mountId === m)!;
    expect(by(old).entries).toBeUndefined();
    for (const name of ['rw', 'ro', 'rep'] as const) {
      const p = by(receivers[name]);
      expect([name, p.last]).toEqual([name, r.body.last]);
      const read = await hostReadDriveLog(hostB, receivers[name], { after: String(p.prev) });
      expect([name, read.body.last, read.body.more]).toEqual([name, p.last, false]);
      expect([name, p.entries]).toEqual([name, read.body.entries]);
    }
  }
  // The sub_path writer's rows name its subdir, as a read serves them.
  const subRows = (await pg`SELECT path, commit_sub_path FROM volume_drive_log WHERE volume_id = ${v} AND mount_id = ${sub} ORDER BY seq`) as any[];
  expect(subRows.map((x) => [x.path, x.commit_sub_path])).toEqual([['sub/s0/warm', 'sub'], ['sub/k/f', 'sub'], ['sub/k/r', 'sub']]);
}, 30_000);

dbTest('a copy the carried rows gave a receiver is one its commit may remove: the mark covers the rows, and an empty read after them', async () => {
  const { hostAppendDriveLog, hostReadDriveLog } = await import('./driveLog');
  const { givenOf, givenRemovedCopies } = await import('./commits');
  const { db } = await import('../db/client');
  const out: Record<string, unknown> = {};
  for (const mode of ['carried', 'plain'] as const) {
    const v = await volume();
    const a = await mount(v, hostA);
    const c = await mount(v, mode === 'carried' ? hostB : hostC); // hostC is below VOL_V_DRIVE_LOG_INLINE
    const mine = async () => pg`SELECT payload FROM host_commands WHERE op = 'volume.logapply' AND payload->>'mountId' = ${c} ORDER BY created_at, id` as Promise<any[]>;
    const wait = async (k: number) => { const end = Date.now() + 5000; while ((await mine()).length < k && Date.now() < end) await Bun.sleep(20); };
    // A warm-up append (a's next one takes one round trip), read by the receiver: mark 1.
    expect((await hostAppendDriveLog(hostA, a, { generation: 1, commit: unrecorded('w' + mode), entries: [inline('warm', 'w')] })).status).toBe(200);
    await wait(1);
    await hostReadDriveLog(mode === 'carried' ? hostB : hostC, c, { after: '0' });
    await pg`DELETE FROM host_commands WHERE payload->>'mountId' = ${c}`;
    const put = inline('task.json', 'job');
    const r = await hostAppendDriveLog(hostA, a, { generation: 1, commit: await commit(v, 'c' + mode), entries: [put] });
    expect(r.status).toBe(200);
    await wait(1);
    const [cmd] = await mine();
    expect([mode, Array.isArray(cmd.payload.entries)]).toEqual([mode, mode === 'carried']);
    if (mode === 'carried') {
      // The host applies the carried rows, then reads after them: empty.
      const page = await hostReadDriveLog(hostB, c, { after: String(cmd.payload.last) });
      expect([page.body.entries, page.body.last]).toEqual([[], cmd.payload.last]);
    } else {
      await hostReadDriveLog(hostC, c, { after: String(cmd.payload.from - 1) });
    }
    const [m] = await pg`SELECT drive_log_read_seq::int AS mark FROM volume_mounts WHERE id = ${c}`;
    expect([mode, m.mark]).toEqual([mode, (r.body.seqs as number[])[0]]);
    // The guest consumes task.json and removes it: its next commit names the removed copy.
    const res = await db.transaction(async (tx: any) =>
      givenRemovedCopies(tx, v, c, await givenOf(tx, v, c, 1), [{ path: 'task.json', vid: put.vid }]));
    out[mode] = res.dropped ? 'dropped' : 'kept';
  }
  expect(out).toEqual({ carried: 'kept', plain: 'kept' });
}, 30_000);

dbTest('a command that sat pending while another writer\'s full-path append skipped it: the run\'s read after the carried rows finds that append', async () => {
  const { hostAppendDriveLog, hostReadDriveLog, forgetMountFacts } = await import('./driveLog');
  const v = await volume();
  const a = await mount(v, hostA);
  const b = await mount(v, hostA);
  const c = await mount(v, hostB);
  const mine = async () => pg`SELECT id, status, payload FROM host_commands WHERE op = 'volume.logapply' AND payload->>'mountId' = ${c} ORDER BY created_at, id` as Promise<any[]>;
  const wait = async (n: number) => { const end = Date.now() + 5000; while ((await mine()).length < n && Date.now() < end) await Bun.sleep(20); };
  expect((await hostAppendDriveLog(hostA, a, { generation: 1, commit: unrecorded('a0'), entries: [inline('a/0', '0')] })).status).toBe(200);
  await wait(1);
  await pg`DELETE FROM host_commands WHERE payload->>'mountId' = ${c}`;
  // a's one-round-trip append: c gets a command carrying seq 2.
  expect((await hostAppendDriveLog(hostA, a, { generation: 1, commit: unrecorded('a1'), entries: [inline('a/1', '1')] })).status).toBe(200);
  await wait(1);
  const [cmd] = await mine();
  expect([cmd.payload.prev, cmd.payload.last]).toEqual([1, 2]);
  // b's first append on a cold control plane (the full path) writes seq 3, finds c's command pending, and queues nothing.
  forgetMountFacts(b);
  expect((await hostAppendDriveLog(hostA, b, { generation: 1, commit: unrecorded('b1'), entries: [inline('b/1', '1')] })).body.seqs).toEqual([3]);
  await Bun.sleep(300);
  expect((await mine()).map((x) => x.id)).toEqual([cmd.id]);
  // c's run, as the host runs it: the carried rows, then a read after them.
  let cursor = cmd.payload.prev;
  const applied: number[] = cmd.payload.entries.map((e: any) => e.seq);
  cursor = cmd.payload.last;
  const page = await hostReadDriveLog(hostB, c, { after: String(cursor) });
  applied.push(...(page.body.entries as any[]).map((e) => e.seq));
  expect([applied, page.body.last]).toEqual([[2, 3], 3]);
  // A claimed command (the receiver's run going on) does not suppress the
  // next one, but that one carries no rows: the run reads them, with every
  // other append's meanwhile, in one page.
  await pg`UPDATE host_commands SET status = 'in_progress' WHERE id = ${cmd.id}`;
  expect((await hostAppendDriveLog(hostA, a, { generation: 1, commit: unrecorded('a2'), entries: [inline('a/2', '2')] })).status).toBe(200);
  await wait(2);
  expect((await mine()).map((x) => [x.status, x.payload.prev, x.payload.last, x.payload.from])).toEqual([['in_progress', 1, 2, 2], ['pending', undefined, undefined, 4]]);
  // Once it is done, the next append's command carries its rows again.
  await pg`UPDATE host_commands SET status = 'done' WHERE id = ${cmd.id}`;
  await pg`DELETE FROM host_commands WHERE payload->>'mountId' = ${c} AND status = 'pending'`;
  expect((await hostAppendDriveLog(hostA, a, { generation: 1, commit: unrecorded('a3'), entries: [inline('a/3', '3')] })).status).toBe(200);
  await wait(2);
  expect((await mine()).map((x) => [x.status, x.payload.prev, x.payload.last])).toEqual([['done', 1, 2], ['pending', 4, 5]]);
}, 30_000);

dbTest('the carried rows over all of an append\'s commands stay under the total: past it, receivers get plain commands', async () => {
  const { fanOutFresh, LOG_APPLY_INLINE_TOTAL_MAX } = await import('./driveLog');
  const v = await volume();
  const w = await mount(v, hostA);
  const rs = [await mount(v, hostB), await mount(v, hostB), await mount(v, hostB)];
  const big = Array.from({ length: 1 }, () => ({ seq: 1, path: 'big', data: 'x'.repeat(Math.ceil(LOG_APPLY_INLINE_TOTAL_MAX / 2.5)) }));
  await fanOutFresh(v, orgId, w, 1, 1, big);
  const cs = await pg`SELECT payload ? 'entries' AS inl FROM host_commands WHERE op = 'volume.logapply' AND payload->>'mountId' IN ${pg(rs)}`;
  expect(cs.map((c: any) => c.inl).sort()).toEqual([false, true, true]);
}, 30_000);

dbTest('a late append of a commit head already holds is not carried to a receiver whose sync applied that head', async () => {
  const { fanOutFresh } = await import('./driveLog');
  const { newMergeJobId } = await import('./paths');
  const v = await volume();
  const w = await mount(v, hostA);
  const synced = await mount(v, hostB); // mounted at the head that took the commit
  const handed = await mount(v, hostB); // mounted earlier, but a head read handed it that head
  const behind = await mount(v, hostB); // its syncs have not reached that head
  const commit = async (seq: number | null) => {
    const id = newCommitId();
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, kind, author_kind, image_sha, index_sha, size_bytes, seq, on_head)
             VALUES (${id}, ${v}, ${orgId}, ${seq === null ? 'side' : 'merge'}, 'sandbox', ${'i' + id}, ${'x' + id}, 1, ${seq}, ${seq !== null})`;
    return id;
  };
  const h1 = await commit(1);
  const side = await commit(null);
  const h2 = await commit(2);
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state, result_commit_id) VALUES (${newMergeJobId()}, ${v}, ${side}, 'done', ${h2})`;
  await pg`UPDATE volume_mounts SET mounted_commit_id = ${h2} WHERE id = ${synced}`;
  await pg`UPDATE volume_mounts SET mounted_commit_id = ${h1}, synced_head_seq = 2 WHERE id = ${handed}`;
  await pg`UPDATE volume_mounts SET mounted_commit_id = ${h1} WHERE id IN (${behind}, ${w})`;
  const carried = async () => Object.fromEntries((await pg`SELECT payload->>'mountId' AS m, payload ? 'entries' AS inl FROM host_commands
    WHERE op = 'volume.logapply' AND payload->>'mountId' IN ${pg([synced, handed, behind])}`).map((r: any) => [r.m, r.inl]));
  // The merged commit's rows, appended late: only the receiver behind it gets them carried.
  await fanOutFresh(v, orgId, w, 1, 1, [{ seq: 1, path: 'f', op: 'put' }], side);
  expect(await carried()).toEqual({ [synced]: false, [handed]: false, [behind]: true });
  // A commit still on its way to head goes to everyone, as before.
  await pg`DELETE FROM host_commands WHERE payload->>'mountId' IN ${pg([synced, handed, behind])}`;
  const queued = await commit(null);
  await fanOutFresh(v, orgId, w, 2, 2, [{ seq: 2, path: 'g', op: 'put' }], queued);
  expect(await carried()).toEqual({ [synced]: true, [handed]: true, [behind]: true });
}, 30_000);

dbTest('the guarded statement runs behind the lock: a row another writer commits while it waits races it', async () => {
  const { hostAppendDriveLog } = await import('./driveLog');
  for (let i = 0; i < 4; i++) {
    const v = await volume();
    const a = await mount(v, hostA);
    const b = await mount(v, hostB);
    expect((await hostAppendDriveLog(hostA, a, { generation: 1, commit: unrecorded(`w${i}`), entries: [inline('warm', 'w')] })).status).toBe(200);
    const k = await oneTrips();
    let p: Promise<any> | undefined;
    await pg.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`vol_drive_log:${v}`}))`;
      p = hostAppendDriveLog(hostA, a, { generation: 1, commit: unrecorded(`l${i}`), entries: [inline('f', 'mine')] });
      await Bun.sleep(300);
      await tx`INSERT INTO volume_drive_log (volume_id, seq, op_id, path, op, commit_id, image_sha, index_sha, vid, mount_id)
               VALUES (${v}, 50, ${'race' + i}, 'f', 'put', 'cx', 'i', 'x', ${vid()}, ${b})`;
    });
    const r = await p!;
    expect([r.status, r.body.seqs, await oneTrips()]).toEqual([200, [51], k]);
    expect((await rows(v)).find((x: any) => x.seq === 51)?.contested).toBe(true);
  }
}, 60_000);

dbTest('a parent folder another writer made with an empty version is gone: a file beneath it races, both ways', async () => {
  const { hostAppendDriveLog, forgetMountFacts } = await import('./driveLog');
  const out: any[] = [];
  for (const forget of [false, true]) {
    const v = await volume();
    const a = await mount(v, hostA);
    const b = await mount(v, hostB);
    expect((await hostAppendDriveLog(hostA, a, { generation: 1, commit: unrecorded('w'), entries: [inline('warm', 'w')] })).status).toBe(200);
    expect((await hostAppendDriveLog(hostB, b, { generation: 1, commit: unrecorded('m'),
      entries: [{ path: 'a', op: 'mkdir', vid: '', baseVid: '', size: 0, inline: true, mode: 0o40755, uid: 0, gid: 0, mtimeNs: '1' }] })).status).toBe(200);
    if (forget) forgetMountFacts(a);
    const k = await oneTrips();
    expect((await hostAppendDriveLog(hostA, a, { generation: 1, commit: unrecorded('p'), entries: [inline('a/b', 'x')] })).status).toBe(200);
    expect(await oneTrips()).toBe(k);
    out.push((await rows(v)).map((r: any) => [r.seq, r.path, r.contested]));
  }
  expect(out[0]).toEqual(out[1]);
  expect(out[0][2]).toEqual([3, 'a/b', true]);
}, 30_000);
