// judgeHealth: every verdict GET /v1/volumes/:v/health can give, from facts
// alone. The database side (what gatherHealth reads, and that it writes
// nothing) is health.int.test.ts.
import { describe, expect, mock, test } from 'bun:test';
import type { HealthFacts, IntentFact, JobFact, MountFact } from './health';
// judgeHealth needs no database: the client module is stubbed so importing
// health.ts opens no connection (its import-time pool probe would otherwise
// reach whatever DATABASE_URL names, or the default local Postgres).
mock.module('../db/client', () => ({ db: {}, dbControl: {}, sql: () => [], sqlControl: () => [], url: '' }));
const { HEALTH_LIMITS, intentKind, judgeHealth, lockView, serializeHealth } = await import('./health');

const NOW = Date.parse('2026-10-26T12:00:00Z');
const ago = (s: number) => new Date(NOW - s * 1000);

function facts(over: Partial<HealthFacts> = {}): HealthFacts {
  return {
    volume: { id: 'vol_1', headCommitId: 'vc_head', commitSeq: 10, durableSeq: 10, lastCommitAt: ago(30), syncMode: 'git' },
    gateway: { hostId: 'h1', healthy: true, probe: 'ok', lock: { held: false, op: null, since: null, heldMs: 0, waiters: 0 }, uploads: [] },
    intents: { total: 0, rows: [] },
    merge: { pending: 0, running: 0, parked: 0, oldestPending: null, runningJob: null, runningCommand: null, oldestParked: null },
    mounts: { total: 0, rows: [] },
    blocks: { pending: 0, commits: 0, oldest: null, hosts: [], lost: 0, lastLost: null },
    ...over,
  };
}

const intent = (o: Partial<IntentFact>): IntentFact => ({
  id: 'vi_1', hostId: 'h1', mountId: null, uploadId: null, commitId: 'vc_i', createdAt: ago(10), leaseExpiresAt: new Date(NOW + 600_000), pendingBytes: 0, ...o,
});
const job = (o: Partial<JobFact>): JobFact => ({
  id: 'vj_1', seq: 1, state: 'pending', createdAt: ago(10), attempts: 0, failures: 0, notBefore: null, error: null, commandId: null, ...o,
});
const mount = (o: Partial<MountFact>): MountFact => ({
  id: 'vm_1', sandboxId: 'sbx_1', hostId: 'h1', mountPath: '/home/dev', state: 'mounted', readOnly: false, mountedCommitId: 'vc_head',
  pinnedCommitId: null, lastCommitAt: null, updatedAt: ago(10), error: null, shareEffective: 'private', behind: 0, behindSince: null, command: null, ...o,
});
const codes = (f: HealthFacts) => judgeHealth(f, NOW).reasons.map((r) => r.code);

describe('judgeHealth', () => {
  test('a quiet volume is ok, with no reason', () => {
    const v = judgeHealth(facts(), NOW);
    expect(v).toMatchObject({ status: 'ok', reason: null, reasons: [] });
    expect(v.lock).toEqual({ source: 'gateway', held: false, holder: null, waiters: 0 });
  });

  test('ordinary traffic is ok: a merge running briefly, a write in flight, a fresh upload, a mount detaching', () => {
    const f = facts({
      gateway: { hostId: 'h1', healthy: true, probe: 'ok', lock: { held: true, op: 'merge', since: ago(3).toISOString(), heldMs: 3000, waiters: 1 }, uploads: [] },
      intents: { total: 2, rows: [intent({ id: 'vi_w' }), intent({ id: 'vi_u', uploadId: 'vu_1', createdAt: ago(60), leaseExpiresAt: new Date(NOW + 900_000) })] },
      merge: { pending: 3, running: 1, parked: 0, oldestPending: job({ id: 'vj_2', seq: 2 }), runningJob: job({ state: 'running', commandId: 'cmd_1' }),
        runningCommand: { id: 'cmd_1', hostId: 'h1', status: 'in_progress', createdAt: ago(4), pickedAt: ago(3), finishedAt: null }, oldestParked: null },
      mounts: { total: 1, rows: [mount({ state: 'unmounting', updatedAt: ago(20), command: { id: 'cmd_u', op: 'volume.unmount', status: 'in_progress', createdAt: ago(20), pickedAt: ago(19) } })] },
      blocks: { pending: 4, commits: 1, oldest: ago(5), hosts: ['h1'], lost: 0, lastLost: null },
    });
    expect(judgeHealth(f, NOW)).toMatchObject({ status: 'ok', reason: null, reasons: [] });
  });

  test('home-stuck-20261025: a stale upload intent, a held gateway lock and a mount stuck unmounting each get their reason', () => {
    const f = facts({
      gateway: { hostId: 'h1', healthy: true, probe: 'ok', lock: { held: true, op: 'upload_commit', since: ago(5400).toISOString(), heldMs: 5_400_000, waiters: 3 }, uploads: [] },
      intents: { total: 1, rows: [intent({ id: 'vi_up', uploadId: 'vu_stale', createdAt: ago(3 * 3600), leaseExpiresAt: ago(3600) })] },
      mounts: { total: 1, rows: [mount({ id: 'vm_home', state: 'unmounting', updatedAt: ago(1800) })] },
    });
    const v = judgeHealth(f, NOW);
    expect(v.status).toBe('stuck');
    expect(v.reasons.map((r) => r.code).sort()).toEqual(['gateway_lock_held', 'mount_stuck_unmounting', 'upload_intent_stale']);
    expect(v.reasons.every((r) => r.severity === 'stuck')).toBe(true);
    // The worst first: the oldest of the stuck reasons.
    expect(v.reason).toBe('upload_intent_stale');
    const lock = v.reasons.find((r) => r.code === 'gateway_lock_held')!;
    expect(lock.message).toContain('an upload commit');
    expect(lock.message).toContain('3 calls wait behind it');
    expect(lock.ref).toMatchObject({ kind: 'upload_commit', source: 'gateway', host_id: 'h1' });
    expect(lock.age_seconds).toBe(5400);
    expect(v.reasons.find((r) => r.code === 'upload_intent_stale')!.ref).toMatchObject({ intent_id: 'vi_up', upload_id: 'vu_stale' });
    expect(v.reasons.find((r) => r.code === 'mount_stuck_unmounting')!.message).toContain('no host command is working on it');
  });

  test('without the gateway the lock holder is inferred: an in-progress merge, else the oldest write in flight', () => {
    const merging = facts({
      gateway: { hostId: 'h1', healthy: true, probe: 'unsupported' },
      intents: { total: 1, rows: [intent({ id: 'vi_w', createdAt: ago(200) })] },
      merge: { pending: 2, running: 1, parked: 0, oldestPending: job({ id: 'vj_2' }), runningJob: job({ state: 'running', commandId: 'cmd_m' }),
        runningCommand: { id: 'cmd_m', hostId: 'h1', status: 'in_progress', createdAt: ago(310), pickedAt: ago(300), finishedAt: null }, oldestParked: null },
    });
    const v = judgeHealth(merging, NOW);
    expect(v.lock).toMatchObject({ source: 'inferred', held: true, waiters: 1, holder: { kind: 'merge', id: 'vj_1', host_id: 'h1', age_seconds: 300 } });
    expect(v).toMatchObject({ status: 'stuck', reason: 'gateway_lock_held' });
    expect(v.reasons[0]!.message).toContain('(inferred)');

    // A write the control plane gave up on holds nothing: it is its own, lesser reason.
    const abandoned = facts({ gateway: { hostId: 'h1', healthy: true, probe: 'unreachable', error: 'no answer in 1500 ms' },
      intents: { total: 2, rows: [intent({ id: 'vi_old', createdAt: ago(HEALTH_LIMITS.writeAbandonedS + 5) }), intent({ id: 'vi_new', commitId: 'vc_new', createdAt: ago(130) })] } });
    const a = judgeHealth(abandoned, NOW);
    expect(a.lock.holder).toMatchObject({ kind: 'write', id: 'vc_new', age_seconds: 130 });
    expect(a.reasons.map((r) => r.code)).toEqual(['gateway_lock_held', 'write_intent_stale', 'gateway_probe_failed']);
  });

  test('a lock held for less than the limit is not a reason', () => {
    const f = facts({ gateway: { hostId: 'h1', healthy: true, probe: 'ok', lock: { held: true, op: 'write', since: ago(119).toISOString(), heldMs: 119_000, waiters: 5 }, uploads: [] } });
    expect(judgeHealth(f, NOW).status).toBe('ok');
  });

  test('an upload is stale past its lease plus the reaper grace, or past its longest life', () => {
    const lapsed = (s: number) => facts({ intents: { total: 1, rows: [intent({ uploadId: 'vu', createdAt: ago(1200), leaseExpiresAt: ago(s) })] } });
    expect(codes(lapsed(HEALTH_LIMITS.lapsedGraceS - 1))).toEqual([]);
    expect(codes(lapsed(HEALTH_LIMITS.lapsedGraceS))).toEqual(['upload_intent_stale']);
    const old = facts({ intents: { total: 1, rows: [intent({ uploadId: 'vu', createdAt: ago(3 * 3600), leaseExpiresAt: new Date(NOW + 60_000) })] } });
    expect(codes(old)).toEqual(['upload_intent_stale']);
  });

  test('a mount commit intent past its lease is degraded, not stuck', () => {
    const f = facts({ intents: { total: 1, rows: [intent({ mountId: 'vm_1', leaseExpiresAt: ago(600) })] } });
    expect(judgeHealth(f, NOW)).toMatchObject({ status: 'degraded', reason: 'commit_intent_stale' });
    expect(intentKind({ mountId: 'vm_1', uploadId: null })).toBe('mount_commit');
  });

  test('the merge queue: a lost command, a command nobody picked up, a queue nobody dispatches, a backoff, a parked job', () => {
    const lost = facts({ merge: { pending: 4, running: 1, parked: 0, oldestPending: job({ id: 'vj_2' }), runningJob: job({ state: 'running', commandId: 'cmd_x' }),
      runningCommand: { id: 'cmd_x', hostId: 'h1', status: 'failed', createdAt: ago(900), pickedAt: ago(899), finishedAt: ago(600) }, oldestParked: null } });
    expect(judgeHealth(lost, NOW)).toMatchObject({ status: 'stuck', reason: 'merge_queue_stalled' });
    expect(judgeHealth(lost, NOW).reasons[0]!.message).toContain('ended failed');

    const gone = facts({ merge: { ...lost.merge, runningCommand: null } });
    expect(judgeHealth(gone, NOW).reasons[0]!.message).toContain('is gone');

    const unclaimed = facts({ merge: { ...lost.merge, runningCommand: { id: 'cmd_x', hostId: 'h1', status: 'pending', createdAt: ago(HEALTH_LIMITS.mergeUnclaimedS), pickedAt: null, finishedAt: null } } });
    expect(codes(unclaimed)).toEqual(['merge_queue_stalled']);

    // The gateway answers and no merge holds its lock: the host lost the command.
    const forgotten = facts({ merge: { ...lost.merge, runningCommand: { id: 'cmd_x', hostId: 'h1', status: 'in_progress', createdAt: ago(300), pickedAt: ago(299), finishedAt: null } } });
    expect(codes(forgotten)).toEqual(['merge_queue_stalled']);
    expect(judgeHealth(forgotten, NOW).reasons[0]!.message).toContain('not merging');
    // Queued behind a write that holds the lock: not lost, and not this reason.
    const queued = facts({ ...forgotten, gateway: { hostId: 'h1', healthy: true, probe: 'ok', lock: { held: true, op: 'write', since: ago(30).toISOString(), heldMs: 30_000, waiters: 1 }, uploads: [] } });
    expect(codes(queued)).toEqual([]);

    const idle = facts({ merge: { pending: 2, running: 0, parked: 0, oldestPending: job({ createdAt: ago(HEALTH_LIMITS.mergeStalledS) }), runningJob: null, runningCommand: null, oldestParked: null } });
    expect(codes(idle)).toEqual(['merge_queue_stalled']);

    const backing = facts({ merge: { ...idle.merge, oldestPending: job({ createdAt: ago(900), notBefore: new Date(NOW + 60_000), failures: 3, error: 'timeout' }) } });
    expect(judgeHealth(backing, NOW)).toMatchObject({ status: 'ok', reasons: [{ code: 'merge_backing_off', severity: 'notice' }] });

    const parked = facts({ merge: { pending: 0, running: 0, parked: 2, oldestPending: null, runningJob: null, runningCommand: null, oldestParked: job({ state: 'failed', error: 'bad image' }) } });
    expect(judgeHealth(parked, NOW)).toMatchObject({ status: 'degraded', reason: 'merge_job_parked' });
  });

  test('mounts: each stuck transition by its own limit, unflushed and lost are degraded, a stale writer is a notice', () => {
    const at = (state: string, s: number) => facts({ mounts: { total: 1, rows: [mount({ state, updatedAt: ago(s) })] } });
    expect(codes(at('pending', HEALTH_LIMITS.mountPendingS - 1))).toEqual([]);
    expect(codes(at('pending', HEALTH_LIMITS.mountPendingS))).toEqual(['mount_stuck_pending']);
    expect(codes(at('pulling', HEALTH_LIMITS.mountPullingS))).toEqual(['mount_stuck_pulling']);
    expect(codes(at('unmounting', HEALTH_LIMITS.mountUnmountingS - 1))).toEqual([]);
    expect(codes(at('unmounting', HEALTH_LIMITS.mountUnmountingS))).toEqual(['mount_stuck_unmounting']);
    expect(judgeHealth(at('unflushed', 5), NOW)).toMatchObject({ status: 'degraded', reason: 'mount_unflushed' });
    expect(judgeHealth(at('lost', 5), NOW)).toMatchObject({ status: 'degraded', reason: 'mount_lost' });
    expect(codes(at('parked', 99_999))).toEqual([]);

    const stale = facts({ mounts: { total: 2, rows: [
      mount({ id: 'vm_w', behind: 3, behindSince: ago(600) }),
      mount({ id: 'vm_r', readOnly: true, behind: 9, behindSince: ago(600) }),
    ] } });
    const v = judgeHealth(stale, NOW);
    expect(v).toMatchObject({ status: 'ok', reason: null });
    expect(v.reasons).toHaveLength(1);
    expect(v.reasons[0]).toMatchObject({ code: 'mount_stale', severity: 'notice', age_seconds: 600, ref: { mount_id: 'vm_w', mounted_commit_id: 'vc_head' } });
    expect(v.reasons[0]!.message).toEndWith('is 3 commits behind the head on changes it did not write; pull it before it commits');
  });

  test('a stale writer whose last sync says why: the message names the open database, or the failure', () => {
    const says = (o: Partial<MountFact>) => judgeHealth(facts({ mounts: { total: 1, rows: [mount({ behind: 3, behindSince: ago(600), ...o })] } }), NOW).reasons.map((r) => r.message);
    const open = (path: string) => says({ lastSync: { openDatabase: path, error: null } });
    const start = 'mount vm_1 (/home/dev on sbx_1) is 3 commits behind the head on changes it did not write: ';
    expect(open('app/notes.db')).toEqual([`${start}a program in the sandbox has the database /home/dev/app/notes.db open, and its newer version waits until the program closes it`]);
    expect(says({ lastSync: { openDatabase: null, error: 'guest did not answer' } })).toEqual([`${start}its last sync failed: guest did not answer`]);
    expect(says({ lastSync: { openDatabase: null, unsureDatabase: 'app/notes.db', error: null } }))
      .toEqual([`${start}it could not be told whether a program in the sandbox has the database /home/dev/app/notes.db open, so its newer version waits; it is tried again every minute`]);
    // The name is the guest's: one visible line, cut to a length.
    expect(open('a\nb\u202e\u0007\u2028.db')[0]).toContain('/home/dev/a?b???.db open');
    expect(open('\u{1f600}'.repeat(4000))[0]!.length).toBeLessThan(700);
    // At the head there is nothing to say.
    expect(says({ behind: 0, behindSince: null, lastSync: { openDatabase: 'app/notes.db', error: null } })).toEqual([]);
  });

  test('fast-acked blocks: stuck past the limit is degraded, a recent loss is a notice', () => {
    expect(codes(facts({ blocks: { pending: 9, commits: 2, oldest: ago(HEALTH_LIMITS.pendingBlocksS - 1), hosts: ['h1'], lost: 0, lastLost: null } }))).toEqual([]);
    const f = facts({ blocks: { pending: 9, commits: 2, oldest: ago(HEALTH_LIMITS.pendingBlocksS), hosts: ['h1'], lost: 4, lastLost: ago(3600) } });
    expect(judgeHealth(f, NOW)).toMatchObject({ status: 'degraded', reason: 'fast_ack_blocks_stuck' });
    expect(codes(f)).toEqual(['fast_ack_blocks_stuck', 'fast_ack_lost']);
    expect(codes(facts({ blocks: { pending: 0, commits: 0, oldest: null, hosts: [], lost: 4, lastLost: ago(8 * 86_400) } }))).toEqual([]);
  });

  test('ext4 features a writer turned on: the files-path ones are degraded, fast_commit a notice, every writer as one set, never stuck', () => {
    const r = (mountId: string, features: any[], at = ago(60)) => ({ at, hostId: 'h1', mountId, features });
    const fc = judgeHealth(facts({ ext4: [r('vm_1', ['fast_commit'])] }), NOW);
    expect(fc.status).toBe('ok');
    expect(fc.reasons.map((x) => [x.code, x.severity])).toEqual([['ext4_fast_commit_on', 'notice']]);
    expect(fc.reasons[0]!.message).toContain('tune2fs -O ^fast_commit');
    for (const f of ['inline_data', 'encrypt', 'casefold']) {
      const v = judgeHealth(facts({ ext4: [r('vm_1', [f])] }), NOW);
      expect(v.status, f).toBe('degraded');
      expect(v.reasons.map((x) => [x.code, x.severity]), f).toEqual([['ext4_files_api_refused', 'degraded']]);
      expect(v.reasons[0]!.message, f).toContain(`has ${f} on`);
      expect(v.reasons[0]!.message, f).toContain('refused with 409 ext4_feature_unsupported');
      expect(v.reasons[0]!.ref, f).toMatchObject({ mounts: 'vm_1', features: f });
    }
    // Two writers: the union, each named; one writer's none (absent here: reads skip it) hides nothing.
    const two = judgeHealth(facts({ ext4: [r('vm_a', ['encrypt']), r('vm_b', ['casefold', 'fast_commit'])] }), NOW);
    expect(two.reasons.map((x) => x.code)).toEqual(['ext4_files_api_refused', 'ext4_fast_commit_on']);
    expect(two.reasons[0]!.message).toContain('has encrypt, casefold on');
    expect(two.reasons[0]!.ref).toMatchObject({ mounts: 'vm_a,vm_b', features: 'fast_commit,encrypt,casefold' });
    // A live writer's set stands however old (gatherHealth keeps only live and recent writers); none: nothing.
    expect(codes(facts({ ext4: [r('vm_1', ['encrypt'], ago(30 * 86_400))] }))).toEqual(['ext4_files_api_refused']);
    expect(codes(facts({ ext4: [] }))).toEqual([]);
  });

  test('a fenced writer that dropped unsaved writes is a notice naming what it dropped, for a week', () => {
    const drop = { at: ago(600), hostId: 'h_old', sandboxId: 'sbx_1', mountId: 'vm_1', generation: 3, bytes: 24_576, blocks: 3, sinceCommitId: 'vc_9' };
    const f = facts({ fenced: [drop] });
    expect(judgeHealth(f, NOW)).toMatchObject({ status: 'ok', reason: null });
    const [r] = judgeHealth(f, NOW).reasons;
    expect(r).toMatchObject({
      code: 'mount_fenced_writes_dropped', severity: 'notice', age_seconds: 600,
      ref: { mount_id: 'vm_1', sandbox_id: 'sbx_1', host_id: 'h_old', generation: 3, dropped_bytes: 24_576, dropped_blocks: 3, since_commit_id: 'vc_9' },
    });
    expect(r!.message).toBe('the writer of mount vm_1 (on sbx_1) was fenced at generation 3; 24576 bytes in 3 blocks unsaved since commit vc_9 were dropped');
    expect(codes(facts({ fenced: [{ ...drop, at: ago(HEALTH_LIMITS.lostRecentS) }] }))).toEqual([]);
    expect(codes(facts({ fenced: [] }))).toEqual([]);
  });

  test('an unhealthy gateway host is degraded: the next file call moves the volume', () => {
    const f = facts({ gateway: { hostId: 'h_dead', healthy: false, probe: 'skipped' } });
    expect(judgeHealth(f, NOW)).toMatchObject({ status: 'degraded', reason: 'gateway_unhealthy' });
    expect(codes(facts({ gateway: { hostId: null, healthy: false, probe: 'skipped' } }))).toEqual([]);
  });

  test('stuck outranks degraded outranks notice, then the oldest first', () => {
    const f = facts({
      gateway: { hostId: 'h1', healthy: true, probe: 'unreachable', error: 'x' },
      mounts: { total: 2, rows: [mount({ id: 'vm_a', state: 'unflushed', updatedAt: ago(9000) }), mount({ id: 'vm_b', state: 'pulling', updatedAt: ago(400) })] },
      intents: { total: 1, rows: [intent({ uploadId: 'vu', createdAt: ago(5000), leaseExpiresAt: ago(4000) })] },
    });
    expect(codes(f)).toEqual(['upload_intent_stale', 'mount_stuck_pulling', 'mount_unflushed', 'gateway_probe_failed']);
  });
});

describe('serializeHealth', () => {
  test('the public shape: intents by kind and whether the gateway still holds the plan, the queue depth, mounts with stale', () => {
    const f = facts({
      gateway: { hostId: 'h1', healthy: true, probe: 'ok', lock: { held: false, op: null, since: null, heldMs: 0, waiters: 0 },
        uploads: [{ uploadId: 'vu_here', commitId: 'vc_u', expiresAt: '', usedAt: '', ended: false }] },
      intents: { total: 60, rows: [
        intent({ id: 'vi_1', uploadId: 'vu_here', createdAt: ago(100) }),
        intent({ id: 'vi_2', uploadId: 'vu_gone', createdAt: ago(50) }),
        intent({ id: 'vi_3', uploadId: 'vu_other', hostId: 'h2', createdAt: ago(40) }),
        intent({ id: 'vi_4', mountId: 'vm_1', createdAt: ago(5) }),
      ] },
      merge: { pending: 2, running: 1, parked: 0, oldestPending: job({ id: 'vj_p' }), runningJob: job({ id: 'vj_r', state: 'running' }),
        runningCommand: { id: 'cmd', hostId: 'h1', status: 'in_progress', createdAt: ago(2), pickedAt: ago(1), finishedAt: null }, oldestParked: null },
      mounts: { total: 1, rows: [mount({ behind: 2, behindSince: ago(30) })] },
    });
    const out = serializeHealth(f, NOW);
    expect(out).toMatchObject({ volume_id: 'vol_1', status: 'ok', reason: null, checked_at: '2026-10-26T12:00:00.000Z' });
    expect(out.intents.open).toBe(60);
    expect(out.intents.oldest_age_seconds).toBe(100);
    expect(out.intents.items.map((i) => [i.kind, i.on_gateway])).toEqual([['upload', true], ['upload', false], ['upload', null], ['mount_commit', null]]);
    expect(out.merge_queue).toMatchObject({ depth: 3, pending: 2, running: 1, oldest: { job_id: 'vj_r' }, running_command: { command_id: 'cmd', status: 'in_progress' } });
    expect(out.mounts.items[0]).toMatchObject({ stale: true, commits_behind: 2, share_effective: 'private' });
    expect(out.gateway).toMatchObject({ host_id: 'h1', healthy: true, probe: 'ok', lock: { source: 'gateway', held: false } });
  });

  test('a pinned mount (or one without a mounted seq) has no staleness', () => {
    const out = serializeHealth(facts({ mounts: { total: 1, rows: [mount({ pinnedCommitId: 'vc_t', behind: null })] } }), NOW);
    expect(out.mounts.items[0]).toMatchObject({ stale: null, commits_behind: null });
  });

  test('lockView reports the gateway holder by its op', () => {
    const f = facts({ gateway: { hostId: 'h1', healthy: true, probe: 'ok', lock: { held: true, op: 'mutate', since: ago(7).toISOString(), heldMs: 7000, waiters: 0 }, uploads: [] } });
    expect(lockView(f, NOW)).toEqual({ source: 'gateway', held: true, waiters: 0, holder: { kind: 'mutate', id: null, host_id: 'h1', since: ago(7).toISOString(), age_seconds: 7 } });
  });
});
