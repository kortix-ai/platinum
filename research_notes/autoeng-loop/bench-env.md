# Bench env parity for giga (2026-10-16)

Goal: the bench lane (CP 78.232.61.137 + twin 195.154.103.247) runs every giga check the
way Dev and prod do, so the giga gate inside every twin rating is not blind.

Evidence: the release-main3 rating's baseline arm
(`/var/lib/bench-suite/giga-release-main3-ff97bc2-A.jsonl`): 116 pass, 61 fail, 1 error,
14 skip. 47 of those checks passed on Dev, so they were failing for environment reasons.
Results after the fixes are in `/var/lib/giga/benchenv-after.jsonl` and
`/var/lib/giga/benchenv.log`.

## Root causes

| # | Symptom on bench | Cause |
|---|---|---|
| 1 | Every preview URL answered `ok`: network.*, flow.*, journey expose, Daytona preview, private preview "no token → 200" | The CP had no `PT_SBX_DOMAIN`, so preview URLs fell back to `http://<port>-<id>.127.0.0.1.nip.io/`. That resolves to the bench CP itself, where a giga webhook receiver on :80 answered `ok`. Prod: `*.<region>.sbx.platinum.dev` → Caddy on the CP (TLS) → Bun :3000 sandboxProxy → host edge :80 → guest. |
| 2 | template.deep.*, volume.deep.*: `region 'bench' is not enabled for this organization` | `PT_REGION=bench`, but Dev and prod run `PT_REGION=eu-west`, and every bench host, template and sandbox row is region `eu-west`. Builds with no region landed in `bench`, which is neither the home region nor a public region. It also meant the global leader was never elected (webhook retry loop, boundary sentinel, cache-node watch never ran). |
| 3 | volume.deep.*: "volumes are not enabled", then "no volume-capable host", then "volume gateway grants are not configured" | `flags.volumes_enabled` was off, with no `volV1` override. The twin had no `/usr/local/bin/pt-volfs`, so it advertised `vol_v=0` (prod hosts get it from deploy-hosts.sh). The CP had no `PT_CACHE_GRANT_PRIVATE_KEY`/`_ACTIVE_KID` (prod has both). |
| 4 | /v1/me lacks userId; audit/billing/secrets/invite 403 | The bench key (`/root/bench-api-key`, "bench-harness") is an org key with no user. The Dev and prod giga keys are user-owned owner keys. |
| 5 | isolation.*: skip "no second-org key" | Bench had no second org. |
| 6 | webhooks.*: "webhook target resolves to a blocked internal address" | Receivers bind 80/443, which other giga runs held, so the check fell back to a sandbox receiver whose URL was `127.0.0.1.nip.io` (see #1). |
| 7 | Receivers unreachable on other ports | CP hardening (`/etc/nftables.conf`) admits only 22/80/443/3000/8080. |

## Changes (what / rollback)

1. **nftables:** TCP 18080-18089 accepted inbound (giga webhook receivers), live and in
   `/etc/nftables.conf` line 39. Rollback: `/etc/nftables.conf.bak-giga-20261016`, or delete
   the live rule with comment `giga-webhook-receivers`.
2. **Receivers:** bench and dev `meta.webhook_receiver.ports` = 18080..18089 (one port per
   concurrent run), in live `/opt/giga/targets.json` and committed
   `verify/giga/deploy/targets.json`. Backups: `/opt/giga/targets.json.bak-benchenv` and
   `.bak-benchenv2`.
3. **Caddy 2.6.2** (apt) on the bench CP serves `*.eu-west.78.232.61.137.sslip.io` and
   `*.78.232.61.137.sslip.io`.
   - **TLS:** `tls internal`, with the same `proxy_to_bun` settings as prod's `infra/caddy/Caddyfile`.
   - **Trust:** the bench CP trusts Caddy's local root system-wide
     (`/usr/local/share/ca-certificates/bench-caddy-local.crt`), so giga verifies TLS like a
     prod client.
   - **Plain HTTP:** also served on :80, for URLs minted during the HTTP phase.
   - **Files:** `/etc/caddy/Caddyfile` (repo copy: `verify/giga/deploy/bench-Caddyfile`);
     HTTP-only version at `/etc/caddy/Caddyfile.http`; package default at
     `/etc/caddy/Caddyfile.pkg-default`.
   - **Rollback:** `systemctl disable --now caddy`, then remove the CA file and run
     `update-ca-certificates --fresh`.
4. **CP env** (`/etc/platinum/control-plane.env`, backup `.bak-benchenv`):
   - set `PT_SBX_DOMAIN=78.232.61.137.sslip.io`;
   - changed `PT_REGION` from bench to eu-west;
   - added `PT_CACHE_GRANT_ACTIVE_KID=bench1` and `PT_CACHE_GRANT_PRIVATE_KEY` (a fresh
     bench-only Ed25519 seed generated on the box; not prod material).

   Each change took one `platinum-bench-cp` restart under the twin lock, between ratings.
   Rollback: restore `.bak-benchenv` and restart.
   - **Tried and reverted:** `PT_HOME_REGION=bench`. It made every create 403 ("region
     'eu-west' is not enabled"), because the twin's datacenter maps to eu-west. That window
     ran 18:01–18:03 UTC with no rating on the twin.
5. **pt-volfs on the twin:** built from gh/prod `hosts/host-agent/cmd/pt-volfs` in
   debian:trixie (libext2fs 1.47.2, static, "pt-volfs 2"), the same recipe as
   `infra/build-host-binaries.sh`. Installed at `/usr/local/bin/pt-volfs`, then the host-agent
   was restarted, giving `vol_v=6`. Ubuntu 24.04's libext2fs 1.47.0 cannot link it
   (`ext2fs_set_dtime`). Rollback: remove the binary and restart the agent.
6. **Volumes:** `flags.volumes_enabled=true` via `PUT /internal/admin/config`; `volV1=true` for
   both giga orgs via `PATCH /internal/admin/org-overrides/:org`. Org B also got
   `tier=enterprise`, sandboxes 50, templates 10, inflight 20, because the kortix-twin
   template needs 4 vCPU and the default plan allows 2. Org A was briefly given caps; they
   were reverted, leaving only `tier=enterprise` and `volV1`.
7. **Identities:** `/usr/local/sbin/bench-giga-identities` (copy at
   `verify/giga/deploy/bench-giga-identities.py`) created:
   - user `giga-a@bench.invalid`, owner of the bench org `org_01M4V3HB6DPWGGAQ5VY7W89R5E`,
     key at `/etc/giga/bench-user.key`;
   - org B "giga-iso-b" `org_01M52SGCNX325W99A373ZMS6FG`, owner `giga-b@bench.invalid`, key at
     `/etc/giga/bench-orgb.key`.

   Keys are mode 600, expire in 90 days, and were never printed. Bench target: `key_file` →
   bench-user.key, `meta.other_key_file` → bench-orgb.key. Rollback: set `revoked_at` on both
   keys and point `key_file` back to `/root/bench-api-key`. The suite and `rate.py` still use
   `/root/bench-api-key`; they are unchanged.

8. **Bun:** the bench CP ran Bun 1.4.3; prod and Dev pin 1.4.2 (`deploy-cp.yml`). Bench now
   runs `/opt/bun-1.4.2/bun` through the drop-in
   `/etc/systemd/system/platinum-bench-cp.service.d/bun-pin.conf`. `/usr/local/bin/bun` 1.4.3
   is left untouched. Rollback: remove the drop-in, then `daemon-reload` and restart.

## Results

Before: 47 checks that pass on Dev failed or skipped on bench. After, everything passes
except four, each with a cause that is not the bench env:

| Check | Verdict |
|---|---|
| `pty.terminal_websocket` | A real CP race. Keystrokes sent right after the 101 by a client under 1 ms from the CP are dropped; a client 36 ms away gets 3 of 3. Bun, host-agent build, template and latency were all ruled out. See giga-findings.md. |
| `secrets.binding_injects_on_egress` | A real finding on images without `/usr/lib/ssl/cert.pem` (kortix-twin): `/exec` lacks the trust variables, and the CA is not in the hashed capath. See giga-findings.md. |
| `volume.deep.single_write_cap_413` | The real bug that #1624 fixes. #1624 is on main, but not on the bench CP or prod. |
| `auth.identity_and_org_reads` | The check is too strict: it rejects `cap: null` for an unlimited enterprise org, which the API documents as correct. |

## Incidents during the change

- **giga-devwatch restarted (16:34):** the `apt-get install caddy` triggered needrestart,
  which restarted `giga-devwatch.service`, so the cfe247d7c Dev run started over. Later apt
  runs use `NEEDRESTART_SUSPEND=1`.
- **Creates refused for about 2 minutes (18:01–18:03):** `PT_HOME_REGION=bench` 403'd every
  create on bench. It was reverted under the twin lock, with no rating running.
- **release-main3 B arm:** its giga ran after `flags.volumes_enabled` and the receiver ports
  had changed (Caddy was stopped, the CP env unchanged). The gate only charges an A-pass →
  B-fail, and the affected checks did not pass on A, so the verdict is unaffected.

## Known remaining deviations

- **CP code:** the bench CP runs `/opt/platinum` ≈ main of 2026-10-15 00:40 (#1574). Prod CP
  is a35360a0 (train 1+2). Ratings swap only host-agent/guest, so both arms share this CP. It
  does not cause false gate results; it only means CP-side fixes merged after 10-15 are not
  on bench. Those checks fail on bench exactly as on prod today: #1618, #1620, #1622, #1623,
  #1624, #1626.
- **TLS issuer:** a local CA instead of Let's Encrypt. The handshake cost is now included, as
  on prod.
- **Capacity:** one 8-CPU twin host with 4-vCPU minimum boxes. Parallel gate runs can hit
  503 "no capacity".

## Twin cgroup slices missing (found and fixed 2026-10-16 18:59 UTC, giga-press)

- **Gap:** the twin was bootstrapped with `install.sh` and never ran `deploy-hosts.sh`. That script is what installs `infra/systemd/pt-vms.slice` and `pt-builds.slice` into `/etc/systemd/system/` on prod (`deploy-hosts.sh:256`). So the twin's `pt-vms.slice` was an implicit transient slice with **no limits**:
  - `MemoryMax=infinity`, no MemoryHigh, default CPU/IO weight;
  - prod: `MemoryHigh=80%`, `MemoryMax=90%`, `CPUWeight=10000`, `IOWeight=1000`, `TasksMax=65536`;
  - `pt-builds.slice`: `CPUWeight=50`, `CPUQuota=2400%`, `IOWeight=10`.
- **Why it matters:**
  - Every twin result that depends on contention ran without prod's cgroup protection: noisy neighbour, builds vs VMs, the release ratings' contended scenarios.
  - With `overcommit.ram_alloc_ratio=1.3` (same as prod), guests touching their RAM had no cgroup backstop, only the host OOM killer.
- **Fix:** installed both unit files from `gh/prod` (byte-identical to prod `.121`) and ran `daemon-reload`, under the twin lock (`twin-run giga-press-slices`). It applied live to the 2 running VMs with no restart. The twin now shows `MemoryHigh=53360803840` / `MemoryMax=60030902272`, i.e. 80% / 90% of 63.6 GB.
- **Rollback:** `sudo rm /etc/systemd/system/pt-{vms,builds}.slice && sudo systemctl daemon-reload` (no prior file existed, so no `.bak-giga`).

## Load Lab API (2026-10-17)

- **Service:** `giga-loadlab.service` runs `python3 /opt/giga/loadlab.py --port 8090`. The unit file is in `verify/giga/deploy/` and is installed to `/etc/systemd/system/`. Each run is its own transient unit, `giga-loadlab-<id>` (started with systemd-run, `KillSignal=SIGINT`, `TimeoutStopSec=120`, `RuntimeMaxSec` set per spec).
- **Token:** `/etc/giga/loadlab.token`, mode 600, never printed. The bench CP's own curl config holding the header is `/root/.ll-curl`, also mode 600.
- **Runs:** stored under `/var/lib/giga/loadlab/<id>/`; the audit log is `/var/lib/giga/loadlab/audit.jsonl`; reusable baselines are in `/var/lib/giga/loadlab/baselines/<target>.json`.
- **Firewall:** TCP 8090 is accepted only from the prod hosts' public IPv4s: 51.158.248.121/.122/.124/.125/.126 and 45.81.254.124. The panel runs as a prod sandbox and egresses through them, which was verified with `ss`: the panel's connections arrive from .126.
  - **Live rule:** comment `giga-loadlab-api` in `inet platinum_filter input`.
  - **Persistent rule:** `/etc/nftables.conf` line 40.
  - **Checked:** a laptop gets a timeout; prod host .126 gets 200 on `/health`.
- **Rollback:**
  1. `systemctl disable --now giga-loadlab`;
  2. `nft delete rule inet platinum_filter input handle $(nft -a list chain inet platinum_filter input | awk '/giga-loadlab-api/{print $NF}')`;
  3. restore `/etc/nftables.conf.bak-loadlab-20261017`.
- **giga-sync.sh** now restarts `giga-loadlab` after each sync. Runs keep going, because they are separate units.

## Bench CP moved to gh/prod 62b3e0c7e288 (2026-10-18 13:49 UTC, checks triage)

- **Why:** the bench CP had run `/opt/platinum` ≈ main of 10-15 (stamp `git:9082a45e0ba0`) while prod moved to `62b3e0c`. 18 bench giga failures were CP fixes that prod already had: #1618, #1620, #1622–#1626, #1634, #1639, #1648 and #1680. That breaks the FIDELITY RULE.
- **How:** `/root/checks-cp-upgrade.sh /opt/platinum.stage-62b3e0c 62b3e0c7e288`, run under `twin-run` between ratings. In order:
  1. backups: code `/opt/platinum.bak-20261018T134857Z`, env `control-plane.env.bak-upgrade-20261018T134857Z`, DB `/root/db-pre-upgrade-20261018T134857Z.dump`;
  2. rsync of a `git archive gh/prod` (no .git, node_modules, /dist or .env);
  3. `bun install --frozen-lockfile --force`;
  4. `infra/migrate.sh` (drizzle was already up to date) plus the four 2026-10-15/16 hand migrations;
  5. `PT_SOURCE_VERSION=git:62b3e0c7e288`;
  6. a bench-only random `PT_COMPAT_TOKEN_SECRET`, as on Dev (#1627);
  7. a restart, then a create/exec/delete smoke test.
- **Result:** healthy 2 s after the restart, with no error lines in the journal.
- **Rollback:** `/root/checks-cp-rollback.sh 20261018T134857Z`. DB migrations are expand-only and stay.
- **Not moved:** the twin's host-agent (`host-agent.orig`), its edge proxy and the kortix-twin template are the ratings' arm-A baseline, so they stay as they were. `/opt/platinum/dist` still holds the 10-14 binaries, so `/install/source.tar.gz` would 503 for a new host until they are rebuilt with the new stamp.
- **Suite:** absolute create and resume numbers in `bench-suite` can step at 13:49 UTC on 10-18. Re-baseline before reading a regression across that line.
- **giga after the move (run `20261018T134916-4f55f4`):** 207 pass / 10 fail / 35 skip, up from 184 / 30 / 35. 18 checks were fixed and `startkind.resume.local_under_host_load` produced a result for the first time.
