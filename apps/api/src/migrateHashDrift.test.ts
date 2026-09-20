// A migration file edited AFTER it was applied is not a migration that never ran.
//
// 0004_sandbox_name was rewritten by a comment sweep (a7af9a2d) long after every
// database had applied it. The ledger holds the OLD hash at the entry's own
// `when`. unapplied() matched on hash alone, so it called that never-applied —
// and once the skip gate became blocking, that refused every deploy on every
// database predating the edit. Dev hit exactly this.
import { test, expect, describe } from 'bun:test';
import { unapplied } from './db/assert-journal-applied';

const e = (tag: string, when: number, hash: string) => ({ tag, when, hash });

describe('hash drift versus a real skip', () => {
  test('a row at the entry\'s own when, under another hash, is drift — not a skip', () => {
    const entries = [e('0004_sandbox_name', 1781463857956, 'hash_after_edit')];
    const ledger = [
      { hash: 'hash_when_it_ran', created_at: 1781463857956 },
      { hash: 'hz', created_at: 1789921793038 },   // the chain has moved far past it
    ];
    expect(unapplied(entries, ledger)[0].reason).toBe('hash-drift');
  });

  test('no row at that when is still a real skip, and still blocks', () => {
    // The case the gate exists for: another branch landed a later `when` first,
    // so drizzle steps over this one in silence.
    const entries = [e('0103_storage_nodes', 1789749600589, 'h103')];
    const ledger = [{ hash: 'hz', created_at: 1789921793038 }];
    expect(unapplied(entries, ledger)[0].reason).toBe('below-watermark');
  });

  test('an entry above the watermark with no row is unapplied', () => {
    const entries = [e('0200_future', 2000000000000, 'hf')];
    const ledger = [{ hash: 'hz', created_at: 1789921793038 }];
    expect(unapplied(entries, ledger)[0].reason).toBe('unapplied');
  });

  test('drift and a real skip are told apart in the same run', () => {
    const entries = [
      e('0004_sandbox_name', 1781463857956, 'hash_after_edit'),
      e('0103_storage_nodes', 1789749600589, 'h103'),
    ];
    const ledger = [
      { hash: 'hash_when_it_ran', created_at: 1781463857956 },
      { hash: 'hz', created_at: 1789921793038 },
    ];
    const byTag = Object.fromEntries(unapplied(entries, ledger).map((m) => [m.tag, m.reason]));
    expect(byTag['0004_sandbox_name']).toBe('hash-drift');
    expect(byTag['0103_storage_nodes']).toBe('below-watermark');
  });
});
