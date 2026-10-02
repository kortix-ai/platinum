// The question this answers is "is this process serving on the schema its own
// tree describes?", and the only healthy answer is 0. The interesting cases are
// the two ways it can be non-zero and the one way it must not lie.
import { test, expect, describe } from 'bun:test';
import { unapplied } from './db/assert-journal-applied';

const e = (tag: string, when: number, hash: string) => ({ tag, when, hash });

describe('unapplied migrations', () => {
  test('a fully applied tree is 0', () => {
    const entries = [e('0001_a', 100, 'ha'), e('0002_b', 200, 'hb')];
    const ledger = [{ hash: 'ha', created_at: 100 }, { hash: 'hb', created_at: 200 }];
    expect(unapplied(entries, ledger)).toEqual([]);
  });

  test('an entry below the watermark is the SILENT class and says so', () => {
    // Exactly what happened to us-east: another branch landed a later "when"
    // first, so drizzle's one-shot watermark read skipped these without a word.
    const entries = [e('0101_snap_refs', 1789584138742, 'h101'), e('0102_billable', 1789663200589, 'h102')];
    const ledger = [{ hash: 'hbranch', created_at: 1789725264833 }];
    const missing = unapplied(entries, ledger);
    expect(missing.map((m) => m.tag)).toEqual(['0101_snap_refs', '0102_billable']);
    expect(missing.every((m) => m.reason === 'below-watermark')).toBe(true);
  });

  test('an entry above the watermark is a plain unapplied, which needs a human', () => {
    const entries = [e('0003_c', 300, 'hc')];
    const ledger = [{ hash: 'ha', created_at: 100 }];
    expect(unapplied(entries, ledger)[0].reason).toBe('unapplied');
  });

  test('an empty ledger does not read as healthy', () => {
    const entries = [e('0001_a', 100, 'ha')];
    expect(unapplied(entries, []).length).toBe(1);
  });

  test('the watermark is over the WHOLE ledger, including rows this tree does not know', () => {
    // A row from a migration that is not in this journal still raises the
    // watermark. That is the cross-branch case, and missing it is the bug.
    const entries = [e('0101_x', 500, 'hx')];
    const ledger = [{ hash: 'hother', created_at: 900 }];
    expect(unapplied(entries, ledger)[0].watermark).toBe(900);
  });
});
