// The CAS sweep must move chunks without pulling them through this process.
//
// Reading each chunk into an ArrayBuffer to copy it is what OOM-killed the
// production control plane eight times between 2026-08-07 and 2026-08-09. The
// buffers were NATIVE, so the JS heap stayed at 0.57 GB, the collector felt no
// pressure, and nothing was reclaimed: a sweep pulled 2.3 GB from Scaleway and
// RSS tracked it almost 1:1 until the cgroup killed the process. Because the
// sweep was scheduled 15 minutes after every boot, each kill scheduled the next
// one, and prod froze roughly hourly for two days.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { test, expect, afterEach } from 'bun:test';
import {
  normalizeEtag, msUntilNextRun, dailyJitterMs, quarantineChunk, quarantineChunkCopyOnly, __setCopyImpl, type CopyFn,
  newSweepLeaseGuard, SWEEP_LEASE_ABORT,
} from './casGC';

afterEach(() => __setCopyImpl(null));

const CFG: any = {
  bucket: 'b', endpoint: 'https://s3.example', access: 'a', secret: 's',
  region: 'r', prefix: 'p',
};

// ── normalizeEtag ───────────────────────────────────────────────────────────
// Found by a live canary against Scaleway, not by review.

test('an ETag from a response BODY equals the same ETag from a HEADER', () => {
  // CopyObject returns it XML-escaped in the body; stat() returns it quoted in
  // a header. Comparing the raw forms is false for a byte-perfect copy — and a
  // mismatch REFUSES the quarantine, so this would have reclaimed nothing at
  // all, for ever, while reporting success.
  const fromBody = '&#34;24c8b42e9f4d53ef58987e469baaad49&#34;';
  const fromHeader = '"24c8b42e9f4d53ef58987e469baaad49"';
  expect(fromBody).not.toBe(fromHeader);                       // the trap
  expect(normalizeEtag(fromBody)).toBe(normalizeEtag(fromHeader)); // the fix
  expect(normalizeEtag(fromBody)).toBe('24c8b42e9f4d53ef58987e469baaad49');
});

test('normalizeEtag handles &quot;, whitespace and absence', () => {
  expect(normalizeEtag('&quot;abc&quot;')).toBe('abc');
  expect(normalizeEtag('  "abc"  ')).toBe('abc');
  expect(normalizeEtag('abc')).toBe('abc');
  expect(normalizeEtag(null)).toBeNull();
  expect(normalizeEtag(undefined)).toBeNull();
  expect(normalizeEtag('""')).toBeNull();
});

// ── msUntilNextRun ──────────────────────────────────────────────────────────

const AT = (iso: string) => Date.parse(iso);
const H = 3600_000;
const JIT = 30 * 60_000;          // the production default
const SALT = 'cp-test-host';

test('waits for today\'s anchor when it is still ahead', () => {
  expect(msUntilNextRun(AT('2026-08-09T01:00:00Z'), 4, 0, SALT)).toBe(3 * H);
});

test('rolls to tomorrow once the anchor has passed', () => {
  expect(msUntilNextRun(AT('2026-08-09T05:00:00Z'), 4, 0, SALT)).toBe(23 * H);
});

test('exactly ON the target waits a full day, never zero', () => {
  // A zero wait re-fires immediately and spins a destructive sweep in a loop.
  expect(msUntilNextRun(AT('2026-08-09T04:00:00Z'), 4, 0, SALT)).toBe(24 * H);
});

test('jitter is bounded and deterministic for a given day + host', () => {
  const j = dailyJitterMs(AT('2026-08-09T00:00:00Z'), JIT, SALT);
  expect(j).toBeGreaterThanOrEqual(0);
  expect(j).toBeLessThan(JIT);
  expect(dailyJitterMs(AT('2026-08-09T23:59:00Z'), JIT, SALT)).toBe(j); // same day
  expect(dailyJitterMs(AT('2026-08-10T00:00:00Z'), JIT, SALT)).not.toBe(j); // next day rerolls
});

test('different hosts land on different instants, so a fleet spreads', () => {
  const day = AT('2026-08-09T00:00:00Z');
  const offsets = new Set(['cp-a', 'cp-b', 'cp-c', 'cp-d'].map((h) => dailyJitterMs(day, JIT, h)));
  expect(offsets.size).toBeGreaterThan(1);
});

test('THE REGRESSION, AT THE PRODUCTION DEFAULT: restarts converge on one instant', () => {
  // This previously passed only because it used jitterMs=0 — a configuration
  // production never runs. With random per-call jitter the guarantee was false:
  // every restart resampled a different target.
  const targets = new Set(
    ['2026-08-09T04:30:00Z', '2026-08-09T12:00:00Z', '2026-08-09T23:59:00Z']
      .map((b) => AT(b) + msUntilNextRun(AT(b), 4, JIT, SALT)),
  );
  expect(targets.size).toBe(1);
});

test('THE BUG THIS SHIPPED WITH: a restart inside the jitter window must not skip the day', () => {
  // Anchor 04:00, jitter puts today's sweep at 04:00+j. A process restarting
  // between 04:00 and 04:00+j has NOT missed it. Deciding against the bare
  // anchor sent that restart to tomorrow and silently dropped a day of GC —
  // and at a ~25-minute recycle cadence, that window is hit routinely.
  const j = dailyJitterMs(AT('2026-08-09T00:00:00Z'), JIT, SALT);
  if (j < 60_000) return; // this salt rolled a tiny offset; nothing to prove
  const insideWindow = AT('2026-08-09T04:00:00Z') + Math.floor(j / 2);
  const wait = msUntilNextRun(insideWindow, 4, JIT, SALT);
  expect(wait).toBeLessThanOrEqual(j);                       // still today
  expect(insideWindow + wait).toBe(AT('2026-08-09T04:00:00Z') + j);
});

test('a bad PT_CAS_GC_JITTER_MS degrades to no jitter, never NaN', () => {
  // NaN propagates into new Date(now + NaN).toISOString(), which throws AFTER
  // started=true — so that process would never arm GC again, and it would read
  // as "GC stopped" rather than "bad env var".
  for (const bad of [NaN, -1, Infinity]) {
    expect(dailyJitterMs(AT('2026-08-09T00:00:00Z'), bad as number, SALT)).toBe(0);
    expect(Number.isFinite(msUntilNextRun(AT('2026-08-09T01:00:00Z'), 4, bad as number, SALT))).toBe(true);
  }
});

// ── quarantineChunk ─────────────────────────────────────────────────────────

/** Minimal stand-in for Bun's S3Client, recording what was touched. */
function fakeClient(opts: {
  trashStat?: { size: number; etag?: string } | null;
  landed?: { size: number; etag?: string };
  // The SOURCE object's LastModified, as the pre-delete guard re-reads it.
  // Undefined means the backend answered without one, which the guard must
  // treat exactly like a failure.
  sourceMtime?: string | Date;
  sourceStatThrows?: boolean;
}) {
  const calls = { arrayBuffer: 0, write: 0, deleted: [] as string[], sourceStats: 0 };
  let statCount = 0;
  return {
    calls,
    file(key: string) {
      return {
        stat: async () => {
          if (key.includes('chunks-trash')) {
            statCount++;
            // First stat = "is it already there"; later = "what landed".
            if (statCount === 1) {
              if (opts.trashStat === undefined || opts.trashStat === null) throw new Error('404');
              return opts.trashStat;
            }
            return opts.landed ?? { size: 0 };
          }
          calls.sourceStats++;
          if (opts.sourceStatThrows) throw new Error('500 from the backend');
          return { size: 0, lastModified: opts.sourceMtime };
        },
        arrayBuffer: async () => { calls.arrayBuffer++; return new ArrayBuffer(1); },
        write: async () => { calls.write++; },
      };
    },
    delete: async (key: string) => { calls.deleted.push(key); },
  };
}

const okCopy = (etag: string): CopyFn => async () => ({ etag });

test('THE REGRESSION: the chunk is never read into this process', () => {
  // If arrayBuffer() is ever called again, the OOM comes back.
  const c = fakeClient({ trashStat: null, landed: { size: 1048576, etag: '"e1"' } });
  __setCopyImpl(okCopy('&#34;e1&#34;'));
  return quarantineChunk(c as any, 'p/chunks/ab/x', 1048576, 'p/chunks-trash/', CFG).then((ok) => {
    expect(ok).toBe(true);
    expect(c.calls.arrayBuffer).toBe(0);
    expect(c.calls.write).toBe(0);
    expect(c.calls.deleted).toEqual(['p/chunks/ab/x']);
  });
});

test('a short copy leaves the source in place', async () => {
  const c = fakeClient({ trashStat: null, landed: { size: 999, etag: '"e1"' } });
  __setCopyImpl(okCopy('"e1"'));
  expect(await quarantineChunk(c as any, 'p/chunks/ab/x', 1048576, 'p/chunks-trash/', CFG)).toBe(false);
  expect(c.calls.deleted).toEqual([]);
});

test('an ETag that does not match what landed leaves the source in place', async () => {
  const c = fakeClient({ trashStat: null, landed: { size: 1048576, etag: '"different"' } });
  __setCopyImpl(okCopy('"e1"'));
  expect(await quarantineChunk(c as any, 'p/chunks/ab/x', 1048576, 'p/chunks-trash/', CFG)).toBe(false);
  expect(c.calls.deleted).toEqual([]);
});

test('a copy that throws leaves the source in place', async () => {
  const c = fakeClient({ trashStat: null, landed: { size: 1048576 } });
  __setCopyImpl(async () => { throw new Error('CopyObject 200 with no CopyObjectResult'); });
  expect(await quarantineChunk(c as any, 'p/chunks/ab/x', 1048576, 'p/chunks-trash/', CFG)).toBe(false);
  expect(c.calls.deleted).toEqual([]);
});

test('already quarantined at the right size: no copy, source dropped', async () => {
  // Idempotent — a previous run got as far as the copy and died before the
  // delete. Re-copying would be wasted work against a per-bucket throttle.
  const c = fakeClient({ trashStat: { size: 1048576, etag: '"e1"' } });
  let copies = 0;
  __setCopyImpl(async () => { copies++; return { etag: '"e1"' }; });
  expect(await quarantineChunk(c as any, 'p/chunks/ab/x', 1048576, 'p/chunks-trash/', CFG)).toBe(true);
  expect(copies).toBe(0);
  expect(c.calls.arrayBuffer).toBe(0);
  expect(c.calls.deleted).toEqual(['p/chunks/ab/x']);
});

test('a final deadline fence leaves both copies intact after this call copied', async () => {
  // CopyObject/stat may have stalled past the sweep budget. The final fence is
  // after those awaits and before the only irreversible operation.
  const c = fakeClient({ trashStat: null, landed: { size: 1048576, etag: '"e1"' } });
  let copies = 0, pastDeadline = false;
  __setCopyImpl(async () => { copies++; pastDeadline = true; return { etag: '"e1"' }; });
  expect(await quarantineChunk(c as any, 'p/chunks/ab/x', 1048576, 'p/chunks-trash/', CFG,
    undefined, () => pastDeadline ? 'maximum safe sweep duration exceeded' : undefined)).toBe(false);
  expect(copies).toBe(1);
  expect(c.calls.deleted).toEqual([]); // source AND newly-copied trash survive
});

test('a final deadline fence also protects the already-quarantined path', async () => {
  const c = fakeClient({ trashStat: { size: 1048576, etag: '"e1"' } });
  let copies = 0;
  __setCopyImpl(async () => { copies++; return { etag: '"e1"' }; });
  expect(await quarantineChunk(c as any, 'p/chunks/ab/x', 1048576, 'p/chunks-trash/', CFG,
    undefined, () => 'maximum safe sweep duration exceeded')).toBe(false);
  expect(copies).toBe(0);
  expect(c.calls.deleted).toEqual([]);
});

test('an expired old sweep cannot delete after a successor may take its lease', async () => {
  // The old run begins with a 100ms proof, then stalls during CopyObject until
  // the DB lease can be acquired by a new run. Its final delete must fail closed.
  let now = 0;
  const oldRun = newSweepLeaseGuard(async () => 'held', () => now, 100, now);
  const c = fakeClient({ trashStat: null, landed: { size: 1048576, etag: '"e1"' } });
  __setCopyImpl(async () => { now = 100; return { etag: '"e1"' }; });

  expect(await quarantineChunk(c as any, 'p/chunks/ab/x', 1048576, 'p/chunks-trash/', CFG,
    undefined, oldRun.stopReason)).toBe(false);
  expect(oldRun.stopReason()).toStartWith(SWEEP_LEASE_ABORT);
  expect(c.calls.deleted).toEqual([]); // successor can trust trash; live source also survives
});

test('a wrong-sized object already in trash is re-copied, not trusted', async () => {
  const c = fakeClient({ trashStat: { size: 12 }, landed: { size: 1048576, etag: '"e1"' } });
  let copies = 0;
  __setCopyImpl(async () => { copies++; return { etag: '"e1"' }; });
  expect(await quarantineChunk(c as any, 'p/chunks/ab/x', 1048576, 'p/chunks-trash/', CFG)).toBe(true);
  expect(copies).toBe(1);
});

test('an unknown LIST size skips the size check but still copies', async () => {
  // size <= 0 means LIST gave us nothing to compare against; the copy still has
  // to happen and the source must still only go after it lands.
  const c = fakeClient({ trashStat: null, landed: { size: 4242, etag: '"e1"' } });
  __setCopyImpl(okCopy('"e1"'));
  expect(await quarantineChunk(c as any, 'p/chunks/ab/x', 0, 'p/chunks-trash/', CFG)).toBe(true);
  expect(c.calls.arrayBuffer).toBe(0);
  expect(c.calls.deleted).toEqual(['p/chunks/ab/x']);
});

// ── the pre-delete re-stat ───────────────────────────────────────────────────
//
// THE RACE this guard exists for, measured on the prod bucket 2026-08-08: of
// 27,875 SHAs quarantined while still referenced, 27,866 had no live copy left.
// The sweep classifies an orphan from a LIST that finishes up to 4.8 h before
// the move reaches it, and in between a template build or stop-snapshot can
// dedup onto that chunk — a HEAD, which does NOT move LastModified, so the 48 h
// safety window never saw it. A deduping writer now REFRESHES the mtime
// (cas/upload.go), and this is the only check that reads it against the
// irreversible step rather than against a snapshot taken hours earlier.

const MT = '2026-08-10T04:00:00.000Z';
const MT_MS = Date.parse(MT);

test('THE RACE: a source touched since classification is not deleted', async () => {
  // A writer deduped onto this chunk mid-sweep and refreshed its mtime.
  // Deleting the source would have stranded whatever manifest that writer went
  // on to publish — the exact failure that left 27,866 prod chunks reachable
  // only through the trash.
  //
  // Keep the copy. A new sweep may have taken the lease and started trusting
  // this trash object while this stale sweep was waiting on the source stat;
  // deleting it would let the two runs erase both copies.
  const c = fakeClient({
    trashStat: null, landed: { size: 1048576, etag: '"e1"' },
    sourceMtime: '2026-08-10T06:30:00.000Z',
  });
  __setCopyImpl(okCopy('"e1"'));
  expect(await quarantineChunk(c as any, 'p/chunks/ab/x', 1048576, 'p/chunks-trash/', CFG, MT_MS)).toBe(false);
  expect(c.calls.deleted).toEqual([]); // source AND fresh trash copy survive
});

test('an already-present trash copy is never withdrawn after a touched source', async () => {
  // The already-in-trash path. That object may be the sole surviving copy from
  // an earlier sweep, and deleting it is the one irreversible act this whole
  // design exists to avoid — so a refusal here must leave everything alone.
  const c = fakeClient({
    trashStat: { size: 1048576, etag: '"e1"' }, sourceMtime: '2026-08-10T06:30:00.000Z',
  });
  __setCopyImpl(okCopy('"e1"'));
  expect(await quarantineChunk(c as any, 'p/chunks/ab/x', 1048576, 'p/chunks-trash/', CFG, MT_MS)).toBe(false);
  expect(c.calls.deleted).toEqual([]);
});

test('an unchanged source is still deleted — the sweep must keep reclaiming', async () => {
  const c = fakeClient({
    trashStat: null, landed: { size: 1048576, etag: '"e1"' }, sourceMtime: MT,
  });
  __setCopyImpl(okCopy('"e1"'));
  expect(await quarantineChunk(c as any, 'p/chunks/ab/x', 1048576, 'p/chunks-trash/', CFG, MT_MS)).toBe(true);
  expect(c.calls.deleted).toEqual(['p/chunks/ab/x']);
});

test('a Date and an RFC-1123 string for the same instant compare equal', async () => {
  // LIST and HEAD do not agree on the shape, and a comparison that depended on
  // which one the client happened to return would refuse every quarantine —
  // the normalizeEtag failure one field over.
  const c = fakeClient({
    trashStat: null, landed: { size: 1048576, etag: '"e1"' }, sourceMtime: new Date(MT_MS),
  });
  __setCopyImpl(okCopy('"e1"'));
  expect(await quarantineChunk(c as any, 'p/chunks/ab/x', 1048576, 'p/chunks-trash/', CFG, MT_MS)).toBe(true);
  expect(c.calls.deleted).toEqual(['p/chunks/ab/x']);
});

test('a listing in milliseconds against a HEAD in whole seconds is the same write', async () => {
  // Some stores list LastModified to the millisecond and answer HEAD with an
  // HTTP date (whole seconds). Compared exactly, every chunk not written on a
  // whole second looked touched, and the sweep never reclaimed anything.
  const listed = MT_MS + 437;
  const head = new Date(listed).toUTCString();
  const c = fakeClient({ trashStat: null, landed: { size: 1048576, etag: '"e1"' }, sourceMtime: head });
  __setCopyImpl(okCopy('"e1"'));
  expect(await quarantineChunk(c as any, 'p/chunks/ab/x', 1048576, 'p/chunks-trash/', CFG, listed)).toBe(true);
  expect(c.calls.deleted).toEqual(['p/chunks/ab/x']);
  const b = fakeClient({ sourceMtime: head });
  expect(await quarantineChunkCopyOnly(b as any, 'p/chunks/ab/x', 'p/chunks-trash/', CFG, listed)).toBe(true);
});

test('a refresh is still seen at whole-second precision, on both quarantine paths', async () => {
  // A dedup refresh only touches a chunk older than a day, and only a chunk
  // older than the 48 h window is classified, so a refresh moves LastModified
  // by far more than the second the comparison forgives.
  const listed = MT_MS + 437;
  const refreshed = new Date(listed + 48 * 3_600_000).toUTCString();
  const c = fakeClient({ trashStat: null, landed: { size: 1048576, etag: '"e1"' }, sourceMtime: refreshed });
  __setCopyImpl(okCopy('"e1"'));
  expect(await quarantineChunk(c as any, 'p/chunks/ab/x', 1048576, 'p/chunks-trash/', CFG, listed)).toBe(false);
  expect(c.calls.deleted).toEqual([]);
  const b = fakeClient({ sourceMtime: refreshed });
  expect(await quarantineChunkCopyOnly(b as any, 'p/chunks/ab/x', 'p/chunks-trash/', CFG, listed)).toBe(false);
});

test('a source stat that FAILS refuses the delete', async () => {
  // Not knowing whether it changed is not a licence to destroy it. Same
  // discipline as the fail-closed manifest read and the lease claim.
  const c = fakeClient({
    trashStat: null, landed: { size: 1048576, etag: '"e1"' }, sourceStatThrows: true,
  });
  __setCopyImpl(okCopy('"e1"'));
  expect(await quarantineChunk(c as any, 'p/chunks/ab/x', 1048576, 'p/chunks-trash/', CFG, MT_MS)).toBe(false);
  expect(c.calls.deleted).toEqual([]);
});

test('a backend that omits LastModified refuses the delete', async () => {
  const c = fakeClient({ trashStat: null, landed: { size: 1048576, etag: '"e1"' } });
  __setCopyImpl(okCopy('"e1"'));
  expect(await quarantineChunk(c as any, 'p/chunks/ab/x', 1048576, 'p/chunks-trash/', CFG, MT_MS)).toBe(false);
  expect(c.calls.deleted).toEqual([]);
});

test('the guard also covers the idempotent already-in-trash path', async () => {
  // That path skips the copy entirely and goes straight to the delete, so a
  // guard placed only after the copy would leave the resumed run unprotected —
  // and a resumed run is exactly the long one, where the classification is
  // oldest and most likely to be stale.
  const c = fakeClient({
    trashStat: { size: 1048576, etag: '"e1"' }, sourceMtime: '2026-08-10T06:30:00.000Z',
  });
  let copies = 0;
  __setCopyImpl(async () => { copies++; return { etag: '"e1"' }; });
  expect(await quarantineChunk(c as any, 'p/chunks/ab/x', 1048576, 'p/chunks-trash/', CFG, MT_MS)).toBe(false);
  expect(copies).toBe(0);
  expect(c.calls.deleted).toEqual([]);
});

test('omitting the classification mtime keeps the pre-existing behaviour', async () => {
  // Callers that never classified the object are not forced to invent a
  // timestamp, and must not pay for a stat they cannot use.
  const c = fakeClient({ trashStat: null, landed: { size: 1048576, etag: '"e1"' } });
  __setCopyImpl(okCopy('"e1"'));
  expect(await quarantineChunk(c as any, 'p/chunks/ab/x', 1048576, 'p/chunks-trash/', CFG)).toBe(true);
  expect(c.calls.sourceStats).toBe(0);
  expect(c.calls.deleted).toEqual(['p/chunks/ab/x']);
});
