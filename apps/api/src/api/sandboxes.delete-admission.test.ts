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
  // Optional post-COMMIT settlement/audit tails are registered before building
  // the tombstone; the command is still published only by its terminal batch.
  expect(route).toMatch(/pipelinedTransaction\(db, async \(tx\) => \{[\s\S]*?const tombstone = sqlExpr`[\s\S]*deleted_at = now\(\)[\s\S]*return enqueueDeleteWithTombstone\(/);
  // Its returned promise IS the terminal work. No callback query or fallible
  // work may follow the batch, because it carries COMMIT on the same wire.
  // The only thing after it is the transaction's own options (answerAtCommit, delete_settle_after_answer; the
  // slot, delete_pool_share: taken before the transaction's first statement, given back when it ends).
  expect(route).toMatch(/return enqueueDeleteWithTombstone\(\{[\s\S]*?op: 'sandbox.delete',[\s\S]*?\}, tx, tombstone\);\s*\}(?:, \{ answerAtCommit: settleLater(?:, \.\.\.\(deletePoolShare \? \{ slot: acquireDeleteSlot \} : \{\}\))? \})?\);/);
  // And the wake stays OUTSIDE the transaction. A sandbox whose host was
  // removed has none to wake, so the id is read from the row the tombstone
  // returned rather than the possibly-cached sbx.
  expect(route).toMatch(/\}\);[\s\S]*if \(hostId\) wakeHost\(hostId\);/);
});
