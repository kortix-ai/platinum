# The prod DB is 14.4 ms from the control plane (2026-10-16, read-only)

## Measurements
- CP (Scaleway fr-par, 51.158.243.127) → prod DB (`eu-central-1.pg.psdb.cloud`, PlanetScale Postgres 18.6, AWS Frankfurt 54.93.141.167): `SELECT 1` round trip **p50 14.46 ms** (min 14.33, max 15.34, n=12).
- **Load:** **84 DB transactions/s** against **29.2 CP requests/s** (60 s sample, ~11:50 UTC), so ≥2.9 round trips per request, and ≥42 ms of pure network on an average request before any query does work.
- **Instance:** `shared_buffers` 419 MB, `effective_cache_size` 1.26 GB. That implies ~1.7 GB of RAM for a 9.9 GB database whose hot tables are host_commands 1.8 GB, audit_events 1.6 GB and sandboxes 1.5 GB. Hit ratio 97%; 11.7 billion blocks read from disk since the last reset; ~17 ms per random read (exec-0216.md).
- **No pg_stat_statements.** Per-query cost comes from CP request timings and EXPLAIN.

## What it costs (round trips × 13.4 ms saved if the DB were ~1 ms away)
| path | volume/day | sequential statements | network now |
|---|---|---|---|
| /start (stop→start chain) | ~17.8k | ~14 (multi-region-db.md) | ~190 ms each, ~3.3k user-s/day |
| create | ~2.5k | ~19 | ~270 ms each, ~0.7k user-s/day |
| exec | ~238k | 1–2 (row load: 1 RT, ≈ the "15 ms row load") | ~3–6k s/day |
| GET /v1/sandboxes/:id | ~1M | ~2 | ~27k request-s/day (client polling) |
| /expose (before #1610) | ~294k | ~7 | ~28k request-s/day (#1610 removes most) |
| reconciler, workers | continuous | many | competes for the pool and for DB I/O |

## The fix already exists as a design: docs/multi-region-db.md
- **Design:** REGIONAL tables (hosts, commands, sandboxes, snapshots, metering) in a database local to the region. GLOBAL tables (accounts, keys, orgs, templates, config, webhooks, audit, money) stay in the home database, with read-only copies kept by logical replication.
- **Status:** live for us-east since 2026-09-17. The rig with a local regional DB: create 822 ms, stop 318 ms, start 306 ms, GET 21 ms, exec 17 ms, "the same numbers as a single local database".
- **EU prod has not adopted it:** the EU CP reads and writes everything in Frankfurt.
- **PlanetScale lists no Paris region:** AWS EU is Frankfurt, Dublin, London (https://planetscale.com/docs/plans/regions). The regional DB must therefore sit on Scaleway fr-par, next to the CP (managed PostgreSQL, or self-managed on a dedicated box). Per the design, it must be able to run `CREATE SUBSCRIPTION`.

## Options (decision for the owner)
1. **EU regional DB in fr-par, per multi-region-db.md (recommended).**
   - Moves hot-path reads and writes to ~1 ms; global writes keep going to Frankfurt through `dbGlobal`.
   - The work is mostly done: ownership lint, grants script, subscription procedure, proven on us-east.
   - New: provision the fr-par DB, run the initial copy of the regional tables from prod, cut over the EU CP's `DATABASE_URL`, set `PT_DATABASE_URL_GLOBAL` to Frankfurt.
2. **A bigger PlanetScale instance (RAM).** Fixes the 97% hit ratio and the ~17 ms disk reads, not the 14.4 ms network. Cheap, independent, and worth doing alongside 1.
3. **Fewer round trips per request.** #1610 (/expose fast path), env_vars off the hot path (exec-0216.md), the GET row cache. These help regardless, but each saves one path at a time.

Expected effect of option 1, with no code change to the request paths: ~13 ms off every sequential statement, so /start about −190 ms, create about −270 ms, GET about −27 ms, exec about −13 ms. CP pickup and the reconciler get faster too, and every lock is held for less time.
