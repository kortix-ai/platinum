# k6 — Volumes API read path

Run 2026-09-19 against the unified-volumes control plane (:3082) driving the live
two-host rig. Config `juicefs-s3-writethrough` (`close_implies: D3`), workload
`api-read`, 30 s per rung, one pre-existing volume reused across the whole ladder.

Operations per iteration: `GET /v1/volumes/:id`, `GET /v1/volumes?limit=50`,
`GET /v1/volumes/:id/attachments`, `GET /v1/volumes/limits`.

| VUs | p50 | p95 | p99 | requests | req/s | error rate |
|---:|---:|---:|---:|---:|---:|---:|
| 1  | 0.46 ms | 0.80 ms  | 1.13 ms  | 67 736  | 2 258 | 0.000% |
| 4  | 0.94 ms | 2.05 ms  | 3.95 ms  | 114 056 | 3 801 | 0.000% |
| 16 | 3.13 ms | 7.01 ms  | 10.01 ms | 141 656 | 4 721 | 0.000% |
| 32 | 6.61 ms | 16.43 ms | 31.49 ms | 126 976 | 4 230 | 0.000% |

Throughput peaks near 16 VUs at ~4 700 req/s. At 32 VUs throughput falls while
latency roughly doubles: that is the sustainable-capacity knee, not a failure.
No errors at any rung.

## What this is NOT

**These are API-path latencies. A read carries no durability rung**, so nothing
here may be compared against a write measurement, and the `close_implies: D3`
label on the config describes the configuration, not these numbers.

The storage-path figure measured on this rig is **226 ms per open-append-close,
cross-host, at D3** (bytes S3-durable on close; the mount runs with `--writeback`
off). It includes control-plane exec round-trip overhead and is an upper bound on
the storage path, not an isolated storage measurement.

Still **NOT MEASURED**: D0/D1 inside the guest, cross-sandbox visibility as a
timed rung, cold-vs-warm cache, sustained soak, and any JuiceFS-vs-Lix
head-to-head (refused by design — Lix can claim only D0-unverified against
JuiceFS's D3).

## Three harness defects this run exposed, and the fixes

1. **A create-per-rung ladder read as saturation.** The first attempt reported a
   100% error rate at 32 VUs. It was the organization's 5-volume JuiceFS cap, hit
   on the fourth rung — not load. The ladder now reuses one volume; teardown
   already refuses to delete a volume whose name it did not mint, so reuse is safe.
2. **The config measured the wrong engine.** `type: "shared"` with no driver
   resolves to the legacy object path, so a config named for JuiceFS was
   exercising `object_fuse`. Configs now name their driver, and the create sends
   the idempotency key the JuiceFS lifecycle requires.
3. **`api-files` cannot run against JuiceFS at all** — the direct file API answers
   `409 juicefs_direct_file_api_unavailable`. A create-heavy ladder also measures
   the per-organization rate limiter rather than storage. Hence `api-read`, which
   states plainly that it claims no rung.
