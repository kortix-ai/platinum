import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const scheduler = readFileSync(join(import.meta.dir, 'scheduler.ts'), 'utf8');
const sandboxes = readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8');

test('recent successful exact materialization bridges locality until heartbeat catches up', () => {
  const order = scheduler.slice(
    scheduler.indexOf('      ORDER BY'),
    scheduler.indexOf('      LIMIT 1'),
  );

  expect(scheduler).toContain('preferTemplateId?: string | null');
  expect(order).toContain('recentTemplateMaterialization(preferTemplateId');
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
  const materialized = order.indexOf('recentTemplateMaterialization(preferTemplateId');
  const depth = order.indexOf('${hostInFlightDepth()} ASC,');

  expect(snapshot).toBeGreaterThan(-1);
  expect(materialized).toBeGreaterThan(snapshot);
  expect(depth).toBeGreaterThan(materialized);
});

test('sandbox creation passes the exact template generation to the scheduler', () => {
  expect(sandboxes).toContain('preferTemplateId: tpl.id');
});
