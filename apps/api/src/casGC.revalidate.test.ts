// The orphan list answers "was this garbage when we looked?". Only revalidation
// answers "is it still?".
//
// The sweep freezes its live set, then LISTs the whole chunk store, then moves
// what it classified. In prod those three phases span 4–9 hours nightly, over
// 175k–366k chunks. A template build or stop-snapshot landing anywhere inside
// that window can DEDUP onto a classified chunk — the writer HEADs chunks/<sha>,
// gets a hit, uploads nothing, and publishes a manifest referencing a chunk this
// sweep is on its way to deleting. A HEAD does not move LastModified, so the
// 48 h safety window never saw it either.
//
// The file's original argument was that the trash NAMESPACE made this unraceable
// because "a concurrent writer HEAD-misses and simply re-uploads". That only
// covers a writer whose HEAD lands AFTER the move. Measured on the prod bucket
// 2026-08-08: of 27,875 SHAs quarantined while still referenced, 27,866 had no
// live copy left — the re-upload rescue had fired for NINE, 0.03%, and left
// 822 of 1,642 template manifests readable only through the reader's fallback.
//
// So the orphan list is re-checked against manifests published since it was
// built, before every batch. These tests pin the two properties that make that
// worth anything: it runs before the FIRST batch (which is what retires the
// hours-long LIST window), and a revalidation that cannot answer STOPS the run.

import { test, expect, describe } from 'bun:test';
import { quarantineInBatches } from './casGC';

const SHA = (n: number) => n.toString(16).padStart(64, '0');
const keysFor = (shas: string[]) => shas.map((s) => `local/chunks/${s.slice(0, 2)}/${s}`);

const shas = Array.from({ length: 1200 }, (_, i) => SHA(i));
const keys = keysFor(shas);
const sizes = keys.map(() => 1024);

/** The live-again set, in the shape quarantineInBatches consumes. */
const relive = (members: string[]) => {
  const s = new Set(members);
  return { has: (sha: string) => s.has(sha) };
};

describe('the live set is re-asked while the sweep runs', () => {
  test('THE RACE: a chunk referenced since classification is skipped, not moved', async () => {
    const moved: string[] = [];
    const r = await quarantineInBatches({
      keys, sizes, batchSize: 500, concurrency: 4,
      gate: async () => ({ ok: true }),
      revalidate: async () => relive([shas[7]!, shas[900]!]),
      move: async (k) => { moved.push(k); return true; },
    });
    expect(r.skippedRelive).toBe(2);
    expect(r.moved).toBe(1198);
    // Not merely uncounted — never handed to the mover at all. The mover is the
    // only thing in this sweep that destroys anything.
    expect(moved).not.toContain(keys[7]);
    expect(moved).not.toContain(keys[900]);
  });

  test('revalidation runs before the FIRST batch, not just between them', async () => {
    // This is the whole point. Everything in the orphan list was classified by a
    // LIST that finished up to 4.8 h ago in prod; checking only from batch 2
    // onward would license the first 500 moves against that stale judgement.
    let checks = 0, movesBeforeFirstCheck = 0;
    await quarantineInBatches({
      keys, sizes, batchSize: 500, concurrency: 4,
      gate: async () => ({ ok: true }),
      revalidate: async () => { checks++; return relive([]); },
      move: async () => { if (checks === 0) movesBeforeFirstCheck++; return true; },
    });
    expect(movesBeforeFirstCheck).toBe(0);
    expect(checks).toBe(3); // one per batch
  });

  test('a revalidation that THROWS stops the run, keeping what already moved', async () => {
    // Fail-closed, like every other enumeration failure in this file. A manifest
    // we could not read may reference any chunk in the remaining list, so
    // carrying on is the under-inclusive live set that deletes data.
    let checks = 0;
    const r = await quarantineInBatches({
      keys, sizes, batchSize: 500, concurrency: 4,
      gate: async () => ({ ok: true }),
      revalidate: async () => {
        if (++checks > 1) throw new Error('manifest fetch failed');
        return relive([]);
      },
      move: async () => true,
    });
    expect(r.moved).toBe(500);              // the batch that was licensed
    expect(r.stoppedBy).toContain('revalidation failed');
    expect(r.stoppedBy).toContain('fail-closed');
  });

  test('a revalidation failure on the FIRST batch moves nothing', async () => {
    let moves = 0;
    const r = await quarantineInBatches({
      keys, sizes, batchSize: 500, concurrency: 4,
      gate: async () => ({ ok: true }),
      revalidate: async () => { throw new Error('live-manifest query failed'); },
      move: async () => { moves++; return true; },
    });
    expect(moves).toBe(0);
    expect(r.moved).toBe(0);
    expect(r.stoppedBy).toBeTruthy();
  });

  test('the live-again set is cumulative — a chunk protected once stays protected', async () => {
    // The real closure keeps adding to ONE set across batches. If a later
    // revalidation returned only its own delta, a chunk that came alive during
    // batch 1 would be moved when batch 3 reached it — and batch 3 is two hours
    // later in prod, which is the whole span this guard exists to cover.
    //
    // 510 lands in batch 2 and 1100 in batch 3; both are learned at the FIRST
    // check and must survive to the batch that reaches them.
    const grown: string[] = [];
    const moved: string[] = [];
    const r = await quarantineInBatches({
      keys, sizes, batchSize: 500, concurrency: 4,
      gate: async () => ({ ok: true }),
      revalidate: async () => {
        if (!grown.length) grown.push(shas[510]!, shas[1100]!);
        return relive([...grown]);
      },
      move: async (k) => { moved.push(k); return true; },
    });
    expect(r.skippedRelive).toBe(2);
    expect(r.moved).toBe(1198);
    expect(moved).not.toContain(keys[510]);
    expect(moved).not.toContain(keys[1100]);
  });

  test('no revalidate hook keeps the pre-existing behaviour', async () => {
    // The gate tests and every existing caller pass no hook; they must not start
    // skipping anything.
    const r = await quarantineInBatches({
      keys, sizes, batchSize: 500, concurrency: 4,
      gate: async () => ({ ok: true }),
      move: async () => true,
    });
    expect(r.moved).toBe(1200);
    expect(r.skippedRelive).toBe(0);
  });

  test('the gate is consulted before the revalidation, so a closed fleet costs nothing', async () => {
    // Revalidation re-reads manifests out of S3. A sweep that is not allowed to
    // move anything must not pay for that.
    let revals = 0;
    const r = await quarantineInBatches({
      keys, sizes, batchSize: 500, concurrency: 4,
      gate: async () => ({ ok: false, reason: 'no ready hosts' }),
      revalidate: async () => { revals++; return relive([]); },
      move: async () => true,
    });
    expect(revals).toBe(0);
    expect(r.moved).toBe(0);
  });
});
