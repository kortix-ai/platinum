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
#               that array for capacity is never the right trade.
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
SERVICE_USER=platinum-storage
STORAGE_MARKER_BASENAME=.platinum-storage-node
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
POLL_TIMEOUT_SECONDS=3600
POLL_INTERVAL_SECONDS=10
POLL_LOG_INTERVAL_SECONDS=60

# Set from the approved plan in phase 2. 'device' is the default everywhere a
# target kind is absent: every plan written before directory mode existed is a
# device plan, and defaulting the other way would format a disk nobody chose.
TARGET_KIND=device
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
# capacity, the filesystem still has (floor + margin) bytes free.
#
# These two numbers are the control plane's `limits.storage_node_min_free_gib`
# and `limits.storage_node_min_free_pct` (apps/api/src/config.ts). They are
# duplicated here because this script is served byte-verbatim and unauthenticated
# and therefore cannot read the CP's config; apps/api/src/installStorageNodeSh.guards.test.ts
# asserts the two copies still agree, so a change to one fails the build until
# the other follows.
STORAGE_NODE_MIN_FREE_GIB=64
STORAGE_NODE_MIN_FREE_PCT=10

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
    try:
        if not ipaddress.ip_address(u.hostname).is_loopback:
            raise SystemExit(1)
    except ValueError:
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
    LISTEN_ADDR="$tailnet_ip:$DEFAULT_PORT"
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
if not (ip.is_loopback or ip.is_private or ip.is_link_local):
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
  IFS= read -r token || die 'no token on stdin'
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
  lsblk -J -b -o NAME,PATH,TYPE,SIZE,ROTA,RM,MODEL,SERIAL,WWN,FSTYPE,LABEL,PTTYPE,MOUNTPOINT \
    > "$lsblk_file" 2>/dev/null || die 'lsblk failed to enumerate block devices'
  # The mounted filesystems half of the inventory. Without it an admin can only
  # ever approve a device plan: the control plane refuses a directory plan whose
  # mount the box never reported, so a box with no spare disk would report a
  # devices list that is entirely blocked and offer no approvable target at all.
  findmnt -J -b -o TARGET,SOURCE,FSTYPE,SIZE,AVAIL,OPTIONS > "$findmnt_file" 2>/dev/null \
    || printf '{}' > "$findmnt_file"
  local os_sources=''
  for path in "${OS_ROLE_PATHS[@]}"; do
    [ -e "$path" ] || continue
    local source
    source="$(findmnt -n -o SOURCE --target "$path" 2>/dev/null || true)"
    [ -n "$source" ] && os_sources="$os_sources$source"$'\n'
  done
  printf '%s' "$os_sources" > "$INSTALL_TEMP_DIR/os-sources.txt"
  ls -l /dev/disk/by-id 2>/dev/null > "$INSTALL_TEMP_DIR/by-id.txt" || : > "$INSTALL_TEMP_DIR/by-id.txt"
  python3 - "$out_file" "$lsblk_file" "$INSTALL_TEMP_DIR/os-sources.txt" "$INSTALL_TEMP_DIR/by-id.txt" \
      "$NODE_ID_ARG" "$LISTEN_ADDR" "$findmnt_file" \
      "$STORAGE_NODE_MIN_FREE_GIB" "$STORAGE_NODE_MIN_FREE_PCT" <<'PY'
import json, os, subprocess, sys
(out, lsblk_path, os_sources_path, by_id_path, node_name, listen, findmnt_path,
 min_free_gib, min_free_pct) = sys.argv[1:]
with open(lsblk_path, encoding='utf-8') as f:
    tree = json.load(f)
os_sources = {line.strip() for line in open(os_sources_path, encoding='utf-8') if line.strip()}
by_id = {}
for line in open(by_id_path, encoding='utf-8'):
    parts = line.split()
    if len(parts) >= 11 and parts[-2] == '->':
        by_id.setdefault(os.path.basename(parts[-1]), []).append('/dev/disk/by-id/' + parts[-3])

def blocked(dev, children):
    reasons = []
    if dev.get('mountpoint'):
        reasons.append('mounted at ' + dev['mountpoint'])
    if dev.get('path') in os_sources:
        reasons.append('carries an OS filesystem')
    if dev.get('fstype'):
        reasons.append('carries a %s signature' % dev['fstype'])
    if dev.get('pttype'):
        reasons.append('carries a %s partition table' % dev['pttype'])
    for child in children:
        if child.get('mountpoint') or child.get('path') in os_sources:
            reasons.append('a partition of it is in use')
            break
    if dev.get('rm'):
        reasons.append('is removable')
    return reasons

devices = []
for dev in tree.get('blockdevices', []):
    if dev.get('type') != 'disk':
        continue
    children = dev.get('children', []) or []
    devices.append({
        'name': dev.get('name'), 'path': dev.get('path'), 'size_bytes': dev.get('size'),
        'model': dev.get('model'), 'serial': dev.get('serial'), 'wwn': dev.get('wwn'),
        'rotational': bool(dev.get('rota')), 'fstype': dev.get('fstype'),
        'label': dev.get('label'), 'pttype': dev.get('pttype'),
        'by_id_paths': sorted(by_id.get(dev.get('name'), [])),
        'blocked_reasons': blocked(dev, children),
    })

def read(path):
    try:
        return open(path, encoding='utf-8').read().strip()
    except OSError:
        return ''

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

def as_int(value):
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0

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
            # show, and approve against, the number this box will actually
            # accept — rather than the raw free space, which it never will.
            usable = avail_bytes - reserve - (size_bytes * margin_pct) // 100
            filesystems.append({
                'mount': target[:256],
                'source': (fs.get('source') or '')[:256],
                'fstype': fstype[:32],
                'size_bytes': size_bytes,
                'avail_bytes': avail_bytes,
                'usable_bytes': usable if usable > 0 else 0,
                'is_root': target == '/',
                'read_only': ',ro,' in ',%s,' % options,
            })
        walk(fs.get('children'))

walk(fs_tree.get('filesystems'))

inventory = {
    'node_name': node_name,
    'listen': listen,
    'hostname': os.uname().nodename,
    'kernel': os.uname().release,
    'os_release': read('/etc/os-release')[:2000],
    'devices': devices,
    'filesystems': filesystems,
    # The headroom rule these usable_bytes were computed under, so the control
    # plane can prove the box and the panel agree rather than assume it.
    'headroom': {'min_free_gib': int(min_free_gib), 'min_free_pct': margin_pct},
}
try:
    inventory['tailscale_status'] = subprocess.run(
        ['tailscale', 'status', '--json'], capture_output=True, text=True, timeout=10).stdout[:20000]
except Exception:
    pass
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
import json, re, sys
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

# Absent target_kind means device. Every plan written before directory mode
# existed is a device plan, and the admin panel's "format a whole disk" path
# still writes one with no target_kind at all.
target_kind = need(d.get('target_kind') or 'device', r'device|directory', 'target_kind')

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
    **device_fields,
    **path_fields,
    'CAPACITY_BYTES': need(d.get('capacity_bytes'), r'[1-9][0-9]{6,15}', 'capacity_bytes'),
    'MIN_FREE_BYTES': need(d.get('min_free_bytes', 8589934592), r'[1-9][0-9]{5,15}', 'min_free_bytes'),
    'MAX_OBJECT_BYTES': need(d.get('max_object_bytes', 67108864), r'[1-9][0-9]{3,12}', 'max_object_bytes'),
    'REVALIDATE_TTL_SECONDS': need(d.get('revalidate_ttl_seconds', 300), r'[1-9][0-9]{0,5}', 'revalidate_ttl_seconds'),
    'LISTEN': need(d.get('listen'), r'[0-9a-fA-F:.\[\]]{3,60}:[0-9]{2,5}', 'listen'),
    'BINARY_URL': need(d.get('binary_url'), r'https://[A-Za-z0-9_.:/%-]{5,300}', 'binary_url'),
    'BINARY_SHA256': need(d.get('binary_sha256'), r'[0-9a-f]{64}', 'binary_sha256'),
    'UPSTREAM_ENDPOINT': need(d.get('upstream_endpoint'), r'https://[A-Za-z0-9_.:-]{5,200}', 'upstream_endpoint'),
    'UPSTREAM_REGION': need(d.get('upstream_region'), r'[a-z0-9-]{2,32}', 'upstream_region'),
}
if fields['LISTEN'].rsplit(':', 1)[1] == '18048':
    raise SystemExit('plan asks for port 18048, which is the vsock-RPC port')
if urlsplit(fields['BINARY_URL']).scheme != 'https':
    raise SystemExit('binary_url must be https')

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
  # The parent directory has to exist for the data root to be creatable, and a
  # data root whose parent is the filesystem root means a top-level directory,
  # which is the same "is this disposable" ambiguity by another name.
  [ "$(dirname "$data_root")" != / ] || [ "$mount" != / ] \
    || die "plan data_root $data_root would be a top-level directory on the root filesystem"

  [ -e "$mount" ] || die "plan mount $mount does not exist on this box"
  [ -d "$mount" ] || die "plan mount $mount is not a directory"
  mountpoint -q "$mount" || die "plan mount $mount is not a mount point on this box"
  [ -w "$mount" ] || die "plan mount $mount is not writable"

  read -r source fstype options < <(findmnt -n -T "$mount" -o SOURCE,FSTYPE,OPTIONS) \
    || die "could not inspect the filesystem mounted at $mount"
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

fetch_agent_binary() {
  local url="$1" want_sha="$2" dest="$INSTALL_TEMP_DIR/storage-agent"
  curl --silent --show-error --fail --location --max-time 300 --output "$dest" "$url" \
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
register_node() {
  local token_file="$1" out_file="$2" body_file="$INSTALL_TEMP_DIR/register.json"
  local curl_config="$INSTALL_TEMP_DIR/register-curl.conf"
  curl_config_with_token "$token_file" "$curl_config"
  python3 - "$body_file" "$NODE_ID_ARG" "$LISTEN" "$CAPACITY_BYTES" "$MOUNT" "$DATA_ROOT" \
      "$TARGET_KIND" "$STORAGE_ROOT" <<'PY'
import json, os, sys
path, name, listen, capacity, mount, data_root, target_kind, storage_root = sys.argv[1:]
with open(path, 'w', encoding='utf-8') as f:
    json.dump({
        'node_name': name, 'listen': listen, 'capacity_bytes': int(capacity),
        'storage_mount': mount, 'data_root': data_root,
        'hostname': os.uname().nodename,
        # The capacity is reported AFTER any clamp, so the control plane's view
        # of this node's size is what the box actually enforces, not what was
        # approved. 'shared-directory' says the node is a guest on a filesystem
        # it does not own — the boot-drift guard is disarmed for it, and that
        # has to be visible from the registry rather than inferred.
        'storage_mode': 'shared-directory' if target_kind == 'directory' else 'dedicated-filesystem',
        'target_kind': target_kind,
        'storage_root': storage_root,
    }, f)
PY
  umask 077
  curl --config "$curl_config" --silent --show-error --fail-with-body \
      --request POST --header 'Content-Type: application/json' \
      --data-binary "@$body_file" --output "$out_file" \
      "$CONTROL_PLANE_URL/internal/storage-nodes/enrollment/register" \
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

node_id = need(d.get('node_id'), r'stor_[A-Za-z0-9_-]{8,80}', 'node_id')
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
PT_STORAGE_UPSTREAM_CREDENTIAL_FILE=$UPSTREAM_CREDS_DEST
PT_STORAGE_LOCAL_CREDENTIAL_FILE=$LOCAL_CREDS_DEST
PT_STORAGE_CONTROL_PLANE_URL=$CONTROL_PLANE_URL
PT_STORAGE_CONTROL_PLANE_API_KEY_FILE=$NODE_KEY_DEST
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
  require_command curl python3 lsblk findmnt sha256sum install systemctl useradd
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

  post_stage "$token_file" 'fetching the verified storage-agent binary'
  fetch_agent_binary "$BINARY_URL" "$BINARY_SHA256"

  post_stage "$token_file" 'registering the node'
  local response="$INSTALL_TEMP_DIR/register-response.json"
  register_node "$token_file" "$response"
  install_credentials_from_register "$response"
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
