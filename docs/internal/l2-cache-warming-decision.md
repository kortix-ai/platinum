# Decision record: L2 cache warming

**Status:** decided — do not build proactive warming. Ship observability; keep the reseed
specified and unbuilt behind a data gate.
**Date:** 2026-08-18
**Scope:** the regional L2 CAS cache (`hosts/host-agent/internal/regionalcache`, `apps/api/src/api/cacheNodes.ts`).

## The question

Should the L2 node be proactively populated — on cold registration, on a newly-enabled host,
or by operator action — so that hits appear sooner than organic traffic would produce them?

## The answer

No. Three organic warming paths already exist, and the highest-value one is being clipped by a
bug. Fixing the clip delivers what warming promised without adding a new subsystem.

### The three paths that already warm L2

| Path | Where | What it warms |
|---|---|---|
| Producer push | `internal/cas/upload.go` | Every chunk of a fresh build or snapshot is pushed to L2 *before* its manifest publishes |
| Read-through fill | `internal/cas/materialize.go` → `fillEncodedChunkCache` | Every chunk fetched from S3 is written back to L2 |
| L1 template warmer | `internal/cas/warmer.go`, list from `apps/api/src/api/hosts.ts` | Runs through the same materializer, so it back-fills L2 as a side effect |

A newly-enabled host therefore needs no warming at all. Its first miss costs one S3 fetch —
which is exactly the pre-L2 status quo, a latency reversion rather than a failure — and that
same fetch populates L2 for every other host in the region.

### What is actually broken

The producer path, which warms the chunks most likely to be resumed cross-host, is dropping
about 21% of its writes. Measured on the production node over 11 hours: 157,438 PUTs,
33,323 rejections, all of them write-side, with zero evictions and a healthy disk. Causes:
a 200 ms read budget applied to a 1 MiB synchronous write, 64-wide producers against 32 PUT
slots that refuse instantly, and a 30-second fill-suppression window opened by a *single*
failure. Read-through fills are also being dropped — one host logged `fill queue full` with
`suppressed_since_last=3721`.

That is the real warming work item, and it is a bug fix, not a feature.

## Why the proposed reseed was rejected

Three failure shapes this codebase has already paid for, each of which the obvious design
reproduces:

1. **The sampler.** Per-fill accounting written to Postgres would run at roughly 200-500
   rows/sec during a producer burst. A billing sampler writing 2-4 rows per sandbox per second
   is what took the production database down. All accounting here stays in memory on the node
   and rides the two heartbeat row-updates that already exist.
2. **The self-retriggering loop.** An auto-trigger on cold registration has a predicate that
   stays true for the whole warm, and loses progress on restart. A duplicate PUT still ships
   the full 1 MiB body before the node answers, so a re-warm of an 800 GiB plan re-ships
   800 GiB. Compare the template prewarm that performed 1,078 pointless materializations.
3. **Capacity pinning.** A warm plan larger than the free space below the high watermark
   evicts the *organic* working set. Backdating is defeatable twice over: restart re-indexing
   uses file mtime, so an un-`Chtimes`'d backdate evaporates; and a relative backdate still
   outranks organic entries idle longer than the offset. Compare warm-replica claims pinning
   3.9 TiB, 74% of fleet headroom.

Industry practice supports the same conclusion. Cloudflare and Fastly ship no proactive edge
warming. Bazel and sccache content-addressed caches ship none, because content addressing
self-warms. `systemd-readahead` was deleted outright once its predictions stopped paying for
themselves. The systems that *do* warm — Kraken's preheat, eStargz landmarks, pg_prewarm's
autoprewarm, memcache cold-cluster warmup, EVCache replica warming — all warm against a known,
enumerated working set, which is precisely what a content-addressed chunk cache lacks.

Notably, this platform already implements the Kraken-style preheat: producer push before
manifest publish. The pattern is present; it is just leaking.

## What ships instead

**Observability, entirely in node memory, no new tables and no migration:**

- fill-class labels (`producer` / `readthrough` / `reseed` / `recovered`) carried on an
  `X-Platinum-Fill-Class` request header, and an `everRead` bit per entry
- `stored_total{class}`, `first_read_total{class}`, `evicted_unread_total{class}` — which
  together answer whether pushed bytes are ever read before eviction
- a ghost-miss counter: a two-generation bloom filter of evicted SHAs, tested on every 404,
  so "we had it and threw it away" becomes visible
- write-path rejection counters split by reason, and PUT saturation gauges — today the one
  saturated resource is the only one with no `active`/`peak`/`limit` exported

## The gate

Build the reseed only if, after at least two weeks of genuine three-host operation following
the PUT-path fix, **either** ghost misses exceed 5% of GETs, **or** a real cold-node event
takes more than 48 hours of organic traffic to recover its hit rate.

If that gate is met, the shape is fixed in advance: operator-triggered only, one
`host_commands` row per template, a host pushing from its own L1 (never the node pulling —
the node must never hold object-storage credentials), a dedicated client with its own circuit
state, concurrency 2, paced, entries inserted at epoch `lastAccess` *and* `os.Chtimes`, aborting
on the first 507, completion reported through the existing command-complete flow. No new
endpoints, no new grant purposes, no new tables.

If the gate is not met — the expected outcome — the reseed stays unbuilt and this record
explains why, with numbers rather than intuition.

## Rollout lesson

A cross-host cache cannot be validated by canarying a single host. With one host enabled, and
that host also the producer, L2 is a strict subset of that host's own L1: it is only ever asked
for chunks the host already lacks locally, which are exactly the chunks L2 cannot hold. The hit
rate is then mathematically pinned at zero, and reads as a broken feature. This was observed
in production for several days — 60,569 GETs, zero hits, zero bytes served.

The minimum honest canary is producer on host A, consumers on hosts B and C.
