# OPS.md — operator reference

What you need to keep this cluster up. Source-grounded against HEAD.
Everything else is in the code; read this when you're paged or planning a change.

---

## 1. Resource model

| Resource | Overcommit | Where set | Enforcement |
|---|---|---|---|
| **CPU** | **5×** (env `PT_CPU_OVERCOMMIT`) | `host-agent::hostCapacity` reports `physical_cores × 5` to the CP | per-VM `CPUWeight=cpu×100` via cgroup. Fair-share when bursts collide; idle VMs cost ~0% |
| **RAM** | **1× hard cap** | not overcommitted | per-VM cgroup `MemoryMax = ram_mb + max(256 MiB, ram_mb/16)`. Slack absorbs CH RSS + page tables + snapshot writeback |
| **Disk** | **1× tracked** | `disk_allocated_gb = SUM(sandboxes.disk_gb)` | not enforced. Rootfs is sparse + reflinked, so apparent ≫ physical (live h2: 43 GiB logical / 493 GiB physical of 1 TiB) |
| **GPU** | **1×** (exclusive) | VFIO passthrough of whole devices (DEPLOY.md, GPU support) | `hosts.gpu_total - gpu_allocated` at placement; one owner per device on the host (host-agent `gpu.go`) |

**The "we overcommit CPU but not RAM" rule** is correct *as a guarantee to the user*:
- A user who requested 8 GiB gets 8 GiB they can actually fault into shmem.
- A user who requested 4 vCPU may get 4/20 of a core under worst-case contention.

There is **no RAM sharing between sandboxes**. Guest RAM is a per-VM `shared=on`
memfd (required for snapshot/restore) and is never marked mergeable — Cloud
Hypervisor v52 rejects `mergeable` with `shared=on` (`main.go` launch flags,
`snapshot_config.go`) — so the host's KSM (`ksm.go`) merges none of it. The
KSM + MAP_PRIVATE sharing measured in `research/spawn-flow.md` §4 predates that
and no longer applies. What a host does save is untouched RAM: a guest holds only
the pages it has touched (cold guests measured 16.7% resident, restored guests
100.1% — see `overcommit.ram_alloc_ratio` in `apps/api/src/config.ts`). That's a
host-side saving, not a per-tenant guarantee.

**Disk overcommit is silent.** Sparse + reflink → typical effective ratio 2-10×.
A guardrail (refuse spawns when `df` says physical free < 15%) isn't shipped;
documented gap. Workaround: monitor `df /var/platinum/data` per host.

---

## 2. State machine

Sandbox `state` (string column, no enum):

| State | Allocates capacity? | Has jail dir? | Has CH? |
|---|---:|---:|---:|
| `provisioning` | yes | being created | not yet |
| `running` | yes | yes | yes |
| `stopping` | yes | yes | being torn down |
| `stopped` | no | yes (rootfs + stop-snap) | no |
| `starting` | yes | yes | being launched |
| `archiving` | no | being torn down | no |
| `archived` | no | no | no |
| `unarchiving` | no | being recreated | no |
| `resuming` | yes | yes | being launched |
| `restoring` | yes | being recreated | being launched |
| `failed-start` | no (released on flip) | maybe | no |
| `deleted` | no | no (reaped) | no |

**Capacity-releasing states** (counted as 0 by reconciler's capacity recompute):
`failed-start`, `archived`, `archiving`, `stopped`, `deleted`.

**Invariants** (violations = bug):
1. `hosts.cpu_allocated == SUM(sandboxes.cpu)` over non-capacity-releasing states.
2. Every `failed-start` has `deleted_at IS NOT NULL`.
3. Every alive sandbox has `host_id IS NOT NULL`.
4. Every running sandbox has a reachable invm-agent (or gets phantom-reaped in ≤150s).
5. Every `host_commands.sandbox_id` references a live row (5-min ghost sweep).
6. `volumes.attached_to` only references non-terminal sandboxes (stranded-volume sweep).

---

## 3. Failure → recovery matrix

| Failure | Detection | Recovery | RTO | RPO |
|---|---|---|---:|---:|
| Single CH dies (panic/OOM/kill) | `watchCHExit` | publish failed-start, user spawns new | seconds | last backup |
| invm-agent wedged | reconciler phantom-ping (3× consecutive miss) | flip to failed-start, release cap | ≤150s | last backup |
| Sandbox stuck `provisioning` >5m | reconciler step 1 | flip to failed-start | ≤10s | 0 |
| host-agent crash | systemd Restart=always | `recoverRunningVMs` rebuilds vms[] in parallel (32 concurrent, 2s timeout/probe) | <30s | 0 |
| host-agent network partition | heartbeat fails → host marked `lost` after 5min | scheduler skips; heartbeat returning auto-flips back to `ready` | seconds after heal | 0 |
| Host hardware lost (with S3 backup) | reconciler step 1.5 after 10min of `lost` | auto-restore on fresh host via S3 backup | <15min | up to backup_interval_min |
| Host hardware lost (no backup) | same step | flip to failed-start with clear error | <15min | total |
| CP crash | systemd | restart in ~150ms; in-flight requests get 502 unless SIGTERM-drain triggers | <1s | 0 |
| CP `systemctl restart` (clean) | SIGTERM handler | drain via `shuttingDown` flag → in-flight finish → exit | up to `PT_DRAIN_TIMEOUT_MS` (30s default) | 0 |
| Postgres unreachable | every query throws | manual; PG recovery | PG recovery | 0 |
| Postgres reachable but **read-only** | reads fine, every write 503s `cannot execute … in a read-only transaction`; `/health` stays `ok`, `/health/deep` reports `degraded` | see §3.1 | manual | 0 |
| Postgres data loss | catastrophic | restore from backup | hours, manual | hours (no WAL archive shipped) |
| S3 archive upload fail | host_command marked failed | maxAttempts=3 retry | retries | 0 |
| S3 unreachable + host lost | both gone | wait for S3 | S3 recovery | last backup |
| OOM in cgroup | `watchCHExit` | publish failed-start | seconds | last backup |

### 3.1 Postgres reachable but refusing writes

A distinct failure from "Postgres unreachable", with a different diagnostic and
a different fix. Symptom: reads work, so `/health` and the status page stay
green, but every write path 500s/503s — host heartbeats, `commands/poll`,
`commands/complete`, `expose`. Seen 2026-07-27 09:16 UTC (150+ exceptions).

The application cannot produce `cannot execute UPDATE in a read-only
transaction` on its own; it is returned by the server. Two causes:

```sh
curl -s localhost:3000/health/deep | jq        # names the cause directly
sudo -u postgres psql -c "SELECT pg_is_in_recovery();"
sudo -u postgres psql -c "SHOW default_transaction_read_only;"
```

- `pg_is_in_recovery() = t` → you are talking to a **standby**. The primary is
  elsewhere, or a failover happened. Re-point `DATABASE_URL` (or the pooler)
  at the primary, or promote this node if it is meant to be primary.
- `default_transaction_read_only = on` → flip it, but only once you have
  confirmed this node really is the primary:
  ```sh
  sudo -u postgres psql -c "ALTER SYSTEM SET default_transaction_read_only = off;"
  sudo -u postgres psql -c "SELECT pg_reload_conf();"
  ```

Then check `journalctl -u postgresql` around the incident start for a restart,
failover or recovery event, and confirm recovery with `/health/deep` returning
`200 {"status":"ok"}` and the error rate dropping to zero.

**No sandbox state is destroyed by this window.** The reconciler's first
statement each cycle is a write, so the cycle aborts there and never reaches
the reaper or the host-loss failover. Hosts marked `lost` from stale heartbeats
self-heal within one 5s beat once writes resume.

Known gaps to prod-ready (none blocking trial):
- **Postgres WAL archive** — currently no continuous archive; RPO on PG loss = hours.
- **Cross-host template availability** — `startVM` now pre-stats kernel+rootfs and fails clean (commit `ae1929b`); a user-initiated cross-host restore still needs the template built on the target host first.
- **Disk-fill guardrail** — no automatic refuse-spawn above 85% physical.

### 3.2 Regional cache failure

The regional cache is an accelerator, not an authority. Compute hosts use
`L1 -> regional L2 -> Object Storage`; cache nodes have no Object Storage credentials.
A cache miss, timeout, rejected fill, corrupt response, restart, or complete node loss
must increase Object Storage traffic rather than fail a sandbox.

Check one cache node without exposing credentials:

```sh
sudo systemctl status platinum-cache-agent --no-pager --full
sudo journalctl -u platinum-cache-agent --since=-15m --no-pager
curl --fail --silent http://127.0.0.1:9092/readyz
curl --fail --silent http://127.0.0.1:9092/metrics
systemctl show platinum-cache-agent -p MemoryHigh -p MemoryMax -p OnFailure
```

If a node is unhealthy, set its registry state to `draining` or `disabled` before
repair. `draining` removes it from new topology while already-issued grants expire.
`disabled` also revokes its node credential and is the incident stop. Do not delete
cache data unless storage corruption is confirmed and the exact disposable data root
has been reviewed.

Upgrade enrolled nodes with `infra/deploy-cache-nodes.sh`. The script preserves
identity, TLS, the memory-limit drop-in, and cached data, then gates readiness and the
exact binary SHA. Initial installation uses `install-cache-node.sh` once.

### 3.2.1 An enrollment that never reaches ready

Managed enrollment runs in two phases. Phase one is the pasted command and is read-only.
Phase two is `platinum-cache-enroll.service`, a oneshot that polls the control plane for
the approved disk plan and then applies it. A node stuck short of `ready` is almost always
phase two, so look there first:

```sh
sudo systemctl status platinum-cache-enroll --no-pager --full
sudo journalctl -u platinum-cache-enroll --since=-30m --no-pager
```

Read the stage the panel is showing before touching the box; it names the step that
stalled. Common outcomes:

- `awaiting disk choice` — nothing is wrong. Nobody has approved a disk in the panel yet.
- The unit exited after a 401 or 403. The enrollment token expired or was revoked. Tokens
  are single-use and time-boxed; re-mint in the panel and paste again. There is nothing to
  clean up on the box, because phase one writes no state beyond the token file and the
  unit.
- `refused: <device> changed since inventory`. The plan is pinned to a device fingerprint
  and the disk no longer matches. Re-run inventory and approve a fresh plan rather than
  forcing it.
- A refusal naming an existing filesystem or partition signature. This is the guard doing
  its job. Confirm the disk really is disposable, then re-run with
  `--allow-wipe-signatures` and type the serial at the box's terminal. Never work around
  this from the control plane; nothing in the plan can unlock it, by design.

The enrollment token lives at `/etc/platinum/cache-enroll-token` (0600) until the node
registers. If you abandon an enrollment, remove that file and
`systemctl disable --now platinum-cache-enroll`, then delete the pending row in the panel.
Registration is the last networked step, so an abandoned enrollment leaves no registry row
and no minted credential.

---

## 4. Knob inventory

> **Where these values live.** For a deployed control plane every `PT_*` below
> is set in `/etc/platinum.env`, which is **rendered from the repo** — the
> dotenvx-encrypted `apps/api/.env.dev` / `apps/api/.env.prod`. Change one with
> `bun run env:set <profile> KEY value` and commit; the next deploy applies it.
> Editing the file over SSH gets overwritten on the next deploy and is now the
> wrong move. `bash infra/env.sh diff prod` tells you whether a box has drifted.
> Runbook: [docs/env-management.md](docs/env-management.md). Runtime-tunable
> knobs (limits, pricing) still live in the `app_config` DB table, not here.

### host-agent

| Env | Default | What |
|---|---|---|
| `PT_CPU_OVERCOMMIT` | 5 | logical:physical vCPU ratio reported as `cpu_total` (ticket inventory ceiling) |
| `PT_POST_RESTORE_TIMEOUT_S` | 5 (env on prod: 30) | how long to wait for invm-agent after CH restore |
| `PT_GUEST_READY_TIMEOUT_S` | 15 (env on prod: 90) | how long to wait for invm-agent after cold-boot |
| `PT_VSOCK_RPC_LISTEN` | unset (single-box) | enables the host-agent's HTTPS vsock-rpc proxy |
| `PT_VSOCK_RPC_TLS_CERT/_KEY` | required when `_LISTEN` set | TLS termination cert |
| `PT_VSOCK_RPC_CLIENT_CA` | optional | enables mTLS — refuses clients without matching cert |
| `PT_S3_ENDPOINT/_REGION/_BUCKET/_ACCESS_KEY/_SECRET_KEY/_PREFIX` | unset = no S3 | archive/backup target |
| `PT_SERIAL_LOG` | 0 | 1 = capture guest dmesg to `<jail>/console.log` |
| `ADMIN_TOKEN` | required | bearer to CP + this proxy |

### CP

| Env | Default | What |
|---|---|---|
| `DATABASE_URL` | refuses with dev placeholder if `PT_PRODUCTION=1` | Postgres |
| `ADMIN_TOKEN` | required in prod | bypasses org auth |
| `PT_ADMIN_ORG_ID` | unset | pins the platform admin org (owner of `host:*` keys, ADMIN_TOKEN-created resources and the admin-token audit trail) to one `bauth_organization` id. Unset, the CP resolves it by the `metadata.system='admin'` tag, then by the oldest org named `admin`. Set it after applying `apps/api/migrations/2026-07-23-admin-org-system-tag.sql` and you are done guessing. **An id matching no row throws at the first admin/host-bootstrap request** — deliberately loud. Do NOT export it in a shell running `bun test`: it changes resolver precedence in every per-file run. Cached per process, so changing it needs a CP restart. |
| `PT_DB_POOL_MAX` | 64 | postgres-js pool max conns (request handlers) |
| `PT_DB_POOL_CONTROL_MAX` | 8 | **separate** pool reserved for the timer-driven control loops (reconciler, leader lease, host reachability probe). Request load can never queue ahead of them, so a flood can no longer delay heartbeat processing until hosts flip to `lost`. Shows in `pg_stat_activity` as `platinum-cp-ctl-<pid>`. |
| `PT_DB_POOL_MONITOR` | 1 | enables saturation alarm logs (`[pool:req]` and `[pool:ctl]`) |
| `PT_DB_EGRESS` | 1 | database egress per statement (`db/egressMeter.ts`): the bytes each statement's reply carried, counted in the driver, logged on **stderr** as `[db.egress]` every `PT_DB_EGRESS_WINDOW_MIN` (5) min with the top `PT_DB_EGRESS_TOP` (10) statements, by the control plane (`src/server.ts`) and the cas-gc only: a process reports only when it calls `startEgressReporter()`, so importing `db/client.ts` prints nothing. Alert `db.egress.over_budget` (Sentry) when the rate over `PT_DB_EGRESS_BUDGET_SPAN_MIN` (15) min exceeds app_config `limits.db_egress_budget_mbps` (default `PT_DB_EGRESS_BUDGET_MBPS`, else 2 MB/s; 0 = no alert). `PT_DB_EGRESS_MAX_KEYS` (512) caps distinct statements. Totals on `/metrics` as `platinum_cp_db_egress_*`. 0 = no counting at all. |
| `PT_DRAIN_TIMEOUT_MS` | 30000 | SIGTERM-drain ceiling |
| `PT_ORG_MAX_TEMPLATES` | 10 | per-org template quota (non-admin) |
| `PT_ORG_MAX_TEMPLATE_MB` | 8192 | per-org template size cap |
| `PT_SBX_DOMAIN` | unset | wildcard for preview URLs (`*.sbx.<dom>`) |
| `PT_SIGNUP_MODE` | open | open / allowlist / invite-only / closed |
| `PT_SIGNUP_ALLOW` | empty | comma-sep emails/domains when mode=allowlist |
| `SNAPSHOT_SIGNING_SEED_B64` | required for signed snapshots | Ed25519 seed |
| `PT_SIG_REQUIRED` | 0 | 1 = restore refuses unsigned snapshots |
| `EDGE_HMAC_SECRET` | required for exposed ports | HMAC for preview-URL tokens |
| `EDGE_HINT_SECRET` | derived | signs CP→edge route hints. Unset, both ends derive the key from `EDGE_HMAC_SECRET` (`apps/edge/src/routeHint.ts` `resolveRouteHintSecret`), so hints are on wherever the preview secret is real. Do not set it on a running CP to turn hints on: it also roots every app's git webhook secret (`bootSecrets.ts` `resolveAppsRootSecret`). `PT_EDGE_ROUTE_HINTS=off` on the CP stops signing. |
| `EDGE_DB_LOOKUP_TIMEOUT_MS` / `EDGE_DB_BREAKER_MS` | 1500 / 5000 | host edge: the longest a database route lookup may take, then how long every lookup answers `503 route-lookup-unavailable` at once while a fresh pool replaces the old one (`apps/edge/src/routeLookup.ts`, #3249) |
| `EDGE_GUEST_RECHECK_MS` | 1000 | host edge: a guest that has not sent a response head after this long (then 3, 7 and 15 s), or refused, makes the edge ask the CP (`GET /v1/sandboxes/:id`, one read per sandbox at a time) whether the sandbox still runs at that address. Stopped, stopping, deleted or moved: the request is judged again (`404 auto-resume-disabled`, or the wake) instead of waiting out the 36 s idle timeout. Still running: it keeps waiting. `0` = off (`apps/edge/src/staleRoute.ts`). |
| `PT_HOST_CPU_REFUSE_PCT` | 85 | scheduler refuses new placements on hosts whose host-agent-reported `cpu_used_pct` exceeds this. Hard failsafe distinct from the 20× ticket ceiling — protects users when sold-tickets math allows what the actual CPU can't. Fail-open: hosts without a recent `cpu_used_pct` (old agents, stale heartbeats) are NOT refused. |

### host edge (`/etc/platinum/edge-proxy.env`)

`render-edge-env.sh` keeps keys it does not own, so a value set here survives
every roll. Restart the edge after a change (`infra/restart-edge-proxy.sh`).

**Edge watchdog (`platinum-edge-watchdog.timer`).** Every 20 s the host asks
its own edge, on loopback, to route a sandbox that can never exist
(`Host: 8000-00000000000000000000000000.…`). That request goes through the
whole route path: peer gate, Host parse, hint, lookup. Any HTTP answer is
healthy (`404 no-such-sandbox`, or `503 route-lookup-unavailable` while the
database is down). No answer within 3 s counts as a failed sample.
- 3 consecutive failed samples: `infra/scripts/edge-watchdog.sh` restarts
  `platinum-edge-proxy`. It logs `[edge-watchdog] … restarting`, with the count
  of established database connections on the host, and alerts through
  `onfailure-alert.sh` (Better Stack / `PT_ONFAILURE_URL`) as
  `platinum-edge-watchdog`.
- It skips an edge unit that is not active (stopped on purpose, or a roll is
  restarting it) and one that started less than 60 s ago.
- It restarts at most 3 times in 30 min. Past that it only alerts, every
  10 min: a fault a restart does not clear needs a person, and a restart loop
  would hide it.

No control plane and no database are involved, so it still works when both
are the problem. Every roll, `host-install.sh` and the one-command installer
install the units and arm the timer.

Why it exists: on 2026-11-11 (#3249) the edge on two eu-west hosts hung every
routed request for 15 min while its unit stayed active and `GET /` still
answered. Nothing restarted it until a person did.

Read it with `journalctl -u platinum-edge-watchdog`. A healthy run writes
nothing (`LogLevelMax=notice`). To pause it during hands-on edge work, run
`systemctl stop platinum-edge-watchdog.timer`; the next roll re-arms it.
`host-diagnostics.yml` collects the edge's journal and the watchdog's: the unit
state, forwarded requests per minute (a hang shows as a gap) and every
non-request line, redacted.

| Env | Default | What |
|---|---|---|
| `EDGE_TCP_REQUIRE_CLAIM` | unset (off) | `1` = open a raw TCP tunnel (`x-pt-tcp`) only for the CP's single-use signed claim (`x-pt-tcp-claim`, `apps/edge/src/tcpTunnel.ts`); anything else is a 404 `tcp-claim-<reason>`. Off, an unsigned tunnel is served as before and logged `claim missing (served: …)`. Without it anyone can open a tunnel straight to the edge's `:80`, past the CP's connection caps and request meter. |
| `EDGE_TCP_CLAIM_MAX_AGE_MS` | 30000 | how far either side of the edge's clock a tunnel claim (and the older v1 PROXY claim) may be issued; each claim is accepted once |
| `EDGE_HINT_MAX_AGE_MS` | 30000 | how old a CP route hint (`x-pt-route`) may be. Was 5 min. |
| `EDGE_HINT_REQUIRE_IAT` | unset (off) | `1` = refuse a route hint with no issue time |
| `EDGE_PEER_GATE` | unset (off) | Who may use the edge's `:80` (`apps/edge/src/peerGate.ts`). Previews reach a host only through its CP (`*.sbx` DNS points at the CP; the CP dials `hosts.public_ip:80`), but `:80` answers the internet, and a request sent straight to it skips the CP's meter, caps and cookie stripping. `audit` = serve everyone, log each peer that is neither loopback nor in `EDGE_TRUSTED_PEERS` as `[edge-peer] untrusted peer …` (once a minute per peer). `enforce` = refuse those with a 404 `peer-not-trusted` before any route lookup. Enforce with no usable trusted address runs as audit. Direct TCP is not affected. |
| `EDGE_TRUSTED_PEERS` | empty | The lane's CP addresses, as the host sees them (commas or spaces; addresses or CIDRs). Loopback is always trusted. Dev `151.115.144.133`, EU prod `51.158.243.127`, US prod `23.227.187.215` (2026-10-23: `ss` on every Dev/EU/US host and 15 min of request capture on every EU/US prod host saw no other legitimate peer, only scanners). A new or moved CP must be added here before it serves previews. |
| `EDGE_HOST_ID` | written by `render-edge-env.sh` | This host's id. A route the edge reads from its own database for a sandbox placed on another host is refused (404 `sandbox-not-on-this-host`): guest addresses repeat across hosts (`apps/edge/src/hostBinding.ts`). Without it the edge logs `host check OFF` at start and routes as before. |
| `EDGE_HOST_CHECK` | unset (enforce) | Break-glass for the above: `audit` logs and serves, `off` skips it. |
| `EDGE_CP_TLS_PORT` | unset (off) | The CP's preview leg over TLS (`apps/edge/src/cpTls.ts`, `apps/api/src/edgeTls.ts`). The edge serves its `:80` handlers on this port too (suggested `18443`), with a P-256 key it makes in `/var/lib/platinum-edge/cp-tls` (never leaves the host) and a self-signed certificate for `cp.edge.pt.invalid`, which it publishes to its CP once bound (`POST /internal/hosts/self/edge-tls`, the per-host key). The CP pins exactly that certificate for this host. A roll runs `infra/scripts/ensure-edge-cp-tls-firewall.sh`, which sends the port to the `vsock_rpc` chain (the CP's addresses only) before the edge restarts. The CP uses it only with `flags.edge_tls` = `prefer` or `require` (default `off`). |
| `EDGE_CP_TLS_DIR` | `/var/lib/platinum-edge/cp-tls` | Where that key and certificate live. |

**Turning on `EDGE_PEER_GATE`, per lane.** Nothing on the CP changes, so
there is no deploy order, but a wrong address refuses the CP and takes every
preview on the host down. So audit first:

1. On each host, add `EDGE_TRUSTED_PEERS=<the lane's CP address>` and
   `EDGE_PEER_GATE=audit` to the edge env, then restart the edge. Its start
   line must read `[edge-peer] peer gate audit (logged, not refused): loopback + <address>`.
2. Open a preview through its URL. Then let real traffic run for a day.
3. `journalctl -u platinum-edge-proxy | grep 'untrusted peer'` must not name
   the CP. What it does name is what enforcing will refuse: scanners, and
   anyone using the host address directly.
4. Set `EDGE_PEER_GATE=enforce` and restart the edge. Prove it from outside:
   `curl -s -o /dev/null -w '%{http_code} %header{x-pt-edge-verdict}\n' -H 'Host: 1-x.sbx.example' http://<host>/`
   prints `404 peer-not-trusted`, and a preview through its URL still loads.
5. Before moving or adding a CP, add its address on every host first.

**Turning on `EDGE_TCP_REQUIRE_CLAIM`, per lane.** The CP signs the claim, so
the order is fixed. A host flipped before its CP signs refuses every tunnel.

1. Deploy the CP, then roll the hosts (`infra/ci/phases.ts` DEPLOY_ORDER).
2. Check that the CP and host clocks are synchronised, since the window is
   30 s. `timedatectl show -p NTPSynchronized --value` should print `yes` on
   each machine. On 2026-10-23 every EU/US prod and Dev CP and host agreed to
   within a few ms.
3. Open a tunnel through the region address. The edge's line must read
   `[edge-tcp] … open … claim=ok`.
4. `journalctl -u platinum-edge-proxy | grep 'claim missing'` should be empty
   for tunnels since the roll. Anything there did not come from a current CP:
   either an outsider or a CP colour that is still on the old build.
5. Add `EDGE_TCP_REQUIRE_CLAIM=1` to the edge env and restart the edge.
6. Before rolling a CP back below this change, remove the flag first.

Direct TCP (`direct: true`, `apps/edge/src/directTcp.ts`) does not use this
path. Neither do HTTP and WebSocket previews. The flag does not affect them.

### Admission control (rate limits + concurrency caps)

Every knob is read **per request**, so an incident dial can be turned with
`systemctl set-environment` + restart of nothing else, or simply by editing the
unit env and restarting the CP. No DB migration, no schema.

| Env | Default | What |
|---|---|---|
| `PT_PREAUTH_MODE` | `log` | `off` / `log` / `enforce`. `log` counts what WOULD be denied and lets everything through. Deploy in `log`, read `/metrics`, then flip to `enforce`. |
| `PT_PREAUTH_RATE_PER_S` | 50 | default tier, sustained req/s per client IP |
| `PT_PREAUTH_BURST` | 200 | default tier burst |
| `PT_PREAUTH_LOGIN_RATE_PER_S` | 5 | `POST /api/auth/*` sustained req/s per client IP |
| `PT_PREAUTH_LOGIN_BURST` | 30 | login tier burst |
| `PT_OAUTH_REGISTER_IP_BURST` | 20 | `POST /api/auth/oauth2/register` (anonymous OAuth client registration) burst per client IP. Always enforced, independent of `PT_PREAUTH_MODE`; `0` or junk keeps the default. 429 `error: "rate_limited"`; `/metrics` reason `oauth_register_ip`. |
| `PT_OAUTH_REGISTER_IP_PER_HOUR` | 60 | sustained registrations per hour per client IP |
| `PT_OAUTH_REGISTER_GLOBAL_BURST` | 100 | process-wide registration burst (per CP process). The per-IP key is rotatable behind the proxy, so this ceiling is what bounds a flood. `/metrics` reason `oauth_register_global`. |
| `PT_OAUTH_REGISTER_GLOBAL_PER_HOUR` | 1200 | process-wide sustained registrations per hour |
| `PT_INTERNAL_RATE_PER_S` | 200 | `/internal/*`, keyed on the **host id in the path**, not the IP (hosts behind one NAT egress must not share a bucket). Idle host-agent cadence is ~40 req/s, so this is 5x headroom. |
| `PT_INTERNAL_BURST` | 600 | internal tier burst |
| `PT_RATE_MAX_BUCKETS` | 200000 | hard cap on the token-bucket map; at capacity a sampled-LRU eviction runs |
| `PT_TRUST_CF` | unset | `1` = trust `cf-connecting-ip` from any hop. Unset, it is trusted only when the hop our proxy saw is in Cloudflare's published ranges; otherwise the header is client-controlled. |
| `PT_ORG_MUT_RATE` | 20 | per-org write (POST/PUT/PATCH/DELETE) req/s on `/v1/*` — every write EXCEPT process I/O (below) and expose/unexpose (`POST /v1/sandboxes/:id/expose`, `DELETE …/expose/:port`), which draw from their own per-org bucket at this same rate and burst (429 body `bucket: "org_expose"`) so a burst of exposes cannot starve stops; `0` disables both. Admins exempt. Read per call; a value that will not parse keeps the default rather than disabling the limiter. |
| `PT_ORG_MUT_BURST` | 60 | per-org write burst |
| `PT_ORG_PROC_IO_RATE` | 1000 | per-org process I/O req/s: `POST /v1/sandboxes/:id/processes/:handle/{stdin,resize,signal}`. Its own budget so keystrokes do not compete with creates for the 20 write tokens (99.3% of a week's prod refusals were stdin, 2026-10-17; org peak 79/s, so 200 was 2.5x headroom; raised to 1000 on 2026-10-18 after one org reached 213/s and the per-call audit row that made stdin expensive was folded per process). `0` disables. Admins exempt. 429 body `bucket: "org_proc_io"`. Gauges `platinum_org_proc_io_rate_per_s` / `_burst`. |
| `PT_ORG_PROC_IO_BURST` | 2000 | per-org process I/O burst |
| `PT_ORG_S3_WRITE_RATE` | 200 | per-org S3 object writes/s on the volume S3 API: each PutObject, CopyObject, DeleteObject and multipart call (a part's own bytes are free; UploadPartCopy is charged), and each 10 keys of a DeleteObjects or a lifecycle sweep. Its own budget, so an app storing small objects neither spends the `PT_ORG_MUT_RATE` tokens a sandbox create needs nor is held to 20 objects/s. Per org: `limits.org_overrides["<org>"].s3MutRatePerS` / `.s3MutBurst` (org admin patch fields; same maxima as `mutRatePerS` / `mutBurst`, 1000 and 10000; never from a tier). `0` disables. Refusal is S3 `503 SlowDown` with `Retry-After`. Gauges `platinum_org_s3_write_rate_per_s` / `_burst` (platform values); `/metrics` reason `org_s3_write`. |
| `PT_ORG_S3_WRITE_BURST` | 400 | per-org S3 object write burst |
| `PT_SBX_RPC_RATE` | 50 | per-sandbox guest-RPC req/s, shared by `/exec`, `/run-code`, `/logs` and every `/processes` route (one vsock channel; one bucket so alternating verbs cannot double the budget). `0` disables. Admins exempt. 429 body `bucket: "sandbox_rpc"`. The busiest prod sandbox peaked at 54 stdin writes in one second over a week, inside the burst. |
| `PT_SBX_RPC_BURST` | 100 | per-sandbox guest-RPC burst |
| `PT_AUTH_MAX_CONC` | 24 | max concurrent auth verifications in the `user` lane; `0` = unlimited (kill switch) |
| `PT_AUTH_MAX_CONC_INTERNAL` | 8 | reserved lane for `/internal/*` + host bootstrap tokens, so a `/v1` flood cannot stop the fleet authenticating |
| `PT_AUTH_MAX_CONC_SESSION` | 12 | lane for the better-auth session path (`/api/auth/*` and cookie auth) |

### Confirming a knob actually took effect

**Do not use `systemctl show -p Environment`.** It reports the unit's
`Environment=` directives and says nothing about `EnvironmentFile=`, whose
values *override* them. A drop-in can be present, correct, and visible in
`systemctl` while the process runs the old number — measured on the rig: a unit
with `EnvironmentFile=` setting `X=from_file` plus a drop-in
`Environment=X=from_dropin` reports `Environment=X=from_dropin` and hands the
process `from_file`. This cost an overload experiment two arms' worth of runs,
whose refusals kept reading `(20/s sustained)` with both knobs raised to 100000.

Two things that do answer the question:

```bash
# What the running process actually received.
tr '\0' '\n' < /proc/$(systemctl show <unit> -p MainPID --value)/environ | grep '^PT_'

# What the control plane is enforcing right now, from the control plane.
curl -s localhost:3000/metrics | grep -E 'platinum_org_mut_(rate_per_s|burst)'
```

If a value must win over an `EnvironmentFile=`, put it in a *later*
`EnvironmentFile=` (drop-ins are merged after the main unit, and files override
`Environment=`), not in an `Environment=` line.

Exempt from the pre-auth gate entirely: CORS preflights, sandbox preview /
compat service hosts (tenant application traffic), `/health`, `/status`,
`/status.json`. `/health`'s `select 1` is memoized for 500ms so being exempt
does not make it a free way to drain the connection pool.

**What this is and is not.** The per-IP buckets are a courtesy limiter against
accidents and unsophisticated floods: the key is the client IP (a forwarded
header is trusted only from our own proxy layers and Cloudflare, never the
leftmost `X-Forwarded-For` entry), but an attacker who owns many addresses
still rotates it. The load-bearing defences are the
reserved control-loop DB pool (`PT_DB_POOL_CONTROL_MAX`) and the auth
concurrency lanes, which shed as `503` + `Retry-After` instead of queueing on
the pool. Clients do NOT retry `429`, so a mis-tuned limit surfaces as hard
errors: that is why `log` mode exists.

**Every refusal decided from memory is braked.** A refusal answered in a
millisecond invites a retry a millisecond later, so the refusal rate ends up set
by how fast the control plane can refuse. `sheddingBrake.ts` holds each one for a
jittered ~250 ms (`PT_SHED_DELAY_MS`, `0` disables) and spreads `Retry-After`
upward from whatever the limiter itself computed. This covers the `503` shed
lanes and the `429` lanes alike — the per-org mutation ceiling, both spawn
buckets, the pre-auth gate, the per-sandbox exec guard, the internal host
buckets and the verification-email gate. Read `platinum_refusal_braked_total`
by `lane` to tell an overloaded process (`shed`) from a limiter refusing one
tenant (`ratelimit`), and `platinum_shed_unbraked_total` to see whether the
delayed set hit `PT_SHED_MAX_DELAYED` and the brake degraded to answering at
full speed. A refusal that had to run a query to be decided (template quota,
create in-flight cap) is deliberately *not* braked: it already paces itself.

`PT_SHED_MAX_DELAYED` (512) is the ceiling on how much the brake can help, and
it bites at exactly the offered concurrency that equals it. Measured on a
2 GB-capped control plane: 512 offered survives with `platinum_shed_delayed_peak`
sitting *on* 512; 768 offered is OOM-killed; 768 offered with
`PT_SHED_MAX_DELAYED=4096` survives at 1.28 GB. Holding more requests used less
memory, because the alternative to holding them is answering instantly and
accepting far more. **`platinum_shed_delayed_peak == platinum_shed_max_delayed`
is the signal to raise it**, and it moves the surviving concurrency regardless of
which lanes are braked.

**Rollout procedure.**

1. Deploy with `PT_PREAUTH_MODE=log` (the default). Nothing is denied.
2. Leave it at least 24h, then
   `curl -H "Authorization: Bearer $ADMIN_TOKEN" https://api.platinum.dev/metrics | grep ratelimit_denied`.
   Any non-zero `reason="internal"`, or a large `reason="preauth_default"`, means
   the defaults are too tight: raise them before enforcing.
3. Grep the CP log for the sampled `[preauth] ... deny` lines and check the
   derived IPs are distinct clients, not a handful of proxy addresses. A handful
   means the forwarded chain is still collapsing and the login tier must not be
   enforced.
4. Flip `PT_PREAUTH_MODE=enforce`. Watch `journalctl -u platinum-host-agent -f`
   on a data-plane box for ~15 min for poll errors, and confirm no host flaps to
   `lost`. Blue-green `SO_REUSEPORT` overlap means a quiet window right after the
   deploy is not proof: verify after the old PID is gone.

### Per-sandbox knobs (passed in `POST /v1/sandboxes` body OR template defaults)

`cpu`, `ram_mb`, `disk_gb`, `gpus`, `region`, `env_vars`, `ssh_keys`,
`auto_stop_minutes`, `auto_archive_days`, `auto_delete_days`,
`backup_interval_min`, `egress_mode`, `egress_cidrs`.

### Per-op visibility timeouts (`hostCommandPolicy.ts`)

- Interactive (exec, files, run-code): 60s
- Lifecycle (start/stop/pause/resume): 120-180s
- Heavy (snapshot/restore): 900s
- Bulk (archive/unarchive/backup): 1800s

---

## 5. Daily-ops cheat sheet

**Host pools.** Every host is in a pool (`hosts.pool`, default `general`). Any pool other than `general` is DEDICATED: only `POST /v1/sandboxes` bodies that name it (`"pool":"fast"`) are placed there, and a create without a pool never lands on it. A pooled create tries its pool first, then (default `pool_fallback: "any"`) the general fleet; `"none"` makes it a `503 no capacity` whose audit record (`sandbox.create.no_capacity`, shown in the admin capacity view) lists `excluded_hosts` reasons `pool_dedicated:<pool>` / `pool_not_requested:general`; the caller's body carries only `code`, `resource`, `region` and the pool fields, never per-host detail. Region, family, health and capacity gates still apply inside the pool. Re-placements of an existing sandbox (start/resume relocation, unarchive, failover, phantom restore, boot retry) reuse the sandbox's stored `pool`/`pool_fallback`; pinned paths (`/start` on its own host, `/resize`, clone/fork) ignore pools, so moving a host between pools never strands a resident box. Drain, rebalance and operator migrate stay within a pool (`migrationCompatReason` refuses cross-pool; rebalance levels the general fleet only). `sandboxes.placed_pool` is stamped by a trigger from the host the box lands on. Enrol into a pool with `"pool":"fast"` on `POST /v1/admin/hosts/bootstrap-tokens` (the token, not the host, decides — applied at first register); move an existing host with `PATCH /v1/admin/hosts/:id/pool {"pool":"fast"}` or Cluster → host → POOL. A dedicated pool needs a per-org grant: `limits.org_overrides["<org>"].pools = ["fast"]` (org admin patch field `pools`); super-admin callers bypass it.

**Per-pool RAM ratio.** A dedicated pool can be packed tighter (or looser) than the shared fleet: `PUT /internal/admin/config/overcommit.ram_alloc_ratio_by_pool {"value":{"fast":2.5}}` makes every `fast` host admit new placement up to `ram_total_mb × 2.5` instead of `× overcommit.ram_alloc_ratio`. Values 0.5-4.0; `general` cannot be listed (it keeps `overcommit.ram_alloc_ratio`); pools not listed use the global; `{}` (default) is the pre-existing behaviour. Placement, the resident-start admission (`reserveCapacity`/`residentStartFits`), `excluded_hosts`, status/public/admin capacity numbers and alert-cron `fleetSlots` all read the same per-pool value. The safety net is unchanged: `overcommit.host_ram_refuse_pct` refuses placement on any host whose MEASURED memory is high, whatever its ratio. `DELETE /internal/admin/config/overcommit.ram_alloc_ratio_by_pool` reverts.

**Add a host:** super-admin → `POST /v1/admin/hosts/bootstrap-tokens`, get `htok_…`, run `curl -fsSL -H "Authorization: Bearer $TOK" $API/install.sh | sudo bash -s -- $TOK $API [REGION] [ZONE] [HOST_IP]` on the new box (`HOST_IP` only for hosts the CP reaches on a private/tailnet address, with `PT_CP_ADVERTISE_IP` set on the CP — see DEPLOY.md) (the script embeds fleet S3 + vsock credentials, so the download is gated on the same token). Installer fetches the guest kernel (vmlinux — the CP's `dist/vmlinux` plus `dist/modules-<kver>.tar.zst` when present, which pins ONE guest kernel fleet-wide; otherwise the host's own kernel, so hosts on different kernels get different guest kernels), installs Cloud Hypervisor + virtiofsd + zstd (for in-rootfs kernel module decompression), reboots, then the host-agent's self-test runs eleven checks before flipping the host to `ready`. If self-test fails the host stays in `verifying` indefinitely with the failure logged via `journalctl -u platinum-host-agent` — common causes: missing or stale `vmlinux` (re-run `get-vmlinux.sh` on the drained host — it replaces a staged guest kernel whose module set it cannot stage, keeping the old file as `vmlinux.stale-<kver>-<time>`), missing `linux-modules-extra-$(uname -r)` (apt-install it), or template-from-docker.sh not at `/opt/platinum/infra/scripts/`.

**Drain a host:** `POST /v1/admin/hosts/:id/state {state:'draining'}` (scheduler skips it; existing sandboxes keep running).

**Force-revert a `lost` host:** just wait for the next heartbeat (auto-revert shipped commit `3c70055`).

**Clean a stuck sandbox:** `DELETE /v1/sandboxes/:id` is always safe; idempotent on terminal states.

**Restart CP cleanly:** `systemctl restart platinum-control-plane` — SIGTERM-drain handles in-flight requests up to `PT_DRAIN_TIMEOUT_MS`. For planned restarts during big snapshots, bump to 120000.

**Re-deploy host-agent without losing VMs:** `systemctl restart platinum-host-agent`. CHs keep running across the bounce (they're not host-agent children). `recoverRunningVMs` rebuilds the vms[] map on start (parallel, 2s timeout per VM).

**Disk-fill on a host:** `du -shx /var/platinum/data/*` to identify; `archive` old stopped sandboxes; the orphan-jaildir reaper runs every 30s via heartbeat (commit `dd5d1a9`).

**S3 backup an org's data:** `POST /v1/sandboxes/:id/backup` per sandbox; set `backup_interval_min` for continuous.

**Absorbed work per org (never billed):** `GET /v1/admin/billing/internal-costs?days=7[&org_id=<org>][&limit=200]` lists, heaviest first, what Platinum does for an org and bills nobody for: every finished host command by op and outcome (`volume.gateway.subimage` derivations, `volume.gateway.merge`, node-share replica ops, `sandbox.create` boots that failed, and their `retries`), plus the volume block sweep (`vol_gc`, `units` = objects listed). `run_secs` is picked-to-finished time. The billing loop rolls `host_commands` into `org_internal_costs` every 10 minutes (`internalCosts.ts`, cursor `internal_costs.host_commands` in `region_state`); the first run backfills the 7 days `host_commands` keeps, one day per pass. A derivation re-enqueued every 45 s for 5 h (2026-11-01) reads as ~400 `volume.gateway.subimage` events on one org.

**One block volume's stored-byte recovery allowance (off unless granted):** this raises only its platform allowance, not filesystem size, retention, measured storage, billing or the org's independent stored-byte budget. A client's `retention.max_stored_bytes` still restricts it. One grant per org, exact immutable `vol_…` ID, 1 GiB through 10 TiB; no wildcard or unlimited value. It applies only to a live block data volume, never a shared volume or sandbox root disk. Use the volume's owning regional API for validation.

1. Read `GET /v1/volumes/{name-or-id}` and save its `id`, `size_limit_bytes`, `retention`, `limits.stored_bytes`, `usage.stored_bytes` and head. Save the prior `volStoredBudget` from `GET /internal/admin/config.json` → key `limits.org_overrides` → `value[orgId]` (absence means inherit). The org-volume-limits endpoint's `override` contains numeric fields only, not this grant.
2. As platform admin, `PATCH /internal/admin/org-overrides/{orgId}` with `{"set":{"volStoredBudget":{"volumeId":"vol_01KZE200000000000000000010","bytes":1099511627776}}}` (the ID is synthetic; use the exact returned ID). The existing config transaction preserves unrelated org settings. Response `old`/`entry` and audit `config.org_override_patch.metadata.vol_stored_budget.from/to` record the change. No data or history is removed.
3. Poll normal `GET /v1/volumes/{id}` until `limits.stored_bytes` reads the effective grant, allowing runtime refresh (~20 seconds) and regional replication. Check size, retention and head remain unchanged; retry the original file save and verify its content. A still-full org or a smaller client maximum can continue refusing the save: do not raise either implicitly.
4. Undo with `PATCH /internal/admin/org-overrides/{orgId}` and `{"unset":["volStoredBudget"]}`, or restore the exact saved prior object through `set`. Poll effective readback again. Reset may refuse future writes when the inherited allowance is already exceeded; it does not delete data. A code revert also ignores the grant and restores the prior budget formula. No migration or promotion is part of granting/resetting it.

This is incident headroom, not a diagnosis of measured storage. It never runs retention, a sweep, GC or deletes; investigate the growth separately.

**Block volumes' stored bytes settle after a save (off unless granted):** a commit acknowledged before its blocks reach object storage counts every changed 1 MiB block whole in `usage.stored_bytes` and the volume and org budgets, until the next daily sweep. With `volSettleUploads` the writing host's last flush report replaces that count with what it uploaded. Billing, retention, caps and the sweep are unchanged.

- On for one org: `PATCH /internal/admin/org-overrides/{orgId}` with `{"set":{"volSettleUploads":true}}`; off: `{"unset":["volSettleUploads"]}`. It is read when a commit lands: commits made before it keep the whole count until the sweep, and those already recorded with it still settle after it is turned off.
- The whole count stays wherever the upload is not certain: an older host-agent, a commit that was retried or recovered, blocks another host copied, a write resumed after a host-agent restart, saves of much new data at once (64 MiB or more, which the host may store ahead), volumes with durability `fsync`, and format 1 volumes.
- Grant it only once every control plane of the region runs this version: an older one can hand a silent host's blocks to another host without keeping the whole count.
- `/metrics` of each control plane counts how these commits ended since it started: `aec_vol_settled_commits_total`, `aec_vol_settled_freed_bytes_total` and `aec_vol_settle_kept_whole_total`. Grant one org first: settled commits rise within a minute of its next saves. Only kept-whole rising means the reports carry no certain figure. Neither rising means its hosts run an older host-agent or its saves are stored before they are acknowledged.
- A settled save counts only the chunks it added. Data another volume of the org already stored is not counted again, as for a save stored before its ack. If that volume is deleted, or the data was first stored by a save that never landed, the budgets read low by those bytes until the next sweep.

**A block volume's saves do not reach its head (`vol_merge_failed`, `vol_merge_backlog`):** where several sandboxes write to one volume, its gateway host (`volumes.gateway_host_id`) merges each save onto the head. Saves that wait are kept, but no other sandbox sees them, and once their sandbox is gone a new mount of the volume answers `409 volume_flushing`. A save whose merge failed five times is parked, and the next one is tried.

1. Read what is parked and why: `SELECT id, volume_id, seq, error FROM volume_merge_jobs WHERE state = 'failed' AND superseded_at IS NULL ORDER BY volume_id, seq`. For one volume, `GET /internal/admin/vol/volumes/{id}/merge-queue` also shows what waits and its gateway.
2. Take the cause away first. `free block count disagrees with the bitmap` and `image journal needs recovery`, on a volume that mounts and reads as usual, come from an older `pt-volfs` on the gateway's host: it refused a head that was saved without a freeze (the VM had died or was deleted while it wrote), or while the guest thawed the disk. Update the host agent on the gateway's host; which host made the save does not matter.
3. What waits lands by itself at its next try, within five minutes. `POST /internal/admin/vol/volumes/{id}/merge-queue/kick` tries now.
4. What is parked: a mount its host still follows sends its changes again by itself, and the parked job gets `superseded_at`. For every other one `POST /internal/admin/vol/merge-jobs/{id}/retry`, lowest `seq` first. A file changed since keeps its newer version, and the older one lands beside it as a conflict copy. Only on a volume with `sync_mode = 'git'` the retried save overwrites it: fork its side commit there instead.
5. `the side commit carries none of its own versions` says that everything in this save landed with a later one of the same mount. Do not retry it: `POST /internal/admin/vol/merge-jobs/{id}/abandon` with `{"reason": "…"}`.

**Pause the warm pool (e.g. during maintenance):** edit `POOL_CONFIGS` in `apps/api/src/warmPool.ts` (set `size: 0`) + restart CP.

---

## 6. The seven things that actually fail

In order of how often, in this session:

1. **Snapshot/restore on slow hosts** — host under load, 8 GiB snapshot stretches past visibility timeout. Fixed: 900s ceiling.
2. **Stop+start race on scope name** — systemd's lazy scope deactivation collides with the next launch's `--unit=` name. Fixed: per-launch unique scope names.
3. **invm-agent silent wedge** — guest keeps running but RPC times out. Fixed: phantom-reap; *gap*: detection window 50-150s.
4. **Capacity drift after burst** — race between scheduler-allocate and reconciler-recompute. Fixed: in-line reconcile-and-retry.
5. **Orphan jaildirs on host-agent restart** — accumulated across hours/days. Fixed: heartbeat-driven reap.
6. **CP restart during in-flight request** — caller sees 502. Fixed: SIGTERM-drain.
7. **Host hardware loss** — sandboxes stuck `running` forever in DB. Fixed: reconciler step 1.5 auto-failover via S3 backup OR clean `failed-start` flip.

---

## 6a. After a control-plane OOM kill: where the numbers are

The unit carries `MemoryMax`, so the cgroup killer takes the CP alone and
`Restart=always` brings it back. Two of the three obvious places to look
afterwards will mislead you.

- **`systemctl show -p MemoryPeak <unit>` is the successor's cgroup.** It reads
  the unit's *current* invocation. After a restart it describes a process that
  has been up for seconds. A kill at 2 GB was once triaged from a reported
  `MemoryPeak=245.3M` this way.
- **`platinum_cp_memory_peak_bytes` and the `[mem] rssPeak=` journal line are
  in-process**, so the kill erases them and the successor starts at zero. The
  journal line is also on a 30 s cadence while an excursion is three seconds
  long.
- **What survives:** the CP writes each new high-water mark to
  `${STATE_DIRECTORY}/cp-memory-peak.json` (`/var/lib/platinum` by default —
  systemd creates it before `ExecStart` and it outlives the process). The
  successor reads it at boot, logs `[mem] previous instance of this unit peaked
  at …`, and publishes `platinum_cp_memory_previous_peak_bytes`. Written from
  the 1 Hz loop, so it captures the excursion's own samples.
  `platinum_cp_memory_peak_persist_failed 1` means the state directory is not
  writable and the next restart will lose the evidence.
- **The kernel is always right:** `journalctl -k | grep oom-kill:constraint`
  gives `CONSTRAINT_MEMCG`, the killed pid and its `anon-rss`.

**The excursion alert (`cp.memory.excursion`) is detection, not mitigation.** On
a measured 250-550 MB/s climb it fires in the same second as the kill. Nothing
downstream of it — the self-heal handover included, which takes about two
minutes — can act in time. Treat it as the record of what happened, and look at
request churn rather than object lifetime: a saturated refusal path answering as
fast as it can accept is the shape that produces it (`platinum_refusal_braked_total`,
`platinum_shed_unbraked_total`), a wedge with no throughput is not.

---

## 6b. Org-secret keyring rotation

**Enable order: hosts first, keyring second.** A host may only carry a
credential once it advertises the datapath (`secretsV >= SECRETS_WIRE_VERSION`
in `orgSecrets/lease.ts`, recorded as `hosts.secret_policy_v`); the CP refuses a
lease to any host below that with `423 secrets_unsupported_host`, and refuses to
place a credential-bearing sandbox there. So roll the host-agent across the
fleet *before* setting `PT_SECRETS_ACTIVE_KID`. Doing it the other way round
does not corrupt anything, but every bound sandbox 503s on its credentialed
requests until the host it landed on is upgraded. The signal falls as well as
rises: roll a host back to a binary without the datapath and its
`secret_policy_v` returns to 0 within one heartbeat, taking it out of the
placement pool. Read the constant rather than trusting a number written here —
this paragraph said `>= 1` for the whole of the release that required 2.

### A current agent is not enough: anti-spoof must ENFORCE

`secretsCapability()` is an AND. The agent advertises the datapath only while
the credential path is up **and** `antispoofEnforcing()` is true, because the
egress proxy identifies a tenant by source IP and audit mode *counts* a spoofed
packet instead of dropping it. `l2Mode()` reads `PT_L2_ISOLATION` from
`/etc/platinum/host.env`, and **an unset value parses to `audit`**.

So a fleet on a perfectly current binary reports `secret_policy_v = 0` and every
lease 423s, with an error that used to say "upgrade the host agent". Fresh
installs write `PT_L2_ISOLATION=enforce` (`infra/scripts/host-install.sh`). The
host rollout can promote an existing host with `PT_PROMOTE_SECRET_CARRIER=1`.
Development push rolls set this automatically. Staging and Production require
the `promote_secret_carrier` workflow-dispatch input.

**Migrate an existing host — read the counters first.** Audit mode has been
counting exactly what enforce would drop, so the go/no-go signal already exists
on the box:

```bash
sudo nft list counters table bridge pt_l2_v1 | grep -A2 c_spoof
#   c_spoof_ip / c_spoof_arp / c_spoof_mac — all must read `packets 0`
```

A non-zero counter means a live guest is sending traffic that enforce will drop:
find it before flipping. All zero means the flip is inert. The rollout calls
the same checked helper:

```bash
sudo /opt/platinum/infra/scripts/promote-host-secret-carrier.sh
sudo systemctl restart platinum-host-agent      # running VMs survive this
```

The helper makes no change when a counter is missing or non-zero. The health
gate also requires `anti-spoof armed (mode=enforce)` after the restart.
Before promotion, the rollout runs `ensure-host-netfilter.sh`. It reinstalls
the running kernel's `linux-modules` and `linux-modules-extra` packages only
when nftables is unavailable. The rollout then restarts once in audit mode,
checks the counters, and restarts again in enforcement mode.

One host at a time, confirming `secret_policy_v` flips to the wire version on
the next heartbeat before starting the next. The restart does not disturb
running guests (`recoverRunningVMs` re-adopts them; see the cheat sheet), and
`journalctl -u platinum-host-agent` should log `anti-spoof armed (mode=enforce)`.

**Counting live VMs: `pgrep -c cloud-hypervisor` always answers 0.** `comm` is
truncated to 15 characters, so the process reads `cloud-hyperviso`. Use
`pgrep -fc cloud-hypervisor`. A "no guests here" reading taken the wrong way is
how a fleet-touching change gets called zero-risk on a host running 24 of them.


Stored secret values are sealed with a keyring, not a single key:

| Var | Meaning |
|---|---|
| `PT_SECRETS_ACTIVE_KID` | kid new writes are sealed under. Unset = feature off, endpoints 501. |
| `PT_SECRETS_KEY_<KID>` | 32-byte hex key for that kid. **Every kid still referenced by a stored row must stay loaded.** |

`PT_SECRETS_KEY` (no trailing underscore) is a DIFFERENT key: the v1
context-free one for `cloud_providers` and webhook credentials. It does not
enable org secrets, and `keyringAbsent()` deliberately does not count it. A
profile with only `PT_SECRETS_KEY` set reads as configured and is not.

### Two keys, and only one of them is in the env

They get confused because both are "the secrets key". They are not the same
key, they do not live in the same place, and only one is recoverable.

| | `PT_SECRETS_KEY_<KID>` | `/etc/platinum/sealing.key` |
|---|---|---|
| Holds | the secret values at rest, in Postgres | nothing at rest; it opens a lease bundle in transit |
| Lives | the env profile, dotenvx ciphertext in git | one host's disk, mode 0600 |
| Created by | an operator, `openssl rand -hex 32` | host-agent itself, at first boot |
| Recoverable | yes, from the env profile | **no** |

The control plane stores `sealing_pubkey` / `sealing_kid` and nothing else: the
private scalar never reaches Postgres, S3, git or the env. There is no copy to
restore from, by design.

**That is survivable, and it is not a backup problem.** A host-agent restart
reloads the same file, re-advertises the same pubkey, and the soak clause
(`sealing_pubkey IS DISTINCT FROM <new>`) does not fire — credentials ride
straight through a restart. Only a host that comes up *without* the file
(reimage, fresh disk) mints a new key, and that is a rotation: 15-minute soak,
leases answer `423`, then it re-seals to the new key and recovers on its own.
Secret values are never at risk, since they are sealed under the keyring above.

So do not escrow it. A copy of a host's sealing key opens every lease bundle
addressed to that host, which is a worse position than the 15 minutes it saves.
What to do instead:

- Keep `/etc/platinum` on persistent disk, which it already is on bare metal.
- Drain a host before reimaging it, or budget 15 minutes of credential downtime.
- Leave the permissions alone. The agent refuses to load a key that is not
  exactly `0600`, or one in a group/other-writable directory, and deliberately
  does not chmod it for you — quietly tightening it would hide however that
  came to be. That failure is loud at boot and is not a soak.

`openSecret` resolves the kid named in the row with no fallback. Flipping
`PT_SECRETS_ACTIVE_KID` therefore protects only *future* writes: the moment the
old key leaves the env, every value still sealed under it stops opening, the
lease path drops the binding, and the sandbox 503s on every credentialed
request. So a rotation is two steps, not one.

```bash
cd apps/api

# 1. add the new key ALONGSIDE the old, flip the active kid, restart the CP.
#    PT_SECRETS_KEY_K1 stays loaded. Nothing breaks; new writes land on K2.

# 2. move the existing rows.
bun scripts/rewrap-secrets.ts --status     # how many are still on K1
bun scripts/rewrap-secrets.ts --dry-run    # what would change, writes nothing
bun scripts/rewrap-secrets.ts              # do it

# 3. only when `stale` reads 0 may PT_SECRETS_KEY_K1 be removed.
bun scripts/rewrap-secrets.ts --status     # exit 0 = safe, exit 2 = not yet
```

**A rewrap is invisible to the fleet.** Same plaintext, same generation, same
routing, same placeholder — so hosts holding a lease stay correct and nothing
needs re-arming. Run it against live traffic.

**It is safe to interrupt and safe to re-run.** Each row is written back under
`WHERE secret_id AND gen AND value_enc->>'c' = <the bytes we opened>`, so a
rotation or routing edit that lands mid-walk loses the race and is reported as a
conflict instead of being clobbered. Re-run to pick those up. Rows already on
the active kid are skipped, so a second pass costs a scan.

Watch for:

- **`failed` above zero** — those rows could not be opened at all: their kid is
  missing from the keyring, or the row is corrupt. The script names the secret
  ids and exits 1. Load the missing `PT_SECRETS_KEY_<KID>` and re-run. **Do not
  remove any key while this is non-zero.**
- **`--status` exit 2** — stale rows remain. Dropping that key now breaks
  exactly that many secrets.
- Deleted secrets are excluded, and rows the delete path erased (kid `ERASED`)
  are never rewrapped — there is no plaintext left to carry forward.

---

## 6c. Residential proxy providers and traffic

A residential sandbox (`network.residential_proxy`, `docs/networking.md`) exits
through a residential proxy provider with this deployment's credential. The host
only ever gets an `http://user:pass@host:port` CONNECT URL for one sandbox
(`POST /internal/hosts/:id/residential-proxy`), so a provider is a control-plane
setting; hosts do not change.

| Provider | Env keys (dotenvx in `apps/api/.env.<env>`) | Endpoint | Session |
|---|---|---|---|
| `iproyal` | `IPROYAL_PROXY_USERNAME`, `IPROYAL_PROXY_PASSWORD` (a sub-user); `IPROYAL_API_TOKEN` for the refill below | `geo.iproyal.com:12321` | 8 characters, 7 days |
| `brightdata` | `BRIGHTDATA_CUSTOMER_ID` (after `brd-customer-`), `BRIGHTDATA_ZONE`, `BRIGHTDATA_ZONE_PASSWORD` | `brd.superproxy.io:44445` | `-session-glob_<key>`; a new peer after 5 idle minutes |
| `massive` | `MASSIVE_PROXY_USERNAME`, `MASSIVE_API_KEY` | `network.joinmassive.com:65534` | `-session-<key>`, flex mode, 24 hours at most |

**Targeting beyond the country** (`state`, `city`, `asn`, `network: mobile`;
`apps/api/src/residentialTargeting.ts`). IPRoyal: US state (by name) or city,
not both; no ASN; no mobile pool. Bright Data residential zone: state, city,
ASN (ASN not with a state or city); no mobile pool. Massive: state
(subdivision), city, ASN up to 65536, and the mobile pool (`-type-mobile`).
A request no listed provider serves is refused with 400
`residential_targeting_unsupported`; a grant only ever goes to a provider that
serves its session's targeting, so removing Massive from the list refuses the
grants of running mobile sessions (fail closed) rather than moving them.

`residential.targeting_enabled` (off by default) gates NEW targeted requests.
One org's `limits.org_overrides[org].residentialTargeting` (true or false)
decides for that org alone: `PATCH /internal/admin/org-overrides/<org>`
`{"set":{"residentialTargeting":true}}`, and `{"unset":["residentialTargeting"]}`
to hand it back to the flag. Turn the flag on only after the deploy that ships
targeting has reached every control-plane node (an older node builds a grant
from the country alone, so a targeted sandbox it served would leave
untargeted), AND after the giga check `browsers.proxy_targeting` has passed on
that deployment: it turns targeting on for its own org through the override,
never the flag, and asserts `exit_in_target` per provider for a city, a state
and an ASN. Not before.

Rolling back past that release: turn the flag off first (and unset any org's
`residentialTargeting`), then keep every targeted sandbox off the older
release, STOPPED ONES INCLUDED: a browser's sandbox has `auto_resume` on, so a
stopped one resumes on the older release with an untargeted exit at its next
request. Take `auto_resume` away from all of them, which lists them:

    UPDATE sandboxes SET auto_resume = false
     WHERE deleted_at IS NULL
       AND metadata->'network'->'residential' ?| array['state','city','asn','network']
    RETURNING id, org_id, state;

then stop the ones it lists as running. A resume asked for by hand on the older
release still leaves untargeted: where that is not acceptable, delete the listed
sandboxes through the API instead (`DELETE /v1/sandboxes/<id>`; a browser's
through `DELETE /v1/browsers/<id>`). `residentialTargeting.int.test.ts` runs
this statement against Postgres with a stopped targeted sandbox.
Sandboxes created while the flag was on keep their targeting on this release
whatever the flag says.

**Exit checks.** A managed browser looks its exit up in its guest; a sandbox's
targeted `network.residential_proxy` is looked up by the control plane, through
the sandbox's own session, before the create or `POST /network` applies it
(`apps/api/src/residentialExit.ts`: one ~2 KB request to ipinfo.io through the
platform's provider account, not metered to the org; up to 8 s on a targeted
create). An exit in another AS than asked is refused with 502
`proxy_exit_asn_mismatch`; with `strict_target`, one placed outside the state or
city with 502 `proxy_exit_outside_target`; otherwise a city or state is
reported (`exit_in_target`, `residential_exit`), not enforced.
IPRoyal's city names of more than one word: its docs give single-word examples
only (`_city-berlin`); a multi-word name is sent with spaces and punctuation
removed, and lands (Dev 2026-12-06, IPRoyal alone: "Los Angeles" as
`_city-losangeles`, exit_in_target true). Its list names some cities otherwise
than people do: New York is "New York City", and `_city-newyork` is refused
with 503 on every session (0/10 creates), so "New York" is sent as
`_city-newyorkcity` (`residentialTargeting.ts` IPROYAL_CITY_CODES). A city
whose every race try the provider refuses at once is reported as such in the
create's error. Bright Data and Massive document multi-word names.

Bright Data residential is for KYC-verified companies only. Port 44445 goes
with Bright Data's current certificate; 22225 and 33335 went with the
certificates that expired on 2026-09-25. Sources and the username grammar of
each provider: the comments in `apps/api/src/residentialProxy.ts`.

**Where each credential goes.** A grant URL carries the provider's proxy
credential to the host of every sandbox it serves. For IPRoyal and Bright Data
that is a proxy-only credential (a sub-user, a zone password). For Massive it is
`MASSIVE_API_KEY` itself: Massive's residential docs use the account API key as
the proxy password and document no proxy-only credential (its subaccounts are a
username suffix on the same key, for invoicing). So listing `massive` puts the
account API key on every host that runs a Massive session. Rotate it at Massive
after any host compromise, not only the env profile.

**Which providers.** `RESIDENTIAL_PROXY_PROVIDERS=brightdata,iproyal` lists
them in order of preference. `RESIDENTIAL_PROXY_PROVIDER=<one>` is the older
spelling of a list of one; with neither set the list is `iproyal`. A listed
provider without all of its keys is skipped, so a provider can be added by
setting its keys and its name in the same deploy. Adding or reordering
providers changes where new sessions go; a session that already has a provider
keeps it. Removing a provider from the list moves its sessions on their next
grant.

**Which provider serves a session** (`residentialGrants.ts`, every grant, so
within 5 minutes of a change). A session is one exit IP: a browser started from
a saved profile shares the profile's session (org, profile, country); any other
sandbox is its own session.

1. A session that has a provider keeps it. A grant refresh never moves it, and
   neither a provider that recovers nor the org's override pulls it back: a new
   provider is a new exit IP. It moves only when its provider is **down** on the
   node serving the grant (failing on probe passes at least a minute apart with
   no success between, not one bad pass), and not within 10 minutes of its last
   move, to the first provider in the list that is healthy and not exhausted.
2. A session's first grant: `limits.org_overrides[orgId].residentialProvider`,
   while it is configured and healthy (set it with
   `PATCH /internal/admin/org-overrides/<orgId> {"set":{"residentialProvider":"brightdata"}}`;
   a name this deployment does not configure is ignored), else the first
   healthy provider in the list, else the first in the list.
3. An **exhausted** provider (below) refuses instead: a session on it, or a
   first grant whose turn lands on it, gets no grant
   (`residential_provider_exhausted`) and the host fails its connections closed.
   It never moves to the next provider unless
   `residential.failover_past_cap` is on.

The record: a profile's session in `region_state` under
`residential.session.<key>` (value `{provider, movedAt, orgId}`, written with a
compare-and-set, touched daily while in use, pruned 30 days idle by the region
leader); a sandbox's own session in `sandboxes.metadata.residentialProvider` and
`residentialProviderMovedAt`. Every residential sandbox row also carries
`residentialProvider` for attribution. `region_state` is per region, so a profile
used in two regions has a record in each; they differ only after one region
failed over alone. A running sandbox with no record that already sent
residential traffic (one granted before the provider list existed) is recorded
on IPRoyal, where it already is.

**Spend ceiling and refusals.** `residential.monthly_cap_gb` (default 100) is
the GB (10^9 bytes) this deployment may move through residential providers in
the current UTC month, **every provider together**, from the bytes the hosts
metered (`sandbox_egress_hourly.residential_bytes`, `residentialBudget.ts`, read
at most once a minute per node). At the cap every grant is refused and a new
residential request answers `503`. Each control-plane database counts its own
sandboxes, so a region with its own database has its own ceiling; with
`billing.mode` disabled nothing is metered and the ceiling sees nothing.

| Refusal code | When | Lifted by |
|---|---|---|
| `residential_proxy_budget_exhausted` | This month's metered residential bytes reached `residential.monthly_cap_gb` | `PUT /internal/admin/config/residential.monthly_cap_gb {"value":200}` (or `0`, no cap), or the next month |
| `residential_provider_exhausted` | The session's provider is out of traffic: the IPRoyal sub-user is empty because its refill hit the cap or the pool is empty | Refill traffic (raise the cap, fix the auto top-up), or `PUT /internal/admin/config/residential.failover_past_cap {"value":true}` to move those sessions to the next provider, each with a new IP |

The host is told only "no grant"; the code is in the control-plane log
(`grep 'grant refused'`) and in the pages below.

**Health.** While two or more providers are configured, every control-plane
node sends one CONNECT through each provider every minute
(`residentialHealth.ts`). Anything but `200`, twice in a row (a `407`, a
`5xx`/`47x`, a refused dial), skips that provider for NEW sessions for 10
minutes on that node, and each later failure restarts the 10 minutes; a failure
that persists to the next pass makes it down, which moves sessions. A `407` from
IPRoyal whose sub-user holds no traffic (read with `IPROYAL_API_TOKEN`) is not a
failure: it marks IPRoyal **exhausted**, which refuses its sessions, and the
next `200` clears it. Without the token the probe cannot tell, and the `407`
counts as a failure. The probe needs the provider to accept the control plane's
address; a provider zone limited to host IPs reads as unhealthy.

Pages (`alertKey`), once per incident:

| `alertKey` | Meaning |
|---|---|
| `residential.provider_unhealthy.<name>` | A healthy provider failed two probes in a row |
| `residential.provider_exhausted.<name>` | The provider is out of traffic; its sessions are refused, not moved |
| `residential.budget_exhausted` | The month's metered residential bytes reached `residential.monthly_cap_gb`; every grant is refused |

```bash
journalctl -u platinum-control-plane | grep residential-health
# Which provider serves which sandboxes (attribution):
psql "$DATABASE_URL" -c "SELECT metadata->>'residentialProvider' AS provider, count(*) FROM sandboxes WHERE state = 'running' AND metadata->'network' ? 'residential' GROUP BY 1"
# Residential GB metered this UTC month, against residential.monthly_cap_gb:
psql "$DATABASE_URL" -c "SELECT round(sum(residential_bytes) / 1e9, 3) AS gb FROM sandbox_egress_hourly WHERE hour >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'"
```

### IPRoyal traffic

The IPRoyal credential is an IPRoyal **sub-user**, one per environment. A
sub-user with no traffic left answers `407`, and every residential connection
that uses it fails closed. The refill runs whenever `iproyal` is in the list.

Traffic is bought on demand and moved where it is used:

1. **IPRoyal buys.** Dashboard → Residential → Automatic top-up is on, paid by
   card: when the account pool reaches the threshold it buys 10 GB. There is no
   API for this setting.
2. **Platinum moves.** Every 5 minutes the global leader tops this
   environment's sub-user up to `residential.keep_gb` (default 2) from the pool,
   with `IPROYAL_API_TOKEN` (`residentialRefill.ts`). Moving traffic spends
   nothing.
3. **The cap.** Once the account's orders this UTC month (every environment
   together) reach `residential.monthly_cap_gb` (default 100), the leader stops
   moving traffic. The most a month can spend is the cap plus one top-up. The
   sub-user then drains, and IPRoyal turns exhausted: its sessions are refused
   (`residential_provider_exhausted`), not moved to another provider. The same
   number is also the ceiling on every provider together (above).

Pages (`alertKey`), once per condition until it clears:

| `alertKey` | Meaning | Action |
|---|---|---|
| `residential.pool_empty` | The pool is empty and the sub-user is below `keep_gb` | Check the auto top-up switch and its card in the IPRoyal dashboard |
| `residential.capped` | The month's orders reached `monthly_cap_gb` | Raise the cap: `PUT /internal/admin/config/residential.monthly_cap_gb {"value":200}`, or wait for the month. Until then IPRoyal sessions are refused once the sub-user is empty |
| `residential.failing` | Three passes in a row failed (token revoked, API down) | `journalctl -u platinum-control-plane \| grep residential-refill` |

```bash
# The pool and every sub-user, read-only:
curl -s -H "Authorization: Bearer $IPROYAL_API_TOKEN" https://resi-api.iproyal.com/v1/me
curl -s -H "Authorization: Bearer $IPROYAL_API_TOKEN" "https://resi-api.iproyal.com/v1/residential-subusers?per_page=50"
```

## 6d. Restricted CDP after a deploy

A restricted browser's guest runs the CDP filter and managed policy its create wrote, and its CDP
proxy keeps the filter it loaded for its life. When a deploy raises the filter generation
(`apps/api/src/browsers/guest/cdp-filter.cjs` `GENERATION`), browsers created before it still run
the older rules until each is brought up to date: the next CDP URL, live link or resume does that
in place (`browsers/service.ts keepRestrictedCurrent`), and a stale browser is never woken by a
connection (`browsers/restrictedGate.ts wakeRefused`). CDP URLs and live links minted before the
deploy (up to 24 hours) would still reach the older guest. So, once such a deploy is done, in each
region, run the sweep below.

Only after `deploy-cp` is green on EVERY control-plane node of the region: a node still on the
older code mints a CDP URL without the check and exposes the port again, undoing the sweep for that
browser. Run it again if a node was rolled after it.

```bash
# Count first: restricted browsers not recorded at this generation, running and not.
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" "$PT_API_URL/internal/admin/browsers/restricted-revoke-stale"
# Then act: their CDP ports are unexposed (every earlier URL and live link stops working; nothing
# is resumed or billed), and running ones restart their CDP proxy, so open WebSockets drop.
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" "$PT_API_URL/internal/admin/browsers/restricted-revoke-stale?dry_run=false"
```

The answer counts `stale`, `running`, `not_running`, `revoked`, `proxies_restarted` and
`proxies_upgrading` (an upgrade held that guest's lock, and restarts its proxy itself), and lists
any that `failed`. Run it again until `failed` is empty. Owners get their browsers back with a new
CDP URL or a resume, which upgrades them first. An upgrade that fails answers 503 (ask for the CDP
URL again); three failures within an hour answer `409 browser_cdp_restrict_stale`, and the
browser has to be recreated. An upgrade that waited too long for another one's lock, or whose exec
never answered, is not counted.

**Generation 5 (#4281, 2026-12-07).** The restricted policy stops filling saved passwords, addresses
and cards into pages (`PasswordManagerBlocklist`), and blocks the File System Access API. Every
restricted browser created before it moves to generation 5 once:

- **Running:** at its next CDP URL, live link or resume, or at the sweep. Its Chromium restarts
  once, so its open tabs close and its CDP connections drop. The client connects again with the new
  URL.
- **Paused:** it is never woken by a connection while stale. Its owner resumes it explicitly
  (`POST /v1/browsers/{id}/resume`, which upgrades it), then asks for a CDP URL. A `cdp-url` for it
  answers 409 `browser_not_running` until then.
- **Active hand-offs:** roll it, and run the sweep, outside them. The restart takes the page the
  person is on, and the hand-off's links stop working with the sweep.

Then run the sweep above in each region (dry run first).

**Sealed browsers with full CDP (#4282).** A browser that holds a sealed profile's state but whose
CDP is not restricted gets no new CDP URL, live link or resume. `POST
/internal/admin/browsers/sealed-full-cdp-revoke` (a dry run unless `?dry_run=false`) cuts off the
URLs of the ones still live and restarts a running one's CDP proxy. Production had none on
2026-12-07.

---

## 7. What to read when

- "How does feature X actually work end-to-end?" → `research/spawn-flow.md` (kortix path traced live).
- "What's broken in prod right now?" → look at `/metrics` then `journalctl -u platinum-control-plane`.
- "What state can a sandbox be in?" → §2 above.
- "What's tunable?" → §4 above.
- "How do I add/remove a host?" → §5 above.
- "How do I ship new code without dropping users (blue-green, rolling, rollback)?" → `UPGRADE.md`.

If a file you need isn't here, it isn't load-bearing. Read the code.

### Fixed-class request reliability diagnostics (KRTX-6310)

`flags.reliability_metrics` is **off by default**. An existing operator can enable
it with `PUT /internal/admin/config/flags.reliability_metrics {"value":true}`;
`{"value":false}` stops collection and hides retained samples on the next
config refresh. This is deployment-wide, not a per-customer flag. Do not enable
it on Production as part of a development task.

The existing admin-only `/metrics` publishes process-local counters and bucketed
seconds, with fixed classes only (no SQL, raw error, token, sandbox/customer id,
URL, path or content):

- `platinum_request_db_phase_seconds{pool,phase,outcome}`: `request` or
  `overflow`, `driver_wait` (lazy execution requested → connection assigned) and
  `assigned_round_trip` (assignment → settlement), `ok` or `error`. The first
  includes pool queue, connection establishment and warm-up. The second includes
  pipelining behind earlier statements, Describe round trips, transport, server
  execution and server waits. **Neither is pure server SQL execution**:
  `platinum_request_db_server_execution_available 0` says it is unavailable,
  not zero. Each driver Query is one observation, including any internal prepared-plan
  retry; application retry/hedge proxies create separate Queries and observations; transactions,
  savepoints and reserved statements use the same hooks, not an extra reserve
  or query. Cursor iterators are not measured (they replace their resolvers).
- `platinum_revocation_lookup_seconds{outcome}`: `ok`, `error` or `deadline`
  at the existing 2 second bound. Concurrent reads of one token count once;
  completed answers are never cached. `ok` includes a revoked answer.
- `platinum_preview_revocation_requests_total{verdict}` counts requests at the
  guard: `public`, `unverified`, `bad_token`, `allowed`, `revoked`, `error`,
  `deadline`. Error and deadline still answer 503 before guest forwarding;
  revoked still answers 404. Count requests separately from coalesced reads.

Scrape every CP process and sum counters; a scrape of one load-balanced node is
not a fleet total. Histograms are cumulative since process start and reset on
exit. Disabled and pre-instrumentation windows are **unknown**, never zero.
No sampling, new timer, statement replay, pool/timeout/admission change, or
per-query log/export is added. Off: one hook boolean read and no observer/clock
allocation. Already-running observations are dropped on switch-off.

Visibility boundary: ordinary operational logs remain in the systemd journals;
`PT_SENTRY_DSN` sends explicit errors to the Sentry-compatible Better Stack
backend, not every metric/journal line. `PT_TELEMETRY_WRITE_URL` spools tenant
`app_*` telemetry to its ClickHouse store; it is not a shared operations sink.
The authorized Better Stack inventory checked for this investigation has five
Kortix API/canary sources and **no Platinum Production source**, so these
Platinum measurements cannot be queried there, nor recovered historically.
The smallest existing-pipeline fix is an operator's sanitized read-only ops
view if a collector already retains these series; otherwise allowlist only the
new fixed-class series from an existing admin-authorized scrape into shared ops
storage. Do not grant the whole `/metrics` response (other sections contain IP,
fleet and billing data), forward raw journals, create a second telemetry stack,
or confuse tenant app telemetry with operator diagnostics. Collection/access
setup is not part of this change.

### Expose and volume-attach stages (KRTX-6310, step 2)

The same default-off `flags.reliability_metrics` adds
`platinum_operation_stage_seconds{operation,stage,outcome}`. Operations are only
`expose` (`POST /v1/sandboxes/:id/expose`) and `volume_attach`
(`POST /v1/sandboxes/:id/volumes/:mount`); no id or mount path is retained.

- `api_total`: first Hono middleware entry to response, including auth/gates,
  for accepted and refused requests. Bun exposes no pre-dispatch arrival
  timestamp, so **API scheduler/ingress queue is unavailable**, not zero.
- `db_driver_wait` / `db_assigned_round_trip`: actual request-pool Query hooks
  from step 1 scoped to the operation, including transaction work; no inferred
  SQL server duration. Internal driver retries stay within their logical Query.
- `storage_gateway_round_trip`: each actual volume gateway fetch to response
  headers, including TLS/transport and host storage handling. JSON/body decode,
  streaming completion and the host's internal S3/disk times are **not measured**.
  Existing connect-refusal retries stay unchanged and count their actual attempts.
- `host_command_wait`: the actual existing `waitForCommand` invocation until
  terminal row/event, error or unchanged deadline. Includes DB rereads, poll
  backstop and command pickup/execution, NOT pure host execution or queue time.

These are overlapping histograms, **not an additive request decomposition**;
concurrent DB work and host-command polling must not be summed into API total.
Storage is emitted only if a gateway RPC actually runs; a head-only block-volume
attach can make no storage call. HTTP expose has no storage/host-command stage.
`platinum_operation_stage_available` explicitly marks API queue, pure host and
storage server execution, and expose's non-existent storage/host stages as 0
(unavailable). Absence of a sample is never a measured zero-duration stage.
No new queue, scheduling, retry, deadline, request header or response behavior.
Same process-local scrape, privacy, disable and visibility boundaries as step 1.
