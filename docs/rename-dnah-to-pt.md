# Rename `dnah` / `daytonah` → `pt` (staged migration)

966 occurrences (796 `dnah` + 170 `daytonah`). Almost all are **live runtime
coupling**: `/var/dnah/data/{templates,vms,cas,snapshots,builds,volumes}`,
`/etc/dnah/{host,tls,postgres,edge}`, the `daytonah` Linux user,
`/var/lib/daytonah/host-{id,api-key}`, the `dnah-br0` bridge, `dnah-ka`, and
`dnah-clo-*` TAP devices. A big-bang `sed` would brick the fleet — these paths
are baked into the running host-agent, invm-agent, and every template/VM on disk.

**The unlock:** we already have **seamless host drain** (cold-migrate stopped
sandboxes off + ephemeral auto-stop empties the rest, 0 user impact). So the risky
part — moving on-disk paths and the system user — is done by **draining a host
empty and reprovisioning it with the new names, one host at a time**, exactly like
a version update. No symlink hacks, no live `usermod`, no touching a running VM.

## Stages (each independently shippable)

**Stage 0 — new stuff is already `pt` (ongoing, zero risk).**
All new code/scripts/docs use `pt`. Already done for the deploy artifacts. Going
forward: centralize on-disk paths behind single constants (`DATA_ROOT`,
`ETC_ROOT`, `SVC_USER`) so the on-disk flip in Stage 2 is a one-line change, not a
scatter-edit. Verify with: nothing outside those constants hardcodes `/var/dnah`
or `/etc/dnah`.

**Stage 1 — operator-facing labels (low risk, no host changes).**
Cosmetic identifiers with no on-disk coupling:
- SSH aliases `dnah-h1/h2`, `dnah-cp` → `pt-h1/h2`, `pt-cp` in repo scripts +
  operator `~/.ssh/config`.
- GH Actions vars `HOST_DNAH_H1/H2/WAW3` → `HOST_H1/H2/WAW3` (rename in repo +
  `gh variable set`), `deploy-hosts.yml`/`deploy-hosts.sh` updated together.
Ship as one PR; no fleet impact (these are just labels resolved to IPs).

**Stage 2 — on-disk paths + system user (per-host, maintenance via drain).**
Make the bootstrap installer (`infra/scripts/host-install.sh`) write the new
layout: `/var/pt/data`, `/etc/pt`, `/var/lib/pt`, user `pt`, bridge `pt-br0`,
`pt-ka`, `pt-clo-*`. Then for **each host, one at a time**:
1. `POST /v1/admin/hosts/:id/drain` → host empties (stopped sandboxes cold-migrate
   off, running ones auto-stop; auto-resume elsewhere — invisible to users).
2. Reprovision the drained host with the new installer (fresh `/var/pt`, `pt` user).
3. Un-drain → host rejoins ready; templates re-bake under the new paths.
Repeat h1 → h2 → waw-3. The fleet keeps serving the whole time (other hosts carry
load). This is the same evac flow we already proved for reboots.

**Stage 3 — sweep the tail.**
Comments, docs, `reports/`, `research/` references flipped to `pt` only AFTER the
runtime actually uses `pt` (so docs never describe a system that doesn't exist).
Final check: `grep -rIi 'dnah\|daytonah' --exclude-dir=node_modules .` → 0.

## Cost / honest take
Stages 0–1 are cheap and safe — do them anytime. Stage 2 is the real work: 3 host
reprovisions behind drains (~an hour each, 0 downtime) + a template re-bake. It's
**cosmetic** — the paths are internal and invisible to users — so it's worth doing
opportunistically (fold into the next host reprovision/version roll) rather than as
a dedicated risky campaign. New code already stops the bleed.
