#!/usr/bin/env bash
# Install the Platinum storage node — a disposable, GET-only read accelerator in
# front of the authoritative Scaleway S3 object store.
#
# WHAT THIS BOX BECOMES, AND WHAT IT DOES NOT
#
# It becomes a cache. It holds no authoritative state and no un-shipped write.
# Every write it receives is streamed straight to the provider and the
# provider's answer is returned verbatim, so losing this machine entirely — disk
# failure, fat-fingered wipe, the whole rack — loses zero bytes by construction
# (ADR-002). Nothing here needs draining, backing up, or replicating.
#
# THIS FILE IS SERVED BYTE-VERBATIM AND UNAUTHENTICATED
#
# It embeds NO secret. It is deliberately shaped after install-cache-node.sh and
# deliberately NOT after /install.sh, which is known to embed fleet root SSH
# material and object-storage credentials. Every credential this node ends up
# holding arrives in the REGISTER RESPONSE over TLS, is written to a 0600 file
# owned by the service account, and never appears in argv, in a unit file, in
# this script, or in the journal. Keep it that way: a secret added here is a
# secret published to the internet.
#
# TWO PHASES
#
#   Phase 1 (--enroll)      read-only. Probes the box, posts an inventory, hands
#                           the one-time token to disk 0600, installs and enables
#                           the phase-2 oneshot, and exits. Touches no disk
#                           beyond /etc/platinum and /etc/systemd/system.
#   Phase 2 (--apply-plan)  runs as a systemd oneshot. Polls for an
#                           admin-approved plan, re-verifies every claim the plan
#                           makes about the chosen target on the box itself,
#                           prepares that target, fetches the sha256-verified
#                           binary, installs the unit, registers, and deletes the
#                           token.
#
# TWO TARGET KINDS
#
#   device      the plan names a whole blank disk. Phase 2 formats it ext4,
#               adds an fstab entry and mounts it. The node owns that
#               filesystem outright and the agent's boot-drift guard is armed
#               against it.
#   directory   the plan names a subdirectory of a filesystem that is ALREADY
#               mounted — in practice the OS root. Phase 2 formats nothing,
#               mounts nothing and writes no fstab line; it creates one
#               directory and sizes the node against the space that filesystem
#               can spare. This is the only mode available on a box whose
#               disks are all already RAID1 members backing `/`, and breaking
#               that array for capacity is never the right trade. A plan may
#               also decline to name a number at all (capacity_mode=max), in
#               which case the node claims exactly the pool this box computes.
#
# The safety assertions for a device plan are a subset of install-cache-node.sh's
# device forensics: by-id addressing, OS-disk exclusion, mount/holder/PV/md-member
# exclusion, an exclusive open, and a signature gate. The cache installer's
# deeper closure walks (loop members, md parents, non-NVMe parents) are not
# reproduced here; a storage node is expected to be enrolled onto a disk that is
# already blank, and the signature gate refuses anything else unless an operator
# re-types the serial at this terminal.
#
# A directory plan has no disk to forensically clear, so its equivalent gate is
# arithmetic: see usable_directory_capacity_bytes. The node shares its
# filesystem with the OS, and the one failure mode that matters is filling the
# root disk out from under everything else on the box.
set -euo pipefail

BINARY_DEST=/usr/local/bin/platinum-storage-agent
UNIT_DEST=/etc/systemd/system/platinum-storage-agent.service
ALERT_UNIT_DEST=/etc/systemd/system/platinum-storage-agent-alert.service
DROPIN_DIR=/etc/systemd/system/platinum-storage-agent.service.d
ENROLL_UNIT_DEST=/etc/systemd/system/platinum-storage-enroll.service
ENROLL_APPLY_DEST=/usr/local/libexec/platinum-storage-enroll-apply
ENV_DEST=/etc/platinum/storage-agent.env
ENROLL_ENV_DEST=/etc/platinum/storage-enroll.env
ENROLL_TOKEN_DEST=/etc/platinum/storage-enroll-token
NODE_KEY_DEST=/etc/platinum/storage-node-api-key
UPSTREAM_CREDS_DEST=/etc/platinum/storage-upstream-credentials
LOCAL_CREDS_DEST=/etc/platinum/storage-local-credentials
# Same layout and the same permissions as install-cache-node.sh's data-plane
# material: the certificate is public and readable, the key is 0600 and owned
# by the service account, and neither is ever written anywhere else.
TLS_CERT_DEST=/etc/platinum/storage-data-plane-cert.pem
TLS_KEY_DEST=/etc/platinum/storage-data-plane-key.pem
# Same layout and the same permissions as install-cache-node.sh's data-plane
# material: the certificate is public and readable, the key is 0600 and owned
# by the service account, and neither is ever written anywhere else.
TLS_CERT_DEST=/etc/platinum/storage-data-plane-cert.pem
TLS_KEY_DEST=/etc/platinum/storage-data-plane-key.pem
SERVICE_USER=platinum-storage
STORAGE_MARKER_BASENAME=.platinum-storage-node
# The three kernel-owned trees build_inventory_json reads to answer "what is
# this device, and is the OS built out of it". Variables rather than literals,
# and never read from the environment: a test that sources this file reassigns
# them to a recorded copy of a real box's /sys and /dev/disk/by-id and gets the
# same answer this script would have got on that box, while nothing an operator
# can set in the environment of a root install can move them. Same reason and
# same shape as install-cache-node.sh's copies.
SYSFS_ROOT=/sys
DEV_DISK_BY_ID_DIR=/dev/disk/by-id
DEV_MD_DIR=/dev/md
# Same reasoning, for the three files the probe reads about the box itself.
# /proc/swaps is not cosmetic: swap is an OS role the mount table does not show,
# and a disk carrying it must come back is_os_disk.
OS_RELEASE_PATH=/etc/os-release
PROC_MEMINFO_PATH=/proc/meminfo
PROC_SWAPS_PATH=/proc/swaps
# Always /etc/fstab. A variable, and deliberately NOT read from the environment,
# only so infra/test/storage-node-loop-rig.sh — which sources this file — can
# exercise the real device-mode path against a loopback file without appending
# to the mount table of the machine running the test.
FSTAB_PATH=/etc/fstab
DEFAULT_MOUNT=/var/lib/platinum-storage
DEFAULT_DATA_ROOT=/var/lib/platinum-storage/objects
DEFAULT_FS_LABEL=pt-storage
# NOT 18048: that is the vsock-RPC port the control plane already dials on every
# host. Reusing it would break sandbox scheduling on any box that is both a
# compute host and a storage node.
DEFAULT_PORT=18055

CONTROL_PLANE_URL=''
NODE_ID_ARG=''
ENROLL_MODE=0
APPLY_PLAN_MODE=0
DRY_RUN=0
ALLOW_WIPE_SIGNATURES=0
TOKEN_MODE=''
INSTALL_TEMP_DIR=''
LISTEN_ADDR=''
LISTEN_PORT=''
POLL_TIMEOUT_SECONDS=3600
POLL_INTERVAL_SECONDS=10
POLL_LOG_INTERVAL_SECONDS=60
SPKI_PIN_HEX=''
CERT_SHA256_HEX=''

# Set from the approved plan in phase 2. 'device' is the default everywhere a
# target kind is absent: every plan written before directory mode existed is a
# device plan, and defaulting the other way would format a disk nobody chose.
TARGET_KIND=device
# How CAPACITY_BYTES was decided.
#
#   plan  a number a human typed and an admin approved. The box may clamp it
#         DOWN to what the filesystem can spare, and never raises it.
#   max   the plan declined to name a number and deferred to this box:
#         CAPACITY_BYTES is resolved here from usable_directory_capacity_bytes()
#         for the target that has just been validated, which is the most the
#         filesystem can spare with BOTH reserves already held back. It is a
#         maximum under the floor, never "all of it" — see the headroom block
#         above for what the floor protects.
#
# Absent means 'plan': every plan written before the sentinel existed names a
# number, and defaulting the other way would silently resize those installs.
CAPACITY_MODE=plan
# The data service an admin approved this box to run. Read out of the plan,
# never chosen here, and re-asserted at register so a box that came up running
# something else is refused before a node row exists.
SERVICE_KIND=''
# The filesystem the storage actually lands on: ext4 for a device target this
# script formatted, and whatever was already mounted for a directory one.
STORAGE_FSTYPE=''
# Where the agent actually writes. Device mode: the data root itself, which is
# a 0700 directory on the filesystem this node owns. Directory mode: a
# subdirectory of the data root, because the data root has to stay root-owned
# to carry a marker the unprivileged agent cannot forge.
STORAGE_ROOT=''
# The root-owned 0755 directory the enrollment marker lives in.
MARKER_DIR=''
# PT_STORAGE_GUARD_MOUNT. Empty disarms the agent's boot-drift guard, which is
# correct and required for directory mode: the guard re-proves that the node's
# filesystem is NOT an OS filesystem, and a directory-mode node's filesystem
# always is one. See storageguard.go's armed().
GUARD_MOUNT=''

# Paths the OS keeps for itself. Mirrors storageGuardOSRolePaths in
# hosts/host-agent/cmd/storage-agent/storageguard.go; this is the half that runs
# once, at install time, against the mount table as it is now.
OS_ROLE_PATHS=(/ /boot /boot/efi /var /var/log /var/lib /usr /etc /home /opt /srv /tmp /root)

# ── Directory mode: what the node may never take ─────────────────────────────
#
# A directory-mode data root must be a DEDICATED subdirectory: never one of the
# paths the OS is built out of, and never a mount point in its own right
# (pointing the node at a mount masks whatever else lands there and makes "is
# this disposable" unanswerable). This is the union of the control plane's
# DATA_ROOT_FORBIDDEN_EXACT and OS_ROLE_PATHS above, so an approval the panel
# would refuse is also refused here, on the box, where the plan is actually
# applied.
DATA_ROOT_FORBIDDEN_EXACT=(
  / /boot /boot/efi /dev /etc /home /media /mnt /opt /proc /root /run /srv /sys
  /tmp /usr /var /var/lib /var/log /var/platinum /var/platinum/data
)

# Filesystem types that back no persistable bytes on this box. A plan naming a
# mount of one of these is a plan to cache into RAM or into the kernel's own
# bookkeeping. Mirrors PSEUDO_FSTYPES in install-cache-node.sh; 'cgroup' is a
# prefix match there and here, everything else is exact.
PSEUDO_FSTYPES=(
  tmpfs devtmpfs overlay squashfs efivarfs proc sysfs devpts mqueue pstore bpf
  autofs securityfs debugfs tracefs configfs fusectl binfmt_misc rpc_pipefs
  nsfs hugetlbfs ramfs selinuxfs resctrl
)

# ── Directory mode: headroom, and what each number protects ──────────────────
#
# The whole point of directory mode is that the node is a GUEST on a filesystem
# something else owns. Two independent reserves come off the top, and the node
# is never sized to more than what is left:
#
#   STORAGE_NODE_MIN_FREE_GIB  an ABSOLUTE floor, in GiB. Protects the things
#                              that need a fixed amount of room regardless of
#                              how big the disk is: the journal, an apt/dnf
#                              upgrade unpacking a kernel, a core dump, the
#                              working set of whatever else runs on this box.
#                              64 GiB is deliberately generous — this node
#                              holds nothing authoritative (ADR-002), so every
#                              byte of doubt is spent on the OS, not the cache.
#   STORAGE_NODE_MIN_FREE_PCT  a PROPORTIONAL margin, as a percentage of the
#                              filesystem's total size. Protects against the
#                              failure the absolute floor cannot see: ext4
#                              fragments badly and allocates poorly in the last
#                              few percent, and on a 4 TB filesystem a fixed
#                              64 GiB is only 1.6% of it.
#
# Both apply — the pool is size minus BOTH, not the stricter of the two. The
# property that buys: once the node is completely full at its approved
# capacity, the filesystem still has (floor + margin) bytes free. That property
# is what makes capacity_mode=max safe to offer: "maximum" is the top of this
# pool, so a node sized from the machine still leaves the same bytes free as
# one sized from a typed number, and neither reserve is negotiable.
#
# These two numbers are the control plane's `limits.storage_node_min_free_gib`
# and `limits.storage_node_min_free_pct` (apps/api/src/config.ts). They are
# duplicated here because this script is served byte-verbatim and unauthenticated
# and therefore cannot read the CP's config; apps/api/src/installStorageNodeSh.guards.test.ts
# asserts the two copies still agree, so a change to one fails the build until
# the other follows.
STORAGE_NODE_MIN_FREE_GIB=64
STORAGE_NODE_MIN_FREE_PCT=10

# The smallest capacity a node may be enrolled with, and the floor a
# capacity_mode=max resolution has to clear. It is not a new policy: it is the
# same floor extract_plan_fields already applies to a typed capacity_bytes (the
# `[1-9][0-9]{6,15}` pattern accepts nothing below a million bytes), restated as
# a number so the max path can refuse a pool that is technically positive and
# practically nothing. The control plane's copy is
# STORAGE_NODE_MIN_CAPACITY_BYTES in apps/api/src/api/storageNodes.ts, and
# apps/api/src/installStorageNodeSh.guards.test.ts asserts the two agree.
STORAGE_MIN_CAPACITY_BYTES=1000000

# How much of an approved capacity a clamp to reality may silently cost before
# the install refuses instead. A plan approved against an inventory minutes old
# can legitimately land a little under (a third party consumed some space in
# between); a plan approved against 3.8 TB landing on a pool of 400 GB is not
# an estimate that drifted, it is the wrong box, and handing the operator a
# tenth of what they approved without saying so is worse than failing.
STORAGE_CLAMP_MAX_LOSS_PCT=10

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
log() { printf '==> %s\n' "$*"; }

usage() {
  cat <<'USAGE'
Usage:
  install-storage-node.sh --enroll --control-plane URL --node NAME --token-stdin
  install-storage-node.sh --enroll --apply-plan            (phase 2; systemd runs this)

Options:
  --control-plane URL        control-plane origin, https:// unless it is a literal loopback IP
  --node NAME                short operator-chosen name for this node
  --token-stdin              read the one-time enrollment token from stdin (never from argv)
  --listen HOST:PORT         tailnet address to serve on (default: the tailnet IP and 18055)
  --allow-wipe-signatures    phase 2 only; permits formatting a disk that already carries a
                             filesystem signature, after the serial is re-typed at this terminal
  --dry-run                  print what would be done and exit
  -h, --help                 this text

A token is NEVER accepted on the command line. `ps` is world-readable.

Phase 2 applies whichever target the admin approved. A `device` plan formats a
blank disk; a `directory` plan creates one subdirectory on a filesystem that is
already mounted and formats nothing. There is no flag for this: the plan says
which, and a box with no spare disk can only ever be given the latter.
USAGE
}

parse_args() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --enroll) ENROLL_MODE=1 ;;
      --apply-plan) APPLY_PLAN_MODE=1 ;;
      --control-plane) CONTROL_PLANE_URL="${2:-}"; shift ;;
      --node) NODE_ID_ARG="${2:-}"; shift ;;
      --listen) LISTEN_ADDR="${2:-}"; shift ;;
      # The control plane knows the port it allocated but not which private
      # address this box will publish on — that is discovered here. So the
      # generated install command carries the port alone.
      --listen-port) LISTEN_PORT="${2:-}"; shift ;;
      --token-stdin) TOKEN_MODE=stdin ;;
      --token|--token-file) die '--token and --token-file are refused: pipe the token to --token-stdin' ;;
      --allow-wipe-signatures) ALLOW_WIPE_SIGNATURES=1 ;;
      --dry-run) DRY_RUN=1 ;;
      -h|--help) usage; exit 0 ;;
      *) die "unknown argument: $1" ;;
    esac
    shift
  done
  [ "$ENROLL_MODE" -eq 1 ] || { usage; die 'only managed enrollment is supported; pass --enroll'; }
}

require_command() {
  for cmd in "$@"; do command -v "$cmd" >/dev/null 2>&1 || die "missing required command: $cmd"; done
}

validate_control_plane_url() {
  [ -n "$CONTROL_PLANE_URL" ] || die '--control-plane is required'
  python3 - "$CONTROL_PLANE_URL" <<'PY' || die '--control-plane must be an https origin (or a literal loopback http one) with no path, query, fragment or credentials'
import ipaddress, sys
from urllib.parse import urlsplit
u = urlsplit(sys.argv[1].rstrip('/'))
if u.scheme not in ('http', 'https') or not u.netloc or u.path not in ('', '/') or u.query or u.fragment or u.username or u.password:
    raise SystemExit(1)
if u.scheme == 'http':
    # Plaintext is allowed only where the enrollment token cannot leave a
    # private path: loopback, RFC1918, or the 100.64.0.0/10 range the tailnet
    # uses — the same private-address rule this script applies to the listen
    # address below. Anything routable on the public internet must be https,
    # because the token is posted to this origin.
    #
    # PRODUCTION GAP: http over a tailnet is encrypted in transit by WireGuard
    # but does not authenticate the control plane to the node. A production
    # deployment should serve the control plane over https and drop this branch.
    try:
        ip = ipaddress.ip_address(u.hostname)
    except ValueError:
        raise SystemExit(1)
    # 100.64.0.0/10 is the shared/CGNAT range the tailnet uses. Python does not
    # report it as private, so name it explicitly rather than widening the test.
    tailnet = ip in ipaddress.ip_network('100.64.0.0/10')
    if not (ip.is_loopback or ip.is_private or tailnet):
        raise SystemExit(1)
PY
  CONTROL_PLANE_URL="${CONTROL_PLANE_URL%/}"
}

validate_node_name() {
  [[ "$NODE_ID_ARG" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$ ]] || die '--node must be a short alphanumeric name'
}

# The agent refuses a public or wildcard listen address at startup. Refusing it
# here too means an operator finds out now, not after the first failed restart.
resolve_listen_addr() {
  if [ -z "$LISTEN_ADDR" ]; then
    local tailnet_ip
    tailnet_ip="$(ip -4 -o addr show 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | grep -E '^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.' | head -1 || true)"
    [ -n "$tailnet_ip" ] || die 'no tailnet (100.64.0.0/10) address found; pass --listen HOST:PORT explicitly'
    local port="${LISTEN_PORT:-$DEFAULT_PORT}"
    case "$port" in
      ''|*[!0-9]*) die "--listen-port $port is not a number" ;;
    esac
    [ "$port" -ge 1024 ] && [ "$port" -le 65535 ] || die "--listen-port $port is outside 1024-65535"
    LISTEN_ADDR="$tailnet_ip:$port"
  fi
  python3 - "$LISTEN_ADDR" <<'PY' || die "--listen $LISTEN_ADDR is not a private address this node may publish on"
import ipaddress, sys
raw = sys.argv[1]
host, _, port = raw.rpartition(':')
host = host.strip('[]')
if not host or not port.isdigit():
    raise SystemExit(1)
if port == '18048':
    raise SystemExit(1)
ip = ipaddress.ip_address(host)
if ip.is_unspecified:
    raise SystemExit(1)
# 100.64.0.0/10 is the shared/CGNAT range the tailnet uses and is where this
# fleet's private path actually lives. Python does not report it as private,
# so name it explicitly rather than widening is_private.
tailnet = ip in ipaddress.ip_network('100.64.0.0/10')
if not (ip.is_loopback or ip.is_private or ip.is_link_local or tailnet):
    raise SystemExit(1)
PY
}

cleanup_temp() { [ -n "$INSTALL_TEMP_DIR" ] && rm -rf "$INSTALL_TEMP_DIR"; }

make_temp() {
  INSTALL_TEMP_DIR="$(mktemp -d /tmp/platinum-storage-install.XXXXXX)"
  chmod 0700 "$INSTALL_TEMP_DIR"
  trap cleanup_temp EXIT
}

read_stdin_token_to() {
  local dest="$1" token
  [ "$TOKEN_MODE" = stdin ] || die 'pass --token-stdin and pipe the token in'
  # `read` reports failure at EOF even when it read a full final line that had
  # no trailing newline — which is exactly what the control plane's generated
  # command sends (`printf '%s'`). Fail only when nothing actually arrived.
  IFS= read -r token || [ -n "$token" ] || die 'no token on stdin'
  [[ "$token" =~ ^stok_[a-z0-9]+$ ]] || { token=''; die 'enrollment token is not a storage stok_'; }
  umask 077
  printf '%s\n' "$token" > "$dest"
  token=''
  chmod 0600 "$dest"
}

curl_config_with_token() {
  local token_file="$1" dest="$2" token
  IFS= read -r token < "$token_file"
  [[ "$token" =~ ^stok_[a-z0-9]+$ ]] || die 'persisted enrollment token is invalid; re-mint one and paste it again'
  umask 077
  printf 'header = "Authorization: Bearer %s"\n' "$token" > "$dest"
  token=''
  chmod 0600 "$dest"
}

# ── Phase 1: read-only inventory + token handoff ─────────────────────────────

build_inventory_json() {
  local out_file="$1" lsblk_file="$INSTALL_TEMP_DIR/lsblk.json"
  local findmnt_file="$INSTALL_TEMP_DIR/findmnt.json"
  local addr_json="$INSTALL_TEMP_DIR/addrs.json"
  local addr_lines="$INSTALL_TEMP_DIR/addrs.txt"
  local swap_file="$INSTALL_TEMP_DIR/swaps"
  # LABEL rides along with FSTYPE for one reason: it is the only fact that
  # separates "this device carries somebody's filesystem" from "this device
  # carries the filesystem a crashed apply of OURS left behind" — the
  # distinction deviceCarriesForeignSignature() makes in the control plane.
  lsblk -J -b -o NAME,PATH,TYPE,SIZE,ROTA,RM,MODEL,SERIAL,WWN,FSTYPE,LABEL,PTTYPE,MOUNTPOINT \
    > "$lsblk_file" 2>/dev/null || die 'lsblk failed to enumerate block devices'
  # The mounted filesystems half of the inventory. Without it an admin can only
  # ever approve a device plan: the control plane refuses a directory plan whose
  # mount the box never reported, so a box with no spare disk would report a
  # devices list that is entirely blocked and offer no approvable target at all.
  findmnt -J -b -o TARGET,SOURCE,FSTYPE,SIZE,AVAIL,OPTIONS > "$findmnt_file" 2>/dev/null \
    || printf '{}' > "$findmnt_file"

  # ── addresses ─────────────────────────────────────────────────────────────
  #
  # NOT optional, and the reason it is not is a control-plane rule rather than a
  # nicety: endpointReportedByBox() refuses to bind any endpoint that is not
  # either a NIC this box reported or the (unspoofable) source IP the inventory
  # POST arrived from. A box that reports no addresses at all can therefore only
  # ever be approved on the one address its own POST happened to come from, and
  # the panel's endpoint picker renders an empty list.
  #
  # `ip -j` is the machine-readable form and is what gets parsed when it works.
  # The one-line form is the fallback for an iproute2 too old for -j (and for
  # `ip` missing entirely, which is how this runs under the shell test suite on
  # a machine with no iproute2 at all): it is IPv4-only, which is a smaller
  # answer than -j gives, not a wrong one.
  if ip -j addr show > "$addr_json" 2>/dev/null && [ -s "$addr_json" ]; then
    : > "$addr_lines"
  else
    printf '[]' > "$addr_json"
    ip -4 -o addr show > "$addr_lines" 2>/dev/null || : > "$addr_lines"
  fi

  # is_os_disk is computed from the live mount table, never from device names.
  # OS_ROLE_PATHS is deliberately broader than root+boot+efi: a box with /var on
  # its own array must not have that array offered as blank.
  local os_sources=''
  for path in "${OS_ROLE_PATHS[@]}"; do
    # No `[ -e "$path" ]` pre-check. findmnt already answers "nothing" (rc 1,
    # empty output) for a path that does not exist, and the mount table is the
    # only authority this question has: a test that stubs findmnt to describe a
    # different box must get that box's answer, not the answer for whichever of
    # these directories happen to exist on the machine running the test.
    local source
    source="$(findmnt -n -o SOURCE --target "$path" 2>/dev/null || true)"
    [ -n "$source" ] && os_sources="$os_sources$source"$'\n'
  done
  printf '%s' "$os_sources" > "$INSTALL_TEMP_DIR/os-sources.txt"
  # Swap is an OS role too, and it is the one the mount table does not show.
  cat "$PROC_SWAPS_PATH" 2>/dev/null > "$swap_file" || : > "$swap_file"

  local uname_r os_pretty mem_kib
  uname_r="$(uname -r 2>/dev/null || true)"
  os_pretty="$( (. "$OS_RELEASE_PATH" 2>/dev/null && printf '%s' "${PRETTY_NAME:-}") || true)"
  mem_kib="$(awk '/^MemTotal:/ { print $2; exit }' "$PROC_MEMINFO_PATH" 2>/dev/null || true)"

  python3 - "$out_file" "$lsblk_file" "$INSTALL_TEMP_DIR/os-sources.txt" "$swap_file" \
      "$addr_json" "$addr_lines" "$findmnt_file" \
      "$SYSFS_ROOT" "$DEV_DISK_BY_ID_DIR" "$DEV_MD_DIR" \
      "$NODE_ID_ARG" "$LISTEN_ADDR" "$uname_r" "$os_pretty" "$mem_kib" \
      "$STORAGE_NODE_MIN_FREE_GIB" "$STORAGE_NODE_MIN_FREE_PCT" <<'PY'
import ipaddress, json, os, re, sys

# ── Why these names and not the ones this script used to emit ────────────────
#
# Every field below is spelled the way apps/api/src/api/storageNodes.ts spells
# it, because that schema is .strict() and BOTH of its consumers already read
# those spellings: inventoryDeviceBlockedReason() (the approval-time refusal)
# and the admin panel's disk picker. This half of the enrollment was written
# against a different vocabulary and every POST it made was a 400. The renames
# are therefore all in this direction:
#
#   path         -> dropped        derivable; the CP renders /dev/<name>
#   label        -> fs_label
#   pttype       -> partition_table
#   by_id_paths  -> by_id          ONE id, chosen by the preference order in
#                                  by_id_for(); a plan pins a device by this
#                                  exact string, so a list has no meaning here
#   os_release   -> os             PRETTY_NAME only: the CP caps `os` at 256
#                                  and the rest of the file is boilerplate
#
# and these are new, because the control plane's own guards read them and got
# `undefined` for every device this box reported — meaning every approval-time
# block check silently answered "not blocked", including for the OS disk:
#
#   is_os_disk, mounted_at, holders, foreign_homehost, kind, members, removable
#
# plus agent_version / os / kernel / ram_bytes / addresses, which InventoryBody
# requires outright.
#
# DROPPED deliberately: tailscale_status. It was 20 KB of unvalidated blob
# headed for a jsonb column that renders in a @ts-nocheck admin app, and the
# only load-bearing fact in it — this box's tailnet address — is now reported
# as a first-class entry in addresses[] and can be cross-checked against
# inventory_source_ip, which the box cannot forge.
#
# KEPT even though the CP did not have them (the schema was widened to accept
# them, and stayed strict): node_name, listen, hostname, headroom,
# filesystems[].usable_bytes, filesystems[].source, devices[].blocked_reasons.
# usable_bytes and headroom are load-bearing — directoryPlanIssue() now approves
# a directory plan against the number THIS box computed rather than a second,
# differently-shaped rule on the CP side.

(out, lsblk_path, os_sources_path, swaps_path, addr_json_path, addr_lines_path,
 findmnt_path, sysfs_root, by_id_dir, dev_md_dir, node_name, listen, kernel,
 os_pretty, mem_kib, min_free_gib, min_free_pct) = sys.argv[1:]


def cap(value, n=256):
    return ('' if value is None else str(value))[:n]


def as_bool(value):
    # lsblk -J emits ROTA/RM as native JSON booleans on modern util-linux and as
    # quoted "0"/"1" strings on older builds. bool("0") is True, which would
    # mark every device on such a build rotational and removable.
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        return value.strip().lower() in ('1', 'true', 'yes')
    return bool(value)


def as_int(value):
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


with open(lsblk_path, encoding='utf-8') as f:
    tree = json.load(f)

# ── sysfs walks: which block nodes the OS is actually built out of ───────────

def block_base(kname):
    return os.path.join(sysfs_root, 'class/block', kname)


def slaves_of(kname):
    try:
        return sorted(os.listdir(os.path.join(block_base(kname), 'slaves')))
    except OSError:
        return []


def parent_disk_of(kname):
    base = block_base(kname)
    if not os.path.exists(os.path.join(base, 'partition')):
        return ''
    return os.path.basename(os.path.realpath(os.path.join(base, '..')))


def is_whole_disk(kname):
    if os.path.exists(os.path.join(block_base(kname), 'partition')):
        return False
    return not slaves_of(kname)


def resolve_source_disk(source):
    # A mount source (a partition, or an md/LVM logical device) walked up to the
    # whole disk(s) it sits on. An OS on md gets every underlying member flagged
    # — the conservative direction to be wrong in for an erase decision.
    if not source or not source.startswith('/dev/'):
        return set()
    kname = os.path.basename(source)
    found = set()
    for slave in slaves_of(kname):
        found |= resolve_source_disk('/dev/' + slave)
    if os.path.exists(os.path.join(block_base(kname), 'partition')):
        found.add(os.path.basename(os.path.realpath(os.path.join(block_base(kname), '..'))))
    elif os.path.isdir(block_base(kname)):
        found.add(kname)
    return found


def member_closure(kname, depth=0, seen=None):
    # Every block node under a device EXCLUDING whole-disk parents. Disk
    # granularity is the wrong granularity for an md target: on this fleet / is
    # a mirror on nvme0n1p4+nvme1n1p4 and a cache array would be a stripe on
    # other partitions of the same two physical disks. A disk-granularity answer
    # refuses that array; a member-granularity one lets it through and still
    # refuses the OS array.
    seen = set() if seen is None else seen
    out_set = set()
    if not kname or kname in seen or depth > 16:
        return out_set
    seen.add(kname)
    if not os.path.isdir(block_base(kname)):
        return out_set
    if not is_whole_disk(kname):
        out_set.add(kname)
    for slave in slaves_of(kname):
        out_set |= member_closure(slave, depth + 1, seen)
    return out_set


os_sources = [line.strip() for line in open(os_sources_path, encoding='utf-8') if line.strip()]
with open(swaps_path, encoding='utf-8') as f:
    for line in f.read().splitlines()[1:]:
        parts = line.split()
        if parts and parts[0].startswith('/dev/'):
            os_sources.append(parts[0])

os_source_paths = set(os_sources)
os_disk_names = set()
os_member_closure = set()
for src in os_sources:
    os_disk_names |= resolve_source_disk(src)
    os_member_closure |= member_closure(os.path.basename(src))


def by_id_for(devpath, prefer, require=False):
    # ONE stable id per device. Preference order, not sort order: a
    # serial/WWN-derived link survives a controller move, a pci-/topology one
    # does not, and for an md array only the array UUID is an identity at all
    # (md-name-* carries the hostname, and md0/md127 renumbering is exactly what
    # by-id exists to survive).
    if not os.path.isdir(by_id_dir):
        return ''
    try:
        real = os.path.realpath(devpath)
    except OSError:
        return ''
    candidates = []
    for name in os.listdir(by_id_dir):
        try:
            if os.path.realpath(os.path.join(by_id_dir, name)) == real:
                candidates.append(name)
        except OSError:
            continue
    if not candidates:
        return ''
    candidates.sort(key=lambda n: (0 if n.startswith(prefer) else 1, n))
    # For an array, reporting nothing is what makes the control plane refuse the
    # row rather than pin it by something that will move.
    if require and not candidates[0].startswith(prefer):
        return ''
    # Reported as the CANONICAL udev path, never as the directory the links were
    # read out of. by_id_dir is a test seam — it lets the contract test point the
    # probe at a recorded copy of a real box's by-id tree — and a plan pins a
    # device by this exact string, which must match DEVICE_BY_ID_RE on the
    # control plane and must resolve on the box in phase 2.
    return '/dev/disk/by-id/' + candidates[0]


def holders_for(kname):
    try:
        return sorted(os.listdir(os.path.join(sysfs_root, 'block', kname, 'holders')))
    except OSError:
        return []


def foreign_homehost(devpath):
    # mdadm records a homehost in the array metadata. udev names the array
    # /dev/md/<name> when that homehost is this box and /dev/md/<host>:<name>
    # when it is another one — the colon form IS the report. A hostname-pinned
    # array does not auto-assemble after a rename or a reimage. Read only.
    if not os.path.isdir(dev_md_dir):
        return False
    try:
        real = os.path.realpath(devpath)
    except OSError:
        return False
    for name in os.listdir(dev_md_dir):
        try:
            if os.path.realpath(os.path.join(dev_md_dir, name)) != real:
                continue
        except OSError:
            continue
        if ':' in name:
            return True
    return False


# lsblk -J emits a TREE, and an md device hangs off EVERY member partition, so a
# two-disk array is listed once under each member. Flatten, then keep the first
# sighting of each kernel name.
MD_TYPE_RE = re.compile(r'raid[0-9]+$')
flat = []
flat_seen = set()


def flatten(nodes, depth=0):
    if depth > 8:
        return
    for node in nodes or []:
        kname = node.get('name') or ''
        if kname and kname not in flat_seen:
            flat_seen.add(kname)
            flat.append(node)
        flatten(node.get('children'), depth + 1)


flatten(tree.get('blockdevices'))
serial_by_kname = {(n.get('name') or ''): cap(n.get('serial'), 128) for n in flat}
model_by_kname = {(n.get('name') or ''): cap(n.get('model'), 128) for n in flat}
size_by_kname = {(n.get('name') or ''): as_int(n.get('size')) for n in flat}


def members_of(kname):
    out_list = []
    for slave in slaves_of(kname):
        parent = parent_disk_of(slave)
        out_list.append({
            'name': cap(slave, 64),
            'parent_disk': cap(parent, 64),
            'parent_serial': cap(serial_by_kname.get(parent, ''), 128),
            # Model and size are for the human approving the erase: an admin
            # told only "nvme0n1p4" cannot check that against the disks in front
            # of them. Model + serial + size is what a drive label says.
            'parent_model': cap(model_by_kname.get(parent) or model_by_kname.get(slave, ''), 128),
            'size_bytes': size_by_kname.get(slave, 0),
            # The one string that identifies a member on both sides: the
            # physical disk's serial where there is one, the kernel name where
            # there is not (a whole-device member, or a loop device).
            'id': cap(serial_by_kname.get(parent, '') or slave, 128),
        })
        if len(out_list) >= 32:
            break
    return out_list


def blocked_reasons(node, kname, is_md, mounted_at, holders, is_os_disk):
    # Human sentences for the panel, alongside — never instead of — the
    # structured fields the control plane's own refusal reads. The CP does not
    # parse these; inventoryDeviceBlockedReason() looks at is_os_disk,
    # mounted_at, holders, foreign_homehost, fstype and fs_label.
    reasons = []
    if is_os_disk:
        reasons.append('carries an OS filesystem')
    if mounted_at:
        reasons.append('mounted at ' + mounted_at)
    if holders:
        reasons.append('has holders: ' + ', '.join(holders))
    if node.get('fstype'):
        reasons.append('carries a %s signature' % node['fstype'])
    if node.get('pttype'):
        reasons.append('carries a %s partition table' % node['pttype'])
    if as_bool(node.get('rm')):
        reasons.append('is removable')
    if is_md and foreign_homehost(node.get('path') or ('/dev/' + kname)):
        reasons.append('was assembled for another host')
    return [cap(r, 256) for r in reasons][:16]


devices = []
for node in flat:
    node_type = node.get('type') or ''
    is_md = bool(MD_TYPE_RE.fullmatch(node_type))
    if not (node_type == 'disk' or is_md) or len(devices) >= 64:
        continue
    kname = node.get('name') or ''
    devpath = node.get('path') or ('/dev/' + kname)
    mounted_at = node.get('mountpoint') or ''
    for child in node.get('children') or []:
        mounted_at = mounted_at or child.get('mountpoint') or ''
    holders = [cap(h, 64) for h in holders_for(kname)][:32]
    if is_md:
        is_os_disk = bool(member_closure(kname) & os_member_closure) or devpath in os_source_paths
        entry = {
            'kind': 'md',
            # An array has no serial, WWN or model of its own; its identity is
            # the array UUID in the by-id link, its size, and the disks its
            # members sit on — strictly stronger than a disk fingerprint.
            'by_id': cap(by_id_for(devpath, 'md-uuid-', require=True), 256),
            'serial': '', 'wwn': '', 'model': '',
            'members': members_of(kname),
            'foreign_homehost': foreign_homehost(devpath),
            'is_os_disk': is_os_disk,
        }
    else:
        is_os_disk = kname in os_disk_names
        entry = {
            'kind': 'disk',
            'by_id': cap(by_id_for(devpath, ('ata-', 'scsi-', 'nvme-', 'wwn-')), 256),
            'serial': cap(node.get('serial'), 128),
            'wwn': cap(node.get('wwn'), 128),
            'model': cap(node.get('model'), 128),
            'members': [],
            'is_os_disk': is_os_disk,
        }
    entry.update({
        'name': cap(kname, 64),
        'size_bytes': as_int(node.get('size')),
        'rotational': as_bool(node.get('rota')),
        'fstype': cap(node.get('fstype'), 32),
        'fs_label': cap(node.get('label'), 64),
        'partition_table': cap(node.get('pttype'), 32),
        'mounted_at': cap(mounted_at, 256),
        'holders': holders,
        'removable': as_bool(node.get('rm')),
        'blocked_reasons': blocked_reasons(node, kname, is_md, mounted_at, holders, is_os_disk),
    })
    devices.append(entry)

# ── addresses ────────────────────────────────────────────────────────────────

TAILNET_V4 = ipaddress.ip_network('100.64.0.0/10')


def address_is_private(ip):
    # The SAME definition resolve_listen_addr() applies to --listen, and it has
    # to be: an address classed public here is one the panel will not offer, and
    # an address classed private here that the agent then refuses to bind is a
    # half-finished install. 100.64.0.0/10 is the shared/CGNAT range the tailnet
    # runs on and is where this fleet's private path actually lives; Python does
    # not report it as private, so it is named explicitly.
    return bool(ip.is_loopback or ip.is_private or ip.is_link_local
                or (ip.version == 4 and ip in TAILNET_V4))


addresses = []
seen_addresses = set()


def add_address(ifname, addr, family, scope):
    if len(addresses) >= 32 or not ifname or not addr:
        return
    try:
        parsed = ipaddress.ip_address(addr)
    except ValueError:
        return
    # Loopback and link-local are classified by address_is_private() above, and
    # then dropped from the list anyway: classifyEndpointHost() in the control
    # plane refuses a loopback endpoint outright, and a link-local address is
    # unusable as an endpoint without a zone index no URL carries. Reporting
    # them would only put unpickable options in the panel's endpoint dropdown.
    if parsed.is_loopback or parsed.is_link_local or scope == 'link':
        return
    key = (ifname, addr)
    if key in seen_addresses:
        return
    seen_addresses.add(key)
    addresses.append({
        'iface': cap(ifname, 64),
        'address': cap(addr, 64),
        'family': 'inet6' if parsed.version == 6 else 'inet',
        'private': address_is_private(parsed),
    })


try:
    with open(addr_json_path, encoding='utf-8') as f:
        ip_json = json.load(f)
except (OSError, ValueError):
    ip_json = []
for iface in ip_json if isinstance(ip_json, list) else []:
    for info in iface.get('addr_info') or []:
        add_address(iface.get('ifname', ''), info.get('local', ''),
                    info.get('family', ''), info.get('scope', ''))

if not addresses:
    # `ip -4 -o addr show`:
    #   2: enp3s0f0np0    inet 51.159.203.252/32 brd ... scope global enp3s0f0np0
    for line in open(addr_lines_path, encoding='utf-8') if os.path.exists(addr_lines_path) else []:
        parts = line.split()
        if len(parts) < 4 or parts[2] not in ('inet', 'inet6'):
            continue
        scope = ''
        if 'scope' in parts:
            idx = parts.index('scope')
            scope = parts[idx + 1] if idx + 1 < len(parts) else ''
        add_address(parts[1].rstrip(':'), parts[3].split('/')[0], parts[2], scope)

# ── Mounted filesystems: the candidates for a directory plan ─────────────────
#
# Pseudo/virtual filesystems back no persistable bytes, so they are never
# candidates. Kept identical to PSEUDO_FSTYPES in the shell above and in
# install-cache-node.sh.
PSEUDO_FSTYPES = {
    'tmpfs', 'devtmpfs', 'overlay', 'squashfs', 'efivarfs', 'proc', 'sysfs',
    'devpts', 'mqueue', 'pstore', 'bpf', 'autofs', 'securityfs', 'debugfs',
    'tracefs', 'configfs', 'fusectl', 'binfmt_misc', 'rpc_pipefs', 'nsfs',
    'hugetlbfs', 'ramfs', 'selinuxfs', 'resctrl',
}


def is_pseudo(fstype):
    return fstype in PSEUDO_FSTYPES or fstype.startswith('cgroup')


try:
    with open(findmnt_path, encoding='utf-8') as f:
        fs_tree = json.load(f)
except (OSError, ValueError):
    fs_tree = {}

reserve = int(min_free_gib) * 1024 ** 3
margin_pct = int(min_free_pct)
filesystems = []


# findmnt -J emits a TREE: every mount but the root one hangs off some other
# entry's 'children'. Walking only the top level reports exactly one mount on a
# real box, which would hide /boot, /home and every data mount from the admin.
# A skipped parent is still descended into — dropping /run (tmpfs) must not also
# drop a real filesystem mounted underneath it.
def walk(nodes):
    for fs in nodes or []:
        if len(filesystems) >= 32:
            return
        target = fs.get('target') or ''
        fstype = fs.get('fstype') or ''
        if target and not is_pseudo(fstype) and target != '/snap' and not target.startswith('/snap/'):
            options = fs.get('options') or ''
            size_bytes = as_int(fs.get('size'))
            avail_bytes = as_int(fs.get('avail'))
            # The same arithmetic the box will run again in phase 2 (see
            # usable_directory_capacity_bytes). Reported so the admin panel can
            # show, and the control plane can approve against, the number this
            # box will actually accept — rather than the raw free space, which
            # it never will.
            usable = avail_bytes - reserve - (size_bytes * margin_pct) // 100
            filesystems.append({
                'mount': cap(target, 256),
                'source': cap(fs.get('source'), 256),
                'fstype': cap(fstype, 32),
                'size_bytes': size_bytes,
                'avail_bytes': avail_bytes,
                'usable_bytes': usable if usable > 0 else 0,
                'is_root': target == '/',
                'read_only': ',ro,' in ',%s,' % options,
            })
        walk(fs.get('children'))


walk(fs_tree.get('filesystems'))

inventory = {
    # 'installer' rather than a version string, and identical to what
    # install-cache-node.sh reports: at inventory time there is no agent on this
    # box yet, and claiming a version for a binary that has not been fetched
    # would put a lie in the panel's `agent` field for the whole enrollment.
    'agent_version': 'installer',
    'os': cap(os_pretty or 'unknown', 128),
    'kernel': cap(kernel, 128),
    'ram_bytes': as_int(mem_kib) * 1024,
    'devices': devices,
    'addresses': addresses,
    'filesystems': filesystems,
    # Box-asserted, and the control plane treats them as such: node_name and
    # hostname are for the panel to show next to the unspoofable
    # inventory_source_ip, and `listen` is what this box will actually bind, so
    # an admin approving some other endpoint can be shown that it disagrees.
    'node_name': cap(node_name, 120),
    'hostname': cap(os.uname().nodename, 120),
    'listen': cap(listen, 120),
    # The headroom rule usable_bytes was computed under, so the control plane
    # can prove the box and the panel agree rather than assume it.
    'headroom': {'min_free_gib': int(min_free_gib), 'min_free_pct': margin_pct},
}
with open(out, 'w', encoding='utf-8') as f:
    json.dump(inventory, f)
PY
}

post_inventory() {
  local token_file="$1" body_file="$2" curl_config="$INSTALL_TEMP_DIR/inventory-curl.conf"
  curl_config_with_token "$token_file" "$curl_config"
  curl --config "$curl_config" --silent --show-error --fail-with-body \
      --request POST --header 'Content-Type: application/json' \
      --data-binary "@$body_file" --output /dev/null \
      "$CONTROL_PLANE_URL/internal/storage-nodes/enrollment/inventory" \
    || die 'failed to report inventory to the control plane'
}

post_stage() {
  local token_file="$1" stage="$2" failed="${3:-0}" detail="${4:-}"
  local curl_config="$INSTALL_TEMP_DIR/stage-curl.conf" body_file="$INSTALL_TEMP_DIR/stage.json"
  log "$stage"
  curl_config_with_token "$token_file" "$curl_config" 2>/dev/null || return 0
  python3 - "$body_file" "$stage" "$failed" "$detail" <<'PY'
import json, sys
path, stage, failed, detail = sys.argv[1:]
body = {'stage': stage[:200]}
if failed == '1':
    body['failed'] = True
if detail:
    body['detail'] = detail[:500]
with open(path, 'w', encoding='utf-8') as f:
    json.dump(body, f)
PY
  # Best effort: a stage tick is a progress ping, not a step whose failure
  # should abort the install it is describing.
  curl --config "$curl_config" --silent --max-time 10 \
      --request POST --header 'Content-Type: application/json' \
      --data-binary "@$body_file" --output /dev/null \
      "$CONTROL_PLANE_URL/internal/storage-nodes/enrollment/stage" >/dev/null 2>&1 || true
}

write_enroll_unit_file() {
  # Directive-for-directive identical to infra/systemd/platinum-storage-enroll.service;
  # the repo copy carries the comments explaining each one.
  cat > "$1" <<'UNIT'
[Unit]
Description=Platinum storage node enrollment (phase 2: plan poll + disk apply)
After=network-online.target
Wants=network-online.target
ConditionPathExists=/etc/platinum/storage-enroll-token

[Service]
Type=oneshot
TimeoutStartSec=4200
EnvironmentFile=-/etc/platinum/storage-enroll.env
ExecStart=/usr/local/libexec/platinum-storage-enroll-apply --enroll --apply-plan
NoNewPrivileges=true
ProtectClock=true
ProtectHostname=true
ProtectKernelLogs=true
ProtectKernelTunables=true
ProtectControlGroups=true
RestrictSUIDSGID=true
RestrictRealtime=true
LockPersonality=true
LimitCORE=0
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
UNIT
}

write_agent_unit_file() {
  # Directive-for-directive identical to infra/systemd/platinum-storage-agent.service;
  # the repo copy carries the comments explaining each one.
  cat > "$1" <<'UNIT'
[Unit]
Description=Platinum storage node read accelerator
After=network-online.target
Wants=network-online.target
OnFailure=platinum-storage-agent-alert.service
StartLimitIntervalSec=300
StartLimitBurst=10

[Service]
Type=simple
User=platinum-storage
Group=platinum-storage
EnvironmentFile=/etc/platinum/storage-agent.env
ExecStart=/usr/local/bin/platinum-storage-agent
Restart=on-failure
RestartSec=2
TimeoutStopSec=15
UMask=0077
StateDirectory=platinum-storage-agent
StateDirectoryMode=0700
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
NoNewPrivileges=true
CapabilityBoundingSet=
AmbientCapabilities=
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectControlGroups=true
ProtectClock=true
ProtectHostname=true
RestrictSUIDSGID=true
RestrictRealtime=true
LockPersonality=true
MemoryDenyWriteExecute=true
SystemCallArchitectures=native
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
LimitCORE=0
LimitNOFILE=1048576
TasksMax=2048
MemoryAccounting=true
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
UNIT
}

write_alert_unit_file() {
  cat > "$1" <<'UNIT'
[Unit]
Description=Platinum storage-agent failure alert

[Service]
Type=oneshot
EnvironmentFile=-/etc/platinum/storage-agent-alert.env
ExecStart=/bin/sh /usr/local/libexec/platinum-onfailure-alert platinum-storage-agent
UNIT
}

enroll_phase1() {
  require_command curl python3 lsblk findmnt install systemctl
  [ "$(id -u)" -eq 0 ] || die 'phase 1 must run as root'
  validate_control_plane_url
  validate_node_name
  resolve_listen_addr
  make_temp

  local token_file="$INSTALL_TEMP_DIR/token"
  read_stdin_token_to "$token_file"

  local inventory="$INSTALL_TEMP_DIR/inventory.json"
  build_inventory_json "$inventory"
  if [ "$DRY_RUN" -eq 1 ]; then
    log 'dry run: inventory that would be posted'
    python3 -m json.tool < "$inventory"
    return 0
  fi
  post_inventory "$token_file" "$inventory"
  log 'inventory reported; an admin now approves a disk in the admin panel'

  install -d -m 0755 /etc/platinum /usr/local/libexec
  install -m 0600 -o root -g root "$token_file" "$ENROLL_TOKEN_DEST"
  # No secret in this file. The token lives separately, 0600 root-only, and is
  # never referenced by the oneshot's ExecStart line.
  cat > "$INSTALL_TEMP_DIR/storage-enroll.env" <<EOF
PT_STORAGE_ENROLL_CONTROL_PLANE_URL=$CONTROL_PLANE_URL
PT_STORAGE_ENROLL_NODE_NAME=$NODE_ID_ARG
PT_STORAGE_ENROLL_LISTEN=$LISTEN_ADDR
EOF
  install -m 0644 -o root -g root "$INSTALL_TEMP_DIR/storage-enroll.env" "$ENROLL_ENV_DEST"
  # Phase 2 is THIS FILE, copied to a stable path. Nothing else is fetched to
  # run as root, so there is exactly one artefact an operator has to trust —
  # which also means this file has to BE a file. Piping it into bash leaves
  # nothing to copy, and a phase 1 that silently installed no phase 2 would look
  # like a successful enrollment that then never happened.
  [ -f "${BASH_SOURCE[0]}" ] && [ -r "${BASH_SOURCE[0]}" ] \
    || die 'run this script from a saved file (curl -o install-storage-node.sh ...; bash install-storage-node.sh), not from a pipe'
  install -m 0700 -o root -g root "${BASH_SOURCE[0]}" "$ENROLL_APPLY_DEST"
  write_enroll_unit_file "$INSTALL_TEMP_DIR/enroll.service"
  install -m 0644 -o root -g root "$INSTALL_TEMP_DIR/enroll.service" "$ENROLL_UNIT_DEST"
  systemctl daemon-reload
  systemctl enable --now platinum-storage-enroll.service >/dev/null 2>&1 || true
  log 'phase 2 armed. follow it with: journalctl -fu platinum-storage-enroll'
}

# ── Phase 2: poll the approved plan, then apply it ───────────────────────────

poll_plan() {
  local token_file="$1" out_file="$2" start_s=$SECONDS last_log_s=$SECONDS
  local curl_config="$INSTALL_TEMP_DIR/plan-curl.conf"
  while :; do
    curl_config_with_token "$token_file" "$curl_config"
    local http_code
    http_code="$(curl --config "$curl_config" --silent --show-error --max-time 10 \
      --output "$out_file" --write-out '%{http_code}' \
      "$CONTROL_PLANE_URL/internal/storage-nodes/enrollment/plan" 2>/dev/null || printf '000')"
    case "$http_code" in
      401|403|409)
        die 'enrollment token was rejected (expired, revoked, or already used) — re-mint one in the admin panel and paste it again' ;;
      200)
        if python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if d.get("status")=="approved" else 1)' "$out_file" 2>/dev/null; then
          return 0
        fi ;;
    esac
    if [ $((SECONDS - start_s)) -ge "$POLL_TIMEOUT_SECONDS" ]; then
      die 'no plan approval after 60 minutes; re-mint a token once the disk has been chosen'
    fi
    if [ $((SECONDS - last_log_s)) -ge "$POLL_LOG_INTERVAL_SECONDS" ]; then
      log 'waiting for plan approval in the admin UI'; last_log_s=$SECONDS
    fi
    sleep "$POLL_INTERVAL_SECONDS"
  done
}

# Strict charset gate BEFORE anything the plan supplies touches the shell. Every
# value the root shell will later interpolate (a device path, an fstab label, a
# URL) must match its pattern here or the whole plan is refused: a newline in a
# label is fstab injection and a shell metacharacter in a by-id path is a
# command. Prints NUL-free KEY=VALUE lines on success.
extract_plan_fields() {
  python3 - "$1" "$DEFAULT_FS_LABEL" "$DEFAULT_MOUNT" "$DEFAULT_DATA_ROOT" <<'PY'
import ipaddress, json, re, sys
from urllib.parse import urlsplit
path, default_label, default_mount, default_root = sys.argv[1:]
with open(path, encoding='utf-8') as f:
    d = json.load(f)
if d.get('status') != 'approved':
    raise SystemExit('plan is not approved')

def need(value, pattern, name):
    value = '' if value is None else str(value)
    if not re.fullmatch(pattern, value):
        raise SystemExit('plan field %s is not acceptable' % name)
    return value

# The control plane names these explicitly when it cannot supply the binary or
# the object-store coordinates. Without this the operator gets 'plan field
# binary_url is not acceptable', which reads like a malformed plan rather than
# a control plane that is missing a file.
for gap in ('binary_unavailable', 'upstream_unavailable'):
    if d.get(gap):
        raise SystemExit('the control plane cannot complete this plan: %s' % d[gap])

# Absent target_kind means device. Every plan written before directory mode
# existed is a device plan, and the admin panel's "format a whole disk" path
# still writes one with no target_kind at all.
target_kind = need(d.get('target_kind') or 'device', r'device|directory', 'target_kind')

# How the plan wants capacity decided. 'max' defers the number to the box,
# which resolves it from the usable pool of the target it has just validated.
# Absent means 'plan' — every plan written before the sentinel names a number.
capacity_mode = need(d.get('capacity_mode') or 'plan', r'plan|max', 'capacity_mode')
# Only a directory target has a pool to be the maximum OF. A device target is
# formatted whole and its capacity is the disk, so 'max' there is not a mode
# this installer can honour and must not be quietly read as 'plan'.
if capacity_mode == 'max' and target_kind != 'directory':
    raise SystemExit('plan asks for capacity_mode max on a %s target, which has no usable pool to size from' % target_kind)

# The device fingerprint belongs to a device plan and to nothing else. A
# directory plan carries none of it, so the fields are emitted empty rather
# than charset-checked: requiring a by-id path of a plan that names no disk
# would make directory mode unreachable, and accepting a stray one would leave
# a device path in a shell that is about to do no formatting.
if target_kind == 'directory':
    device_fields = {'DEVICE': '', 'DEVICE_SERIAL': '', 'FS_LABEL': ''}
    # 'mount' and 'data_root' are the whole plan here, so neither may fall back
    # to this installer's device-mode defaults: a directory plan that forgot to
    # name its target would silently become a plan to cache into
    # /var/lib/platinum-storage on whatever filesystem happens to hold it.
    path_fields = {
        'MOUNT': need(d.get('mount'), r'/|/[A-Za-z0-9_./-]{1,120}', 'mount'),
        'DATA_ROOT': need(d.get('data_root'), r'/[A-Za-z0-9_./-]{1,160}', 'data_root'),
    }
else:
    device_fields = {
        'DEVICE': need(d.get('device_path'), r'/dev/disk/by-id/[A-Za-z0-9_.:+-]{1,180}', 'device_path'),
        'DEVICE_SERIAL': need(d.get('device_serial', ''), r'[A-Za-z0-9_.:+-]{0,64}', 'device_serial'),
        'FS_LABEL': need(d.get('fs_label') or default_label, r'[A-Za-z0-9_-]{1,12}', 'fs_label'),
    }
    path_fields = {
        'MOUNT': need(d.get('mount') or default_mount, r'/[A-Za-z0-9_./-]{1,120}', 'mount'),
        'DATA_ROOT': need(d.get('data_root') or default_root, r'/[A-Za-z0-9_./-]{1,160}', 'data_root'),
    }

fields = {
    'TARGET_KIND': target_kind,
    'CAPACITY_MODE': capacity_mode,
    **device_fields,
    **path_fields,
    # Allowed to be empty so a plan written before this field existed still
    # extracts; register_node refuses on an empty one rather than inventing a
    # service the control plane never approved.
    'SERVICE_KIND': need(d.get('service_kind', ''), r'[a-z0-9][a-z0-9._-]{0,63}|', 'service_kind'),
    'CAPACITY_BYTES': need(d.get('capacity_bytes'), r'[1-9][0-9]{6,15}', 'capacity_bytes'),
    'MIN_FREE_BYTES': need(d.get('min_free_bytes', 8589934592), r'[1-9][0-9]{5,15}', 'min_free_bytes'),
    'MAX_OBJECT_BYTES': need(d.get('max_object_bytes', 67108864), r'[1-9][0-9]{3,12}', 'max_object_bytes'),
    'REVALIDATE_TTL_SECONDS': need(d.get('revalidate_ttl_seconds', 300), r'[1-9][0-9]{0,5}', 'revalidate_ttl_seconds'),
    'LISTEN': need(d.get('listen'), r'[0-9a-fA-F:.\[\]]{3,60}:[0-9]{2,5}', 'listen'),
    'BINARY_URL': need(d.get('binary_url'), r'https?://[A-Za-z0-9_.:/%-]{5,300}', 'binary_url'),
    'BINARY_SHA256': need(d.get('binary_sha256'), r'[0-9a-f]{64}', 'binary_sha256'),
    'UPSTREAM_ENDPOINT': need(d.get('upstream_endpoint'), r'https://[A-Za-z0-9_.:-]{5,200}', 'upstream_endpoint'),
    'UPSTREAM_REGION': need(d.get('upstream_region'), r'[a-z0-9-]{2,32}', 'upstream_region'),
    # The bucket and prefix this node is PINNED to. The agent refuses every
    # request outside them before it re-signs anything with the provider
    # credential, so they are what bounds a node that is holding a key wider
    # than it should be. The bucket is required; an empty prefix means the
    # whole bucket and is accepted, because a fleet that does not prefix its
    # objects still gets the bucket pin.
    'UPSTREAM_BUCKET': need(d.get('upstream_bucket'), r'[A-Za-z0-9][A-Za-z0-9._-]{1,62}', 'upstream_bucket'),
    'UPSTREAM_PREFIX': need(d.get('upstream_prefix', ''), r'[A-Za-z0-9_][A-Za-z0-9_./-]{0,200}|', 'upstream_prefix'),
}
if fields['LISTEN'].rsplit(':', 1)[1] == '18048':
    raise SystemExit('plan asks for port 18048, which is the vsock-RPC port')
# The SAME rule validate_control_plane_url applies, and for the same reason:
# the binary URL is this control plane's own origin, so a fleet whose CP is
# reachable only over a tailnet would otherwise have a plan its own installer
# refuses. Plaintext is allowed exactly where the enrollment token already
# travels in plaintext — loopback, RFC1918, and 100.64.0.0/10, which Python
# does NOT report as private and which therefore has to be named. Anything
# routable on the public internet must be https.
#
# The binary is sha256-verified against a digest that arrived in this same
# response either way, so http here weakens the transport, not the artifact.
_binary = urlsplit(fields['BINARY_URL'])
if _binary.scheme == 'http':
    try:
        _ip = ipaddress.ip_address(_binary.hostname)
    except (ValueError, TypeError):
        raise SystemExit('binary_url must be https unless it names a literal private address')
    if not (_ip.is_loopback or _ip.is_private or _ip in ipaddress.ip_network('100.64.0.0/10')):
        raise SystemExit('binary_url must be https on any publicly routable address')
elif _binary.scheme != 'https':
    raise SystemExit('binary_url must be http(s)')

# The charset patterns above accept a '..' segment — '/var/lib/../../etc' is
# nothing but permitted characters. Traversal is therefore checked structurally,
# for both target kinds, before either path reaches a root shell.
for name in ('MOUNT', 'DATA_ROOT'):
    value = fields[name]
    if not value.startswith('/'):
        raise SystemExit('plan field %s is not an absolute path' % name)
    if any(seg in ('.', '..') for seg in value.split('/')):
        raise SystemExit('plan field %s is not a canonical path (it has a . or .. component)' % name)

if target_kind == 'directory':
    mount, data_root = fields['MOUNT'], fields['DATA_ROOT'].rstrip('/') or '/'
    fields['DATA_ROOT'] = data_root
    # Mirrors dataRootUnderMount() in the control plane. Root is deliberately
    # permissive — every absolute path is under '/' — because the meaningful
    # refusal for root-adjacent paths is the forbidden-path list the shell
    # applies next, not prefix matching.
    prefix = '/' if mount == '/' else mount + '/'
    if not (data_root == mount or data_root.startswith(prefix)):
        raise SystemExit('plan data_root %s is not under the approved mount %s' % (data_root, mount))
    if data_root == mount:
        raise SystemExit('plan data_root %s is the mount itself, not a dedicated subdirectory' % data_root)
for key, value in fields.items():
    if '\x00' in value or '\n' in value:
        raise SystemExit('plan field %s contains a control character' % key)
    print('%s=%s' % (key, value))
PY
}

assert_device_is_safe_to_format() {
  local device="$1" serial="$2"
  [[ "$device" == /dev/disk/by-id/* ]] || die 'plan device is not addressed by /dev/disk/by-id'
  [ -b "$device" ] || die "plan device $device is not a block device"
  local real; real="$(readlink -f "$device")" || die "cannot resolve $device"
  [ -b "$real" ] || die "$device does not resolve to a block device"

  # Not an OS disk, by live mount table rather than by name.
  for path in "${OS_ROLE_PATHS[@]}"; do
    [ -e "$path" ] || continue
    local source parent
    source="$(findmnt -n -o SOURCE --target "$path" 2>/dev/null || true)"
    [ -n "$source" ] || continue
    parent="$(lsblk -no PKNAME "$source" 2>/dev/null | head -1 || true)"
    [ "$source" = "$real" ] && die "$device carries $path"
    [ -n "$parent" ] && [ "/dev/$parent" = "$real" ] && die "$device carries $path"
  done

  # Not mounted, itself or through any partition.
  lsblk -no MOUNTPOINT "$real" 2>/dev/null | grep -q . && die "$device or one of its partitions is mounted"
  # No device-mapper, md or other holder.
  local holders; holders="$(ls "/sys/class/block/$(basename "$real")/holders" 2>/dev/null || true)"
  [ -n "$holders" ] && die "$device has holders: $holders"
  # Not an LVM physical volume, not an md member.
  if command -v pvs >/dev/null 2>&1 && pvs --noheadings -o pv_name 2>/dev/null | grep -qw "$real"; then
    die "$device is an LVM physical volume"
  fi
  lsblk -no FSTYPE "$real" 2>/dev/null | grep -qw linux_raid_member && die "$device is an md array member"

  # The serial the control plane approved must still be the serial on the box.
  if [ -n "$serial" ]; then
    local live; live="$(lsblk -dno SERIAL "$real" 2>/dev/null | head -1 || true)"
    [ "$live" = "$serial" ] || die "$device now reports serial '$live', not the approved '$serial'"
  fi

  # Nothing else may have it open. flock is the cheapest proof available.
  exec 9<>"$real" || die "cannot open $device"
  flock -n 9 || die "$device is held open by another process"

  # Signature gate. A blank disk passes; anything else needs an operator to
  # re-type the serial at this terminal.
  local signatures; signatures="$(wipefs -n -O TYPE "$real" 2>/dev/null | tail -n +2 || true)"
  if [ -n "$signatures" ]; then
    [ "$ALLOW_WIPE_SIGNATURES" -eq 1 ] || die "$device already carries a filesystem signature; re-run with --allow-wipe-signatures to wipe it"
    local typed
    printf 'Type the serial of %s to confirm wiping it: ' "$device" >&2
    IFS= read -r typed < /dev/tty || die 'no terminal to confirm the wipe on'
    [ "$typed" = "$serial" ] || die 'serial did not match; refusing to wipe'
  fi
}

# The enrollment marker. Root-owned 0644 on purpose: the agent runs with an
# empty CapabilityBoundingSet and must be able to READ it, while the directory
# holding it stays root-owned 0755 so the unprivileged agent cannot WRITE it.
# "unenrolled" is what a half-finished install leaves behind, and the agent's
# guard treats that as a refusal. Identical in both target kinds; only the
# directory it is anchored in differs, because a directory-mode node has no
# filesystem root of its own to put it at.
write_enrollment_marker() {
  local dir="$1" content="$2"
  printf '%s\n' "$content" > "$dir/$STORAGE_MARKER_BASENAME"
  chown root:root "$dir/$STORAGE_MARKER_BASENAME"
  chmod 0644 "$dir/$STORAGE_MARKER_BASENAME"
}

prepare_filesystem() {
  local device="$1" label="$2" mount="$3" data_root="$4"
  log "formatting $device as ext4 (label $label)"
  wipefs -a "$device" >/dev/null
  mkfs.ext4 -q -F -L "$label" -m 0 -E lazy_itable_init=0,lazy_journal_init=0 "$device"
  install -d -m 0755 "$mount"
  local uuid; uuid="$(blkid -s UUID -o value "$(readlink -f "$device")")"
  [ -n "$uuid" ] || die 'the new filesystem reports no UUID'
  grep -q "^UUID=$uuid " "$FSTAB_PATH" 2>/dev/null \
    || printf 'UUID=%s %s ext4 defaults,noatime,nofail 0 2\n' "$uuid" "$mount" >> "$FSTAB_PATH"
  mount "$mount" 2>/dev/null || mount -o defaults,noatime "UUID=$uuid" "$mount"
  mountpoint -q "$mount" || die "$mount did not come up"
  write_enrollment_marker "$mount" unenrolled
  install -d -m 0700 -o "$SERVICE_USER" -g "$SERVICE_USER" "$data_root"
  # This node owns the whole filesystem, so the marker sits at its root and the
  # agent's boot-drift guard is armed against that mount.
  MARKER_DIR="$mount"
  STORAGE_ROOT="$data_root"
  GUARD_MOUNT="$mount"
}

# ── Directory mode: validate, size, create ───────────────────────────────────

# Pure. The pool a directory-mode node may claim, in bytes.
#
#   basis   free bytes on the filesystem, plus whatever this node's own data
#           root already holds. Crediting its own bytes back is what makes a
#           re-run idempotent instead of ratcheting the capacity down by
#           whatever the node had cached by the time it ran again.
#   reserve STORAGE_NODE_MIN_FREE_GIB, absolute.
#   margin  STORAGE_NODE_MIN_FREE_PCT of the filesystem's TOTAL size — total,
#           not free, so the margin does not shrink as the node fills.
#
# Prints the pool, or fails when there is nothing left to give. The margin is
# computed as q*pct + floor(r*pct/100) over size = 100q + r, which is exactly
# floor(size*pct/100) with no double truncation and no overflow — the two
# halves of the same rule (this and the control plane's) have to land on the
# same integer or a plan approved at the stated ceiling strands the install.
usable_directory_capacity_bytes() {
  local fs_size="$1" fs_avail="$2" ours="${3:-0}"
  [[ "$fs_size" =~ ^[0-9]+$ ]] && [[ "$fs_avail" =~ ^[0-9]+$ ]] && [[ "$ours" =~ ^[0-9]+$ ]] || return 1
  local reserve=$((STORAGE_NODE_MIN_FREE_GIB * 1024 * 1024 * 1024))
  local margin=$((fs_size / 100 * STORAGE_NODE_MIN_FREE_PCT + fs_size % 100 * STORAGE_NODE_MIN_FREE_PCT / 100))
  local usable=$((fs_avail + ours - reserve - margin))
  [ "$usable" -gt 0 ] || return 1
  printf '%s' "$usable"
}

# Pure. The capacity this node may actually claim, given what the plan asked
# for and what the box can actually spare.
#
# Prints the clamped value, or fails when the clamp would cost more than
# STORAGE_CLAMP_MAX_LOSS_PCT of the plan. Clamping at all is the honest
# outcome for the small drift that is expected — the inventory the admin
# approved against is minutes old and a third party may legitimately have
# consumed space since — but a large clamp is not drift, and an operator who
# approved 3.8 TB must never be silently handed 400 GB.
clamped_capacity_bytes() {
  local requested="$1" ceiling="$2"
  [[ "$requested" =~ ^[0-9]+$ ]] && [[ "$ceiling" =~ ^[0-9]+$ ]] || return 1
  if [ "$requested" -le "$ceiling" ]; then
    printf '%s' "$requested"
    return 0
  fi
  local keep=$((100 - STORAGE_CLAMP_MAX_LOSS_PCT))
  local floor=$((requested / 100 * keep + requested % 100 * keep / 100))
  [ "$ceiling" -ge "$floor" ] || return 1
  printf '%s' "$ceiling"
}

# Everything a directory plan asserts about this box, re-checked on the box.
# Refuses before anything is created; sets CAPACITY_BYTES to the clamped value
# on success. The structural path checks (absolute, canonical, under the mount)
# already ran in extract_plan_fields, before any of this reached a root shell.
validate_directory_target() {
  local mount="$MOUNT" data_root="$DATA_ROOT" forbidden fstype options source

  for forbidden in "${DATA_ROOT_FORBIDDEN_EXACT[@]}"; do
    [ "$data_root" = "$forbidden" ] \
      && die "plan data_root $data_root is a system path this installer will never claim"
  done
  # A data root hanging directly off the root filesystem is a new top-level
  # directory on /, which is the same "is this disposable" ambiguity the
  # forbidden list above exists to refuse, by another name.
  [ "$(dirname "$data_root")" != / ] || [ "$mount" != / ] \
    || die "plan data_root $data_root would be a top-level directory on the root filesystem"

  [ -e "$mount" ] || die "plan mount $mount does not exist on this box"
  [ -d "$mount" ] || die "plan mount $mount is not a directory"
  mountpoint -q "$mount" || die "plan mount $mount is not a mount point on this box"
  [ -w "$mount" ] || die "plan mount $mount is not writable"

  read -r source fstype options < <(findmnt -n -T "$mount" -o SOURCE,FSTYPE,OPTIONS) \
    || die "could not inspect the filesystem mounted at $mount"
  # Reported at register: a directory node is a guest, and which filesystem it
  # is a guest ON is the difference between an ext4 that will honour the
  # reserve arithmetic above and something that will not.
  STORAGE_FSTYPE="$fstype"
  [ -n "${source:-}" ] && [ -n "${fstype:-}" ] || die "could not inspect the filesystem mounted at $mount"
  case ",${options:-}," in
    *,rw,*) ;;
    *) die "plan mount $mount is mounted read-only; refusing" ;;
  esac
  local pseudo
  for pseudo in "${PSEUDO_FSTYPES[@]}"; do
    [ "$fstype" = "$pseudo" ] && die "plan mount $mount is a $fstype filesystem, which backs no persistable bytes"
  done
  case "$fstype" in
    cgroup*) die "plan mount $mount is a $fstype filesystem, which backs no persistable bytes" ;;
  esac

  # A data root that is itself a mount point masks whatever else is mounted
  # there. Mirrors the control plane's data_root_is_mount_point refusal.
  if [ -d "$data_root" ] && mountpoint -q "$data_root"; then
    die "plan data_root $data_root is a mount point in its own right, not a dedicated subdirectory"
  fi
  [ ! -L "$data_root" ] || die "plan data_root $data_root is a symbolic link"

  local fs_size fs_avail ours=0
  read -r fs_size fs_avail < <(df -B1 --output=size,avail "$mount" | tail -n 1) \
    || die "could not read the capacity of $mount"
  [[ "${fs_size:-}" =~ ^[0-9]+$ ]] && [[ "${fs_avail:-}" =~ ^[0-9]+$ ]] \
    || die "could not read the capacity of $mount"
  if [ -d "$data_root" ]; then
    ours="$(du -sB1 --one-file-system "$data_root" 2>/dev/null | awk 'NR==1 { print $1 }' || true)"
    [[ "${ours:-}" =~ ^[0-9]+$ ]] || ours=0
  fi

  local usable
  usable="$(usable_directory_capacity_bytes "$fs_size" "$fs_avail" "$ours")" \
    || die "$mount has no space left once the OS reserve (${STORAGE_NODE_MIN_FREE_GIB} GiB) and the ${STORAGE_NODE_MIN_FREE_PCT}% safety margin are held back; this box cannot host a storage node"

  # The arithmetic, in the install log, in the order it was applied. An
  # operator who is handed less than they approved can see exactly which
  # reserve took it.
  log "directory target $data_root on $mount ($fstype, $source)"
  log "  filesystem size     $fs_size bytes"
  log "  filesystem free     $fs_avail bytes (+ $ours already ours)"
  log "  OS reserve          -$((STORAGE_NODE_MIN_FREE_GIB * 1024 * 1024 * 1024)) bytes (${STORAGE_NODE_MIN_FREE_GIB} GiB absolute floor)"
  log "  safety margin       -$((fs_size / 100 * STORAGE_NODE_MIN_FREE_PCT + fs_size % 100 * STORAGE_NODE_MIN_FREE_PCT / 100)) bytes (${STORAGE_NODE_MIN_FREE_PCT}% of the filesystem)"
  log "  usable pool         $usable bytes"

  # capacity_mode=max: the plan named no number, so the pool IS the capacity.
  # Nothing above is skipped to get here — the reserve and the margin have
  # already come off, and this claims what is left rather than what is there.
  if [ "$CAPACITY_MODE" = max ]; then
    log "  plan asked for      this machine's maximum (capacity_mode=max)"
    [ "$usable" -ge "$STORAGE_MIN_CAPACITY_BYTES" ] \
      || die "$mount can spare only $usable bytes once the OS reserve (${STORAGE_NODE_MIN_FREE_GIB} GiB) and the ${STORAGE_NODE_MIN_FREE_PCT}% safety margin are held back, which is below the ${STORAGE_MIN_CAPACITY_BYTES}-byte minimum a storage node may be enrolled with; this box cannot host a storage node"
    log "  resolved from box   $usable bytes (the whole usable pool)"
    if [ -s "$ENROLL_TOKEN_DEST" ]; then
      post_stage "$ENROLL_TOKEN_DEST" "capacity resolved from the box to $usable bytes of usable space"
    fi
    CAPACITY_BYTES="$usable"
    return 0
  fi

  log "  plan asked for      $CAPACITY_BYTES bytes"

  local clamped
  clamped="$(clamped_capacity_bytes "$CAPACITY_BYTES" "$usable")" \
    || die "the approved capacity $CAPACITY_BYTES exceeds the $usable bytes this filesystem can spare by more than ${STORAGE_CLAMP_MAX_LOSS_PCT}%; this is the wrong box or the wrong mount, not an overhead estimate — re-approve against the reported usable_bytes"
  if [ "$clamped" != "$CAPACITY_BYTES" ]; then
    log "  clamped to          $clamped bytes (the filesystem cannot spare the full plan)"
    # The panel copy of the line above. Guarded on the token file rather than
    # left to post_stage's own check: post_stage validates the token by reading
    # it and dies on an unreadable one, which is right for a stage tick inside a
    # managed apply and wrong for a capacity calculation that must stand on its
    # own. The log line is the copy the operator always gets.
    if [ -s "$ENROLL_TOKEN_DEST" ]; then
      post_stage "$ENROLL_TOKEN_DEST" "capacity clamped to $clamped bytes of usable space"
    fi
  fi
  CAPACITY_BYTES="$clamped"
}

# The non-destructive counterpart to prepare_filesystem: no mkfs, no mount, no
# fstab entry, no wipefs. The filesystem already exists and belongs to the OS;
# this creates one directory on it and nothing else.
prepare_directory() {
  local mount="$1" data_root="$2"
  log "preparing $data_root on the existing filesystem at $mount (nothing is formatted)"
  ensure_traversable_ancestors "$data_root"
  # Root-owned 0755: the marker inside it must not be forgeable by the agent,
  # which is why the bytes go one level down in a directory the agent does own.
  install -d -m 0755 -o root -g root "$data_root"
  local canonical; canonical="$(cd "$data_root" && pwd -P)" || die "cannot enter $data_root"
  [ "$canonical" = "$data_root" ] \
    || die "$data_root or one of its path components is a symbolic link (it resolves to $canonical)"
  write_enrollment_marker "$data_root" unenrolled
  install -d -m 0700 -o "$SERVICE_USER" -g "$SERVICE_USER" "$data_root/objects"
  runuser -u "$SERVICE_USER" -- test -w "$data_root/objects" \
    || die "$SERVICE_USER cannot write $data_root/objects; grant traversal on its ancestors or approve a data root that is not underneath another component's private directory"
  MARKER_DIR="$data_root"
  STORAGE_ROOT="$data_root/objects"
  # Deliberately empty. The guard proves a node's filesystem is NOT an OS
  # filesystem; a directory-mode node's filesystem always is one, so arming it
  # here would refuse on every single heartbeat. See storageguard.go's armed().
  GUARD_MOUNT=''
}

# Create every missing ancestor of a path we are about to create, explicitly
# 0755, rather than leaving those modes to `install -d`'s implicit behaviour:
# the service user has to walk the whole chain to reach its objects directory.
# An ancestor that ALREADY exists is deliberately not touched — /var/platinum
# on any box that has run the compute host-agent is drwxr-x--- platinum:platinum,
# and silently widening another component's private directory is not this
# installer's call to make. Paths are charset- and traversal-checked by
# extract_plan_fields before anything reaches here.
ensure_traversable_ancestors() {
  local path="$1" parent ancestors=''
  parent="$(dirname "$path")"
  while [ "$parent" != / ] && [ "$parent" != . ]; do
    ancestors="$parent${ancestors:+ }$ancestors"
    parent="$(dirname "$parent")"
  done
  for parent in $ancestors; do
    [ -d "$parent" ] || install -d -m 0755 "$parent"
  done
}

# Mirrors install-cache-node.sh's generate_enroll_tls, deliberately invocation
# for invocation: the same self-signed P-256 leaf, the same ten-year lifetime,
# the same single IP SAN, the same 0600 on the key the moment it exists.
#
# The SAN is the host of the APPROVED endpoint and nothing else. A certificate
# whose SAN is the box's hostname, or its public NIC, is one no caller can
# verify against the address the control plane actually recorded -- and on this
# fleet that address is a tailnet IP, which is why the IP form is the one that
# matters.
generate_data_plane_tls() {
  local host="$1" cert_out="$2" key_out="$3"
  [[ "$host" =~ ^[0-9a-fA-F:.]{2,45}$ ]] || die 'refusing to generate TLS material for a malformed endpoint address'
  umask 077
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
    -keyout "$key_out" -out "$cert_out" -days 3650 -subj "/CN=$host" \
    -addext "subjectAltName=IP:$host" >/dev/null 2>&1 \
    || die 'failed to generate the self-signed data-plane TLS keypair'
  chmod 600 "$key_out"
  chmod 644 "$cert_out"
}

# SHA-256 over the SubjectPublicKeyInfo -- what a pinning client pins, and what
# survives a certificate renewal that keeps the key.
compute_spki_pin() {
  openssl pkey -in "$1" -pubout -outform der 2>/dev/null | openssl dgst -sha256 -r | awk '{print $1}'
}

# SHA-256 over the certificate's own DER bytes -- what `openssl x509
# -fingerprint -sha256` prints on the box, and what the agent logs at boot.
compute_cert_sha256() {
  openssl x509 -in "$1" -outform der 2>/dev/null | openssl dgst -sha256 -r | awk '{print $1}'
}

# The download is stok-gated, so the enrollment token has to be presented --
# and it travels the same way it does everywhere else in this script: in a 0600
# curl config file, never in argv where ps would read it.
#
# The URL must be THIS control plane's own origin, and that is enforced rather
# than assumed. Attaching a bearer to whatever host a plan happens to name
# would hand the enrollment token to that host, and the plan arrives over the
# network. The control plane builds the URL from the request this box made, so
# an honest one always matches --control-plane exactly.
fetch_agent_binary() {
  local token_file="$1" url="$2" want_sha="$3" dest="$INSTALL_TEMP_DIR/storage-agent"
  case "$url" in
    "$CONTROL_PLANE_URL"/*) ;;
    *) die "the plan points the agent binary at $url, which is not this control plane; refusing to send the enrollment token there" ;;
  esac
  local curl_config="$INSTALL_TEMP_DIR/binary-curl.conf"
  curl_config_with_token "$token_file" "$curl_config"
  curl --config "$curl_config" --silent --show-error --fail --location --max-time 300 \
      --output "$dest" "$url" \
    || die 'failed to download the storage-agent binary'
  local got; got="$(sha256sum "$dest" | awk '{print $1}')"
  [ "$got" = "$want_sha" ] || die "storage-agent sha256 is $got, not the approved $want_sha"
  install -m 0755 -o root -g root "$dest" "$BINARY_DEST"
}

ensure_service_user() {
  id -u "$SERVICE_USER" >/dev/null 2>&1 && return 0
  useradd --system --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
}

# register_node hands the control plane this node's facts and receives, over
# TLS, the only secrets that ever land on this box: the node's own control-plane
# API key, the upstream provider credential, and the local caller credential
# that consumers will present to this node. Nothing here is echoed and nothing
# reaches argv.
#
# The body is RegisterBody's shape, field for field, because that schema is
# .strict(): a near-miss here is not a dropped field, it is a 400 on the very
# last step of an install that has already prepared storage. This half was
# written against a different vocabulary and every field in it was wrong:
#
#   node_name / hostname   dropped. The node id comes from the one-time token,
#                          and the box's own name was already recorded — with
#                          the unspoofable source IP beside it — at inventory
#                          time. A box-asserted identity at register decides
#                          nothing, so sending it only invites belief.
#   listen                 -> endpoint. The control plane compares this string
#                          exactly against the endpoint an admin approved, so a
#                          bare host:port is not something it can check.
#                          Derived the way install-cache-node.sh derives it:
#                          https, or http for a loopback listener.
#   storage_mode           the VALUES move, not the field. 'shared-directory'
#                          and 'dedicated-filesystem' were this script's names
#                          for 'directory' and 'device' — which is what the plan
#                          calls them, what the enum accepts, and what
#                          storageNodeRaiseCeiling() keys a later capacity raise
#                          off. Two vocabularies for one fact is how a raise
#                          silently falls back to the conservative ceiling.
#   target_kind            dropped as a duplicate of storage_mode, now that the
#                          two agree on their values.
#   storage_root           dropped: it is data_root, or data_root/objects, by a
#                          rule this script owns. Reporting a derived path
#                          invites the control plane to act on it.
#
# New, because RegisterBody requires them: agent_version, and service_kind —
# which is NOT chosen here. It is the service an admin approved this box to run,
# read back out of the plan and re-asserted so a mismatch is caught before the
# node row exists.
#
# storage_mount and data_root are kept, and the control-plane schema was widened
# to accept them. They are what the plan NAMED, echoed back by the box that
# applied it, and for a directory-mode node they are the only record anywhere of
# where its bytes actually live — an operator reclaiming that space later has
# nothing else to go on.
register_node() {
  local token_file="$1" out_file="$2" body_file="$INSTALL_TEMP_DIR/register.json"
  local curl_config="$INSTALL_TEMP_DIR/register-curl.conf"
  curl_config_with_token "$token_file" "$curl_config"
  [ -n "$SERVICE_KIND" ] || die 'the approved plan names no service_kind; re-approve it in the admin panel'
  local endpoint
  case "$LISTEN" in
    127.*:*|\[::1\]:*) endpoint="http://$LISTEN" ;;
    *) endpoint="https://$LISTEN" ;;
  esac
  python3 - "$body_file" "$endpoint" "$CAPACITY_BYTES" "$SERVICE_KIND" "$TARGET_KIND" \
      "$STORAGE_FSTYPE" "$MOUNT" "$DATA_ROOT" "$SPKI_PIN_HEX" "$CERT_SHA256_HEX" <<'PY'
import json, os, sys
(path, endpoint, capacity, service_kind, target_kind, filesystem, mount, data_root,
 spki_pin, cert_sha256) = sys.argv[1:]
body = {
    # 'installer', matching what this script reported at inventory time and what
    # install-cache-node.sh reports: the agent binary on this box was fetched
    # from a plan, not built with a version this script can read.
    'agent_version': 'installer',
    'endpoint': endpoint,
    # Reported AFTER any clamp, so the control plane's view of this node's size
    # is what the box actually enforces rather than what was approved. The
    # approval is a ceiling; registering under it is expected and recorded.
    'capacity_bytes': int(capacity),
    'service_kind': service_kind,
    # 'directory' says the node is a guest on a filesystem it does not own: the
    # boot-drift guard is disarmed for it, and a later capacity raise is bounded
    # by 70% of free space rather than by the filesystem's size. That has to be
    # visible from the registry rather than inferred.
    'storage_mode': 'directory' if target_kind == 'directory' else 'device',
    'storage_mount': mount,
    'data_root': data_root,
}
if filesystem:
    body['filesystem'] = filesystem
# The certificate this box is about to serve on the approved endpoint, in both
# useful forms: the SPKI pin a client pins, and the certificate's own
# fingerprint an operator can read off the box with `openssl x509`. Neither is a
# secret and neither decides anything -- the control plane records what was
# reported, and it never dials a node to check.
if spki_pin:
    body['spki_pin_sha256'] = spki_pin
if cert_sha256:
    body['cert_sha256'] = cert_sha256
with open(path, 'w', encoding='utf-8') as f:
    json.dump(body, f)
os.chmod(path, 0o600)
PY
  umask 077
  curl --config "$curl_config" --silent --show-error --fail-with-body \
      --request POST --header 'Content-Type: application/json' \
      --data-binary "@$body_file" --output "$out_file" \
      "$CONTROL_PLANE_URL/internal/storage-nodes/register" \
    || die 'registration failed'
  chmod 0600 "$out_file"
}

install_credentials_from_register() {
  local response="$1"
  install -d -m 0755 /etc/platinum
  python3 - "$response" "$INSTALL_TEMP_DIR" <<'PY'
import json, os, re, sys
response, tmp = sys.argv[1:]
with open(response, encoding='utf-8') as f:
    d = json.load(f)

def need(value, pattern, name):
    value = '' if value is None else str(value)
    if not re.fullmatch(pattern, value):
        raise SystemExit('register response field %s is not acceptable' % name)
    return value

# `snode_` + a ULID, which is what the control plane mints and what the
# heartbeat URL carries. This pattern said `stor_`, and so did the agent's, so
# a perfectly good register response was refused after the token had already
# been consumed.
node_id = need(d.get('node_id'), r'snode_[A-Za-z0-9_-]{8,80}', 'node_id')
api_key = need(d.get('node_api_key'), r'\S{16,200}', 'node_api_key')
up = d.get('upstream_credentials') or {}
lo = d.get('local_credentials') or {}
ua = need(up.get('access_key'), r'\S{8,128}', 'upstream access_key')
us = need(up.get('secret_key'), r'\S{8,256}', 'upstream secret_key')
la = need(lo.get('access_key'), r'\S{8,128}', 'local access_key')
ls = need(lo.get('secret_key'), r'\S{8,256}', 'local secret_key')
if ua == la or us == ls:
    raise SystemExit('the control plane issued the same credential for the caller and the provider')

def write(name, text):
    path = os.path.join(tmp, name)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as f:
        f.write(text)

write('node-id', node_id + '\n')
write('node-api-key', api_key + '\n')
write('upstream-credentials', 'ACCESS_KEY=%s\nSECRET_KEY=%s\n' % (ua, us))
write('local-credentials', 'ACCESS_KEY=%s\nSECRET_KEY=%s\n' % (la, ls))
PY
  install -m 0600 -o "$SERVICE_USER" -g "$SERVICE_USER" "$INSTALL_TEMP_DIR/node-api-key" "$NODE_KEY_DEST"
  install -m 0600 -o "$SERVICE_USER" -g "$SERVICE_USER" "$INSTALL_TEMP_DIR/upstream-credentials" "$UPSTREAM_CREDS_DEST"
  install -m 0600 -o "$SERVICE_USER" -g "$SERVICE_USER" "$INSTALL_TEMP_DIR/local-credentials" "$LOCAL_CREDS_DEST"
  IFS= read -r NODE_ID < "$INSTALL_TEMP_DIR/node-id"
}

install_data_plane_tls() {
  local cert="$1" key="$2"
  install -d -m 0755 /etc/platinum
  install -m 0644 -o root -g root "$cert" "$TLS_CERT_DEST"
  install -m 0600 -o "$SERVICE_USER" -g "$SERVICE_USER" "$key" "$TLS_KEY_DEST"
}

write_env_file() {
  # No secret in this file. Every credential is a path to a 0600 file the
  # service account owns; this file is only knobs, and is therefore safe to read
  # when diagnosing a node.
  cat > "$INSTALL_TEMP_DIR/storage-agent.env" <<EOF
# Managed by install-storage-node.sh. Flip PT_STORAGE_NODE_ENABLED to 0 and
# restart to turn this node back into an ordinary box: it holds nothing
# authoritative, so there is nothing to drain first.
PT_STORAGE_NODE_ENABLED=1
PT_STORAGE_LISTEN=$LISTEN
PT_STORAGE_METRICS_LISTEN=127.0.0.1:19093
PT_STORAGE_ROOT=$STORAGE_ROOT
PT_STORAGE_CAPACITY_BYTES=$CAPACITY_BYTES
PT_STORAGE_MIN_FREE_BYTES=$MIN_FREE_BYTES
PT_STORAGE_MAX_OBJECT_BYTES=$MAX_OBJECT_BYTES
PT_STORAGE_REVALIDATE_TTL_SECONDS=$REVALIDATE_TTL_SECONDS
PT_STORAGE_UPSTREAM_ENDPOINT=$UPSTREAM_ENDPOINT
PT_STORAGE_UPSTREAM_REGION=$UPSTREAM_REGION
# The scope pin. The agent refuses anything outside this bucket and prefix
# BEFORE re-signing it with the provider credential, so a bug or a leaked local
# credential cannot become access to the rest of the object store.
PT_STORAGE_UPSTREAM_BUCKET=$UPSTREAM_BUCKET
PT_STORAGE_UPSTREAM_PREFIX=$UPSTREAM_PREFIX
PT_STORAGE_UPSTREAM_CREDENTIAL_FILE=$UPSTREAM_CREDS_DEST
PT_STORAGE_LOCAL_CREDENTIAL_FILE=$LOCAL_CREDS_DEST
PT_STORAGE_CONTROL_PLANE_URL=$CONTROL_PLANE_URL
PT_STORAGE_CONTROL_PLANE_API_KEY_FILE=$NODE_KEY_DEST
# The data listener's keypair. The agent parses it at startup and refuses to
# bind at all if it is unreadable or malformed, so an install that believed it
# was serving https can never quietly serve plaintext instead.
PT_STORAGE_TLS_CERT_FILE=$TLS_CERT_DEST
PT_STORAGE_TLS_KEY_FILE=$TLS_KEY_DEST
PT_STORAGE_NODE_ID=$NODE_ID
# Empty on a shared-directory node, which disarms the boot-drift guard. That is
# not a weakening: the guard's job is to prove this node's filesystem came back
# and is not an OS filesystem, and a shared-directory node has never claimed a
# filesystem to re-prove.
PT_STORAGE_GUARD_MOUNT=$GUARD_MOUNT
EOF
  install -m 0640 -o root -g "$SERVICE_USER" "$INSTALL_TEMP_DIR/storage-agent.env" "$ENV_DEST"
}

install_units() {
  write_agent_unit_file "$INSTALL_TEMP_DIR/agent.service"
  install -m 0644 -o root -g root "$INSTALL_TEMP_DIR/agent.service" "$UNIT_DEST"
  write_alert_unit_file "$INSTALL_TEMP_DIR/alert.service"
  install -m 0644 -o root -g root "$INSTALL_TEMP_DIR/alert.service" "$ALERT_UNIT_DEST"
  install -d -m 0755 "$DROPIN_DIR"
  # The base unit is ProtectSystem=strict. This is the one path it may write.
  cat > "$INSTALL_TEMP_DIR/20-storage.conf" <<EOF
[Unit]
RequiresMountsFor=$MOUNT
EOF
  # ConditionPathIsMountPoint belongs to a device-mode node only. A
  # directory-mode data root is a plain subdirectory and never a mount point,
  # so the condition would be unsatisfied on every boot and systemd would skip
  # the unit — silently, because a skipped unit counts as a successful no-op
  # and OnFailure= never fires for one.
  if [ "$TARGET_KIND" = device ]; then
    printf 'ConditionPathIsMountPoint=%s\n' "$MOUNT" >> "$INSTALL_TEMP_DIR/20-storage.conf"
  fi
  cat >> "$INSTALL_TEMP_DIR/20-storage.conf" <<EOF

[Service]
ReadWritePaths=$STORAGE_ROOT
EOF
  install -m 0644 -o root -g root "$INSTALL_TEMP_DIR/20-storage.conf" "$DROPIN_DIR/20-storage.conf"
  systemctl daemon-reload
  systemctl enable --now platinum-storage-agent.service
}

enroll_apply_plan() {
  # Tools every plan needs. The formatting toolchain (blkid/wipefs/mkfs.ext4/
  # flock) is required per target kind below instead: demanding mkfs.ext4 of a
  # plan that formats nothing would refuse a perfectly good directory install
  # on a box that simply has no e2fsprogs.
  require_command curl python3 lsblk findmnt sha256sum install systemctl useradd openssl
  [ "$(id -u)" -eq 0 ] || die 'phase 2 must run as root'
  CONTROL_PLANE_URL="${CONTROL_PLANE_URL:-${PT_STORAGE_ENROLL_CONTROL_PLANE_URL:-}}"
  NODE_ID_ARG="${NODE_ID_ARG:-${PT_STORAGE_ENROLL_NODE_NAME:-}}"
  validate_control_plane_url
  validate_node_name
  make_temp

  local token_file="$ENROLL_TOKEN_DEST"
  [ -f "$token_file" ] || die 'no enrollment token on this box; run phase 1 first'
  local plan="$INSTALL_TEMP_DIR/plan.json"
  post_stage "$token_file" 'waiting for an approved plan'
  poll_plan "$token_file" "$plan"

  local fields; fields="$(extract_plan_fields "$plan")" || die 'the approved plan was refused by the on-box gate'
  while IFS='=' read -r key value; do
    [ -n "$key" ] || continue
    printf -v "$key" '%s' "$value"
  done <<< "$fields"

  # The two target kinds diverge for exactly these two steps — verify the
  # target, then prepare it. Everything after this point (the sha256-verified
  # binary, registration, the credentials, the units, the token deletion) is
  # one shared path, because none of it depends on what the bytes land on.
  case "$TARGET_KIND" in
    device)
      post_stage "$token_file" 'verifying the approved disk on the box'
      assert_device_is_safe_to_format "$DEVICE" "$DEVICE_SERIAL"
      require_command blkid wipefs mkfs.ext4 flock mountpoint
      ensure_service_user

      post_stage "$token_file" 'formatting and mounting the storage filesystem'
      prepare_filesystem "$DEVICE" "$FS_LABEL" "$MOUNT" "$DATA_ROOT"
      # Not probed back off the mount: this script is the thing that chose it
      # one line above, and a device target that came back as anything else
      # would mean the mount is not the one just made.
      STORAGE_FSTYPE=ext4
      ;;
    directory)
      post_stage "$token_file" 'verifying the approved directory target on the box'
      require_command df du mountpoint runuser
      validate_directory_target
      ensure_service_user

      post_stage "$token_file" 'preparing the storage directory (nothing is formatted)'
      prepare_directory "$MOUNT" "$DATA_ROOT"
      ;;
    *) die "plan names an unknown target kind: $TARGET_KIND" ;;
  esac

  # The endpoint host the control plane approved, which is what the SAN must
  # name. LISTEN is the plan's own `host:port`, so the host is everything
  # before the last colon with any IPv6 brackets removed.
  local endpoint_host="${LISTEN%:*}"
  endpoint_host="${endpoint_host#[}"
  endpoint_host="${endpoint_host%]}"
  post_stage "$token_file" "generating the data-plane certificate | san $endpoint_host"
  local tls_cert="$INSTALL_TEMP_DIR/data-cert.pem" tls_key="$INSTALL_TEMP_DIR/data-key.pem"
  generate_data_plane_tls "$endpoint_host" "$tls_cert" "$tls_key"
  SPKI_PIN_HEX="$(compute_spki_pin "$tls_key")"
  CERT_SHA256_HEX="$(compute_cert_sha256 "$tls_cert")"
  [[ "$SPKI_PIN_HEX" =~ ^[0-9a-f]{64}$ ]] || die 'failed to compute the SPKI pin for the generated certificate'
  [[ "$CERT_SHA256_HEX" =~ ^[0-9a-f]{64}$ ]] || die 'failed to compute the fingerprint of the generated certificate'

  post_stage "$token_file" 'fetching the verified storage-agent binary'
  fetch_agent_binary "$token_file" "$BINARY_URL" "$BINARY_SHA256"

  post_stage "$token_file" 'registering the node'
  local response="$INSTALL_TEMP_DIR/register-response.json"
  register_node "$token_file" "$response"
  install_credentials_from_register "$response"
  install_data_plane_tls "$tls_cert" "$tls_key"
  # The marker now names the node this storage belongs to. Until this line it
  # still reads "unenrolled", which is exactly the state a half-finished install
  # should leave behind: on a device-mode node the agent's guard refuses on it.
  write_enrollment_marker "$MARKER_DIR" "$NODE_ID"

  write_env_file
  install_units

  post_stage "$token_file" 'storage node installed'
  # The token is single-use. Removing it is also what stops the oneshot from
  # running again on the next boot (ConditionPathExists), so it is the LAST
  # thing the apply does: a failure before this point is retryable, and a
  # failure after it would leave a node that is already registered.
  rm -f "$ENROLL_TOKEN_DEST"
  log "storage node $NODE_ID is live on $LISTEN ($TARGET_KIND target, $CAPACITY_BYTES bytes at $STORAGE_ROOT)"
  log "verify with: curl -sS localhost:19093/statusz; systemctl status platinum-storage-agent"
}

main() {
  parse_args "$@"
  if [ "$APPLY_PLAN_MODE" -eq 1 ]; then
    enroll_apply_plan
  else
    enroll_phase1
  fi
}

# Guarded so the test suite can source this file and exercise its functions
# directly. Phase 1 still installs THIS file verbatim as the phase-2 oneshot, so
# there is exactly one artefact an operator has to trust.
if [[ "${BASH_SOURCE[0]}" = "$0" ]]; then
  main "$@"
fi
