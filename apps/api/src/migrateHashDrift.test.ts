// A migration file edited AFTER it was applied is not one that never ran.
//
// 0004_sandbox_name was rewritten by a comment sweep (a7af9a2d) long after every
// database had applied it. The ledger holds the OLD hash, so it can never match
// again — and once the skip gate became blocking, that refused the dev deploy
// outright, and would have refused every deploy on every database predating the
// edit. Which is all of them.
import { test, expect, describe } from 'bun:test';
import { unapplied, KNOWN_HASH_DRIFT } from './db/assert-journal-applied';

const e = (tag: string, when: number, hash: string) => ({ tag, when, hash });

describe('hash drift versus a real skip', () => {
  test('a known-drifted tag is drift, not a skip', () => {
    const entries = [e('0004_sandbox_name', 1781463857956, 'hash_after_edit')];
    const ledger = [{ hash: 'hz', created_at: 1789921793038 }];
    expect(unapplied(entries, ledger)[0].reason).toBe('hash-drift');
  });

  test('an unknown tag below the watermark is still a real skip, and still blocks', () => {
    // The case the gate exists for, and which caught main's 0103-0109 on us-east.
    const entries = [e('0103_storage_nodes', 1789749600589, 'h103')];
    const ledger = [{ hash: 'hz', created_at: 1789921793038 }];
    expect(unapplied(entries, ledger)[0].reason).toBe('below-watermark');
  });

  test('THE INFERENCE THAT DOES NOT WORK: a row at the same `when` proves nothing', () => {
    // Tempting shortcut: "the ledger has a row at this entry's own `when`, so it
    // ran and the file drifted." Two migrations can share a `when`. Here 0049
    // merely TIES the watermark 0048 set, which is a skip — drizzle applies on
    // strict `>`. Inferring drift from the timestamp would hand back a green
    // deploy for a migration that never ran.
    const out = unapplied([e('0049_tie', 1786820400000, 'h49')], [{ hash: 'h_0048', created_at: 1786820400000 }]);
    expect(out[0].reason).toBe('below-watermark');
  });

  test('drift and a real skip are told apart in the same run', () => {
    const entries = [
      e('0004_sandbox_name', 1781463857956, 'hash_after_edit'),
      e('0103_storage_nodes', 1789749600589, 'h103'),
    ];
    const ledger = [{ hash: 'hz', created_at: 1789921793038 }];
    const byTag = Object.fromEntries(unapplied(entries, ledger).map((m) => [m.tag, m.reason]));
    expect(byTag['0004_sandbox_name']).toBe('hash-drift');
    expect(byTag['0103_storage_nodes']).toBe('below-watermark');
  });

  test('the list is closed: nothing new should ever be added', () => {
    // The immutability job refuses a merged migration that changes, so this set
    // records history rather than a policy anyone may extend.
    expect([...KNOWN_HASH_DRIFT]).toEqual(['0004_sandbox_name']);
  });
});
