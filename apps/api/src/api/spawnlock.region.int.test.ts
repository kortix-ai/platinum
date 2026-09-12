// The per-org spawn lock must serialize within a region, not across regions.
//
// WHY IT MATTERS
// The lock is held across ~10 SEQUENTIAL round trips: the idempotency lookup,
// the concurrent-count and inflight-count queries, schedule()'s
// SELECT … FOR UPDATE plus its UPDATE hosts, the host-region lookup, and the
// INSERT. At the EU CP's measured 13.75 ms per round trip that is ~167 ms of
// lock hold; from a US control plane against the same EU primary it is ~900 ms.
//
// With a GLOBAL key ('sbx-spawn:<org>'), a US spawn head-of-line-blocks EVERY
// EU spawn for the same org — for nearly a second, on the flagship path, for a
// reason no one looking at the EU region could see. That is why the research
// called it the single hardest US blocker.
//
// These tests assert on the LOCK KEY rather than on concurrency, because the
// key is the whole mechanism: hashtext() maps it to the advisory-lock space, so
// two keys that differ take different locks and two that match serialize.

import { expect, describe } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import type postgres from 'postgres';

let pg: ReturnType<typeof postgres> | null = null;
if (DB_READY) pg = intPg();

/** Exactly the key sandboxes.ts builds. */
const spawnKey = (orgId: string, region: string | null) => `sbx-spawn:${orgId}:${region ?? 'any'}`;

/** Does Postgres consider these the same advisory lock? */
async function sameLock(a: string, b: string): Promise<boolean> {
  const [r] = await pg!`SELECT hashtext(${a}) = hashtext(${b}) AS same`;
  return r.same as boolean;
}

describe('the lock key separates regions', () => {
  dbTest('THE FIX: two regions for one org take DIFFERENT locks', async () => {
    // Previously both were 'sbx-spawn:<org>' and therefore the same lock.
    expect(await sameLock(spawnKey('org_1', 'eu-west'), spawnKey('org_1', 'us-east'))).toBe(false);
  });

  dbTest('the same org in the SAME region still serializes', async () => {
    // The property the lock exists for: it closes the TOCTOU between the
    // concurrent-count check and the INSERT.
    expect(await sameLock(spawnKey('org_1', 'eu-west'), spawnKey('org_1', 'eu-west'))).toBe(true);
  });

  dbTest('different orgs never share a lock, region notwithstanding', async () => {
    expect(await sameLock(spawnKey('org_1', 'eu-west'), spawnKey('org_2', 'eu-west'))).toBe(false);
  });

  dbTest('an unpinned create uses a stable "any" bucket, not an empty string', async () => {
    // 'any' rather than '' so the key is readable in pg_locks and cannot
    // collide with a region literally named ''.
    expect(spawnKey('org_1', null)).toBe('sbx-spawn:org_1:any');
    expect(await sameLock(spawnKey('org_1', null), spawnKey('org_1', 'any'))).toBe(true);
    expect(await sameLock(spawnKey('org_1', null), spawnKey('org_1', ''))).toBe(false);
  });

  dbTest('two unpinned creates for one org still serialize with each other', async () => {
    // Region-scoping must not accidentally make the common single-region case
    // concurrent — today every create is unpinned or eu-west.
    expect(await sameLock(spawnKey('org_1', null), spawnKey('org_1', null))).toBe(true);
  });
});

describe('the lock actually excludes, in real Postgres', () => {
  dbTest('the same key blocks a second holder; a different key does not', async () => {
    const a = spawnKey('org_lock_test', 'eu-west');
    const b = spawnKey('org_lock_test', 'us-east');
    const conn1 = intPg(1);
    const conn2 = intPg(1);
    try {
      // Hold `a` in an open transaction.
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      const holding = conn1.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${a}))`;
        await held;
      });
      // Let the lock be taken.
      await new Promise((r) => setTimeout(r, 150));

      // A DIFFERENT region's key must be free.
      const [gotB] = await conn2`SELECT pg_try_advisory_lock(hashtext(${b})) AS ok`;
      expect(gotB.ok).toBe(true);
      await conn2`SELECT pg_advisory_unlock(hashtext(${b}))`;

      // The SAME key must be taken.
      const [gotA] = await conn2`SELECT pg_try_advisory_lock(hashtext(${a})) AS ok`;
      expect(gotA.ok).toBe(false);

      release();
      await holding;
    } finally {
      await conn1.end();
      await conn2.end();
    }
  });
});
