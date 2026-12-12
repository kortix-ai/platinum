// Session recordings against real Postgres (recordingCollect.ts, recordings.ts, migration 0229):
// the collector reads a guest's finished chunks out in order, seals and stores each once, deletes
// it from the guest and ends the recording when the guest does; two collectors never store a chunk
// twice; a guest that lies is bounded; an open recording of a stopped or deleted browser settles;
// reads are org-scoped; the MP4 URL serves exact bytes and ranges, and nothing for a bad, expired,
// foreign or deleted one; the retention sweep erases; and storage opens and closes its billing
// interval. The guest is a fake file tree behind the invmAgent calls; the bucket is in memory.
//
// Installs module mocks: run in its own process (scripts/test-isolated.sh does).

import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from '../test/factories';

process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);
process.env.EDGE_HMAC_SECRET ??= 'rec-int-test-' + 'x'.repeat(40);

// ── a fake guest ────────────────────────────────────────────────────────────

const guests = new Map<string, Map<string, Uint8Array>>();
const fs = (sid: string) => { if (!guests.has(sid)) guests.set(sid, new Map()); return guests.get(sid)!; };
const put = (sid: string, path: string, body: Uint8Array | string) => fs(sid).set(path, typeof body === 'string' ? Buffer.from(body) : body);
const reads: string[] = [];
const readTimeouts: number[] = [];
const slowReads = new Map<string, number>();
const fifos = new Set<string>();
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  listDir: async (sid: string, path: string) => {
    const pre = path.replace(/\/+$/, '') + '/';
    const names = new Map<string, { size: number; is_dir: boolean }>();
    for (const [p, b] of fs(sid)) {
      if (!p.startsWith(pre)) continue;
      const rest = p.slice(pre.length), slash = rest.indexOf('/');
      if (slash === -1) names.set(rest, { size: b.length, is_dir: false });
      else names.set(rest.slice(0, slash), { size: 0, is_dir: true });
    }
    if (!names.size) return { ok: false, error: 'no such directory' };
    return { ok: true, entries: [...names].map(([name, e]) => ({ name, size: e.size, mode: 0o600, is_dir: e.is_dir })) };
  },
  readFileStream: async (sid: string, path: string) => {
    const b = fs(sid).get(path);
    if (!b) throw new Error(`no such file: ${path}`);
    return { size: b.length, mode: 0o600, body: new Response(b).body!, stream: null, returned: b.length, eof: true };
  },
  // The staged read (recordingGuest.ts stageReadCmd): the recorder's file copied to root's stage.
  // A guest whose reads hang (slowReads, ms: what a FIFO did to dd), files that are FIFOs (exit 3).
  execInvm: async (sid: string, cmd: string[], timeoutMs = 30_000) => {
    if (cmd[3] !== 'recording-read') return { ok: true, exit_code: 0, stdout: '' };
    readTimeouts.push(timeoutMs);
    const slow = slowReads.get(sid);
    if (slow) { await Bun.sleep(Math.min(slow, timeoutMs)); if (slow > timeoutMs) return { ok: false, exit_code: -1, error: 'timeout' }; }
    if (fifos.has(cmd[4]!)) return { ok: true, exit_code: 3, stdout: '' };
    const b = fs(sid).get(cmd[4]!);
    if (!b) return { ok: true, exit_code: 2, stdout: '' };
    reads.push(cmd[4]!);
    const max = cmd[6] ? Number(cmd[6]) + 1 : Math.ceil(Number(/count=(\d+)/.exec(cmd[2]!)?.[1] ?? 1e9) * 65536);
    fs(sid).set(cmd[5]!, b.subarray(0, max));
    return { ok: true, exit_code: 0, stdout: '' };
  },
  deletePath: async (sid: string, path: string, recurse = false) => {
    for (const p of [...fs(sid).keys()]) if (p === path || (recurse && p.startsWith(path + '/'))) fs(sid).delete(p);
    return { ok: true };
  },
}));

const { memoryRecordingStore, setRecordingStoreForTests } = await import('./recordingStore');
const store = memoryRecordingStore('rec-int-bucket');
setRecordingStoreForTests(store);
const { collect, collectPass, settleOpen, sweepExpired, eraseRecording, billStored, verdict, RECORDING_CAPS, READ_MAX_MS } = await import('./recordingCollect');
const { listRecordings, getRecording, deleteRecording, recordingResponse, mintRecordingToken, recordingUrl } = await import('./recordings');
const { BrowserError } = await import('./service');
const { K, loadConfig, setConfig, __resetPolicyForTest } = await import('../config');

const pg = intPg();
const ORGS: string[] = [];
let tpl = '';

async function browser(orgId: string, state = 'running') {
  const sid = await makeSandbox(pg, { orgId, templateId: tpl }, { state });
  const id = `brw_rec${randomBytes(8).toString('hex')}`;
  await pg`INSERT INTO browsers (id, org_id, sandbox_id, ready_at, record) VALUES (${id}, ${orgId}, ${sid}, now(), true)`;
  return { id, orgId, sandboxId: sid };
}
const gid = () => `${Date.now()}-${randomBytes(2).toString('hex')}`;
function guestMeta(sid: string, id: string, m: { ended?: number | null; reason?: string; chunks: number; bytes: number; started?: number }) {
  const started = m.started ?? Date.now() - 10_000;
  put(sid, `/var/lib/pt-recorder/${id}/meta.json`, JSON.stringify({
    v: 1, id, at: Date.now(), started_at: started, ended_at: m.ended ?? null, end_reason: m.reason ?? null, width: 1280, height: 720, chunks: m.chunks, bytes: m.bytes, frames: 9,
  }));
}
const chunkPath = (id: string, seq: number) => `/var/lib/pt-recorder/${id}/${String(seq).padStart(6, '0')}.m4s`;
const auth = (orgId: string) => ({ orgId, userId: null, apiKeyId: 'k_test', role: 'member', scopes: ['*'] } as any);

beforeAll(async () => {
  if (!DB_READY) return;
  tpl = await makeTemplate(pg);
});
afterAll(async () => {
  if (!DB_READY) return;
  for (const org of ORGS) {
    await pg`DELETE FROM volume_billing_interval_closes WHERE interval_id IN (SELECT id FROM volume_billing_intervals WHERE org_id = ${org})`;
    await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
    await pg`DELETE FROM browser_recording_chunks WHERE recording_id IN (SELECT id FROM browser_recordings WHERE org_id = ${org})`;
    await pg`DELETE FROM browser_recordings WHERE org_id = ${org}`;
    await pg`DELETE FROM browsers WHERE org_id = ${org}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  setRecordingStoreForTests(undefined);
});
async function org() { const o = await makeOrg(pg); ORGS.push(o); return o; }

dbTest('chunks are read out in order, sealed, stored once and deleted from the guest; the recording ends when the guest says so', async () => {
  const b = await browser(await org());
  const id = gid();
  const c0 = randomBytes(150_000), c1 = randomBytes(90_000), c2 = randomBytes(1234);
  guestMeta(b.sandboxId, id, { chunks: 2, bytes: c0.length + c1.length });
  put(b.sandboxId, chunkPath(id, 0), c0);
  put(b.sandboxId, chunkPath(id, 1), c1);
  put(b.sandboxId, `/var/lib/pt-recorder/${id}/open.part`, randomBytes(10));

  const r1 = await collect(b);
  expect(r1).toMatchObject({ recordings: 1, chunks: 2, bytes: c0.length + c1.length, ended: 0 });
  const [row] = await pg`SELECT * FROM browser_recordings WHERE browser_id = ${b.id}`;
  expect(row.chunks).toBe(2);
  expect(Number(row.bytes)).toBe(c0.length + c1.length);
  expect(row.ended_at).toBeNull();
  // Stored sealed: never the guest's bytes, and the open chunk is never read.
  const objs = await pg`SELECT key, stored_bytes, "offset", bytes FROM browser_recording_chunks WHERE recording_id = ${row.id} ORDER BY seq`;
  expect(objs.map((o: any) => Number(o.offset))).toEqual([0, c0.length]);
  for (const o of objs) expect(Buffer.from(store.objects.get(o.key)!).includes(c0.subarray(0, 64))).toBe(false);
  expect(Number(row.stored_bytes)).toBe(objs.reduce((n: number, o: any) => n + o.stored_bytes, 0));
  expect(fs(b.sandboxId).has(chunkPath(id, 0))).toBe(false);
  expect(fs(b.sandboxId).has(`/var/lib/pt-recorder/${id}/open.part`)).toBe(true);
  expect(reads.some((p) => p.endsWith('open.part'))).toBe(false);

  // While it records: listed as recording, playable so far.
  const listed = await listRecordings(auth(b.orgId), b.id);
  expect(listed.rows.map((r) => [r.id, r.status, r.size_bytes])).toEqual([[row.id, 'recording', c0.length + c1.length]]);

  // The guest ends it: the last chunk out, the directory gone, the reason in API words.
  const ended = Date.now() - 1000;
  fs(b.sandboxId).delete(`/var/lib/pt-recorder/${id}/open.part`);
  put(b.sandboxId, chunkPath(id, 2), c2);
  guestMeta(b.sandboxId, id, { chunks: 3, bytes: c0.length + c1.length + c2.length, ended, reason: 'interrupted' });
  expect(await collect(b)).toMatchObject({ chunks: 1, ended: 1 });
  const [done] = await pg`SELECT * FROM browser_recordings WHERE id = ${row.id}`;
  expect(done.end_reason).toBe('paused');
  expect(new Date(done.ended_at).getTime()).toBe(ended);
  expect(new Date(done.expires_at).getTime()).toBe(ended + 7 * 86_400_000);
  expect([...fs(b.sandboxId).keys()].filter((p) => p.includes(id))).toEqual([]);

  // The MP4 is the guest's bytes, whole and by range, across a chunk boundary and to the end.
  const whole = Buffer.concat([c0, c1, c2]);
  const { url } = recordingUrl({ id: row.id, orgId: b.orgId });
  const t = new URL(url).searchParams.get('t')!;
  const full = await recordingResponse(row.id, t, null, false);
  expect(full.status).toBe(200);
  expect(full.headers.get('content-type')).toBe('video/mp4');
  expect(Buffer.compare(Buffer.from(await full.arrayBuffer()), whole)).toBe(0);
  const from = c0.length - 100, to = c0.length + 70_000;
  const part = await recordingResponse(row.id, t, `bytes=${from}-${to - 1}`, false);
  expect(part.status).toBe(206);
  expect(part.headers.get('content-range')).toBe(`bytes ${from}-${to - 1}/${whole.length}`);
  expect(Buffer.compare(Buffer.from(await part.arrayBuffer()), whole.subarray(from, to))).toBe(0);
  const tail = await recordingResponse(row.id, t, 'bytes=-500', true);
  expect(tail.headers.get('content-disposition')).toContain('attachment');
  expect(Buffer.compare(Buffer.from(await tail.arrayBuffer()), whole.subarray(whole.length - 500))).toBe(0);
  expect((await recordingResponse(row.id, t, `bytes=${whole.length}-`, false)).status).toBe(416);
}, 30_000);

dbTest('two collectors at once store each chunk once; a lying guest is bounded', async () => {
  const b = await browser(await org());
  const id = gid();
  const chunks = [randomBytes(70_000), randomBytes(70_000), randomBytes(70_000)];
  guestMeta(b.sandboxId, id, { chunks: 3, bytes: 210_000, ended: Date.now(), reason: 'handoff' });
  chunks.forEach((c, i) => put(b.sandboxId, chunkPath(id, i), c));
  const before = store.objects.size;
  const [a, c] = await Promise.all([collect(b, { waitForLease: true }), collect(b, { waitForLease: true })]);
  expect(a.chunks + c.chunks).toBe(3);
  const [row] = await pg`SELECT * FROM browser_recordings WHERE browser_id = ${b.id}`;
  expect(row.chunks).toBe(3);
  expect(row.end_reason).toBe('handoff');
  expect(store.objects.size - before).toBe(3);
  expect((await pg`SELECT count(*)::int AS n FROM browser_recording_chunks WHERE recording_id = ${row.id}`)[0].n).toBe(3);

  // A meta.json that does not parse is not the recorder's: removed; a chunk past the cap ends the recording.
  const bad = gid();
  put(b.sandboxId, `/var/lib/pt-recorder/${bad}/meta.json`, '{"v":1,"id":"someone-else"}');
  put(b.sandboxId, chunkPath(bad, 0), randomBytes(10));
  const huge = gid();
  guestMeta(b.sandboxId, huge, { chunks: 1, bytes: 10 });
  // Over twice the recorder's 2 MiB chunk: not one of its chunks.
  put(b.sandboxId, chunkPath(huge, 0), new Uint8Array(5 * 1024 * 1024));
  await collect(b);
  expect(fs(b.sandboxId).has(chunkPath(bad, 0))).toBe(false);
  expect((await pg`SELECT count(*)::int AS n FROM browser_recordings WHERE guest_id = ${bad}`)[0].n).toBe(0);
  // Its first chunk is not one the recorder writes: nothing is kept, and it is removed.
  const [h] = await pg`SELECT * FROM browser_recordings WHERE browser_id = ${b.id} AND guest_id = ${huge}`;
  expect(h).toBeUndefined();
  expect(fs(b.sandboxId).has(chunkPath(huge, 0))).toBe(false);
}, 30_000);

dbTest('an open recording settles with its browser: paused keeps it growable, deleted ends it, nothing stored and deleted is gone', async () => {
  const o = await org();
  const paused = await browser(o);
  const p = gid();
  guestMeta(paused.sandboxId, p, { chunks: 1, bytes: 5000 });
  put(paused.sandboxId, chunkPath(p, 0), randomBytes(20_000));
  await collect(paused);
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${paused.sandboxId}`;
  // Before the keeper settles it, a read already shows it ready.
  expect((await listRecordings(auth(o), paused.id)).rows[0]).toMatchObject({ status: 'ready', end_reason: 'paused' });
  expect(await settleOpen(paused.id)).toBe(1);
  const [pr] = await pg`SELECT * FROM browser_recordings WHERE browser_id = ${paused.id}`;
  expect(pr.end_reason).toBe('paused');
  expect(pr.ended_at).not.toBeNull();

  const gone = await browser(o);
  const g1 = gid(), g2 = gid();
  guestMeta(gone.sandboxId, g1, { chunks: 1, bytes: 10 });
  put(gone.sandboxId, chunkPath(g1, 0), randomBytes(20_000));
  guestMeta(gone.sandboxId, g2, { chunks: 0, bytes: 0 });
  await collect(gone);
  await pg`UPDATE browsers SET deleted_at = now() WHERE id = ${gone.id}`;
  await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${gone.sandboxId}`;
  expect(await settleOpen(gone.id)).toBe(1);
  const rows = await pg`SELECT guest_id, end_reason, deleted_at FROM browser_recordings WHERE browser_id = ${gone.id} ORDER BY guest_id`;
  const by = Object.fromEntries(rows.map((r: any) => [r.guest_id, r]));
  expect(by[g1].end_reason).toBe('deleted');
  expect(by[g1].deleted_at).toBeNull();
  // One with no chunk yet was never kept.
  expect(by[g2]).toBeUndefined();
  // A deleted browser's recordings are still read by id, and listed.
  expect((await listRecordings(auth(o), gone.id)).rows.map((r) => r.end_reason)).toEqual(['deleted']);
}, 30_000);

dbTest('reads are the org\'s own; the MP4 opens for nothing but its own live token; delete and retention erase it', async () => {
  const o = await org(), other = await org();
  const b = await browser(o);
  const id = gid();
  guestMeta(b.sandboxId, id, { chunks: 1, bytes: 3000, ended: Date.now(), reason: 'limit' });
  put(b.sandboxId, chunkPath(id, 0), randomBytes(3000));
  await collect(b);
  const [row] = await pg`SELECT * FROM browser_recordings WHERE browser_id = ${b.id}`;
  const got = await getRecording(auth(o), b.id, row.id);
  expect(got).toMatchObject({ id: row.id, status: 'ready', end_reason: 'limit', size_bytes: 3000, content_type: 'video/mp4' });
  expect(got.url).toContain(`/v1/browser-recordings/${row.id}.mp4?t=rc1.`);
  for (const call of [() => getRecording(auth(other), b.id, row.id), () => listRecordings(auth(other), b.id), () => deleteRecording(auth(other), b.id, row.id)]) {
    const e = await call().then(() => null, (x) => x);
    expect(e).toBeInstanceOf(BrowserError);
    expect(e.status).toBe(404);
  }
  const t = new URL(got.url!).searchParams.get('t')!;
  const status = async (token: string | null, rid = row.id) => (await recordingResponse(rid, token, null, false)).status;
  expect(await status(t)).toBe(200);
  expect(await status(null)).toBe(404);
  expect(await status(t.slice(0, -2) + 'xx')).toBe(404);
  expect(await status(mintRecordingToken({ r: row.id, o, g: '', x: Math.floor(Date.now() / 1000) - 1 }))).toBe(404);
  expect(await status(mintRecordingToken({ r: row.id, o: other, g: '', x: Math.floor(Date.now() / 1000) + 60 }))).toBe(404);
  expect(await status(t, 'brec_00000000000000000000000000')).toBe(404);

  const keys = (await pg`SELECT key FROM browser_recording_chunks WHERE recording_id = ${row.id}`).map((r: any) => r.key);
  expect(await deleteRecording(auth(o), b.id, row.id)).toEqual({ id: row.id, deleted: true });
  const [del] = await pg`SELECT * FROM browser_recordings WHERE id = ${row.id}`;
  expect(del.deleted_at).not.toBeNull();
  expect(del.key_enc).toBeNull();
  for (const k of keys) expect(store.objects.has(k)).toBe(false);
  expect(await status(t)).toBe(404);
  expect((await listRecordings(auth(o), b.id)).rows).toEqual([]);

  // Retention: an ended recording past expires_at is erased by the sweep; one before it stays.
  const id2 = gid(), id3 = gid();
  for (const g of [id2, id3]) { guestMeta(b.sandboxId, g, { chunks: 1, bytes: 100, ended: Date.now(), reason: 'paused' }); put(b.sandboxId, chunkPath(g, 0), randomBytes(100)); }
  await collect(b);
  await pg`UPDATE browser_recordings SET expires_at = now() - interval '1 minute' WHERE guest_id = ${id2}`;
  expect(await sweepExpired()).toBeGreaterThanOrEqual(1);
  const left = await pg`SELECT guest_id, deleted_at FROM browser_recordings WHERE browser_id = ${b.id} AND guest_id IN (${id2}, ${id3})`;
  const m = Object.fromEntries(left.map((r: any) => [r.guest_id, r.deleted_at]));
  expect(m[id2]).not.toBeNull();
  expect(m[id3]).toBeNull();
  expect(await eraseRecording('brec_nope')).toBe(false);
}, 30_000);

dbTest('a recording\'s stored bytes open a storage interval, kept while it grows and closed when it is erased', async () => {
  // The meter's two switches, put back as they were after (other suites share this database).
  const keys = [K.BILLING_WRITE_MODE, K.BILL_VOLUMES];
  const saved = await pg`SELECT key, value FROM app_config WHERE key IN ${pg(keys as unknown as string[])}`;
  __resetPolicyForTest();
  const ACTOR = 'recordings.int.test';
  await setConfig(K.BILLING_WRITE_MODE, 'events', ACTOR);
  await setConfig(K.BILL_VOLUMES, true, ACTOR);
  await loadConfig();
  try { await storageInterval(); } finally {
    for (const k of keys) {
      const was = saved.find((r: any) => r.key === k);
      if (was) await setConfig(k, was.value, ACTOR); else await pg`DELETE FROM app_config WHERE key = ${k}`;
    }
    await loadConfig();
  }
}, 30_000);

async function storageInterval() {
  const b = await browser(await org());
  const id = gid();
  guestMeta(b.sandboxId, id, { chunks: 1, bytes: 40_000 });
  put(b.sandboxId, chunkPath(id, 0), randomBytes(40_000));
  await collect(b);
  await billStored();
  const [row] = await pg`SELECT * FROM browser_recordings WHERE browser_id = ${b.id}`;
  const all = async () => pg`SELECT resource_kind, billable_bytes::bigint AS bytes, ended_at FROM volume_billing_intervals
                              WHERE source_kind = 'browser_recordings' AND resource_id = ${row.id} ORDER BY id`;
  const live = async () => (await all()).filter((i: any) => i.ended_at === null).map((i: any) => [i.resource_kind, Number(i.bytes)]);
  // The first chunk is billed at once (nothing was billed before).
  expect(await live()).toEqual([['browser_recording', Number(row.stored_bytes)]]);
  const first = (await all()).length;
  // It grows, chunk by chunk, within BILL_EVERY_MS: the meter is not touched; no interval per chunk.
  for (let seq = 1; seq <= 3; seq++) {
    put(b.sandboxId, chunkPath(id, seq), randomBytes(20_000));
    guestMeta(b.sandboxId, id, { chunks: seq + 1, bytes: 40_000 + seq * 20_000 });
    await collect(b);
    await billStored();
  }
  const [grown] = await pg`SELECT stored_bytes, billed_bytes FROM browser_recordings WHERE id = ${row.id}`;
  expect(Number(grown.stored_bytes)).toBeGreaterThan(Number(row.stored_bytes));
  expect(await live()).toEqual([['browser_recording', Number(row.stored_bytes)]]);
  expect((await all()).length).toBe(first);
  // BILL_EVERY_MS later, or at its end, what is stored is billed.
  await pg`UPDATE browser_recordings SET billed_at = now() - interval '11 minutes' WHERE id = ${row.id}`;
  await billStored();
  expect(await live()).toEqual([['browser_recording', Number(grown.stored_bytes)]]);
  put(b.sandboxId, chunkPath(id, 4), randomBytes(20_000));
  guestMeta(b.sandboxId, id, { chunks: 5, bytes: 140_000, ended: Date.now(), reason: 'paused' });
  await collect(b);
  const [done] = await pg`SELECT stored_bytes, billed_bytes FROM browser_recordings WHERE id = ${row.id}`;
  expect(Number(done.billed_bytes)).toBe(Number(done.stored_bytes));
  expect(await live()).toEqual([['browser_recording', Number(done.stored_bytes)]]);
  console.log(`[recordings int] billing: ${(await all()).length} intervals for 5 chunks over 4 reads and an end`);
  await eraseRecording(row.id);
  expect(await live()).toEqual([]);
}

dbTest('the control plane holds a recording to what its browser was created with: a chunk over 4 MiB, one still open past its length; lowering the config later cuts nothing', async () => {
  const o = await org();
  const b = await browser(o);
  // Created an hour ago (a recording cannot be older than its browser), with 5 min recordings.
  await pg`UPDATE browsers SET created_at = now() - interval '1 hour', recording_limits = ${pg.json({ maxSegmentMs: 5 * 60_000, maxSegmentBytes: 1024 * 1024 * 1024 })} WHERE id = ${b.id}`;
  // Open 30 min after it started, past its 5: ended here, its last chunk not taken.
  const late = gid();
  guestMeta(b.sandboxId, late, { chunks: 1, bytes: 1000, started: Date.now() - 30 * 60_000 });
  put(b.sandboxId, chunkPath(late, 0), randomBytes(20_000));
  await collect(b);
  // First seen already past it: nothing kept, removed.
  const [l] = await pg`SELECT * FROM browser_recordings WHERE guest_id = ${late}`;
  expect(l).toBeUndefined();
  expect([...fs(b.sandboxId).keys()].some((p) => p.includes(late))).toBe(false);
  // A 1 GiB recording on a browser created so, after the config went down to 16 MiB: still taken.
  const ACTOR = 'recordings.int.test';
  const was = (await pg`SELECT value FROM app_config WHERE key = ${K.BROWSERS_RECORDING_MAX_MB}`)[0]?.value;
  await setConfig(K.BROWSERS_RECORDING_MAX_MB, 16, ACTOR);
  await loadConfig();
  try {
    const big = gid();
    guestMeta(b.sandboxId, big, { chunks: 1, bytes: 1000 });
    put(b.sandboxId, chunkPath(big, 0), randomBytes(20_000));
    await collect(b);
    await pg`UPDATE browser_recordings SET bytes = ${20 * 1024 * 1024} WHERE guest_id = ${big}`;
    guestMeta(b.sandboxId, big, { chunks: 2, bytes: 2000 });
    put(b.sandboxId, chunkPath(big, 1), randomBytes(20_000));
    await collect(b);
    const [g] = await pg`SELECT * FROM browser_recordings WHERE guest_id = ${big}`;
    expect([g.end_reason, g.chunks]).toEqual([null, 2]);
  } finally {
    if (was !== undefined) await setConfig(K.BROWSERS_RECORDING_MAX_MB, was, ACTOR); else await pg`DELETE FROM app_config WHERE key = ${K.BROWSERS_RECORDING_MAX_MB}`;
    await loadConfig();
  }
}, 30_000);

dbTest('one read-out takes at most its byte budget, and an org at its storage cap is not read out at all', async () => {
  const o = await org();
  const b = await browser(o);
  const id = gid();
  guestMeta(b.sandboxId, id, { chunks: 3, bytes: 3000 });
  for (let i = 0; i < 3; i++) put(b.sandboxId, chunkPath(id, i), randomBytes(20_000));
  expect((await collect(b, { maxBytes: 30_000 })).chunks).toBe(2);
  expect((await collect(b, { maxBytes: 30_000 })).chunks).toBe(1);
  // The org already stores 1 GiB of recordings, its cap: the next chunk waits in the guest.
  const ACTOR = 'recordings.int.test';
  const was = (await pg`SELECT value FROM app_config WHERE key = ${K.BROWSERS_RECORDING_MAX_ORG_GB}`)[0]?.value;
  await setConfig(K.BROWSERS_RECORDING_MAX_ORG_GB, 1, ACTOR);
  await loadConfig();
  try {
    await pg`UPDATE browser_recordings SET stored_bytes = ${1024 ** 3} WHERE guest_id = ${id}`;
    guestMeta(b.sandboxId, id, { chunks: 4, bytes: 4000 });
    put(b.sandboxId, chunkPath(id, 3), randomBytes(20_000));
    const r = await collect(b);
    expect([r.chunks, r.skipped]).toEqual([0, 'org storage cap']);
    expect(fs(b.sandboxId).has(chunkPath(id, 3))).toBe(true);
  } finally {
    if (was !== undefined) await setConfig(K.BROWSERS_RECORDING_MAX_ORG_GB, was, ACTOR); else await pg`DELETE FROM app_config WHERE key = ${K.BROWSERS_RECORDING_MAX_ORG_GB}`;
    await loadConfig();
  }
}, 30_000);

dbTest('a delete whose object deletes fail keeps those chunks\' rows, and the sweep finishes it', async () => {
  const b = await browser(await org());
  const id = gid();
  guestMeta(b.sandboxId, id, { chunks: 2, bytes: 2000, ended: Date.now(), reason: 'paused' });
  for (let i = 0; i < 2; i++) put(b.sandboxId, chunkPath(id, i), randomBytes(20_000));
  await collect(b);
  const [row] = await pg`SELECT id FROM browser_recordings WHERE guest_id = ${id}`;
  const keys = (await pg`SELECT key FROM browser_recording_chunks WHERE recording_id = ${row.id} ORDER BY seq`).map((r: any) => r.key);
  store.failDeletes = 1;
  expect(await eraseRecording(row.id)).toBe(true);
  const left = await pg`SELECT key FROM browser_recording_chunks WHERE recording_id = ${row.id}`;
  expect(left.map((r: any) => r.key)).toEqual([keys[0]]);
  expect(store.objects.has(keys[0])).toBe(true);
  await sweepExpired();
  expect((await pg`SELECT count(*)::int AS n FROM browser_recording_chunks WHERE recording_id = ${row.id}`)[0].n).toBe(0);
  expect(store.objects.has(keys[0])).toBe(false);
  expect(store.objects.has(keys[1])).toBe(false);
}, 30_000);

dbTest('a guest cannot make the control plane keep recordings by itself: a row only from a first chunk, and only so many new per read-out, per browser and per org per hour', async () => {
  const o = await org();
  const b = await browser(o);
  const base = Date.now() - 60_000;
  const gidN = (i: number) => `${base + i}-${(i % 1296).toString(36).padStart(4, 'a')}`;
  const rows = async (browserId: string) => (await pg`SELECT count(*)::int AS n FROM browser_recordings WHERE browser_id = ${browserId}`)[0].n;
  // 40 directories that "ended" with no chunk, one still open with none: no row, no key, no billing;
  // the ended ones are removed, the open one waits for its first chunk.
  for (let i = 0; i < 40; i++) guestMeta(b.sandboxId, gidN(i), { chunks: 0, bytes: 0, ended: Date.now(), reason: 'paused' });
  guestMeta(b.sandboxId, gidN(40), { chunks: 0, bytes: 0 });
  // One that ended claiming a chunk it does not have (only the control plane removes chunks, once it
  // keeps a row): not the recorder's, removed too.
  guestMeta(b.sandboxId, gidN(41), { chunks: 1, bytes: 10, ended: Date.now(), reason: 'paused' });
  await collect(b);
  expect(await rows(b.id)).toBe(0);
  const left = new Set([...fs(b.sandboxId).keys()].map((k) => k.split('/')[4]));
  expect([...left].sort()).toEqual([gidN(40)]);
  for (const k of [...fs(b.sandboxId).keys()]) fs(b.sandboxId).delete(k);

  const saved = { ...RECORDING_CAPS };
  try {
    // 20 real ones: at most RECORDING_CAPS.newPerPass new rows per read-out.
    for (let i = 100; i < 120; i++) { guestMeta(b.sandboxId, gidN(i), { chunks: 1, bytes: 10, ended: Date.now(), reason: 'paused' }); put(b.sandboxId, chunkPath(gidN(i), 0), randomBytes(10)); }
    expect((await collect(b)).skipped).toBe('new recordings per read-out');
    expect(await rows(b.id)).toBe(8);
    // At most RECORDING_CAPS.perBrowser kept per browser: the rest wait in the guest.
    RECORDING_CAPS.perBrowser = 12;
    expect((await collect(b)).skipped).toBe('recordings per browser');
    expect(await rows(b.id)).toBe(12);
    // At most RECORDING_CAPS.orgPerHour new per org per hour, whichever browser.
    RECORDING_CAPS.perBrowser = 1000; RECORDING_CAPS.orgPerHour = 14;
    const b2 = await browser(o);
    for (let i = 200; i < 205; i++) { guestMeta(b2.sandboxId, gidN(i), { chunks: 1, bytes: 10, ended: Date.now(), reason: 'paused' }); put(b2.sandboxId, chunkPath(gidN(i), 0), randomBytes(10)); }
    expect((await collect(b2)).skipped).toBe('new recordings per org per hour');
    expect(await rows(b2.id)).toBe(2);
    console.log(`[recordings int] guest-made recordings: 0 rows for 42 chunkless directories (41 removed, the open one waits); 8, then 12 (per-browser cap), then 2 more in the org (per-hour cap 14)`);
  } finally {
    Object.assign(RECORDING_CAPS, saved);
  }
}, 60_000);

dbTest('tiny chunks: under 16 KiB only as an ended recording\'s last (an open one\'s newest waits); at most 16 chunks per recording and 64 in all per read-out', async () => {
  const KiB = 1024;
  // The rule, as a table: (chunks the guest says, ended?) x (seq, size).
  expect(verdict({ chunks: 3, ended_at: null }, 0, 16 * KiB)).toBe('take');
  expect(verdict({ chunks: 3, ended_at: Date.now() }, 2, 10)).toBe('take');
  expect(verdict({ chunks: 3, ended_at: Date.now() }, 1, 10)).toBe('bad');
  expect(verdict({ chunks: 3, ended_at: null }, 2, 10)).toBe('wait');
  expect(verdict({ chunks: 3, ended_at: null }, 3, 10)).toBe('wait');
  expect(verdict({ chunks: 3, ended_at: null }, 1, 10)).toBe('bad');
  expect(verdict({ chunks: 3, ended_at: null }, 0, 0)).toBe('bad');
  expect(verdict({ chunks: 3, ended_at: null }, 0, 5 * 1024 * KiB)).toBe('bad');
  const b = await browser(await org());
  const base = Date.now() - 60_000;
  const gidN = (i: number) => `${base + i}-${(i % 1296).toString(36).padStart(4, 'a')}`;
  const row = async (g: string) => (await pg`SELECT chunks, end_reason FROM browser_recordings WHERE guest_id = ${g}`)[0];
  // 1-byte chunks by the hundred: not the recorder's; removed before anything is kept.
  const tiny = gidN(1);
  guestMeta(b.sandboxId, tiny, { chunks: 200, bytes: 200 });
  for (let i = 0; i < 200; i++) put(b.sandboxId, chunkPath(tiny, i), randomBytes(1));
  const r1 = await collect(b);
  expect(r1.chunks).toBe(0);
  expect(await row(tiny)).toBeUndefined();
  expect([...fs(b.sandboxId).keys()].some((k) => k.includes(tiny))).toBe(false);
  // A real one turning tiny in its middle: ended there, as malformed.
  const mid = gidN(2);
  guestMeta(b.sandboxId, mid, { chunks: 3, bytes: 40 * KiB, ended: Date.now(), reason: 'paused' });
  put(b.sandboxId, chunkPath(mid, 0), randomBytes(20 * KiB)); put(b.sandboxId, chunkPath(mid, 1), randomBytes(10)); put(b.sandboxId, chunkPath(mid, 2), randomBytes(20 * KiB));
  await collect(b);
  expect(await row(mid)).toMatchObject({ chunks: 1, end_reason: 'error' });
  // An open one whose newest chunk is small waits for its next one; its end makes it the last.
  const open = gidN(3);
  guestMeta(b.sandboxId, open, { chunks: 2, bytes: 20 * KiB + 10 });
  put(b.sandboxId, chunkPath(open, 0), randomBytes(20 * KiB)); put(b.sandboxId, chunkPath(open, 1), randomBytes(10));
  await collect(b);
  expect(await row(open)).toMatchObject({ chunks: 1, end_reason: null });
  guestMeta(b.sandboxId, open, { chunks: 2, bytes: 20 * KiB + 10, ended: Date.now(), reason: 'paused' });
  await collect(b);
  expect(await row(open)).toMatchObject({ chunks: 2, end_reason: 'paused' });
  // 40 real chunks of one recording: 16 per read-out.
  const many = gidN(4);
  guestMeta(b.sandboxId, many, { chunks: 40, bytes: 40 * 16 * KiB, ended: Date.now(), reason: 'paused' });
  for (let i = 0; i < 40; i++) put(b.sandboxId, chunkPath(many, i), randomBytes(16 * KiB));
  expect((await collect(b)).chunks).toBe(16);
  expect((await collect(b)).chunks).toBe(16);
  expect((await collect(b)).chunks).toBe(8);
  // Five recordings of 20 each: 64 in all per read-out.
  const b2 = await browser(await org());
  for (let r = 0; r < 5; r++) {
    const g = gidN(10 + r);
    guestMeta(b2.sandboxId, g, { chunks: 20, bytes: 20 * 16 * KiB, ended: Date.now(), reason: 'paused' });
    for (let i = 0; i < 20; i++) put(b2.sandboxId, chunkPath(g, i), randomBytes(16 * KiB));
  }
  expect((await collect(b2)).chunks).toBe(64);
  console.log(`[recordings int] tiny chunks: 200 one-byte chunks kept 0; 40 real ones read out 16, 16, 8; five recordings of 20 read out 64 in one pass`);
}, 60_000);

dbTest('deleting recordings never makes room: the per-org hourly and per-browser counts include deleted ones; erased rows go after 90 days', async () => {
  const o = await org();
  const b = await browser(o);
  const base = Date.now() - 60_000;
  const gidN = (i: number) => `${base + i}-${(i % 1296).toString(36).padStart(4, 'a')}`;
  const made = (i: number) => { guestMeta(b.sandboxId, gidN(i), { chunks: 1, bytes: 10, ended: Date.now(), reason: 'paused' }); put(b.sandboxId, chunkPath(gidN(i), 0), randomBytes(10)); };
  for (let i = 0; i < 3; i++) made(i);
  await collect(b);
  for (const r of await pg`SELECT id FROM browser_recordings WHERE browser_id = ${b.id}`) await eraseRecording(r.id);
  const saved = { ...RECORDING_CAPS };
  try {
    RECORDING_CAPS.orgPerHour = 3;
    made(3);
    expect((await collect(b)).skipped).toBe('new recordings per org per hour');
    RECORDING_CAPS.orgPerHour = 1000; RECORDING_CAPS.perBrowser = 3;
    expect((await collect(b)).skipped).toBe('recordings per browser');
    expect((await pg`SELECT count(*)::int AS n FROM browser_recordings WHERE browser_id = ${b.id}`)[0].n).toBe(3);
  } finally {
    Object.assign(RECORDING_CAPS, saved);
  }
  // Erased 100 days ago with nothing left: the row goes; erased yesterday: it stays.
  const [old, recent] = (await pg`SELECT id FROM browser_recordings WHERE browser_id = ${b.id} ORDER BY id LIMIT 2`).map((r: any) => r.id);
  await pg`UPDATE browser_recordings SET deleted_at = now() - interval '100 days' WHERE id = ${old}`;
  await pg`UPDATE browser_recordings SET deleted_at = now() - interval '1 day' WHERE id = ${recent}`;
  await sweepExpired();
  const left = (await pg`SELECT id FROM browser_recordings WHERE id IN (${old}, ${recent})`).map((r: any) => r.id);
  expect(left).toEqual([recent]);
}, 30_000);

dbTest('a recording kept open past its length is ended whatever its next chunk: missing, or small and waiting', async () => {
  const b = await browser(await org());
  await pg`UPDATE browsers SET created_at = now() - interval '2 hours', recording_limits = ${pg.json({ maxSegmentMs: 5 * 60_000, maxSegmentBytes: 1024 ** 3 })} WHERE id = ${b.id}`;
  const base = Date.now() - 60_000;
  const gidN = (i: number) => `${base + i}-${(i % 1296).toString(36).padStart(4, 'a')}`;
  const row = async (g: string) => (await pg`SELECT chunks, end_reason FROM browser_recordings WHERE guest_id = ${g}`)[0];
  for (const [i, next] of [[1, 'missing'], [2, 'small']] as const) {
    const g = gidN(i);
    guestMeta(b.sandboxId, g, { chunks: 1, bytes: 20_000, started: Date.now() - 60_000 });
    put(b.sandboxId, chunkPath(g, 0), randomBytes(20_000));
    await collect(b);
    expect(await row(g)).toMatchObject({ chunks: 1, end_reason: null });
    // An hour later (its 5 min long past), still open, its next chunk missing or too small to take yet.
    await pg`UPDATE browser_recordings SET started_at = now() - interval '1 hour' WHERE guest_id = ${g}`;
    if (next === 'small') { guestMeta(b.sandboxId, g, { chunks: 2, bytes: 20_010, started: Date.now() - 60_000 }); put(b.sandboxId, chunkPath(g, 1), randomBytes(10)); }
    await collect(b);
    expect(await row(g)).toMatchObject({ chunks: 1, end_reason: 'limit' });
    expect([...fs(b.sandboxId).keys()].some((k) => k.includes(g))).toBe(false);
  }
}, 30_000);

dbTest('a guest file that is not a regular file ends the recording, or removes the directory; a guest that is slow to read holds one worker and at most READ_MAX_MS a read', async () => {
  const o = await org();
  const base = Date.now() - 60_000;
  const gidN = (i: number) => `${base + i}-${(i % 1296).toString(36).padStart(4, 'a')}`;
  const one = async (i: number) => {
    const b = await browser(o);
    guestMeta(b.sandboxId, gidN(i), { chunks: 1, bytes: 20_000, ended: Date.now(), reason: 'paused' });
    put(b.sandboxId, chunkPath(gidN(i), 0), randomBytes(20_000));
    return b;
  };
  // A FIFO for meta.json: the directory goes; for a chunk: the recording ends, malformed.
  const f1 = await one(1), f2 = await one(2);
  fifos.add(`/var/lib/pt-recorder/${gidN(1)}/meta.json`);
  fifos.add(chunkPath(gidN(2), 0));
  guestMeta(f2.sandboxId, gidN(2), { chunks: 2, bytes: 40_000, ended: Date.now(), reason: 'paused' });
  put(f2.sandboxId, chunkPath(gidN(2), 1), randomBytes(20_000));
  await collect(f1); await collect(f2);
  expect([...fs(f1.sandboxId).keys()].some((k) => k.includes(gidN(1)))).toBe(false);
  expect((await pg`SELECT count(*)::int AS n FROM browser_recordings WHERE guest_id = ${gidN(1)}`)[0].n).toBe(0);
  expect((await pg`SELECT chunks, end_reason FROM browser_recordings WHERE guest_id = ${gidN(2)}`)[0]).toMatchObject({ chunks: 0, end_reason: 'error' });
  fifos.clear();
  // Six browsers, one whose every read hangs 20 s: the other five are read out at once.
  const bs = [];
  for (let i = 10; i < 16; i++) bs.push(await one(i));
  slowReads.set(bs[0]!.sandboxId, 20_000);
  readTimeouts.length = 0;
  const t0 = Date.now();
  try { await collectPass(); } finally { slowReads.clear(); }
  const took = Date.now() - t0;
  const stored = await pg`SELECT browser_id, updated_at FROM browser_recordings WHERE browser_id IN ${pg(bs.slice(1).map((b) => b.id))}`;
  const lastStored = Math.max(...stored.map((r: any) => new Date(r.updated_at).getTime())) - t0;
  console.log(`[recordings int] slow guest: pass took ${took} ms; the other five stored by ${lastStored} ms; longest read allowed ${Math.max(...readTimeouts)} ms`);
  expect(stored.length).toBe(5);
  expect(lastStored).toBeLessThan(3_000);
  expect(Math.max(...readTimeouts)).toBeLessThanOrEqual(READ_MAX_MS + 1000);
  expect(took).toBeLessThan(12_000);
}, 90_000);
