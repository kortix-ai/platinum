import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detailTabs, defaultDetailTab } from '../app/dashboard/detailTabs';

// KEPT FROM workers-tab.test.ts, which went with the Workers tab.
//
// The original case also asserted the cell branch: a cell's drawer opened on
// Logs and listed nothing that would 501. That branch is not in this release --
// there is no cell runtime to open a drawer for -- and the parameter it keyed
// off is gone rather than pinned to false, so the assertions that remain are the
// ones this build can still be wrong about.
//
// Why it exists at all: on 2026-09-05 the drawer opened boxes on a Terminal tab
// that could only fail. The tab list is computed, so it is worth pinning.
test('the sandbox drawer lists Terminal/Files/Snapshots, and Volumes only when enabled', () => {
  const ids = (o: Parameters<typeof detailTabs>[0]) => detailTabs(o).map((t) => t.id);
  assert.deepEqual(ids({ mobile: false, volumesEnabled: true }),
    ['terminal', 'files', 'volumes', 'ports', 'snapshots', 'settings']);
  assert.deepEqual(ids({ mobile: false, volumesEnabled: false }),
    ['terminal', 'files', 'ports', 'snapshots', 'settings']);
  // A phone gets an Overview first, because the terminal is unusable at that width.
  assert.deepEqual(ids({ mobile: true, volumesEnabled: false }),
    ['overview', 'terminal', 'files', 'ports', 'snapshots', 'settings']);
});

test('a freshly opened drawer shows the thing the box is for, or the details on a phone', () => {
  assert.equal(defaultDetailTab({ mobile: false }), 'terminal');
  assert.equal(defaultDetailTab({ mobile: true }), 'overview');
});
