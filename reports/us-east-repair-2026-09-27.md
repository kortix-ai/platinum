# US-East repair — 2026-09-27

Tracking: [#1300](https://github.com/kortix-ai/platinum/issues/1300).
Deployment fix: [#1302](https://github.com/kortix-ai/platinum/pull/1302), merged
as `0baaf93f0bf870e197c92cbce47b6f3d4ded2a0b`.

**Checkpoint: database synchronization and scoped deployments are repaired;
regional lifecycle verification is in progress.** US is quarantined for the repair. This
receipt does not advertise customer capacity or claim redundant infrastructure.

## Database repair

At 17:06 UTC, verified that US migration and runtime credentials target the
same managed US database and inventory: one US host, zero live sandboxes and
zero live volumes. The owner and application roles are distinct. Installed a
PostgreSQL 18 client on `us-cp` to match the managed server and took a
schema-only backup plus the complete migration ledger before mutation.

Applied the five missing migrations from the exact already-released
`c772f373ca47cc72cfcb7d0a0acc2b657fb893a7`. The journal gate proved all 107
entries applied. All 24 operational scripts passed; the destructive historical
`bauth_cutover.sql` was excluded, as in canonical deployment.

Replication recovered immediately after the missing schema arrived:

| Observation | Result |
| --- | --- |
| Publisher backlog at 17:06:05 | 31,190,214,672 bytes; inactive slot |
| Apply worker after migration | PID 834736, advancing stream positions |
| Publisher backlog at 17:16:47 | 34,744 bytes; active, `wal_status=reserved` |
| Publisher backlog at 17:53:25 | 35,616 bytes; active, `wal_status=reserved` |
| Apply/sync errors after recovery | stable at 62,282 / 398 |
| Template/API-key census after catch-up | 1,769 / 174, matching EU at that checkpoint |

No WAL was skipped and no subscription/slot was recreated. The managed
server's original apply-error text was not retrieved; the schema incompatibility
and recovery are directly observed.

At 17:30 UTC, repaired the separate publication/grant drift:

- All 42 existing global tables now belong to `pt_global` and the US
  subscription; all 42 relation states are ready. `bauth_cutover` is an
  ownership-list entry but does not exist on the publisher.
- Revoked US application INSERT/UPDATE/DELETE/TRUNCATE privileges on all
  existing global tables, including `volume_billing_config_epochs`.
- Backed up the one locally seeded pricing epoch. With zero live volumes,
  billing intervals or volume usage rows, replaced that unused seed through
  normal initial replication with the four authoritative EU epochs. IDs,
  effective timestamps and settings fingerprints match the publisher.

At 18:52 UTC, the first real US volume create exposed a further privilege gap:
`permission denied for sequence volume_billing_intervals_id_seq`. A complete
regional-table/sequence check found no regional table DML gaps, but two missing
sequence USAGE grants: `volume_billing_intervals_id_seq` and
`volume_merge_jobs_seq_seq`. Backed up the grants and applied USAGE to those two
regional sequences only. The global pricing-epoch sequence remains denied;
global-table writes remain denied. The unchanged volume canary then passed.

## Real identity and storage proof

A temporary, read-only API key minted in EU was accepted in US in **1,036 ms**.
After revocation in EU, US rejected it in **30,180 ms**, consistent with the
documented 30-second positive auth-cache TTL. Key
`key_01M3HZGPBB3YZB5A3H26K5JBY4` is revoked; independent EU readback found zero
unrevoked `qa-us-replication-20260927-*` keys.

At 17:49 UTC, read all **eight** US-resident template manifests (seven native,
one replicated) and checked all **428 unique referenced chunks** in
`platinum-prod-us`: 428 found, zero errors. This proves object presence; it is
not a claim that every template has been booted under the new release.

At 18:52:55 UTC, volume run `qa-us-volume-1790535169015` passed create,
private-gateway write/read of 65,536 bytes with SHA-256 comparison, restore of
the prior commit after overwrite, and fork with inherited bytes. Both rows
named `us-east` and its own gateway host. Both volumes were deleted, with zero
live test rows remaining, and the host returned to quarantine. The first
pre-repair request also bootstrapped the region's empty volume image through
completed command `cmd_01M3J356CAREVRDHX78FCCFTJN`.

## Configuration and private-RPC preparation

Before canonical Production profile rendering, preserved US database/global
writer roles, pool budgets, region/home region, primary and peer S3 settings,
API origin, regional routing, edge hint secret and RPC identity/trust in
`/etc/platinum/node.env`. `PT_EDGE_DATABASE_URL` explicitly uses the US
regional database. The US edge's staged database and HMAC settings match the
merged CP configuration; its per-host credential is retained.

Canonical shared authentication, encryption, edge HMAC and active signing
settings now come from the Production profile. The historical US snapshot
**public** verification key remains trusted as retired kid `90df8143a4e9cf36`.
Obsolete CP-only flags were retired through an explicit scoped canonical render.

Reissued the host certificate with SANs `23.29.127.142`, `127.0.0.1` and
`172.16.8.10`, retaining its private key. The first post-roll readback correctly
failed: Bun 1.4.2 rejected the trust bundle containing both old and renewed
same-key certificates, although curl accepted it. An isolated Bun probe proved
the old certificate and two-certificate bundle failed while the new certificate
alone returned HTTP 401. Backed up the two-certificate bundle, removed only
the superseded certificate after matching its public key and host identity,
then republished through the host-authenticated `/internal/hosts/:id/vsock-cert`
endpoint to invalidate the serving CP's cached trust. No TLS verification was
disabled. `proxy_reachable=true` was verified at 18:27:31 UTC.

The host now advertises internal IP `172.16.8.10`. At 18:27:49 UTC, private
hostname-verified TLS returned 401 for an invalid credential and 400 for an
authenticated malformed RPC, proving transport plus distinct auth outcomes.
Removed the temporary public-CP source allowance: persistent RPC firewall rules
now accept only private CP source `172.16.8.2`. Public-source RPC is confirmed
unreachable. Guest-level exec/files proof follows in the lifecycle canary.

Authorized the existing Production CI public identity on the US CP and the
host's standard `ubuntu` deployment account, retaining existing access.
Confirmed noninteractive deployment SSH and host passwordless sudo.

Root-only rollback/evidence directory on each US machine:
`/root/platinum-us-repair-20260927`. It contains the applicable pre-change
schema/ledger, pricing/grants, environment, SSH, certificate/trust and firewall
backups. No plaintext credentials belong in this report or GitHub.

## Deployment and verification state

- **Commit:** #1302 merged at `0baaf93f0bf8`; blocking PR checks passed after
  updating the deliberate CP compatibility-path contract.
- **Development:** exact new CP version observed. Real QA run
  `qa-archive-generation-1790531525515` passed 6/6: three distinct archive
  generations, one admission winner, upload/start overlap, latest marker and
  checksum, neighbour continuity, cleanup and temporary-key revocation.
  Independent database readback confirmed both guest rows deleted and zero
  unrevoked temporary QA keys.
- **Branch promotions:** canonical main → staging → prod completed at the exact
  commit above; no release-line history was rewritten.
- **Deployment workflows:** Development CP **36337818526**, Development real host
  roll **36337818690**, Staging promotion/deploy **36338574436 / 36338587952**,
  Production promotion/deploy **36339047039 / 36339067816** all passed.
- **Live public/authenticated smoke:** exact active CP version, health, manifest,
  unauthenticated denial, authenticated listing and TLS passed in all three lanes.
  Release runner completed at **18:09:08 UTC**. The Production promotion run's
  own head is its preceding ref; the downstream deploy and serving CP are the
  exact `0baaf93f0bf8` candidate.
- **US CP/host deployment:** scoped US CP **36339592090** and host **36340048471**
  passed. Both serve `git:0baaf93f0bf8`. Independent readback proved the regional
  DB/bucket, canonical shared identity, sole active `region:us-east` lease,
  fresh host heartbeat, private address and working host reachability after the
  certificate repair. US public health/manifest/auth-gate/authenticated listing
  and TLS passed. US fan-out returned five EU hosts plus its own host.
- **Deployment enrollment:** `us-cp` is in Production `CP_HOSTS` with its
  authenticated Ed25519 host pin; `23.29.127.142` joined `HOSTS` at 18:33 UTC.
  Existing EU targets remain present.
- **EU regional routing:** `PT_REGIONAL_API=1` is active in EU `node.env`, with its
  prior file preserved. Scoped EU blue-green run **36340746568** passed. Active
  runtime and authenticated EU fan-out independently show all six host rows;
  public and authenticated Production smoke passed.
- **Guest-level private exec/files and real preview TLS:** pending the regional
  lifecycle canary.
- **Web:** this change does not change the web app.

At 17:53 UTC, EU still had five ready hosts, zero failed host commands since
17:00 UTC, and zero CP restarts. CP PID 2301134 used 449,912,832 bytes, with
614,051,840-byte peak. Kernel reads since repair start contained no OOM,
I/O-error, NVMe-reset or EXT4-error matches.

## Remaining launch gates

- Verify US native/replicated template boots, archive recovery, preview TLS and
  authenticated fan-out; prove EU regional API routing after its scoped rollout.
- Keep per-org regional grants explicit; perform cleanup and return the host to
  the intended launch state after each canary.
- Second CP, second host and multi-node recovery remain separate capacity work.
- Home-region outage/recovery and regional failover require explicit receipts.

## Canary-discovered cross-region routing repair

Run `qa-us-repair-1790534257501` at 18:37 UTC proved:

- a genuinely nonresident EU template is refused before placement;
- EU-apex create forwards to US and cold-boots its native template;
- the replicated EU template cold-boots directly in US;
- both guests execute successfully through the US endpoint over private RPC.

It then failed EU-apex exec with `404 sandbox_not_found`. The forwarding lookup
assumed foreign sandbox/host rows existed in its local database, which is false
with separate regional stores. Both guests were deleted, independently verified
as no longer live, and the host was quarantined. This was retained as a failed
canary, not reported as complete readiness.

[#1306](https://github.com/kortix-ai/platinum/pull/1306) fixes ownership
discovery: when the local row is absent, bounded caller-authenticated GETs prove
the owning region before forwarding the original mutation once. Local hostless
rows stay local. Peers reject foreign tenants/revoked credentials themselves;
no authorization verdict is cached across callers. Timeouts, redirects,
misidentified rows and ambiguous ownership fail closed.

New real-HTTP peer regressions passed **10/10**; existing routing/cache/create
tests passed **26/26**. The flow map now has 23 suites. Required CI checks passed
and the PR merged as `9cfbd04f9db00e624461b52f050fb1c195f4a729`; canonical
deployment and rerun of the original canary are in progress. Its independent
Vercel preview reported failure; the CLI could not retrieve build logs because
no Vercel credential is available. No web application files changed.

The earlier preflight documentation PR #1301 remains separate. Its edge CI
failed a slow-reader completion assertion (3,040,581 of 4,194,304 bytes, curl
exit 56); the failure is recorded in
[#1299](https://github.com/kortix-ai/platinum/issues/1299#issuecomment-5858302883)
and its failed job passed on attempt 2 without changing or weakening the
assertion. This retry establishes intermittency, not a root cause.
