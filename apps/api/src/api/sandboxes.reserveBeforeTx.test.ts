import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// placement.reserve_before_spawn_tx moves the create's capacity reservation out
// of the spawn transaction (scheduler.reserveBeforeTx.int.test.ts measures why).
// A reservation outside the transaction is NOT rolled back with it, so every way
// the create can end without committing must hand it back. The handler is
// ~1,800 lines; pin the wiring.

const SBX = readFileSync(join(import.meta.dir, 'sandboxes.ts'), 'utf8');
const handler = SBX.slice(SBX.indexOf("\n  .post('/', "), SBX.indexOf("const finalState = await maybeWait(c, sbxId, 'provisioning'"));

test('only the unpinned path reserves early, and only behind the flag', () => {
  expect(handler).toContain(
    // Fenced canary keeps every capacity write inside the regional resource transaction.
    'const reserveEarly = !fencedCreate && cfgBool(K.SPAWN_RESERVE_BEFORE_TX) && worker === null && !tpl.hostId;');
});

test('the early reservation and the in-transaction schedule() ask for the same placement', () => {
  expect(handler).toContain('early = await reserveHost(unpinnedPlacement(undefined, null));');
  expect(handler).toContain(': await schedule(unpinnedPlacement(deferral, roomiest), tx);');
  // The cid is still drawn inside the collision-retried transaction, on the
  // same round trip as the placed host's reads; no reservation = no capacity.
  // A keyed create sends the same pair behind its lookup, and reuses that answer.
  expect(handler).toContain('earlyPlacement = Promise.allSettled([placeReserved(early, tx), placedReads(early.id)]);');
  expect(handler).toContain('const placementReads = earlyPlacement ?? Promise.allSettled([placeReserved(early, tx), placedReads(early.id)]);');
  expect(handler).toMatch(/startLockedSecrets\(\);\s+const reads = await placementReads;/);
  expect(handler).toContain('placement = early === null ? null');
});

test('the placed host is read once, after placement is known, on every path', () => {
  // One call per path: scheduled, reserved, and reserved behind a keyed lookup.
  // The last two share `earlyPlacement`, so a keyed create still sends one.
  expect((handler.match(/placedReads\(/g) ?? []).length).toBe(3);
  expect(handler).toMatch(/if \(!placement\) \{ outcome = \{ kind: 'no_capacity', pinnedHostId, workerHost \}; return; \}\s+placed = await placedReads\(placement\.hostId\);/);
});

test('a create that does not commit returns the reservation, and only once', () => {
  // In-transaction refusals leave it to the code after the transaction...
  expect((handler.match(/if \(early === undefined\) await releaseCapacity\(/g) ?? []).length).toBe(3);
  // ...which returns it on any outcome but a committed cold create...
  expect(handler).toMatch(/if \(outcome\?\.kind === 'cold'\) earlyKept = true;\s+else if \(early\) \{\s+await releaseCapacity\(early\.id,[^;]+;\s+early = undefined;/);
  // ...and the finally returns it only before downstream transaction work
  // began. A bounded keyed opening may SELECT while external gates settle;
  // that read-only opening cannot have consumed the reservation. Once the
  // gates and read join, an ambiguous downstream commit must retain it.
  expect(handler).toContain('if (early && !earlyKept && (!spawnTxBegan || keyOnlyTransaction)) await releaseCapacity(early.id,');
  // Terminal gates own their booking transactionally and skip the external
  // key-only overlap. The rollback fallback re-enters this guarded branch.
  expect(handler).toMatch(/if \(overlapKeyGates && !terminalGates\) \{\s+keyOnlyTransaction = true;\s+const \[key\] = inOrder\(tx, \[authoritativeKeyQuery\(tx\)\]\);/);
  expect(handler).toContain('const [gate, read] = await Promise.allSettled([acquireGates(), key]);');
  expect(handler).toMatch(/keyOnlyTransaction = false;\s+spawnTxBegan = true;/);
});
