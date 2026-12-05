// Durable snapshots (snapshotsDurable.ts): the setting's resolution, and the
// wiring that carries one decision from the snapshot request to both inserts of
// its row and to the host. The behaviour end to end is in
// api/sandboxes.durable-snapshots.int.test.ts (real Postgres).
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { K, REGISTRY, __setConfigValueForTest, durableSnapshotsEnabled, validateOrgOverrides } from './config';

afterEach(() => {
  __setConfigValueForTest(K.ORG_OVERRIDES, {});
  __setConfigValueForTest(K.DURABLE_SNAPSHOTS, false);
});

test('off by default; the org\'s own durableSnapshots wins either way over flags.durable_snapshots', () => {
  expect(REGISTRY[K.DURABLE_SNAPSHOTS].default).toBe(false);
  __setConfigValueForTest(K.ORG_OVERRIDES, {});
  __setConfigValueForTest(K.DURABLE_SNAPSHOTS, false);
  expect(durableSnapshotsEnabled('org_a')).toBe(false);
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { durableSnapshots: true } });
  expect([durableSnapshotsEnabled('org_a'), durableSnapshotsEnabled('org_b')]).toEqual([true, false]);
  __setConfigValueForTest(K.DURABLE_SNAPSHOTS, true);
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { durableSnapshots: false } });
  expect([durableSnapshotsEnabled('org_a'), durableSnapshotsEnabled('org_b')]).toEqual([false, true]);
});

test('the admin PATCH accepts a boolean durableSnapshots and refuses anything else', () => {
  expect(validateOrgOverrides({ org_a: { durableSnapshots: true } })).toBeNull();
  expect(validateOrgOverrides({ org_a: { durableSnapshots: 1 } })).not.toBeNull();
});

const SRC = (f: string) => readFileSync(join(import.meta.dir, f), 'utf8');

test('one decision per snapshot: the request decides once and both inserts of the row use it', () => {
  const sbx = SRC('api/sandboxes.ts');
  const route = sbx.slice(sbx.indexOf(".post('/:id/snapshot'"), sbx.indexOf(".get('/:id/snapshots'"));
  // Decided before the capture transaction, from the sandbox's org.
  expect(route).toContain('const capturedDurable = durableSnapshotsEnabled(sbx.orgId) && !!sbx.hostId');
  // ...and only on a host whose agent keeps durable snapshots (heartbeat durableSnapshotsV).
  expect(route).toContain('&& await hostKeepsDurableSnapshots(db, sbx.hostId);');
  // Sent to the host (it records it in snap-meta.json) only when on: an org
  // without the setting sends the payload it always did.
  expect(route).toContain('durable: capturedDurable ? true : undefined,');
  // The route's own insert and the host completion's insert (hosts.ts).
  expect(route).toContain('...snapshotPlacementFields(capture.hostId, capturedDurable),');
  const hosts = SRC('api/hosts.ts');
  expect(hosts).toContain("...snapshotPlacementFields(origCmd.hostId, payload.snapshotKind === 'user' && payload.durable === true),");
});

test('the orphan sweep drops kept snapshot dirs before it batches, so kept dirs never hold its slots', () => {
  const hosts = SRC('api/hosts.ts');
  expect(hosts).toContain('reapSnapshots = reapBatch(reapable.filter(d => !hasSnapshotRows.has(d)));');
  expect(hosts).not.toContain('reapSnapshots = reapDisk.filter(');
});
