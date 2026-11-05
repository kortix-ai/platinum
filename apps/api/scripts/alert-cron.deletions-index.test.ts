import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// restorableDestroyed and destroyedDetail ask for the last hour of deletions
// that had a backup, every alert-cron run (2 min). With no index on
// deleted_at each was a parallel seq scan of the whole sandbox_deletions
// ledger: 30,794 buffers and 955 ms on prod 2026-11-03, 14.5% of every block
// the database read. Both predicates must keep the two conditions the
// partial index answers, and the index must keep matching them. A plan cannot
// be seen from CI's tiny tables, so pin the pairing.

const read = (rel: string) => readFileSync(join(import.meta.dir, rel), 'utf8');

function predicate(name: string): string {
  const m = read('alert-cron.ts').match(new RegExp(`\\['${name}', sql\`([\\s\\S]*?)\`\\]`));
  if (!m) throw new Error(`${name} predicate not found in alert-cron.ts`);
  return m[1]!;
}

for (const name of ['restorableDestroyed', 'destroyedDetail']) {
  test(`${name} reads sandbox_deletions by had_backup and a deleted_at window`, () => {
    const q = predicate(name);
    expect(q).toContain('FROM sandbox_deletions d');
    expect(q).toMatch(/WHERE had_backup\s+AND deleted_at > now\(\) - make_interval\(mins => 60\)/);
  });
}

test('sbx_del_backup_deleted_idx holds that window, partial on had_backup', () => {
  const m = read('../migrations/2026-11-03-sandbox-deletions-backup-deleted-index.sql');
  expect(m).toContain("to_regclass('sbx_del_backup_deleted_idx')");
  expect(m).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS sbx_del_backup_deleted_idx\n    ON sandbox_deletions (deleted_at)\n WHERE had_backup;');
});
