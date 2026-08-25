// The orphan list answers "was this garbage when we looked?". Only revalidation
// answers "is it still?".
//
// The sweep freezes its live set, then LISTs the whole chunk store, then moves
// what it classified. In prod those three phases span 4–9 hours nightly, over
// 175k–366k chunks. A template build or stop-snapshot landing anywhere inside
// that window can DEDUP onto a classified chunk — the writer HEADs chunks/<sha>,
// gets a hit, uploads nothing, and publishes a manifest referencing a chunk this
// sweep is on its way to deleting. A HEAD does not move LastModified, so the
// 48 h safety window never saw it either.
//
// The file's original argument was that the trash NAMESPACE made this unraceable
// because "a concurrent writer HEAD-misses and simply re-uploads". That only
// covers a writer whose HEAD lands AFTER the move. Measured on the prod bucket
// 2026-08-08: of 27,875 SHAs quarantined while still referenced, 27,866 had no
// live copy left — the re-upload rescue had fired for NINE, 0.03%, and left
// 822 of 1,642 template manifests readable only through the reader's fallback.
//
// So the orphan list is re-checked against manifests published since it was
// built, before every batch. These tests pin the two properties that make that
// worth anything: it runs before the FIRST batch (which is what retires the
// hours-long LIST window), and a revalidation that cannot answer STOPS the run.

import { test, expect, describe } from 'bun:test';
import {
  quarantineInBatches, isNewReference,
  SAFETY_WINDOW_MS, DEDUP_REFRESH_MAX_AGE_MS, MAX_SWEEP_DURATION_MS,
  SWEEP_DURATION_ABORT, sweepDurationAbort,
  MAX_QUARANTINE_PER_RUN, newQuarantinePlan, addToQuarantinePlan,
  CAS_GC_CATCH_UP_DELAY_MS, nextCasGcSchedule,
  newSweepLeaseGuard, SWEEP_LEASE_ABORT,
  mergeQuarantineStop, quarantineStopKind,
} from './casGC';

const SHA = (n: number) => n.toString(16).padStart(64, '0');
const keysFor = (shas: string[]) => shas.map((s) => `local/chunks/${s.slice(0, 2)}/${s}`);

const shas = Array.from({ length: 1200 }, (_, i) => SHA(i));
const keys = keysFor(shas);
const sizes = keys.map(() => 1024);

/** The live-again set, in the shape quarantineInBatches consumes. */
const relive = (members: string[]) => {
  const s = new Set(members);
  return { has: (sha: string) => s.has(sha) };
};

describe('the live set is re-asked while the sweep runs', () => {
  test('THE RACE: a chunk referenced since classification is skipped, not moved', async () => {
    const moved: string[] = [];
    const r = await quarantineInBatches({
      keys, sizes, batchSize: 500, concurrency: 4,
      gate: async () => ({ ok: true }),
      revalidate: async () => relive([shas[7]!, shas[900]!]),
      move: async (k) => { moved.push(k); return true; },
    });
    expect(r.skippedRelive).toBe(2);
    expect(r.moved).toBe(1198);
    // Not merely uncounted — never handed to the mover at all. The mover is the
    // only thing in this sweep that destroys anything.
    expect(moved).not.toContain(keys[7]);
    expect(moved).not.toContain(keys[900]);
  });

  test('revalidation runs before the FIRST batch, not just between them', async () => {
    // This is the whole point. Everything in the orphan list was classified by a
    // LIST that finished up to 4.8 h ago in prod; checking only from batch 2
    // onward would license the first 500 moves against that stale judgement.
    let checks = 0, movesBeforeFirstCheck = 0;
    await quarantineInBatches({
      keys, sizes, batchSize: 500, concurrency: 4,
      gate: async () => ({ ok: true }),
      revalidate: async () => { checks++; return relive([]); },
      move: async () => { if (checks === 0) movesBeforeFirstCheck++; return true; },
    });
    expect(movesBeforeFirstCheck).toBe(0);
    expect(checks).toBe(3); // one per batch
  });

  test('a revalidation that THROWS stops the run, keeping what already moved', async () => {
    // Fail-closed, like every other enumeration failure in this file. A manifest
    // we could not read may reference any chunk in the remaining list, so
    // carrying on is the under-inclusive live set that deletes data.
    let checks = 0;
    const r = await quarantineInBatches({
      keys, sizes, batchSize: 500, concurrency: 4,
      gate: async () => ({ ok: true }),
      revalidate: async () => {
        if (++checks > 1) throw new Error('manifest fetch failed');
        return relive([]);
      },
      move: async () => true,
    });
    expect(r.moved).toBe(500);              // the batch that was licensed
    expect(r.stoppedBy).toContain('revalidation failed');
    expect(r.stoppedBy).toContain('fail-closed');
  });

  test('a revalidation failure on the FIRST batch moves nothing', async () => {
    let moves = 0;
    const r = await quarantineInBatches({
      keys, sizes, batchSize: 500, concurrency: 4,
      gate: async () => ({ ok: true }),
      revalidate: async () => { throw new Error('live-manifest query failed'); },
      move: async () => { moves++; return true; },
    });
    expect(moves).toBe(0);
    expect(r.moved).toBe(0);
    expect(r.stoppedBy).toBeTruthy();
  });

  test('the live-again set is cumulative — a chunk protected once stays protected', async () => {
    // The real closure keeps adding to ONE set across batches. If a later
    // revalidation returned only its own delta, a chunk that came alive during
    // batch 1 would be moved when batch 3 reached it — and batch 3 is two hours
    // later in prod, which is the whole span this guard exists to cover.
    //
    // 510 lands in batch 2 and 1100 in batch 3; both are learned at the FIRST
    // check and must survive to the batch that reaches them.
    const grown: string[] = [];
    const moved: string[] = [];
    const r = await quarantineInBatches({
      keys, sizes, batchSize: 500, concurrency: 4,
      gate: async () => ({ ok: true }),
      revalidate: async () => {
        if (!grown.length) grown.push(shas[510]!, shas[1100]!);
        return relive([...grown]);
      },
      move: async (k) => { moved.push(k); return true; },
    });
    expect(r.skippedRelive).toBe(2);
    expect(r.moved).toBe(1198);
    expect(moved).not.toContain(keys[510]);
    expect(moved).not.toContain(keys[1100]);
  });

  test('no revalidate hook keeps the pre-existing behaviour', async () => {
    // The gate tests and every existing caller pass no hook; they must not start
    // skipping anything.
    const r = await quarantineInBatches({
      keys, sizes, batchSize: 500, concurrency: 4,
      gate: async () => ({ ok: true }),
      move: async () => true,
    });
    expect(r.moved).toBe(1200);
    expect(r.skippedRelive).toBe(0);
  });

  test('the gate is consulted before the revalidation, so a closed fleet costs nothing', async () => {
    // Revalidation re-reads manifests out of S3. A sweep that is not allowed to
    // move anything must not pay for that.
    let revals = 0;
    const r = await quarantineInBatches({
      keys, sizes, batchSize: 500, concurrency: 4,
      gate: async () => ({ ok: false, reason: 'no ready hosts' }),
      revalidate: async () => { revals++; return relive([]); },
      move: async () => true,
    });
    expect(revals).toBe(0);
    expect(r.moved).toBe(0);
  });
});

// ── isNewReference ──────────────────────────────────────────────────────────
//
// The four lines the revalidation's correctness reduces to. A false "seen" is
// the data-loss answer: the sweep keeps deleting chunks a manifest started
// referencing while it ran.

describe('deciding whether a manifest must be re-read', () => {
  const seen = () => new Map<string, number | null>([
    ['tpl/a/manifest.json', null],
    ['vms/s/rootfs.manifest', 1000],
  ]);
  const tpl = (key: string) => ({ key, kind: 'template' as const, publishedAt: null });
  const snap = (key: string, publishedAt: number | null) => ({ key, kind: 'snap' as const, publishedAt });

  test('a key never read is new, both kinds', () => {
    expect(isNewReference(tpl('tpl/NEW/manifest.json'), seen())).toBe(true);
    expect(isNewReference(snap('vms/NEW/rootfs.manifest', 1), seen())).toBe(true);
  });

  test('a template already read is never re-read', () => {
    // Written once per id; a rebuild mints a new id. Re-reading all 1,642 of
    // prod's templates on every batch would be ~1.1 M pointless GETs a night.
    expect(isNewReference(tpl('tpl/a/manifest.json'), seen())).toBe(false);
  });

  test('THE FAILURE: a snapshot republished at the SAME key is new', () => {
    // The case a key-set diff cannot see, and it fails toward deleting data.
    expect(isNewReference(snap('vms/s/rootfs.manifest', 2000), seen())).toBe(true);
  });

  test('a snapshot at the same key and the same instant is not re-read', () => {
    expect(isNewReference(snap('vms/s/rootfs.manifest', 1000), seen())).toBe(false);
  });

  test('a snapshot with NO publish stamp is always re-read', () => {
    // Cannot be proven unchanged, so it is not assumed unchanged. Free in
    // practice: prod has 3,001 snap rows and zero without the stamp.
    expect(isNewReference(snap('vms/s/rootfs.manifest', null), seen())).toBe(true);
  });
});

// ── the freshness guard's precondition ──────────────────────────────────────
//
// quarantineChunk can only notice a mid-sweep reference because the writer
// refreshes LastModified on a dedup hit — and the writer only refreshes chunks
// older than 24 h, for the good reason that refreshing every hit would copy the
// whole working set daily. That skip is safe only while a chunk too young to be
// refreshed is also too young to be CLASSIFIED, which is a relationship between
// a constant here and a constant in cas/upload.go.
//
// Nothing links the two files. Lower the safety window toward 24 h, or let a
// sweep run past the margin, and the guard stops seeing anything — silently,
// with the same symptom as having no guard at all. So the arithmetic is pinned.

test('the safety window leaves room for a sweep to finish before a chunk becomes classifiable', () => {
  // An unrefreshed chunk (younger than 24 h at the writer's HEAD) needs this
  // long before a LIST could classify it.
  const blindWindow = SAFETY_WINDOW_MS - DEDUP_REFRESH_MAX_AGE_MS;
  expect(blindWindow).toBeGreaterThan(MAX_SWEEP_DURATION_MS);
  // Prod's longest measured sweep: 8.7 h over 366k chunks, 2026-08-16.
  expect(MAX_SWEEP_DURATION_MS).toBeGreaterThan(8.7 * 3600_000);
  // And the writer must refresh everything that IS classifiable, or the guard
  // reads a stale mtime on exactly the chunks it is meant to protect.
  expect(DEDUP_REFRESH_MAX_AGE_MS).toBeLessThan(SAFETY_WINDOW_MS);
});

test('the maximum sweep duration is an enforced fail-closed deadline', async () => {
  const startedAt = 1_000;
  expect(sweepDurationAbort(startedAt, startedAt + MAX_SWEEP_DURATION_MS - 1)).toBeUndefined();
  expect(sweepDurationAbort(startedAt, startedAt + MAX_SWEEP_DURATION_MS)).toStartWith(SWEEP_DURATION_ABORT);

  let now = startedAt + MAX_SWEEP_DURATION_MS - 1;
  let moved = 0;
  const r = await quarantineInBatches({
    keys: keys.slice(0, 2), sizes: sizes.slice(0, 2), batchSize: 1, concurrency: 1,
    gate: async () => {
      const stop = sweepDurationAbort(startedAt, now);
      return stop ? { ok: false, reason: stop } : { ok: true };
    },
    move: async () => { moved++; now++; return true; },
  });
  expect(moved).toBe(1);
  expect(r.moved).toBe(1);
  expect(r.stoppedBy).toStartWith(SWEEP_DURATION_ABORT);
});

describe('the bucket sweep bounds phase 4 without weakening phase 3', () => {
  test('the retained head is bounded, deterministic, and leaves the tail untouched', () => {
    const plan = newQuarantinePlan();
    addToQuarantinePlan(plan, 'chunks/00/a', 5, 100, 2);
    addToQuarantinePlan(plan, 'chunks/00/b', 7, 101, 2);
    addToQuarantinePlan(plan, 'chunks/00/c', 11, 102, 2);
    addToQuarantinePlan(plan, 'chunks/00/d', 13, 103, 2);

    // Full LIST classification totals remain complete; only phase 4 receives
    // a stable lexical head. No candidate is moved or otherwise mutated here.
    expect(plan.orphans).toBe(4);
    expect(plan.bytesOrphan).toBe(36);
    expect(plan.keys).toEqual(['chunks/00/a', 'chunks/00/b']);
    expect(plan.sizes).toEqual([5, 7]);
    expect(plan.mtimes).toEqual([100, 101]);
    expect(plan.bytesPlanned).toBe(12);
    expect(plan.orphans - plan.keys.length).toBe(2);
  });

  test('the production cap is a reviewed, bounded amount of quarantine work', () => {
    expect(MAX_QUARANTINE_PER_RUN).toBe(350_000);
    expect(MAX_QUARANTINE_PER_RUN).toBeLessThan(366_000); // prior 8.7h high-water
    expect(MAX_QUARANTINE_PER_RUN).toBeGreaterThan(0);
  });

  test('an invalid cap refuses before it changes classification totals or candidates', () => {
    const plan = newQuarantinePlan();
    expect(() => addToQuarantinePlan(plan, 'chunks/00/a', 5, 100, 0))
      .toThrow('invalid CAS GC quarantine candidate limit');
    expect(plan).toEqual(newQuarantinePlan());
  });
});

describe('bounded catch-up scheduling', () => {
  const result = (ran: boolean, freed: number, deferred: number, stoppedEarly = false) =>
    ({ ran, freed, deferred, stoppedEarly });

  test('a normal run that made progress with backlog gets exactly one fresh catch-up', () => {
    expect(CAS_GC_CATCH_UP_DELAY_MS).toBe(60 * 60 * 1000);
    expect(nextCasGcSchedule(result(true, 1, 1), false)).toBe('catch-up');
  });

  test('no progress, abort, or no deferred backlog returns to daily scheduling', () => {
    expect(nextCasGcSchedule(result(true, 0, 10), false)).toBe('daily');
    expect(nextCasGcSchedule(result(false, 10, 10), false)).toBe('daily');
    expect(nextCasGcSchedule(result(true, 10, 0), false)).toBe('daily');
    expect(nextCasGcSchedule(undefined, false)).toBe('daily');
  });

  test('a catch-up result cannot schedule another catch-up', () => {
    expect(nextCasGcSchedule(result(true, 10, 10), true)).toBe('daily');
  });

  test('a duration, lease, fleet, or final-fence stop always returns to daily scheduling', () => {
    // The scheduler sees the normalized stoppedEarly bit, not a fragile
    // substring of an operator-facing reason. Every safety stop is ineligible.
    for (const cause of ['duration', 'lease', 'fleet gate', 'final fence']) {
      expect(nextCasGcSchedule(result(true, 10, 10, true), false), cause).toBe('daily');
    }
  });
});

describe('sweep lease fencing', () => {
  test('a renewal that cannot prove ownership permanently fences the run', async () => {
    let attempts = 0;
    const guard = newSweepLeaseGuard(async () => { attempts++; return false; });
    expect(await guard.renew()).toBe(false);
    expect(guard.stopReason()).toStartWith(SWEEP_LEASE_ABORT);
    expect(await guard.renew()).toBe(false);
    expect(attempts).toBe(1); // no optimistic retry after a lost lease
  });

  test('local lease expiry refuses a post-stall mutation without another DB query', async () => {
    let now = 0, calls = 0;
    const guard = newSweepLeaseGuard(async () => { calls++; return true; }, () => now, 100);
    now = 100;
    expect(guard.stopReason()).toStartWith(SWEEP_LEASE_ABORT);
    expect(await guard.renew()).toBe(false);
    expect(calls).toBe(0);
  });

  test('a backwards clock step permanently fences the run', async () => {
    let now = 1_000, calls = 0;
    const guard = newSweepLeaseGuard(async () => { calls++; return true; }, () => now, 100, now);
    now = 999;
    expect(guard.stopReason()).toStartWith(SWEEP_LEASE_ABORT);
    now = 1_001;
    expect(await guard.renew()).toBe(false);
    expect(calls).toBe(0);
  });

  test('a renewal response arriving after the local TTL cannot resurrect the run', async () => {
    let now = 0;
    const guard = newSweepLeaseGuard(async () => { now = 101; return true; }, () => now, 100);
    expect(await guard.renew()).toBe(false);
    expect(guard.stopReason()).toStartWith(SWEEP_LEASE_ABORT);
  });

  test('initial and renewed validity are measured from request start, never response time', async () => {
    let now = 250;
    // The successful initial claim began at t=0 but returned at t=250. Its
    // database expiry cannot be inferred as 250 + TTL.
    const guard = newSweepLeaseGuard(async () => true, () => now, 1_000, 0);
    now = 1_000;
    expect(guard.stopReason()).toStartWith(SWEEP_LEASE_ABORT);

    now = 800;
    const renewed = newSweepLeaseGuard(async () => { now = 850; return true; }, () => now, 1_000, 0);
    expect(await renewed.renew()).toBe(true);
    now = 1_800; // request began at 800, despite response at 850
    expect(renewed.stopReason()).toStartWith(SWEEP_LEASE_ABORT);
  });

  test('a failed per-batch lease renewal stops later batches before their movers run', async () => {
    let renewals = 0, moves = 0;
    const guard = newSweepLeaseGuard(async () => ++renewals === 1);
    const r = await quarantineInBatches({
      keys, sizes, batchSize: 500, concurrency: 4,
      gate: async () => await guard.renew()
        ? { ok: true }
        : { ok: false, reason: guard.stopReason() ?? SWEEP_LEASE_ABORT },
      move: async () => { moves++; return true; },
    });
    expect(moves).toBe(500);
    expect(r.moved).toBe(500);
    expect(r.stoppedBy).toStartWith(SWEEP_LEASE_ABORT);
  });
});

describe('final source-delete fence reporting', () => {
  const finalBatchStop = async (reason: string) => {
    let finalDeleteStop: string | undefined;
    const r = await quarantineInBatches({
      keys: keys.slice(0, 2), sizes: sizes.slice(0, 2), batchSize: 2, concurrency: 1,
      gate: async () => ({ ok: true }),
      move: async () => { finalDeleteStop ??= reason; return false; },
    });
    return mergeQuarantineStop(r.stoppedBy, finalDeleteStop);
  };

  test('a final-batch deadline fence is retained as the duration stop', async () => {
    const stoppedBy = await finalBatchStop(`${SWEEP_DURATION_ABORT}: test`);
    expect(stoppedBy).toStartWith(SWEEP_DURATION_ABORT);
    expect(quarantineStopKind(stoppedBy)).toBe('duration');
  });

  test('a final-batch lease fence is retained as the lease stop', async () => {
    const stoppedBy = await finalBatchStop(`${SWEEP_LEASE_ABORT}: test`);
    expect(stoppedBy).toStartWith(SWEEP_LEASE_ABORT);
    expect(quarantineStopKind(stoppedBy)).toBe('lease');
  });
});
