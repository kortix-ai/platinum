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
  expect(order).toContain("materialized.op = 'template.materialize'");
  expect(order).toContain("materialized.status = 'done'");
  expect(order).toContain("materialized.payload->>'templateId' = ${preferTemplateId}");
  expect(order).toContain("materialized.created_at > NOW() - INTERVAL '35 minutes'");
  expect(order).toContain("materialized.finished_at > NOW() - INTERVAL '60 seconds'");
});

test('materialized rootfs locality stays below snapshots and above queue depth', () => {
  const order = scheduler.slice(
    scheduler.indexOf('      ORDER BY'),
    scheduler.indexOf('      LIMIT 1'),
  );
  const snapshot = order.indexOf("s->>'name' = ${preferSnapshotName}");
  const materialized = order.indexOf("materialized.op = 'template.materialize'");
  const depth = order.indexOf('${hostInFlightDepth()} ASC,');

  expect(snapshot).toBeGreaterThan(-1);
  expect(materialized).toBeGreaterThan(snapshot);
  expect(depth).toBeGreaterThan(materialized);
});

test('sandbox creation passes the exact template generation to the scheduler', () => {
  expect(sandboxes).toContain('preferTemplateId: tpl.id');
});
