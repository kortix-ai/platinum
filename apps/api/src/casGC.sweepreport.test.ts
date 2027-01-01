// EVERY RUN LEAVES A REPORT, AND THE REPORT IS WHAT NOTICES A LOSING SWEEP.
//
// Prod 2026-11-05: 308 M orphans (~86 TB) piled up over weeks at ~35 moved/s
// against ~170 new/s, and the only trace of a run was a journal that holds 6.7 h.
// These drive the real sweep through fixtures and read what it wrote to
// region_state: one row a run, a pass start that survives the runs it spans, and
// one cas.gc.behind a day at most. The decisions themselves are tabled in
// casSweepAutopilot.test.ts; this is that they are wired to the run.
import { afterAll, afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from 'bun:test';

const DAY = 24 * 60 * 60 * 1000;
const PFX = 't/chunks/';
const shaIn = (shard: string, i: number) => `${shard}${i.toString(16).padStart(2, '0')}${'0'.repeat(60)}`;
const LIVE = shaIn('5a', 2);
const old = () => new Date(Date.now() - 10 * DAY);
const chunks = ['00', '5a', 'ff'].flatMap((shard) => [1, 2, 3].map((i) => ({
  key: `${PFX}${shard}/${shaIn(shard, i)}`, size: 10, lastModified: old(),
}))).sort((a, b) => (a.key < b.key ? -1 : 1));

const present = new Set<string>();
let storedCursor: string | null = null;
let reportRow: any = null;
let reportWrites = 0;
let reportReads = 0;
let failReportWrite = false;
let listCalls = 0;
let stopAfterLists = Infinity;
let memoryThrows = false;
let leaseHolder: string | null = null;
// A LIST past this jumps the wall clock over the 12 h cap: the next fence stops the run.
let capAfterLists = Infinity;
let emptyNamespace = false;
const alerts: Array<{ what: string; detail: string; level?: string }> = [];

const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
  const body = Buffer.from(JSON.stringify({ chunks: [LIVE] }));
  return new Response(body, { status: 206, headers: {
    'content-length': String(body.length), 'content-range': `bytes 0-${body.length - 1}/${body.length}`,
  } });
} });
const sql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
  const q = strings.join('?');
  if (q.includes('SELECT now()::text AS t')) return [{ t: new Date().toISOString() }];
  if (q.includes('SET LOCAL')) return [];
  if (q.includes('INSERT INTO leader_lease')) return leaseHolder ? [] : [{ holder: values[1] }];
  if (q.includes('DELETE FROM leader_lease')) return [];
  if (q.includes('FROM region_state')) { reportReads++; return reportRow ? [{ value: reportRow }] : []; }
  if (q.includes('INSERT INTO region_state')) {
    reportWrites++;
    if (failReportWrite) throw new Error('write refused');
    reportRow = JSON.parse(values[1] as string);
    return [];
  }
  if (q.includes('FROM templates')) return emptyNamespace ? [] : [{ key: 'm/live.json' }];
  if (q.includes('FROM sandboxes')) return [];
  if (q.includes('FROM hosts')) return [{ id: 'h', cas_trash_v: 1 }];
  throw new Error(`unexpected fixture query: ${q}`);
};
(sql as any).begin = async (fn: (tx: typeof sql) => unknown) => fn(sql);
let configRows: Array<{ key: string; value: unknown }> = [];
mock.module('./db/client', () => ({ sql, db: { select: () => ({ from: async () => configRows }) } }));
mock.module('./regions', () => ({ myDatacenters: () => null }));
mock.module('./leader', () => ({ isLeader: () => true }));
mock.module('./capabilityLoss', () => ({
  capabilityLost: (what: string, detail: string, _c?: unknown, level?: string) => { alerts.push({ what, detail, level }); },
}));
mock.module('./memoryWatch', () => ({ readOwnMemory: async () => {
  if (memoryThrows) throw new Error('cgroup read failed');
  return { usedBytes: listCalls >= stopAfterLists ? 7 * 1024 ** 3 : 1, limitBytes: 7 * 1024 ** 3 };
} }));
mock.module('./s3', () => ({
  s3Cfg: () => ({ bucket: 'test', prefix: 't', endpoint: 'http://127.0.0.1:9', access: 'a', secret: 's', region: 'r' }),
  makeClient: () => ({
    file: (key: string) => ({
      presign: () => `http://127.0.0.1:${server.port}/${key}`,
      text: async () => { if (storedCursor === null) throw new Error('absent'); return storedCursor; },
      stat: async () => {
        const c = chunks.find((x) => x.key === key);
        if (!c || !present.has(key)) throw new Error('NoSuchKey');
        return { size: c.size, etag: '"e"', lastModified: c.lastModified };
      },
    }),
    write: async (key: string, body: string) => { if (key.endsWith('cas-sweep-cursor.json')) storedCursor = body; },
    list: async (o: { prefix: string; startAfter?: string; maxKeys?: number }) => {
      if (!o.prefix.endsWith('/chunks/')) return { contents: [], isTruncated: false };
      if (++listCalls === capAfterLists) setSystemTime(new Date(Date.now() + 13 * 60 * 60 * 1000));
      const rest = chunks.filter((c) => present.has(c.key) && c.key.startsWith(o.prefix) && (!o.startAfter || c.key > o.startAfter));
      return { contents: rest.slice(0, 2), isTruncated: rest.length > 2 };
    },
  }),
}));
const casGC = await import('./casGC');
const config = await import('./config');
// A knob, set the way prod sets one: an app_config row through the real loader.
const setCatchup = async (on: boolean) => {
  configRows = on ? [{ key: config.K.CAS_SWEEP_CATCHUP, value: true }] : [];
  await config.loadConfig();
};
casGC.__setCopyImpl(async () => ({ etag: 'e' }));
casGC.__setBatchDeleteImpl(async (_b, keys) => {
  for (const k of keys) present.delete(k);
  return { deleted: keys.length, errors: [] };
});

const reset = () => {
  present.clear(); for (const c of chunks) { present.add(c.key); c.lastModified = old(); }
  storedCursor = null; reportRow = null; reportWrites = 0; reportReads = 0; failReportWrite = false;
  listCalls = 0; stopAfterLists = Infinity; memoryThrows = false; leaseHolder = null; alerts.length = 0;
  capAfterLists = Infinity; emptyNamespace = false;
};
beforeEach(async () => {
  reset();
  await setCatchup(false);
  casGC.__setOrphanFlushAt(1);
  casGC.__setRevalidateReuseMs(0);
  // One worker, so that "stop after N listings" is a deterministic place in the keyspace.
  casGC.__setSweepShardWorkers(1);
  process.env.PT_CAS_TRASH_PURGE = '0';
});
afterEach(() => { setSystemTime(); });
afterAll(() => {
  server.stop(true); casGC.__setCopyImpl(null); casGC.__setBatchDeleteImpl(null);
  casGC.__setOrphanFlushAt(null); casGC.__setRevalidateReuseMs(null); casGC.__setSweepShardWorkers(null);
  delete process.env.PT_CAS_TRASH_PURGE;
});

const behind = () => alerts.filter((a) => a.what === 'cas.gc.behind');
const key = (shard: string, i: number) => `${PFX}${shard}/${shaIn(shard, i)}`;

describe('the report a run leaves', () => {
  test('a run writes exactly one row, and it says what the run did', async () => {
    const r = await casGC.runCasChunkGc({ dryRun: false });
    expect(r.ran).toBe(true);
    expect(reportWrites).toBe(1);
    expect(reportRow).toMatchObject({
      v: 1, ran: true, stopReason: null, shardsDone: 256, passComplete: true,
      scanned: 9, orphans: 8, freed: 8, bytesOrphan: 80, bytesFreed: 80, liveChunks: 1,
    });
    expect(reportRow.garbageFraction).toBeCloseTo(8 / 9, 5);
    expect(reportRow.passStartedAt).toBe(reportRow.startedAt);
    expect(reportRow.passCompletedAt).toBe(reportRow.finishedAt);
    expect(reportRow.chunksPerSec).toBeGreaterThan(0);
    expect(reportRow.durationMs).toBeGreaterThanOrEqual(0);
  });

  test('a pass spanning runs keeps the first run\'s start, and completes on the last', async () => {
    // Stops part way through the keyspace, having moved shard 00.
    stopAfterLists = 80;
    const first = await casGC.runCasChunkGc({ dryRun: false });
    expect(first.ran).toBe(true);
    expect(first.stop).toContain('memory guard');
    expect(reportRow.passComplete).toBe(false);
    expect(reportRow.passCompletedAt).toBeNull();
    expect(reportRow.shardsDone).toBeGreaterThan(0);
    expect(reportRow.shardsDone).toBeLessThan(256);
    const start = reportRow.passStartedAt;
    const firstShards = reportRow.shardsDone;

    await Bun.sleep(5);
    stopAfterLists = listCalls + 40;
    await casGC.runCasChunkGc({ dryRun: false });
    expect(reportRow.passStartedAt).toBe(start);
    expect(reportRow.shardsDone).toBeGreaterThan(firstShards);
    expect(reportRow.startedAt).not.toBe(start);

    stopAfterLists = Infinity;
    await casGC.runCasChunkGc({ dryRun: false });
    expect(reportRow).toMatchObject({ passStartedAt: start, passComplete: true, shardsDone: 256, stopReason: null });
    expect(reportRow.passCompletedAt).toBe(reportRow.finishedAt);

    // The next run is a new pass, with its own clock.
    await Bun.sleep(5);
    await casGC.runCasChunkGc({ dryRun: false });
    expect(reportRow.passStartedAt).not.toBe(start);
  });

  test('the share of the keyspace a stopped run listed scales the fresh count to the whole store', async () => {
    for (const c of chunks) c.lastModified = new Date(); // all fresh and unreferenced
    stopAfterLists = 16;   // shards 00..0e or so of 256
    await casGC.runCasChunkGc({ dryRun: false });
    const swept = 15 / 256;
    // Three fresh chunks in about 15/256 of the keyspace, over 48 h. Nothing moved
    // and nothing is wrong with that here: they are all inside the window.
    expect(reportRow.arrivalChunksPerSec).toBeGreaterThan(0.5 * (2 / swept / 172_800));
    expect(reportRow.arrivalChunksPerSec).toBeLessThan(2 * (3 / swept / 172_800));
  });

  test('a run that aborts is reported too, keeping the pass it could not advance', async () => {
    stopAfterLists = 80;
    await casGC.runCasChunkGc({ dryRun: false });
    const { passStartedAt, shardsDone } = reportRow;
    stopAfterLists = Infinity;
    memoryThrows = true;
    await expect(casGC.runCasChunkGc({ dryRun: false })).rejects.toThrow('cgroup read failed');
    expect(reportWrites).toBe(2);
    expect(reportRow).toMatchObject({ ran: false, passStartedAt, shardsDone, scanned: 0, freed: 0 });
    expect(reportRow.stopReason).toContain('run threw: cgroup read failed');
  });

  test('a report that cannot be written costs the run nothing', async () => {
    failReportWrite = true;
    const r = await casGC.runCasChunkGc({ dryRun: false });
    expect(r.ran).toBe(true);
    expect(r.freed).toBe(8);
    expect(reportWrites).toBe(1);
  });

  // A row some other version wrote. Built on, it could throw on every run and
  // never be replaced: a stuck report and no alarm.
  test('a row this code did not write is replaced, not built on', async () => {
    reportRow = { behindAlertAt: 7, passCompletedAt: new Date(Date.now() - 30 * DAY).toISOString() };
    stopAfterLists = 80; // an open pass, or the behind check never reads the row
    const r = await casGC.runCasChunkGc({ dryRun: false });
    expect(r.ran).toBe(true);
    expect(reportRow.v).toBe(1);
    expect(reportRow.behindAlertAt).toBeNull();
  });

  // The report is a side effect: a sweep that finished must not become a failed
  // unit and a page because of it, whatever is wrong with the row.
  test('a report that cannot be built costs the run nothing', async () => {
    // passCompletedAt, not passStartedAt: this run starts a new pass, which resets
    // the start, and with no age there is no reason to reach behindAlertAt at all.
    reportRow = { v: 1, behindAlertAt: 7, passCompletedAt: new Date(Date.now() - 30 * DAY).toISOString(), finishedAt: new Date(Date.now() - DAY).toISOString() };
    stopAfterLists = 80;
    const r = await casGC.runCasChunkGc({ dryRun: false });
    expect(r.ran).toBe(true);
    expect(r.freed).toBeGreaterThan(0);
  });

  test('a dry run is not a run: no report, and no read of one', async () => {
    await casGC.runCasChunkGc({ dryRun: true });
    expect(reportWrites).toBe(0);
    expect(reportReads).toBe(0);
  });

  test('a run that never got the lease wrote nothing: it was not a run', async () => {
    leaseHolder = 'another-sweep';
    const r = await casGC.runCasChunkGc({ dryRun: false });
    expect(r.ran).toBe(false);
    expect(reportWrites).toBe(0);
  });
});

describe('cas.gc.behind', () => {
  const seed = (over: Record<string, unknown>) => {
    const t = new Date(Date.now() - DAY).toISOString();
    reportRow = {
      v: 1, startedAt: t, finishedAt: t, durationMs: 1, ran: true, stopReason: null, shardsDone: 10, passComplete: false,
      passStartedAt: t, passCompletedAt: null, scanned: 1, orphans: 1, freed: 1, bytesOrphan: 1, bytesFreed: 1, trashPurged: 0,
      trashPurgedBytes: 0, liveChunks: 1, chunksPerSec: 1, effectiveChunksPerSec: 1, arrivalChunksPerSec: 1,
      garbageFraction: 1, behindAlertAt: null, ...over,
    };
  };

  test('quiet when a pass finishes on time', async () => {
    await casGC.runCasChunkGc({ dryRun: false });
    expect(behind()).toEqual([]);
    expect(reportRow.behindAlertAt).toBeNull();
  });

  test('raised when no pass has completed past storage.cas_sweep_max_pass_days, once a day', async () => {
    seed({ passCompletedAt: new Date(Date.now() - 9 * DAY).toISOString() });
    stopAfterLists = 80;
    await casGC.runCasChunkGc({ dryRun: false });
    expect(behind()).toHaveLength(1);
    expect(behind()[0]!.detail).toContain('no full pass has completed in 9.0 days (limit 7');
    expect(reportRow.behindAlertAt).toBe(reportRow.finishedAt);

    stopAfterLists = listCalls + 40;
    await casGC.runCasChunkGc({ dryRun: false });
    expect(behind()).toHaveLength(1);
  });

  test('raised again the next UTC day it is still true', async () => {
    seed({
      passCompletedAt: new Date(Date.now() - 9 * DAY).toISOString(),
      behindAlertAt: new Date(Date.now() - DAY).toISOString(),
    });
    stopAfterLists = 80;
    await casGC.runCasChunkGc({ dryRun: false });
    expect(behind()).toHaveLength(1);
  });

  test('raised when garbage arrives faster than the sweep moves it, over the whole cycle', async () => {
    // The previous run ended a day ago, so this run's few moves are ~0/s; the
    // fresh chunks say garbage is arriving.
    seed({});
    for (const i of [2, 3]) chunks.find((c) => c.key === key('00', i))!.lastModified = new Date();
    stopAfterLists = 80;
    const r = await casGC.runCasChunkGc({ dryRun: false });
    expect(r.ran).toBe(true);
    expect(reportRow.effectiveChunksPerSec).toBeLessThan(reportRow.arrivalChunksPerSec);
    expect(behind()).toHaveLength(1);
    expect(behind()[0]!.detail).toContain('chunks/s of new garbage');
  });

  // A fresh dev or staging store sits like this for good, and no pass ever
  // completes in it. The age alone would page daily about a system with nothing in it.
  test('an empty namespace is never behind, however old its last pass', async () => {
    seed({ passCompletedAt: new Date(Date.now() - 30 * DAY).toISOString() });
    emptyNamespace = true;
    present.clear();
    const r = await casGC.runCasChunkGc({ dryRun: false });
    expect(r.reason).toBe(casGC.EMPTY_NAMESPACE_REASON);
    expect(behind()).toEqual([]);
    expect(reportRow.stopReason).toBe(casGC.EMPTY_NAMESPACE_REASON);
  });

  test('the alert still goes out when the report cannot be written', async () => {
    seed({ passCompletedAt: new Date(Date.now() - 9 * DAY).toISOString() });
    failReportWrite = true;
    stopAfterLists = 80;
    await casGC.runCasChunkGc({ dryRun: false });
    expect(behind()).toHaveLength(1);
  });
});

test('the route the alert sends you to exists', async () => {
  expect(await Bun.file(`${import.meta.dir}/server.ts`).text()).toContain("app.get('/internal/gc/cas-sweep/report'");
});

describe('how a run ended, for the catch-up backoff', () => {
  const cases: Array<[string, Parameters<typeof casGC.sweepRunOutcome>[0], string]> = [
    ['threw', null, 'failed'],
    ['reached the end of the pass', { ran: true }, 'clean'],
    ['moved chunks and stopped at the 12 h cap', { ran: true, stop: `${casGC.SWEEP_DURATION_ABORT}: 720m >= 720m` }, 'clean'],
    ['moved chunks and lost its lease', { ran: true, stop: `${casGC.SWEEP_LEASE_ABORT}: database confirmed another holder` }, 'failed'],
    ['moved chunks and stopped on memory', { ran: true, stop: 'memory guard: rss 7.50 GiB crossed 75%' }, 'failed'],
    ['moved chunks and the gate closed', { ran: true, stop: 'host h on agent v0 cannot read trash' }, 'failed'],
    ['stood down on memory', { ran: false, reason: 'memory guard: rss 7.50 GiB crossed 75%' }, 'failed'],
    ['the gate was closed', { ran: false, reason: 'quarantine gate closed: 2 hosts' }, 'failed'],
    ['hit the cap having moved nothing', { ran: false, reason: `${casGC.SWEEP_DURATION_ABORT}: 720m; stopped after 5 of 9 manifests` }, 'failed'],
    ['aborted on a bad credential', { ran: false, reason: 'manifest fetch failed (abort, fail-closed): Access Denied' }, 'failed'],
    ['another run holds the lease', { ran: false, reason: 'another cas sweep is already running' }, 'benign'],
    ['the namespace is empty', { ran: false, reason: casGC.EMPTY_NAMESPACE_REASON }, 'benign'],
  ];
  for (const [name, res, want] of cases) {
    test(`${name} -> ${want}`, () => expect(casGC.sweepRunOutcome(res)).toBe(want as any));
  }
});

describe('whether a pass is part way', () => {
  test('progress in the cursor is; a cleared or missing cursor is not', async () => {
    expect(await casGC.sweepPassIncomplete()).toBe(false);
    storedCursor = JSON.stringify({ startAfter: null, at: 'x' });
    expect(await casGC.sweepPassIncomplete()).toBe(false);
    storedCursor = JSON.stringify({ v: 2, shards: { '00': true }, startAfter: `${PFX}01` });
    expect(await casGC.sweepPassIncomplete()).toBe(true);
    storedCursor = 'not json';
    expect(await casGC.sweepPassIncomplete()).toBe(false);
  });
});

describe('a run stopped by the 12 h cap', () => {
  const stopped = async () => {
    capAfterLists = 80;
    const r = await casGC.runCasChunkGc({ dryRun: false });
    expect(r.ran).toBe(true);
    expect(r.stop).toContain(casGC.SWEEP_DURATION_ABORT);
    return alerts.filter((a) => a.what === 'cas.gc.duration');
  };

  test('still pages with catch-up off: exactly the alert it was', async () => {
    const [a, ...rest] = await stopped();
    expect(rest).toEqual([]);
    expect(a!.level).toBe('error');
    expect(a!.detail).toContain('exceeded its safe runtime');
  });

  // Twice a day for as long as a backlog lasts, and expected: paging for the
  // hand-over is how the alert came to be ignored. cas.gc.behind is the page.
  test('is a warning with catch-up on: the cap is how a pass hands over', async () => {
    await setCatchup(true);
    const [a] = await stopped();
    expect(a!.level).toBe('warning');
  });

  test('is reported as the stop, and counts as a clean hand-over', async () => {
    await stopped();
    expect(reportRow.stopReason).toContain(casGC.SWEEP_DURATION_ABORT);
    expect(reportRow.passComplete).toBe(false);
  });
});
