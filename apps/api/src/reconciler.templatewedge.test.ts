// Fence for the template build-wedge reaper (2026-07-22). ROOT CAUSE: the
// template-state transition (building → ready/failed) lives ONLY in the
// /commands/complete handler (hosts.ts). When a template.build_* command goes
// terminal WITHOUT that handler running — the stuck-in_progress reaper marks the
// host_command 'failed' on visibility timeout, or a late/duplicate completion is
// dropped as a no-op — NOTHING flips the templates row. Verified live: host_commands
// 'failed' at 04:42 while templates.state stayed 'building' 8.5 h later, so Kortix
// polled a ppwarm build that never resolved and the session never got a sandbox.
//
// The reaper GUARANTEES a template can never poll 'building' forever: a row building
// past a grace floor (45 min) with NO live (pending/in_progress) build command
// referencing it is terminalized to 'failed'. These are source-introspection
// assertions on the invariants that make that guarantee hold — no DB needed.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');

// Isolate the wedge-reaper UPDATE (anchored on the §3.15 block) so we only match
// that query, not other template writes (e.g. the deprecated-template purge).
const WEDGE = (() => {
  const anchor = SRC.indexOf('WEDGE GUARD');
  expect(anchor, 'wedge-reaper block must exist').toBeGreaterThan(-1);
  const start = SRC.indexOf('UPDATE templates', anchor);
  const end = SRC.indexOf('RETURNING', start);
  expect(start, 'wedge-reaper UPDATE must exist').toBeGreaterThan(-1);
  expect(end, 'wedge-reaper UPDATE must terminate').toBeGreaterThan(start);
  return SRC.slice(start, end);
})();

test('wedge-reaper only touches building templates and flips them to failed', () => {
  expect(/state\s*=\s*'failed'/.test(WEDGE),
    "must set state='failed'").toBe(true);
  expect(/state\s*=\s*'building'/.test(WEDGE),
    "must scope to state='building' rows only — never touch ready/deprecated").toBe(true);
});

test('wedge-reaper requires a grace floor above the build op visibility timeout', () => {
  // The grace MUST sit above the build command's visibility_timeout (1800s = 30 min)
  // so the command has had its chance to go terminal + the 3.1 reaper to fire first;
  // this is a backstop, not the primary path. 45 min gives 15 min of headroom.
  expect(/45 minutes/.test(WEDGE),
    "grace must be the hardcoded 45-minute floor").toBe(true);
  expect(/created_at\s*<\s*NOW\(\)/.test(WEDGE),
    "clock must be created_at (the build-start stamp; a row leaves 'building' the instant it resolves, so a stale created_at can never re-fire)").toBe(true);
});

test('wedge-reaper only fires when NO live build command references the template', () => {
  // The causal condition: a template is wedged iff it has no pending/in_progress
  // build command. Without this the reaper would race a legitimately slow build
  // (paused for boots) and mark it failed while it's still running.
  expect(/NOT EXISTS/.test(WEDGE),
    "must gate on NOT EXISTS a live build command").toBe(true);
  // Exact producing-op allow-list (buildOps.ts), NOT the broad LIKE: a lingering
  // template.build_cancel must NOT count as "a build is still live" (it would
  // suppress the terminalize), and template.patch MUST count.
  expect(/op LIKE 'template\.build_%'/.test(WEDGE),
    "must NOT use the broad, cancel-including LIKE pattern").toBe(false);
  expect(/op IN \$\{BUILD_PRODUCING_OPS_SQL\}/.test(WEDGE),
    "must match producing ops via the centralized exact allow-list").toBe(true);
  expect(/status IN \('pending',\s*'in_progress'\)/.test(WEDGE),
    "must consider only live (pending/in_progress) commands as 'build still running'").toBe(true);
});

test('wedge-reaper is region-scoped so a foreign CP never reaps another region build', () => {
  expect(/regionScope/.test(WEDGE),
    "must region-scope the build host so a foreign-region CP can't terminalize another region's in-flight build").toBe(true);
});

test('wedge-reaper emits an operator-visible host_event', () => {
  const anchor = SRC.indexOf('WEDGE GUARD');
  const block = SRC.slice(anchor, anchor + 4000);
  expect(block.includes("kind: 'template_build_wedged'"),
    "a terminalized wedge must surface as a template_build_wedged host_event").toBe(true);
});
