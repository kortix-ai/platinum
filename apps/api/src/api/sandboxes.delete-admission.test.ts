import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const source = readFileSync(join(import.meta.dir, 'sandboxes.ts'), 'utf8');

test('DELETE commits its tombstone before publishing sandbox.delete', () => {
  const start = source.indexOf(".delete('/:id', async (c) => {");
  expect(start).toBeGreaterThan(-1);
  const route = source.slice(start);

  // A backup claim filters on deleted_at.  Publishing the destructive command
  // before this write committed previously let the reconciler enqueue a backup
  // for the same sandbox, which made the host defer delete to avoid deleting a
  // live rootfs.  The command must therefore be inserted through the SAME tx.
  expect(route).toMatch(/pipelinedTransaction\(db, async \(tx\) => \{[\s\S]*deleted_at = now\(\)[\s\S]*await enqueueDeleteAndCommit\([\s\S]*\}, tx\);/);
  // The helper commits the entire admission; only returning captured facts may
  // follow it. A later query or callback would execute outside the transaction.
  expect(route).toMatch(/await enqueueDeleteAndCommit\([\s\S]*?\}, tx\);\s*\}\s*return previous;\s*\}\);/);
  // And the wake stays OUTSIDE the transaction. A sandbox whose host was
  // removed has none to wake, so the id is read from the row the tombstone
  // returned rather than the possibly-cached sbx.
  expect(route).toMatch(/\}\);[\s\S]*if \(hostId\) wakeHost\(hostId\);/);
});
