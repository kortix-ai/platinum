#!/usr/bin/env bash
# Roll the latest /opt/platinum/ + dist/{host,invm}-agent onto every host.
# Run from the operator's laptop AFTER `infra/deploy-bundle.sh` has updated
# the CP — this is the second half of a full code roll.
#
# Why this is separate from deploy-bundle.sh:
#   - deploy-bundle.sh syncs to the CP only.
#   - Anything the host runs locally — template-from-docker.sh,
#     /var/platinum/data/builds/invm-agent — needs a separate push.
#   - Without this, fixes like "/tmp tmpfs in pt-init" sit dormant on CP
#     while every template rebuild bakes the OLD wrapper.
#
# Why rsync from the operator's laptop (not from CP):
#   - The operator's ~/.ssh/config has aliases (`pt-h1`, `pt-h2`, …)
#     with the right IdentityFile per host. CP→host SSH isn't wired up.
#   - The CP also doesn't have the latest dirty bits an operator may want
#     to test before merging; rsync from their working tree is the canonical
#     "this is what's on prod" check.
#
# Usage:
#   infra/deploy-hosts.sh                    # the configured fleet (see below)
#   infra/deploy-hosts.sh host-a host-b      # explicit subset (ssh aliases verbatim)
#   PT_HOST_FLEET="host-a host-b" infra/deploy-hosts.sh   # override the fleet
#   PT_ROLL_PARALLEL=4 infra/deploy-hosts.sh h1 h2 h3 h4 h5   # opt-in: h1 alone (canary), then 4 at a time
#
# Fleet resolution (no-arg case), first match wins:
#   1. $PT_HOST_FLEET            — space-separated ssh aliases
#   2. infra/hosts.fleet         — one ssh alias per line (# comments / blanks ok)
#   3. the dev default below     — back-compat for the original 3-host domain
# Each entry must be an ssh alias your ~/.ssh/config can resolve (right host +
# IdentityFile). This used to grep ~/.ssh/config for ^pt-h[0-9]+, which
# SILENTLY SKIPPED any host without that naming (waw-3) — hence the explicit list.
#
# Idempotent. Re-running on an up-to-date host is a fast rsync no-op.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

# The protected-secret capability (secretsV) the agent being rolled advertises,
# read from the tree it is built from so the secret-carrier capability gate
# below cannot drift from the binary. It was a literal 2 until placeholder mode
# raised it to 3; a literal would have failed every host roll of the new agent
# with exit 21. Needed only when that gate runs.
SECRETS_WIRE_V=""
if [ "${PT_PROMOTE_SECRET_CARRIER:-0}" = "1" ]; then
  SECRETS_WIRE_V="$(sed -n 's/^const secretsWireVersion = \([0-9][0-9]*\)$/\1/p' hosts/host-agent/cmd/host-agent/secretlease.go 2>/dev/null || true)"
  if [ -z "$SECRETS_WIRE_V" ]; then
    echo "cannot read secretsWireVersion from hosts/host-agent/cmd/host-agent/secretlease.go" >&2
    exit 2
  fi
fi

log() { printf "\033[36m▶ %s\033[0m\n" "$*"; }
ok()  { printf "\033[32m✓ %s\033[0m\n" "$*"; }
warn(){ printf "\033[33m! %s\033[0m\n" "$*"; }

# Dev-domain default — overridden by $PT_HOST_FLEET or infra/hosts.fleet (see
# header). Kept only so the original 3-host domain still rolls with no config.
DEV_DEFAULT_FLEET=(pt-h1 pt-h2 waw-3)
FLEET_FILE="$REPO_ROOT/infra/hosts.fleet"
if [ "$#" -gt 0 ]; then
  HOSTS=("$@")                                   # explicit subset
elif [ -n "${PT_HOST_FLEET:-}" ]; then
  read -r -a HOSTS <<< "$PT_HOST_FLEET"          # env override
  log "fleet from \$PT_HOST_FLEET"
elif [ -f "$FLEET_FILE" ]; then
  HOSTS=()                                       # one alias per line (bash 3.2-safe)
  while IFS= read -r line; do
    line="${line%%#*}"; line="$(echo "$line" | xargs)"
    [ -n "$line" ] && HOSTS+=("$line")
  done < "$FLEET_FILE"
  log "fleet from $FLEET_FILE"
else
  HOSTS=("${DEV_DEFAULT_FLEET[@]}")
  warn "no \$PT_HOST_FLEET and no $FLEET_FILE — using the dev-domain default (${DEV_DEFAULT_FLEET[*]}). Create infra/hosts.fleet for prod."
fi
[ "${#HOSTS[@]}" -gt 0 ] || { echo "no hosts to roll (empty fleet)"; exit 1; }
log "rolling ${#HOSTS[@]} host(s): ${HOSTS[*]}"

# Retired volume stacks (JuiceFS, storage nodes, object-FUSE shared volumes)
# can leave units running on hosts rolled before their removal. Stopping them is
# never implicit: PT_LEGACY_VOLUME_CLEANUP=1 opts one roll into a best-effort,
# idempotent stop+disable of whatever of those units a host still has.
LEGACY_VOLUME_CLEANUP="${PT_LEGACY_VOLUME_CLEANUP:-0}"
case "$LEGACY_VOLUME_CLEANUP" in
  0|1) ;;
  *) echo "PT_LEGACY_VOLUME_CLEANUP must be 0 or 1"; exit 2 ;;
esac
[ "$LEGACY_VOLUME_CLEANUP" = 1 ] && log "legacy volume unit cleanup enabled for this roll"

# How many hosts roll at once. 1 (the default) is the one-host-at-a-time loop
# below, unchanged. N>1 (opt-in, 2..8) rolls the first host alone as a canary,
# then the rest N at a time (infra/scripts/roll-batches.sh). Anything else is
# refused before a host is touched.
ROLL_PARALLEL="${PT_ROLL_PARALLEL:-1}"
case "$ROLL_PARALLEL" in
  1|2|3|4|5|6|7|8) ;;
  *) echo "PT_ROLL_PARALLEL must be a whole number from 1 to 8 (got '$ROLL_PARALLEL'); nothing was rolled"; exit 2 ;;
esac

# Pre-flight: dist binaries must be the linux/amd64 ones that
# deploy-bundle.sh built. If they're missing or wrong-arch, refuse —
# shipping a Darwin binary to a Linux host is the kind of silent failure
# we want loud.
[ -x dist/host-agent ] && [ -x dist/invm-agent ] \
  || { echo "dist/{host,invm}-agent missing — run infra/deploy-bundle.sh first"; exit 2; }
file dist/host-agent | grep -q "ELF.*x86-64" \
  || { echo "dist/host-agent is not linux/amd64 — run infra/deploy-bundle.sh first"; exit 2; }

# ...and that it is the binary for the code we are ACTUALLY rolling.
#
# The two checks above verify the binary EXISTS and is the right architecture.
# Neither verifies it matches HEAD, and this script never rebuilds — it installs
# whatever deploy-bundle.sh last left in dist/. On 2026-08-10 that shipped a
# host-agent built at e19e6433 to all three prod hosts during a roll of
# 5b54f1b1, so the fix being rolled (#581) was simply not in the binary. The
# roll reported success on every host and the gate passed, because everything it
# checks WAS true — the agent restarted, recovery ran, VMs were intact. Only
# hosts.agent_version disagreed, and a stale-looking version is easy to dismiss
# as reporting lag. It was not: it was the only thing telling the truth.
#
# agentVersion is compiled in via -ldflags, so the binary can be asked directly.
# Only enforceable from a real checkout: without a HEAD there is nothing to
# compare against, and the deploy-hosts fixture tests run this script from a
# temp dir with a stub binary. Skip rather than invent a comparison.
if head_sha="$(git rev-parse --short=12 HEAD 2>/dev/null)"; then
want="git:${head_sha}"
[ -n "$(git status --porcelain 2>/dev/null | head -1)" ] && want="${want}-dirty"
got="$(strings dist/host-agent 2>/dev/null | grep -oE 'git:[0-9a-f]{12}(-dirty)?' | awk 'NR == 1 { first=$0 } END { if (length(first)) print first }')"
if [ "${PT_ALLOW_STALE_DIST:-0}" != 1 ] && [ "$got" != "$want" ]; then
  echo "dist/host-agent is STALE: built at ${got:-unknown}, rolling ${want}."
  echo "  Rebuild with: infra/build-host-binaries.sh"
  echo "  (this script does NOT rebuild; it installs whatever is in dist/)"
  exit 2
fi
echo "▶ dist/host-agent matches HEAD (${want})"
fi

# Roll one host at a time, HEALTH-GATED and ABORT-ON-FAILURE. The invariant a
# host-agent restart must preserve: it does NOT kill running VMs (KillMode=process
# + cloud-hypervisor in its own systemd-run scope) and the agent re-adopts them
# on boot (recoverRunningVMs). So after each restart we verify, from the host:
#   1. host-agent is active,
#   2. the live cloud-hypervisor process count did not collapse (a drop means the
#      restart killed VMs — systemd-run/KillMode misconfigured: STOP, don't roll on),
#   3. the agent logged "recovered N in-flight VMs" (re-adoption ran → exec/file
#      ops work again).
# Any host that fails the gate ABORTS the whole roll — we never proceed to the
# next host on a bad one (old behaviour warned and continued, spreading a broken
# build across the fleet).
abort() { warn "$*"; echo; echo "✗ ABORTING roll — fleet left partially rolled; investigate before continuing."; exit 1; }

# ── FLEET PROFILE GATE ─────────────────────────────────────────────────────
# node-7 (51.158.248.138) joined Production on 2026-11-04 with none of the
# host.env flags every other host runs with: guests booted with 4 KiB pages,
# no cmdline trims and the stock Ubuntu kernel (waitGuestReady 617 ms vs ~400),
# Cloud Hypervisor ran as root. As the emptiest host it took 35% of general
# creates, and four rolls (06:19-07:11) went through it without a word.
# Every host a roll touches must carry the fleet profile (the keys
# host-install.sh's fleet_default gives a new host), unless
# infra/fleet-profile-exceptions names that key for that host, with why.
# PT_FLEET_PROFILE_GATE=enforce (Production, from deploy-hosts.yml) refuses the
# host before anything is copied to it; warn (the default) prints the drift.
# The guest kernel is checked against infra/kernel/fleet-guest-vmlinux.sha12
# and only ever warned about. Only profile keys are read from the host: never
# a secret.
FLEET_PROFILE_GATE="${PT_FLEET_PROFILE_GATE:-warn}"
fleet_profile() {  # → KEY=value lines of host-install.sh's fleet_default
  local fn keys
  [ -r "$REPO_ROOT/infra/scripts/host-install.sh" ] || return 1
  fn=$(awk '/^fleet_default\(\) \{/{p=1} p{print} p&&/^}/{exit}' "$REPO_ROOT/infra/scripts/host-install.sh" 2>/dev/null)
  [ -n "$fn" ] || return 1
  keys=$(printf '%s\n' "$fn" | sed -n 's/^[[:space:]]*\(PT_[A-Z0-9_]*\)) .*/\1/p')
  [ -n "$keys" ] || return 1
  ( eval "$fn"; for k in $keys; do printf '%s=%s\n' "$k" "$(PT_FLEET_PROFILE=1 fleet_default "$k")"; done )
}
fleet_profile_gate() {  # $1=ssh destination → 0 roll it, 1 refuse it
  local h ip want keys got exc missing k kver kknown edge_gate
  h=$1; ip=${h##*@}
  want=$(fleet_profile) || { warn "$h: fleet profile gate: no fleet_default in infra/scripts/host-install.sh"; [ "$FLEET_PROFILE_GATE" = enforce ] && return 1; return 0; }
  keys=$(printf '%s\n' "$want" | cut -d= -f1 | paste -sd'|' -)
  got=$(ssh -o BatchMode=yes -o ConnectTimeout=20 "$h" "sudo -n grep -E '^($keys)=' /etc/platinum/host.env || true") || {
    warn "$h: fleet profile gate: could not read its host.env"; [ "$FLEET_PROFILE_GATE" = enforce ] && return 1; return 0; }
  exc=$(sed -e 's/#.*//' "$REPO_ROOT/infra/fleet-profile-exceptions" 2>/dev/null | awk -v ip="$ip" '$1 == ip { print $2 }' | tr ',' ' ')
  missing=""
  # The edge's peer gate lives in edge-proxy.env, not host.env. Off, anyone can
  # send a preview straight to this host and skip the CP's metering and
  # admission: node-7 and the fast host ran that way until 2026-11-06. Only this
  # one key is read from that file: the rest of it is secrets.
  edge_gate=$(ssh -o BatchMode=yes -o ConnectTimeout=20 "$h" "sudo -n sed -n 's/^EDGE_PEER_GATE=//p' /etc/platinum/edge-proxy.env | tail -1" || true)
  if [ "$edge_gate" != enforce ]; then
    case " $exc " in *" EDGE_PEER_GATE "*) ;; *) missing="$missing EDGE_PEER_GATE" ;; esac
  fi
  for k in $(printf '%s\n' "$want" | cut -d= -f1); do
    grep -q "^$k=" <<<"$got" && continue
    case " $exc " in *" $k "*) continue ;; esac
    missing="$missing $k"
  done
  kver=$(ssh -o BatchMode=yes -o ConnectTimeout=20 "$h" "sudo -n sha256sum /var/platinum/data/templates/_kernel/vmlinux 2>/dev/null | cut -c1-12" || true)
  kknown=$(sed -e 's/#.*//' "$REPO_ROOT/infra/kernel/fleet-guest-vmlinux.sha12" 2>/dev/null || true)
  if [ -n "$kver" ] && ! grep -qw "$kver" <<<"$kknown"; then
    warn "$h: guest vmlinux $kver is not a fleet build (infra/kernel/fleet-guest-vmlinux.sha12); swap it with infra/kernel/swap-guest-kernel.sh"
  fi
  if [ -z "$missing" ]; then
    if [ -n "$exc" ]; then echo "    fleet profile: $h carries every key but the ones infra/fleet-profile-exceptions excuses:$(printf ' %s' $exc)"
    else echo "    fleet profile: $h carries every key"; fi
    return 0
  fi
  warn "$h lacks fleet-profile keys:$missing"
  warn "  set them in its /etc/platinum/host.env (values: host-install.sh fleet_default; EDGE_PEER_GATE=enforce + EDGE_TRUSTED_PEERS go in edge-proxy.env), or name them in infra/fleet-profile-exceptions with the reason"
  [ "$FLEET_PROFILE_GATE" = enforce ] && return 1
  return 0
}
# ── end FLEET PROFILE GATE ─────────────────────────────────────────────────

# ── canary, then batches (PT_ROLL_PARALLEL=N>1, opt-in) ─────────────────────
# Each host is rolled by THIS script run again with that one host: the same
# fleet profile gate, rsync, drain, restart, health gate, version proof and
# soak as the loop below, in a process of its own, so concurrent hosts share no
# shell state. The child sees one host and takes the loop below. The first host
# rolls and soaks alone; the rest go N at a time, and a batch must pass on every
# host before the next starts. A failure exits 1 naming the host(s).
if [ "$ROLL_PARALLEL" -gt 1 ] && [ "${#HOSTS[@]}" -gt 1 ]; then
  # shellcheck source=infra/scripts/roll-batches.sh
  . "$REPO_ROOT/infra/scripts/roll-batches.sh"
  roll_canary_then_batches "$ROLL_PARALLEL" "$REPO_ROOT/infra/$(basename "$0")" "${HOSTS[@]}"
  ok "deploy-hosts.sh complete — all hosts rolled and passed the health gate"
  exit 0
fi

for H in "${HOSTS[@]}"; do
  echo "▶▶ $H"
  fleet_profile_gate "$H" || abort "$H refused by the fleet profile gate (PT_FLEET_PROFILE_GATE=$FLEET_PROFILE_GATE): it lacks fleet-profile keys"
  rsync -aqz --delete \
    --exclude '.git/' \
    --exclude 'node_modules/' \
    --exclude 'apps/web/.next/' \
    --exclude '*.log' \
    --exclude 'reports/' \
    --exclude 'verify/' \
    "$REPO_ROOT/" "$H:/tmp/pt-staging/" \
    || abort "$H rsync FAILED"
  # Keepalives are load-bearing, not hygiene. This one SSH session stays open
  # across the WHOLE roll, including the drain that waits up to 300s for
  # archives/backups/builds to finish — 300s of total silence on the channel.
  # On 2026-08-09 pt-host-ams-2's session dropped ~100s into that wait and the
  # roll reported "failed health gate (ssh/gate exit non-zero)" for a host that
  # was completely healthy: the agent had rolled fine (agent_version confirmed
  # it) and 18 VMs were intact. A false abort is expensive twice — it leaves the
  # fleet HALF-ROLLED needing a human, and it teaches the operator that the gate
  # lies, which is how a real failure gets waved through later.
  ssh -o ServerAliveInterval=15 -o ServerAliveCountMax=40 -o TCPKeepAlive=yes "$H" "
    set -e
    cas_codec='${PT_CAS_CODEC:-zstd}'
    live_resize='${PT_LIVE_RESIZE_MODE:-off}'
    live_resize_cpu='${PT_LIVE_RESIZE_MAX_CPU:-}'
    live_resize_ram='${PT_LIVE_RESIZE_MAX_RAM_MB:-}'
    free_page_reporting='${PT_GUEST_FREE_PAGE_REPORTING:-off}'
    legacy_volume_cleanup='$LEGACY_VOLUME_CLEANUP'
    host_tuning_addr='${H##*@}'
    expected_agent='${want:-}'
    expected_cp='${PT_EXPECT_CONTROL_PLANE_URL:-}'
    if [ -n \"\$expected_cp\" ]; then
      actual_cp=\$(sudo sed -n 's/^CONTROL_PLANE_URL=//p' /etc/platinum/host.env 2>/dev/null | tail -1)
      expected_cp=\${expected_cp%/}
      actual_cp=\${actual_cp%/}
      if [ \"\$actual_cp\" != \"\$expected_cp\" ]; then
        echo \"    GATE FAIL: host control-plane mismatch (expected \$expected_cp, found \${actual_cp:-missing})\"; exit 23
      fi
      echo \"    host control-plane gate: \$actual_cp\"
    fi
    # The host's inbound fence: :18048 (vsock-rpc) only from the control plane,
    # new connections dropped. host-install.sh writes it once and nothing
    # re-asserts it; a Development host had lost it on 2026-11-16 and served
    # :18048 to the internet. Checked before anything changes, from staging, so a
    # host that fails is left exactly as it was.
    # Captured, not piped: this shell has no pipefail, so a pipe into sed would
    # take sed's status and the gate could never fail.
    if ! fw_out=\$(sudo bash /tmp/pt-staging/infra/scripts/verify-host-input-firewall.sh 2>&1); then
      echo \"    \$fw_out\"
      echo \"    GATE FAIL: host inbound firewall (re-apply infra/scripts/setup-vsock-rpc.sh)\"; exit 33
    fi
    echo \"    \$fw_out\"
    # Every NIC the host's netplan addresses is matched by MAC, not by its kernel
    # name: a renamed NIC (provider migration, firmware, kernel naming) would come
    # back unconfigured on the next boot. prod us-east 2026-11-19: the CP's
    # private NIC came back as ens4 instead of ens8 and the region could place
    # nothing for three hours. Read-only (renders into a scratch root), before
    # anything changes.
    if ! nic_out=\$(sudo bash /tmp/pt-staging/infra/scripts/verify-nic-pinned.sh 2>&1); then
      echo \"    \$nic_out\"
      echo \"    GATE FAIL: a NIC is matched by kernel name (pin it by MAC: see the message above)\"; exit 34
    fi
    echo \"    \$nic_out\"
    # Install the Bun the synced apps require BEFORE the synced source lands in
    # /opt/platinum. Every gate below can exit the roll; anything that restarts
    # the edge afterwards (reboot, restart-edge-proxy.sh, a crash) must find a
    # runtime that matches the source on disk. Run from staging so a failed
    # install leaves /opt/platinum untouched. Idempotent.
    sudo bash /tmp/pt-staging/infra/scripts/install-host-bun.sh
    sudo rsync -aq \
      --filter='protect node_modules' \
      --filter='protect dist' \
      /tmp/pt-staging/ /opt/platinum/
    # CAS chunk codec. Written explicitly on every roll so the value can never
    # be ambient: codec.go treats anything it does not recognise as raw, so an
    # absent or misspelled key is a silent no-op rather than a visible error.
    # Default is zstd; every reader decodes both formats. PT_CAS_CODEC=raw
    # (the lane's GitHub variable) turns new uploads back to uncompressed.
    sudo /opt/platinum/infra/scripts/apply-host-cas-env.sh \"\$cas_codec\" /etc/platinum/host.env
    codec_now=\$(sudo sed -n 's/^PT_CAS_COMPRESS=//p' /etc/platinum/host.env | tail -1)
    mode=\$(sudo stat -c '%a' /etc/platinum/host.env)
    [ \"\$codec_now\" = \"\$cas_codec\" ] && [ \"\$mode\" = 600 ] || {
      echo \"    GATE FAIL: PT_CAS_COMPRESS is '\$codec_now', wanted '\$cas_codec'\"; exit 29;
    }
    echo \"    CAS codec gate: PT_CAS_COMPRESS=\$codec_now; host.env mode 0600\"
    # Live CPU/memory resize headroom for new cold boots (live_resize.go).
    # Written explicitly on every roll from the lane's variables (default off),
    # so no hand edit drifts and a roll never leaves it ambient. Running VMs
    # keep the shape they booted with; the agent restart below keeps them.
    sudo /opt/platinum/infra/scripts/apply-host-live-resize-env.sh \"\$live_resize\" \"\$live_resize_cpu\" \"\$live_resize_ram\" \"\$free_page_reporting\" /etc/platinum/host.env
    lr_now=\$(sudo sed -n 's/^PT_LIVE_RESIZE=//p' /etc/platinum/host.env | tail -1)
    [ \"\$lr_now\" = \"\$live_resize\" ] || {
      echo \"    GATE FAIL: PT_LIVE_RESIZE is '\$lr_now', wanted '\$live_resize'\"; exit 37;
    }
    echo \"    live resize gate: PT_LIVE_RESIZE=\$lr_now\${live_resize_cpu:+ max_cpu=\$live_resize_cpu}\${live_resize_ram:+ max_ram_mb=\$live_resize_ram} free_page_reporting=\$free_page_reporting\"
    # Per-host tuning: this host's rows of infra/host-tuning.tsv (reviewed, checked
    # in), keyed by the address this roll reached it at. Written on every roll and
    # read back by the script; a host the file does not name is left as it is.
    # Before the CPU governor pin below (PT_CPU_GOVERNOR) and the agent restart,
    # which is what makes the env keys live. An invalid file or a key that did not
    # land stops the roll here, before anything restarts.
    if ! tuning_out=\$(sudo /opt/platinum/infra/scripts/apply-host-tuning.sh \"\$host_tuning_addr\" /opt/platinum/infra/host-tuning.tsv /etc/platinum/host.env 2>&1); then
      printf '%s\n' \"\$tuning_out\" | sed 's/^/    /'
      echo \"    GATE FAIL: host tuning did not apply (infra/host-tuning.tsv, see above)\"; exit 40
    fi
    printf '%s\n' \"\$tuning_out\" | sed 's/^/    /'
    # A refused guest token is the safe direction (guests keep their mitigations),
    # but not what the file asked for: say so where the run summary shows it.
    case \"\$tuning_out\" in *REFUSED*) echo \"::warning::host tuning on \$host_tuning_addr: guest cmdline tokens REFUSED by the host-state guard; its guests keep their mitigations (see the roll log)\" ;; esac
    # Install from /tmp/pt-staging/dist, NOT /opt/platinum/dist. The rsync
    # above carries --filter='protect dist' (to avoid wiping host-side dist
    # cruft), which also means /opt/platinum/dist stays at whatever was
    # there last — the freshly-built laptop binaries land in /tmp/pt-staging
    # only. Reading from there is the only way the new binaries actually
    # ship to the host.
    if [ -s /tmp/pt-staging/dist/invm-agent ]; then
      sudo install -m 0755 /tmp/pt-staging/dist/invm-agent /var/platinum/data/builds/invm-agent
    fi
    # The new agent, under a name nothing runs: /tmp/pt-staging is gone by the
    # time it is swapped in (agent-binary, below).
    # -- BEGIN agent-staged --
    sudo install -m 0755 /tmp/pt-staging/dist/host-agent /usr/local/bin/.host-agent.new
    # -- END agent-staged --
    # Static RX-stall keepalive — template builds bake it into every rootfs
    # (template-from-docker.sh), freeing the keepalive from its python3
    # dependency. Optional: older bundles don't carry it.
    if [ -s /tmp/pt-staging/dist/pt-ka ]; then
      sudo install -m 0755 /tmp/pt-staging/dist/pt-ka /var/platinum/data/builds/pt-ka
    fi
    # Volume helper (userspace ext4). Its presence is part of the host's
    # volV=1 capability. Optional: older bundles don't carry it.
    if [ -s /tmp/pt-staging/dist/pt-volfs ]; then
      sudo install -m 0755 /tmp/pt-staging/dist/pt-volfs /usr/local/bin/pt-volfs
    fi
    # Shared-volume client: staged here beside PT_SHAREDFS_BIN under a name the
    # agent never runs, and swapped in only after the agent restart is gated
    # (below). It must run on this host before it is staged: a binary that
    # cannot would fail every handover. Identical bytes are not staged.
    sfs_bin=\$(sudo sed -n 's/^PT_SHAREDFS_BIN=//p' /etc/platinum/host.env 2>/dev/null | tail -1)
    sfs_bin=\${sfs_bin:-/usr/local/bin/pt-sharedfs}
    sfs_new=\$(dirname \"\$sfs_bin\")/.pt-sharedfs.new
    sudo rm -f \"\$sfs_new\"
    if [ -s /tmp/pt-staging/dist/pt-sharedfs ] && ! sudo cmp -s /tmp/pt-staging/dist/pt-sharedfs \"\$sfs_bin\"; then
      sudo install -m 0755 /tmp/pt-staging/dist/pt-sharedfs \"\$sfs_new\"
      if ! sfs_ver=\$(sudo \"\$sfs_new\" version 2>&1); then
        sudo rm -f \"\$sfs_new\"
        echo \"    GATE FAIL: the new pt-sharedfs does not run on this host: \$sfs_ver\"; exit 38
      fi
      echo \"    pt-sharedfs \$sfs_ver staged; swapped in after the agent gate\"
    fi
    # Hand Cloud Hypervisor an ELF vmlinux, not a bzImage. A bzImage makes the
    # GUEST decompress ~15 MB into ~66 MB on its single vCPU at EVERY boot —
    # measured 720 ms to guest-ready versus 552 ms for the identical kernel
    # staged decompressed (us-east, 5 boots each). get-vmlinux.sh converts what
    # is already staged, in place, keeping the bzImage beside it, so a roll is
    # all an existing host needs. Idempotent, and never fatal: a host that
    # cannot decompress keeps booting the bzImage exactly as before.
    #
    # sudo test, not [ -f ]: this runs as the deploy user, and on hosts whose
    # /var/platinum is 0750 that user cannot see the file, so the check was
    # false and the bzImage stayed. Prod 2026-10-28: 3 of 5 hosts still booted
    # it on every roll since 09-15; guest-ready 1,280 vs 1,008 ms p50 for the
    # same template once converted.
    if sudo test -f /var/platinum/data/templates/_kernel/vmlinux; then
      if sudo file -b /var/platinum/data/templates/_kernel/vmlinux | grep -q '^ELF'; then
        echo \"    guest kernel: already an ELF vmlinux\"
      else
        echo \"    guest kernel: converting bzImage to ELF (~170 ms off every cold boot)\"
        sudo bash /opt/platinum/infra/scripts/get-vmlinux.sh 2>&1 | sed 's/^/      /' \
          || echo \"    WARN: guest-kernel conversion failed — still booting the bzImage\"
      fi
    fi
    # Loud assertion: the tmpfs fix is actually present in the template
    # build scripts. If count==0 this host will bake the old wrapper.
    tmpfs_a=\$(sudo grep -c 'mount -t tmpfs -o size=50' /opt/platinum/infra/scripts/template-from-docker.sh)
    tmpfs_b=\$(sudo grep -c 'mount -t tmpfs -o size=50' /opt/platinum/infra/scripts/build-guest-rootfs.sh)
    echo \"    tmpfs in template-from-docker.sh: \$tmpfs_a\"
    echo \"    tmpfs in build-guest-rootfs.sh:  \$tmpfs_b\"
    # HARD gate: the PR#15 builder fix must be on this host. Without the
    # chroot kernel-fs mounts, apt cannot run gpgv and silently ships
    # debian-family templates with no ip/insmod; without the dep gate,
    # ANY silent install failure ships a broken template. A host left on
    # the old script keeps manufacturing broken templates — fail the roll.
    kfs=\$(sudo grep -c 'mount_chroot_kfs' /opt/platinum/infra/scripts/template-from-docker.sh)
    dgate=\$(sudo grep -c 'PT_DEP_GATE' /opt/platinum/infra/scripts/template-from-docker.sh)
    echo \"    builder fix markers: chroot-mounts=\$kfs dep-gate=\$dgate\"
    if [ \"\$kfs\" -lt 2 ] || [ \"\$dgate\" -lt 1 ]; then
      echo \"    GATE FAIL: synced template-from-docker.sh is missing the chroot-mounts/dep-gate fix (PR#15)\"; exit 14
    fi
    sudo rm -rf /tmp/pt-staging

    # cgroup CPU-protection slices (pt-vms.slice shelters CH, pt-builds.slice
    # caps build CPU). The host-agent's initLaunchMode() probes these at startup and
    # falls back to NO protection (the #73 virtiofsd-starvation boot bug) if they're
    # not loaded. They were hand-installed on node-1 and never wired into bring-up, so
    # a fresh host or a rebooted one silently lost the shield. Install + daemon-reload
    # BEFORE the restart so the agent's next probe finds them loaded. Idempotent
    # (install overwrites; slices are inert until a systemd-run --slice references them).
    sudo install -m 0644 /opt/platinum/infra/systemd/pt-vms.slice /opt/platinum/infra/systemd/pt-builds.slice /etc/systemd/system/
    # ── BEGIN ch-uid (PT_CH_UID dedicated Cloud Hypervisor user) ──────────────
    # Same class of gap as the systemd units above: host-install.sh makes the
    # unprivileged VMM user once at bring-up, so a host carrying PT_CH_UID that
    # was rolled (not reinstalled) could lack the account the flag names and
    # refuse to go ready. Re-assert it on every roll (idempotent). Best-effort.
    { sudo bash /opt/platinum/infra/scripts/ensure-ch-vmm-user.sh 2>&1 || echo 'ch-vmm user setup skipped on this host (see above)'; } | sed 's/^/    /'
    # ── END ch-uid ────────────────────────────────────────────────────────────
    # Re-install the host-agent and edge-proxy systemd unit files too.
    # host-install.sh drops these
    # once at bring-up, but a roll only rsync'd source + swapped binaries — so unit
    # changes (StartLimit tripwire, OnFailure alert wiring) shipped in the repo but
    # NEVER reached /etc/systemd/system on existing hosts. That let the edge-proxy
    # crash-loop tripwire + alert (#26) sit in git while every rolled host kept the
    # old unit with systemd's 10s/5 default StartLimit and no OnFailure. Install +
    # daemon-reload here so a roll applies them; the edge restart below picks them up.
    # Idempotent (install overwrites). Each alert unit is referenced by OnFailure= and
    # must exist or the alert silently no-ops. The host-agent unit must be refreshed
    # before its gated restart. Otherwise new process hardening such as LimitCORE=0
    # exists in git but never reaches an already-installed host.
    sudo install -m 0644 \
      /opt/platinum/infra/systemd/platinum-host-agent.service \
      /opt/platinum/infra/systemd/platinum-host-agent-alert.service \
      /opt/platinum/infra/systemd/platinum-edge-proxy.service \
      /opt/platinum/infra/systemd/platinum-edge-direct.service \
      /opt/platinum/infra/systemd/platinum-edge-direct-alert.service \
      /opt/platinum/infra/systemd/platinum-edge-direct-watchdog.service \
      /opt/platinum/infra/systemd/platinum-edge-direct-watchdog.timer \
      /opt/platinum/infra/systemd/platinum-direct-fleet.service \
      /opt/platinum/infra/systemd/platinum-direct-fleet.timer \
      /opt/platinum/infra/systemd/platinum-edge-proxy-alert.service \
      /opt/platinum/infra/systemd/platinum-edge-watchdog.service \
      /opt/platinum/infra/systemd/platinum-edge-watchdog.timer \
      /etc/systemd/system/
    sudo systemctl daemon-reload
    # Boot links. Restarting a unit proves it runs, not that it starts at boot,
    # so a host whose link went missing passes every roll and loses the unit on
    # its next reboot (prod pt-host-ams-3 2026-11-20: the edge proxy ran for days
    # while disabled; a reboot would have 502'd every preview on it). Re-assert
    # the links of the units this roll installs (enable starts nothing), then
    # gate on every unit the host needs after a reboot.
    { sudo systemctl enable platinum-host-agent.service platinum-edge-proxy.service 2>&1 || true; } | sed 's/^/    /'
    if ! boot_out=\$(sudo bash /opt/platinum/infra/scripts/verify-boot-units.sh 2>&1); then
      echo \"    \$boot_out\"
      echo \"    GATE FAIL: a unit this host needs would not start after a reboot (see the message above)\"; exit 35
    fi
    echo \"    \$boot_out\"
    # Migration rsync forced-command guard. SAME class of gap as the systemd
    # units above: host-install.sh writes root's authorized_keys once at
    # bring-up, so a hardened forced command shipped in git never reaches an
    # already-installed host. Re-apply it here (idempotent) so the confined
    # guard — which replaces the old \"first token is rsync → exec it\" check that
    # accepted \`rsync --server … . /etc\` (arbitrary root read/write over the
    # shared migration key) — reaches the live fleet on a roll, reusing the key
    # already on the host. No-op on a single-box host that never got a migration
    # key. Best-effort: never fail a roll over it (the S3 CAS path is the primary
    # cross-host transport; rsync is the fallback).
    { sudo bash /opt/platinum/infra/scripts/apply-migrate-rsync-guard.sh 2>&1 || echo 'migration rsync guard refresh skipped on this host (see above)'; } | sed 's/^/    /'
    if [ \"\$legacy_volume_cleanup\" = 1 ]; then
      # Opt-in only (PT_LEGACY_VOLUME_CLEANUP=1): best-effort, idempotent
      # stop+disable of retired volume units this host may still carry.
      { sudo bash /opt/platinum/infra/scripts/cleanup-legacy-volume-units.sh 2>&1 || echo 'legacy volume cleanup skipped on this host (see above)'; } | sed 's/^/    /'
    fi

    # The same rsync above updates apps/edge source. Keep its lockfile-pinned
    # dependencies in sync before restarting the service; otherwise a newly
    # added import can leave :80 crash-looping while :18048 host health remains
    # green. This caused node-2 to accept new VMs whose exposed URLs all 502'd.
    sudo install -d -o platinum -g platinum /opt/platinum/apps/edge/node_modules
    # Older rolls created parts of node_modules as root. \`install -d\` fixes only
    # the directory itself, leaving Bun unable to replace root-owned package
    # links (EACCES/EEXIST) and aborting before the agent restart. Normalize the
    # existing dependency tree before the lockfile-pinned install.
    sudo chown -R platinum:platinum /opt/platinum/apps/edge/node_modules
    # Bun was installed before the source sync above.
    sudo -u platinum /usr/local/bin/bun install \
      --cwd /opt/platinum/apps/edge --frozen-lockfile
    sudo /opt/platinum/infra/scripts/render-edge-env.sh /etc/platinum/host.env /etc/platinum/edge-proxy.env
    # Direct tcp exposures (apps/edge/src/directTcp.ts) are accepted by this
    # edge on PT_TCP_PORT_RANGE; the host input chain drops that range until opened.
    sudo bash /opt/platinum/infra/scripts/ensure-direct-tcp-firewall.sh
    # The direct TLS listener's per-source connection cap (apps/edge/src/directListener.ts), in
    # place before an operator turns the listener on for this host.
    sudo bash /opt/platinum/infra/scripts/ensure-direct-listener-firewall.sh
    # The edge's control-plane TLS port (apps/edge/src/cpTls.ts, EDGE_CP_TLS_PORT in edge-proxy.env)
    # to the control plane's addresses only, before the edge restarts and publishes it: a host
    # without the control plane's chain fails its roll here instead of publishing a port the
    # control plane cannot reach. No port set: removes any rule, changes nothing else.
    sudo bash /opt/platinum/infra/scripts/ensure-edge-cp-tls-firewall.sh
    # The fleet addresses' timer (ensure-direct-fleet-set.sh) is linked under the direct listener
    # (WantedBy= it, BindsTo= it): it runs only where the listener runs, which fills the set itself
    # before it starts (ExecStartPre). Enabling it here starts nothing.
    sudo systemctl enable platinum-direct-fleet.timer 2>/dev/null \
      || echo \"    WARN: platinum-direct-fleet.timer not linked under the direct listener\"
    # mq-deadline on NVMe, so the host-agent ionice is honored. Hosts from the
    # served installer ran the none scheduler before 01-bootstrap.sh pinned it.
    { sudo sh /opt/platinum/infra/scripts/pin-io-scheduler.sh 2>&1 || echo 'io scheduler pin skipped on this host (see above)'; } | sed 's/^/    /'
    # The CPU governor the host's host.env asks for (PT_CPU_GOVERNOR; unset = the kernel's, nothing changes),
    # now and at each boot: a host installed before pin-cpu-performance.sh gets the boot unit here. Changes no
    # running VM; never fails the roll.
    { sudo sh /opt/platinum/infra/scripts/pin-cpu-performance.sh 2>&1 || echo 'cpu governor pin skipped on this host (see above)'; } | sed 's/^/    /'
    # root's subordinate ids for PT_BUILD_USERNS=1 template builds. A roll never
    # reruns host-install.sh, so hosts installed before it get the range here.
    # Inert until the flag is set; a flag-on build refuses a host without it.
    { sudo sh /opt/platinum/infra/scripts/ensure-build-userns.sh 2>&1 || echo 'build userns range skipped on this host (see above)'; } | sed 's/^/    /'
    # ── BEGIN build-rootless (PT_BUILD_ROOTLESS pt-builder user + store) ──
    # pt-builder, its subordinate range and its data-volume image store for
    # PT_BUILD_ROOTLESS=1 template builds; hosts installed before it get them
    # here. Inert until the flag is set; a flag-on build refuses a host without it.
    { sudo sh /opt/platinum/infra/scripts/ensure-build-rootless.sh 2>&1 || echo 'build rootless provisioning skipped on this host (see above)'; } | sed 's/^/    /'
    # ── END build-rootless ──
    sudo systemctl reset-failed platinum-edge-proxy || true
    sudo systemctl restart platinum-edge-proxy
    for i in \$(seq 1 20); do
      if sudo systemctl is-active --quiet platinum-edge-proxy \
        && sudo ss -ltn | grep -qE ':80[[:space:]]'; then
        break
      fi
      sleep 1
    done
    if ! sudo systemctl is-active --quiet platinum-edge-proxy \
      || ! sudo ss -ltn | grep -qE ':80[[:space:]]'; then
      sudo systemctl status platinum-edge-proxy --no-pager --full || true
      echo \"    GATE FAIL: edge proxy is not active and listening on :80\"; exit 15
    fi
    edge_code=\$(curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 2 http://127.0.0.1/)
    case \"\$edge_code\" in
      2*|3*|4*) ;;
      *) echo \"    GATE FAIL: edge loopback returned HTTP \$edge_code\"; exit 16;;
    esac
    echo \"    edge gate: active, listening on :80, loopback HTTP \$edge_code\"
    # The direct listener (apps/edge/src/directListener.ts): the same edge code in its own process,
    # the one tenants reach with no control plane in front, so it must run what this roll ships.
    # Only on a host that runs it (enabled or active). PartOf= restarted it with the proxy if it
    # was running; one that did not restart then (down, failed) is restarted now, and the roll gates
    # on its close socket answering, as :80's gate above.
    if sudo systemctl is-enabled --quiet platinum-edge-direct 2>/dev/null || sudo systemctl is-active --quiet platinum-edge-direct; then
      proxy_t=\$(systemctl show -p ActiveEnterTimestampMonotonic --value platinum-edge-proxy 2>/dev/null)
      direct_t=\$(systemctl show -p ActiveEnterTimestampMonotonic --value platinum-edge-direct 2>/dev/null)
      if ! sudo systemctl is-active --quiet platinum-edge-direct || [ \"\${direct_t:-0}\" -lt \"\${proxy_t:-0}\" ]; then
        sudo systemctl reset-failed platinum-edge-direct || true
        sudo systemctl restart platinum-edge-direct
      fi
      direct_sock=\$(sudo sed -n 's/^EDGE_DIRECT_CONTROL_SOCKET=//p' /etc/platinum/edge-proxy.env 2>/dev/null | tail -1)
      direct_sock=\${direct_sock:-/var/lib/platinum-edge/direct-control.sock}
      direct_ok=0
      for i in \$(seq 1 20); do
        if sudo curl -fsS --max-time 2 --unix-socket \"\$direct_sock\" http://direct-control.pt.invalid/health >/dev/null 2>&1; then direct_ok=1; break; fi
        sleep 1
      done
      if [ \"\$direct_ok\" != 1 ]; then
        sudo systemctl status platinum-edge-direct --no-pager --full || true
        echo \"    GATE FAIL: the direct listener is enabled but its close socket does not answer\"; exit 39
      fi
      echo \"    direct listener gate: restarted with this roll, close socket answering\"
    fi
    # Its watchdog (infra/scripts/edge-watchdog.sh, as the proxy's): idle on a host without it.
    sudo systemctl enable --now platinum-edge-direct-watchdog.timer \
      || echo \"    WARN: platinum-edge-direct-watchdog.timer not enabled: a hung or failed direct listener on this host will not be restarted\"
    # The edge watchdog (infra/scripts/edge-watchdog.sh, #3249) restarts an edge
    # that stops answering routed requests. Armed only after the gate above, so
    # a roll never points it at an edge that did not come up.
    sudo systemctl enable --now platinum-edge-watchdog.timer \
      || echo \"    WARN: platinum-edge-watchdog.timer not enabled: a hung edge on this host will not be restarted\"
    # The runner cache (apps/runner-cache), only on a host that runs it
    # (install-runner-cache.sh enabled it): the source just synced, so refresh
    # its lockfile-pinned deps and its unit and restart it. Never fails the
    # roll: a runner job without the cache still runs.
    if sudo systemctl is-enabled --quiet platinum-runner-cache.service 2>/dev/null; then
      { sudo bash /opt/platinum/infra/scripts/install-runner-cache.sh --refresh 2>&1 || echo 'WARN: runner cache refresh failed (see above)'; } | sed 's/^/    /'
    fi

    # -- BEGIN docker-mirror (install) --
    # The Docker Hub mirror (install-registry-mirror.sh), on every host: runner
    # VMs land on any of them, and Docker Hub limits pulls per address, so the
    # jobs of a host without it run out together. Before the restart below,
    # which is what makes the agent offer its port to guests (host.env). A host
    # that has it is brought up to date and keeps its Docker Hub account. Never
    # fails the roll: without the mirror a job pulls from Docker Hub.
    { sudo timeout 300 bash /opt/platinum/infra/scripts/install-registry-mirror.sh 2>&1 || echo 'WARN: Docker mirror not installed or not refreshed (see above); rolling on without it'; } | sed 's/^/    /'
    # -- END docker-mirror (install) --

    # -- BEGIN gpu-scrub --
    # The image the new agent clears GPU memory with between tenants
    # (infra/gpu-scrub). Without it that agent would quarantine every GPU it
    # resets, so a GPU host that cannot have one keeps the agent it runs, and that
    # agent its own image. Nothing to do on any other host, or where this version
    # is already there.
    scrub_rc=0
    scrub_out=\$(sudo nice -n 19 timeout 1800 bash /opt/platinum/infra/gpu-scrub/build-image.sh --if-used 2>&1) || scrub_rc=\$?
    [ -z \"\$scrub_out\" ] || printf '%s\\n' \"\$scrub_out\" | tail -40 | sed 's/^/    /'
    if [ \"\$scrub_rc\" != 0 ]; then
      echo \"    GATE FAIL: no GPU scrub image (see above); the host agent was not replaced\"; exit 41
    fi
    # -- END gpu-scrub --

    # -- BEGIN build-vm --
    # The root disk of the VMs the new agent builds templates in (infra/build-vm).
    # A host that builds in VMs and cannot have it keeps the agent it runs, and
    # that agent its own image. Nothing to do on any other host, or where this
    # version is already there.
    build_vm_rc=0
    build_vm_out=\$(sudo nice -n 19 timeout 1800 bash /opt/platinum/infra/build-vm/build-image.sh --if-used 2>&1) || build_vm_rc=\$?
    [ -z \"\$build_vm_out\" ] || printf '%s\\n' \"\$build_vm_out\" | tail -40 | sed 's/^/    /'
    if [ \"\$build_vm_rc\" != 0 ]; then
      echo \"    GATE FAIL: no builder image (see above); the host agent was not replaced\"; exit 42
    fi
    # -- END build-vm --

    # Repair incomplete running-kernel module packages before the first agent
    # restart. The restart installs audit-mode counters with the current binary.
    # Promotion reads those counters only after VM recovery passes below.
    if [ \"${PT_PROMOTE_SECRET_CARRIER:-0}\" = \"1\" ]; then
      sudo /opt/platinum/infra/scripts/ensure-host-netfilter.sh
    fi

    # -- a reboot must not hang on a device that is gone --------------------
    # Before the /proc gate, so even a host that gate refuses leaves with an
    # fstab it can reboot on (prod 2026-10-19: node-1 stopped in emergency
    # mode on a stale /data UUID; scripts/fstab-drop-stale.sh). It reads only
    # /etc/fstab and blkid, never another process's /proc.
    if [ -x /opt/platinum/infra/scripts/fstab-drop-stale.sh ]; then
      sudo timeout 30 /opt/platinum/infra/scripts/fstab-drop-stale.sh | sed 's/^/    /' || echo \"    fstab check did not finish; left as it was\"
    fi

    # -- a host whose /proc cannot be read cannot be rolled ---------------
    # ps and pgrep read /proc/<pid>/cmdline, which blocks for good behind a
    # task stuck in uninterruptible I/O. On 2026-09-24 51.158.248.122 had one:
    # the drain's first probe hung, the Production roll sat on that host for
    # 2h20m until it was cancelled, and 51.158.248.126 was never reached. A
    # restart cannot stop such a task either. So ask the blocking question
    # once, bounded, before anything below reads /proc, and fail this host.
    proc_rc=0
    timeout 20 pgrep -f pt-roll-proc-probe >/dev/null 2>&1 || proc_rc=\$?
    if [ \"\$proc_rc\" = 124 ]; then
      # Name the stuck task(s) from stat, comm and wchan only, which the kernel
      # serves without the target's mmap_lock (never cmdline, never ps/pgrep),
      # so the operator reads e.g. \"cloud-hypervisor pid N stuck: uffd-handler
      # in userfaultfd_release; 17 threads in exit_mm\" instead of a guess.
      proc_stuck=\$(sudo timeout 20 bash /opt/platinum/infra/scripts/proc-stuck-tasks.sh 2>/dev/null | head -20 || true)
      proc_first=\$(printf '%s\\n' \"\$proc_stuck\" | head -1)
      echo \"    GATE FAIL: reading /proc did not finish in 20s - \${proc_first:-a task here is stuck in uninterruptible sleep}; recover the host (a task wedged in its own exit clears only at reboot), then roll it\"
      [ -n \"\$proc_stuck\" ] && printf '%s\\n' \"\$proc_stuck\" | sed 's/^/      stuck: /'
      exit 32
    fi
    # -- drain long ops BEFORE the restart --------------------------------
    # Restarting the agent kills its child processes, and archive / backup /
    # template-build run for MINUTES: a multi-GB tar + S3 upload three minutes
    # in loses all of it. They are marked retryable and do re-run, so nothing is
    # lost permanently -- but the tenant waits for the whole thing twice, which
    # is a self-inflicted inconvenience. Rolling three hosts on 2026-08-07
    # killed 5 archives and 1 backup mid-flight.
    #
    # Detected on the host itself, so no CP round-trip and no admin token: these
    # ops are identifiable child processes. Wait for them, BOUNDED, then roll
    # regardless -- a deploy must never be blocked forever by one slow archive,
    # and the retry path is still the backstop.
    # A SECOND class of long op, which the pattern below cannot see and the roll
    # must not proceed through. On 2026-08-13 the ams-3 drain scored 0 and the
    # roll restarted the agent mid-reflink. A thread inside ioctl(FICLONERANGE)
    # is in UNINTERRUPTIBLE sleep, so the kernel cannot deliver a signal to it
    # until the ioctl returns: systemd SIGKILLed pid 1854753 at 19:23:35, gave
    # up at 19:28:06 -- Processes still around after final SIGKILL, entering
    # failed mode -- and then started a fresh agent while the old one still held
    # the .host-agent.lock singleton flock under the data root. Every start
    # refused that lock for the next 10m22s, 19:28:27 to 19:38:49, and the
    # control plane carried the host as lost throughout. No KillMode setting
    # shortens this: SIGKILL was sent and was ignored, because D state ignores
    # signals. The only thing that helps is not starting the stop.
    #
    # pgrep cannot see it either -- internal/cas/materialize.go issues the ioctl
    # IN-PROCESS, so there is no command line to match. Ask instead the question
    # that actually decides whether the restart can succeed: is any thread in
    # the cgroup of this unit unkillable right now. That covers the threads of
    # the agent AND its cp --reflink children, which is what pid 1853772 was.
    # cgroup.procs is mode 0644, so this needs no sudo.
    agent_cg=\$(systemctl show platinum-host-agent -p ControlGroup --value)
    # An inactive unit -- and a unit that is not installed yet -- reports
    # ControlGroup= EMPTY, which makes /sys/fs/cgroup\$agent_cg/cgroup.procs the
    # ROOT cgroup: 885 pids on live pt-host-ams-1. The probe would silently widen
    # from one service to the whole machine, and any unrelated D anywhere on the
    # box would hold the roll for 30 min and then abort it -- on exactly the host
    # you roll to REPAIR a dead agent. If the agent is not running there is
    # nothing to drain and nothing holding the singleton lock, so score 0.
    unkillable() { [ -n \"\$agent_cg\" ] || { echo 0; return; }; timeout 10 ps -L -o stat= -p \"\$(paste -sd, /sys/fs/cgroup\$agent_cg/cgroup.procs)\" 2>/dev/null | grep -c '^D' || true; }
    # A probe that cannot read anything reports 0 and looks exactly like a host
    # with nothing stuck -- which is the failure this whole block exists to stop
    # being invisible. A RUNNING agent is always in its own cgroup, so at least
    # one thread state must come back; zero lines means the path or the
    # permissions moved, and we must say so rather than roll on a probe that
    # measures air.
    if [ -n \"\$agent_cg\" ] && [ \"\$(timeout 10 ps -L -o stat= -p \"\$(paste -sd, /sys/fs/cgroup\$agent_cg/cgroup.procs)\" 2>/dev/null | wc -l)\" -eq 0 ]; then
      echo \"    GATE FAIL: no thread states readable for host-agent cgroup \$agent_cg - the unkillable-thread drain would silently score 0\"; exit 26
    fi
    [ -n \"\$agent_cg\" ] || echo \"    drain: host-agent is not running - nothing to drain\"
    # 180 iterations, not 30. The tar/podman escape still fires at 300s, but an
    # unkillable thread is given the full 30 min, because rolling through one is
    # not a degraded roll -- it is a guaranteed orphaned agent and a guaranteed
    # multi-minute outage. Waiting costs strictly less than that.
    for drain_i in \$(seq 1 180); do
      # Bracketed first letters so the pattern cannot match the pgrep command
      # line itself -- without this the probe always counts 1 and every roll
      # waits the full window for a host that is completely idle.
      # Matched on the ARTIFACT (.tar.zst), not the directory. The first version
      # keyed on the word "archive" and therefore missed every BACKUP, which
      # writes to data/backups/<id>.tar.zst — verified against a live prod
      # backup that the old pattern scored 0 on and this one scores 3.
      # The entire remote program is the argv of this bash -c, so it contains
      # the words below even while the host is idle. Exclude both that main
      # shell and the command-substitution shell or pgrep reports two phantom
      # long ops and every rollout burns the full 300-second escape window.
      busy=\$(
        # BASHPID must be read after entering this command substitution. If it
        # is expanded in the parent while constructing \$(...), it equals the
        # main shell pid and leaves this subshell as one phantom match.
        drain_subshell=\$BASHPID
        timeout 10 pgrep -f '[t]ar .*\.tar\.zst|[t]emplate-from-docker|[p]odman build|[p]odman pull' 2>/dev/null \
          | awk -v main=\"\$\$\" -v child=\"\$drain_subshell\" '\$1 != main && \$1 != child { n++ } END { print n + 0 }'
      )
      [ -z \"\$busy\" ] && busy=0
      # Sampled twice, 1s apart: ordinary disk I/O also parks a thread in D for
      # an instant. 12 one-second samples on live pt-host-ams-1 scored 0 every
      # time; pt-host-ams-2 scored 1 once. A clone holds D for minutes, so a
      # second look separates the two with no threshold to tune.
      stuck=\$(unkillable)
      if [ \"\$stuck\" -gt 0 ]; then sleep 1; stuck=\$(unkillable); fi
      if [ \"\$busy\" -eq 0 ] && [ \"\$stuck\" -eq 0 ]; then
        [ \"\$drain_i\" -gt 1 ] && echo \"    drain: long ops finished, rolling\"
        break
      fi
      if [ \"\$drain_i\" -ge 30 ] && [ \"\$stuck\" -eq 0 ]; then
        echo \"    drain: \$busy long op still running after 300s - rolling anyway, it retries\"
        break
      fi
      if [ \"\$drain_i\" -eq 180 ]; then
        echo \"    GATE FAIL: \$stuck threads in the host-agent cgroup uninterruptible for 30min - a restart cannot stop this agent and rolling would strand the host\"; exit 25
      fi
      echo \"    drain: waiting for \$busy long op / \$stuck unkillable thread before the restart\"
      sleep 10
    done

    # ── health-gated restart ──────────────────────────────────────────────
    # Session VMs by sandbox id, not just a count: the VM gate below needs to
    # know WHICH VMs went away, to tell a kill from a user's stop.
    # Never pgrep -f / -af for the VMMs: it reads every process's cmdline, and a
    # VMM wedged in exit_mm (uffd release vs KVM async page fault on kernels
    # before Ubuntu 6.8.0-98; prod 2026-10-16, 8 of them on 4 hosts) holds its
    # mmap lock forever, so the read, and with it this roll, never returns.
    # comm and cgroup are read without that lock. comm is 15 chars: 'cloud-hyperviso'.
    ch_pids() { for f in /proc/[0-9]*/comm; do c=\$(cat \"\$f\" 2>/dev/null) || continue; [ \"\$c\" = cloud-hyperviso ] || continue; p=\${f#/proc/}; echo \${p%/comm}; done; }
    # A VMM already on its way out is not a session VM: a zombie, or a process
    # with PF_EXITING (0x4 in /proc/PID/stat's flags) such as a VMM stuck in
    # exit_mm, which can stay for hours after its sandbox stopped. The new
    # agent reaps it, and counted as live it looked like a VM the restart
    # killed (pt-host-ams-5 2026-11-04: an archived box's VMM, exiting since
    # 17:37, aborted the 20:03 roll). /proc/PID/stat is read without the mmap lock.
    exiting_pid() { set -- \$(cat /proc/\$1/stat 2>/dev/null); [ \"\${3:-}\" = Z ] || [ \$(( \${9:-0} & 4 )) -ne 0 ]; }
    # A VMM younger than 120 s is a boot in progress, not a session VM: a start whose guest has not
    # answered yet, which can still fail and take its VMM with it. Counted as live, node-4's five
    # boxes stuck in disk-only failed starts (each retried every 15 min, 64 s to give up) read as
    # VMs the restart killed and aborted the 2026-11-08 17:35 prod roll (17 -> 12). A restart that
    # kills session VMs (KillMode) kills the older ones too, so the gate keeps that catch.
    young_pid() { set -- \$(cat /proc/\$1/stat 2>/dev/null); [ -n \"\${22:-}\" ] || return 1; up=\$(cut -d. -f1 /proc/uptime); [ \$(( up - \${22} / \$(getconf CLK_TCK 2>/dev/null || echo 100) )) -lt 120 ]; }
    live_vms() { for p in \$(ch_pids); do exiting_pid \$p && continue; young_pid \$p && continue; sed -n 's#.*\\(sbx_[A-Za-z0-9]*\\).*#\\1#p' /proc/\$p/cgroup 2>/dev/null | head -1; done | sort -u; }
    # vm_lost PRE POST JOURNAL: of the session VMs in PRE that are gone from
    # POST, how many ended by a stop/delete/archive/transfer command for that
    # very sandbox in JOURNAL (excused) and how many did not (lost, lost_ids).
    vm_lost() { lost=0; excused=0; lost_ids=''; for s in \$1; do printf '%s\n' \"\$2\" | grep -qxF \"\$s\" && continue; why=''; for op in stop delete archive transfer; do if printf '%s\n' \"\$3\" | grep -qF \"op=sandbox.\$op sbx=\$s\"; then why=\$op; break; fi; done; if [ -n \"\$why\" ]; then excused=\$((excused + 1)); else lost=\$((lost + 1)); lost_ids=\"\$lost_ids \$s\"; fi; done; }
    # ── writeback guard (2026-11-18, node-4) ──────────────────────────────
    # On kernel 6.8.0-88 a restart's cgroup teardown hands the agent cgroup's
    # inodes to the parent writeback domain (inode_switch_wbs_work_fn). On
    # node-4 that work spun in _raw_spin_lock from 3 min after its 18:12 roll
    # until 18:30: 119 soft lockups, sshd dead at the banner, ~21 sandboxes
    # unreachable. Before the restart: flush dirty pages and wait (bounded)
    # for the dirty+writeback backlog to drain, then reclaim the agent
    # cgroup's page cache, so fewer inodes switch domains at teardown. A
    # backlog that will not drain refuses the restart: nothing was touched.
    # The dying-memcg count is logged, not gated: no measured threshold yet
    # (the first guarded rolls record it per host).
    wbg_max_kb=${PT_ROLL_MAX_DIRTY_KB:-1048576}
    wbg_dying=\$(awk '/^nr_dying_descendants/ {print \$2}' /sys/fs/cgroup/cgroup.stat 2>/dev/null)
    # sync itself can hang on a host already in this state: bounded, and a
    # sync that does not finish refuses the restart.
    wbg_sync() { sudo timeout 120 sync || { echo \"    GATE FAIL: sync did not finish in 120 s: the writeback backlog is stuck\"; exit 27; }; }
    wbg_sync
    for wbg_i in \$(seq 1 30); do
      wbg_kb=\$(awk '/^(Dirty|Writeback):/ {s+=\$2} END {print s+0}' /proc/meminfo)
      [ \"\$wbg_kb\" -le \"\$wbg_max_kb\" ] && break
      if [ \"\$wbg_i\" -eq 30 ]; then
        echo \"    GATE FAIL: dirty+writeback still \${wbg_kb} kB after 5 min (limit \${wbg_max_kb} kB): a restart now risks the 6.8.0-88 writeback soft lockup\"; exit 27
      fi
      echo \"    writeback guard: waiting, dirty+writeback \${wbg_kb} kB > \${wbg_max_kb} kB\"
      wbg_sync; sleep 10
    done
    # Reclaim only a cgroup the restart actually tears down. With pt-vms.slice
    # unloaded, the old agent's cloud-hypervisor children stay in its cgroup:
    # that cgroup never goes dying, and reclaiming it would only evict live
    # guests' pages.
    # Bounded and best-effort: reclaim only shrinks the inode-switch work, it
    # is not a gate. Unbounded, a write that cannot free its 1G keeps retrying:
    # Dev roll 44846798137 (2026-11-21) sat silent on 62.210.94.136 from 01:08
    # to 02:14 in this write, while the other two hosts took ~3 min each. The
    # kernel's reclaim loop stops on a pending signal, so timeout ends it. The
    # elapsed time is logged either way, so the rolls show what is normal.
    wbg_reclaim=skipped
    if [ -n \"\$agent_cg\" ] && [ -e \"/sys/fs/cgroup\$agent_cg/memory.reclaim\" ]; then
      wbg_vm_in_cg=0
      for p in \$(ch_pids); do grep -qx \"\$p\" \"/sys/fs/cgroup\$agent_cg/cgroup.procs\" 2>/dev/null && { wbg_vm_in_cg=1; break; }; done
      if [ \"\$wbg_vm_in_cg\" = 0 ]; then
        wbg_t0=\$(date +%s)
        wbg_rc=0
        echo 1G | sudo timeout -k 5 30 tee \"/sys/fs/cgroup\$agent_cg/memory.reclaim\" >/dev/null 2>&1 || wbg_rc=\$?
        wbg_s=\$(( \$(date +%s) - wbg_t0 ))
        case \"\$wbg_rc\" in
          0) wbg_reclaim=\"done in \${wbg_s} s\" ;;
          124|137) wbg_reclaim=\"timed out after \${wbg_s} s (best effort, rolling on)\" ;;
          *) wbg_reclaim=\"partial in \${wbg_s} s (could not free 1G; best effort)\" ;;
        esac
      else
        wbg_reclaim='skipped (VMs in the agent cgroup)'
      fi
    fi
    echo \"    writeback guard: dirty+writeback \${wbg_kb} kB, dying memcgs \${wbg_dying:-?}, agent cgroup reclaim \${wbg_reclaim}\"
    restart_epoch=\$(date +%s)
    # The post-roll soak reads the kernel log from here, so a lockup during the
    # gate's own recovery wait is seen too.
    echo \"\$restart_epoch\" | sudo tee /run/pt-roll-restart-epoch >/dev/null 2>&1 || true
    pre_ch=\$(ch_pids | grep -c . || true)
    pre_vms=\$(live_vms)
    # -- BEGIN agent-binary --
    # The unit's ExecStart=/usr/local/bin/host-agent, in lockstep with the source
    # tree under /opt/platinum. Only now, with every gate above passed and what it
    # needs in place: the unit has Restart=always, so a binary put here earlier is
    # what runs after any crash, also on a host whose roll stopped halfway.
    sudo mv -f /usr/local/bin/.host-agent.new /usr/local/bin/host-agent
    # -- END agent-binary --
    sudo systemctl restart platinum-host-agent
    # Wait up to 20s for the unit to come back active (Bun-free Go binary is
    # fast, but recovery probes each VM's api.sock with a 2s timeout).
    for i in \$(seq 1 20); do
      sudo systemctl is-active --quiet platinum-host-agent && break
      sleep 1
    done
    if ! sudo systemctl is-active --quiet platinum-host-agent; then
      echo \"    GATE FAIL: host-agent not active after restart\"; exit 11
    fi
    # systemd can report the service active in the tiny window before ExecStart
    # has replaced the service process image with host-agent. A single pgrep in
    # that gap falsely reports zero on a healthy restart. Poll the process-name
    # invariant just like the service-state invariant above.
    agent_processes=0
    for i in \$(seq 1 20); do
      # The volume daemon is the same binary re-executed as 'host-agent __vold':
      # a child of the agent, not a second agent, so it is not counted.
      agent_processes=\$(pgrep -xa host-agent 2>/dev/null | grep -vc ' __vold' || true)
      agent_processes=\${agent_processes:-0}
      [ \"\$agent_processes\" -eq 1 ] && break
      sleep 1
    done
    if [ \"\$agent_processes\" -ne 1 ]; then
      # Bounded: -f reads every process's cmdline, which blocks forever behind a VMM
      # wedged in exit_mm (zombie VMs, 2026-10-16); a failing gate must still fail.
      timeout 10 pgrep -af '[h]ost-agent' || true
      echo \"    GATE FAIL: exactly one platinum-host-agent process is required; found \$agent_processes\"; exit 24
    fi
    if [ -n \"\$expected_agent\" ]; then
      actual_agent=\$(strings /usr/local/bin/host-agent 2>/dev/null | grep -oE 'git:[0-9a-f]{12}(-dirty)?' | awk 'NR == 1 { first=\$0 } END { if (length(first)) print first }')
      if [ \"\$actual_agent\" != \"\$expected_agent\" ]; then
        echo \"    GATE FAIL: host-agent binary version mismatch (expected \$expected_agent, found \${actual_agent:-unknown})\"; exit 28
      fi
      echo \"    host-agent binary gate: \$actual_agent\"
    fi
    sleep 4   # let recoverRunningVMs() finish and log
    core_limit=\$(sudo systemctl show platinum-host-agent --property=LimitCORE --value)
    swap_limit=\$(sudo systemctl show platinum-host-agent --property=MemorySwapMax --value)
    if [ \"\$core_limit\" != \"0\" ] || [ \"\$swap_limit\" != \"0\" ]; then
      echo \"    GATE FAIL: host-agent secret hardening is not effective (LimitCORE=\$core_limit MemorySwapMax=\$swap_limit)\"; exit 17
    fi
    secrets_journal=\$(journalctl -u platinum-host-agent --since \"@\$restart_epoch\" --no-pager 2>/dev/null)
    if echo \"\$secrets_journal\" | grep -Eq '\[secrets\] (DISABLED|process hardening incomplete)'; then
      echo \"\$secrets_journal\" | grep -E '\[secrets\] (DISABLED|process hardening incomplete)' | tail -3
      echo \"    GATE FAIL: host-agent cannot carry protected secrets\"; exit 18
    fi
    if ! echo \"\$secrets_journal\" | grep -q '\[secrets\] credential arena armed'; then
      echo \"    GATE FAIL: host-agent did not arm its protected credential arena\"; exit 19
    fi
    if echo \"\$secrets_journal\" | grep -q '\[secrets\] initial capability heartbeat failed'; then
      echo \"\$secrets_journal\" | grep '\[secrets\] initial capability heartbeat failed' | tail -1
      echo \"    GATE FAIL: host-agent could not publish protected-secret capability\"; exit 20
    fi
    echo \"    secret carrier process gate: LimitCORE=0 MemorySwapMax=0; credential arena armed; initial capability heartbeat accepted\"
    # recoverRunningVMs() re-scans /var/platinum/data/vms/sbx_*/api.sock and re-adopts
    # every LIVE session VM; its count is authoritative. Detect that the recovery
    # actually RAN (line present) vs crashed (line absent) — separately from the
    # count. recovered=0 is VALID: the host had no running session VMs (idle, or
    # the live cloud-hypervisor procs were transient builders/forks — pre_ch
    # counts ALL cloud-hypervisor procs, which is why the old 'recovered>=1'
    # check false-failed an idle/builder-only host).
    # WAIT for the line — do not sample once.
    #
    # 2026-08-08: this aborted a completely healthy roll of pt-host-ams-3. The
    # agent restarted at 22:32:45 and logged recovery at 22:32:58 — thirteen
    # seconds later, because recovery runs AFTER the self-test (kvm, tap, data,
    # cloud-hypervisor, invm-agent, kernel, builder, podman, zstd,
    # host modules). The single-shot grep ran in the gap, saw nothing, printed
    # \`recovered=?\` and exited 13. All 31 VMs had in fact been re-adopted, and
    # the abort left the fleet half-rolled needing a human to confirm.
    #
    # A false abort here is expensive twice over: it stops the roll AND it
    # teaches the operator that this gate cries wolf. Poll for up to 90 s (the
    # measured gap is ~13 s; the self-test itself can take tens of seconds on a
    # loaded box) and fail only when it genuinely never appears.
    rec_line=\"\"
    for _ in \$(seq 1 45); do
      rec_line=\$(journalctl -u platinum-host-agent --since \"@\$restart_epoch\" --no-pager 2>/dev/null \
        | grep -oE 'recovered [0-9]+ in-flight VMs' | tail -1)
      [ -n \"\$rec_line\" ] && break
      sleep 2
    done
    recovered=\$(echo \"\$rec_line\" | grep -oE '[0-9]+' | head -1); recovered=\${recovered:-?}
    # HARD: recovery must have COMPLETED (a crash mid-recovery = broken agent).
    if [ -z \"\$rec_line\" ]; then
      echo \"    health: pre_ch=\$pre_ch recovered=\$recovered\"
      echo \"    GATE FAIL: agent never logged VM recovery after restart (recoverRunningVMs crashed?)\"; exit 13
    fi
    # SETTLE, then count. The count used to be taken ~4 s after the restart,
    # before recovery had judged a single VM, so a recovery that killed VMs
    # sailed through: node-1 2026-09-23, 37 healthy VMs SIGKILLed by recovery
    # after the gate had already sampled. Count after the recovered line plus
    # a window that covers the first background re-probes (+2 s, +10 s).
    sleep ${PT_RECOVERY_SETTLE_SECONDS:-30}
    post_ch=\$(ch_pids | grep -c . || true)
    post_vms=\$(live_vms)
    # Two minutes of slack before the restart: a stop dispatched by the old
    # agent before it went down still counts as a stop. A big stop runs long:
    # pt-host-ams-5 2026-11-04, a 12 GiB stop sent 17 s before the restart
    # waited 5 s for a snapshot slot and finished 6 s after it; with ten
    # seconds of slack it was "unexplained" and the roll aborted. Only a
    # command for that very sandbox excuses it, so a longer window cannot hide
    # a VM the restart killed.
    window_journal=\$(journalctl -u platinum-host-agent --since \"@\$((restart_epoch - 120))\" --no-pager 2>/dev/null)
    echo \"    health: pre_ch=\$pre_ch post_ch=\$post_ch recovered=\$recovered\"
    # HARD: a restart must never kill a VM. These are the only lines the agent
    # logs when it kills a hypervisor on its own judgement; any of them in the
    # restart window means a roll is killing customer VMs, so stop the roll.
    if printf '%s\n' \"\$window_journal\" | grep -Eq 'force-killing the ghost|force-killing the wedged VMM|force-terminated wedged CH'; then
      printf '%s\n' \"\$window_journal\" | grep -E 'force-killing the ghost|force-killing the wedged VMM|force-terminated wedged CH' | tail -5
      echo \"    GATE FAIL: the agent force-killed hypervisor(s) during the restart window\"; exit 31
    fi
    # HARD: catastrophic-kill guard (KillMode=process + per-VM systemd scope
    # guarantee a restart kills nothing), counted by SANDBOX ID. A session VM
    # live before the restart and gone after it is excused only when the
    # journal shows a stop/delete/archive/transfer command for that very
    # sandbox in the window. Users keep stopping sandboxes while a host rolls,
    # and the count-only check aborted a healthy roll on exactly that. The
    # control plane's phantom reap cannot excuse a killed VM here: it only
    # fires after a VM has been missing from heartbeats for >60 s, heartbeats
    # start after the recovered line, and the settle is 30 s. One unexplained
    # exit is tolerated (a guest powering itself off); builders and forks are
    # not session VMs and are not counted.
    vm_lost \"\$pre_vms\" \"\$post_vms\" \"\$window_journal\"
    echo \"    vm gate: \$(printf '%s\n' \"\$pre_vms\" | grep -c . || true) session VM(s) before, \$(printf '%s\n' \"\$post_vms\" | grep -c . || true) after; \$excused ended by a stop/delete command, \$lost unexplained\"
    if [ \"\$lost\" -gt 1 ]; then
      echo \"    GATE FAIL: VM count collapsed \$pre_ch→\$post_ch — restart KILLED VMs:\$lost_ids (check KillMode=process / pt-vms.slice and the recovery journal)\"; exit 12
    fi
    # -- BEGIN docker-mirror (check) --
    # Reported, not gated. Both halves: it answers, and the agent that has just
    # started lets guests reach its port.
    mirror_code=000
    for mirror_i in 1 2 3 4 5 6 7 8 9 10; do
      mirror_code=\$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://10.42.0.1:5000/v2/ || true)
      [ \"\$mirror_code\" = 200 ] && break
      sleep 1
    done
    mirror_guests=no
    if sudo nft list chain inet platinum_filter pt_guest_in 2>/dev/null | grep 'tcp dport' | grep -qw 5000; then mirror_guests=yes; fi
    if [ \"\$mirror_code\" = 200 ] && [ \"\$mirror_guests\" = yes ]; then
      echo \"    docker mirror: answers on 10.42.0.1:5000, open to guests\"
    else
      echo \"    WARN: docker mirror: HTTP \$mirror_code on 10.42.0.1:5000, open to guests: \$mirror_guests; jobs here pull from Docker Hub\"
    fi
    # -- END docker-mirror (check) --
    if [ \"${PT_PROMOTE_SECRET_CARRIER:-0}\" = \"1\" ]; then
      # Source IP identifies the tenant at the egress proxy. The helper refuses
      # any missing or non-zero spoof counter before it enables enforcement.
      promote_out=\$(sudo /opt/platinum/infra/scripts/promote-host-secret-carrier.sh)
      printf '%s\n' \"\$promote_out\"
      carrier_pre_ch=\$post_ch
      carrier_pre_vms=\$post_vms
      if printf '%s\n' \"\$promote_out\" | grep -q 'already enforcing'; then
        # Nothing changed, so nothing to restart for. Every agent restart takes
        # the cell S3 gateway down with it (it lives in the agent process) and a
        # running cell's celld self-fences on the blink — dev, 2026-09-05: two
        # restarts per deploy, 22 for 11 deploys. The gates below still run,
        # reading the journal since the ONE restart this roll did.
        echo \"    secret carrier already enforcing - no second restart\"
        carrier_restart_epoch=\$restart_epoch
      else
        carrier_restart_epoch=\$(date +%s)
        sudo systemctl restart platinum-host-agent
        for i in \$(seq 1 20); do
          sudo systemctl is-active --quiet platinum-host-agent && break
          sleep 1
        done
        if ! sudo systemctl is-active --quiet platinum-host-agent; then
          echo \"    GATE FAIL: host-agent not active after secret-carrier restart\"; exit 17
        fi
        sleep 4
      fi
      carrier_post_ch=\$(ch_pids | grep -c . || true)
      carrier_rec_line=\$(journalctl -u platinum-host-agent --since \"@\$carrier_restart_epoch\" --no-pager 2>/dev/null \
        | grep -oE 'recovered [0-9]+ in-flight VMs' | tail -1)
      carrier_chain=\$(sudo nft list chain bridge pt_l2_v1 antispoof 2>/dev/null || true)
      carrier_rule_count=\$(printf '%s\n' \"\$carrier_chain\" | grep -cE ' counter name .* drop( comment \"[^\"]*\")?$' || true)
      # Every anti-spoof rule must be enforcing: IPv4, ARP and MAC, plus the
      # IPv6 source and neighbour-advert rules the agent always installs now,
      # and the EtherType allowlist (VLAN-tagged frames) that runs first. That
      # one carries a comment after its verdict, hence the optional tail.
      carrier_missing=''
      for carrier_counter in c_spoof_etype c_spoof_ip c_spoof_arp c_spoof_mac c_spoof_ip6 c_spoof_nd; do
        printf '%s\n' \"\$carrier_chain\" | grep -E ' drop( comment \"[^\"]*\")?$' | grep -qw \"\$carrier_counter\" \
          || carrier_missing=\"\$carrier_missing \$carrier_counter\"
      done
      if [ -z \"\$carrier_rec_line\" ]; then
        echo \"    GATE FAIL: VM recovery did not complete after secret-carrier restart\"; exit 18
      fi
      if [ -n \"\$carrier_missing\" ]; then
        printf '%s\n' \"\$carrier_chain\"
        echo \"    anti-spoof diagnostics: bridge ports\"
        sudo find /sys/class/net/pt-br0/brif -mindepth 1 -maxdepth 1 -printf '%f\n' 2>/dev/null | sort || true
        echo \"    anti-spoof diagnostics: tap_ip set\"
        sudo nft list set bridge pt_l2_v1 tap_ip 2>/dev/null || true
        echo \"    anti-spoof diagnostics: recent l2iso journal\"
        journalctl -u platinum-host-agent --since \"@\$carrier_restart_epoch\" --no-pager 2>/dev/null \
          | grep 'l2iso:' | tail -20 || true
        echo \"    GATE FAIL: anti-spoof enforcement read-back found \$carrier_rule_count drop rule(s); not dropping:\$carrier_missing\"; exit 19
      fi
      # By SANDBOX ID, like the first restart's gate above: a VM the carrier
      # restart's window saw stopped or deleted by a command is excused. The
      # count-only check failed a healthy dev roll on exactly that: 2026-11-03,
      # 51.159.110.159, 10 VMs to 7 while dev deleted a sandbox every ~2 s.
      carrier_post_vms=\$(live_vms)
      carrier_journal=\$(journalctl -u platinum-host-agent --since \"@\$((carrier_restart_epoch - 120))\" --no-pager 2>/dev/null)
      vm_lost \"\$carrier_pre_vms\" \"\$carrier_post_vms\" \"\$carrier_journal\"
      echo \"    carrier vm gate: \$carrier_pre_ch→\$carrier_post_ch; \$excused ended by a stop/delete command, \$lost unexplained\"
      if [ \"\$lost\" -gt 1 ]; then
        echo \"    GATE FAIL: secret-carrier restart collapsed VM count \$carrier_pre_ch→\$carrier_post_ch — restart KILLED VMs:\$lost_ids\"; exit 20
      fi
      # Wait through one regular heartbeat after the synchronous startup beat.
      # The nft read-back above proves kernel state. This line proves the host
      # process combined that state with its hardening result, sent the tree's secretsV,
      # and received a successful response from the authoritative CP writer.
      sleep 6
      carrier_cap_line=\$(journalctl -u platinum-host-agent --since \"@\$carrier_restart_epoch\" --no-pager 2>/dev/null \
        | grep '\[secrets\] capability heartbeat accepted: secretsV=' | tail -1)
      if ! printf '%s\n' \"\$carrier_cap_line\" | grep -q 'secretsV=$SECRETS_WIRE_V\$'; then
        printf '%s\n' \"\$carrier_cap_line\"
        echo \"    capability diagnostics: recent secret and l2iso transitions\"
        journalctl -u platinum-host-agent --since \"@\$carrier_restart_epoch\" --no-pager 2>/dev/null \
          | grep -E '\[secrets\]|l2iso:' | tail -30 || true
        echo \"    GATE FAIL: control plane did not accept protected-secret capability secretsV=$SECRETS_WIRE_V\"; exit 21
      fi
      echo \"    secret capability gate: control plane accepted secretsV=$SECRETS_WIRE_V\"

      # A startup-only success is insufficient. ensureAntispoof performs its
      # authoritative TAP/set reconciliation every 60 seconds. A host can
      # advertise its secretsV during boot, lose an uncovered TAP on the first
      # reconciliation, and reject every protected binding seconds after this
      # rollout reports success. Wait through one complete cycle and fail on
      # any accepted downgrade. The override exists for the shell test harness;
      # production rollouts use 65 seconds.
      carrier_stability_epoch=\$(date +%s)
      carrier_stability_seconds=\"\${PT_SECRET_CAPABILITY_STABILITY_SECONDS:-65}\"
      sleep \"\$carrier_stability_seconds\"
      carrier_stability_journal=\$(journalctl -u platinum-host-agent --since \"@\$carrier_stability_epoch\" --no-pager 2>/dev/null)
      if printf '%s\n' \"\$carrier_stability_journal\" \
          | grep -q '\[secrets\] capability heartbeat accepted: secretsV=0\$'; then
        echo \"    capability stability diagnostics: bridge ports\"
        sudo find /sys/class/net/pt-br0/brif -mindepth 1 -maxdepth 1 -printf '%f\n' 2>/dev/null | sort || true
        echo \"    capability stability diagnostics: tap_ip set\"
        sudo nft list set bridge pt_l2_v1 tap_ip 2>/dev/null || true
        echo \"    capability stability diagnostics: recent secret and l2iso transitions\"
        printf '%s\n' \"\$carrier_stability_journal\" | grep -E '\[secrets\]|l2iso:' | tail -40 || true
        echo \"    GATE FAIL: protected-secret capability dropped during the first anti-spoof reconciliation\"; exit 22
      fi
      echo \"    secret capability stability gate: secretsV=$SECRETS_WIRE_V survived a full anti-spoof reconciliation\"
      echo \"    secret carrier gate: anti-spoof enforcement read-back confirmed \$carrier_rule_count drop rules; \$carrier_post_ch CH proc(s) intact\"
    fi
    # Swap the staged shared-volume client in, by rename: the agent compares
    # the bytes at PT_SHAREDFS_BIN with what each running client runs, and on
    # a change hands each volume over to a client of the new binary in the
    # volume's other slot while its sandboxes keep using it
    # (sharedfs_handover.go). It does this after the restarts above, so the
    # agent handing over is the new one. Running clients keep their old inode;
    # nothing here stops one. A handover that fails leaves the old client
    # serving and is retried by the agent, so it never fails the roll.
    if sudo test -s \"\$sfs_new\"; then
      sfs_epoch=\$(date +%s)
      sfs_clients=\$(pgrep -xc pt-sharedfs 2>/dev/null || true)
      sudo mv -f \"\$sfs_new\" \"\$sfs_bin\"
      echo \"    pt-sharedfs: \$sfs_bin replaced; \${sfs_clients:-0} running client(s) hand over to it\"
      if [ \"\${sfs_clients:-0}\" -gt 0 ]; then
        for i in \$(seq 1 \${PT_SHAREDFS_HANDOVER_WAIT_SECONDS:-60}); do
          sfs_log=\$(journalctl -u platinum-host-agent --since \"@\$sfs_epoch\" --no-pager 2>/dev/null | grep 'sharedfs: handover of ' || true)
          sfs_done=\$(printf '%s\n' \"\$sfs_log\" | grep -c ' serves; moved ' || true)
          [ \"\$sfs_done\" -ge \"\$sfs_clients\" ] && break
          sleep 1
        done
        sfs_failed=\$(printf '%s\n' \"\$sfs_log\" | grep -v ' serves; moved \| waits: \| taking over ' | grep -c . || true)
        echo \"    pt-sharedfs handover: \$sfs_done of \$sfs_clients volume(s) moved to the new client\"
        if [ \"\$sfs_failed\" -gt 0 ]; then
          printf '%s\n' \"\$sfs_log\" | grep -v ' serves; moved \| waits: \| taking over ' | tail -5 | sed 's/^/      /'
          echo \"    WARN: \$sfs_failed handover(s) failed; those volumes keep their old client (retried by the agent)\"
        fi
      fi
    fi
    echo \"    GATE PASS: host-agent active, recovery ran (re-adopted \$recovered session VM(s)), \$post_ch CH proc(s) intact\"
  " || abort "$H failed health gate (ssh/gate exit non-zero)"
  ok "$H rolled and gated healthy"
  # ── post-roll soak (2026-11-18, node-4) ──────────────────────────────────
  # node-4 gated healthy at 18:12 and locked up at 18:15 (kernel soft lockups
  # in inode_switch_wbs_work_fn), after the roll had moved on. A lockup after
  # the gate must stop the roll at that host, not spread to the fleet.
  # PT_ROLL_SOAK_S (Production: 300 from deploy-hosts.yml; 0 = off) watches
  # the kernel log for a soft lockup and the agent for staying active. An ssh
  # that hangs counts as a lockup: sshd dies at the banner in this failure.
  soak_s=${PT_ROLL_SOAK_S:-0}
  if [ "$soak_s" -gt 0 ]; then
    log "$H: post-roll soak ${soak_s}s (kernel soft lockup watch)"
    timeout $((soak_s + 120)) ssh -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=4 "$H" "
      end=\$((\$(date +%s) + $soak_s))
      t0=\$(cat /run/pt-roll-restart-epoch 2>/dev/null || date +%s)
      while [ \$(date +%s) -lt \$end ]; do
        if sudo journalctl -k --since \"@\$t0\" --no-pager -o cat 2>/dev/null | grep -qE 'soft lockup|blocked for more than'; then
          sudo journalctl -k --since \"@\$t0\" --no-pager -o cat 2>/dev/null | grep -E 'soft lockup|blocked for more than' | head -3
          echo '    SOAK FAIL: kernel soft lockup / hung task after the roll'; exit 31
        fi
        sudo systemctl is-active --quiet platinum-host-agent || { echo '    SOAK FAIL: platinum-host-agent not active'; exit 32; }
        sleep 15
      done
      echo '    soak: no soft lockup, agent active'
    " || abort "$H: soft lockup, agent down or lost contact during the ${soak_s}s post-roll soak - roll stopped at this host"
    ok "$H soak clean"
  fi
  echo
done

ok "deploy-hosts.sh complete — all hosts rolled and passed the health gate"
