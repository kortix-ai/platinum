// Fences for the sandbox-lifecycle drift-prevention sweep (2026-07-22).
//
// Isolated prod symptom: recurring `sandbox.start … read stop-meta: no such
// file` and `sandbox.stop … no api.sock` cmd_failed on a handful of sandboxes
// whose DB state drifted — archive_s3_key set (bytes only in S3) or deleted_at
// set, while state was still a live one ('running'/'stopped'/'failed-start').
//
// These are SOURCE fences (same style as reconciler.stuckstart.test.ts): fast,
// no DB, and they lock the exact invariants each fix relies on so a future edit
// can't silently reintroduce the drift class.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SANDBOXES = readFileSync(join(import.meta.dir, 'api', 'sandboxes.ts'), 'utf8');
const HOSTS = readFileSync(join(import.meta.dir, 'api', 'hosts.ts'), 'utf8');
const RECON = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');
const startRoute = () => {
  const start = SANDBOXES.indexOf("post('/:id/start'");
  const end = SANDBOXES.indexOf("post('/:id/resize'", start);
  return SANDBOXES.slice(start, end > start ? end : start + 14000);
};

// ── Fix #1: unarchive-on-start keys on archive_s3_key, not state==='archived' ──

test('#1 /start triggers unarchive on archive_s3_key + a snap-untrustworthy state', () => {
  // The trigger must be a needsUnarchive predicate that requires archiveS3Key set
  // AND a state where the LOCAL stop-snap can't be trusted (archived | failed-start),
  // NOT a bare `state === 'archived'` (which skipped the drifted failed-start box
  // and did a local-snap start → 'read stop-meta: no such file').
  const i = SANDBOXES.indexOf("post('/:id/start'");
  expect(i, "/start route must exist").toBeGreaterThan(-1);
  const seg = startRoute();
  expect(/const needsUnarchive =\s*!!sbx\.archiveS3Key/.test(seg),
    'needsUnarchive must gate on sbx.archiveS3Key').toBe(true);
  expect(/needsUnarchive[\s\S]*sbx\.state === 'archived'[\s\S]*sbx\.state === 'failed-start'/.test(seg),
    "needsUnarchive must include both 'archived' and 'failed-start' states").toBe(true);
  expect(seg.includes('if (needsUnarchive) {'),
    'the unarchive branch must be gated on needsUnarchive').toBe(true);
  // The one other way in: a DISK-ONLY archive (archiveMemoryDrop.ts), tarball or
  // not, in the same two states, and only while its refs are current (the
  // payload builder is the freshness gate). Only sandbox.unarchive restores it.
  expect(/const diskOnlyArchive = \(sbx\.state === 'archived' \|\| sbx\.state === 'failed-start'\)\s*&& unarchiveSnapRefsPayloadFor\(sbx as any\)\?\.diskOnly === true;/.test(seg),
    'the disk-only arm must require the same states and current disk-only refs').toBe(true);
  expect(/const needsUnarchive =\s*!!sbx\.archiveS3Key[\s\S]{0,120}\|\| diskOnlyArchive;/.test(seg),
    'needsUnarchive takes the disk-only arm beside the tarball one').toBe(true);
});

test('#1 /start still prefers the original host + chains a start after unarchive', () => {
  const seg = startRoute();
  // original-host preference: reschedule only when the orig host is not alive.
  expect(seg.includes('const origAlive'), 'keeps original-host preference').toBe(true);
  // chains start: enqueues sandbox.unarchive, then a sandbox.start after.
  const un = seg.indexOf("op: 'sandbox.unarchive'");
  // prepareStart is defined above this; the hand-off is what must come after.
  const st = seg.indexOf('preparedStart.insertStartIfClaim(');
  expect(un, 'unarchive is enqueued').toBeGreaterThan(-1);
  expect(st, 'start is enqueued').toBeGreaterThan(-1);
  expect(un < st, 'unarchive must be enqueued BEFORE the chained start').toBe(true);
});

test('#1 /start carries snap_refs so a missing local stop-snap self-heals from S3', () => {
  // Even when NOT unarchiving, a plain /start on a box whose local stop-snap was
  // reaped must let the host fetch CAS chunks from S3 (same self-heal /resume had),
  // instead of hitting 'read stop-meta: ENOENT' → failed-start.
  const seg = startRoute();
  expect(/const startSnapRefs =[\s\S]*snapRefsRootfsKey/.test(seg),
    '/start must build snapRefs from snap_refs columns').toBe(true);
  expect(/op: 'sandbox\.start',[\s\S]*startSnapRefs \? \{ snapRefs: startSnapRefs \}/.test(seg),
    '/start must pass snapRefs in the start payload when present').toBe(true);
});

// ── Fix #2: drift prevention (write-side guard + reconciler converge) ──

test('#2 a host completion cannot resurrect a deleted_at-stamped row to a live state', () => {
  // The completion writer must add `deleted_at IS NULL` for any non-'deleted'
  // state update, so a late 'stopped'/'running' (a stop that raced a DELETE) can't
  // clobber the tombstone into a startable, billable row.
  const i = HOSTS.indexOf("const deletedClobberGuard = u.state !== 'deleted'");
  expect(i, "deletedClobberGuard const must exist in the completion handler").toBeGreaterThan(-1);
  const seg = HOSTS.slice(i, i + 400);
  expect(/deletedAt\}?\s*IS NULL/.test(seg),
    'guard adds deleted_at IS NULL to the update WHERE when the guard is active').toBe(true);
});

test('#2 archive flow sets state=archived + archive_s3_key atomically (single update)', () => {
  // Regression guard: the archived completion must write archiveS3Key in the SAME
  // upd object that carries state, so state and the key land in one tx.update — a
  // separated write could leave archive_s3_key set with a non-archived state.
  const i = HOSTS.indexOf("u.state === 'archived' && origCmd?.op === 'sandbox.archive'");
  expect(i, 'archived-completion branch must exist').toBeGreaterThan(-1);
  const seg = HOSTS.slice(i, i + 400);
  expect(seg.includes('upd.archiveS3Key'), 'archiveS3Key written into the shared upd object').toBe(true);
});

test('#2 reconciler converges tombstones without archiving failed resumes', () => {
  expect(RECON.includes('reconcileDriftedTombstones'),
    'a reconcileDriftedTombstones sweep must exist').toBe(true);
  const i = RECON.indexOf('async function reconcileDriftedTombstones');
  expect(i, 'reconcileDriftedTombstones definition must exist').toBeGreaterThan(-1);
  const seg = RECON.slice(i, i + 3200);
  // deleted_at set + ANY non-'deleted' state → deleted. Must cover stranded
  // transitional states too (e.g. a deleted box stuck 'archiving'), so the rule
  // is state<>'deleted', not a fixed live-state list.
  expect(/SET state = 'deleted'[\s\S]*deleted_at IS NOT NULL[\s\S]*state <> 'deleted'/.test(seg),
    "converges deleted_at + any non-'deleted' state → deleted").toBe(true);
  // Any unfinished same-sandbox command still owns on-disk state. Publishing a
  // second delete beside a live backup/create only recreates the destructive
  // race; the command visibility timeout bounds a genuinely stuck command.
  expect(/NOT EXISTS[\s\S]*hc\.sandbox_id = s\.id[\s\S]*hc\.finished_at IS NULL/.test(seg),
    'race-guard waits for every unfinished same-sandbox command').toBe(true);
  expect(seg.includes("op: 'sandbox.delete'"), 're-enqueues host delete to purge on-disk homes').toBe(true);
  // An archive key alone must not make a failed resume's local disk reapable.
  expect(seg).not.toContain("SET state = 'archived'");
});

test('#2 the drift sweep runs each reconciler cycle', () => {
  expect(RECON.includes('await reconcileDriftedTombstones()'),
    'reconcileDriftedTombstones must be called in the cycle').toBe(true);
});

// ── Fix #4: never issue stop/start for deleted sandboxes ──

test('#4 auto-stop / auto-archive / auto-delete all filter deleted_at IS NULL', () => {
  // auto-stop: a deleted-but-'running' row must not receive a spurious sandbox.stop.
  // The auto-stop query lives in enforceIdleStop() (extracted for fence-testing);
  // key on `auto_stop_minutes > 0` — the predicate that uniquely marks it — rather
  // than the generic `SET state='stopping'` (the negative-balance reaper shares
  // that opener).
  const stop = RECON.indexOf('auto_stop_minutes > 0');
  expect(stop, 'auto-stop UPDATE must exist').toBeGreaterThan(-1);
  const stopSeg = RECON.slice(stop - 200, stop + 200);
  expect(stopSeg.includes('deleted_at IS NULL'), 'auto-stop must filter deleted_at IS NULL').toBe(true);
  expect(stopSeg.includes('auto_stop_minutes'), 'this is the auto-stop query').toBe(true);

  // auto-archive: same treatment as auto-stop above — key on the predicate that
  // uniquely marks the query, not on the `SET state = 'archiving'` opener. The
  // sweep is now per-host bounded, so the eligibility predicates live in a CTE
  // and the SET no longer sits adjacent to the WHERE. Anchoring on the literal
  // statement shape made this test fail for a *formatting* change while the
  // property under test (deleted rows are excluded) was never at risk.
  const arch = RECON.indexOf('auto_archive_days > 0');
  expect(arch, 'auto-archive UPDATE must exist').toBeGreaterThan(-1);
  const archSeg = RECON.slice(arch - 400, arch + 600);
  expect(archSeg.includes('deleted_at IS NULL'), 'auto-archive must filter deleted_at IS NULL').toBe(true);
  expect(archSeg.includes("state = 'stopped'"), 'this is the auto-archive query').toBe(true);

  // auto-delete: same treatment, for the same reason auto-archive above got it.
  // This sweep is now per-host bounded too, so its eligibility predicates moved
  // into a CTE and the SET no longer sits adjacent to the WHERE. Key on
  // `auto_delete_days > 0` — the predicate that uniquely marks the query.
  const del = RECON.indexOf('auto_delete_days > 0');
  expect(del, 'auto-delete UPDATE must exist').toBeGreaterThan(-1);
  const delSeg = RECON.slice(del - 400, del + 600);
  expect(delSeg.includes('deleted_at IS NULL'), 'auto-delete must filter deleted_at IS NULL (no double-stamp)').toBe(true);
  expect(delSeg.includes("state = 'archived'"), 'this is the auto-delete query').toBe(true);
});
