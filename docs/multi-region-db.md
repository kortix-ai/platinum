# One database per region

**Status:** groundwork merged into `us-east/integration`; proven on the us-east rig (2026-09-17). Not yet in production.

## Why

A control plane pays one network round trip per sequential statement, and a sandbox lifecycle is a chain of them (create ≈ 19 after the round-trip cuts, stop ≈ 14). From Orangeburg to the Frankfurt database that is 90 ms each: +1.4 s on create for a US user versus an EU user, and no amount of statement surgery gets it under about +0.6 s. The fix is that each region's control planes talk to a database in their own region for everything on the sandbox path.

Measured on the rig (regional database local, global database at Frankfurt distance): create 822 ms, stop 318 ms, start 306 ms, GET 21 ms, exec 17 ms — the same numbers as a single local database. A PlanetScale cluster in AWS us-east-1 is 10–12 ms from Orangeburg (measured), which puts a US create at about 1.05 s against about 1.1 s for EU today.

## The rule

Every table has exactly one writer side. `apps/api/src/db/ownership.ts` is the list; `ownership.test.ts` fails when a table is added without a decision.

| | written by | lives in | read by a regional CP |
|---|---|---|---|
| **GLOBAL** — accounts, keys, orgs, template catalogue, config, webhooks, audit, money | home-region CPs, or any CP through `dbGlobal` | the home database | a local **read-only copy**, kept current by Postgres logical replication, same table name |
| **REGIONAL** — hosts, commands, sandboxes, volumes, snapshots, metering | that region's CPs | that region's database | directly |

One writer per row is what makes this a plain replication setup and not a sync problem: there is nothing to merge.

## What a control plane sees

Two connection strings:

- `DATABASE_URL` — its own region's database. Every read, and every write to a regional table.
- `PT_DATABASE_URL_GLOBAL` — the home region's database. Writes to global tables only, through `dbGlobal` / `sqlGlobal` (`db/global.ts`, pool `PT_DB_POOL_GLOBAL_MAX`, default 4). Unset → same handle as `db`; every deployment today.

`PT_HOME_REGION` (default `eu-west`): only home-region CPs can hold the `global` leader lease and run the global workers (billing sampler, Stripe, invoices, webhook retry, CAS GC, usage export). A regional CP logs once that the scope is not eligible and runs regional work only.

Reads never change. Writes to global tables are the whole job:

- `db/ownership.lint.test.ts` fails on any `db.insert|update|delete(<globalTable>)` in source that is not `dbGlobal`, minus a shrinking allowlist (the billing settlement paths that mix regional and global writes in one transaction — see *Open*).
- On a regional database the global copies carry REVOKEd write grants for the application role (`bun scripts/regional-grants.ts revoke <role> | psql <regional>`), so a misrouted write fails loudly instead of forking the data. The application role must not be the table owner or a superuser for this to bite (on the rig: `platinum_app`, not `platinum_admin`).

## Replication

Home database: `CREATE PUBLICATION pt_global FOR TABLE <global tables>` (list from `scripts/regional-grants.ts`), replica identity FULL on tables without a primary key. Regional database: `CREATE SUBSCRIPTION pt_regional_<region> ... PUBLICATION pt_global`. The subscription applies as its owner, not the application role, so the REVOKEs do not affect it. Requires `wal_level = logical` on the publisher.

PlanetScale Postgres documents publications and replication slots (outbound). It does not document acting as a subscriber. Until that is confirmed with them, the regional database must be one that can run `CREATE SUBSCRIPTION` (RDS/Aurora, Neon, Crunchy, self-managed). Fallback if a subscriber is impossible: read global tables through `dbGlobal` with the existing caches (auth, templates, config, webhooks), at one home round trip per cache miss.

## Failure behaviour

- **Home database unreachable:** regional CPs keep serving the sandbox path in full. Reads of accounts and keys come from the local copy; global writes are audit (buffered), webhook deliveries (retried), key last-used (fire-and-forget) — nothing on the critical path awaits the home database. Replication resumes and catches up when the home database is back; slot retention bounds how long.
- **Regional database unreachable:** that region is down, others are unaffected.
- **A CP crashes:** nothing lives in process; the two databases hold every committed fact.

## Scale

- Regions add a database and a subscription each; the home database publishes once, N subscribers. Watch `pg_replication_slots` retention on the publisher: a region that falls behind holds WAL.
- Per region, CP count × pool size is the regional database's connection budget, same arithmetic as today (`db/client.ts`).
- Global write volume from all regions is small and off the critical path: audit rows, deliveries, ledger entries.
- Cross-region reads: `GET /sandboxes` lists the region behind the regional API the SDK already pins (`api_url` on create). A request for a sandbox that lives elsewhere is proxied to its region (`crossRegionProxy.ts`).

## Open

1. **Billing.** The flush is split: `finalizeInterval` commits one `billing_settlement_outbox` row with its claim and `billingSettlementShip` applies the period accrual and the debit in the global database exactly once (`billing_settlement_claims`), synchronously for a flush that owns its transaction and via the region-leader shipper otherwise. Still to do: the samplers (`billing.ts`, `status.ts`) and `requestMeter` write period tables from every CP and run under the global leader, so a region outside home is not sampled yet — move them under the region leader and through the same outbox.
2. **Template builds** are regional operations on a global row (`templates.state/host_id/build_logs`). Routed through `dbGlobal` now; the clean end state is a regional `template_builds` table with `templates` holding only the catalogue.
3. **Subscriber choice** for the US database (above).
4. The rig's app role and grants live only on us-cp; production roles need the same split (owner ≠ application role).
