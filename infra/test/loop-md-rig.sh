#!/usr/bin/env bash
# Loop-backed md array + full managed enrollment, on any Linux box with no
# spare hardware.
#
# WHY THIS EXISTS
# ---------------
# The happy path of device-mode enrollment — mkfs, fstab, mount, the marker,
# the systemd unit, the unprivileged platinum-cache user — could not be
# exercised anywhere. Every dev box's disks are OS members, so the guards
# (correctly) refuse them, and the only thing anyone could test was the
# refusals. A P0 shipped straight to hardware as a direct result: the marker
# was written root-owned 0600 while the agent runs as platinum-cache with an
# empty CapabilityBoundingSet, so its own post-boot check could never read it
# and every node would have been dead on arrival.
#
# So this builds a real array out of loop devices and runs the REAL managed
# enrollment against it: real mkfs on the md, real fstab entry, real systemd
# units, real service account, real marker, real registration.
#
# WHY THE OVERRIDE
# ----------------
# The installer refuses loop-backed members by default, because a loop device
# has no capacity boundary of its own — claiming "all of it" claims whatever
# holds the backing file. PT_CACHE_INSTALL_ALLOW_LOOP_MEMBERS=1 is the one
# documented door through that refusal, it logs loudly at both phases, and it
# exists for this script. It is a door, not a hole: it must be set in the
# environment of the install itself, no plan or control plane can set it, and
# every other guard (O_EXCL, not-mounted, no-holders, OS member closure,
# signature) still applies in full.
#
# WHY THE IMAGES MUST BE NON-SPARSE
# ---------------------------------
# `fallocate -l` reserves the blocks up front, so the loop device's capacity is
# pre-paid. A sparse image (dd seek, truncate) lets the array claim capacity the
# host filesystem does not have, and the cache then fills it until the HOST runs
# out of space — which is the failure mode the loop refusal is there to prevent,
# reproduced by the rig meant to test around it. The script verifies the
# allocation rather than trusting the flag.
#
# WHAT A LOOP RIG CANNOT PROVE
# ----------------------------
# Loop devices do not survive a reboot: nothing re-runs losetup, so the array
# cannot reassemble on its own. That means --reboot-check proves the parts that
# are ours — the marker survives on the filesystem, the storage guard passes
# after a boot, the fstab entry mounts by UUID, and the agent comes back — but
# NOT that a real NVMe array is reassembled by that box's initramfs. Nothing off
# the operator's own hardware can prove that. The --break-array scenario is the
# other half, and it is the one that matters more: it proves what happens when
# the array does NOT come back.
#
# USAGE
#   sudo infra/test/loop-md-rig.sh \
#     --control-plane-url https://cp.example.internal \
#     --admin-token pt_live_... \
#     [--node cache_rig12345] [--region rig] [--size-gib 2] [--level 0] [--keep]
#     [--scenario happy|m1|m5|inodes|clamp|clamp10x|signature|homehost]
#
#   sudo infra/test/loop-md-rig.sh --break-array      # after a --keep run
#   sudo infra/test/loop-md-rig.sh --reboot-check     # after a reboot
#   sudo infra/test/loop-md-rig.sh --teardown-only
#
# SCENARIOS
#   happy      the original end-to-end enrollment (default)
#   m1         happy, plus: the filesystem really was made with -m 1, and the
#              measured watermarks landed at 0.92/0.89
#   m5         the array is pre-formatted `-m 5` with our own label, so phase 2
#              re-adopts it — the watermarks must fall back to 0.80/0.70 with a
#              logged reason, and NOT because of what mode the install ran in
#   inodes     the array is pre-formatted `-N 4096` with our own label — the
#              re-adopted filesystem cannot clear the inode invariant, so it
#              also falls back, and the node still serves
#   clamp      the plan asks for slightly more than mkfs left behind — the
#              install clamps, says so, and registers the clamped value
#   clamp10x   the plan asks for ten times the array — the install refuses
#              VISIBLY (a failed stage in the panel), rather than clamping a
#              3.85 TB budget down to 100 GB behind the operator's back
#   signature  the array carries somebody else's filesystem — approval is
#              refused before phase 2 and the one-time token is NOT consumed
#   homehost   the array is assembled under another host's homehost — approval
#              is refused, naming mdadm --assemble --update=homehost
#
# The admin token is used ONLY from this script, to mint the discovery token
# and to approve the plan — the two steps a human does in the panel. It is
# never written to disk and never passed on a command line to another process.
set -euo pipefail

RIG_DIR=/var/tmp/platinum-loop-md-rig
CONTROL_PLANE_URL=''
ADMIN_TOKEN=''
NODE_ID=''
REGION=rig
SIZE_GIB=2
RAID_LEVEL=0
KEEP=0
TEARDOWN_ONLY=0
REBOOT_CHECK=0
BREAK_ARRAY=0
CAPACITY_GIB=''
SCENARIO=happy
FS_LABEL=ptcache
TEST_LOOPBACK_ADDRESS=''

die() { printf 'loop-md-rig: %s\n' "$*" >&2; exit 1; }
log() { printf 'loop-md-rig: %s\n' "$*"; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --control-plane-url) CONTROL_PLANE_URL="$2"; shift 2 ;;
    --admin-token) ADMIN_TOKEN="$2"; shift 2 ;;
    --node) NODE_ID="$2"; shift 2 ;;
    --region) REGION="$2"; shift 2 ;;
    --size-gib) SIZE_GIB="$2"; shift 2 ;;
    --level) RAID_LEVEL="$2"; shift 2 ;;
    --capacity-gib) CAPACITY_GIB="$2"; shift 2 ;;
    --scenario) SCENARIO="$2"; shift 2 ;;
    --test-loopback-address) TEST_LOOPBACK_ADDRESS="$2"; shift 2 ;;
    # The two spellings the plan names these by, kept as aliases so the
    # scenario list and the plan read the same.
    --m1-check) SCENARIO=m1; shift ;;
    --m5-check) SCENARIO=m5; shift ;;
    --keep) KEEP=1; shift ;;
    --reboot-check) REBOOT_CHECK=1; shift ;;
    --break-array) BREAK_ARRAY=1; shift ;;
    --teardown-only) TEARDOWN_ONLY=1; shift ;;
    -h|--help) sed -n '1,90p' "$0"; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done

[ "$(id -u)" -eq 0 ] || die 'must run as root: it creates loop devices, an md array, and systemd units'
[ "$(uname -s)" = Linux ] || die 'Linux only — this drives losetup, mdadm and systemd'
for cmd in losetup mdadm fallocate python3 curl systemctl findmnt lsblk stat blkid ip \
           runuser journalctl mountpoint udevadm mkfs.ext4 awk du; do
  command -v "$cmd" >/dev/null 2>&1 || die "missing required command: $cmd"
done

case "$SCENARIO" in
  happy|m1|m5|inodes|clamp|clamp10x|signature|homehost) ;;
  *) die "unknown --scenario: $SCENARIO" ;;
esac

fail=0
check() { if eval "$2"; then log "OK   $1"; else log "FAIL $1"; fail=1; fi; }

# Do not put `journalctl | grep -q` inside check(): with pipefail enabled,
# grep's early success closes the pipe and journalctl can return SIGPIPE. That
# turns a passing assertion into a false failure. Materialise the bounded
# journal first, then search a regular file.
journal_has() {
  local unit="$1" pattern="$2"; shift 2
  local out="$RIG_DIR/journal-${unit//[^A-Za-z0-9_.-]/_}.log"
  # Unit names are reused between rig runs.  Searching a fixed `-n 200`
  # window therefore turns an earlier, deliberately-refusing run into a false
  # failure of this healthy one.  The rig owns this timestamp, so scope every
  # normal assertion to this invocation.
  journalctl -u "$unit" --since "$(cat "$RIG_DIR/journal-since")" --no-pager "$@" > "$out" 2>/dev/null || return 1
  grep -qiE "$pattern" "$out"
}

# ── teardown ───────────────────────────────────────────────────────────────
# Ordered the only way that works: stop the services holding the filesystem,
# unmount, stop the array, detach the loops, then remove the images. Every step
# is best-effort so a partially-built rig still tears all the way down, and
# every step is safe to repeat.
teardown() {
  log 'tearing the rig down'
  systemctl stop platinum-cache-agent.service 2>/dev/null || true
  systemctl disable platinum-cache-agent.service 2>/dev/null || true
  systemctl stop platinum-cache-enroll.service 2>/dev/null || true
  systemctl disable platinum-cache-enroll.service 2>/dev/null || true
  # Added by this branch: the inverted-condition alert unit. Left enabled it
  # would fire on every boot of the test box, which is exactly the noise the
  # DEDICATED_MOUNT guard exists to prevent in production.
  systemctl stop platinum-cache-mount-missing.service 2>/dev/null || true
  systemctl disable platinum-cache-mount-missing.service 2>/dev/null || true
  umount /var/platinum/cache 2>/dev/null || true
  if [ -f "$RIG_DIR/array" ]; then
    mdadm --stop "$(cat "$RIG_DIR/array")" 2>/dev/null || true
  fi
  if [ -f "$RIG_DIR/loops" ]; then
    while IFS= read -r loop; do
      [ -n "$loop" ] && losetup -d "$loop" 2>/dev/null || true
    done < "$RIG_DIR/loops"
  fi
  # The installer's fstab entry names the array by UUID; it is nofail, so
  # leaving it would not wedge a boot, but leaving it is still litter.
  if [ -f "$RIG_DIR/fs-uuid" ] && [ -f /etc/fstab ]; then
    sed -i "\#UUID=$(cat "$RIG_DIR/fs-uuid")#d" /etc/fstab || true
  fi
  # Some external dev boxes have neither Tailscale nor RFC1918 addresses.
  # This rig-only alias lets the real inventory/approval path exercise the
  # private-endpoint contract without making a public cache listener valid.
  if [ -f "$RIG_DIR/test-loopback-address" ]; then
    read -r test_address test_interface < "$RIG_DIR/test-loopback-address" || true
    [ -n "${test_interface:-}" ] || test_interface=lo
    ip addr del "$test_address/32" dev "$test_interface" 2>/dev/null || true
  fi
  rm -rf "$RIG_DIR"
  rm -f /etc/platinum/cache-enroll-token /etc/platinum/cache-enroll.env
  systemctl daemon-reload 2>/dev/null || true
  log 'teardown complete'
}

if [ "$TEARDOWN_ONLY" -eq 1 ]; then
  teardown
  exit 0
fi

# ── the assertions a live, healthy node must satisfy ───────────────────────
# Shared by the initial run and by --reboot-check, so a reboot is held to
# exactly the same bar as the install.
assert_node_is_healthy() {
  local array="$1" node_id="$2"
  findmnt -n -o SOURCE /var/platinum/cache > "$RIG_DIR/mount-source" 2>/dev/null || true
  blkid -s UUID -o value "$array" > "$RIG_DIR/fs-uuid" 2>/dev/null || true

  check 'the array is mounted at the cache data root' \
    '[ "$(readlink -f "$(cat "$RIG_DIR/mount-source")")" = "$(readlink -f "'"$array"'")" ]'
  check 'the fstab entry addresses it by UUID with nofail' \
    'grep -qE "^UUID=$(cat "$RIG_DIR/fs-uuid")[[:space:]].*nofail" /etc/fstab'
  check 'the marker exists at the filesystem root' \
    '[ -f /var/platinum/cache/.platinum-cache-node ]'
  check 'the marker is root-owned mode 0644 (the agent runs unprivileged and must be able to read it)' \
    '[ "$(stat -c "%u %a" /var/platinum/cache/.platinum-cache-node)" = "0 644" ]'
  check 'the marker names this node' \
    '[ "$(head -n 1 /var/platinum/cache/.platinum-cache-node)" = "'"$node_id"'" ]'
  check 'the unprivileged service account can actually read the marker' \
    'runuser -u platinum-cache -- cat /var/platinum/cache/.platinum-cache-node >/dev/null'
  check 'the agent runs as platinum-cache' \
    '[ "$(systemctl show -p User --value platinum-cache-agent.service)" = platinum-cache ]'
  check 'the agent was told which filesystem to re-prove' \
    'grep -qx "PT_CACHE_STORAGE_GUARD_MOUNT=/var/platinum/cache" /etc/platinum/cache-agent.env'
  check 'the agent is not refusing to serve' \
    '! journal_has platinum-cache-agent "refusing to serve" -n 200'
  check 'the agent is active' \
    'systemctl is-active --quiet platinum-cache-agent.service'
  # The companion alert unit exists and is enabled, but must NOT have run: the
  # mount is there, so its inverted condition is unsatisfied.
  check 'the mount-missing alert unit is installed and enabled' \
    'systemctl is-enabled platinum-cache-mount-missing.service >/dev/null 2>&1'
  check 'the mount-missing alert did not fire while the mount is present' \
    '[ "$(systemctl show -p ExecMainStartTimestamp --value platinum-cache-mount-missing.service)" = "" ]'
}

# ── --reboot-check: what survived, or what was reported when it did not ────
if [ "$REBOOT_CHECK" -eq 1 ]; then
  [ -f "$RIG_DIR/expect" ] || die "no rig state in $RIG_DIR — run a scenario with --keep first"
  expect="$(cat "$RIG_DIR/expect")"
  node_id="$(cat "$RIG_DIR/node-id")"
  array="$(cat "$RIG_DIR/array")"

  if [ "$expect" = missing ]; then
    # The array did not come back. Everything below is what the operator must
    # be told, and until this branch none of it happened: systemd counts a
    # unit skipped by a failed condition as a SUCCESSFUL no-op, so the agent
    # was silently not started and no alert fired.
    log 'reboot-check: the array is expected to be absent'
    check 'the cache data root is not a mount point' \
      '! mountpoint -q /var/platinum/cache'
    check 'the cache agent was NOT started (its mount-point condition refused it)' \
      '! systemctl is-active --quiet platinum-cache-agent.service'
    check 'the agent unit is not in the failed state either — a skipped unit is a successful no-op, which is the whole problem' \
      '[ "$(systemctl is-failed platinum-cache-agent.service 2>/dev/null || true)" != failed ]'
    check 'the mount-missing alert unit RAN' \
      '[ -n "$(systemctl show -p ExecMainStartTimestamp --value platinum-cache-mount-missing.service)" ]'
  check 'the mount-missing alert reached its alert script' \
      'journal_has platinum-cache-mount-missing "cache-mount-missing|Started|Finished"'
    check 'the marker did not follow the mount onto the root filesystem' \
      '[ ! -e /var/platinum/cache/.platinum-cache-node ]'
  else
    log 'reboot-check: re-attaching the loop devices (they are not persistent; a real NVMe array is)'
    : > "$RIG_DIR/loops"
    for img in a b; do
      loop="$(losetup --find --show "$RIG_DIR/$img.img")" || die 'losetup failed'
      printf '%s\n' "$loop" >> "$RIG_DIR/loops"
    done
    mdadm --assemble --scan >/dev/null 2>&1 || true
    if [ ! -e "$array" ]; then
      # shellcheck disable=SC2046
      mdadm --assemble "$array" $(tr '\n' ' ' < "$RIG_DIR/loops") >/dev/null 2>&1 || true
    fi
    [ -e "$array" ] || die "the array $array did not reassemble from its loop members"
    udevadm settle --timeout=30 2>/dev/null || true
    mountpoint -q /var/platinum/cache || mount "$array" /var/platinum/cache
    systemctl start platinum-cache-agent.service
    for _ in $(seq 1 60); do
      systemctl is-active --quiet platinum-cache-agent.service && break
      sleep 1
    done
    assert_node_is_healthy "$array" "$node_id"
    # The point of the reboot: the guard re-proved the filesystem AFTER a boot,
    # from the marker that travelled on it, rather than from anything the
    # install predicted at the time.
    check 'the storage guard passed after the boot' \
      '! journal_has platinum-cache-agent "refusing to serve" -b'
  fi
  [ "$fail" -eq 0 ] || die 'one or more reboot checks failed'
  log 'loop-md-rig: reboot-check pass'
  exit 0
fi

# ── --break-array: the case the mount-missing alert exists for ─────────────
if [ "$BREAK_ARRAY" -eq 1 ]; then
  [ -f "$RIG_DIR/array" ] || die "no rig state in $RIG_DIR — run a scenario with --keep first"
  array="$(cat "$RIG_DIR/array")"
  log 'stopping the agent and the array, exactly as a dead member disk would'
  systemctl stop platinum-cache-agent.service 2>/dev/null || true
  umount /var/platinum/cache 2>/dev/null || true
  mdadm --stop "$array" 2>/dev/null || true
  while IFS= read -r loop; do
    [ -n "$loop" ] && losetup -d "$loop" 2>/dev/null || true
  done < "$RIG_DIR/loops"
  printf 'missing\n' > "$RIG_DIR/expect"

  # Driven here without waiting for a reboot: starting the agent must be a
  # SKIP, and starting the alert unit must be a RUN. That pair is the whole
  # mechanism, and it is asserted before the reboot rather than instead of it.
  systemctl reset-failed platinum-cache-mount-missing.service 2>/dev/null || true
  systemctl start platinum-cache-agent.service 2>/dev/null || true
  check 'starting the agent over an absent mount does not start it' \
    '! systemctl is-active --quiet platinum-cache-agent.service'
  check 'and does not fail it either — systemd calls a condition-skipped unit successful, which is why the alert unit has to exist' \
    '[ "$(systemctl is-failed platinum-cache-agent.service 2>/dev/null || true)" != failed ]'
  systemctl start platinum-cache-mount-missing.service 2>/dev/null || true
  check 'the mount-missing alert unit runs when the mount is absent' \
    '[ -n "$(systemctl show -p ExecMainStartTimestamp --value platinum-cache-mount-missing.service)" ]'
  check 'the mount-missing alert unit does NOT run while the mount is present (proved by the healthy run before this one)' \
    'grep -q "ConditionPathIsMountPoint=!/var/platinum/cache" /etc/systemd/system/platinum-cache-mount-missing.service'

  [ "$fail" -eq 0 ] || die 'one or more break-array checks failed'
  log 'now reboot the box and re-run with --reboot-check'
  log 'loop-md-rig: break-array pass'
  exit 0
fi

[ -n "$CONTROL_PLANE_URL" ] || die '--control-plane-url is required'
[ -n "$ADMIN_TOKEN" ] || die '--admin-token is required (used only here, to mint and to approve)'
[ -z "$NODE_ID" ] && NODE_ID="cache_rig$(python3 -c 'import secrets; print(secrets.token_hex(4))')"
[[ "$SIZE_GIB" =~ ^[1-9][0-9]*$ ]] || die '--size-gib must be a positive integer'

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
INSTALLER="$SCRIPT_DIR/../scripts/install-cache-node.sh"
[ -x "$INSTALLER" ] || die "installer not found or not executable: $INSTALLER"

if [ -e "$RIG_DIR" ]; then
  die "$RIG_DIR already exists — run with --teardown-only first"
fi
mkdir -p "$RIG_DIR"
date --iso-8601=seconds > "$RIG_DIR/journal-since"
printf '%s\n' "$NODE_ID" > "$RIG_DIR/node-id"
printf '%s\n' "$SCENARIO" > "$RIG_DIR/scenario"

if [ -n "$TEST_LOOPBACK_ADDRESS" ]; then
  [[ "$TEST_LOOPBACK_ADDRESS" =~ ^10\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$ ]] \
    || die '--test-loopback-address must be an RFC1918 10/8 IPv4 address'
  # The installer deliberately omits `lo` from reported bind candidates.
  # Put the ephemeral /32 on the active NIC instead so phase 1 inventories it
  # exactly as a private cache endpoint, then remove it in teardown.
  TEST_BIND_INTERFACE="$(ip route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i <= NF; i++) if ($i == "dev") { print $(i + 1); exit }}')"
  [ -n "$TEST_BIND_INTERFACE" ] || die 'could not determine an active interface for --test-loopback-address'
  ip addr add "$TEST_LOOPBACK_ADDRESS/32" dev "$TEST_BIND_INTERFACE" \
    || die "could not add test address $TEST_LOOPBACK_ADDRESS to $TEST_BIND_INTERFACE"
  printf '%s %s\n' "$TEST_LOOPBACK_ADDRESS" "$TEST_BIND_INTERFACE" > "$RIG_DIR/test-loopback-address"
fi

# ── 1. two NON-SPARSE images ───────────────────────────────────────────────
log "allocating 2 x ${SIZE_GIB} GiB non-sparse images under $RIG_DIR"
: > "$RIG_DIR/loops"
for img in a b; do
  fallocate -l "${SIZE_GIB}G" "$RIG_DIR/$img.img" \
    || die 'fallocate failed — the host filesystem must support real allocation (not tmpfs, not a sparse-only fs)'
  # Trust the allocation, not the flag: du reports blocks actually charged.
  # Default du reports allocated blocks. Do NOT use --apparent-size here: it
  # reports the logical length of a sparse file and would certify capacity the
  # host filesystem never paid for.
  allocated_kib="$(du -k "$RIG_DIR/$img.img" | awk '{print $1}')"
  want_kib=$((SIZE_GIB * 1024 * 1024))
  [ "$allocated_kib" -ge $((want_kib * 9 / 10)) ] \
    || die "$img.img is sparse ($allocated_kib KiB charged of $want_kib KiB) — loop capacity must be pre-paid"
done

for img in a b; do
  loop="$(losetup --find --show "$RIG_DIR/$img.img")" || die 'losetup failed'
  printf '%s\n' "$loop" >> "$RIG_DIR/loops"
  log "loop device: $loop"
done

# ── 2. the array ───────────────────────────────────────────────────────────
ARRAY=''
for candidate in /dev/md90 /dev/md91 /dev/md92 /dev/md93; do
  [ -e "$candidate" ] || { ARRAY="$candidate"; break; }
done
[ -n "$ARRAY" ] || die 'no free /dev/md9x name'
printf '%s\n' "$ARRAY" > "$RIG_DIR/array"

# The homehost scenario is the one thing that has to differ at CREATE time:
# --homehost=any is what makes an array reassemble on a box that has been
# renamed or reimaged, and an array created without it is pinned to whoever
# built it. udev then names it /dev/md/<host>:<name>, which is the fact the
# inventory reports.
declare -a MDADM_ARGS=(--create "$ARRAY" --run --level="$RAID_LEVEL" --raid-devices=2 --metadata=1.2)
if [ "$SCENARIO" = homehost ]; then
  MDADM_ARGS+=(--homehost=ptrigforeign --name=cache)
else
  MDADM_ARGS+=(--homehost=any)
fi
# shellcheck disable=SC2046
mdadm "${MDADM_ARGS[@]}" $(tr '\n' ' ' < "$RIG_DIR/loops") \
  || die 'mdadm --create failed'
udevadm settle --timeout=30 2>/dev/null || true
log "array assembled: $ARRAY"

# ── 2b. pre-seed the array, for the scenarios that need it ─────────────────
# Every one of these is something a real box arrives with: a reinstall that
# left a filesystem behind, an older installer's -m 5 geometry, or an operator
# who tuned the inode count by hand.
case "$SCENARIO" in
  m5)
    log 'pre-formatting the array with ext4 -m 5 under OUR label, so phase 2 re-adopts it'
    mkfs.ext4 -q -F -m 5 -L "$FS_LABEL" "$ARRAY" || die 'pre-format failed'
    ;;
  inodes)
    log 'pre-formatting the array with -N 4096 under OUR label, so phase 2 re-adopts it'
    mkfs.ext4 -q -F -N 4096 -L "$FS_LABEL" "$ARRAY" || die 'pre-format failed'
    ;;
  signature)
    log "pre-formatting the array with SOMEBODY ELSE'S filesystem"
    mkfs.ext4 -q -F -L notourcache "$ARRAY" || die 'pre-format failed'
    ;;
esac
udevadm settle --timeout=30 2>/dev/null || true

# The array's stable id, which is what a plan addresses it by. md-name-* is
# deliberately not used: it carries the hostname.
BY_ID=''
for _ in $(seq 1 20); do
  BY_ID="$(find /dev/disk/by-id -maxdepth 1 -name 'md-uuid-*' -exec sh -c '[ "$(readlink -f "$1")" = "$2" ] && echo "$1"' _ {} "$(readlink -f "$ARRAY")" \; 2>/dev/null | head -n 1)"
  [ -n "$BY_ID" ] && break
  sleep 1
done
[ -n "$BY_ID" ] || die "no /dev/disk/by-id/md-uuid-* link appeared for $ARRAY"
log "array by-id: $BY_ID"

ARRAY_SIZE_BYTES="$(lsblk -ndo SIZE -b "$ARRAY")"
[ -z "$CAPACITY_GIB" ] && CAPACITY_GIB=$((ARRAY_SIZE_BYTES / 1024 / 1024 / 1024 * 8 / 10))
[ "$CAPACITY_GIB" -ge 1 ] || die 'array is too small to enroll; use a larger --size-gib'

# The capacity the plan asks for. The panel now prefills the CEILING, so the
# 1-2% mkfs spends on the md data offset and ext4 metadata is exactly the
# shortfall the clamp exists to absorb; `clamp` asks for the whole device and
# `clamp10x` asks for ten times it.
CAPACITY_BYTES=$((CAPACITY_GIB * 1024 ** 3))
case "$SCENARIO" in
  clamp) CAPACITY_BYTES="$ARRAY_SIZE_BYTES" ;;
  clamp10x) CAPACITY_BYTES=$((ARRAY_SIZE_BYTES * 10)) ;;
esac

# ── 3. mint a discovery token ──────────────────────────────────────────────
api() {
  local method="$1" path="$2" body="${3:-}"
  local args=(--silent --show-error --fail-with-body -X "$method"
    -H "authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json'
    "$CONTROL_PLANE_URL$path")
  [ -n "$body" ] && args+=(--data-binary "$body")
  curl "${args[@]}"
}

# The same call, but keeping the body and the status of a REFUSAL — the
# signature and homehost scenarios are about what the control plane says no to.
api_status() {
  local method="$1" path="$2" body="${3:-}" out="$4"
  local args=(--silent --show-error -o "$out" -w '%{http_code}' -X "$method"
    -H "authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json'
    "$CONTROL_PLANE_URL$path")
  [ -n "$body" ] && args+=(--data-binary "$body")
  curl "${args[@]}"
}

log "minting a discovery token for $NODE_ID in region $REGION"
mint_out="$(api POST /v1/admin/cache-nodes/bootstrap-tokens \
  "$(python3 -c 'import json,sys; print(json.dumps({"node_id": sys.argv[1], "label": sys.argv[1], "region": sys.argv[2]}))' "$NODE_ID" "$REGION")")" \
  || die 'failed to mint an enrollment token'
TOKEN_ID="$(printf '%s' "$mint_out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')"
CTOK="$(printf '%s' "$mint_out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["token_returned_once"])')"
[ -n "$TOKEN_ID" ] && [ -n "$CTOK" ] || die 'mint response did not carry a token'

# ── 4. phase 1: real inventory, real handoff ───────────────────────────────
log 'running phase 1 (inventory + handoff) with the loop-member override'
printf '%s\n' "$CTOK" | PT_CACHE_INSTALL_ALLOW_LOOP_MEMBERS=1 \
  PT_CACHE_TEST_MAX_INDEX_ENTRIES=100000 \
  "$INSTALLER" --enroll --node "$NODE_ID" --control-plane-url "$CONTROL_PLANE_URL" --token-stdin \
  || die 'phase 1 failed'
CTOK=''

# ── 4b. --check-array agrees with the control plane, before any token is used
# It is read-only and needs neither a token nor a control plane, so it runs on
# every scenario and its verdict is compared against what approval then does.
log 'running the read-only preflight'
CHECK_OUT="$RIG_DIR/check-array.txt"
CHECK_RC=0
"$INSTALLER" --check-array "$ARRAY" > "$CHECK_OUT" 2>&1 || CHECK_RC=$?
cat "$CHECK_OUT"
check '--check-array reports the array by its own uuid link' \
  'grep -q "stable id:.*md-uuid-" "$CHECK_OUT"'
check '--check-array names the member disks' \
  'grep -q "^member ids:" "$CHECK_OUT"'
check '--check-array wrote nothing and used no token' \
  'grep -q "nothing was written, mounted or reported" "$CHECK_OUT"'
case "$SCENARIO" in
  signature)
    check '--check-array refuses the pre-seeded signature, before a token is spent' \
      '[ "'"$CHECK_RC"'" != 0 ] && grep -q "has_signature" "$CHECK_OUT"'
    check '--check-array names wipefs as the remedy' \
      'grep -q "wipefs -a" "$CHECK_OUT"'
    ;;
  homehost)
    check '--check-array refuses the foreign homehost' \
      '[ "'"$CHECK_RC"'" != 0 ] && grep -q "foreign_homehost" "$CHECK_OUT"'
    check '--check-array names the mdadm remedy' \
      'grep -q "update=homehost" "$CHECK_OUT"'
    ;;
  *)
    check '--check-array finds nothing wrong with a usable array' \
      '[ "'"$CHECK_RC"'" = 0 ]'
    ;;
esac

# ── 5. approve the plan, exactly as the panel would ────────────────────────
log 'waiting for the inventory to land, then approving an md plan'
INVENTORY=''
for _ in $(seq 1 60); do
  listing="$(api GET /v1/admin/cache-nodes)" || true
  # A heredoc supplies Python's stdin, so piping JSON into the same process
  # leaves json.load() at EOF. Keep the API response in the rig directory and
  # pass its path explicitly.
  printf '%s' "$listing" > "$RIG_DIR/cache-nodes.json"
  INVENTORY="$(python3 - "$TOKEN_ID" "$RIG_DIR/cache-nodes.json" <<'PY'
import json, sys
token_id = sys.argv[1]
data = json.load(open(sys.argv[2], encoding='utf-8'))
for node in data.get('nodes', []):
    if node.get('token_id') == token_id and node.get('inventory'):
        print(json.dumps(node['inventory']))
        break
PY
)"
  [ -n "$INVENTORY" ] && break
  sleep 2
done
[ -n "$INVENTORY" ] || die 'the box never reported an inventory'

# The inventory has to carry the facts the new refusals are computed from, or
# approval is deciding on data it does not have.
printf '%s' "$INVENTORY" > "$RIG_DIR/inventory.json"
check 'the inventory reports the array members with their disks, models and sizes' \
  'python3 -c "
import json,sys
inv=json.load(open(\"'"$RIG_DIR"'/inventory.json\"))
d=[x for x in inv[\"devices\"] if x.get(\"by_id\")==\"'"$BY_ID"'\"][0]
ms=d.get(\"members\") or []
assert ms, d
assert all(\"size_bytes\" in m for m in ms), ms
assert all(\"parent_model\" in m for m in ms), ms
"'
check 'the inventory reports whether the array is under a foreign homehost' \
  'python3 -c "
import json
inv=json.load(open(\"'"$RIG_DIR"'/inventory.json\"))
d=[x for x in inv[\"devices\"] if x.get(\"by_id\")==\"'"$BY_ID"'\"][0]
assert \"foreign_homehost\" in d, d
"'

PLAN_BODY="$(python3 - "$BY_ID" "$CAPACITY_BYTES" "$RIG_DIR/inventory.json" <<'PY'
import json, sys
by_id, capacity_bytes = sys.argv[1], int(sys.argv[2])
inv = json.load(open(sys.argv[3], encoding='utf-8'))
device = next((d for d in inv.get('devices', []) if d.get('by_id') == by_id), None)
if device is None:
    raise SystemExit(f'the array {by_id} is not in the reported inventory')
if device.get('kind') != 'md':
    raise SystemExit(f'{by_id} was not reported as an md device: {device!r}')
# Exactly what the admin panel sends: the member ids the BOX chose. For a
# loop-backed array those are kernel names (a loop device has no disk serial),
# and the box re-derives the identical list before it formats anything.
members = sorted({m.get('id') or m.get('parent_serial') or m.get('name') for m in device.get('members', [])} - {None, ''})
if not members:
    raise SystemExit('the array reported no members')
address = next((a['address'] for a in inv.get('addresses', []) if a.get('private')), None)
if not address:
    raise SystemExit('the box reported no private address to bind')
print(json.dumps({
    'target_kind': 'device',
    'device_by_id': device['by_id'],
    'device_serial': device.get('serial', ''),
    'device_wwn': device.get('wwn', ''),
    'device_model': device.get('model', ''),
    'device_size_bytes': device['size_bytes'],
    'device_members': members,
    'endpoint': f'https://{address}:8082',
    'capacity_bytes': capacity_bytes,
}))
PY
)" || die 'could not build a plan from the reported inventory'

APPROVE_OUT="$RIG_DIR/approve.json"
APPROVE_CODE="$(api_status POST "/v1/admin/cache-nodes/enrollments/$TOKEN_ID/plan" "$PLAN_BODY" "$APPROVE_OUT")"

# ── the scenarios that must be refused AT APPROVAL ─────────────────────────
# The point of moving these refusals to approval is that the one-time token is
# not consumed, so the operator fixes the array and approves again with the
# SAME token instead of re-minting.
if [ "$SCENARIO" = signature ] || [ "$SCENARIO" = homehost ]; then
  want_reason=has_signature
  [ "$SCENARIO" = homehost ] && want_reason=foreign_homehost
  cat "$APPROVE_OUT"
  check "approval refuses this array with $want_reason" \
    '[ "'"$APPROVE_CODE"'" = 400 ] && grep -q "'"$want_reason"'" "'"$APPROVE_OUT"'"'
  check 'the refusal names the command that fixes it' \
    'grep -qE "wipefs -a|update=homehost" "'"$APPROVE_OUT"'"'
  check 'the one-time token was NOT consumed — the same token can approve again once the array is fixed' \
    'api GET /v1/admin/cache-nodes | python3 -c "
import json,sys
d=json.load(sys.stdin)
row=[n for n in d[\"nodes\"] if n.get(\"token_id\")==\"'"$TOKEN_ID"'\"][0]
assert row[\"state\"] == \"awaiting_plan\", row[\"state\"]
"'
  check 'phase 2 never formatted anything' \
    '! mountpoint -q /var/platinum/cache'
  api DELETE "/v1/admin/cache-nodes/bootstrap-tokens/$TOKEN_ID" >/dev/null 2>&1 || true
  if [ "$KEEP" -eq 1 ]; then
    log "leaving the rig in place (--keep). tear it down with: $0 --teardown-only"
  else
    teardown
  fi
  [ "$fail" -eq 0 ] || die 'one or more checks failed'
  log "loop-md-rig: $SCENARIO pass"
  exit 0
fi

[ "$APPROVE_CODE" = 200 ] || { cat "$APPROVE_OUT"; die "plan approval was refused ($APPROVE_CODE)"; }
log 'plan approved; phase 2 is now formatting the array'

# ── 6. wait for the box to finish, then prove what it built ────────────────
enroll_state=''
for _ in $(seq 1 150); do
  systemctl is-active --quiet platinum-cache-agent.service && { enroll_state=active; break; }
  if [ "$(systemctl is-active platinum-cache-enroll.service 2>/dev/null)" = failed ]; then
    enroll_state=failed
    break
  fi
  sleep 2
done

# ── clamp10x: the refusal has to be VISIBLE, not a silent 40x downsize ─────
if [ "$SCENARIO" = clamp10x ]; then
  journalctl -u platinum-cache-enroll --no-pager -n 200 > "$RIG_DIR/enroll-journal.txt" || true
  check 'the install refused a capacity ten times the filesystem instead of clamping it' \
    '[ "'"$enroll_state"'" = failed ]'
  check 'and said why, naming both numbers' \
    'grep -q "by more than 10%" "$RIG_DIR/enroll-journal.txt"'
  check 'the failure reached the control plane, so the panel does not sit at "installing" forever' \
    'api GET /v1/admin/cache-nodes | python3 -c "
import json,sys
d=json.load(sys.stdin)
row=[n for n in d[\"nodes\"] if n.get(\"token_id\")==\"'"$TOKEN_ID"'\"][0]
assert row[\"state\"] == \"failed\", row
"'
  api DELETE "/v1/admin/cache-nodes/bootstrap-tokens/$TOKEN_ID" >/dev/null 2>&1 || true
  if [ "$KEEP" -eq 1 ]; then
    log "leaving the rig in place (--keep). tear it down with: $0 --teardown-only"
  else
    teardown
  fi
  [ "$fail" -eq 0 ] || die 'one or more checks failed'
  log 'loop-md-rig: clamp10x pass'
  exit 0
fi

[ "$enroll_state" = active ] || {
  journalctl -u platinum-cache-enroll --no-pager -n 80 || true
  die 'the cache agent never became active — see the journal above'
}

assert_node_is_healthy "$ARRAY" "$NODE_ID"
check 'the node registered in device storage mode' \
  'journal_has platinum-cache-enroll "managed cache node installed"'

# ── scenario-specific assertions ───────────────────────────────────────────
journalctl -u platinum-cache-enroll --no-pager -n 400 > "$RIG_DIR/enroll-journal.txt" || true
FS_BAVAIL="$(stat -f -c %a /var/platinum/cache)"
FS_BLOCKS="$(stat -f -c %b /var/platinum/cache)"
FS_INODES="$(stat -f -c %c /var/platinum/cache)"
ENTRY_CAP="$(awk -F= '/^PT_CACHE_MAX_INDEX_ENTRIES=/{print $2}' /etc/platinum/cache-agent.env)"
log "filesystem: bavail=$FS_BAVAIL blocks=$FS_BLOCKS inodes=$FS_INODES entry_cap=$ENTRY_CAP"

case "$SCENARIO" in
  happy|m1|clamp)
    # -m 1 landed, and the watermark was derived from measuring it rather than
    # from which branch of the installer ran.
    check 'the freshly formatted filesystem has at least 98% of its blocks available (mkfs -m 1)' \
      '[ $((FS_BAVAIL * 100)) -ge $((FS_BLOCKS * 98)) ]'
    check 'the measured watermarks were written as 0.92/0.89' \
      'grep -qx "PT_CACHE_HIGH_WATERMARK=0.92" /etc/platinum/cache-agent.env && grep -qx "PT_CACHE_LOW_WATERMARK=0.89" /etc/platinum/cache-agent.env'
    check 'the filesystem carries at least 1.5x the store entry cap in inodes' \
      '[ "$FS_INODES" -ge $((ENTRY_CAP * 3 / 2)) ]'
    ;;
  m5|inodes)
    # A filesystem we were HANDED. Nothing was reformatted, and the watermarks
    # fall back on evidence — not because storage_mode said "directory".
    check 'phase 2 re-adopted the pre-existing filesystem instead of reformatting it' \
      'grep -q "skipping mkfs" "$RIG_DIR/enroll-journal.txt"'
    check 'the watermarks fell back to 0.80/0.70' \
      'grep -qx "PT_CACHE_HIGH_WATERMARK=0.80" /etc/platinum/cache-agent.env && grep -qx "PT_CACHE_LOW_WATERMARK=0.70" /etc/platinum/cache-agent.env'
    check 'and the reason was logged, rather than the node quietly running conservatively' \
      'grep -q "eviction watermarks 0.80/0.70:" "$RIG_DIR/enroll-journal.txt"'
    check 'the node registered in device mode all the same, so the fallback is not keyed on storage_mode' \
      'grep -qx "PT_CACHE_STORAGE_GUARD_MOUNT=/var/platinum/cache" /etc/platinum/cache-agent.env'
    ;;
esac

if [ "$SCENARIO" = m5 ]; then
  check 'the re-adopted -m 5 filesystem really does hold back more than 2% of its blocks' \
    '[ $((FS_BAVAIL * 100)) -lt $((FS_BLOCKS * 98)) ]'
fi

if [ "$SCENARIO" = inodes ]; then
  check 'the re-adopted -N 4096 filesystem really does have far too few inodes' \
    '[ "$FS_INODES" -lt $((ENTRY_CAP * 3 / 2)) ]'
  # The anti-dark-node property: a filesystem that cannot hold the index still
  # serves reads. It must not have taken the node out of the region.
  check 'the node still serves rather than going dark' \
    'systemctl is-active --quiet platinum-cache-agent.service'
fi

if [ "$SCENARIO" = clamp ]; then
  check 'the install clamped the ceiling capacity to what mkfs actually left' \
    'grep -q "clamping capacity from" "$RIG_DIR/enroll-journal.txt"'
  check 'and registered the clamped value, not the plan value' \
    'python3 -c "
import subprocess
cap = int(open(\"/etc/platinum/cache-agent.env\").read().split(\"PT_CACHE_CAPACITY_BYTES=\")[1].split(chr(10))[0])
assert cap < '"$CAPACITY_BYTES"', cap
assert cap >= '"$CAPACITY_BYTES"' * 9 // 10, cap
"'
fi

if [ "$KEEP" -eq 1 ]; then
  printf 'mounted\n' > "$RIG_DIR/expect"
  log "leaving the rig in place (--keep)."
  log "  reboot, then: $0 --reboot-check"
  log "  or break it:  $0 --break-array"
  log "  tear down:    $0 --teardown-only"
else
  teardown
fi

[ "$fail" -eq 0 ] || die 'one or more checks failed'
log "loop-md-rig: $SCENARIO pass"
