# TESTED.md — verification ledger

What's actually verified, by whom, how. Check here before testing; don't trust untested claims.

## Rules (read before testing)

1. **Check the list first.** Grep for the area. Row fresh (code untouched since its date) → cite it, don't re-run.
2. **Run it before you write it.** Code review, typecheck, "should work" — not a test, never a row.
3. **Rows must be repeatable.** Auto → exact command. Manual → steps + what you saw.
4. **Failures are rows too**: `FAIL` + symptom + ref.
5. **Re-verify → update the row**, don't duplicate. Changed the code → mark its rows `STALE` until re-run.
6. **By**: humans use their name (`kubet`); AI agents use `<owner>-clanker` (`kubet-clanker`).

## Methods

`unit` (bun/go test, no infra) · `e2e-prod` (real prod flow, clean up after, ≤8 concurrent) · `e2e-local` · `manual` (real UI/CLI on a real backend) · `build` (compiles only — not "works") · `load` (report p50/p95 + error rate)

## Suites

| Suite | Command |
|---|---|
| API unit | `cd apps/api && bun test` — DB-gated tests skip locally, run on CP for full |
| host-agent | `cd hosts/host-agent && go test ./...` + `GOOS=linux GOARCH=amd64 go build ./...` (`cmd/` is linux-only) |
| SDK e2e | `cd packages/sdk-ts && PT_API_URL=https://api.platinum.dev PT_TOKEN=… bun test` — creates 1 real sandbox |
| prod e2e | `verify/*.sh` — read the script header first |
| web-next | none — `manual` rows only |

## How it works — seamless host updates, migration, EVC (2026-06-14)

Ground truth for "can we update/reboot a host without users noticing." Three
distinct mechanisms; only the third (reboot of a host with warm-fork VMs) has a
caveat.

### Fleet (the hardware that shapes all of this)
| Host | id (short) | CPU | TSC | phys-bits | family | DC |
|---|---|---|---|---|---|---|
| h2 | `…0E7EYE0` | Xeon E5-2620 v3 | 2.40GHz | 46 | intel-haswell-fr-par | fr-par |
| waw-3 | `…WKFSYGXF` | Xeon E3-1231 v3 | 3.40GHz | 39 | intel-haswell-waw-3 | waw-3 |
| h1 | `…0M736M3` | EPYC 7232P | — | 43 | amd-epyc72xx-fr-par | fr-par |
All 3 CPUs differ. Only **h2↔waw-3** share a microarch (migratable) — and they
are **cross-DC** (CH migration TCP is unencrypted → no host↔host transport
between DCs; cross-host moves go via **S3 CAS**, not rsync). CH on all 3 =
`v52.0-dirty` sha `1d93ce8e` (RX + TSC + background-prefault patches).

### 1. Version update (host-agent / CH binary) = 0 downtime
- **host-agent roll**: the systemd unit is `KillMode=process`; each VM's
  `cloud-hypervisor` runs in its own scope, so restarting the host-agent does
  **not** kill VMs. `recoverRunningVMs` re-adopts them on boot. The VM never
  pauses; the edge-proxy (`platinum-edge-proxy.service`, separate `:80` Bun unit)
  keeps serving. → **0 user-visible downtime.** Roll: `gh workflow run
  deploy-hosts.yml -f hosts="…"` (health-gated, abort-on-failure), OR
  **one-click from the admin panel** — the host card's version badge
  (`↑ update` when drifted / `✓ current` to re-roll) → `POST
  /v1/admin/hosts/:id/roll` fires that same workflow via GitHub
  `workflow_dispatch` for the host (mapped through `metadata.sshAlias`). Needs
  `PT_GH_TOKEN` (fine-grained PAT, actions:write) on the CP; absent ⇒ 503 and
  the UI shows the manual `gh` command to run.
- **CH binary swap**: only affects NEW spawns; running VMs keep their existing CH
  process. 0 downtime; a VM adopts the new CH on its next start/restore. Restart
  the host-agent after a swap so the `chHasPrefaultLog` capability probe re-runs.
- **CP**: auto-deploys on push to main (`deploy-cp.yml`, blue-green, health-gated).

### 2. Cross-host migration + the EVC layer
`POST /v1/sandboxes/:id/migrate {target_host_id, keep_stopped}`. Flow:
stop-on-source (if running) → **poll for fresh S3 snap refs** (the stop kicks an
async snap→S3 upload; race-fixed by re-reading the row, not the once-loaded one)
→ **fetch snapshot on target via S3 CAS** (`via=fast`) → flip `host_id` →
start-on-target. **Non-destructive rollback**: any failure rolls `host_id` back
to the source and restarts there — a failed migration is a no-op, never a brick.

Gate = `migrationCompatReason` (single source of truth, used by migrate AND
drain): **same vendor+microarch** (CPUID subset). Sub-microarch differences are
handled by the **EVC layer** (all shipped + verified) — without it, a snapshot
from h2 dies restoring on waw-3 at a *different* wall each time:
| Wall | Symptom (target `ch.log`) | Fix |
|---|---|---|
| TSC frequency | `SetTscKhz(Invalid argument)` | CH patch `0002` (EINVAL non-fatal) + guest `clocksource=kvm-clock` (KVM re-bases the paravirt clock to the dest freq → time stays correct) |
| phys-addr width | `AllocateBars(IoAllocationFailed)` | pin guest `--cpus max_phys_bits=39` (fleet floor → identical PCI/MMIO layout) |
| re-snapshot of a restored VM | stop degrades disk-only, no S3 refs | CH patch `0003` = upstream `6ef9b586158e` background-prefault (lets an ondemand VM be re-snapshotted) |
| S3 upload reliability | manifest PUT `context deadline exceeded` | `putWithRetry` on CAS chunk + manifest PUTs |

**Warm-fork VMs (the `kortix-computer` template) are NOT cross-DC migratable.**
On stop they keep the rootfs **local** and skip the memory snapshot
(`stopped DISK-ONLY (warm-fork origin)`, resume = cold boot). No S3 snapshot +
no cross-DC transport ⇒ migrate can't move them. **No data loss** — the rootfs
is on local disk, so they survive a host *reboot* (resume same host after). To
evacuate them cross-DC needs upload-rootfs-to-S3-on-migrate (NOT built) or a
same-DC compatible host. (Most *already-used* kortix sandboxes have full S3 refs
and ARE migratable; only fresh warm-forks are disk-only.)

### 3. Seamless host drain (for reboot/maintenance)
`POST /v1/admin/hosts/:id/drain` (or set state=draining via the admin panel).
Lazy: the reconciler (`reconcileDrainingHosts`, 10s cycle) cold-migrates
**STOPPED** sandboxes off to a compatible peer (3/cycle, same gate); RUNNING
ones are left alone (live-migrating them would be user-visible) and drain as
they idle/auto-stop. `{force:true}` stops running ones now so they evacuate.
A stopped sandbox has no connected user → the move is invisible; it auto-resumes
on the new host on next access (= a normal ephemeral cold-start). The host
empties as work cycles → reboot when empty. **No live migration, no shared
storage, no WireGuard** — reuses cold-migrate + auto-stop + auto-resume.

**Three admin modes** (admin panel host-drain prompt → `POST …/drain`):
- `lazy` (default) — stopped evacuate; running drain as they idle.
- `now` (`force:true`) — also stop running units now so they evacuate immediately.
- `scheduled {deadline_minutes, reason}` — **postpone with notice**: stamps each
  running unit `metadata.maintenance = {reason, restartAfter}`; the reconciler
  force-cycles them at `restartAfter` (so the user was warned first). Un-draining
  the host (state→ready) cancels it and clears the notice.

**User-dashboard notice**: the dashboard reads `metadata.maintenance` off the
sandbox list (no new endpoint) → a sky banner ("N units scheduled to restart for
maintenance in X — resume automatically on another host") + a per-row `🛠` badge
with the relative restart time + reason.

### Measuring "seamless" — methodology (`infra/zdt-probe/`)
User-POV: probe through the REAL external ingress (laptop → Caddy → CP → host
edge → VM), not host→VM. Constant-rate concurrent load + error classes +
latency p50..max + **MAX inter-success gap** (the user-perceived stall) +
fresh-connection prober + per-second continuity + optional held-stream survival.
Mirrors vMotion/k8s zero-downtime validation. (In-VM caveat: the kortix image
reaps exec-injected processes — probe its OWN persistent service, e.g. nginx
`:3000`, not an injected one.)

## FMEA — hazard analysis & fix campaign (2026-06-14)

DO-178C-style FMEA of the migration/drain/maintenance subsystem: an 8-agent
adversarial workflow enumerated **84 hazards**, independently re-verified every
claimed mitigation, then a fault-injection campaign confirmed/refuted them.
Verdict path: the most-cited catastrophe (concurrent `migrateSandbox`) was
**fault-injection-confirmed live** (a running VM stranded in failed-start), then
**fixed + re-verified**. Severity = DO-178C (catastrophic = data-loss/cross-
tenant breach).

### FIXED + deployed (CP auto-deploy; evidence below)
| ID | Sev | Hazard | Fix (file) | Evidence |
|---|---|---|---|---|
| C2 | catastrophic | concurrent migrate of one sbx → race → failed-start strand | atomic claim `UPDATE…state IN(running,stopped)→migrating RETURNING` (migration.ts) | fault-inject: 2nd migrate refused, sbx stays running |
| G1 | catastrophic | snap-refs let host point sbx A's refs at B's manifest → A restores B's RAM/disk (cross-tenant) | require manifest keys contain `/<sbxId>/` (hosts.ts) | **T1 PASS** — forged→403, own→200 |
| G2/C5 | catastrophic | late target-start (post-rollback) writes running@target → split-brain | guard start/resume→running on row still on reporting host (hosts.ts:1077) | by-construction (0-row update on moved row) |
| G6 | hazardous(sec) | `/migrate` not admin-gated → tenant picks arbitrary host + topology leak | `requireAdmin` + audit-on-fail (sandboxes.ts, via src/audit.ts central helper) | fault-inject: no-auth→401 |
| G5 | hazardous(sec) | egress policy lost on migrate (fresh TAP = ALLOW) | replay `sandbox.egress_policy` from metadata.egress on target (migration.ts) | by-construction |
| G4 | hazardous | CP death mid-migrate → row stuck 'migrating' forever | claim stamps migratingSince; reconciler reaps >15min stuck → stopped | by-construction |
| G7a | major | malformed maintenance.restartAfter `::bigint` aborts whole reconcile cycle | `~ '^[0-9]+$'` regex guard before cast (reconciler.ts) | **T9 PASS** — cycle survives 'soon' |
| G7b | major | scheduled-drain deadline force-stops with no compat target (disrupt w/o evac) | gate whole host iteration on targets first; exclude pool/builder (reconciler.ts) | by-construction |
| G7c | major | warm-fork (kortix) stopped-evac loops failing every cycle (no S3 refs, no x-DC transport) | only evac sandboxes with snap_refs_rootfs+mem keys (reconciler.ts) | by-construction |
| G8 | major | recovered VMs (post host-agent restart) had no death-watcher → TAP/IP/GPU leak on later CH death (the update path) | PID-poll watcher (watchCHByPid) for re-adopted CH + shared releaseDeadVM (main.go) | **T12 PASS** — killed recovered CH → "died (recovered pid=…)→releasing", TAP gone, CP failed-start |
| C4/G3 | catastrophic (narrow) | redelivered delete_dir RemoveAll's a dir the sandbox round-tripped back to (A→B→A) → data loss | stamp delete_dir w/ notAfterMs; host-agent skips RemoveAll if rootfs.ext4 was re-materialized after (main.go + migration.ts) | **T3 PASS** — stale delete (notAfter<rootfs mtime) → "SKIPPED (round-trip guard)"; real migrate → dir cleaned |
| C6 | major | DELETE during migrate: post-claim writes ignored the tombstone → flip to target, `sandbox.start` queued there (or rollback start on source) for a deleted sandbox | every migrateSandbox write after the claim requires `deleted_at IS NULL`; the flip re-checks it under the row lock DELETE also takes; 'starting' + start commit in one tx; a deleted row aborts with no rollback and a guarded `delete_dir` for the copy DELETE could not see (migration.ts; /resume hand-off in sandboxes.ts). DELETE itself unchanged — it never refuses an in-flight state | **migration.delete-race.int.test.ts** — before/after flip, stopped, via /resume; 4/4 fail on the old code |

### RESIDUAL RISK — tracked, NOT yet fixed (each has a backstop + a fix plan)
| ID | Sev | Hazard | Backstop (why not on fire) | Fix plan |
|---|---|---|---|---|
| G9 | major | migrate doesn't reserveCapacity on target → overcommit/stampede window | start-on-target capacity gate (#24) refuses + non-destructive rollback | reserveCapacity before flip, release on rollback (migration.ts) |
| — | hazardous | host-loss failover doesn't replay egress / pin region | rare (host loss); egress replay shipped for migrate, not failover | thread metadata.egress + region into reconciler failover schedule() |
| — | minor | leftover `migratingSince`/`maintenance` metadata cruft after success | cosmetic; overwritten next migrate; sweep only acts on live state | optional metadata cleanup on success |

### Requirements → test traceability (SR = safety requirement)
SR-1 no cross-tenant image (T1✓) · SR-2 ≤1 live host/sbx (G2 by-construction; fault-inject delete✓) · SR-3 never delete only copy (G3✓, T3) · SR-4 no stuck 'migrating' (G4✓) · SR-5 egress survives migrate (G5✓; failover residual) · SR-6 migrate admin-only/audited (G6✓) · SR-7 concurrent lifecycle safe (C2✓; DELETE-during-migrate C6✓) · SR-8 drain monotonic, no doomed loop (G7c✓) · SR-9 one bad row ≠ cycle abort (G7a, T9✓) · SR-10 force-stop excludes pool/builder + no-target (G7b✓) · SR-11 recovered-VM watcher (G8✓, T12) · SR-13 no target overcommit (G9 residual, #24 backstop).

## Ledger

| Date | Area | What | Method | How | Result | By |
|---|---|---|---|---|---|---|
| 2026-08-24 | shared-volumes | real KVM golden flow: direct upload/list/download; rw guest mount and guest-to-API visibility; ro and concurrent multi-attach; traversal rejection; host-agent restart replay; detach/reattach; stop/start persistence; attached-delete guard; asynchronous delete/reaper; mount/process cleanup | e2e-local | isolated local CP/database + disposable Scaleway object prefix + designated Linux/KVM host; volume `vol_01M0S75N2Y0MDRY1NZXMGTJ6XD`, sandboxes `sbx_01M0S9HXMK2QFAMQT8MNE8KJSB` and `sbx_01M0S9D9E38FGG303H1XVXT401` | STALE — the reconciled lineage changes control-plane and host mount behavior; rerun before enablement | codex-clanker |
| 2026-08-25 | shared-volumes | focused control-plane, migration, capability, quota-composition, and replay regression suites | unit + integration | changed API suites, including fresh/upgrade migration databases | PASS 218/218 | codex-clanker |
| 2026-08-25 | host-agent/shared-volumes | candidate host-agent compiles, vets, and builds for linux/amd64 | compile + static | `GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go test -c ./cmd/host-agent`; `go vet ./...`; `go build ./...` | PASS; Linux test execution and KVM behavior remain STALE and must run before enablement | codex-clanker |
| 2026-08-25 | host-agent/shared-volumes | reconciled lineage full Linux host-agent suite, including pending-VM adoption, disabled legacy-writer retirement, scoped helper containment, mmap/open-reference fencing, recovery replay, and source-contract regressions | CI unit + integration | GitHub Actions `Tests / go (hosts/host-agent)` against source commit `5312daa4c65585ae5b295ba1a2eeda1a3e0df9be` | PASS in 2m36s; KVM behavior remains STALE and must be rerun before enablement | codex-clanker |
| 2026-09-05 | host-agent/cas-tier-attribution | review-fix round on `feat/cas-tier-attribution`: `materializeFrom` now seeds `*stats` to `materializeOutcomeFailed` before any return, so the invalid-pinned-sha and both follower-wait bail-outs (ctx cancel, timeout) can no longer emit `outcome=""`; doc-only clarifications on `MaterializeStats` (per-materialization hit counters vs per-request attempt counters — `hits > attempts` is by design for a manifest repeating a SHA) and on `classifyL2Err`/`L2Attempts`/`ErrEncodedChunkCacheDisabled` (open-breaker skips inflate `l2_attempts`/`l2_errors` at near-zero latency; `errors.ErrUnsupported` aliasing ENOTSUP/EOPNOTSUPP/ENOSYS is a named, accepted imprecision, not proof L2 was never granted); removed one redundant `time.Now()` in the slot-wait timing on the chunk-worker path | unit (darwin, race) | `cd hosts/host-agent && gofmt -l ./internal/cas ./internal/regionalcache ./cmd/host-agent && go vet ./internal/... && go test -race -count=1 ./internal/cas/ ./internal/regionalcache/` plus the targeted run `go test -race -count=1 -run 'TestMaterializeInflight_ChunkWorker\|TestFirstErr_Accumulator\|TestFetchChunk\|TestAttribution' ./internal/cas/` (adds 3 new subtests to `TestAttribution_MaterializeOutcomes`: invalid pinned sha, follower timeout, follower ctx-cancel, each asserting `Outcome` is one of the four documented labels) | PASS, gofmt clean, vet clean — full `internal/cas` run 16.7s, `internal/regionalcache` 9.4s, targeted run includes the 3 new subtests | sonnet-clanker |
| 2026-09-05 | host-agent/cas-tier-attribution | linux cross-compile of the whole host-agent module after the above changes | build | `cd hosts/host-agent && GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go vet ./... && GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build ./...` | PASS, no vet or build errors | sonnet-clanker |
| 2026-09-05 | host-agent/cas-tier-attribution | linux-only `cmd/host-agent` package (calls `Stat_t.Atim` etc., can't run/vet natively on darwin) | unit (Docker linux, race) | `docker run --rm -v "$PWD":/src -w /src/hosts/host-agent -e GOFLAGS=-buildvcs=false golang:1.22 go test -race -count=1 ./cmd/host-agent/` | PASS in 80.8s | sonnet-clanker |
| 2026-09-05 | host-agent/cas-tier-attribution | **NOT VERIFIED — no real host ran any of this.** All four rows above are darwin-unit / Docker-linux / cross-compile only, against fakes (`fakeS3` HTTP test server, in-memory `mapEncodedChunkCache`). Specifically unverified: real L2 serving through `regionalcache.Client` against an actual regional-cache endpoint; the reflink `l1_clone` path (no real filesystem clone tested, only `L1Read`/copy paths exercised by the fakes); real circuit-breaker trip/reset timing and real timeout classification against a live or throttled endpoint (`classifyL2Err`'s breaker-skip and ENOTSUP-aliasing claims are argued from reading `regionalcache/client.go`, not exercised on hardware) | n/a | not run | PENDING — run on a designated Linux/KVM host with a real regional-cache endpoint before relying on the L2 tier-attribution numbers operationally | sonnet-clanker |
| 2026-06-12 | api | full unit suite: routes, scheduler, billing, reconciler, rate-limit, templates, UI guards | unit | `cd apps/api && bun test` | PASS 119/124 (5 skip = DB-gated) | kubet-clanker |
| 2026-06-12 | host-agent | CAS codec/manifest/integration + CPU-family detection | unit | `cd hosts/host-agent && go test ./...` | STALE — `internal/cas` changed under `feat/cas-tier-attribution` (materializeFrom outcome-seeding, attribution.go doc changes); re-run before relying on this for current `internal/cas` behavior | kubet-clanker |
| 2026-06-12 | host-agent | linux cross-compile incl. `cmd/` | build | `GOOS=linux GOARCH=amd64 go build ./...` | STALE — same `internal/cas` changes as the row above are in this build's scope; see 2026-09-05 row for the current cross-compile result | kubet-clanker |
| 2026-06-12 | sdk-ts | create → running → exec → expose (HTTP via preview URL) → delete, against prod | e2e-prod | `PT_API_URL=https://api.platinum.dev PT_TOKEN=<admin> bun test` | PASS 2/2, 4.8s | kubet-clanker |
| 2026-06-12 | seed-baker | stateful capture full client flow: from-build+capture, 6 concurrent forks (mem identity per host, env replace, multi-host), cold/off-shape fallback, stop→start, derive capture_env, 3-strike no-junk, cascade delete | e2e-prod | `PT_API=https://api.platinum.dev PT_KEY=<org> bun verify/stateful-client-e2e.ts` | PASS 23/23 | kubet-clanker |
| 2026-06-12 | restore | session env lands in guest pre-`running`; runtimeReady never true without session branch | e2e-prod | `bun verify/false-ready-check.ts` (needs local comp) | PASS — 0 false-ready samples | kubet-clanker |
| 2026-06-12 | restore | warm fork regression after host roll (env-write via vsock) | e2e-prod | comp `_seed_e2e.ts` s3 sample | PASS — 872ms usable, ensure healed, branch correct | kubet-clanker |
| 2026-06-12 | seed-baker | parallel host bakes + 4-builder cap: derive→first-forkable window | e2e-prod | CP journal timestamps during seed e2e | PASS — 22s first host, 33s 2-host coverage | kubet-clanker |
| 2026-06-12 | status | provisioning SLI excludes builder org; fake outage history purged | manual | deploy + `curl /status.json`, last-6-days check | PASS — 06-07..06-12 read 100% | kubet-clanker |
| 2026-06-12 | scheduler | snapshot-locality preference routes forks to baked hosts | e2e-prod | fork landed on snapshot-holding host during bake-propagation window | PASS — 1051ms usable at +45s of project life | kubet-clanker |
| 2026-06-12 | restore | merged-fleet smoke (comp main merged, seeds dropped): generic stateful fork, honest ready gate | e2e-prod | comp `_falseready_check.ts` fresh project | PASS — active 650ms, ready 5.0s (dev tunnel clone), 0 false-ready | kubet-clanker |
| 2026-06-12 | web-next | prod build after gating files icon to running-only | build | `cd apps/web-next && bun run build` | PASS — all routes compile | kubet-clanker |
| 2026-06-12 | web-next | sandboxes screen: STOPPED rows show only resume+delete (no files/ports/shell/snapshot/pause/fork); files icon on RUNNING opens share browser | manual | `platinum.dev/dashboard#sandboxes` with ≥1 running + ≥1 stopped box, eyeball action icons per state | PENDING — verify after deploy | kubet |
| 2026-06-12 | restore | repo-intent readiness gate (2nd false-ready variant): pool-fork health never ready before claim+repo+branch | e2e-prod | comp `_falseready_check.ts` ×2 back-to-back | PASS — 0 false-ready both, honest ready ~5.1s | kubet-clanker |
| 2026-06-13 | seed-baker | use-driven dynamic-gen resolution (last_used_at): comp's gen always baked, no created_at divergence; reaper bounded + warm-set-excluded; divergence canary | e2e-prod | direct platinum spawn ×2 of comp's gen | PASS — spawn1 cold+bump+canary, spawn2 via=restore; tsc+124 tests | kubet-clanker |
| 2026-06-13 | web | server-store↔connection-store import cycle (TDZ '_resetClient') broken via registration pattern | e2e-local | fresh authed renders, 0 ReferenceErrors, route 200 | PASS | kubet-clanker |
| 2026-06-13 | sandbox-agent | scaffold delta-fetch: baked /opt/kortix/scaffold.git (root SHA == seeded project root) → local-clone + delta-fetch instead of full clone | e2e-prod | comp session, guest pt-app.log | PASS — "repo materialized via scaffold delta-fetch" 2.53s vs 9.06s full clone (dev tunnel); SHA determinism verified 5c89b10c | kubet-clanker |
| 2026-06-13 | host-agent | snapshot-safety gate: ×3 stop→start cycles, data marker survives, disk-only degrade INSTANT on a CH that can't confirm prefault (not a 240s stall); journal shows safe cycle full-snap→ondemand→disk-only→coldboot | e2e-local | branch fix/snapshot-safety-gate, dco12slim-fixed on split-box | PASS 3/3 | fable-clanker |
| 2026-06-13 | host-agent | restart-survival: agent restart UNDER an ondemand-restored VM → stop (gate reads on-disk marker) → start → running, data intact, nproc=2. Exposed+fixed 3 latent bugs: entryFromDisk cpu/ram=0, /register metadata wipe (cpu_used_pct NULL → reserveCapacity 503s ~5s after EVERY agent restart), /start capacity-503 stranded 'starting' | e2e-local | same | PASS | fable-clanker |
| 2026-06-13 | api | snap-refs {cleared:true}: injected stale refs → POST as host → columns NULL + snap_version bumped; freshness expr (uploaded_at>=stopped_at) independently rejects hour-old refs. Feature matrix 35/3 (3 = pre-existing template artifacts), api unit 124/124 | e2e-local + unit | verify/feature-matrix-e2e.sh FULL=1 | PASS | fable-clanker |
| 2026-06-14 | deploy | CP auto-deploy on push to main (blue-green, health-gated) + host roll GHA | e2e-prod | push → `deploy-cp.yml` green + active color serves pushed sha; `gh workflow run deploy-hosts.yml` ×5 today | PASS — CP serves git:850e5f3+; all 3 hosts rolled green each time, 0 VMs killed (counts preserved) | opus-clanker |
| 2026-06-14 | migrate | compat gate (`migrationCompatReason`, microarch): refuse cross-vendor, allow same-microarch; NON-DESTRUCTIVE rollback returns sandbox to source on any failure | e2e-prod | `infra/migrate-verify.sh` on CP | PASS — h2→h1(amd) & h2→waw-3 refused 6/6 untouched; forced-past-gate failures rolled back to source running + marker intact 2/2 | opus-clanker |
| 2026-06-14 | migrate | async snap→S3 upload race: re-read row + poll fresh refs (uploaded_at>=stopped_at & keys) before fast-vs-rsync; use fresh row for fetch payload | e2e-prod | repeated running-migrates, CP `[migrate]` log | PASS — fast path engages on the upload belonging to THIS stop (real upload ≈17-45s, was failing the old 30s poll) | opus-clanker |
| 2026-06-14 | ch | build full patch series (RX + TSC-EINVAL `0002` + background-prefault `0003`) native on h1 (rustup cargo 1.96), install fleet-wide | build | `infra/ch/build-patched-ch.sh RUNTIME=native` | PASS — sha 1d93ce8e, v52.0-dirty, runs on all 3 (glibc 2.39 build runs on waw-3 2.43); prefault marker present | opus-clanker |
| 2026-06-14 | migrate | EVC cross-SKU live migrate: TSC patch + clocksource=kvm-clock + max_phys_bits=39 + background-prefault. E5-2620v3@2.40/46bit ↔ E3-1231v3@3.40/39bit, ROUND TRIP | e2e-prod | `infra/migrate-tsc-verify.sh` + `infra/migrate-final-verify.sh` on CP | PASS — h2→waw-3→h2 running, marker intact, **time correct (host-timed guest `sleep 8` = 8s both hosts, no ~1.42× drift)**, via=fast | opus-clanker |
| 2026-06-14 | version-update | host-agent restart under LIVE user traffic (8GB kortix), user-POV through real preview ingress, ×3 | load | `infra/zdt-probe` -rate 100 -dur 50s, restart host-agent at +20s | PASS — **0 downtime**: 4997-4999/4999 OK, **0 errors** all 3 runs, max inter-success gap 18-24ms, restart-second served 100/100; 540/540 new-conns | opus-clanker |
| 2026-06-14 | drain | seamless host drain: reconciler cold-migrates STOPPED sandboxes off draining host to compatible peer; auto-resume on new host | e2e-prod | `infra/drain-seamless-test.sh` | PASS — stopped pt-base evac waw-3→h2 (via=fast), resumed on h2 w/ marker intact. **Times: evac latency 20.0s (background, 0 user impact); resume 0.27s (= normal cold-start)** | opus-clanker |
| 2026-06-14 | drain | lazy drain does not touch RUNNING sandboxes (only `state='stopped'` selected); active users keep being served | e2e-prod | reconciler query + Test-1 (running VM survives even a host-agent restart, 0 err) | PASS (by construction + Test-1) | opus-clanker |
| 2026-06-14 | migrate | **LIMITATION**: warm-fork VMs (`kortix-computer`) stop DISK-ONLY (rootfs local, no S3 snap, `snap/` marker persists across stop/start) → NOT cross-DC migratable on this cross-DC-only pair | e2e-prod | migrate 8GB kortix h2→waw-3 + stop/start/stop ref check | FAIL (expected/documented) — rolls back safe; rootfs on local disk survives a host REBOOT (no data loss). Fix = upload-rootfs-to-S3-on-migrate (NOT built) | opus-clanker |
| 2026-06-14 | migrate | host reports `metadata.cpuModel` (host-agent `family.CPUModel`) for the gate; CH commands `send-migration`/`receive-migration` exist on our binary | manual | `psql hosts`, `ch-remote --help` on h2 | PASS — all 3 report cpuModel; live-mig commands present (NOT wired — deliberately, see UPDATE(5) in deploy memory) | opus-clanker |
| 2026-06-14 | maintenance | scheduled drain (`mode=scheduled`, deadline_minutes=1): stamps `metadata.maintenance={reason,restartAfter}`; reconciler enforces deadline (force-cycle + cold-migrate); notice cleared after evac | e2e-prod | `infra/maint-test.sh` test A on CP (waw-3) | PASS — notice stamped (reason+restartAfter correct), evacuated waw-3→h2 in ~80s (60s deadline + reconciler), `metadata.maintenance` cleared post-evac | opus-clanker |
| 2026-06-14 | maintenance | un-drain (state→ready) cancels a scheduled drain: clears `metadata.maintenance` on the host's sandboxes | e2e-prod | `infra/maint-test.sh` test B | PASS — notice set on scheduled drain, cleared immediately on un-drain | opus-clanker |
| 2026-06-14 | drain | drain modes lazy/now/scheduled (`POST /v1/admin/hosts/:id/drain`); `now`/`force` stops running units; `scheduled` notifies+defers; non-destructive throughout | e2e-prod | `infra/maint-test.sh` + `infra/drain-*-test.sh` | PASS — all modes behave per spec; `dry_run` reports plan; no compatible target → clear WARNING | opus-clanker |
| 2026-06-14 | web-next | user dashboard maintenance notice: sky banner (count + relative restart + reason) + per-row 🛠 badge, read from `metadata.maintenance`; admin host-drain prompt offers lazy/now/sched(+deadline,reason) | build | esbuild transpile of `dashboard/page.tsx` + `admin/admin-app.tsx` (htm/@ts-nocheck — no typecheck) | PASS — both transpile; render PENDING manual eyeball after Vercel cutover | opus-clanker |
| 2026-06-14 | api+reconciler | maintenance feature backend (drain modes, jsonb maintenance stamp/clear, reconciler deadline-enforce + clear-on-evac) | build | `cd apps/api && bunx tsc --noEmit` (cluster.ts + reconciler.ts) | PASS — clean (pre-existing ~2 unrelated tsc errors elsewhere) | opus-clanker |
| 2026-06-14 | migrate-fmea | 8-agent DO-178C FMEA + adversarial verify: 84 hazards, every claimed mitigation re-checked; drove the §FMEA fix campaign | manual | Workflow ch-... hazard analysis, then code fixes + fault injection | DONE — 9 fixes shipped (C2,G1,G2,G4,G5,G6,G7a/b/c), 3 residual tracked w/ backstops | opus-clanker |
| 2026-06-14 | migrate | fault-injection: guards (self/invalid/nonexistent→4xx, untouched), authz (no-auth drain→401), concurrent-migrate, migrate+delete | e2e-prod | `infra/fault-inject.sh` on CP (pt-base h2↔waw-3) | PASS post-fix — concurrent migrate: one wins, 2nd "migration already in progress", sbx stays running (pre-fix: stranded failed-start) | opus-clanker |
| 2026-06-14 | security | G1 evidence: cross-sandbox snap-refs manifest rejected, own accepted | e2e-prod | `infra/evidence.sh` T1 (h2 host key, forged vs own manifest key) | PASS — forged→403, own→200 | opus-clanker |
| 2026-06-14 | reconciler | G7a evidence: malformed maintenance.restartAfter='soon' does NOT abort the reconcile cycle | e2e-prod | `infra/evidence.sh` T9 (inject + draining host, watch CP journal 25s) | PASS — 0 cast/cycle errors, reconciler alive, malformed row skipped | opus-clanker |
| 2026-06-14 | host-agent | G8 evidence: recovered VM's CH death → resources released + failed-start (death-watcher for re-adopted CH) | e2e-prod | create pt-base h2, restart host-agent (re-adopt, same CH pid), kill CH pid, watch | PASS (T12) — "died (recovered pid=…) → releasing resources", TAP gone, CP→failed-start within ~5s | opus-clanker |
| 2026-06-14 | host-agent | G3 evidence: round-trip guard — stale delete_dir skipped, real-migrate cleanup still works | e2e-prod | inject delete_dir w/ notAfterMs < rootfs mtime (skip) + real migrate (clean) | PASS (T3) — "SKIPPED (round-trip guard)" log fired; migrated source dir CLEANED | opus-clanker |
| 2026-06-14 | apps/api+web-next | one-click host roll `POST /v1/admin/hosts/:id/roll` (fires deploy-hosts workflow_dispatch) | e2e-prod | curl on CP: admin no-token, no-auth, bad-host | PASS — no-token→503 + manual `gh` fallback w/ correct alias (pt-h1) + runs_url; no-auth→401; bad path→404. Live dispatch gated on PT_GH_TOKEN (not yet set); roll workflow itself proven 0-downtime this session | opus-clanker |
| 2026-06-16 | host-health | waw-3 excluded for ~3wk — its `:18048` cert was self-signed **CA:FALSE** so the CP's pinned-CA probe rejected it (x509 self-signed-cert) and silently dropped it from scheduling. Fixed live (regen CA:TRUE same key + append to CP CA bundle + blue-green reload); FAA prevention: host-agent logs MISCONFIG at boot on CA:FALSE + CP probe records the reason into the proxy_unreachable event | e2e-prod | load-ramp via comp client, all 3 hosts | PASS — all 3 `proxy_reachable=t` (was h2/h1 only); burst ceiling **~24→34** with waw-3 absorbing spillover (4→28GB); 34 cleaned, canary intact | opus-clanker |
| 2026-06-16 | sandbox-agent | opencode readiness poll pegged ~55% of a core/idle-sandbox (steady-state); fixed (poll fast until ready→5s liveness, comp 5735d02c6, pushed). NOTE: burst ceiling is restore-prefault-bound, not this | bench-prod | pause daemon → opencode 55%→2%; per-call /session = 3.5cs | PASS (cause proven); steady-state win, not a burst-ceiling lever | opus-clanker |
| 2026-07-09 | sdk-py/sdk-ts | full-parity Python SDK + TS SDK golden path against a live microVM (pt-base on local CP :3002 → metal host) | e2e-local | `verify/sdk_smoke.py` + `verify/sdk-smoke.ts` (create→wait→sh→files.write/read/list→expose→list→delete) | PASS both — identical behavior; run_code 127 (busybox no python3, expected); box cleaned up | opus-4.8 |
| 2026-07-09 | sdk | TS↔Python surface parity + no-auto-retry contract | unit | `verify/sdk-parity.sh` (59/59); 429 stub hit-count | PASS — 59/59 both SDKs, 0 missing; SDK hits a 429 exactly once (no retry) | opus-4.8 |
| 2026-07-16 | ci/cd | tests.yml/quality.yml/db-migrations/secret-scan/smoke/nightly landed (PR #133) — full test gate + deploy gating + coverage | ci | this PR exercises Tests + Quality + Secret Scan on a live PR to main | (recording) | fable-5 |
| 2026-10-30 | status | Volumes on /status: "Create/Resume with volume" (data volume mounted during the command, root disks excluded), volume create + fork medians from `volumes.create_ms`, dedup ratio over live swept data volumes | unit + e2e-local + manual | `bun test src/status.test.ts`; `bun test src/statusPerformance.int.test.ts` and `src/statusVolumes.int.test.ts` on a migrated postgres:16 (both go red when the root-disk / swept filters are removed); fork with MinIO writes `create_ms`; status SQL run read-only on prod | PASS — 18/18 unit, 2/2 int; prod today: create 1.79 s, with volume 2.05 s, resume 0.71 s, with volume 1.59 s, dedup 0.39×; query cost same as before (1.7–3.3 s) | gliba-clanker |
| 2026-11-12 | edge / route path | #3249 edge hang, fixed in #3278: bounded DB lookup, hint key derived from `EDGE_HMAC_SECRET`, routed CP edge probe, user-traffic failure watch, host watchdog | unit + e2e-local + e2e-dev | `cd apps/edge && bun test src/server.dbhang.test.ts src/server.edgeprobe.test.ts src/routeLookup.test.ts src/routeHint.test.ts`; `cd apps/api && bun test ./src/edgeFailureWatch.test.ts ./scripts/alert-cron.test.ts`; `bash infra/test/edge-watchdog.test.sh`; Development roll run 43220347993, then `host-diagnostics.yml` run 43223834613 on `62.210.94.136` | PASS: dbhang 5/5, a silent DB costs `503 route-lookup-unavailable` in about 300 ms (main's `server.ts` 0/5, hangs); edgeprobe 4/4; failure watch 9/9; alert-cron 166/166; watchdog 31/31. Dev: 3 hosts rolled healthy, `platinum-edge-watchdog.timer` active, 0 restarts, `[edge-route] hint=2 db=3` per minute. Dev edges have no DB fallback at all (#3284). Prod evidence: #3249 | vukasin-clanker |
| 2026-11-12 | env profiles | Staging→Production key parity: a key Staging has and Production lacks fails `infra/env.sh check` unless `infra/env-profile-exceptions` gives a reason (#3279) | unit | `bash infra/test/env-profile-parity.test.sh` | PASS 6/6: staging-only key with no reason fails, exception with no reason fails, stale exception fails, Production-only keys pass, committed profiles agree | vukasin-clanker |
| 2026-11-12 | alert-cron | One slow check no longer blinds the checks after it (#3290): 4 checks at a time, per-check time logged, a check that did not answer keeps its last good value (15 min), `alert_checks_blind` after 2 runs | unit + prod read-only | `cd apps/api && bun test scripts/alert-cron.test.ts scripts/alert-cron.blind.test.ts`. On `pt-cp`, read-only: the deployed `gather()` timed per check, at concurrency 1, 2 and 4 | PASS: 166 + 10 tests. Mutation check: forcing the pool to 1, or disabling the stand-in, turns 2 tests red each. Prod gather: 37.7 s and 42.2 s at 1, 33.0 s and 20.0 s at 2, 29.8 s and 19.8 s at 4. The slowest checks are billing, I/O bound (`billingUnsettledSec` 28.2 s in EXPLAIN ANALYZE, ~18k page reads): DB capacity, kept open on #3290 | vukasin-clanker |
| 2026-11-12 | edge / #3249 contingency | Fault injection on a real CP and a real host edge: database never answers; edge process hangs | e2e-bench | `lane-run edge-fault-proof --wait 3600 -- python3 verify/edge-fault-proof.py` (bench lane: CP 78.232.61.154, host 62.210.216.164) | PASS 10/10. Silent DB: `503 route-lookup-unavailable` in 1.506 s, breaker shed in 0.6 ms, 16/16 hinted previews `200`, fresh pool once the DB answers. Hung edge: CP cordons (`edge_unreachable`) and records `edge_preview_failing`, watchdog restarts at +54 s, all previews `200` at +54 s, host uncordoned | vukasin-clanker |
| 2026-11-12 | alert-cron | The 3 slow billing checks are sent every 300 s (every 3rd run), not every run, and reused in between (#3290). `billingUnsettledSec` is split into a compute arm (every run) and a storage arm (slow); the alert reads their max | unit + prod read-only | `cd apps/api && bun test scripts/alert-cron`; `npx tsc --noEmit -p .`. On the EU and US prod DBs, read-only: main's combined query against the branch's two, in one REPEATABLE READ snapshot; `EXPLAIN (ANALYZE, BUFFERS)` of the storage arm (EU) | PASS: 208 tests in 9 files, 0 fail (3 DB tests skipped locally); new `alert-cron.slow.test.ts` 9/9. Mutation check: keeping a reused value's time, filtering reused checks, and folding after the stand-in each turn 1–2 tests red. Prod: EU main 104 = max(compute 91, storage 104); US 62 = max(62, 62). Storage arm, EU: 71,744 open watermarks, 15,129 disk reads, 7.8 s; compute arm 18–57 ms | vukasin-clanker |
| 2026-11-13 | alert-cron | One hour of the 2 min timer sends each slow check 10 times, every other check 30 times; giga `ops.alert_cron_reuses_slow_checks` runs the CP's deployed alert-cron twice on the lane (delivery off) and restores its `alert.*` state (#3290) | unit + giga | `cd apps/api && bun test scripts/alert-cron.slow-hour.test.ts`; `cd verify/giga && python3 -m unittest test_alert_cron`; `giga.py run --target lane --check ops.alert_cron_reuses_slow_checks` | PASS: hour test 1/1 (against origin/main's alert-cron.ts: Expected 10, Received 30); test_alert_cron 12/12. Lane: see evidence/3302-alert-cron-slow-check-cadence.json | vukasin-clanker |
