// A FAILED BUILD THE PLATFORM CAUSED IS NOT THE CALLER'S 422.
//
// POST /v1/sandboxes with `image` answers 422 image_build_failed when the image
// does not build, and 503 image_build_unavailable when the build failed for a
// reason of ours. The only sign of the second is the line the reconciler appends
// to build_logs when it fails the build. RECONCILE_LOST_BUILD must match every
// such line, and must not match the stalled-build line (a hanging RUN causes
// that one too). These are the reconciler's own words, rebuilt the way it builds
// them; the source check fails the test if the reconciler rewords one.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RECONCILE_LOST_BUILD } from './templates';

const reconciler = readFileSync(join(import.meta.dir, '..', 'reconciler.ts'), 'utf8');

const ours: Array<[string, string]> = [
  ['\n[reconcile] build host host_x lost and no healthy replacement host became available within the capacity-wait deadline — terminalized',
    '`build host ${deadHostId} lost and no healthy replacement host became available'],
  ['\n[reconcile] build host lost repeatedly (3 attempt(s), budget=3) — retry budget exhausted — terminalized',
    '`build host lost repeatedly ('],
  ['\n[reconcile] build host host_x lost and this build used a private-repo credential that cannot be safely replayed',
    '`build host ${deadHostId} lost and this build used a private-repo credential'],
  ['\n[reconcile] build wedged in state=building > 45 min with no live build command — terminalized',
    "E'\\n[reconcile] build wedged in state=building > 45 min"],
  ['\n[reconcile: build delivered but no heartbeat for > 30 min — the host never started it] — terminalized',
    '`[reconcile: build delivered but no heartbeat for > ${startGraceMin} min'],
];

test('every line the reconciler writes for a lost host, command or start is ours', () => {
  for (const [line, source] of ours) {
    expect(reconciler.includes(source), `reconciler.ts no longer writes: ${source}`).toBe(true);
    expect(RECONCILE_LOST_BUILD.test(`Step 3/7 : RUN pip install numpy\n${line}`), line).toBe(true);
  }
});

test('a build that went silent on a live host, or an image that failed, stays the caller\'s', () => {
  const stalled = '\n[reconcile] build produced no output for > 20 min while the host stayed live — terminalized as a stalled/wedged build';
  expect(reconciler.includes('`[reconcile] build produced no output for > ${graceMin} min while the host stayed live')).toBe(true);
  expect(RECONCILE_LOST_BUILD.test(stalled)).toBe(false);
  expect(RECONCILE_LOST_BUILD.test('ERROR: process "/bin/sh -c apk add nosuchpkg" did not complete successfully: exit code: 1\n')).toBe(false);
  // A build's own output that merely mentions the words is not the reconciler's line.
  expect(RECONCILE_LOST_BUILD.test('echo "[reconcile] build host lost"')).toBe(false);
});
