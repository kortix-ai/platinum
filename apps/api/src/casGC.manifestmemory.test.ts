// Phase 2 of the S3 sweep must not retain the manifests it reads.
//
// THE FAILURE THIS PREVENTS
// `S3File.text()` retains its response body for the life of the PROCESS, and
// the JS collector can neither see it nor free it. Phase 2 reads EVERY live
// manifest — one per template plus two per sandbox — so the sweep's cost was
// the whole live set, resident, permanently. It presented as a daily step
// function rather than a leak: 04:28 -> 4.85 GB on 2026-08-10 and then flat for
// five hours, climbing with the fleet every night (5.01, 5.40, 5.47, 5.94) until
// the cgroup killed the control plane at 04:52 on 2026-08-14.
//
// It read as "not a leak" for four days because heapUsed FELL while rss rose —
// 0.40 GB down against 0.64 GB up at 04:36 — and every tool anyone reached for
// measures the heap. So the guard below measures RSS, which is the number the
// kernel kills on.
//
// This test fetches over loopback rather than mocking, because the retention is
// inside Bun's native S3 client: a mocked client proves nothing about it. Revert
// readManifestText to `.text()` and the growth assertion fails by ~6x.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import {
  readManifestText, sweepMemoryAbort, memAbortPolicy,
} from './casGC';

// ── A local endpoint that answers GetObject ─────────────────────────────────
// ~1.05 MB of manifest, the size prod's actually are: a 10 GiB rootfs at 1 MiB
// chunks is ~10k SHAs of 64 hex characters plus JSON punctuation.
const SHAS: string[] = [];
for (let i = 0; i < 16000; i++) SHAS.push(i.toString(16).padStart(64, 'a'));
const BODY = JSON.stringify({ chunks: SHAS });
const BUF = Buffer.from(BODY);

let server: ReturnType<typeof Bun.serve>;
let client: any;

beforeAll(() => {
  server = Bun.serve({
    port: 0, // ephemeral: never collide with a real service on a dev box
    hostname: '127.0.0.1',
    fetch(req) {
      const p = new URL(req.url).pathname;
      // The two ways a manifest read fails in the field. Both MUST still throw:
      // a live set short one manifest deletes chunks that are in use.
      if (p.includes('missing')) return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
      if (p.includes('denied')) return new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
      return new Response(BUF, { headers: { etag: '"x"' } });
    },
  });
  client = new (Bun as any).S3Client({
    bucket: 'b', endpoint: `http://127.0.0.1:${server.port}`, region: 'us-east-1',
    accessKeyId: 'k', secretAccessKey: 's',
  });
});
afterAll(() => server?.stop(true));

describe('readManifestText', () => {
  test('returns exactly what .text() returns', async () => {
    // The live set must be EXACT. A read that is cheaper but lossy would
    // silently shrink the set of protected SHAs, and in this module a chunk
    // that drops out of the live set is a chunk that gets deleted.
    const viaText = await client.file('m/ok.json').text();
    const viaStream = await readManifestText(client, 'm/ok.json');
    expect(viaStream).toBe(viaText);
    expect(viaStream).toBe(BODY);
    expect(JSON.parse(viaStream).chunks).toHaveLength(SHAS.length);
  });

  test('still THROWS on NoSuchKey and AccessDenied — fail-closed is preserved', async () => {
    // The whole safety argument of phase 2 is that an unreadable manifest
    // aborts the sweep. A read that resolved empty here would parse-fail into
    // an abort today, but it would be an accident rather than the contract.
    expect(readManifestText(client, 'm/missing.json')).rejects.toThrow(/NoSuchKey/);
    expect(readManifestText(client, 'm/denied.json')).rejects.toThrow(/AccessDenied/);
  });

  test('reassembles a character split across two stream chunks', async () => {
    // Streaming trades one buffer for many, and the seam between them is where
    // a hand-rolled reader goes wrong. Bun hands this body over in 10 chunks,
    // the first of 262144 bytes — and 262144 % 3 = 1, so a 3-byte character
    // straddles that boundary. Decoding each chunk independently yields U+FFFD
    // and a body that is no longer what S3 stored.
    //
    // Manifests are hex SHAs and therefore ASCII today, so this is a guard on
    // the helper's contract — "returns exactly what .text() returns" — not a
    // live failure. It is here because that contract is the reason the live set
    // stays exact, and a decoder that mangles input is not a cheap bug to find.
    const text = '€'.repeat(350_000); // ~1.05 MB, every position multi-byte
    const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(Buffer.from(text, 'utf8')) });
    try {
      const c = new (Bun as any).S3Client({
        bucket: 'b', endpoint: `http://127.0.0.1:${s.port}`, region: 'us-east-1',
        accessKeyId: 'k', secretAccessKey: 's',
      });
      expect(await readManifestText(c, 'm/utf8')).toBe(text);
    } finally { s.stop(true); }
  });

  test('THE FAILURE: reading a manifest does not retain it', async () => {
    // Warm up first — the runtime's own arenas, the socket pool and the JIT all
    // settle in the first reads, and counting those as retention would make the
    // bound meaningless in both directions.
    for (let i = 0; i < 50; i++) await readManifestText(client, `m/warm${i}.json`);
    const before = process.memoryUsage().rss;
    const N = 400;
    for (let i = 0; i < N; i++) await readManifestText(client, `m/x${i}.json`);
    const grew = process.memoryUsage().rss - before;

    // Measured on Bun 1.3.14 (prod's version) over these same 400 reads:
    //   .text()             +420 MB — the body, every time, kept for ever
    //   readManifestText      +2 MB
    // 64 MB sits an order of magnitude clear of both, so this is a statement
    // about retention and not about allocator jitter.
    expect(grew).toBeLessThan(64 * 1024 * 1024);
    // And prove the bound is not passing because nothing was read.
    expect(BUF.byteLength * N).toBeGreaterThan(400 * 1024 * 1024);
  }, 120_000);
});

// ── The memory contingency ──────────────────────────────────────────────────
// Pure decisions, because arranging a 3 GB control plane to test them is not an
// option and the decision is the part that has to be right.

const LIMIT = 6 * 1024 ** 3; // MemoryMax on pt-cp, measured

describe('sweepMemoryAbort', () => {
  test('a healthy sweep never trips it', () => {
    // ── THESE NUMBERS WERE RE-DERIVED ON 2026-09-02; THE OLD ONES ARE BELOW ──
    //
    // This test used to assert that 2.60 and 4.49 GiB were both fine, on the
    // measurement that phase 2 peaks at 1.60 GiB (of which ~1 GiB was the live
    // Set) plus the CP's own 0.26-0.99 GB. Both halves have since moved:
    //
    //   - ShaPrefixSet replaced `new Set<string>()` at 8 bytes per SHA, so the
    //     live set is ~134 MB at 13.2 M chunks, not ~1.8 GB. Phase 2 is now the
    //     CHEAP phase.
    //   - What actually dominates is phase 4 — a capped orphan list plus the
    //     batch collection now keep it near ~0.5 GB rather than the ~1.7 GB it
    //     reached on 2026-09-01.
    //
    // And the ceiling itself had to come down regardless of the footprint: at
    // 0.75 it sat ABOVE selfHeal's handover line, so the sweep never yielded and
    // the handover fired instead — into a cp-swap.sh that refuses to swap while
    // a sweep is running. The ordering is pinned in memoryLimitOrdering.test.ts;
    // this test pins the band the sweep is expected to live in.
    expect(sweepMemoryAbort({ usedBytes: 1.00 * 1024 ** 3, limitBytes: LIMIT })).toBeNull();
    expect(sweepMemoryAbort({ usedBytes: 1.60 * 1024 ** 3, limitBytes: LIMIT })).toBeNull();
    expect(sweepMemoryAbort({ usedBytes: 2.40 * 1024 ** 3, limitBytes: LIMIT })).toBeNull();
  });

  test('stands the sweep down BEFORE the control plane hands over', () => {
    // 2.52 GiB is 0.42 of the limit; the handover is 0.50 = 3.00 GiB. The gap is
    // the whole point: the sweep must have dropped its lease before selfHeal
    // tries to swap colours, because cp-swap.sh refuses that swap while a sweep
    // holds it. Prod 2026-09-02 had the two the other way round and deadlocked.
    const stop = sweepMemoryAbort({ usedBytes: 2.6 * 1024 ** 3, limitBytes: LIMIT });
    expect(stop).toContain('memory guard:');
    expect(stop).toContain('2.60');
    // Exactly ON the ceiling stops too: `<` is the only comparison that makes
    // "crossed 42%" true at the moment it says so.
    expect(sweepMemoryAbort({ usedBytes: LIMIT * 0.42, limitBytes: LIMIT })).toContain('memory guard:');
    // And it fires with the whole rest of the ladder still ahead of it.
    expect(LIMIT * 0.42).toBeLessThan(LIMIT * 0.50);
  });

  test('an unmeasurable box sweeps rather than refusing to sweep', () => {
    // No cgroup v2 (a dev box), or no limit set at all. There is no ceiling to
    // measure against, and "we cannot measure memory" must not become "GC is
    // off" — a sweep that silently never runs is this file's other outage.
    expect(sweepMemoryAbort(null)).toBeNull();
    expect(sweepMemoryAbort({ usedBytes: 5 * 1024 ** 3, limitBytes: Infinity })).toBeNull();
    expect(sweepMemoryAbort({ usedBytes: 5 * 1024 ** 3, limitBytes: 0 })).toBeNull();
    // NaN is the one that bites. Every comparison against it is false, so a
    // ceiling built from it makes `used < ceiling` false and the sweep aborts —
    // on EVERY run, for ever, reporting a limit of "NaN GiB". A sweep that
    // silently never runs is the failure this file has already had twice.
    expect(sweepMemoryAbort({ usedBytes: 5 * 1024 ** 3, limitBytes: NaN })).toBeNull();
  });
});

describe('memAbortPolicy', () => {
  const MEM = { ran: false, reason: 'memory guard: rss 3.20 GiB crossed 50% of the 6.00 GiB cgroup limit' };
  const LEASE = { ran: false, reason: 'another cas sweep is already running' };

  test('one stand-down is not news, two in a row is', () => {
    // Paging on the first would page every time the contingency works, and an
    // alert that fires on a working mechanism is the one people learn to skip.
    expect(memAbortPolicy(0, MEM)).toEqual({ streak: 1, alert: false });
    expect(memAbortPolicy(1, MEM)).toEqual({ streak: 2, alert: true });
    expect(memAbortPolicy(2, MEM)).toEqual({ streak: 3, alert: true });
  });

  test('a completed run clears it', () => {
    // The bound on never-sweeping: the streak only survives while the sweep
    // keeps failing to finish.
    expect(memAbortPolicy(1, { ran: true })).toEqual({ streak: 0, alert: false });
    expect(memAbortPolicy(5, { ran: true })).toEqual({ streak: 0, alert: false });
  });

  test('an unrelated abort neither counts nor CLEARS', () => {
    // The trap. A lost lease or a bad credential says nothing about memory, so
    // it must not reset the streak — otherwise a CP alternating "already
    // running" with a memory stand-down never reaches two, and a sweep that has
    // been standing down every night never reports it.
    expect(memAbortPolicy(1, LEASE)).toEqual({ streak: 1, alert: false });
    expect(memAbortPolicy(1, { ran: false, reason: 'live set empty (0 manifests) — refusing to sweep' }))
      .toEqual({ streak: 1, alert: false });
    expect(memAbortPolicy(0, { ran: false, reason: undefined })).toEqual({ streak: 0, alert: false });
  });

  test('a PARTIAL memory stand-down counts, even though the run did work', () => {
    // The trap this missed for as long as phase 4 had no memory check at all.
    // Phase 4 can stop on memory having already moved thousands of objects: that
    // run reports ran=true with no `reason`, because it did real work. Reading
    // `ran` first therefore laundered a nightly stand-down into a clean bill of
    // health, the streak never reached two, and "the sweep can no longer finish"
    // could never be said out loud.
    const PARTIAL = {
      ran: true,
      stoppedBy: 'memory guard: rss 2.60 GiB crossed 42% of the 6.00 GiB cgroup limit',
    };
    expect(memAbortPolicy(0, PARTIAL)).toEqual({ streak: 1, alert: false });
    expect(memAbortPolicy(1, PARTIAL)).toEqual({ streak: 2, alert: true });
  });

  test('a run that finished cleanly still clears the streak', () => {
    // The other half: `stoppedBy` is undefined on a complete run, so nothing
    // about the change above keeps a healthy sweep looking sick.
    expect(memAbortPolicy(3, { ran: true, stoppedBy: undefined })).toEqual({ streak: 0, alert: false });
  });

  test('a partial stop for a NON-memory reason neither counts nor clears', () => {
    // Same discipline as the ran=false path: a duration or lease stop says
    // nothing about memory and must not move the memory streak in either
    // direction, or an alternating fleet never reaches two.
    expect(memAbortPolicy(1, { ran: true, stoppedBy: 'maximum safe sweep duration exceeded: 720m >= 720m' }))
      .toEqual({ streak: 1, alert: false });
  });

  test('a lease abort on a hot streak does not page as a memory abort', () => {
    // reportAbort dispatches on the CURRENT reason but reads the LATCHED alert
    // flag. If the flag survived a non-memory abort, "already running" would
    // page as a memory capability loss.
    expect(memAbortPolicy(2, LEASE)).toEqual({ streak: 2, alert: false });
  });
});
