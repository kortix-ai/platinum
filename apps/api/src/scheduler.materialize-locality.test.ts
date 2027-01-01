import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const scheduler = readFileSync(join(import.meta.dir, 'scheduler.ts'), 'utf8');
const sandboxes = readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8');
// The template-locality key both placements rank by (allocationStatement, spreadRankStatement).
const locality = scheduler.slice(
  scheduler.indexOf('function templateLocalityRank('),
  scheduler.indexOf('\n}\n', scheduler.indexOf('function templateLocalityRank(')),
);

test('recent successful exact materialization bridges locality until heartbeat catches up', () => {
  const order = scheduler.slice(
    scheduler.indexOf('      ORDER BY'),
    scheduler.indexOf('      LIMIT 1'),
  );

  expect(scheduler).toContain('preferTemplateId?: string | null');
  expect(order).toContain('templateLocalityRank(!!preferTemplateDir, preferTemplateId, req.preferSnapshotRestores ? preferSnapshotName : null)');
  expect(locality).toContain('recentTemplateMaterialization(tplId');
  expect(scheduler).toContain("${metadata}->'recentMaterializations'->${templateId}");
  expect(scheduler).toContain("${metadata}->'recentMaterializations'->>${templateId}");
  expect(order).not.toContain('FROM ${hostCommands} materialized');
});

test('materialized rootfs locality stays below snapshots and above queue depth', () => {
  const order = scheduler.slice(
    scheduler.indexOf('      ORDER BY'),
    scheduler.indexOf('      LIMIT 1'),
  );
  const snapshot = order.indexOf('${snapshotRank(preferSnapshotName)} DESC,');
  const materialized = order.indexOf('templateLocalityRank(!!preferTemplateDir, preferTemplateId');
  const depth = order.indexOf('${hostInFlightDepth()} ASC,');

  expect(snapshot).toBeGreaterThan(-1);
  expect(materialized).toBeGreaterThan(snapshot);
  expect(depth).toBeGreaterThan(materialized);
});

// PROD us-east 2026-12-21: a stateful restore never reads the template rootfs, so a host evicts it while keeping the
// capture; a host holding the create's warm snapshot must count as template-local too.
test('the template-locality key counts a host holding the warm snapshot as local', () => {
  expect(locality).toContain('u.tpl_local');
  expect(locality).toContain('${snapshotRank(snap)} > 0');
});

test('sandbox creation passes the exact template generation to the scheduler', () => {
  expect(sandboxes).toContain('preferTemplateId: tpl.id');
  // ...and whether it restores the capture, with the spawn's own cold-boot conditions.
  expect(sandboxes).toContain('preferSnapshotName, preferSnapshotRestores, minSecretPolicyV');
  expect(sandboxes).toMatch(/const preferSnapshotRestores = statefulMatch && !body\.skipWarmPool && preparedMounts\.length === 0\s+&& heldMounts\.length === 0 && !body\.gpus;/);
});
