// Every write that changes a sandbox's lifecycle must invalidate the exec cache.
//
// loadSbxCached serves the exec route a row for up to CACHE_TTL_MS. On
// 2026-07-30 an exec arrived 96ms after a delete, read a cached row that still
// said state='running' / deleted_at=null, sailed past the 404 guard, and spent
// five seconds dialling a vsock socket that had already been torn down:
//
//   sandbox.exec: guest vsock …/vsock.sock :18047 unreachable after 5s:
//   connect: no such file or directory
//
// The behavioural fix is tested in sandboxes.exec-cache.int.test.ts. This is the
// part that keeps it fixed: nothing FAILS when a new lifecycle write forgets to
// invalidate — the bug is silent, rare, and only shows up as a confusing error
// on a customer's box — so the omission has to fail here instead.
//
// Pure source analysis: no DB, no server, runs in CI on every push.

import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = readFileSync(join(import.meta.dir, 'sandboxes.ts'), 'utf8');
const LINES = SRC.split('\n');

/** A write is "lifecycle" when it changes state or deleted_at — those are what
 *  make a cached row dangerous (exec dispatching at a VM that is gone or was
 *  never started). Changing a name or exposed ports cannot mislead exec. */
const LIFECYCLE_FIELD = /\bstate:\s*'|\bdeletedAt:|SET\s+state\s*=|deleted_at\s*=/;

/** Statement boundary: drizzle chains and raw sql`` blocks both end on a line
 *  whose trailing character closes the statement. Good enough for a lint, and
 *  it fails loudly (rather than silently passing) if a statement is unclosed. */
function statementAt(start: number): { text: string; end: number } {
  let text = '';
  for (let i = start; i < Math.min(start + 40, LINES.length); i++) {
    text += LINES[i] + '\n';
    if (/;\s*$/.test(LINES[i])) return { text, end: i };
  }
  return { text, end: Math.min(start + 40, LINES.length - 1) };
}

/** Collect every lifecycle write with the line it ends on. */
function lifecycleWrites(): Array<{ line: number; end: number; text: string }> {
  const out: Array<{ line: number; end: number; text: string }> = [];
  for (let i = 0; i < LINES.length; i++) {
    // transitionSandboxState (sandboxState.ts) is a state write by definition.
    const guarded = /\btransitionSandboxState\(/.test(LINES[i]) && !/^\s*(import|\})/.test(LINES[i]);
    const isWrite = guarded ||
      LINES[i].includes('db.update(sandboxes)') ||
      /UPDATE\s+\$\{sandboxes\}/.test(LINES[i]);
    if (!isWrite) continue;
    const { text, end } = statementAt(i);
    if (!guarded && !LIFECYCLE_FIELD.test(text)) continue;   // name / ports / metadata only
    out.push({ line: i + 1, end, text });
    i = end;
  }
  return out;
}

/** An invalidate must follow in the same route block — not "somewhere in the
 *  file".  A lifecycle mutation may be inside a transaction, in which case
 *  invalidation must deliberately wait until after commit rather than racing a
 *  reader that could refill the cache from the pre-commit row. */
function invalidatedWithin(end: number, span = 48): boolean {
  return LINES.slice(end + 1, end + 1 + span).some((l) => l.includes('invalidateSbx('));
}

test('the scan finds real writes (a lint that matches nothing passes vacuously)', () => {
  // This is the failure mode that hides regressions: a pattern that quietly
  // stops matching makes every assertion below trivially true.
  expect(lifecycleWrites().length).toBeGreaterThanOrEqual(10);
});

test('every lifecycle write invalidates the exec cache', () => {
  const missing = lifecycleWrites()
    .filter((w) => !invalidatedWithin(w.end))
    .map((w) => `sandboxes.ts:${w.line}  ${LINES[w.line - 1].trim().slice(0, 90)}`);
  expect(missing).toEqual([]);
});

test('the delete route — the exact 2026-07-30 path — invalidates', () => {
  // Its row write is raw SQL (`SET state = CASE … END, deleted_at = now()`),
  // which a grep for db.update(sandboxes) misses entirely. That is how it was
  // overlooked, so it is pinned by name.
  const i = LINES.findIndex((l) => /SET state = CASE WHEN host_id IS NULL THEN 'deleted' ELSE 'stopping' END, deleted_at = now\(\)/.test(l));
  expect(i).toBeGreaterThan(-1);
  const { end } = statementAt(i);
  expect(invalidatedWithin(end)).toBe(true);
});

test('both start hand-offs invalidate on success, and the fallback invalidates on a lost claim', () => {
  // Success is shared by the atomic booking and the separately booked fallback.
  const helperAt = SRC.indexOf('const finishStart = async (hostId: string) => {');
  expect(helperAt).toBeGreaterThan(-1);
  const helper = SRC.slice(helperAt, SRC.indexOf('let earlyStart:', helperAt));
  expect(helper.indexOf('invalidateSbx(id);')).toBeGreaterThan(helper.indexOf('handOffStartClaim(c);'));
  expect(helper.indexOf('invalidateSbx(id);')).toBeLessThan(helper.indexOf('await maybeWait('));
  const atomic = SRC.slice(SRC.indexOf('if (atomicResident &&'), SRC.indexOf('if (!volNeeds.minVolV) {', SRC.indexOf('if (atomicResident &&')));
  expect(atomic).toContain('if (queued) return finishStart(sbx.hostId)');
  const at = SRC.indexOf('const queued = await startCommand.insert();');
  expect(at).toBeGreaterThan(-1);
  const fallback = SRC.slice(at, SRC.indexOf("  .post('/:id/resize'", at));
  const lost = fallback.slice(fallback.indexOf('if (!queued) {'), fallback.indexOf('handOffStartClaim(c);'));
  expect(lost).toContain('invalidateSbx(id);');
  expect(lost).toContain("return err(c, 404, 'sandbox_not_found'");
  expect(fallback).toContain('return finishStart(fresh!.hostId!);');
});

test('invalidateSbx sweeps by id across org buckets, never a single guessed key', () => {
  // Cache keys are org-scoped because that scoping is a cross-tenant security
  // property (see loadSbxCached). Deleting one guessed bucket would leave the
  // owner's entry live after an admin-initiated delete.
  const fn = SRC.slice(SRC.indexOf('export function invalidateSbx'));
  const body = fn.slice(0, fn.indexOf('\n}'));
  expect(body).toContain('endsWith');
  expect(body).toContain('sbxCache.delete');
  // The preview proxy's route too (previewRouteCache.ts): a lifecycle write
  // that left it would sign the old state into the next preview's route hint.
  expect(body).toContain('forgetPreviewRoute(id);');
});

test('the exec route still reads through the cache', () => {
  // The cache is why exec is 5-30ms. If a future change makes exec read the DB
  // directly the invalidation work is pointless — and this test should be
  // deleted deliberately, not left passing over a cache nobody uses.
  const i = LINES.findIndex((l) => l.includes(".post('/:id/exec'"));
  expect(i).toBeGreaterThan(-1);
  expect(LINES.slice(i, i + 12).some((l) => l.includes('loadSbxCached'))).toBe(true);
});
