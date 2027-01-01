# US-East repair — 2026-09-27

Tracking: [#1300](https://github.com/kortix-ai/platinum/issues/1300).
Deployment fix: [#1302](https://github.com/kortix-ai/platinum/pull/1302), merged
as `0baaf93f0bf870e197c92cbce47b6f3d4ded2a0b`.

Routing fix: [#1306](https://github.com/kortix-ai/platinum/pull/1306), merged
as `9cfbd04f9db00e624461b52f050fb1c195f4a729`.

**Final checkpoint, September 28 at 01:56 UTC:** both Production CPs serve `ce9991b48857f0293e79d0a29f40055354fb1c81`.
The final Development regression, canonical promotions, EU continuity proof, and all 19 US access checks passed.
US is ready for authorized organizations; independent cleanup passed and existing grants survived.
The agreed topology uses one blue-green control-plane machine per region.
Multi-host US failover remains unproved.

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
unreachable. Guest-level exec/files subsequently passed in the lifecycle canary.

Authorized the existing Production CI public identity on the US CP and the
host's standard `ubuntu` deployment account, retaining existing access.
Confirmed noninteractive deployment SSH and host passwordless sudo.

Root-only rollback/evidence directory on each US machine:
`/root/platinum-us-repair-20260927`. It contains the applicable pre-change
schema/ledger, pricing/grants, environment, SSH, certificate/trust and firewall
backups. No plaintext credentials belong in this report or GitHub.

## Initial deployment and verification state (#1302)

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
  passed. Both then served `git:0baaf93f0bf8`. Independent readback proved the regional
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
- **Guest-level private exec/files and real preview TLS:** subsequently passed;
  see the final canary receipts below.
- **Web:** this change does not change the web app.

At 17:53 UTC, EU still had five ready hosts, zero failed host commands since
17:00 UTC, and zero CP restarts. CP PID 2301134 used 449,912,832 bytes, with
614,051,840-byte peak. Kernel reads since repair start contained no OOM,
I/O-error, NVMe-reset or EXT4-error matches.

## Remaining launch gates

- Add a second US CP and second host, then prove in-region drain/failover and
  multi-node recovery. Current US inventory remains one CP and one host.
- Prove wider regional/home-region outage resilience. The completed drill only
  cut this US CP's outbound home-database connections, not an entire region.
- Close #1300's replication-monitoring gap: expose null/unmoving apply positions
  and rising apply errors clearly rather than treating worker/keepalive presence
  as progress. The original managed-server apply-error text is still unavailable.
- Review explicit per-org regional grants and the intended launch state before
  enabling customer placement; the sole US host remains quarantined.
- Retain the independent incident follow-ups: [#1297](https://github.com/kortix-ai/platinum/issues/1297)
  (final OOM allocation unidentified), [#1299](https://github.com/kortix-ai/platinum/issues/1299)
  (including intermittent slow-reader failure), original inode-corruption cause
  and four dormant failed-start sandboxes. Browser/Better Stack and flowcheck
  evidence remain unavailable.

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
deployment and the remaining canary checks completed as recorded below. Its independent
Vercel preview reported failure; the CLI could not retrieve build logs because
no Vercel credential is available. No web application files changed.

The earlier preflight documentation PR #1301 remains separate. Its edge CI
failed a slow-reader completion assertion (3,040,581 of 4,194,304 bytes, curl
exit 56); the failure is recorded in
[#1299](https://github.com/kortix-ai/platinum/issues/1299#issuecomment-5858302883)
and its failed job passed on attempt 2 without changing or weakening the
assertion. This retry establishes intermittency, not a root cause.

## Final canonical release (#1306)

| Lane | Promotion | Exact-SHA deployment | Result |
| --- | --- | --- | --- |
| Development | merge to `main` | [36342295976](https://github.com/kortix-ai/platinum/actions/runs/36342295976) | passed, including subsequent live archive QA |
| Staging | [36342879794](https://github.com/kortix-ai/platinum/actions/runs/36342879794) | [36342897726](https://github.com/kortix-ai/platinum/actions/runs/36342897726) | passed |
| Production | [36344284390](https://github.com/kortix-ai/platinum/actions/runs/36344284390) | [36344300437](https://github.com/kortix-ai/platinum/actions/runs/36344300437) | passed, both configured CPs |

At **19:49:40 UTC**, independent GitHub readback proved `main`, `staging` and
`prod` all at `9cfbd04f9db00e624461b52f050fb1c195f4a729`. Direct active-color
reads proved `pt-cp` (PID 2314184) and `us-cp` (PID 781095) both serving
`git:9cfbd04f9db0`. The Production promotion's own head SHA is its preceding
`prod` ref; the linked downstream deployment serves the exact promoted SHA.
The US host remains `git:0baaf93f0bf8`; #1306 is a CP-only change.

Public health, manifest, unauthenticated denial, authenticated listing and
verified TLS passed all three lanes during release. Production-apex and US
regional public/authenticated smoke passed again after the outage drill, with
the final regional check at **19:53:26 UTC**. Staging has no sandbox hosts;
substantial pre-promotion runtime regression proof came from Development.
No web application files changed in these repairs; the failed #1306 Vercel
preview remains a separate build-evidence gap, not a passing web-readiness claim.

## Final scoped US canary receipts

The following are cumulative receipts, not a claim that the first runner passed
unchanged. Every attempt cleaned up its guests and returned the host to quarantine.

### Lifecycle run `qa-us-repair-1790537614950` (19:33 UTC)

- Exact CP/host versions, isolated inventory and private address passed.
- Nonresident EU template refused before placement.
- Native US and replicated templates cold-booted and executed; create requests
  took 430 ms through the EU apex and 342 ms directly through US respectively.
- Previously failing EU-apex exec now forwarded to the US guest in **416 ms**.
- Private-RPC upload/download matched a **1,048,576-byte** SHA-256 fixture.
- Two distinct archive epochs restored the latest bytes from `platinum-prod-us`,
  with the neighbouring guest remaining intact.
- Preview then returned 502. The test had backgrounded `busybox httpd` through
  one-shot exec, whose process-group cleanup correctly killed it. Edge logs
  confirmed upstream 502s; the runner failed, and both guests were deleted.

### Fixture correction run `qa-us-repair-1790538250554` (19:44 UTC)

The runner switched to the documented managed-process API, asserted a returned
handle and a correct guest-local HTTP response, then obtained the real signed
preview's 200 response and expected body. Its next assertion incorrectly
expected 401/403 for a missing preview token. The implemented edge contract is
404 with `x-pt-edge-verdict: token-required`; this attempt failed and cleaned up.
The corrected assertion checks both the exact status and reason header.

### Remaining-check run `qa-us-repair-1790538447254` (19:47–19:48 UTC)

All **17** checks passed, preserving the earlier completed lifecycle evidence:

- Native boot through EU-apex create, private exec and 1 MiB file checksum.
- Managed HTTP process survives its starting request and answers inside the guest.
- Real regional preview hostname resolves and serves the expected guest body
  over verified HTTPS with a signed link; removing the token returns the exact
  404 / `token-required` denial.
- Authenticated US fan-out reaches EU; EU global listing includes the real US
  guest and reports no unavailable region.
- US-only home-database-link drill blocked all three resolved home DB addresses
  on outbound TCP 5432, after proving regional addresses were disjoint and no
  unrelated US guests existed. An independent **180-second** systemd rollback
  timer was installed before the firewall change.
- During the cut: get **146 ms**, exec **136 ms**, files **860 ms**, stop
  **1,526 ms**, start **1,589 ms**; each passed its 8-second budget. Monitoring
  answered in **2,255 ms**. Two audit records remained durably queued.
- Firewall removed at **19:48:01 UTC**. Both audit and settlement outboxes
  drained in **4,136 ms** after restoration; guest bytes still matched.
- Cleanup at **19:48:06 UTC**: no host residue, zero live owned rows, host quarantined.

## Post-test health and remaining incident evidence

Independent reads at **19:48–19:49 UTC** found:

| Check | Observed result |
| --- | --- |
| EU host inventory | five ready hosts |
| EU replication slot `pt_us_east` | active, reserved, **0 bytes lag** |
| US subscription | all **42** relations ready; apply/sync counters unchanged at 62,282 / 398 |
| US resources/outboxes | zero live sandboxes, volumes, audit rows or unshipped settlement rows |
| US host | quarantined, private `172.16.8.10`, reachable, heartbeat age 4 seconds |
| US failed host commands since 17:00 | zero |
| Active CP process restarts | zero on both EU and US |
| CP memory | EU 291,205,120 bytes (543,457,280 peak); US 169,566,208 bytes |
| Kernel checks since 17:00 | no matched OOM, I/O error, NVMe reset or EXT4 error on either CP |
| Outage firewall | temporary `pt_us_home_drill` table absent |

EU had one failed command since 17:00: a delete at 19:39:03 was deliberately
deferred while the same sandbox's start was executing. The start completed; the
next delete succeeded at 19:39:10 and the row was deleted. No pending/executing
commands were older than 30 minutes. This is recorded rather than reporting a
false zero-error census.

The evidence PR's initial Tests failure (**36342622497**) was a `mermaid`
dependency tarball extraction failure before web tests ran. The failed web-unit
job passed on retry at 19:25:35 without code changes; all checks on evidence
commit `540acf073ac44ae264f28308d8201bd0e4fb4b3d` were green. Final receipt edits
have their own subsequent PR checks.

## Subsequent replication-monitoring follow-up

[#1308](https://github.com/kortix-ai/platinum/pull/1308) merged at **20:33 UTC**
as `cd944581b3fdd1c92a547acded7db28bc1e31e4b`. It replaces the transport-position
interpretation with the matched publisher slot's confirmed-flush position,
exposes known/healthy/stalled-progress/readiness gauges and cumulative apply/sync
error counters, and makes the regional live verifier require healthy progress.
Both catalogue reads are capped and concurrent scrapes are coalesced. This closes
the code gap identified above; exact lane deployment receipts are tracked on the
PR and #1300 separately from the earlier deployed repair checkpoint.

All PR checks passed: Tests **36348050775**, Quality **36348050771**, Secret Scan
**36348050844**, and the Vercel preview. Focused regressions passed **24/24**.
Real Development fixture `qa-replication-health-1790540167846` used two disposable
PostgreSQL clusters and a non-superuser observer. A real apply-error restart loop
produced 13 errors, a 240-byte backlog and 60-second confirmed-position stall;
health correctly became zero. Removing the fixture's schema conflict restored
the marker, zero lag and health=1 while preserving all 13 historical errors.
Missing/disabled subscriptions and unreachable-publisher observations also
passed. The subscription, slot and both clusters were removed; Development's
serving PostgreSQL remained at its original `wal_level=replica` and API health
passed. A subsequent idle-to-backlog observation-window regression passed too.

At **20:24 UTC**, three read-only runs of the final collector using the actual
US runtime's two database roles reported healthy known progress, one matching
subscription, active worker/slot, zero unready tables and unchanged 62,282 / 398
error counters. Observed lag was 0 / 0 / 2,880 bytes; no new privileges were needed.
The release gate additionally reruns the disposable-cluster fixture with source
blobs matched to the exact merge commit before Staging/Production promotion.

### Expanded Development regression gate

At the user's request, promotion was held for broader live E2E coverage.
`qa-broad-1790541902244` passed the reliability fixture's 13 checks and the
archive-generation fixture's six checks on Development `git:cd944581b3fd`.
This includes real context/spec builds, snapshot rollback, clone isolation,
three stop/resume cycles, off-host backup restore, preview TLS, and three fresh
archive generations with concurrent admission and neighbour continuity. Owned
resources were deleted and the temporary QA credential was revoked.

The subsequent cross-client run found a distinct pre-existing routing defect:
single-region Development advertised Production's default `api_url`, so SDK
handles received 401s on follow-up file/process calls even though direct
Development REST/CLI/MCP calls worked. The failed receipt is retained as
`qa-broad-1790542513790`; its sandbox was deleted and both QA keys revoked.
[#1309](https://github.com/kortix-ai/platinum/pull/1309) fixes the lane origin
and passes the 17-test focused origin suites. Broader live retesting and exact release
receipts remain required. Python dependencies and the QA volume feature gate
were also missing from the fixture. Browser/flowcheck access remains unavailable.

### Cross-client live follow-up (22:10 UTC)

#1309 merged as `bcb00cf22588bfaf76a409b1bc096306c75c2045`; Development
deployment **36351070966** passed. It also fixes the typed concurrent-resume
conflict exposed by its integration CI. The original race assertion is retained.

On that exact serving build, `qa-broad-1790546494682` passed TypeScript binary,
ranged, atomic and searched files; a real watch event; managed binary stdin and
logs, offset continuation, signal/deadline exits and SSE; PTY resize; Python
sync/async execution and files; CLI live operations and binary transfer; MCP
stdio/confinement; key scope/escalation/revocation/expiry; and origin-observed
secret injection, guest non-disclosure, restricted egress and detach. The earlier
secret-create refusal was the intended owner/admin gate on a userless fixture
key. The corrected fixture uses an expiring key attributed to the QA owner.

Two checks remain blocking rather than being converted to skips:

- Individual signed-preview revocation was ineffective because the host edge
  deliberately has no database access, while its revocation set depended on
  polling PostgreSQL. #1312 adds a bounded, fail-closed gateway revocation check
  for HTTP and WebSocket admission. Exact Development live proof is pending.
- Development volume hosts use `prod/` in bucket `daytonah`, while the CP uses
  `dev/`. The canonical-empty record belongs to the host fingerprint; the CP
  attempted to copy a missing `dev/vol/_platform/empty/10/image.json`. #1313
  tracks the namespace repair and missing placement guard. Production uses a
  different bucket/region. No host storage namespace was changed: the two hosts
  hold 16 running, seven stopped and seven archived non-QA sandboxes whose
  historical template/chunk/backup reads must survive any migration.

Independent 22:10 UTC cleanup proof found all 23 matching QA sandboxes deleted,
12 matching templates deprecated (the intended soft-deletion contract), all
nine matching keys revoked, no live QA volumes/secrets, erased secret-version
ciphertext, and no matching guest directories/processes on either Development
host. Volume flags are back to their original disabled state and the temporary
QA override is absent. No replication-cluster directories or rollback timers
remain; the serving PostgreSQL retains `wal_level=replica`.

#1310 preserves the broader executable client suite and explicit coverage gaps.
The broad promotion gate is still not green. Production promotion remains held.

### Development storage repair and preview deployment (22:29 UTC)

#1312 passed fresh full CI and merged as
`574f75e94cf386305735bcaaf1e4c57b9cb91c2e`. Its exact Development deployment
**36354942456** passed. #1314 adds the CP/host volume storage-identity placement
guard; its merge and live proof are still pending.

The operational namespace repair passed in `qa-storage-prefix-1790547925213`:

- Drained one Development host at a time, waited for active host commands,
  checked long-running operations and uninterruptible threads, backed up
  `host.env` root-only, and changed only the Development bucket prefix to `dev`.
- Both agents returned fresh volume-v2 heartbeats with the CP's fingerprint
  and reachable private RPC. Both were restored to `ready`.
- All 16 pre-existing guest processes retained their original PIDs across the
  two restarts; the live QA neighbour retained its PID and checksum too.
- An old-prefix archived guest and a stopped guest resumed with the same
  random-byte checksums; the old-prefix `pt-base` template booted afterward.
  CAS reads derive their prefix from stored manifest keys. Explicit historic
  archive/backup keys and all old objects were retained.
- All four repair guests were deleted and the temporary key revoked. Two
  earlier template-minimum preflights and one host-self authorization preflight
  failed before any host mutation; their receipts and cleanup were retained.

The independent volume-flag rollback now invokes the existing atomic config
functions under the Development CP runtime identity. Its idempotent preflight,
execution and public API readback passed; the temporary timer/script were
removed. The prior public-admin 403 path is no longer the rollback dependency.

At 22:27 UTC independent cleanup proved 30 QA sandboxes deleted, 12 templates
deprecated, all 13 run keys revoked, secret-version ciphertext erased, bindings
revoked, no live QA mounts/webhooks/commands, no guest directory/process residue
on either host, and restored volume flags. A later client run must obtain its
own fresh cleanup proof.

Production read-only smoke still passed. Both Production CPs remained on
`git:9cfbd04f9db0`; all five EU volume hosts and the US host matched their own
CP's storage fingerprint. US stayed quarantined with zero live guests/volumes,
42 ready subscriber relations and unchanged apply/sync counters (62,282/398).

### Complete client proof and regional admin follow-up

The complete client run `qa-broad-1790548106051` passed on `git:574f75e94cf3`.
Its child run `qa-client-surface-1790548109097` passed all 26 checks.
This includes preview revocation, origin-observed secrets, exact-HMAC webhooks,
volume commit/restore/fork/tags and guest read-only mount/detach behavior.
Independent 22:30 UTC cleanup confirmed 32 deleted sandboxes, 13 deprecated
templates, 16 revoked keys, erased secret ciphertext and zero guest process or
directory residue. The volume flags and QA override returned to their baseline.

#1314 merged as `7248b0164f51666c5b73fa966011d0968bdd583f`.
Its exact Development deployment **36356007043** passed.
#1310 integrated that main state and passed all checks on `e64ac892`.
It merged as `43397836225a34c1278f9e75fcf96b947d0d1849`.
The final combined-SHA Development regression remains required before promotion.

Live inspection found the admin overview still queried only EU's regional database.
#1315 adds regional inventory, incomplete-region reporting and region-aware host actions.
It also adds per-organization US grants while retaining EU as the home default.
The operator catalogue includes quarantined regions; customer availability requires
both the organization's grant and ready capacity.

The follow-up also fixes implicit EU visibility when a granted tenant calls the US API.
Picker requests now contact only entitled sibling regions.
Cached answers are separated by the requested region set.
Focused API and web regressions pass, including real route composition and failed-peer handling.
The initial web CI failure came from a Bun test import in a TypeScript web test.
The fixture now uses the repository's Node `.mjs` test pattern.
Web typecheck passes locally; fresh full CI remains pending.
The browser is disconnected and the flowcheck skill is unavailable.

The agreed topology is one control-plane machine with blue-green instances per region.
US already has that layout: green serves, blue is inactive, and restart counts are zero.
A second control-plane machine is not a prerequisite for selected-organization access.
US still has one sandbox host; multi-host failover remains unproved.

At 23:13 UTC Production public and authenticated smoke passed.
US remained on `git:9cfbd04f9db0` with its host quarantined.
Existing US grants belong only to the operator workspace and the admin organization.
No customer grants were added during this implementation phase.

### Unified customer workflow and EU continuity baseline (September 28)

#1315 passed full CI and merged as `ffe43345ed3d34c6af80db5c7e58316c4666e47b`.
Development deployment **36359115903** passed for that exact commit.
Live run `qa-admin-region-1790552788712` passed seven grant and inventory checks.
EU stayed visible before, during, and after the isolated QA US grant.
Tenant self-grant failed; quotas survived; the key was revoked and the grant restored.

Customer-path review found additional gaps before Production promotion:

- Default sandbox lists omitted regional workloads.
- Browser terminals ignored each sandbox's returned API origin.
- Explicit image builds could run before regional admission and forwarding.
- Template cancellation and deletion consulted the entry region's local tables.

#1316 fixes these paths and adds region selection to the existing create drawers.
EU-only lists make no peer request; existing EU inline-image cache names remain unchanged.
Regional lists retain chronological ordering, global pagination, exact counts, and incomplete-region reporting.
Template build admission covers explicit and omitted regions on the US endpoint.
Cancellation and deletion forward once after ownership validation.
The owning region checks active sandbox pins before template deletion.

All CI checks passed at `2dbac400c7ecd736ec6ea8c5223b4db5e19276e2`.
The squash merge is `7d18269202292e0b7d8f7acd88196bb2d62134ac`.
Its Vercel Development deployment **6699711877** reports success.
The exact Development control-plane deployment and final live regression are running.
Production remains on `9cfbd04f9db00e624461b52f050fb1c195f4a729` at this checkpoint.

The read-only EU baseline captured five healthy hosts, 74 running rows, and 76 guest processes.
The receipt preserves host boot IDs, process IDs, and process start times for post-release comparison.
Three authenticated list round trips measured 419, 103, and 97 milliseconds from the operator Mac.
These samples describe this path; they do not establish fleet latency percentiles.
Production health, manifest, auth gate, authenticated list, and TLS checks passed.

The browser remains disconnected and `flowcheck` remains unavailable.
No browser click-through result is claimed.

### Exact combined-SHA Development gate (00:18 UTC)

Development deployment **36360835866** passed for `7d18269202292e0b7d8f7acd88196bb2d62134ac`.
The live admin run `qa-admin-region-1790554329133` passed all seven checks again.
Its key was revoked, its grant restored, and its denied create left no sandbox.

Broad run `qa-broad-1790554331161` passed on that exact serving build:

| Suite | Result | Coverage |
| --- | --- | --- |
| Reliability | 13/13 | Context/spec builds, file checksums, snapshot rollback, clone isolation, lifecycle cycles, off-host recovery, preview TLS |
| Archive generations | 6/6 | Three fresh archive generations, concurrent admission, newest-data checksums, neighbour continuity |
| Cross-client | 26/26 | TypeScript, Python sync/async, CLI, MCP, files, process streams, PTY, credentials, previews, secrets, webhooks, volumes, cleanup |

The parent receipt binds all four driver blobs to the release commit.
Its log SHA-256 values are:

- Reliability: `5fd5135e05e76498e65eebffba9dcea92a89cc3df7d141192fabc83797ffcb07`.
- Archive: `d3a43a6b199d96574dc59b54e19a53bd158ed91924d8ba9bdb4cc3087e32af4a`.
- Clients: `785712c449dc7376a12442a3fd6a453f24f55bc6a292a25238b8fc3d3a7b9f57`.

Independent cleanup finished at **00:18:12 UTC**.
The cumulative census found 38 deleted QA sandboxes, 16 deprecated templates, and 19 revoked run keys.
Both Development hosts had zero matching guest directories or processes.
No live QA mounts, webhooks, commands, or secret bindings remained.
Deleted secret versions carried erased-ciphertext tombstones.
Both volume flags returned to false; temporary volume and region grants were absent.
No active volume-rollback timer or script remained.

The promotion receipt now requires this matching broad receipt and its independent cleanup result.
The separate replication fault proof still requires matching collector and fixture blobs.
Browser click-through, disabled compatibility routes, and US multi-host failover remain explicit coverage gaps.

### Canonical release and EU continuity (01:05 UTC)

All three release branches reached `7d18269202292e0b7d8f7acd88196bb2d62134ac`.

| Lane | Promotion | Exact-SHA deployment | Result |
| --- | --- | --- | --- |
| Development | Merged #1316 | 36360835866 | Passed |
| Staging | 36362108096 | 36362126466 | Passed |
| Production | 36363936207 | 36363954814 | Passed |

The first Staging attempt failed during dependency extraction, before deployment.
The same-SHA canonical retry passed; no test assertion was removed.
Vercel reported successful exact-SHA builds for each lane.
Staging reused the commit deployment record and published its result through commit status.
The verifier now accepts that result only after the lane's promotion timestamp.
Production's Vercel build is `4wjfWFMoQkPH6NbXVjkNTTXRh1rZ`.
Development and Staging web routes remain protected by Vercel sign-in.

Both Production CPs passed public health, exact manifest, auth-gate, authenticated-list, and TLS checks at 01:05 UTC.
Their active processes independently reported `git:7d1826920229`.
US replication reported 264 bytes of lag, known positions, active worker/slot, and zero unready tables.
Historical apply/sync counters stayed at **62,282 / 398**.
The first Python-origin health probe received Cloudflare 1010 for its default user-agent.
Curl succeeded; the identified release verifier then passed with all assertions intact.

EU continuity compares the **00:05:19–01:04:14 UTC** observations.
All five host boot IDs and agent builds stayed unchanged.
Of 76 baseline guest processes, 47 retained their process IDs and start times.
Nine restarted, including one placement move; their process timestamps match successful start commands.
Each restart follows an API-key-attributed stop.
Twenty other guests stopped or were deleted through recorded lifecycle completion.
System-only completions occurred before the new CP started at **01:01:37 UTC**.
No changed guest had a host fault event during the observation window.
The reconciliation found **zero unexplained transitions**; it does not claim every guest PID remained unchanged.
Post-release authenticated-list round trips measured 190, 167, and 174 milliseconds from the operator Mac.

### Selected-access canary caught compressed-response corruption

Run `qa-us-access-1790557835233` used an isolated ordinary organization and a temporary key.
It passed admin inventory, independent rollback preflight, cross-tenant denial, and tenant self-grant denial.
Ready US capacity alone did not authorize a build.
After the scoped grant, both API endpoints reported EU and US.
The tenant built its own Alpine template through the EU apex.
US sandbox create and exec through that same endpoint took 505 and 362 milliseconds.
Default combined listing and offset/count assertions passed.

The SDK connect then failed with `ZlibError` on the regional sandbox detail response.
Bun decoded the upstream body while the forwarding code retained `Content-Encoding`.
The client consequently tried to decompress the already-decoded response.
#1317 disables upstream decoding in both regional forwarding paths, preserving the encoded wire bytes.
Eight real-socket gzip/Brotli tests reproduced the defect before the fix and passed afterward.
The tests cover JSON, errors, binary bodies, creates, caller credentials, and exactly-once forwarding.

The failed canary deleted its sandbox and template, revoked its key, removed its grant, and restored quarantine.
Independent verification at **01:15:33 UTC** found no live QA sandbox, volume, command, guest directory, or guest process.
The template deletion audit survived catalogue garbage collection.
No rollback timer or script remained; both pre-existing US grants survived unchanged.
Final activation still requires #1317's full CI, exact-SHA Development regression, canonical release, and repeated canary.

### Compression fix and repeated Development gate (01:35 UTC)

#1317 merged as `ce9991b48857f0293e79d0a29f40055354fb1c81` after all code and test checks passed.
Its PR Vercel preview failed; build logs required unavailable credentials.
The exact merged-SHA Development Vercel build **CJeTfxuevbx13pDygVEcL7FEACCW** subsequently passed.
Development control-plane deployment **36365724496** also passed.

Live admin proof `qa-admin-region-1790558988654` passed all seven assertions.
Broad run `qa-broad-1790558990611` repeated the complete regression on `git:ce9991b48857`.
Reliability passed **13/13**, archive generations **6/6**, and client surfaces **26/26**.
Independent cleanup completed at **01:35:58 UTC**.
The cumulative census found 44 deleted QA sandboxes, 19 deprecated templates, and 22 revoked run keys.
Both hosts had zero matching guest residue; original flags and grants were restored.
No active rollback timer or script remained.

The new log SHA-256 values are:

- Reliability: `ddcb28f4e4105bb59e0582f8bdc8edb57a1c8850a091cf4c58b9c1a274978418`.
- Archive: `01fb2e21e1117d68c33802170c2827671112be02d32cc5e952ada5a2bfb9381a`.
- Clients: `6e4b7ddcac406bd5de94b9a3a7406a9f0d849dc07a8e4979724eaa534353a9f0`.

Canonical promotion now targets this new exact SHA.
The repeated US canary additionally covers Python sync/async, CLI, and MCP through the EU entry point.

### Final application release and repeated EU proof (01:52 UTC)

`ce9991b48857f0293e79d0a29f40055354fb1c81` passed both downstream lanes.

| Lane | Promotion | Exact-SHA deployment | Result |
| --- | --- | --- | --- |
| Development | Merged #1317 | 36365724496 | Passed |
| Staging | 36366625823 | 36366639495 | Passed |
| Production | 36367093197 | 36367109838 | Passed |

Vercel's Production build **7QDiCWgDwFug6CcmHfS9PvtH2KVw** passed for that exact SHA.
Both Production control planes independently reported `git:ce9991b48857`.
Public health, exact manifest, auth-gate, authenticated-list, and TLS checks passed.
US replication reported 96,472 bytes of lag, known progress, active worker/slot, and zero unready tables.
Historical error counters stayed unchanged at **62,282 / 398**.

The repeated EU comparison spans **01:23:59–01:52:58 UTC**.
All five hosts retained their boot IDs and agent binaries.
Of 78 baseline guest processes, 51 retained their process IDs and start times.
The other 27 transitions matched recorded lifecycle actions; none remained unexplained.
Authenticated-list round trips measured 213, 159, and 164 milliseconds.

Canary `qa-us-access-1790560381383` confirmed the compression repair with real clients.
TypeScript, Python sync/async, CLI, MCP, combined listing, and the regional terminal all passed.
The run then stopped at the HTTP fixture precheck: the minimal Alpine image lacked the required HTTP-server applet.
Independent cleanup passed at **01:54:53 UTC**, including restored US quarantine and both original grants.
The repeated fixture uses `python:3.13-alpine` and Python's HTTP server, preserving the preview assertions.

### Selected US access activated; independent cleanup passed (01:56 UTC)

Run **`qa-us-access-1790560520340`** passed all **19** assertions on `git:ce9991b48857`.
It created an isolated ordinary organization with a temporary 30-minute API key.
Its tenant-owned Python template built in US through the EU API entry point.
The same endpoint created the US sandbox in **506 ms** and executed its command in **269 ms**.
These are individual canary timings, not latency percentiles.

The run proved:

- Admin inventory shows all six hosts and forwards US host actions correctly.
- An ordinary tenant cannot read another organization's EU sandbox through either API.
- Tenants cannot grant themselves US access; ready capacity alone grants nothing.
- A scoped US grant preserves implicit EU access on both regional endpoints.
- Default listing discovers US workloads and preserves global offsets and exact counts.
- TypeScript and Python sync/async handles route automatically to the owning API.
- CLI and MCP operations reach US through the existing EU entry point.
- The terminal reaches the published regional origin and returns real guest output.
- Managed HTTP processes and signed previews pass guest-body, DNS, TLS, and unsigned-denial checks.
- EU-apex template deletion respects active US sandbox pins.
- Revocation denies explicit and inherited US placement through both endpoints.
- Revocation preserves existing workload discovery and operation, and keeps EU available.

The canary finished at **01:56:45 UTC**, leaving US ready.
Independent verification finished at **01:56:59 UTC**:

| Check | Result |
| --- | --- |
| US host | Ready, private proxy reachable, heartbeat age one second |
| Admin inventory | Six hosts, no unavailable region |
| Live QA sandboxes and volumes | Zero |
| Template | Deleted through the API; deletion audit verified |
| Pending/running QA commands | Zero |
| Guest/template directories and processes | Zero residue |
| Temporary API key | Revoked |
| QA region grant | Removed |
| Rollback timer and script | Removed |
| Existing US grants | Both preserved unchanged |

US access remains limited to the existing operator and admin organizations.
No broad customer grant was added.
The isolated QA organization remains as an audit identity without a live key or placement grant.

The final API readback at **01:56:52 UTC** passed both Production CPs again.
Both public origins and active processes reported `git:ce9991b48857`.
US replication lag measured 53,664 bytes with healthy known progress and zero unready tables.
Historical apply/sync counters remained **62,282 / 398**.
The Production landing page and dashboard returned HTTP 200 through their canonical web redirects.

## Remaining evidence limits

- Browser click-through remains unverified because the desktop browser and `flowcheck` are unavailable.
- Development's disabled E2B/Daytona compatibility routes lack live coverage.
- US has one sandbox host; multi-host regional failover remains unproved.
- Provider apply-error history, the earlier CP OOM allocation, and the original inode-corruption cause remain unresolved.
- The four historical dormant failed-start sandboxes remain outside this repair's scoped workload changes.

These limits do not change the measured exact-SHA release, selected-access checks, or cleanup results above.
