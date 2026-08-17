// The rebalancer must not select sandboxes migration cannot actually move.
//
// PROD 2026-08-17. Two stopped sandboxes were migrated in a loop, ~14 s apart,
// 46 failed `sandbox.transfer` commands in six minutes, paging failed_commands
// the whole time (10 → 26 → 38 per five-minute window). Nothing was at risk —
// both stopped, both backed up — but an OPTIONAL optimisation burned the
// command queue and the pager indefinitely.
//
// THE MISMATCH. rebalanceOnce()'s `movable` query asked for:
//
//     snap_refs_rootfs_key IS NOT NULL AND snap_refs_mem_key IS NOT NULL
//
// migrateSandbox()'s S3 fast path asks hasCompleteImmutableResumeRefs(), which
// additionally needs a generation, a descriptor and a sidecar. A row with
// rootfs+mem but no descriptor is a LEGACY publisher's. Migration recognises
// that, deliberately skips its 30 s wait ("waiting cannot make a descriptor
// appear"), and falls through to the rsync fallback.
//
// On this fleet rsync cannot work, by design: host-agent runs as root and prod
// hosts refuse root login, so every attempt dies with
// "Permission denied (publickey)". The rebalancer catches, logs
// "failed (will retry)" — deliberately non-escalating, because a failed
// optimisation must never page — and selects the SAME rows next cycle.
// Non-escalating is exactly why the drift went unnoticed.
//
// Measured on prod at the time: 765 stopped sandboxes matched the old
// predicate, only 49 matched the real requirement. 716 unmovable rows, worked
// coldest-first, so the loop had years of fuel. The same shape burned 684
// transfers on 2026-07-21.
//
// THE CLASS, and it is the fifth this week: a guard measuring something
// ADJACENT to what it protects. "Has S3 keys" is not "can be moved". #667's
// e2fsck sat behind a condition restore never met; #668 retracted a capability
// by omitting a field; #673 set a stand-down above the handover that killed it;
// #676 discarded the error that made a consistency point observable.
//
// This file pins the two predicates together. The fix can only ever SKIP rows
// that would have failed — it cannot block a sandbox that was movable.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { test, expect } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';

const reconciler = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');

/** The `movable` SELECT in rebalanceOnce, comments stripped. */
function movableQuery(): string {
  const code = reconciler
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n');
  const i = code.indexOf('const movable = await db.execute(');
  if (i < 0) throw new Error('the rebalancer movable query is gone from reconciler.ts');
  const end = code.indexOf('REBALANCE_MIGRATIONS_PER_CYCLE', i);
  if (end < 0) throw new Error('could not bound the movable query');
  return code.slice(i, end);
}

test('movable requires COMPLETE immutable refs, not just rootfs+mem', () => {
  // The exact drift that caused the loop. rootfs+mem alone selects legacy
  // descriptor-less rows that migration can only attempt over rsync.
  const q = movableQuery();
  for (const col of [
    'snap_refs_rootfs_key',
    'snap_refs_mem_key',
    'snap_refs_descriptor_key',
    'snap_refs_sidecar_key',
    'snap_refs_bucket',
    'snap_refs_descriptor_etag',
    'snap_refs_generation',
  ]) {
    if (!q.includes(col)) {
      throw new Error(
        `movable no longer filters on ${col} — legacy descriptor-less sandboxes will be selected again, ` +
        `fall through to the rsync fallback that cannot work on this fleet, and retry forever ` +
        `(2026-08-17: 46 failed transfers in six minutes)`,
      );
    }
  }
});

test('every column the fast path needs is a NOT NULL / non-empty filter', () => {
  // Naming a column is not filtering on it. A future edit that mentions
  // snap_refs_descriptor_key in an ORDER BY would satisfy a naive substring
  // check while restoring the bug.
  const q = movableQuery();
  for (const col of ['snap_refs_descriptor_key', 'snap_refs_sidecar_key', 'snap_refs_bucket', 'snap_refs_descriptor_etag']) {
    expect(q).toContain(`${col} IS NOT NULL`);
  }
  // generation is a text column that is EMPTY (not null) on legacy rows, so
  // IS NOT NULL alone would not exclude them — that is how the prod rows looked.
  expect(q).toMatch(/COALESCE\(snap_refs_generation,\s*''\)\s*<>\s*''/);
});

test('the fast-path predicate still demands exactly these fields', () => {
  // The other half of the pairing. If hasCompleteImmutableResumeRefs starts
  // requiring something new, this test fails and whoever changed it has to
  // widen the movable query too — which is the whole point of pinning them
  // together rather than trusting a comment.
  const migration = readFileSync(join(import.meta.dir, 'migration.ts'), 'utf8');
  const i = migration.indexOf('export function hasCompleteImmutableResumeRefs');
  if (i < 0) throw new Error('hasCompleteImmutableResumeRefs is gone');
  const body = migration.slice(i, migration.indexOf('\n}', i));
  for (const field of [
    'snapRefsGeneration',
    'snapRefsRootfsKey',
    'snapRefsMemKey',
    'snapRefsSidecarKey',
    'snapRefsDescriptorKey',
    'snapRefsBucket',
    'snapRefsDescriptorEtag',
  ]) {
    if (!body.includes(field)) {
      throw new Error(
        `hasCompleteImmutableResumeRefs no longer reads ${field}. If the fast path's requirements changed, ` +
        `the rebalancer's movable query must change with it or the two drift apart again.`,
      );
    }
  }
});

test('rebalance failures stay non-escalating — the fix is selection, not paging', () => {
  // Deliberate: a failed optional optimisation must never page. That property
  // is why this drift survived, but making it escalate would be the wrong
  // repair — it would page on something with no user impact. The repair is to
  // stop selecting unmovable rows in the first place.
  const code = reconciler.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  const i = code.indexOf('rebalance: ${s.id} failed (will retry)');
  expect(i).toBeGreaterThan(-1);
  const around = code.slice(Math.max(0, i - 300), i + 200);
  expect(around).toContain('console.warn');
  expect(around).not.toContain('captureException');
});
