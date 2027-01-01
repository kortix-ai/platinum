// The merge FIFO's retry policy, table-driven. A bug here drops committed
// writes from the head (a job parked for someone else's failure) or reorders
// them (a later commit merged before an earlier one).
import { describe, expect, test } from 'bun:test';
import { classifyMergeFailure, halvingFailures, mergeBackoffMs, MERGE_MAX_ATTEMPTS, MERGE_MAX_DEADLINE_FAILURES, MERGE_MAX_UNATTRIBUTED, planMergeFailure, selectMergeBatch, type QueuedJob } from './mergeQueue';

const NOW = 1_000_000;
const J = (i: number, o: Partial<QueuedJob> = {}): QueuedJob => ({ id: `j${i}`, seq: i, attempts: 0, failures: 0, notBefore: null, ...o });
const range = (n: number, o: Partial<QueuedJob> = {}) => Array.from({ length: n }, (_, i) => J(i + 1, o));
const VJ = 'vj_01J00000000000000000000000';

describe('classifyMergeFailure', () => {
  const cases: Array<[string, string | null, unknown, { failedJobId: string | null; transient: boolean; guessed?: boolean }]> = [
    ['the gateway names the job and a content error', `volgw: merge job ${VJ}: side object not found`, null, { failedJobId: VJ, transient: false }],
    ['the gateway names the job but S3 answered 503', `volgw: merge job ${VJ}: GET blocks/ab: 503 SlowDown`, null, { failedJobId: VJ, transient: true, guessed: true }],
    ['the result names the job', 'merge failed', { failedJobId: VJ }, { failedJobId: VJ, transient: false }],
    // The gateway's own verdict beats the text: a truncated side object reads
    // like a network EOF but is that job's fault, every time.
    ['retryable:false wins over text that reads like an outage', `merge job ${VJ}: side image: unexpected EOF`,
      { code: 'merge_job_failed', failedJobId: VJ, retryable: false }, { failedJobId: VJ, transient: false }],
    ['retryable:false wins over "internal error" and 500', `merge job ${VJ}: internal error 500`,
      { failedJobId: VJ, retryable: false }, { failedJobId: VJ, transient: false }],
    // A side (or head) whose guest turned on an ext4 feature the files path
    // cannot handle: the gateway's 409 is the job's, charged and parked, never
    // retried as an outage.
    ['an unhandled ext4 feature on the side is that job\'s', `ext4_feature_unsupported: merge job ${VJ}: side image: ext4 feature the host does not handle: casefold`,
      { code: 'ext4_feature_unsupported', failedJobId: VJ, retryable: false }, { failedJobId: VJ, transient: false }],
    ['an unhandled ext4 feature on the head charges no job: the queue backs off whole', 'ext4_feature_unsupported: volfs: ext4 feature the host does not handle: encrypt',
      { code: 'ext4_feature_unsupported', retryable: false }, { failedJobId: null, transient: true }],
    ['the gateway marks an outage retryable', 'volgw: merge job x: GET blocks/ab: connection reset', { code: 'unavailable', retryable: true }, { failedJobId: null, transient: true }],
    ['no gateway on the host yet', 'this host serves no volume gateway', null, { failedJobId: null, transient: true }],
    ['the hand-off to the CP failed', 'volgw: merge complete: connection refused', null, { failedJobId: null, transient: true, guessed: true }],
    ['the reaper timed the command out', 'command exceeded its visibility timeout', null, { failedJobId: null, transient: true }],
    ['the gateway host was lost', 'gateway host lost before the merge finished', null, { failedJobId: null, transient: true }],
    ['an unnamed content error', 'fsck-ro: image is corrupt', null, { failedJobId: null, transient: false }],
    // A broken host resolver, from a gateway that did not classify it: a
    // lone job was parked for this on the rig.
    ['the host resolver is down', 'volgw: base image: volimg: load x/image.json: Get "https://s3/x": dial tcp: lookup s3 on [fd7a::53]:53: server misbehaving',
      null, { failedJobId: null, transient: true, guessed: true }],
  ];
  for (const [name, err, result, want] of cases) test(name, () => expect(classifyMergeFailure(err, result)).toEqual(want));
});

describe('planMergeFailure', () => {
  const jobs = range(3).map(({ notBefore: _n, ...j }) => j);
  test('only the named job is charged; the rest go straight back', () => {
    const got = planMergeFailure(jobs, { failedJobId: 'j2', transient: false }, 'bad', NOW);
    expect(got).toEqual([
      { id: 'j1', state: 'pending', attempts: 0, failures: 0, notBefore: null, error: null },
      { id: 'j2', state: 'pending', attempts: 1, failures: 0, notBefore: NOW + mergeBackoffMs(1), error: 'bad' },
      { id: 'j3', state: 'pending', attempts: 0, failures: 0, notBefore: null, error: null },
    ]);
  });
  test('an outage charges no one and backs everyone off', () => {
    const got = planMergeFailure(jobs, { failedJobId: 'j2', transient: true }, 'S3 503', NOW);
    expect(got.every((u) => u.state === 'pending' && u.attempts === 0 && u.failures === 1 && u.notBefore === NOW + mergeBackoffMs(1))).toBe(true);
  });
  test('an outage never parks a job, however long it lasts', () => {
    const got = planMergeFailure([{ id: 'j1', seq: 1, attempts: 0, failures: 40 }], { failedJobId: null, transient: true }, 'down', NOW);
    expect(got[0]).toMatchObject({ state: 'pending', attempts: 0, failures: 41 });
  });
  test('an unnamed failure of a lone job is that job\'s', () => {
    const got = planMergeFailure([{ id: 'j1', seq: 1, attempts: 0, failures: 0 }], { failedJobId: null, transient: false }, 'corrupt', NOW);
    expect(got[0]).toMatchObject({ state: 'pending', attempts: 1 });
  });
  test('an unnamed failure of a batch blames no one (the batch shrinks instead)', () => {
    const got = planMergeFailure(jobs, { failedJobId: null, transient: false }, 'corrupt', NOW);
    expect(got.every((u) => u.state === 'pending' && u.attempts === 0 && u.failures === 1)).toBe(true);
  });
  test('text that only reads like an outage stops protecting a lone job after MERGE_MAX_UNATTRIBUTED failures', () => {
    const f = classifyMergeFailure('volgw: internal error', null);
    const early = planMergeFailure([{ id: 'j1', seq: 1, attempts: 0, failures: MERGE_MAX_UNATTRIBUTED - 2 }], f, 'internal error', NOW);
    expect(early[0]).toMatchObject({ state: 'pending', attempts: 0, failures: MERGE_MAX_UNATTRIBUTED - 1 });
    let job = { id: 'j1', seq: 1, attempts: 0, failures: MERGE_MAX_UNATTRIBUTED - 1 };
    for (let i = 1; i <= MERGE_MAX_ATTEMPTS; i++) {
      const [u] = planMergeFailure([job], f, 'internal error', NOW);
      expect(u!.attempts).toBe(i);
      if (i === MERGE_MAX_ATTEMPTS) expect(u!.state).toBe('failed');
      job = { ...job, attempts: u!.attempts };
    }
  });
  test('an outage the gateway names is never charged, even alone and past the text bound', () => {
    const got = planMergeFailure([{ id: 'j1', seq: 1, attempts: 0, failures: 200 }], classifyMergeFailure('S3 down', { retryable: true }), 'down', NOW);
    expect(got[0]).toMatchObject({ state: 'pending', attempts: 0, failures: 201 });
  });
  test(`a job blamed ${MERGE_MAX_ATTEMPTS} times is parked, and only that job`, () => {
    const got = planMergeFailure([{ id: 'j1', seq: 1, attempts: MERGE_MAX_ATTEMPTS - 1, failures: 0 }, { id: 'j2', seq: 2, attempts: 0, failures: 0 }],
      { failedJobId: 'j1', transient: false }, 'ENOSPC', NOW);
    expect(got.map((u) => [u.id, u.state])).toEqual([['j1', 'failed'], ['j2', 'pending']]);
  });
});

describe('selectMergeBatch', () => {
  const ids = (r: { batch: QueuedJob[] }) => r.batch.map((j) => j.id);
  test('a clean FIFO goes out 64 at a time, oldest first', () => {
    const r = selectMergeBatch(range(70).reverse(), NOW);
    expect(r.batch.length).toBe(64);
    expect(r.batch[0]!.id).toBe('j1');
  });
  test('nothing goes out while the head backs off, even if later jobs could', () => {
    expect(selectMergeBatch([J(1, { notBefore: NOW + 5 }), J(2)], NOW)).toEqual({ batch: [], retryAt: NOW + 5 });
  });
  test('a blamed head runs alone', () => {
    expect(ids(selectMergeBatch([J(1, { attempts: 1 }), J(2), J(3)], NOW))).toEqual(['j1']);
  });
  test('the batch stops short of a blamed job so the jobs before it still merge', () => {
    expect(ids(selectMergeBatch([J(1), J(2), J(3, { attempts: 2 }), J(4)], NOW))).toEqual(['j1', 'j2']);
  });
  test('a later job that must still wait ends the batch: the jobs before it go, none after it overtakes it', () => {
    // A fast-acked side commit whose blocks are not in S3 yet waits like a
    // job backing off (commits.ts dispatchMerge), so FIFO holds.
    const r = selectMergeBatch([J(1), J(2), J(3, { notBefore: NOW + 4_000 }), J(4), J(5)], NOW);
    expect(ids(r)).toEqual(['j1', 'j2']);
    expect(r.retryAt).toBeNull();
  });
  test('each unattributed failure halves the batch until the culprit is alone', () => {
    expect(selectMergeBatch(range(64, { failures: 1 }), NOW).batch.length).toBe(32);
    expect(selectMergeBatch(range(64, { failures: 3 }), NOW).batch.length).toBe(8);
    expect(selectMergeBatch(range(64, { failures: 9 }), NOW).batch.length).toBe(1);
  });
});

test('a merge whose gateway agent restarted under it is an outage', () => {
  expect(classifyMergeFailure('host agent restarted while this was running', null)).toEqual({ failedJobId: null, transient: true });
});

// Prod 2026-10-28: a merge killed at its 600 s deadline ("volfs remove: helper
// gone: write |1: broken pipe") was retried at the same 600 s forever. Its
// deadline now doubles per failure (mergeVisibilityTimeoutS), and a lone job
// that still runs past the capped one is parked instead of retried at 4 h a try.
describe('a merge past its deadline', () => {
  const host = `volgw: merge job ${VJ}: remove a.json: volfs remove: helper stopped: merge ran past the control plane's 600s deadline: context deadline exceeded`;
  test('is recognised from the gateway and from the reaper', () => {
    expect(classifyMergeFailure(host, { code: 'unavailable', retryable: true, reason: 'deadline' })).toEqual({ failedJobId: VJ, transient: true, deadline: true });
    expect(classifyMergeFailure('x [reconcile: in_progress past visibility_timeout, host-agent crash?]', null).deadline).toBe(true);
    expect(classifyMergeFailure('gateway host lost before the merge finished', null).deadline).toBeUndefined();
  });
  test('charges no one while the deadline can still grow', () => {
    const f = classifyMergeFailure(host, { code: 'unavailable', retryable: true, reason: 'deadline' });
    for (let k = 0; k < MERGE_MAX_DEADLINE_FAILURES; k++) {
      const [u] = planMergeFailure([J(1, { failures: k })], f, 'x', NOW);
      expect(u).toMatchObject({ state: 'pending', attempts: 0, failures: k + 1 });
    }
    expect(planMergeFailure(range(4, { failures: MERGE_MAX_DEADLINE_FAILURES }), f, 'x', NOW).every((u) => u.state === 'pending')).toBe(true);
  });
  test('parks a lone job that ran past the largest deadline', () => {
    const f = classifyMergeFailure(host, { code: 'unavailable', retryable: true, reason: 'deadline' });
    expect(planMergeFailure([J(1, { failures: MERGE_MAX_DEADLINE_FAILURES })], f, 'x', NOW)).toEqual([
      { id: 'j1', state: 'failed', attempts: 1, failures: MERGE_MAX_DEADLINE_FAILURES + 1, error: 'x' },
    ]);
  });
  test('parks a lone job at once when its try already had the whole 4 h cap', () => {
    // An extended merge reaches the cap on its first try: six more 4 h tries
    // would hold the volume's lock and FIFO for a day before it parked.
    const f = { ...classifyMergeFailure(host, { code: 'unavailable', retryable: true, reason: 'deadline' }), atCap: true };
    expect(planMergeFailure([J(1, { failures: 0 })], f, 'x', NOW)).toEqual([
      { id: 'j1', state: 'failed', attempts: 1, failures: 1, error: 'x' },
    ]);
    // A batch at the cap is still split first, and below it a lone job retries.
    expect(planMergeFailure(range(4), f, 'x', NOW).every((u) => u.state === 'pending')).toBe(true);
    expect(planMergeFailure([J(1, { failures: 0 })], { ...f, atCap: false }, 'x', NOW)[0]!.state).toBe('pending');
  });
  test('the batch is down to one job by then', () => {
    expect(selectMergeBatch(range(64, { failures: MERGE_MAX_DEADLINE_FAILURES }), NOW).batch).toHaveLength(1);
  });
});

// Prod 2026-10-30: a busy drive's 16-job batch ran past its 600 s deadline,
// came back as 16 jobs (64 >> 2) with 1200 s, then 2400 s, and its volume's
// FIFO stood still for an hour. A batch past its deadline is halved from its
// own size, down to one job.
describe('a batch past its deadline is split', () => {
  const f = classifyMergeFailure('merge ran past the control plane\'s 600s deadline', { code: 'unavailable', retryable: true, reason: 'deadline' });
  const resend = (q: QueuedJob[], n: number) => {
    const batch = selectMergeBatch(q, NOW).batch.slice(0, n);
    const ups = planMergeFailure(batch, f, 'x', NOW);
    return q.map((j) => {
      const u = ups.find((x) => x.id === j.id);
      return u && u.state === 'pending' ? { ...j, failures: u.failures, attempts: u.attempts, notBefore: null } : j;
    });
  };
  test('16 then 8, 4, 2, 1', () => {
    let q = range(30);
    q = resend(q, 16);
    const sizes: number[] = [];
    for (let k = 0; k < 4; k++) {
      const n = selectMergeBatch(q, NOW).batch.length;
      sizes.push(n);
      q = resend(q, n);
    }
    expect(sizes).toEqual([8, 4, 2, 1]);
  });
  test('halvingFailures', () => {
    expect([1, 2, 3, 16, 64].map(halvingFailures)).toEqual([0, 6, 6, 3, 1]);
  });
  test('an outage is not a reason to split', () => {
    const outage = classifyMergeFailure('gateway host lost before the merge finished', null);
    expect(planMergeFailure(range(16), outage, 'x', NOW).every((u) => u.failures === 1)).toBe(true);
  });
});

describe('an ext4 refusal of the head', () => {
  test('charges and parks no job, however often it repeats: the whole queue backs off', () => {
    const f = classifyMergeFailure('ext4_feature_unsupported: volfs: ext4 feature the host does not handle: casefold', { code: 'ext4_feature_unsupported', retryable: false });
    let jobs = range(3).map(({ notBefore: _n, ...j }) => j);
    for (let i = 0; i < 20; i++) {
      const up = planMergeFailure(jobs, f, 'ext4', NOW);
      expect(up.every((u) => u.state === 'pending' && u.attempts === 0 && u.notBefore !== null)).toBe(true);
      jobs = jobs.map((j, k) => ({ ...j, failures: up[k]!.failures }));
    }
  });
});
