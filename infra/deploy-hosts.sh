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

VOLUME_ENV_FILE="${PT_HOST_VOLUME_ENV_FILE:-}"
VOLUME_ENV_MODE="${PT_HOST_VOLUME_ENV_MODE:-}"
if [ -z "$VOLUME_ENV_MODE" ]; then
  # Preserve direct-call compatibility: a supplied carrier historically meant
  # configure; an ordinary roll without one left host state untouched.
  [ -n "$VOLUME_ENV_FILE" ] && VOLUME_ENV_MODE=configure || VOLUME_ENV_MODE=preserve
fi
case "$VOLUME_ENV_MODE" in
  preserve|configure|disable) ;;
  *) echo "PT_HOST_VOLUME_ENV_MODE must be preserve, configure, or disable"; exit 2 ;;
esac
if [ "$VOLUME_ENV_MODE" = configure ] && [ -z "$VOLUME_ENV_FILE" ]; then
  echo "PT_HOST_VOLUME_ENV_MODE=configure requires PT_HOST_VOLUME_ENV_FILE"; exit 2
fi
if [ "$VOLUME_ENV_MODE" != configure ] && [ -n "$VOLUME_ENV_FILE" ]; then
  echo "PT_HOST_VOLUME_ENV_FILE is valid only in configure mode"; exit 2
fi
if [ "$VOLUME_ENV_MODE" = disable ] && [ "${PT_SHARED_VOLUME_DISABLE_CONFIRMED:-0}" != 1 ]; then
  echo "disable mode requires PT_SHARED_VOLUME_DISABLE_CONFIRMED=1 after proving the CP feature flag is off"; exit 2
fi
if [ -n "$VOLUME_ENV_FILE" ]; then
  [ -f "$VOLUME_ENV_FILE" ] && [ ! -L "$VOLUME_ENV_FILE" ] \
    || { echo "PT_HOST_VOLUME_ENV_FILE must be a regular, non-symlink file"; exit 2; }
  "$REPO_ROOT/infra/scripts/apply-host-volume-env.sh" --validate "$VOLUME_ENV_FILE" >/dev/null
  log "Shared Volume host config carrier present (values redacted)"
fi

JUICEFS_ENV_FILE="${PT_HOST_JUICEFS_ENV_FILE:-}"
# JuiceFS shares the Shared Volume mode contract: a carrier is an explicit,
# watched configure operation, and retraction is disable mode's job. Anything
# else would let an ordinary binary roll rewrite optional-capability state.
if [ "$VOLUME_ENV_MODE" != configure ] && [ -n "$JUICEFS_ENV_FILE" ]; then
  echo "PT_HOST_JUICEFS_ENV_FILE is valid only in configure mode"; exit 2
fi
if [ -n "$JUICEFS_ENV_FILE" ]; then
  case "${PT_HOST_DEPLOY_ENVIRONMENT:-}:${PT_HOST_DEPLOY_BRANCH:-}" in
    Development:main) juicefs_expected_environment=development ;;
    Staging:staging) juicefs_expected_environment=staging ;;
    Production:prod) juicefs_expected_environment=production ;;
    *) echo "JuiceFS carrier environment/release branch mismatch"; exit 2 ;;
  esac
  [ -f "$JUICEFS_ENV_FILE" ] && [ ! -L "$JUICEFS_ENV_FILE" ] \
    || { echo "PT_HOST_JUICEFS_ENV_FILE must be a regular, non-symlink file"; exit 2; }
  grep -qx "PT_JUICEFS_ENVIRONMENT=$juicefs_expected_environment" "$JUICEFS_ENV_FILE" || { echo "JuiceFS carrier lane mismatch"; exit 2; }
  "$REPO_ROOT/infra/scripts/apply-host-juicefs-env.sh" --validate "$JUICEFS_ENV_FILE" >/dev/null
  if [ "$(sed -n 's/^PT_JUICEFS_VOLUMES_ENABLED=//p' "$JUICEFS_ENV_FILE" | tail -1)" != 1 ]; then
    echo "a configure carrier must enable JuiceFS; retraction belongs to disable mode"; exit 2
  fi
  log "JuiceFS host config carrier present (values redacted)"
	[ -x dist/juicefs ] && [ -f dist/juicefs.sha256 ] && [ ! -L dist/juicefs.sha256 ] \
	  || { echo "dist/juicefs and its digest are required for a JuiceFS configure roll"; exit 2; }
	grep -Eq '^[0-9a-f]{64}[[:space:]]+' dist/juicefs.sha256 \
	  || { echo "dist/juicefs.sha256 is invalid"; exit 2; }
	actual_juicefs_digest=$(sha256sum dist/juicefs | awk '{print $1}')
	expected_juicefs_digest=$(awk 'NF == 2 { print $1; exit }' dist/juicefs.sha256)
	[ "$actual_juicefs_digest" = "$expected_juicefs_digest" ] \
	  || { echo "dist/juicefs checksum does not match its digest file"; exit 2; }
fi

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

# Host config carriers contain root-only object/metadata credentials. The
# transfer is intentionally stdin rather than scp, but an SSH loss can still
# leave a partially-written 0600 file in /tmp before the later remote session
# has installed its cleanup trap. Keep the exact locally generated paths in an
# EXIT handler from before the first byte is sent. This handler never expands a
# caller-supplied remote pathname, and only clears its local record after the
# remote absence check succeeds.
active_carrier_host=""
remote_volume_env=""
remote_juicefs_env=""
cleanup_active_remote_carriers() {
  local paths=() remote_cleanup
  [ -n "$active_carrier_host" ] || return 0
  [ -n "$remote_volume_env" ] && paths+=("$remote_volume_env")
  [ -n "$remote_juicefs_env" ] && paths+=("$remote_juicefs_env")
  [ "${#paths[@]}" -gt 0 ] || return 0
  remote_cleanup='set -e;'
  local path
  for path in "${paths[@]}"; do
    remote_cleanup+=" sudo rm -f -- '$path'; test ! -e '$path';"
  done
  if ssh "$active_carrier_host" "$remote_cleanup" >/dev/null 2>&1; then
    remote_volume_env=""
    remote_juicefs_env=""
  else
    warn "$active_carrier_host carrier cleanup could not be proved after rollout failure"
  fi
  return 0
}
trap cleanup_active_remote_carriers EXIT

for H in "${HOSTS[@]}"; do
  echo "▶▶ $H"
  rsync -aqz --delete \
    --exclude '.git/' \
    --exclude 'node_modules/' \
    --exclude 'apps/web/.next/' \
    --exclude '*.log' \
    --exclude 'reports/' \
    --exclude 'verify/' \
    "$REPO_ROOT/" "$H:/tmp/pt-staging/" \
    || abort "$H rsync FAILED"
  active_carrier_host="$H"
  remote_volume_env=""
  if [ -n "$VOLUME_ENV_FILE" ]; then
    remote_volume_env="/tmp/platinum-host-volume-env-$$-$RANDOM"
    ssh "$H" "umask 077; cat > '$remote_volume_env'" < "$VOLUME_ENV_FILE" \
      || { cleanup_active_remote_carriers; abort "$H Shared Volume config transfer FAILED"; }
  fi
  remote_juicefs_env=""
  if [ -n "$JUICEFS_ENV_FILE" ]; then
    remote_juicefs_env="/tmp/platinum-host-juicefs-env-$$-$RANDOM"
    ssh "$H" "umask 077; cat > '$remote_juicefs_env'" < "$JUICEFS_ENV_FILE" \
      || { cleanup_active_remote_carriers; abort "$H JuiceFS config transfer FAILED"; }
  fi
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
    volume_carrier='$remote_volume_env'
    volume_mode='$VOLUME_ENV_MODE'
    cas_codec='${PT_CAS_CODEC:-zstd}'
    juicefs_carrier='$remote_juicefs_env'
    # Interpolate the caller-selected lane once, outside the remote shell's
    # environment. Every JuiceFS mutation below is then explicitly confined to
    # its explicitly configured deployment lane. Preserve rolls leave units
    # and credentials untouched.
    juicefs_deployment_roll='${PT_HOST_DEPLOY_ENVIRONMENT:-}'
    expected_agent='${want:-}'
    expected_shared_fingerprint='${PT_EXPECT_SHARED_VOLUME_FINGERPRINT:-}'
    expected_shared_gateway_v='${PT_EXPECT_SHARED_VOLUME_GATEWAY_V:-0}'
    cleanup_volume_carrier() {
      if [ -n \"\$volume_carrier\" ]; then
        sudo rm -f -- \"\$volume_carrier\"
        sudo test ! -e \"\$volume_carrier\"
      fi
      if [ -n \"\$juicefs_carrier\" ]; then
        sudo rm -f -- \"\$juicefs_carrier\"
        sudo test ! -e \"\$juicefs_carrier\"
      fi
    }
    trap cleanup_volume_carrier EXIT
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
    if [ \"\$volume_mode\" = configure ]; then
      sudo /opt/platinum/infra/scripts/apply-host-volume-env.sh \"\$volume_carrier\" /etc/platinum/host.env
      sudo rm -f -- \"\$volume_carrier\"
      sudo test ! -e \"\$volume_carrier\"
      volume_carrier=''
      mode=\$(sudo stat -c '%a' /etc/platinum/host.env)
      keys=\$(sudo grep -c '^PT_VOLUME_S3_' /etc/platinum/host.env)
      [ \"\$mode\" = 600 ] && [ \"\$keys\" -eq 6 ] || {
        echo \"    GATE FAIL: Shared Volume host config is incomplete or not mode 0600\"; exit 27;
      }
      echo \"    Shared Volume config gate: six keys installed; host.env mode 0600\"
    elif [ \"\$volume_mode\" = disable ]; then
      # Deconfiguration is explicit and feature-flag-gated by the workflow.
      # The helper refuses to remove credentials under a live attachment.
      sudo /opt/platinum/infra/scripts/apply-host-volume-env.sh --clear /etc/platinum/host.env
      residual=\$(sudo grep -c '^PT_VOLUME_S3_' /etc/platinum/host.env || true)
      mode=\$(sudo stat -c '%a' /etc/platinum/host.env)
      [ \"\$residual\" -eq 0 ] && [ \"\$mode\" = 600 ] || {
        echo \"    GATE FAIL: Shared Volume config still present after explicit disable\"; exit 28;
      }
      echo \"    Shared Volume config gate: explicitly disabled; host.env carries no volume keys\"
    else
      echo \"    Shared Volume config: preserved (optional capability is outside this roll)\"
    fi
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
    if [ \"\$volume_mode\" = configure ]; then
      # Optional runtime mutation belongs only to an explicit configure roll.
      # A normal agent update must not acquire a new apt/rclone failure mode.
      shared_data_root=\$(sudo sed -n 's/^DATA_ROOT=//p' /etc/platinum/host.env 2>/dev/null | tail -1)
      shared_data_root=\${shared_data_root:-/var/platinum/data}
      sudo env PT_REPO=/opt/platinum DATA_ROOT=\"\$shared_data_root\" \
        /opt/platinum/infra/scripts/reconcile-shared-volume-runtime.sh
      echo \"    Shared Volume runtime gate: pinned rclone/FUSE/AppArmor/slices ready\"
    fi
    # JuiceFS is an optional capability and obeys the same
    # preserve/configure/disable contract as the Shared Volume config above.
    # An ordinary binary roll carries no carrier, changes no unit and no
    # credential: it lands here only to say so.
    if [ \"\$volume_mode\" = configure ] && [ -n \"\$juicefs_carrier\" ]; then
      desired_juicefs_enabled=\$(sudo sed -n 's/^PT_JUICEFS_VOLUMES_ENABLED=//p' \"\$juicefs_carrier\" | tail -1)
      case \"\$desired_juicefs_enabled\" in 0|1) ;; *) echo \"    GATE FAIL: JuiceFS carrier enabled flag is invalid\"; exit 28;; esac
      if [ \"\$desired_juicefs_enabled\" != 1 ]; then
        echo \"    GATE FAIL: a configure carrier must enable JuiceFS; retraction belongs to disable mode\"; exit 28
      fi
      sudo /opt/platinum/infra/scripts/apply-host-juicefs-env.sh \"\$juicefs_carrier\" /etc/platinum/juicefs.env
      sudo rm -f -- \"\$juicefs_carrier\"
      sudo test ! -e \"\$juicefs_carrier\"
      juicefs_carrier=''
      mode=\$(sudo stat -c '%a' /etc/platinum/juicefs.env)
      [ \"\$mode\" = 600 ] || { echo \"    GATE FAIL: JuiceFS env is not mode 0600\"; exit 28; }
      echo \"    JuiceFS config gate: root-only carrier installed\"
      # Read the gate back from the file that was just written, on the host.
      # The deploy runner's copy is already gone by here, and a host that
      # refused part of the carrier must not be converged as if it had not.
      juicefs_enabled=\$(sudo sed -n 's/^PT_JUICEFS_VOLUMES_ENABLED=//p' /etc/platinum/juicefs.env 2>/dev/null | tail -1)
      if [ -n \"\$juicefs_deployment_roll\" ] && [ \"\$juicefs_enabled\" = 1 ]; then
        # Prerequisites converge BEFORE either agent binary is replaced, so a
        # first-enable failure leaves the running process and its on-disk
        # executable on the old known-good version.
        #
        # Bootstrap/join invokes the verified client itself. Install it before
        # the bootstrap identity gate so an existing host's first Development
        # enable can receive the CP-owned format/enrollment command.
        sudo bash /opt/platinum/infra/scripts/install-juicefs.sh
        # Existing Ubuntu 24.04 hosts did not run the fresh installer after the
        # JuiceFS feature was introduced. Reconcile and prove the narrow
        # fusermount3 local include before any mount unit is enabled.
        sudo env PT_JUICEFS_VOLUMES_ENABLED=1 PT_JUICEFS_ENVIRONMENT=${juicefs_expected_environment:-} DATA_ROOT=/var/platinum/data \
          /opt/platinum/infra/scripts/configure-fusermount-apparmor.sh
      fi
    elif [ \"\$volume_mode\" = disable ] && sudo test -f /etc/platinum/juicefs.env; then
      # A feature-off roll must not strand a guest-visible export while deleting
      # its credentials. Any attachment state, scoped virtiofsd, or bind beneath
      # this dedicated root is a fail-closed recovery fence.
      juicefs_attachment_root=/var/lib/platinum/juicefs/attachments
      if sudo test -d \"\$juicefs_attachment_root\" && sudo find \"\$juicefs_attachment_root\" -mindepth 1 -maxdepth 2 -type f -name '*.json' -print -quit | grep -q .; then
        echo \"    GATE FAIL: JuiceFS attachment evidence remains; refusing disable and credential removal\"; exit 28
      fi
      if sudo systemctl list-units --all --type=scope --no-legend 'pt-svjfs-*' 2>/dev/null | grep -q .; then
        echo \"    GATE FAIL: JuiceFS virtiofsd scope remains; refusing disable and credential removal\"; exit 28
      fi
      if sudo findmnt -R -n -o TARGET \"\$juicefs_attachment_root\" 2>/dev/null | grep -F \"\$juicefs_attachment_root/\" -q; then
        echo \"    GATE FAIL: JuiceFS bind export remains; refusing disable and credential removal\"; exit 28
      fi
      # Stop with the OLD EnvironmentFile still in place, before it is replaced
      # by the retracted one. Otherwise ExecStop skips the JuiceFS flush unmount
      # and a credential-bearing FUSE client could survive feature disable.
      if sudo systemctl list-unit-files --no-legend platinum-juicefs-health.timer 2>/dev/null | grep -q '^platinum-juicefs-health.timer'; then
        sudo systemctl stop platinum-juicefs-health.timer
        sudo systemctl disable platinum-juicefs-health.timer
      fi
      # The metadata backup timer holds the same credentials and must stop
      # before they are retracted, for the same reason.
      if sudo systemctl list-unit-files --no-legend platinum-juicefs-meta-backup.timer 2>/dev/null | grep -q '^platinum-juicefs-meta-backup.timer'; then
        sudo systemctl stop platinum-juicefs-meta-backup.timer
        sudo systemctl disable platinum-juicefs-meta-backup.timer
      fi
      if sudo systemctl list-unit-files --no-legend platinum-juicefs-mount.service 2>/dev/null | grep -q '^platinum-juicefs-mount.service'; then
        sudo systemctl stop platinum-juicefs-mount.service || { echo \"    GATE FAIL: JuiceFS flush/unmount did not complete; credentials retained\"; exit 28; }
        sudo systemctl is-active --quiet platinum-juicefs-mount.service && { echo \"    GATE FAIL: JuiceFS mount is still active after bounded stop\"; exit 28; }
        sudo systemctl disable platinum-juicefs-mount.service
      fi
      # apply-host-juicefs-env.sh has no --clear: its retraction path accepts a
      # carrier holding exactly PT_JUICEFS_VOLUMES_ENABLED=0. Build that one
      # line root-only, in the root-only config directory.
      juicefs_retraction=\$(sudo mktemp /etc/platinum/juicefs-retract.XXXXXX)
      sudo chmod 0600 \"\$juicefs_retraction\"
      printf 'PT_JUICEFS_VOLUMES_ENABLED=0\n' | sudo tee \"\$juicefs_retraction\" >/dev/null
      sudo /opt/platinum/infra/scripts/apply-host-juicefs-env.sh \"\$juicefs_retraction\" /etc/platinum/juicefs.env
      sudo rm -f -- \"\$juicefs_retraction\"
      sudo test ! -e \"\$juicefs_retraction\"
      mode=\$(sudo stat -c '%a' /etc/platinum/juicefs.env)
      [ \"\$mode\" = 600 ] || { echo \"    GATE FAIL: JuiceFS env is not mode 0600\"; exit 28; }
      residual=\$(sudo grep -c '^PT_JUICEFS_' /etc/platinum/juicefs.env)
      [ \"\$residual\" -eq 1 ] || { echo \"    GATE FAIL: JuiceFS config still present after explicit disable\"; exit 28; }
      sudo rm -f /etc/platinum/juicefs-meta-password
      echo \"    JuiceFS disabled: mount/timer stopped and host credentials removed\"
    else
      echo \"    JuiceFS config: preserved (optional capability is outside this roll)\"
    fi

    # Install from /tmp/pt-staging/dist, NOT /opt/platinum/dist. The rsync
    # above carries --filter='protect dist' (to avoid wiping host-side dist
    # cruft), which also means /opt/platinum/dist stays at whatever was
    # there last — the freshly-built laptop binaries land in /tmp/pt-staging
    # only. Reading from there is the only way the new binaries actually
    # ship to the host.
    if [ -s /tmp/pt-staging/dist/invm-agent ]; then
      sudo install -m 0755 /tmp/pt-staging/dist/invm-agent /var/platinum/data/builds/invm-agent
    fi
    # Static RX-stall keepalive — template builds bake it into every rootfs
    # (template-from-docker.sh), freeing the keepalive from its python3
    # dependency. Optional: older bundles don't carry it.
    if [ -s /tmp/pt-staging/dist/pt-ka ]; then
      sudo install -m 0755 /tmp/pt-staging/dist/pt-ka /var/platinum/data/builds/pt-ka
    fi
    # The systemd unit ExecStart=/usr/local/bin/host-agent — must refresh
    # in lockstep with the source tree under /opt/platinum, otherwise the
    # running daemon stays on an older build (silent drift) while every
    # template rebuild bakes the new invm-agent into the rootfs.
    if [ -s /tmp/pt-staging/dist/host-agent ]; then
      sudo install -m 0755 /tmp/pt-staging/dist/host-agent /usr/local/bin/host-agent
    fi
    # Hand Cloud Hypervisor an ELF vmlinux, not a bzImage. A bzImage makes the
    # GUEST decompress ~15 MB into ~66 MB on its single vCPU at EVERY boot —
    # measured 720 ms to guest-ready versus 552 ms for the identical kernel
    # staged decompressed (us-east, 5 boots each). get-vmlinux.sh converts what
    # is already staged, in place, keeping the bzImage beside it, so a roll is
    # all an existing host needs. Idempotent, and never fatal: a host that
    # cannot decompress keeps booting the bzImage exactly as before.
    if [ -f /var/platinum/data/templates/_kernel/vmlinux ]; then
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

    # cgroup CPU-protection slices (pt-vms.slice shelters CH+virtiofsd, pt-builds.slice
    # caps build CPU). The host-agent's initLaunchMode() probes these at startup and
    # falls back to NO protection (the #73 virtiofsd-starvation boot bug) if they're
    # not loaded. They were hand-installed on node-1 and never wired into bring-up, so
    # a fresh host or a rebooted one silently lost the shield. Install + daemon-reload
    # BEFORE the restart so the agent's next probe finds them loaded. Idempotent
    # (install overwrites; slices are inert until a systemd-run --slice references them).
    sudo install -m 0644 /opt/platinum/infra/systemd/pt-vms.slice /opt/platinum/infra/systemd/pt-builds.slice /etc/systemd/system/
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
      /opt/platinum/infra/systemd/platinum-edge-proxy-alert.service \
      /etc/systemd/system/
    if [ \"\$volume_mode\" = configure ] && [ -n \"\$juicefs_deployment_roll\" ] && [ \"\$juicefs_enabled\" = 1 ]; then
      sudo install -m 0644 \
        /opt/platinum/infra/systemd/platinum-juicefs-bootstrap.service \
        /opt/platinum/infra/systemd/platinum-juicefs-mount.service \
        /opt/platinum/infra/systemd/platinum-juicefs-health.service \
        /opt/platinum/infra/systemd/platinum-juicefs-health.timer \
        /opt/platinum/infra/systemd/platinum-juicefs-meta-backup.service \
        /opt/platinum/infra/systemd/platinum-juicefs-meta-backup.timer \
        /opt/platinum/infra/systemd/platinum-juicefs-meta-backup-alert.service /etc/systemd/system/
      sudo install -m 0644 /opt/platinum/infra/systemd/platinum-juicefs.logrotate /etc/logrotate.d/platinum-juicefs
      # The units ExecStart these helpers straight out of the synced tree, and
      # rsync reproduces their non-executable repository mode and the deploy
      # user's ownership. GNU install cannot fix that here: source and
      # destination are the same path, which it refuses outright as the same
      # file, aborting the whole roll. The helper below owns the one list of
      # root-executed scripts, shared with the fresh-host installer.
      sudo PT_REPO=/opt/platinum /opt/platinum/infra/scripts/own-root-juicefs-scripts.sh
    fi
    sudo systemctl daemon-reload
    if [ \"\$volume_mode\" = configure ] && [ -n \"\$juicefs_deployment_roll\" ] && [ \"\$juicefs_enabled\" = 1 ]; then
      sudo systemctl enable platinum-juicefs-mount >/dev/null
      sudo systemctl enable --now platinum-juicefs-health.timer >/dev/null
      sudo systemctl enable --now platinum-juicefs-meta-backup.timer >/dev/null
    fi
    if [ \"\$volume_mode\" = configure ] && [ -n \"\$juicefs_deployment_roll\" ] && [ \"\$juicefs_enabled\" = 1 ] && sudo test -s /var/lib/platinum/juicefs/bootstrap.json; then
      # Never restart the shared root FUSE client from a host roll. A live
      # bind export and virtiofs transport are pinned to the exact mount
      # generation; only the host-agent's fenced CP recovery protocol may
      # quiesce, repair and rebuild it.
      if sudo systemctl is-active --quiet platinum-juicefs-mount; then
        echo \"    JuiceFS mount gate: existing root client retained without restart\"
      else
        echo \"    JuiceFS root mount is inactive: host remains v0 pending CP-owned guarded recovery\"
      fi
    elif [ \"\$volume_mode\" = configure ] && [ -n \"\$juicefs_deployment_roll\" ] && [ \"\$juicefs_enabled\" = 1 ]; then
      echo \"    JuiceFS bootstrap pending: host remains v0 until the CP-owned bootstrap command succeeds\"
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

    # Repair incomplete running-kernel module packages before the first agent
    # restart. The restart installs audit-mode counters with the current binary.
    # Promotion reads those counters only after VM recovery passes below.
    if [ \"${PT_PROMOTE_SECRET_CARRIER:-0}\" = \"1\" ]; then
      sudo /opt/platinum/infra/scripts/ensure-host-netfilter.sh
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
      echo \"    GATE FAIL: reading /proc did not finish in 20s - a task here is stuck in uninterruptible I/O; recover the host, then roll it\"; exit 32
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
    live_vms() { pgrep -af '[c]loud-hypervisor' 2>/dev/null | grep -oE '/vms/sbx_[A-Za-z0-9]+/api[.]sock' | sed -e 's#^/vms/##' -e 's#/api[.]sock##' | sort -u; }
    restart_epoch=\$(date +%s)
    pre_ch=\$(pgrep -cf cloud-hypervisor || echo 0)
    pre_vms=\$(live_vms)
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
      agent_processes=\$(pgrep -xc host-agent 2>/dev/null || true)
      agent_processes=\${agent_processes:-0}
      [ \"\$agent_processes\" -eq 1 ] && break
      sleep 1
    done
    if [ \"\$agent_processes\" -ne 1 ]; then
      pgrep -af '[h]ost-agent' || true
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
    if [ -n \"\$expected_shared_fingerprint\" ]; then
      shared_cap_line=\"\"
      for _ in \$(seq 1 24); do
        shared_cap_line=\$(journalctl -u platinum-host-agent --since \"@\$restart_epoch\" --no-pager 2>/dev/null \\
          | grep '\[shared-volume\] capability heartbeat accepted:' | tail -1)
        [ -n \"\$shared_cap_line\" ] && break
        sleep 1
      done
      expected_shared_line=\"sharedVolumeV=1 storageFingerprint=\$expected_shared_fingerprint gatewayV=\$expected_shared_gateway_v\"
      if ! printf '%s\n' \"\$shared_cap_line\" | grep -Fq \"\$expected_shared_line\"; then
        printf '%s\n' \"\$shared_cap_line\"
        echo \"    GATE FAIL: control plane did not accept the exact fresh Shared Volume capability\"; exit 29
      fi
      if [ \"\$expected_shared_gateway_v\" = 0 ] && ! printf '%s\n' \"\$shared_cap_line\" | grep -Fq 'gatewayFingerprint=null'; then
        printf '%s\n' \"\$shared_cap_line\"
        echo \"    GATE FAIL: Shared Volume gateway advertised unexpectedly while the rollout requires v0\"; exit 30
      fi
      echo \"    Shared Volume capability gate: CP accepted v1 with exact storage fingerprint; gateway v\$expected_shared_gateway_v\"
    fi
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
    # cloud-hypervisor, virtiofsd, invm-agent, kernel, builder, podman, zstd,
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
    post_ch=\$(pgrep -cf cloud-hypervisor || echo 0)
    post_vms=\$(live_vms)
    # Ten seconds of slack before the restart: a stop dispatched by the old
    # agent just before it went down still counts as a stop.
    window_journal=\$(journalctl -u platinum-host-agent --since \"@\$((restart_epoch - 10))\" --no-pager 2>/dev/null)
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
    lost=0; excused=0; lost_ids=\"\"
    for s in \$pre_vms; do
      printf '%s\n' \"\$post_vms\" | grep -qxF \"\$s\" && continue
      why=\"\"
      for op in stop delete archive transfer; do
        if printf '%s\n' \"\$window_journal\" | grep -qF \"op=sandbox.\$op sbx=\$s\"; then why=\$op; break; fi
      done
      if [ -n \"\$why\" ]; then excused=\$((excused + 1)); else lost=\$((lost + 1)); lost_ids=\"\$lost_ids \$s\"; fi
    done
    echo \"    vm gate: \$(printf '%s\n' \"\$pre_vms\" | grep -c . || true) session VM(s) before, \$(printf '%s\n' \"\$post_vms\" | grep -c . || true) after; \$excused ended by a stop/delete command, \$lost unexplained\"
    if [ \"\$lost\" -gt 1 ]; then
      echo \"    GATE FAIL: VM count collapsed \$pre_ch→\$post_ch — restart KILLED VMs:\$lost_ids (check KillMode=process / pt-vms.slice and the recovery journal)\"; exit 12
    fi
    if [ \"${PT_PROMOTE_SECRET_CARRIER:-0}\" = \"1\" ]; then
      # Source IP identifies the tenant at the egress proxy. The helper refuses
      # any missing or non-zero spoof counter before it enables enforcement.
      promote_out=\$(sudo /opt/platinum/infra/scripts/promote-host-secret-carrier.sh)
      printf '%s\n' \"\$promote_out\"
      carrier_pre_ch=\$post_ch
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
      carrier_post_ch=\$(pgrep -cf cloud-hypervisor || echo 0)
      carrier_rec_line=\$(journalctl -u platinum-host-agent --since \"@\$carrier_restart_epoch\" --no-pager 2>/dev/null \
        | grep -oE 'recovered [0-9]+ in-flight VMs' | tail -1)
      carrier_chain=\$(sudo nft list chain bridge pt_l2_v1 antispoof 2>/dev/null || true)
      carrier_rule_count=\$(printf '%s\n' \"\$carrier_chain\" | grep -cE ' counter name .* drop$' || true)
      if [ -z \"\$carrier_rec_line\" ]; then
        echo \"    GATE FAIL: VM recovery did not complete after secret-carrier restart\"; exit 18
      fi
      if [ \"\$carrier_rule_count\" -ne 3 ]; then
        printf '%s\n' \"\$carrier_chain\"
        echo \"    anti-spoof diagnostics: bridge ports\"
        sudo find /sys/class/net/pt-br0/brif -mindepth 1 -maxdepth 1 -printf '%f\n' 2>/dev/null | sort || true
        echo \"    anti-spoof diagnostics: tap_ip set\"
        sudo nft list set bridge pt_l2_v1 tap_ip 2>/dev/null || true
        echo \"    anti-spoof diagnostics: recent l2iso journal\"
        journalctl -u platinum-host-agent --since \"@\$carrier_restart_epoch\" --no-pager 2>/dev/null \
          | grep 'l2iso:' | tail -20 || true
        echo \"    GATE FAIL: anti-spoof enforcement read-back found \$carrier_rule_count drop rule(s), expected 3\"; exit 19
      fi
      carrier_min_ch=\$((carrier_pre_ch - 1))
      if [ \"\$carrier_pre_ch\" -gt 0 ] && [ \"\$carrier_post_ch\" -lt \"\$carrier_min_ch\" ]; then
        echo \"    GATE FAIL: secret-carrier restart collapsed VM count \$carrier_pre_ch→\$carrier_post_ch\"; exit 20
      fi
      # Wait through one regular heartbeat after the synchronous startup beat.
      # The nft read-back above proves kernel state. This line proves the host
      # process combined that state with its hardening result, sent secretsV=2,
      # and received a successful response from the authoritative CP writer.
      sleep 6
      carrier_cap_line=\$(journalctl -u platinum-host-agent --since \"@\$carrier_restart_epoch\" --no-pager 2>/dev/null \
        | grep '\[secrets\] capability heartbeat accepted: secretsV=' | tail -1)
      if ! printf '%s\n' \"\$carrier_cap_line\" | grep -q 'secretsV=2\$'; then
        printf '%s\n' \"\$carrier_cap_line\"
        echo \"    capability diagnostics: recent secret and l2iso transitions\"
        journalctl -u platinum-host-agent --since \"@\$carrier_restart_epoch\" --no-pager 2>/dev/null \
          | grep -E '\[secrets\]|l2iso:' | tail -30 || true
        echo \"    GATE FAIL: control plane did not accept protected-secret capability secretsV=2\"; exit 21
      fi
      echo \"    secret capability gate: control plane accepted secretsV=2\"

      # A startup-only success is insufficient. ensureAntispoof performs its
      # authoritative TAP/set reconciliation every 60 seconds. A host can
      # advertise secretsV=2 during boot, lose an uncovered TAP on the first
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
      echo \"    secret capability stability gate: secretsV=2 survived a full anti-spoof reconciliation\"
      echo \"    secret carrier gate: anti-spoof enforcement read-back confirmed 3 drop rules; \$carrier_post_ch CH proc(s) intact\"
    fi
    echo \"    GATE PASS: host-agent active, recovery ran (re-adopted \$recovered session VM(s)), \$post_ch CH proc(s) intact\"
  " || {
    cleanup_active_remote_carriers
    abort "$H failed health gate (ssh/gate exit non-zero)"
  }
  # The remote apply block deletes each carrier and verifies its absence before
  # returning success. Only then may this process forget the exact /tmp names.
  remote_volume_env=""
  remote_juicefs_env=""
  active_carrier_host=""
  ok "$H rolled and gated healthy"
  echo
done

ok "deploy-hosts.sh complete — all hosts rolled and passed the health gate"
