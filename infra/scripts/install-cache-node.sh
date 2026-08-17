#!/usr/bin/env bash
# Install the provider-neutral Platinum regional cache service on an already
# provisioned Linux server. A dedicated data mount is the safe default, with an
# explicit bounded escape hatch for an existing shared filesystem. In this
# unmanaged mode, the script never partitions, formats, mounts, or deletes
# storage.
#
# --enroll is a second, managed mode: an admin mints a one-time token in the
# admin panel, the operator pastes this whole file plus that token on the box,
# and the control plane picks the disk instead of a human running lsblk/mkfs
# by hand. That mode DOES format a disk, but only a disk that (a) an admin
# selected in an audited action, (b) this script independently re-verifies is
# blank (or that a human typed the serial for, at this terminal, to confirm a
# wipe), and (c) is never addressed by anything less stable than
# /dev/disk/by-id. See the "managed enrollment" section below for the guards.
#
# This file is served byte-verbatim, unauthenticated, from the repo at
# GET /install-cache-node.sh — it must stay a single self-contained script
# with no other repo-relative reads, because that is the only file a fresh box
# ever receives.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

UNIT_SOURCE="$REPO_ROOT/infra/systemd/platinum-cache-agent.service"
ALERT_UNIT_SOURCE="$REPO_ROOT/infra/systemd/platinum-cache-agent-alert.service"
ALERT_SCRIPT_SOURCE="$REPO_ROOT/infra/scripts/onfailure-alert.sh"
BINARY_SOURCE="$REPO_ROOT/dist/cache-agent"
BINARY_DEST=/usr/local/bin/platinum-cache-agent
UNIT_DEST=/etc/systemd/system/platinum-cache-agent.service
ALERT_UNIT_DEST=/etc/systemd/system/platinum-cache-agent-alert.service
ALERT_SCRIPT_DEST=/usr/local/libexec/platinum-onfailure-alert
DROPIN_DIR=/etc/systemd/system/platinum-cache-agent.service.d
ENV_DEST=/etc/platinum/cache-agent.env
NODE_KEY_DEST=/etc/platinum/cache-node-api-key
GRANT_KEYRING_DEST=/var/lib/platinum-cache-agent/cache-grant-public-keys.json
LEGACY_BEARER_DEST=/etc/platinum/cache-agent.token
TLS_CERT_DEST=/etc/platinum/cache-data-plane-cert.pem
TLS_KEY_DEST=/etc/platinum/cache-data-plane-key.pem
TLS_CLIENT_CA_DEST=/etc/platinum/cache-data-plane-client-ca.pem
CONTROL_PLANE_CA_DEST=/etc/platinum/cache-control-plane-ca.pem
CONTROL_PLANE_CLIENT_CERT_DEST=/etc/platinum/cache-control-plane-client-cert.pem
CONTROL_PLANE_CLIENT_KEY_DEST=/etc/platinum/cache-control-plane-client-key.pem

DATA_ROOT=''
CAPACITY_BYTES=''
LISTEN=127.0.0.1:8082
TOKEN_MODE=''
TOKEN_SOURCE=''
CONTROL_PLANE_URL=''
STORAGE_KIND=''
DRY_RUN=0
ALLOW_SHARED_FILESYSTEM=0
INSTALL_TEMP_DIR=''
TLS_CERT_SOURCE=''
TLS_KEY_SOURCE=''
TLS_CLIENT_CA_SOURCE=''
CONTROL_PLANE_CA_SOURCE=''
CONTROL_PLANE_CLIENT_CERT_SOURCE=''
CONTROL_PLANE_CLIENT_KEY_SOURCE=''
LISTEN_LOOPBACK=0
REGISTER_ENDPOINT=''
REGISTERED_NODE_ID=''
INSTALL_COMPLETED=0
REGISTRATION_ATTEMPTED=0
MAX_CACHE_CAPACITY_BYTES=32000000000000
INDEX_MEMORY_BYTES=''
MAX_INDEX_ENTRIES=''
PROCESS_MEMORY_HIGH_BYTES=''
PROCESS_MEMORY_MAX_BYTES=''
GO_MEMORY_LIMIT_BYTES=''
INDEX_BYTES_PER_ENTRY=256
MAX_INDEX_MEMORY_BYTES=8192000000
MAX_INDEX_ENTRIES_HARD=32000000
SPKI_PIN_HEX=''
BINARY_SOURCE_EXPLICIT=0

# ── Managed enrollment (--enroll) state ─────────────────────────────────────
ENROLL_MODE=0
APPLY_PLAN_MODE=0
NODE_ID_ARG=''
ALLOW_WIPE_SIGNATURES=0
ENROLL_ENV_DEST=/etc/platinum/cache-enroll.env
ENROLL_TOKEN_DEST=/etc/platinum/cache-enroll-token
ENROLL_RUNNER_DEST=/usr/local/libexec/platinum-cache-enroll-apply
ENROLL_UNIT_DEST=/etc/systemd/system/platinum-cache-enroll.service
ENROLL_DATA_ROOT=/var/platinum/cache
ENROLL_LISTEN_PORT=8082
ENROLL_DEFAULT_FS_LABEL=ptcache
ENROLL_POLL_INTERVAL_SECONDS=5
ENROLL_POLL_LOG_INTERVAL_SECONDS=60
ENROLL_POLL_TIMEOUT_SECONDS=3600
ENROLL_MIN_TOKEN_TTL_SECONDS=900

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
log() { printf '==> %s\n' "$*"; }

usage() {
  cat <<'EOF'
Install a Platinum regional cache node. This script does not provision, format,
mount, or delete disks.

Usage:
  sudo infra/scripts/install-cache-node.sh \
    --data-root /mnt/platinum-cache \
    --capacity-bytes 1500000000000 \
    --listen 10.0.0.12:8082 \
    --control-plane-url https://api.platinum.dev \
    --storage-kind sata-ssd \
    --tls-cert-file /root/cache-server.pem \
    --tls-key-file /root/cache-server-key.pem \
    --token-stdin [--binary ./dist/cache-agent]

Enrollment token input (choose exactly one):
  --token-stdin       Read one one-time ctok line from stdin. It is never
                      echoed, persisted, or reused as a data-plane bearer.
  --token-file PATH   Read an existing root-owned 0600 regular ctok file.

Required:
  --data-root PATH       Existing dedicated mount point for disposable data by
                         default, or a safe subdirectory with the explicit
                         shared-filesystem option.
  --capacity-bytes N     Explicit cache budget. It must fit on the filesystem.
  --control-plane-url U  Control-plane origin used once for registration and
                         later for node-scoped heartbeats.
  --storage-kind K       One of: hdd, sata-ssd, nvme, network.

Optional:
  --listen ADDR          Bind address (default: 127.0.0.1:8082). In production,
                         use a private-network address with TLS. Wildcard binds
                         and remote plaintext HTTP are refused.
  --tls-cert-file PATH   Server certificate chain. Required with a non-loopback
                         listen address.
  --tls-key-file PATH    Private key paired with --tls-cert-file.
  --tls-client-ca-file PATH
                         Optional CA that makes the data plane require mTLS.
  --control-plane-ca-file PATH
                         Optional pinned CA for enrollment and heartbeats.
  --control-plane-client-cert-file PATH
  --control-plane-client-key-file PATH
                         Optional mTLS identity for the control plane. These two
                         inputs must be supplied together.
  --binary PATH          cache-agent binary (default: ./dist/cache-agent).
  --allow-shared-filesystem
                         Permit a canonical non-broad subdirectory on a shared
                         filesystem. The budget is then capped at 70% of currently
                         available bytes. A dedicated mount remains the default.
  --dry-run              Validate and print a non-secret plan; make no changes.
  -h, --help             Show this help.

Managed enrollment (the admin panel's "add cache node" flow):
  sudo bash install-cache-node.sh --control-plane <url> --node <node-id> \
    --enroll --token-stdin

  Phase 1 (this invocation) probes disks, existing filesystems, and NICs
  read-only, reports the inventory, installs a systemd oneshot unit to
  continue in the background, and exits. It is then safe to close the
  terminal: pick a data disk to format, or an existing filesystem to hold a
  cache directory instead, in the admin panel whenever you're ready, and the
  box applies the approved plan on its own. Phase 1 never formats anything,
  and a plan that reuses an existing filesystem never formats anything either.

  --control-plane URL    Same as --control-plane-url, accepted under the name
                         the admin panel prints.
  --node NODE_ID          The node id shown in the admin panel for this token.
  --enroll                Run the managed flow instead of the flags above.
  --allow-wipe-signatures Combined with a serial typed at this terminal, the
                         only way to let the managed flow reuse a disk that
                         already carries a filesystem or partition table. The
                         box refuses that disk outright without this.
  --apply-plan            Internal: what the installed oneshot unit runs.
                         Reads its token from /etc/platinum/cache-enroll-token,
                         not stdin.

Status after installation:
  systemctl status --no-pager platinum-cache-agent
  journalctl -u platinum-cache-agent --since=-10m --no-pager
  curl --fail --silent --cacert <issuing-ca.pem> https://<private-address>:8082/healthz

Manual uninstall guidance (not executed by this installer):
  1. systemctl disable --now platinum-cache-agent
  2. remove the unit, its drop-in, binary, env file, node heartbeat key, and
     pinned grant public-keyring and TLS files manually
  3. systemctl daemon-reload
  4. inspect the mounted data path, then remove it only if intentionally desired

Cache data is disposable, but this installer deliberately provides no destructive
uninstall mode and never removes cache data.
EOF
}

parse_args() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --data-root) [ "$#" -ge 2 ] || die '--data-root needs a value'; DATA_ROOT="$2"; shift 2 ;;
      --capacity-bytes) [ "$#" -ge 2 ] || die '--capacity-bytes needs a value'; CAPACITY_BYTES="$2"; shift 2 ;;
      --listen) [ "$#" -ge 2 ] || die '--listen needs a value'; LISTEN="$2"; shift 2 ;;
      --control-plane-url|--control-plane) [ "$#" -ge 2 ] || die "$1 needs a value"; CONTROL_PLANE_URL="$2"; shift 2 ;;
      --storage-kind) [ "$#" -ge 2 ] || die '--storage-kind needs a value'; STORAGE_KIND="$2"; shift 2 ;;
      --binary) [ "$#" -ge 2 ] || die '--binary needs a value'; BINARY_SOURCE="$2"; BINARY_SOURCE_EXPLICIT=1; shift 2 ;;
      --node) [ "$#" -ge 2 ] || die '--node needs a value'; NODE_ID_ARG="$2"; shift 2 ;;
      --enroll) ENROLL_MODE=1; shift ;;
      --apply-plan) APPLY_PLAN_MODE=1; shift ;;
      --allow-wipe-signatures) ALLOW_WIPE_SIGNATURES=1; shift ;;
      --tls-cert-file) [ "$#" -ge 2 ] || die '--tls-cert-file needs a path'; TLS_CERT_SOURCE="$2"; shift 2 ;;
      --tls-key-file) [ "$#" -ge 2 ] || die '--tls-key-file needs a path'; TLS_KEY_SOURCE="$2"; shift 2 ;;
      --tls-client-ca-file) [ "$#" -ge 2 ] || die '--tls-client-ca-file needs a path'; TLS_CLIENT_CA_SOURCE="$2"; shift 2 ;;
      --control-plane-ca-file) [ "$#" -ge 2 ] || die '--control-plane-ca-file needs a path'; CONTROL_PLANE_CA_SOURCE="$2"; shift 2 ;;
      --control-plane-client-cert-file) [ "$#" -ge 2 ] || die '--control-plane-client-cert-file needs a path'; CONTROL_PLANE_CLIENT_CERT_SOURCE="$2"; shift 2 ;;
      --control-plane-client-key-file) [ "$#" -ge 2 ] || die '--control-plane-client-key-file needs a path'; CONTROL_PLANE_CLIENT_KEY_SOURCE="$2"; shift 2 ;;
      --allow-shared-filesystem) ALLOW_SHARED_FILESYSTEM=1; shift ;;
      --token-stdin) [ -z "$TOKEN_MODE" ] || die 'choose exactly one token input mode'; TOKEN_MODE=stdin; shift ;;
      --token-file) [ "$#" -ge 2 ] || die '--token-file needs a path'; [ -z "$TOKEN_MODE" ] || die 'choose exactly one token input mode'; TOKEN_MODE=file; TOKEN_SOURCE="$2"; shift 2 ;;
      --dry-run) DRY_RUN=1; shift ;;
      -h|--help) usage; exit 0 ;;
      *) die "unknown argument: $1" ;;
    esac
  done
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

validate_listen() {
  [ -n "$LISTEN" ] || die '--listen must not be empty'
  case "$LISTEN" in
    :*|0.0.0.0:*|'[::]':*|::*|*'/'*|*[$'\t\r\n ']* )
      die '--listen must be a concrete loopback or private-network address, not a wildcard'
      ;;
  esac
  local port="${LISTEN##*:}"
  [[ "$port" =~ ^[0-9]+$ ]] || die '--listen must end in a numeric port'
  [ "$port" -ge 1 ] && [ "$port" -le 65535 ] || die '--listen port must be between 1 and 65535'

  local host="${LISTEN%:*}"
  case "$host" in
    127.*|'[::1]') LISTEN_LOOPBACK=1 ;;
    10.*|192.168.*|'[fc'*|'[fd'*) LISTEN_LOOPBACK=0 ;;
    172.*)
      local second_octet="${host#172.}"
      second_octet="${second_octet%%.*}"
      [[ "$second_octet" =~ ^[0-9]+$ ]] && [ "$second_octet" -ge 16 ] && [ "$second_octet" -le 31 ] \
        || die '--listen must use loopback or an RFC1918/ULA private address'
      ;;
    *) die '--listen must use loopback or an RFC1918/ULA private address' ;;
  esac
}

validate_capacity() {
  [[ "$CAPACITY_BYTES" =~ ^[1-9][0-9]*$ ]] || die '--capacity-bytes must be a positive integer'
  [ "${#CAPACITY_BYTES}" -le "${#MAX_CACHE_CAPACITY_BYTES}" ] \
    || die "--capacity-bytes exceeds supported maximum ($MAX_CACHE_CAPACITY_BYTES)"
  [ "$CAPACITY_BYTES" -le "$MAX_CACHE_CAPACITY_BYTES" ] \
    || die "--capacity-bytes exceeds supported maximum ($MAX_CACHE_CAPACITY_BYTES)"
}

derive_memory_limits() {
  local total_bytes=''
  if [ -r /proc/meminfo ]; then
    local total_kib
    total_kib="$(awk '/^MemTotal:/ { print $2; exit }' /proc/meminfo)"
    [[ "$total_kib" =~ ^[1-9][0-9]*$ ]] || die 'could not inspect host memory'
    total_bytes=$((total_kib * 1024))
  elif command -v sysctl >/dev/null 2>&1; then
    # Keeps the behavioral dry-run portable to the local Mac development rig.
    total_bytes="$(sysctl -n hw.memsize 2>/dev/null || true)"
  fi
  [[ "$total_bytes" =~ ^[1-9][0-9]*$ ]] || die 'could not inspect host memory'
  [ "$total_bytes" -ge 1073741824 ] || die 'cache nodes require at least 1 GiB of RAM'

  INDEX_MEMORY_BYTES=$((total_bytes / 4))
  [ "$INDEX_MEMORY_BYTES" -le "$MAX_INDEX_MEMORY_BYTES" ] || INDEX_MEMORY_BYTES=$MAX_INDEX_MEMORY_BYTES
  MAX_INDEX_ENTRIES=$((INDEX_MEMORY_BYTES / INDEX_BYTES_PER_ENTRY))
  [ "$MAX_INDEX_ENTRIES" -le "$MAX_INDEX_ENTRIES_HARD" ] || MAX_INDEX_ENTRIES=$MAX_INDEX_ENTRIES_HARD

  # Leave a bounded runtime envelope for TLS, request bodies, verification,
  # heartbeat state, and the Go runtime in addition to the index estimate.
  local overhead_bytes=1073741824 upper_bytes=$((total_bytes * 3 / 4))
  [ "$total_bytes" -ge 4294967296 ] || overhead_bytes=$((total_bytes / 4))
  PROCESS_MEMORY_MAX_BYTES=$((INDEX_MEMORY_BYTES + overhead_bytes))
  [ "$PROCESS_MEMORY_MAX_BYTES" -le "$upper_bytes" ] || PROCESS_MEMORY_MAX_BYTES=$upper_bytes
  PROCESS_MEMORY_HIGH_BYTES=$((PROCESS_MEMORY_MAX_BYTES * 9 / 10))
  GO_MEMORY_LIMIT_BYTES=$((PROCESS_MEMORY_MAX_BYTES * 17 / 20))
}

validate_control_plane_url() {
  [ -n "$CONTROL_PLANE_URL" ] || die '--control-plane-url is required'
  python3 - "$CONTROL_PLANE_URL" <<'PY' || die '--control-plane-url must be an HTTPS origin, or an HTTP loopback origin, without credentials, path, query, or fragment'
import ipaddress, sys, urllib.parse
u = urllib.parse.urlsplit(sys.argv[1])
valid_origin = bool(u.hostname) and not u.username and not u.password and not u.path and not u.query and not u.fragment
if not valid_origin or u.scheme not in ('http', 'https'):
    raise SystemExit(1)
if u.scheme == 'http':
    try:
        loopback = ipaddress.ip_address(u.hostname).is_loopback
    except ValueError:
        loopback = False
    if not loopback:
        raise SystemExit(1)
try:
    if u.port is not None and not 1 <= u.port <= 65535:
        raise SystemExit(1)
except ValueError:
    raise SystemExit(1)
PY
}

validate_control_plane() {
  validate_control_plane_url
  case "$STORAGE_KIND" in
    hdd|sata-ssd|nvme|network) ;;
    *) die '--storage-kind must be hdd, sata-ssd, nvme, or network' ;;
  esac
}

validate_data_root() {
  [ -n "$DATA_ROOT" ] || die '--data-root is required'
  [[ "$DATA_ROOT" =~ ^/[A-Za-z0-9._/-]+$ ]] || die '--data-root must be an absolute path without whitespace'
  case "/$DATA_ROOT/" in
    *'/../'*|*'/./'*) die '--data-root must be a canonical path without . or .. components' ;;
  esac
  DATA_ROOT="${DATA_ROOT%/}"
  [ -n "$DATA_ROOT" ] || DATA_ROOT=/
  case "$DATA_ROOT" in
    /|/boot|/boot/efi|/etc|/home|/media|/mnt|/opt|/proc|/root|/run|/srv|/sys|/tmp|/usr|/var|/var/lib|/var/log|/var/platinum|/var/platinum/data)
      die "refusing dangerous broad data root: $DATA_ROOT"
      ;;
  esac
  [ ! -L "$DATA_ROOT" ] || die '--data-root must not be a symbolic link'
  [ -d "$DATA_ROOT" ] || die '--data-root must already exist and be mounted'

  local canonical
  canonical="$(cd "$DATA_ROOT" && pwd -P)"
  [ "$canonical" = "$DATA_ROOT" ] || die '--data-root or one of its path components is a symbolic link'
  local dedicated_mount=1
  if ! mountpoint -q "$DATA_ROOT"; then
    dedicated_mount=0
    [ "$ALLOW_SHARED_FILESYSTEM" -eq 1 ] \
      || die '--data-root must be a dedicated mount point (or explicitly use --allow-shared-filesystem)'
  fi

  local source fstype options
  read -r source fstype options < <(findmnt -n -T "$DATA_ROOT" -o SOURCE,FSTYPE,OPTIONS)
  [ -n "${source:-}" ] && [ -n "${fstype:-}" ] || die 'could not inspect the data mount'
  case ",${options:-}," in
    *,rw,* ) ;;
    *) die '--data-root mount must be read-write' ;;
  esac

  local fs_size fs_available
  read -r fs_size fs_available < <(df -B1 --output=size,avail "$DATA_ROOT" | tail -n 1)
  [[ "$fs_size" =~ ^[0-9]+$ ]] && [[ "$fs_available" =~ ^[0-9]+$ ]] || die 'could not inspect filesystem capacity'
  if [ "$dedicated_mount" -eq 1 ]; then
    [ "$CAPACITY_BYTES" -le "$fs_size" ] || die '--capacity-bytes exceeds the mounted filesystem size'
  else
    # Divide first to retain safe signed shell arithmetic even on very large
    # filesystems. The rounding difference is at most 69 bytes.
    local shared_limit=$((fs_available / 100 * 70))
    [ "$CAPACITY_BYTES" -le "$shared_limit" ] \
      || die '--capacity-bytes on a shared filesystem must not exceed 70% of currently available bytes'
  fi

  MOUNT_SOURCE="$source"
  MOUNT_FSTYPE="$fstype"
  FS_SIZE_BYTES="$fs_size"
  FS_AVAILABLE_BYTES="$fs_available"
  DEDICATED_MOUNT="$dedicated_mount"
}

validate_binary() {
  [ -f "$BINARY_SOURCE" ] && [ -x "$BINARY_SOURCE" ] || die "cache-agent binary is not executable: $BINARY_SOURCE"
  [ -f "$UNIT_SOURCE" ] || die "systemd unit not found: $UNIT_SOURCE"
}

validate_material_file() {
  local label="$1" path="$2" private="$3"
  [[ "$path" = /* ]] || die "$label must be an absolute path"
  [ ! -L "$path" ] || die "$label must not be a symbolic link"
  [ -f "$path" ] || die "$label must be a regular file"
  local size mode
  size="$(stat -c '%s' "$path")"
  [ "$size" -gt 0 ] && [ "$size" -le 1048576 ] || die "$label must contain 1 to 1048576 bytes"
  if [ "$private" -eq 1 ]; then
    mode="$(stat -c '%a' "$path")"
    [ $((8#$mode & 077)) -eq 0 ] || die "$label must not be accessible by group or other users"
  fi
}

validate_tls_inputs() {
  if { [ -n "$TLS_CERT_SOURCE" ] && [ -z "$TLS_KEY_SOURCE" ]; } || \
     { [ -z "$TLS_CERT_SOURCE" ] && [ -n "$TLS_KEY_SOURCE" ]; }; then
    die '--tls-cert-file and --tls-key-file must be set together'
  fi
  if [ "$LISTEN_LOOPBACK" -ne 1 ] && [ -z "$TLS_CERT_SOURCE" ]; then
    die 'a non-loopback --listen requires --tls-cert-file and --tls-key-file'
  fi
  [ -z "$TLS_CLIENT_CA_SOURCE" ] || [ -n "$TLS_CERT_SOURCE" ] || die '--tls-client-ca-file requires server TLS'
  if { [ -n "$CONTROL_PLANE_CLIENT_CERT_SOURCE" ] && [ -z "$CONTROL_PLANE_CLIENT_KEY_SOURCE" ]; } || \
     { [ -z "$CONTROL_PLANE_CLIENT_CERT_SOURCE" ] && [ -n "$CONTROL_PLANE_CLIENT_KEY_SOURCE" ]; }; then
    die '--control-plane-client-cert-file and --control-plane-client-key-file must be set together'
  fi
  [ -z "$TLS_CERT_SOURCE" ] || validate_material_file '--tls-cert-file' "$TLS_CERT_SOURCE" 0
  [ -z "$TLS_KEY_SOURCE" ] || validate_material_file '--tls-key-file' "$TLS_KEY_SOURCE" 1
  [ -z "$TLS_CLIENT_CA_SOURCE" ] || validate_material_file '--tls-client-ca-file' "$TLS_CLIENT_CA_SOURCE" 0
  [ -z "$CONTROL_PLANE_CA_SOURCE" ] || validate_material_file '--control-plane-ca-file' "$CONTROL_PLANE_CA_SOURCE" 0
  [ -z "$CONTROL_PLANE_CLIENT_CERT_SOURCE" ] || validate_material_file '--control-plane-client-cert-file' "$CONTROL_PLANE_CLIENT_CERT_SOURCE" 0
  [ -z "$CONTROL_PLANE_CLIENT_KEY_SOURCE" ] || validate_material_file '--control-plane-client-key-file' "$CONTROL_PLANE_CLIENT_KEY_SOURCE" 1
}

validate_no_legacy_bearer() {
  [ ! -e "$LEGACY_BEARER_DEST" ] && [ ! -L "$LEGACY_BEARER_DEST" ] \
    || die "legacy static bearer found at $LEGACY_BEARER_DEST; remove it explicitly before a supervised signed-mode install"
}

validate_token_file() {
  local path="$1"
  [[ "$path" = /* ]] || die '--token-file must be an absolute path'
  [ ! -L "$path" ] || die '--token-file must not be a symbolic link'
  [ -f "$path" ] || die '--token-file must be a regular file'
  [ "$(stat -c '%u' "$path")" = 0 ] || die '--token-file must be owned by root'
  local mode size
  mode="$(stat -c '%a' "$path")"
  [[ "$mode" =~ ^[0-7]{3,4}$ ]] || die 'could not inspect token file permissions'
  [ $((8#$mode & 077)) -eq 0 ] || die '--token-file must not be accessible by group or other users'
  size="$(stat -c '%s' "$path")"
  [ "$size" -gt 0 ] && [ "$size" -le 4096 ] || die '--token-file must contain 1 to 4096 bytes'
  python3 - "$path" <<'PY' || die '--token-file must contain exactly one non-empty ctok line'
import re, sys
raw = open(sys.argv[1], 'rb').read()
if raw.endswith(b'\r\n'):
    raw = raw[:-2]
elif raw.endswith(b'\n'):
    raw = raw[:-1]
if not re.fullmatch(rb'ctok_[a-z0-9]+', raw):
    raise SystemExit(1)
PY
}

validate_inputs() {
  [ -n "$TOKEN_MODE" ] || die 'choose --token-stdin or --token-file'
  validate_capacity
  validate_listen
  validate_binary
  require_command findmnt
  require_command mountpoint
  require_command df
  require_command stat
  require_command curl
  require_command python3
  require_command awk
  validate_control_plane
  validate_data_root
  derive_memory_limits
  validate_tls_inputs
  if [ "$LISTEN_LOOPBACK" -eq 1 ]; then
    REGISTER_ENDPOINT="http://$LISTEN"
  else
    REGISTER_ENDPOINT="https://$LISTEN"
  fi
  validate_no_legacy_bearer
  if [ "$TOKEN_MODE" = file ]; then
    validate_token_file "$TOKEN_SOURCE"
  fi
}

cleanup_install_temp() {
  if [ -n "$INSTALL_TEMP_DIR" ] && [ -d "$INSTALL_TEMP_DIR" ]; then
    rm -rf -- "$INSTALL_TEMP_DIR"
  fi
}

cleanup_install() {
  local status="$?"
  cleanup_install_temp
  if [ "$status" -ne 0 ] && [ "$REGISTRATION_ATTEMPTED" -eq 1 ]; then
    if [ -n "$REGISTERED_NODE_ID" ]; then
      printf 'WARNING: cache node %s was registered but local installation failed. Disable or delete that node in the admin UI before retrying; the one-time ctok was consumed.\n' "$REGISTERED_NODE_ID" >&2
    else
      printf 'WARNING: cache-node registration may have consumed the one-time ctok before local installation failed. Inspect the admin UI before retrying.\n' >&2
    fi
  fi
  return "$status"
}

stage_local_artifacts() {
  local stage="$1"
  install -d -m 0700 "$stage"
  install -m 0755 "$BINARY_SOURCE" "$stage/cache-agent"
  install -m 0644 "$UNIT_SOURCE" "$stage/platinum-cache-agent.service"
  install -m 0644 "$ALERT_UNIT_SOURCE" "$stage/platinum-cache-agent-alert.service"
  install -m 0755 "$ALERT_SCRIPT_SOURCE" "$stage/platinum-onfailure-alert"
  [ -z "$TLS_CERT_SOURCE" ] || install -m 0644 "$TLS_CERT_SOURCE" "$stage/data-cert.pem"
  [ -z "$TLS_KEY_SOURCE" ] || install -m 0600 "$TLS_KEY_SOURCE" "$stage/data-key.pem"
  [ -z "$TLS_CLIENT_CA_SOURCE" ] || install -m 0644 "$TLS_CLIENT_CA_SOURCE" "$stage/data-client-ca.pem"
  [ -z "$CONTROL_PLANE_CA_SOURCE" ] || install -m 0644 "$CONTROL_PLANE_CA_SOURCE" "$stage/control-plane-ca.pem"
  [ -z "$CONTROL_PLANE_CLIENT_CERT_SOURCE" ] || install -m 0644 "$CONTROL_PLANE_CLIENT_CERT_SOURCE" "$stage/control-plane-client-cert.pem"
  [ -z "$CONTROL_PLANE_CLIENT_KEY_SOURCE" ] || install -m 0600 "$CONTROL_PLANE_CLIENT_KEY_SOURCE" "$stage/control-plane-client-key.pem"
  BINARY_SOURCE="$stage/cache-agent"
  UNIT_SOURCE="$stage/platinum-cache-agent.service"
  ALERT_UNIT_SOURCE="$stage/platinum-cache-agent-alert.service"
  ALERT_SCRIPT_SOURCE="$stage/platinum-onfailure-alert"
  [ -z "$TLS_CERT_SOURCE" ] || TLS_CERT_SOURCE="$stage/data-cert.pem"
  [ -z "$TLS_KEY_SOURCE" ] || TLS_KEY_SOURCE="$stage/data-key.pem"
  [ -z "$TLS_CLIENT_CA_SOURCE" ] || TLS_CLIENT_CA_SOURCE="$stage/data-client-ca.pem"
  [ -z "$CONTROL_PLANE_CA_SOURCE" ] || CONTROL_PLANE_CA_SOURCE="$stage/control-plane-ca.pem"
  [ -z "$CONTROL_PLANE_CLIENT_CERT_SOURCE" ] || CONTROL_PLANE_CLIENT_CERT_SOURCE="$stage/control-plane-client-cert.pem"
  [ -z "$CONTROL_PLANE_CLIENT_KEY_SOURCE" ] || CONTROL_PLANE_CLIENT_KEY_SOURCE="$stage/control-plane-client-key.pem"
}

print_plan() {
  printf '%s\n' \
    "cache binary:       $BINARY_SOURCE -> $BINARY_DEST" \
    "listen address:     $LISTEN" \
    "enrollment endpoint:$REGISTER_ENDPOINT" \
    "data mount:         $DATA_ROOT ($MOUNT_SOURCE, $MOUNT_FSTYPE)" \
    "filesystem mode:    $([ "$DEDICATED_MOUNT" -eq 1 ] && printf dedicated || printf 'SHARED (explicit opt-in, 70%% available-byte cap)')" \
    "filesystem bytes:   $FS_SIZE_BYTES total, $FS_AVAILABLE_BYTES available" \
    "cache budget bytes: $CAPACITY_BYTES" \
    "index memory bytes: $INDEX_MEMORY_BYTES ($MAX_INDEX_ENTRIES entries)" \
    "process memory max: $PROCESS_MEMORY_MAX_BYTES" \
    "control plane:      $CONTROL_PLANE_URL" \
    "storage kind:       $STORAGE_KIND" \
    "enrollment source:  $TOKEN_MODE (one-time secret not displayed or persisted)" \
    "heartbeat key:      $NODE_KEY_DEST (platinum-cache:platinum-cache 0600)" \
    "grant trust root:   $GRANT_KEYRING_DEST (platinum-cache:platinum-cache 0600)" \
    "data-plane TLS:     $([ -n "$TLS_CERT_SOURCE" ] && printf required || printf 'loopback-only HTTP')" \
    "local metrics:      http://127.0.0.1:9092/metrics"
}

read_stdin_token_to() {
  local destination="$1" token='' extra=''
  if [ -t 0 ]; then
    IFS= read -r -s -p 'Cache enrollment token: ' token || [ -n "$token" ]
    printf '\n' >&2
  else
    IFS= read -r token || [ -n "$token" ]
    if IFS= read -r extra || [ -n "$extra" ]; then
      die 'stdin token must contain exactly one line'
    fi
  fi
  [ -n "$token" ] && [[ "$token" =~ [^[:space:]] ]] || die 'stdin token must not be empty'
  [ "${#token}" -le 4096 ] || die 'stdin token must not exceed 4096 bytes'
  [[ "$token" =~ ^ctok_[a-z0-9]+$ ]] || die 'stdin token is not a cache enrollment ctok'
  umask 077
  printf '%s\n' "$token" > "$destination"
  token=''
}

write_env_file() {
  local temp="$1" node_id="$2" region="$3"
  cat > "$temp" <<EOF
# Managed by install-cache-node.sh. This file contains no credential value.
PT_CACHE_LISTEN=$LISTEN
PT_CACHE_DATA_ROOT=$DATA_ROOT
PT_CACHE_ROOT=$DATA_ROOT/chunks
PT_CACHE_CAPACITY_BYTES=$CAPACITY_BYTES
PT_CACHE_CONTROL_PLANE_URL=$CONTROL_PLANE_URL
PT_CACHE_NODE_ID=$node_id
PT_CACHE_CONTROL_PLANE_API_KEY_FILE=$NODE_KEY_DEST
PT_CACHE_GRANT_PUBLIC_KEYRING_FILE=$GRANT_KEYRING_DEST
PT_CACHE_REGION=$region
PT_CACHE_METRICS_LISTEN=127.0.0.1:9092
PT_CACHE_MAX_OBJECT_BYTES=2097152
PT_CACHE_INDEX_MEMORY_BYTES=$INDEX_MEMORY_BYTES
PT_CACHE_MAX_INDEX_ENTRIES=$MAX_INDEX_ENTRIES
GOMEMLIMIT=${GO_MEMORY_LIMIT_BYTES}B
PT_CACHE_HIGH_WATERMARK=0.80
PT_CACHE_LOW_WATERMARK=0.70
PT_CACHE_MAX_CONCURRENT_DATA_REQUESTS=640
PT_CACHE_MAX_CONCURRENT_GETS=512
PT_CACHE_MAX_CONCURRENT_PUTS=32
EOF
  [ -z "$TLS_CERT_SOURCE" ] || printf 'PT_CACHE_TLS_CERT_FILE=%s\nPT_CACHE_TLS_KEY_FILE=%s\n' "$TLS_CERT_DEST" "$TLS_KEY_DEST" >> "$temp"
  [ -z "$TLS_CLIENT_CA_SOURCE" ] || printf 'PT_CACHE_TLS_CLIENT_CA_FILE=%s\n' "$TLS_CLIENT_CA_DEST" >> "$temp"
  [ -z "$CONTROL_PLANE_CA_SOURCE" ] || printf 'PT_CACHE_CONTROL_PLANE_CA_FILE=%s\n' "$CONTROL_PLANE_CA_DEST" >> "$temp"
  [ -z "$CONTROL_PLANE_CLIENT_CERT_SOURCE" ] || printf 'PT_CACHE_CONTROL_PLANE_CLIENT_CERT_FILE=%s\nPT_CACHE_CONTROL_PLANE_CLIENT_KEY_FILE=%s\n' "$CONTROL_PLANE_CLIENT_CERT_DEST" "$CONTROL_PLANE_CLIENT_KEY_DEST" >> "$temp"
}

# Shared by both the unmanaged path (install_service) and managed enrollment
# (enroll_finish_install). ConditionPathIsMountPoint is added only when
# validate_data_root found DATA_ROOT to be an actual dedicated mount
# (DEDICATED_MOUNT=1) — a shared/directory data root (--allow-shared-filesystem,
# or managed enrollment's directory target) is a plain directory, not a
# mountpoint, and systemd refuses to start a unit whose condition can never be
# satisfied. Reads DATA_ROOT, DEDICATED_MOUNT, PROCESS_MEMORY_HIGH_BYTES, and
# PROCESS_MEMORY_MAX_BYTES from the caller, same as every other write_* here.
write_cache_agent_dropin() {
  local out_file="$1"
  cat > "$out_file" <<EOF
[Unit]
RequiresMountsFor=$DATA_ROOT

[Service]
ReadWritePaths=$DATA_ROOT
MemoryHigh=$PROCESS_MEMORY_HIGH_BYTES
MemoryMax=$PROCESS_MEMORY_MAX_BYTES
EOF
  if [ "$DEDICATED_MOUNT" -eq 1 ]; then
    sed -i "/^RequiresMountsFor=/a ConditionPathIsMountPoint=$DATA_ROOT" "$out_file"
  fi
}

register_node() {
  local token_file="$1" response_file="$2" node_key_file="$3" grant_keyring_file="$4" node_id_file="$5" region_file="$6"
  local token
  IFS= read -r token < "$token_file"
  [[ "$token" =~ ^ctok_[a-z0-9]+$ ]] || die 'enrollment token is not a cache ctok'

  local curl_config="$INSTALL_TEMP_DIR/curl.conf" request_file="$INSTALL_TEMP_DIR/register.json"
  umask 077
  printf 'header = "Authorization: Bearer %s"\n' "$token" > "$curl_config"
  token=''
  local register_endpoint="${REGISTER_ENDPOINT:-}"
  if [ -z "$register_endpoint" ]; then
    if [ "$LISTEN_LOOPBACK" -eq 1 ]; then register_endpoint="http://$LISTEN"
    else register_endpoint="https://$LISTEN"
    fi
  fi
  python3 - "$request_file" "$STORAGE_KIND" "$MOUNT_FSTYPE" "$register_endpoint" "$CAPACITY_BYTES" "$SPKI_PIN_HEX" <<'PY'
import json, os, sys
path, kind, filesystem, endpoint, capacity, spki_pin = sys.argv[1:]
body = {'agent_version': 'installer', 'storage_kind': kind, 'filesystem': filesystem,
        'endpoint': endpoint, 'capacity_bytes': int(capacity)}
# Only the managed --enroll flow generates a keypair and has a pin to report.
# An unmanaged install (operator-supplied TLS material, or none) sends no
# spki_pin, exactly as before this field existed.
if spki_pin:
    # Name matches RegisterBody's field exactly. That schema is .strict(), so a
    # near-miss here is not a dropped field, it is a 400 on the very last step
    # of an enrollment that has already prepared storage and written TLS.
    body['spki_pin_sha256'] = spki_pin
with open(path, 'w', encoding='utf-8') as f:
    json.dump(body, f)
os.chmod(path, 0o600)
PY
  local -a tls_args=()
  [ -z "$CONTROL_PLANE_CA_SOURCE" ] || tls_args+=(--cacert "$CONTROL_PLANE_CA_SOURCE")
  if [ -n "$CONTROL_PLANE_CLIENT_CERT_SOURCE" ]; then
    tls_args+=(--cert "$CONTROL_PLANE_CLIENT_CERT_SOURCE" --key "$CONTROL_PLANE_CLIENT_KEY_SOURCE")
  fi
  REGISTRATION_ATTEMPTED=1
  # The + expansion remains safe under set -u on the older Bash shipped by
  # macOS while still expanding each optional TLS argument as one argv item.
  if ! curl --config "$curl_config" --silent --show-error --fail-with-body ${tls_args[@]+"${tls_args[@]}"} \
      --request POST --header 'Content-Type: application/json' \
      --data-binary "@$request_file" --output "$response_file" \
      "$CONTROL_PLANE_URL/internal/cache-nodes/register"; then
    die 'cache-node registration failed'
  fi
  # The enrollment response is authenticated by TLS + the one-time ctok. Pin
  # its grant verifier and persist the separate node heartbeat key. No response
  # secret is printed or placed in argv.
  python3 - "$response_file" "$node_key_file" "$grant_keyring_file" "$node_id_file" "$region_file" "$register_endpoint" "$CAPACITY_BYTES" <<'PY'
import json, os, re, sys
src, node_key_path, grant_keyring_path, node_id_path, region_path, expected_endpoint, expected_capacity = sys.argv[1:]
with open(src, encoding='utf-8') as f:
    payload = json.load(f)
node = payload.get('node') or {}
node_id = node.get('id')
region = node.get('region')
endpoint = node.get('endpoint')
capacity = node.get('capacity_bytes')
node_key = payload.get('control_plane_api_key_returned_once')
grant_key = payload.get('data_plane_grant_public_key')
active_kid = payload.get('data_plane_grant_active_kid')
grant_keys = payload.get('data_plane_grant_public_keys')
purpose = payload.get('data_plane_grant_purpose')
if not isinstance(node_id, str) or not re.fullmatch(r'cache_[A-Za-z0-9_-]{8,80}', node_id):
    raise SystemExit('registration response has invalid node id')
if not isinstance(region, str) or not region or len(region) > 64 or '\n' in region:
    raise SystemExit('registration response has invalid region')
if endpoint != expected_endpoint or capacity != int(expected_capacity):
    raise SystemExit('registration response topology does not match the installed listener and capacity')
if not isinstance(node_key, str) or not re.fullmatch(r'pt_live_[A-Za-z0-9_]+', node_key):
    raise SystemExit('registration response omitted the node-scoped control key')
if not isinstance(grant_key, str) or not re.fullmatch(r'[A-Za-z0-9_-]{43}', grant_key):
    raise SystemExit('registration response omitted the Ed25519 data grant public key')
if not isinstance(active_kid, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]{0,31}', active_kid):
    raise SystemExit('registration response omitted the active data grant key id')
if not isinstance(grant_keys, list) or not 1 <= len(grant_keys) <= 5:
    raise SystemExit('registration response omitted the data grant public keyring')
seen = set()
for item in grant_keys:
    if not isinstance(item, dict) or set(item) != {'kid', 'public_key'}:
        raise SystemExit('registration response has invalid data grant keyring entry')
    kid, public_key = item['kid'], item['public_key']
    if not isinstance(kid, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]{0,31}', kid) or kid in seen:
        raise SystemExit('registration response has invalid or duplicate data grant key id')
    if not isinstance(public_key, str) or not re.fullmatch(r'[A-Za-z0-9_-]{43}', public_key):
        raise SystemExit('registration response has invalid data grant public key')
    seen.add(kid)
if grant_keys[0]['kid'] != active_kid or grant_keys[0]['public_key'] != grant_key:
    raise SystemExit('registration response active data grant key is inconsistent')
if purpose != 'platinum.regional-cache.data.v1':
    raise SystemExit('registration response has an unsupported data grant purpose')
for path, value in ((node_key_path, node_key), (node_id_path, node_id), (region_path, region)):
    with open(path, 'w', encoding='utf-8') as f:
        f.write(value + '\n')
    os.chmod(path, 0o600)
with open(grant_keyring_path, 'w', encoding='utf-8') as f:
    json.dump({'active_kid': active_kid, 'keys': grant_keys}, f, separators=(',', ':'))
    f.write('\n')
os.chmod(grant_keyring_path, 0o600)
PY
}

# Create every missing ancestor of a path we are about to create, explicitly
# 0755, instead of leaving the mode of those ancestors to `install -d`'s
# implicit behaviour. The service user has to walk the whole chain to reach
# its cache directory, so a directory THIS installer creates must always be
# traversable — that is the half of the traversal problem we own. The other
# half (an ancestor that already exists) is deliberately not touched here:
# /var/platinum on any box that has run the compute host-agent is
# drwxr-x--- platinum:platinum, and silently widening another component's
# private directory is not this installer's call to make.
# Paths are already charset-validated (no whitespace) by validate_data_root
# and extract_plan_fields before anything reaches here.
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

# The first path component, walking root-downwards, that $1 cannot traverse.
# Prints nothing when the whole chain is fine.
first_untraversable_ancestor() {
  local user="$1" path="$2" prefix='' component
  for component in $(printf '%s' "${path#/}" | tr / ' '); do
    prefix="$prefix/$component"
    if ! runuser -u "$user" -- test -x "$prefix" 2>/dev/null; then
      printf '%s' "$prefix"
      return 0
    fi
  done
}

# The refusal itself, naming the directory the operator actually has to fix.
# The old message named only the data root, which is nearly never the
# blocker: the live failure was "cannot traverse the data root or one of its
# ancestors: /var/platinum/cache-l2" when the directory at fault was
# /var/platinum, drwxr-x--- platinum:platinum, created by the compute
# host-agent. Every box that had ever run the host-agent failed here, and the
# message pointed at the wrong path and offered no remedy. Never returns.
refuse_untraversable_data_root() {
  local user="$1" path="$2" blocker detail
  blocker="$(first_untraversable_ancestor "$user" "$path")"
  [ -n "$blocker" ] || blocker="$path"
  detail="$(stat -c '%a %U:%G' "$blocker" 2>/dev/null || true)"
  die "$user cannot traverse $blocker${detail:+ ($detail)}, so it cannot reach the cache data root $path. That directory belongs to another component, so this installer will not widen it: grant traversal (setfacl -m u:$user:x $blocker, or chmod o+x $blocker) or approve a data root that is not underneath it, then re-run."
}

install_service() {
  [ "$(id -u)" -eq 0 ] || die 'installation must run as root (use --dry-run for validation)'

  require_command getent
  require_command groupadd
  require_command useradd
  require_command install
  require_command runuser
  require_command systemctl
  require_command sed

  local token_temp env_temp dropin_temp response_temp node_key_temp grant_keyring_temp node_id_temp region_temp
  INSTALL_TEMP_DIR="$(mktemp -d)"
  trap cleanup_install EXIT
  stage_local_artifacts "$INSTALL_TEMP_DIR/staged"
  token_temp="$INSTALL_TEMP_DIR/token"
  response_temp="$INSTALL_TEMP_DIR/register-response.json"
  node_key_temp="$INSTALL_TEMP_DIR/node-key"
  grant_keyring_temp="$INSTALL_TEMP_DIR/grant-keyring"
  node_id_temp="$INSTALL_TEMP_DIR/node-id"
  region_temp="$INSTALL_TEMP_DIR/region"
  env_temp="$INSTALL_TEMP_DIR/cache-agent.env"
  dropin_temp="$INSTALL_TEMP_DIR/storage.conf"

  if [ "$TOKEN_MODE" = stdin ]; then
    read_stdin_token_to "$token_temp"
  else
    install -m 0600 -o root -g root "$TOKEN_SOURCE" "$token_temp"
  fi
  if ! getent group platinum-cache >/dev/null 2>&1; then
    groupadd --system platinum-cache
  fi
  if ! id -u platinum-cache >/dev/null 2>&1; then
    useradd --system --gid platinum-cache --home-dir /nonexistent --shell /usr/sbin/nologin platinum-cache
  fi
  # Validate the identity that will actually run the service before consuming
  # the one-time enrollment credential. A data root can be root-readable while
  # an ancestor (for example /var/platinum mode 0750) denies this dedicated user
  # traversal. Discovering that after registration strands a live node row and
  # burns the ctok even though no cache process can start.
  install -d -m 0700 -o platinum-cache -g platinum-cache "$DATA_ROOT/chunks"
  if ! runuser -u platinum-cache -- test -x "$DATA_ROOT"; then
    refuse_untraversable_data_root platinum-cache "$DATA_ROOT"
  fi
  if ! runuser -u platinum-cache -- test -w "$DATA_ROOT/chunks"; then
    die "platinum-cache cannot write the cache directory: $DATA_ROOT/chunks"
  fi
  register_node "$token_temp" "$response_temp" "$node_key_temp" "$grant_keyring_temp" "$node_id_temp" "$region_temp"
  # The ctok must not survive registration, including in the temporary tree.
  : > "$token_temp"
  local node_id region
  IFS= read -r node_id < "$node_id_temp"
  IFS= read -r region < "$region_temp"
  REGISTERED_NODE_ID="$node_id"
  write_env_file "$env_temp" "$node_id" "$region"
  write_cache_agent_dropin "$dropin_temp"

  install -d -m 0755 /etc/platinum "$DROPIN_DIR"
  install -d -m 0755 /usr/local/libexec
  install -d -m 0700 -o platinum-cache -g platinum-cache /var/lib/platinum-cache-agent
  install -m 0755 -o root -g root "$BINARY_SOURCE" "$BINARY_DEST"
  install -m 0644 -o root -g root "$UNIT_SOURCE" "$UNIT_DEST"
  install -m 0644 -o root -g root "$ALERT_UNIT_SOURCE" "$ALERT_UNIT_DEST"
  install -m 0755 -o root -g root "$ALERT_SCRIPT_SOURCE" "$ALERT_SCRIPT_DEST"
  install -m 0644 -o root -g root "$dropin_temp" "$DROPIN_DIR/20-storage.conf"
  install -m 0600 -o root -g root "$env_temp" "$ENV_DEST"
  install -m 0600 -o platinum-cache -g platinum-cache "$node_key_temp" "$NODE_KEY_DEST"
  install -m 0600 -o platinum-cache -g platinum-cache "$grant_keyring_temp" "$GRANT_KEYRING_DEST"
  [ -z "$TLS_CERT_SOURCE" ] || install -m 0644 -o root -g root "$TLS_CERT_SOURCE" "$TLS_CERT_DEST"
  [ -z "$TLS_KEY_SOURCE" ] || install -m 0600 -o platinum-cache -g platinum-cache "$TLS_KEY_SOURCE" "$TLS_KEY_DEST"
  [ -z "$TLS_CLIENT_CA_SOURCE" ] || install -m 0644 -o root -g root "$TLS_CLIENT_CA_SOURCE" "$TLS_CLIENT_CA_DEST"
  [ -z "$CONTROL_PLANE_CA_SOURCE" ] || install -m 0644 -o root -g root "$CONTROL_PLANE_CA_SOURCE" "$CONTROL_PLANE_CA_DEST"
  [ -z "$CONTROL_PLANE_CLIENT_CERT_SOURCE" ] || install -m 0644 -o root -g root "$CONTROL_PLANE_CLIENT_CERT_SOURCE" "$CONTROL_PLANE_CLIENT_CERT_DEST"
  [ -z "$CONTROL_PLANE_CLIENT_KEY_SOURCE" ] || install -m 0600 -o platinum-cache -g platinum-cache "$CONTROL_PLANE_CLIENT_KEY_SOURCE" "$CONTROL_PLANE_CLIENT_KEY_DEST"

  systemctl daemon-reload
  systemctl enable platinum-cache-agent.service >/dev/null
  systemctl restart platinum-cache-agent.service
  local ready=0 attempt service_state
  for attempt in {1..300}; do
    if curl --fail --silent --show-error --max-time 2 http://127.0.0.1:9092/readyz >/dev/null 2>&1; then
      ready=1
      break
    fi
    service_state="$(systemctl is-active platinum-cache-agent.service 2>/dev/null || true)"
    case "$service_state" in
      failed|inactive|deactivating) die "cache service entered $service_state before readiness" ;;
    esac
    sleep 1
  done
  [ "$ready" -eq 1 ] || die 'cache service did not become ready within 5 minutes; inspect /startupz and the journal'
  systemctl is-active --quiet platinum-cache-agent.service || die 'cache service readiness was not accepted by systemd'

  INSTALL_COMPLETED=1
  log 'cache service installed, policy-authorized, and ready'
  printf 'Status: systemctl status --no-pager platinum-cache-agent\n'
  if [ "$LISTEN_LOOPBACK" -eq 1 ]; then
    printf 'Health: curl --fail --silent http://%s/healthz\n' "$LISTEN"
  else
    printf 'Health: curl --fail --silent --cacert <issuing-ca.pem> https://%s/healthz\n' "$LISTEN"
  fi
  printf 'Cache data remains disposable and is never removed by this installer.\n'
}

# ═══════════════════════════════════════════════════════════════════════════
# Managed enrollment (--enroll)
# ═══════════════════════════════════════════════════════════════════════════
#
# Phase 1 (this process, interactive): probe disks/NICs read-only, report the
# inventory, install a oneshot unit that continues unattended, exit 0. Never
# writes to a disk. A re-post of inventory voids any unapplied plan on the
# control-plane side, so re-running phase 1 is always safe.
#
# Phase 2 (--apply-plan, run by the installed oneshot — normally no tty):
# poll for an admin-approved plan, re-verify the device fingerprint on the
# box regardless of what the control plane asserts, format the chosen disk
# (or skip formatting if a prior crashed attempt already left our own label
# and fingerprint in place), generate TLS, and register. register_node is
# the LAST networked step, same ordering discipline as the unmanaged path.
#
# There is no repo checkout on a box enrolled this way — this file is the
# only artifact GET /install-cache-node.sh ever hands it. The two small
# systemd units and the onfailure-alert script that install_service() reads
# from $REPO_ROOT are therefore also embedded below as heredocs, byte-for-
# byte identical to their infra/ siblings. infra/test/install-cache-node.test.sh
# diffs the embedded copies against the real files, so drift fails CI instead
# of silently shipping two different units.

ENROLL_CURRENT_TOKEN_FILE=''
ENROLL_LAST_STAGE=''

validate_enroll_inputs() {
  if [ "$APPLY_PLAN_MODE" -eq 1 ]; then
    # The oneshot's ExecStart is a fixed literal with no flags beyond --enroll
    # --apply-plan (see write_enroll_unit_file, installed by
    # enroll_phase1_probe_and_handoff) so that
    # neither the control-plane URL nor the node id, let alone the token,
    # ever appears in a systemd unit file. Both come through EnvironmentFile.
    [ -n "$CONTROL_PLANE_URL" ] || CONTROL_PLANE_URL="${PT_CACHE_ENROLL_CONTROL_PLANE_URL:-}"
    [ -n "$NODE_ID_ARG" ] || NODE_ID_ARG="${PT_CACHE_ENROLL_NODE_ID:-}"
  fi
  validate_control_plane_url
  [[ "$NODE_ID_ARG" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$ ]] || die '--node must be a short alphanumeric id'
  if [ "$ALLOW_WIPE_SIGNATURES" -eq 1 ] && [ "$APPLY_PLAN_MODE" -ne 1 ]; then
    die '--allow-wipe-signatures only applies together with --apply-plan'
  fi
  if [ "$APPLY_PLAN_MODE" -eq 1 ] && [ -n "$TOKEN_MODE" ]; then
    die '--apply-plan reads its token from the box, not from --token-stdin or --token-file'
  fi
}

# ── Phase 1: read-only inventory ────────────────────────────────────────────

build_inventory_json() {
  local out_file="$1"
  local lsblk_file="$INSTALL_TEMP_DIR/lsblk.json"
  lsblk -J -b -o NAME,PATH,TYPE,SIZE,ROTA,RM,MODEL,SERIAL,WWN,FSTYPE,PTTYPE,MOUNTPOINT \
    > "$lsblk_file" 2>/dev/null || die 'lsblk failed to enumerate block devices'
  local root_source boot_source efi_source
  root_source="$(findmnt -n -o SOURCE / 2>/dev/null || true)"
  boot_source="$(findmnt -n -o SOURCE /boot 2>/dev/null || true)"
  efi_source="$(findmnt -n -o SOURCE /boot/efi 2>/dev/null || true)"
  local swap_file="$INSTALL_TEMP_DIR/swaps"
  cat /proc/swaps 2>/dev/null > "$swap_file" || : > "$swap_file"
  local addr_file="$INSTALL_TEMP_DIR/addrs.json"
  ip -j addr show 2>/dev/null > "$addr_file" || printf '[]' > "$addr_file"
  # Bytes, not findmnt's default human-readable rounding: -b, so a "70% of
  # available bytes" comparison later isn't done against a value that was
  # already fuzzed by display formatting.
  local fs_file="$INSTALL_TEMP_DIR/filesystems.json"
  findmnt -J -b -o TARGET,FSTYPE,SIZE,AVAIL,OPTIONS 2>/dev/null > "$fs_file" || printf '{}' > "$fs_file"
  local uname_r os_pretty mem_kib
  uname_r="$(uname -r 2>/dev/null || true)"
  os_pretty="$( (. /etc/os-release 2>/dev/null && printf '%s' "${PRETTY_NAME:-}") || true)"
  mem_kib="$(awk '/^MemTotal:/ { print $2; exit }' /proc/meminfo 2>/dev/null || true)"

  python3 - "$lsblk_file" "$root_source" "$boot_source" "$efi_source" "$swap_file" "$addr_file" \
    "$uname_r" "$os_pretty" "$mem_kib" "$fs_file" "$out_file" <<'PY'
import ipaddress, json, os, sys

(lsblk_path, root_source, boot_source, efi_source, swap_path, addr_path,
 kernel, os_pretty, mem_kib, fs_path, out_path) = sys.argv[1:]

def cap(s, n=256):
    s = '' if s is None else str(s)
    return s[:n]

def as_bool(v):
    # lsblk -J emits ROTA/RM as native JSON booleans on modern util-linux, but
    # as quoted "0"/"1" strings on some older builds. bool("0") is True in
    # Python, which would silently mark every rotational/removable field
    # wrong on those builds, so string values are parsed explicitly instead
    # of relying on Python truthiness.
    if isinstance(v, bool):
        return v
    if isinstance(v, str):
        return v.strip().lower() in ('1', 'true', 'yes')
    return bool(v)

with open(lsblk_path, encoding='utf-8') as f:
    tree = json.load(f)

def resolve_source_disk(source):
    # A source device (a partition, or an LVM/mdraid logical device) walked
    # up to whatever whole disk(s) it actually sits on. An OS on LVM/mdraid
    # gets every underlying member flagged is_os_disk — the conservative
    # (safe) direction to be wrong in for a disk-erase decision.
    if not source or not source.startswith('/dev/'):
        return set()
    kname = os.path.basename(source)
    found = set()
    slave_dir = f'/sys/class/block/{kname}/slaves'
    if os.path.isdir(slave_dir):
        for slave in os.listdir(slave_dir):
            found |= resolve_source_disk(f'/dev/{slave}')
    disk_path = f'/sys/class/block/{kname}'
    if os.path.exists(f'{disk_path}/partition'):
        parent = os.path.realpath(os.path.join(disk_path, '..'))
        found.add(os.path.basename(parent))
    else:
        found.add(kname)
    return found

os_disk_names = set()
for src in (root_source, boot_source, efi_source):
    os_disk_names |= resolve_source_disk(src)
with open(swap_path, encoding='utf-8') as f:
    for line in f.read().splitlines()[1:]:
        parts = line.split()
        if parts:
            os_disk_names |= resolve_source_disk(parts[0])

def by_id_for(devpath):
    d = '/dev/disk/by-id'
    if not os.path.isdir(d):
        return ''
    try:
        real = os.path.realpath(devpath)
    except OSError:
        return ''
    candidates = []
    for name in os.listdir(d):
        link = os.path.join(d, name)
        try:
            if os.path.realpath(link) == real:
                candidates.append(link)
        except OSError:
            continue
    if not candidates:
        return ''
    # Prefer a serial/WWN-derived id (survives a controller move) over a
    # topology-derived one (pci-...), matching what an operator would pick.
    candidates.sort(key=lambda p: (0 if os.path.basename(p).startswith(('ata-', 'scsi-', 'nvme-', 'wwn-')) else 1, p))
    return candidates[0]

def holders_for(kname):
    try:
        return sorted(os.listdir(f'/sys/block/{kname}/holders'))
    except OSError:
        return []

devices = []
for node in tree.get('blockdevices', []) or []:
    if node.get('type') != 'disk' or len(devices) >= 64:
        continue
    kname = node.get('name') or ''
    devpath = node.get('path') or f'/dev/{kname}'
    mounted_at = node.get('mountpoint') or ''
    for child in node.get('children', []) or []:
        mounted_at = mounted_at or child.get('mountpoint') or ''
    devices.append({
        'name': cap(kname, 64),
        'by_id': cap(by_id_for(devpath), 256),
        'serial': cap(node.get('serial'), 128),
        'wwn': cap(node.get('wwn'), 128),
        'model': cap(node.get('model'), 128),
        'size_bytes': int(node.get('size') or 0),
        'rotational': as_bool(node.get('rota')),
        'fstype': cap(node.get('fstype'), 32),
        'partition_table': cap(node.get('pttype'), 32),
        'mounted_at': cap(mounted_at, 256),
        'holders': [cap(h, 64) for h in holders_for(kname)][:32],
        'removable': as_bool(node.get('rm')),
        'is_os_disk': kname in os_disk_names,
    })

with open(addr_path, encoding='utf-8') as f:
    ip_addrs = json.load(f)
addresses = []
for iface in ip_addrs:
    ifname = iface.get('ifname', '')
    if ifname == 'lo':
        continue
    for info in iface.get('addr_info', []) or []:
        if len(addresses) >= 32:
            break
        addr = info.get('local', '')
        family = info.get('family', '')
        if not addr or info.get('scope') == 'link':
            continue
        try:
            parsed = ipaddress.ip_address(addr)
        except ValueError:
            continue
        if parsed.is_loopback or parsed.is_link_local:
            continue
        addresses.append({
            'iface': cap(ifname, 64),
            'address': cap(addr, 64),
            'family': cap(family, 8),
            'private': bool(parsed.is_private),
        })

# Pseudo/virtual filesystems a directory-mode plan must never be able to
# target — none of these back real, persistable bytes on this box. cgroup2 is
# matched by the 'cgroup' prefix; every other entry is an exact fstype match.
PSEUDO_FSTYPES = {
    'tmpfs', 'devtmpfs', 'overlay', 'squashfs', 'efivarfs', 'proc', 'sysfs',
    'devpts', 'mqueue', 'pstore', 'bpf', 'autofs', 'securityfs', 'debugfs',
    'tracefs', 'configfs', 'fusectl', 'binfmt_misc', 'rpc_pipefs', 'nsfs',
    # hugetlbfs was found by enrolling a real box: /dev/hugepages came back as
    # a selectable filesystem with 0 bytes available. Anything a kernel mounts
    # for its own bookkeeping is not somewhere a disposable cache can live, and
    # offering it to an admin as a storage choice is worse than useless.
    'hugetlbfs', 'ramfs', 'selinuxfs', 'resctrl',
}

def is_pseudo_fstype(fstype):
    return fstype in PSEUDO_FSTYPES or fstype.startswith('cgroup')

filesystems = []
try:
    with open(fs_path, encoding='utf-8') as f:
        fs_tree = json.load(f)
except (OSError, ValueError):
    fs_tree = {}

# findmnt -J emits a TREE, not a flat list: every mount except the root one
# hangs off some other entry's 'children'. Walking only the top level saw
# exactly ONE entry on a real box (top-level entries = 1, children of [0] = 5),
# so /boot and /boot/efi were mounted and never reported, and a genuinely
# dedicated data mount could never be offered to the admin at all — the
# control plane refuses any mount that is not in the inventory it was sent.
# It also made the pseudo/snap filtering below dead code, because a nested
# tmpfs was never visited in the first place.
def walk_filesystems(nodes):
    for fs in nodes or []:
        # 32 is the control-plane schema's cap on this array; stop walking
        # entirely rather than reporting a truncated subtree twice.
        if len(filesystems) >= 32:
            return
        target = fs.get('target') or ''
        fstype = fs.get('fstype') or ''
        skip = (not target or is_pseudo_fstype(fstype)
                or target == '/snap' or target.startswith('/snap/'))
        if not skip:
            options = fs.get('options') or ''
            read_only = ',ro,' in f',{options},'
            try:
                size_bytes = int(fs.get('size') or 0)
            except (TypeError, ValueError):
                size_bytes = 0
            try:
                avail_bytes = int(fs.get('avail') or 0)
            except (TypeError, ValueError):
                avail_bytes = 0
            filesystems.append({
                'mount': cap(target, 256),
                'fstype': cap(fstype, 32),
                'size_bytes': size_bytes,
                'avail_bytes': avail_bytes,
                'is_root': target == '/',
                'read_only': read_only,
            })
        # A skipped parent is still descended into: dropping /run (tmpfs) must
        # not also drop a real filesystem someone mounted underneath it.
        walk_filesystems(fs.get('children'))

walk_filesystems(fs_tree.get('filesystems'))

try:
    ram_bytes = int(mem_kib) * 1024
except ValueError:
    ram_bytes = 0

payload = {
    'agent_version': 'installer',
    'os': cap(os_pretty or 'unknown', 128),
    'kernel': cap(kernel, 128),
    'ram_bytes': ram_bytes,
    'devices': devices,
    'addresses': addresses,
    'filesystems': filesystems,
}
with open(out_path, 'w', encoding='utf-8') as f:
    json.dump(payload, f)
PY
}

post_inventory() {
  local token_file="$1" body_file="$2" token curl_config
  IFS= read -r token < "$token_file"
  [[ "$token" =~ ^ctok_[a-z0-9]+$ ]] || die 'enrollment token is not a cache ctok'
  curl_config="$INSTALL_TEMP_DIR/inventory-curl.conf"
  umask 077
  printf 'header = "Authorization: Bearer %s"\n' "$token" > "$curl_config"
  token=''
  curl --config "$curl_config" --silent --show-error --fail-with-body \
      --request POST --header 'Content-Type: application/json' \
      --data-binary "@$body_file" --output /dev/null \
      "$CONTROL_PLANE_URL/internal/cache-nodes/enrollment/inventory" \
    || die 'failed to report device/network inventory to the control plane'
}

post_stage() {
  local token_file="$1" stage="$2" failed="${3:-0}" detail="${4:-}" token curl_config body_file
  IFS= read -r token < "$token_file" 2>/dev/null || token=''
  [[ "$token" =~ ^ctok_[a-z0-9]+$ ]] || return 0
  curl_config="$INSTALL_TEMP_DIR/stage-curl.conf"
  umask 077
  printf 'header = "Authorization: Bearer %s"\n' "$token" > "$curl_config"
  token=''
  body_file="$INSTALL_TEMP_DIR/stage.json"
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
  log "$stage"
  [ "$failed" = 1 ] || ENROLL_LAST_STAGE="$stage"
  # Best-effort: a stage tick is a progress ping, not a step whose failure
  # should abort the install it is describing.
  curl --config "$curl_config" --silent --show-error --max-time 10 \
      --request POST --header 'Content-Type: application/json' \
      --data-binary "@$body_file" --output /dev/null \
      "$CONTROL_PLANE_URL/internal/cache-nodes/enrollment/stage" >/dev/null 2>&1 || true
}

install_enroll_persistent_state() {
  local token_file="$1"
  install -d -m 0755 /etc/platinum
  install -m 0600 -o root -g root "$token_file" "$ENROLL_TOKEN_DEST"
  local env_temp="$INSTALL_TEMP_DIR/cache-enroll.env"
  cat > "$env_temp" <<EOF
# Managed by install-cache-node.sh --enroll. No secret lives in this file; the
# enrollment token is kept separately at $ENROLL_TOKEN_DEST, 0600 root-only,
# and is never referenced by the oneshot unit's ExecStart line.
PT_CACHE_ENROLL_CONTROL_PLANE_URL=$CONTROL_PLANE_URL
PT_CACHE_ENROLL_NODE_ID=$NODE_ID_ARG
EOF
  install -m 0644 -o root -g root "$env_temp" "$ENROLL_ENV_DEST"
}

# Embedded, byte-identical to infra/systemd/platinum-cache-enroll.service.
write_enroll_unit_file() {
  cat > "$1" <<'UNIT'
[Unit]
Description=Platinum regional cache node enrollment (phase 2: plan poll + disk apply)
After=network-online.target
Wants=network-online.target
# ConditionPathExists gates a successful run from re-executing on the next
# boot: enroll_finish_install removes the token file the moment registration
# succeeds, so a second boot (or a stray `systemctl start`) is a no-op instead
# of re-polling a plan whose token has already been consumed.
ConditionPathExists=/etc/platinum/cache-enroll-token

[Service]
Type=oneshot
# Bounded, not unbounded: up to 60 minutes of plan polling (enforced inside
# the script, not by systemd) plus a generous margin for disk formatting and
# TLS generation on slow hardware. A run that blows through this is killed
# rather than left holding an exclusive lock on the chosen disk forever.
TimeoutStartSec=4200
EnvironmentFile=-/etc/platinum/cache-enroll.env
ExecStart=/usr/local/libexec/platinum-cache-enroll-apply --enroll --apply-plan

# This unit needs real root: it formats a block device, writes /etc/fstab,
# mounts a filesystem, creates the platinum-cache service account, and
# installs platinum-cache-agent.service. ProtectSystem=strict is deliberately
# NOT set here (unlike platinum-cache-agent.service) because every one of
# those is a write outside the narrow ReadWritePaths that directive would
# allow. What IS free to harden without breaking any of that is set below, so
# this still runs with less privilege than a bare root shell for as long as
# systemd lets it — which per Type=oneshot is exactly as long as the apply
# takes, not a lingering daemon.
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

# Embedded, byte-identical to infra/systemd/platinum-cache-agent.service.
write_enroll_cache_agent_unit() {
  cat > "$1" <<'UNIT'
[Unit]
Description=Platinum regional CAS cache agent
After=network-online.target
Wants=network-online.target
OnFailure=platinum-cache-agent-alert.service
StartLimitIntervalSec=300
StartLimitBurst=10

[Service]
Type=notify
NotifyAccess=main
# Large disposable indexes can take minutes to rebuild. The loopback
# /startupz endpoint exposes progress while systemd remains activating.
TimeoutStartSec=0
# The installer creates this locked service account and makes only its
# node-scoped control credential, pinned grant key, and cache directory
# readable/writable by it. It owns no login shell or home.
User=platinum-cache
Group=platinum-cache
EnvironmentFile=/etc/platinum/cache-agent.env
ExecStart=/usr/local/bin/platinum-cache-agent
Restart=on-failure
RestartSec=2
TimeoutStopSec=15
UMask=0077
StateDirectory=platinum-cache-agent
StateDirectoryMode=0700

# The installer adds a validated, mount-specific ReadWritePaths directive. The
# base unit can therefore make the remainder of the machine read-only.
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
# install-cache-node.sh writes capacity-derived MemoryHigh and MemoryMax values
# to 20-storage.conf. A fixed base-unit ceiling would either under-size large
# indexes or leave small nodes dangerously unbounded.

StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
UNIT
}

# Embedded, byte-identical to infra/systemd/platinum-cache-agent-alert.service.
write_enroll_cache_agent_alert_unit() {
  cat > "$1" <<'UNIT'
[Unit]
Description=Platinum regional cache-agent failure alert
# Triggered after the cache agent exceeds StartLimitBurst. The cache tier is
# fail-open, but a quiet crash loop destroys hit rate and can overload Object
# Storage, so it needs the same explicit signal as host-agent and edge-proxy.

[Service]
Type=oneshot
EnvironmentFile=-/etc/platinum/cache-agent-alert.env
ExecStart=/bin/sh /usr/local/libexec/platinum-onfailure-alert platinum-cache-agent
UNIT
}

# Embedded, byte-identical to infra/scripts/onfailure-alert.sh.
write_enroll_onfailure_alert_script() {
  cat > "$1" <<'SCRIPT'
#!/bin/sh
# Posted by platinum-host-agent-alert.service's ExecStart when the host-agent
# unit enters the failed state (OnFailure=). Kept as a standalone script — NOT
# inline in the unit's ExecStart — because systemd applies its own C-style
# unescaping to ExecStart lines (\" becomes ") BEFORE handing the command to
# /bin/sh, which silently collapsed the JSON's quotes into a malformed body.
# A plain script file has no such layer, so the quotes survive verbatim.
#
# No-op (exit 0) when PT_ONFAILURE_URL is unset, so a host with no alert webhook
# configured never errors. The trailing `|| true` on curl means a failed POST
# never turns this oneshot itself into a failed unit.
#
# PT_ONFAILURE_URL is provided by the unit's EnvironmentFile=/etc/platinum/host.env.
#
# Optional $1 = the failed unit's name (e.g. platinum-edge-proxy). Defaults to
# platinum-host-agent so the original host-agent alert (which calls this with no
# argument) is unchanged. This lets one script serve every OnFailure= unit.
[ -n "${PT_ONFAILURE_URL:-}" ] || exit 0
unit="${1:-platinum-host-agent}"
h=$(hostname)
curl -fsS --max-time 10 -X POST "$PT_ONFAILURE_URL" \
  -H 'Content-Type: application/json' \
  -d "{\"text\":\"🚨 ${unit} entered failed state on ${h}\",\"host\":\"${h}\",\"unit\":\"${unit}\",\"state\":\"failed\"}" \
  || true
SCRIPT
  chmod 0755 "$1"
}

enroll_phase1_probe_and_handoff() {
  require_command lsblk
  require_command ip
  require_command findmnt
  require_command python3
  require_command curl
  require_command awk

  INSTALL_TEMP_DIR="$(mktemp -d)"
  trap cleanup_install_temp EXIT
  local inventory_json="$INSTALL_TEMP_DIR/inventory.json"
  build_inventory_json "$inventory_json"

  if [ "$DRY_RUN" -eq 1 ]; then
    log 'dry-run complete; inventory was built locally but not sent, and stdin was not read'
    return 0
  fi

  [ -n "$TOKEN_MODE" ] || die 'choose --token-stdin or --token-file'
  [ "$(id -u)" -eq 0 ] || die 'installation must run as root (use --dry-run for validation)'
  require_command systemctl
  require_command install

  local token_temp="$INSTALL_TEMP_DIR/token"
  if [ "$TOKEN_MODE" = stdin ]; then
    read_stdin_token_to "$token_temp"
  else
    validate_token_file "$TOKEN_SOURCE"
    install -m 0600 -o root -g root "$TOKEN_SOURCE" "$token_temp"
  fi

  post_inventory "$token_temp" "$inventory_json"
  install_enroll_persistent_state "$token_temp"
  # /usr/local/libexec does not exist on a stock Ubuntu image. The two other
  # `install -d` calls for it live in install_service and enroll_finish_install,
  # both of which run LATER than this — so managed enrollment was the one path
  # that reached for the directory before anything had created it. Observed on a
  # fresh box: `install: cannot create regular file
  # '/usr/local/libexec/platinum-cache-enroll-apply': No such file or directory`,
  # after the inventory had already been posted, which left the node sitting in
  # the panel with no unit behind it.
  install -d -m 0755 "$(dirname "$ENROLL_RUNNER_DEST")"
  install -m 0755 -o root -g root "${BASH_SOURCE[0]}" "$ENROLL_RUNNER_DEST"
  local unit_temp="$INSTALL_TEMP_DIR/platinum-cache-enroll.service"
  write_enroll_unit_file "$unit_temp"
  install -m 0644 -o root -g root "$unit_temp" "$ENROLL_UNIT_DEST"
  systemctl daemon-reload
  # enable and start are separate, and the start is --no-block, because the
  # unit is Type=oneshot: `enable --now` would sit here until phase 2 finished,
  # which is up to an hour of waiting for a human to pick a disk. That is the
  # exact opposite of the handoff this phase exists to perform — the operator
  # would be pinned to the terminal, and losing their session would take the
  # enrollment with it. Verified against a real box: `enable --now` blocked the
  # pasted command until it timed out.
  systemctl enable platinum-cache-enroll.service >/dev/null
  systemctl start --no-block platinum-cache-enroll.service >/dev/null

  : > "$token_temp"
  printf '%s\n' 'inventory sent — pick the data disk in the admin panel. safe to close this terminal.'
}

# ── Phase 2: poll for the approved plan ─────────────────────────────────────

poll_plan() {
  local token_file="$1" out_file="$2" start_s=$SECONDS last_log_s=$SECONDS
  while :; do
    local token curl_config http_code
    IFS= read -r token < "$token_file"
    [[ "$token" =~ ^ctok_[a-z0-9]+$ ]] || die 'persisted enrollment token is invalid; re-mint and paste a fresh one'
    curl_config="$INSTALL_TEMP_DIR/plan-curl.conf"
    umask 077
    printf 'header = "Authorization: Bearer %s"\n' "$token" > "$curl_config"
    token=''
    http_code="$(curl --config "$curl_config" --silent --show-error --max-time 10 \
      --output "$out_file" --write-out '%{http_code}' \
      "$CONTROL_PLANE_URL/internal/cache-nodes/enrollment/plan" 2>/dev/null || printf '000')"
    case "$http_code" in
      # 409 is what the plan endpoint answers once the token has been consumed
      # or has expired mid-poll. It used to fall through to the retry branch,
      # so a token that died while the operator was picking a disk cost them
      # the full 60-minute timeout before the box said anything at all.
      401|403|409)
        die 'enrollment token was rejected (expired, revoked, or already used) — re-mint a token in the admin panel and paste it again'
        ;;
      200)
        if python3 -c '
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    sys.exit(1)
sys.exit(0 if d.get("status") == "approved" else 1)
' "$out_file" 2>/dev/null; then
          return 0
        fi
        ;;
    esac
    if [ $((SECONDS - start_s)) -ge "$ENROLL_POLL_TIMEOUT_SECONDS" ]; then
      die 'no plan approval after 60 minutes; re-mint a token in the admin panel once the disk has been chosen and paste it again'
    fi
    if [ $((SECONDS - last_log_s)) -ge "$ENROLL_POLL_LOG_INTERVAL_SECONDS" ]; then
      log 'waiting for plan approval in the admin UI'
      last_log_s=$SECONDS
    fi
    sleep "$ENROLL_POLL_INTERVAL_SECONDS"
  done
}

check_token_not_near_expiry() {
  local expires_at="$1"
  python3 - "$expires_at" "$ENROLL_MIN_TOKEN_TTL_SECONDS" <<'PY'
import datetime, sys
raw, min_ttl = sys.argv[1], int(sys.argv[2])
s = raw[:-1] if raw.endswith('Z') else raw
exp = None
for fmt in ('%Y-%m-%dT%H:%M:%S.%f', '%Y-%m-%dT%H:%M:%S'):
    try:
        exp = datetime.datetime.strptime(s, fmt)
        break
    except ValueError:
        continue
if exp is None:
    raise SystemExit('unparseable expiry')
exp = exp.replace(tzinfo=datetime.timezone.utc)
now = datetime.datetime.now(datetime.timezone.utc)
raise SystemExit(0 if (exp - now).total_seconds() >= min_ttl else 1)
PY
}

# Strict charset gate BEFORE anything the plan supplies touches the shell.
# Every value the root shell will later interpolate (device path, fstab
# label, an openssl -subj) must match its regex here or the whole plan is
# refused — a newline in a label is fstab injection, a shell metacharacter
# in a by-id path is a command. Prints NUL-free KEY=VALUE lines on success.
extract_plan_fields() {
  local plan_file="$1"
  python3 - "$plan_file" "$ENROLL_DEFAULT_FS_LABEL" <<'PY'
import json, re, sys
from urllib.parse import urlsplit
path, default_label = sys.argv[1:]
with open(path, encoding='utf-8') as f:
    d = json.load(f)
if d.get('status') != 'approved':
    sys.exit('plan not approved')
plan = d.get('plan') or {}
# Absent target_kind means device: every plan written before this field
# existed, and every plan the admin UI's "format a whole disk" path still
# writes, is a device plan.
target_kind = plan.get('target_kind') or 'device'
if target_kind not in ('device', 'directory'):
    sys.exit('plan field TARGET_KIND failed the on-box charset check: refusing')

fields = {
    'TARGET_KIND': target_kind,
    'ENDPOINT': d.get('endpoint', ''),
    'CAPACITY_BYTES': str(d.get('capacity_bytes', '')),
    'WEIGHT': str(plan.get('weight') or ''),
    'NODE_ID': d.get('node_id', ''),
    'REGION': d.get('region', ''),
    'EXPIRES_AT': d.get('expires_at', ''),
}
patterns = {
    'TARGET_KIND': r'device|directory',
    # The control plane sends the endpoint as the canonical URL it registered
    # (normalizeCacheEndpoint), not as a bare address. Validate it as such and
    # derive the listen host/port from it below: deriving rather than
    # re-assembling is what makes the address the agent binds and the address
    # the registry holds the same string by construction, so /register's
    # topology-mismatch check cannot fire on a plan we ourselves applied.
    'ENDPOINT': r'https?://[A-Za-z0-9.\-]{1,253}(:[0-9]{1,5})?|https?://\[[0-9A-Fa-f:.]{2,45}\](:[0-9]{1,5})?',
    'CAPACITY_BYTES': r'[1-9][0-9]{0,19}',
    'WEIGHT': r'[0-9]{0,10}',
    'NODE_ID': r'[A-Za-z0-9][A-Za-z0-9_.-]{0,79}',
    'REGION': r'[a-z0-9-]{1,64}',
    'EXPIRES_AT': r'[0-9TZ:.-]{1,40}',
}
# skip_keys are fields the OTHER target_kind owns: left as empty strings in
# the output so the shell parser's fixed KEY list always sees every key, but
# never charset-checked (an empty device serial is refused by
# assert_fingerprint_complete on the device path, not here, and directory
# mode never populates a device field at all).
if target_kind == 'directory':
    fields.update({
        'MOUNT': plan.get('mount', ''),
        'DATA_ROOT': plan.get('data_root', ''),
        'BY_ID': '', 'SERIAL': '', 'WWN': '', 'SIZE_BYTES': '', 'MODEL': '', 'FS_LABEL': '',
    })
    patterns.update({
        # A bare '/' (the root filesystem itself) is a legitimate mount to
        # report inventory against, hence the alternation instead of folding
        # it into the general path pattern below.
        'MOUNT': r'/|/[A-Za-z0-9._/-]{1,4096}',
        'DATA_ROOT': r'/[A-Za-z0-9._/-]{1,4096}',
    })
    skip_keys = {'BY_ID', 'SERIAL', 'WWN', 'SIZE_BYTES', 'MODEL', 'FS_LABEL'}
else:
    fields.update({
        'BY_ID': plan.get('device_by_id', ''),
        'SERIAL': plan.get('device_serial', ''),
        'WWN': plan.get('device_wwn', ''),
        'SIZE_BYTES': str(plan.get('device_size_bytes', '')),
        'MODEL': plan.get('device_model', ''),
        'FS_LABEL': plan.get('filesystem_label') or default_label,
        'MOUNT': '', 'DATA_ROOT': '',
    })
    patterns.update({
        'BY_ID': r'/dev/disk/by-id/[A-Za-z0-9_+.:=-]+',
        'SERIAL': r'[A-Za-z0-9_.:-]{1,128}',
        'WWN': r'[A-Za-z0-9_.:-]{1,128}',
        'SIZE_BYTES': r'[1-9][0-9]{0,19}',
        'MODEL': r'[A-Za-z0-9 _.:/+-]{1,128}',
        'FS_LABEL': r'[A-Za-z0-9_-]{1,16}',
    })
    skip_keys = {'MOUNT', 'DATA_ROOT'}
for key, pat in patterns.items():
    if key in skip_keys:
        continue
    val = fields[key]
    if key == 'WEIGHT' and val == '':
        continue
    if not re.fullmatch(pat, val):
        sys.exit(f'plan field {key} failed the on-box charset check: refusing')
if target_kind == 'directory':
    data_root, mount = fields['DATA_ROOT'], fields['MOUNT']
    if '/../' in f'/{data_root}/' or '/./' in f'/{data_root}/':
        sys.exit('plan field DATA_ROOT failed the on-box charset check: refusing')
    mount_norm = mount.rstrip('/') or '/'
    under_mount = data_root == mount_norm or data_root.startswith(
        mount_norm + '/' if mount_norm != '/' else '/')
    if not under_mount:
        sys.exit('plan field DATA_ROOT is not under MOUNT: refusing')

# Split the registered URL into the pieces the box actually needs: the address
# to bind and put in the TLS SAN, and the port to listen on. Taken from the
# endpoint rather than from a local default so a control plane that registered
# a non-default port still produces an agent listening on that same port.
parsed = urlsplit(fields['ENDPOINT'])
host = (parsed.hostname or '')
if not host:
    sys.exit('plan field ENDPOINT has no host: refusing')
port = parsed.port or (443 if parsed.scheme == 'https' else 80)
fields['ENDPOINT_HOST'] = host
fields['ENDPOINT_PORT'] = str(port)
sys.stdout.write('\n'.join(f'{k}={v}' for k, v in fields.items()))
PY
}

# ── Phase 2: on-box guards, each a pure decision over already-gathered facts
# so a test can drive every refusal path without a real disk. ─────────────

assert_device_path_is_by_id() {
  local path="$1"
  [[ "$path" =~ ^/dev/disk/by-id/[A-Za-z0-9_+.:=-]+$ ]] \
    || die "plan device path is not a stable /dev/disk/by-id path: $path"
}

assert_fingerprint_complete() {
  local serial="$1" wwn="$2" size_bytes="$3" model="$4"
  [ -n "$serial" ] || die 'device has no readable serial; it cannot be addressed stably and is refused'
  [ -n "$wwn" ] || die 'device has no readable WWN; it cannot be addressed stably and is refused'
  [[ "$size_bytes" =~ ^[1-9][0-9]*$ ]] || die 'device reported no size; refusing'
  [ -n "$model" ] || die 'device has no readable model string; refusing'
}

assert_fields_match_plan() {
  local serial_match="$1" wwn_match="$2" size_match="$3" model_match="$4"
  [ "$serial_match" = 1 ] || die 'on-box serial does not match the approved plan; refusing (device may have changed since approval)'
  [ "$wwn_match" = 1 ] || die 'on-box WWN does not match the approved plan; refusing'
  [ "$size_match" = 1 ] || die 'on-box device size does not match the approved plan; refusing'
  [ "$model_match" = 1 ] || die 'on-box model does not match the approved plan; refusing'
}

assert_not_os_disk() {
  [ "$1" != 1 ] || die 'device carries the root filesystem, /boot, /boot/efi, or a swap partition; refusing unconditionally'
}

assert_not_mounted() {
  local mounted_at="$1"
  [ -z "$mounted_at" ] || die "device (or a partition on it) is mounted at $mounted_at; refusing unconditionally"
}

assert_no_holders() {
  local holders_csv="$1"
  [ -z "$holders_csv" ] || die "device has active holder(s) ($holders_csv) — dm/md member; refusing unconditionally"
}

assert_not_lvm_pv() {
  [ "$1" != 1 ] || die 'device is an LVM physical volume; refusing unconditionally'
}

assert_not_md_member() {
  [ "$1" != 1 ] || die 'device is a Linux RAID (mdadm) member; refusing unconditionally'
}

assert_exclusive_open() {
  [ "$1" = 1 ] || die 'kernel refused an exclusive open of the device; it is busy or in use by something else'
}

assert_serial_reverified() {
  [ "$1" = 1 ] || die 'serial re-verified against the opened major:minor did not match; refusing (possible device swap race)'
}

# The only guard with an escape hatch, and it is plan-independent: signature
# is non-empty wipefs output; confirmed_serial is whatever a human typed at
# THIS terminal a moment ago. Nothing the control plane sends can satisfy it.
assert_signature_allowed() {
  local signature="$1" allow_wipe="$2" confirmed_serial="$3" device_serial="$4"
  [ -n "$signature" ] || return 0
  [ "$allow_wipe" -eq 1 ] \
    || die "device already carries a filesystem/partition-table signature ($signature); refusing without --allow-wipe-signatures and a confirmed serial at this terminal"
  [ -n "$confirmed_serial" ] && [ "$confirmed_serial" = "$device_serial" ] \
    || die 'typed serial did not match the device serial; refusing to wipe'
}

# True only when a previous, crashed apply already formatted this exact
# device with our label — lets a retry proceed without either reformatting
# (data loss for no reason) or refusing forever (a crash mid-apply must not
# deadlock its own retry).
is_our_own_prior_format() {
  local existing_fstype="$1" existing_label="$2" expected_label="$3"
  [ "$existing_fstype" = ext4 ] && [ -n "$existing_label" ] && [ "$existing_label" = "$expected_label" ]
}

gather_device_facts() {
  local by_id="$1" serial="$2" wwn="$3" size_bytes="$4" model="$5" out_file="$6"
  udevadm settle --timeout=30 2>/dev/null || true
  python3 - "$by_id" "$serial" "$wwn" "$size_bytes" "$model" "$out_file" <<'PY'
import fcntl, json, os, stat, subprocess, sys

by_id, exp_serial, exp_wwn, exp_size, exp_model, out_path = sys.argv[1:]
facts = {
    'exists': 0, 'realpath': '', 'kname': '',
    'serial_match': 0, 'wwn_match': 0, 'size_match': 0, 'model_match': 0,
    'rotational': 0, 'holders': '', 'mounted_at': '',
    'is_os_disk': 0, 'is_pv': 0, 'is_md': 0,
    'signature': '', 'existing_fstype': '', 'existing_label': '',
    'excl_ok': 0, 'reverify_serial_ok': 0, 'flock_ok': 0,
}

def emit():
    with open(out_path, 'w', encoding='utf-8') as f:
        json.dump(facts, f)

if not os.path.exists(by_id):
    emit(); sys.exit(0)
real = os.path.realpath(by_id)
try:
    st = os.stat(real)
except OSError:
    emit(); sys.exit(0)
if not stat.S_ISBLK(st.st_mode):
    emit(); sys.exit(0)
facts['exists'] = 1
facts['realpath'] = real
kname = os.path.basename(real)
facts['kname'] = kname

def lsblk_field(col, *extra):
    try:
        out = subprocess.run(['lsblk', '-ndo', col, *extra, real], capture_output=True, text=True, timeout=10)
        return out.stdout.strip()
    except Exception:
        return ''

facts['serial_match'] = 1 if lsblk_field('SERIAL') == exp_serial else 0
facts['wwn_match'] = 1 if lsblk_field('WWN') == exp_wwn else 0
# -b, because the plan carries the byte count the inventory reported (which
# was gathered with `lsblk -J -b`) and this is the string compared against it.
# Without -b lsblk prints "953.9G", which equals "1024209543168" never — so
# size_match was 0 on every box and assert_fields_match_plan killed EVERY
# device plan with a size error that had nothing to do with the disk.
facts['size_match'] = 1 if lsblk_field('SIZE', '-b') == exp_size else 0
facts['model_match'] = 1 if lsblk_field('MODEL') == exp_model else 0
facts['rotational'] = 1 if lsblk_field('ROTA') == '1' else 0

try:
    facts['holders'] = ','.join(sorted(os.listdir(f'/sys/block/{kname}/holders')))
except OSError:
    facts['holders'] = ''

mounted_at = ''
try:
    with open('/proc/mounts', encoding='utf-8') as f:
        for line in f:
            parts = line.split()
            if len(parts) < 2:
                continue
            dev = parts[0]
            if dev == real or dev.startswith(real + 'p') or (dev.startswith(real) and dev[len(real):len(real) + 1].isdigit()):
                mounted_at = parts[1]
                break
except OSError:
    pass
facts['mounted_at'] = mounted_at

def resolve_source_disk(source):
    if not source or not source.startswith('/dev/'):
        return set()
    kn = os.path.basename(source)
    found = set()
    slave_dir = f'/sys/class/block/{kn}/slaves'
    if os.path.isdir(slave_dir):
        for slave in os.listdir(slave_dir):
            found |= resolve_source_disk(f'/dev/{slave}')
    disk_path = f'/sys/class/block/{kn}'
    if os.path.exists(f'{disk_path}/partition'):
        parent = os.path.realpath(os.path.join(disk_path, '..'))
        found.add(os.path.basename(parent))
    else:
        found.add(kn)
    return found

def findmnt(target):
    try:
        out = subprocess.run(['findmnt', '-n', '-o', 'SOURCE', target], capture_output=True, text=True, timeout=10)
        return out.stdout.strip()
    except Exception:
        return ''

os_disks = set()
for target in ('/', '/boot', '/boot/efi'):
    os_disks |= resolve_source_disk(findmnt(target))
try:
    with open('/proc/swaps', encoding='utf-8') as f:
        for line in f.readlines()[1:]:
            parts = line.split()
            if parts:
                os_disks |= resolve_source_disk(parts[0])
except OSError:
    pass
facts['is_os_disk'] = 1 if kname in os_disks else 0

try:
    out = subprocess.run(['pvs', '--noheadings', '-o', 'pv_name'], capture_output=True, text=True, timeout=10)
    facts['is_pv'] = 1 if real in out.stdout else 0
except Exception:
    facts['is_pv'] = 0

try:
    out = subprocess.run(['mdadm', '--examine', real], capture_output=True, text=True, timeout=10)
    facts['is_md'] = 1 if out.returncode == 0 else 0
except Exception:
    facts['is_md'] = 0

try:
    out = subprocess.run(['wipefs', '-n', real], capture_output=True, text=True, timeout=10)
    facts['signature'] = out.stdout.strip().replace('\n', '; ')
except Exception:
    facts['signature'] = ''

facts['existing_fstype'] = lsblk_field('FSTYPE')
try:
    out = subprocess.run(['blkid', '-s', 'LABEL', '-o', 'value', real], capture_output=True, text=True, timeout=10)
    facts['existing_label'] = out.stdout.strip()
except Exception:
    facts['existing_label'] = ''

# Exclusive-open probe: the kernel refuses O_EXCL on a block device that is
# already mounted, is a dm/md member, or has another O_EXCL holder. This is
# the last, cheapest gate before mkfs — a real kernel-enforced guard, not
# just a userspace convention like the checks above.
fd = -1
try:
    fd = os.open(real, os.O_RDWR | os.O_EXCL)
    facts['excl_ok'] = 1
    rdev = os.fstat(fd).st_rdev
    maj, minr = os.major(rdev), os.minor(rdev)
    sys_link = f'/sys/dev/block/{maj}:{minr}'
    # Re-derive the device name from what the kernel says is actually open
    # (by major:minor), not from the by-id symlink we resolved a moment ago
    # — closes the window where the symlink target changes between resolve
    # and open.
    reverify_kname = os.path.basename(os.path.realpath(sys_link)) if os.path.exists(sys_link) else ''
    facts['reverify_serial_ok'] = 1 if reverify_kname == kname else 0
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        facts['flock_ok'] = 1
        fcntl.flock(fd, fcntl.LOCK_UN)
    except OSError:
        facts['flock_ok'] = 0
except OSError:
    facts['excl_ok'] = 0
finally:
    if fd >= 0:
        os.close(fd)

emit()
PY
}

read_device_facts() {
  python3 - "$1" <<'PY'
import json, sys
with open(sys.argv[1], encoding='utf-8') as f:
    facts = json.load(f)
order = ['exists', 'realpath', 'kname', 'serial_match', 'wwn_match', 'size_match', 'model_match',
         'rotational', 'holders', 'mounted_at', 'is_os_disk', 'is_pv', 'is_md', 'signature',
         'existing_fstype', 'existing_label', 'excl_ok', 'reverify_serial_ok', 'flock_ok']
for key in order:
    val = facts.get(key, '')
    if isinstance(val, bool):
        val = 1 if val else 0
    print(f'{key.upper()}={str(val).replace(chr(10), " ")}')
PY
}

# ── Phase 2: the destructive step, its own named block and log banner ──────

add_fstab_entry() {
  # fstab_path defaults to the real /etc/fstab; overridable so tests can
  # exercise the dedup/UUID/nofail logic against a throwaway file instead.
  local devpath="$1" mount_point="$2" fstab_path="${3:-/etc/fstab}" uuid
  uuid="$(blkid -s UUID -o value "$devpath")"
  [[ "$uuid" =~ ^[A-Za-z0-9-]{8,40}$ ]] || die 'could not read a UUID from the newly formatted filesystem'
  if [ -f "$fstab_path" ] && grep -qE "^UUID=$uuid[[:space:]]" "$fstab_path"; then
    return 0
  fi
  if [ -f "$fstab_path" ]; then
    local escaped_mp
    escaped_mp="$(printf '%s' "$mount_point" | sed -e 's/[.[\*^$/]/\\&/g')"
    # Drop any stale entry for the same mount point from a prior crashed
    # attempt before appending, so a crash-and-retry never accumulates
    # duplicate fstab lines.
    grep -vE "[[:space:]]${escaped_mp}[[:space:]]" "$fstab_path" > "$INSTALL_TEMP_DIR/fstab.new" 2>/dev/null \
      || : > "$INSTALL_TEMP_DIR/fstab.new"
    cat "$INSTALL_TEMP_DIR/fstab.new" > "$fstab_path"
  fi
  # nofail: a dead cache disk must never wedge the box's boot. Cache data is
  # disposable; the box booting without it is the correct failure mode.
  printf 'UUID=%s %s ext4 defaults,nofail 0 2\n' "$uuid" "$mount_point" >> "$fstab_path"
}

prepare_data_disk() {
  local token_file="$1" devpath="$2" fs_label="$3" mount_point="$4" skip_mkfs="$5"
  log '--- destructive disk preparation: writing to a physical device ---'
  log "target: $devpath"
  ensure_traversable_ancestors "$mount_point"
  install -d -m 0755 "$mount_point"
  if [ "$skip_mkfs" -ne 1 ]; then
    post_stage "$token_file" "formatting $devpath (ext4)"
    exec 9<>"$devpath"
    flock -n 9 || die 'device became busy between verification and formatting'
    mkfs.ext4 -q -F -L "$fs_label" "$devpath"
    exec 9<&-
  fi
  post_stage "$token_file" 'mounting /var/platinum/cache'
  add_fstab_entry "$devpath" "$mount_point"
  mountpoint -q "$mount_point" || mount "$devpath" "$mount_point"
  mountpoint -q "$mount_point" || die "failed to mount $devpath at $mount_point"
  log '--- disk preparation complete ---'
}

# Directory targets have no device to fingerprint, so the analogous
# re-verification is that the mount the plan was approved against is still
# there and still writable. Skipping this and letting `install -d` silently
# recreate the path on whatever filesystem is left underneath — e.g. the OS
# root disk, if the real mount got unmounted between approval and apply — is
# worse than any of the disk guards above, because it fails silently instead
# of loudly.
verify_shared_mount_present() {
  local mount="$1"
  mountpoint -q "$mount" || die "mount $mount reported at plan approval is no longer mounted; refusing"
  local options
  options="$(findmnt -n -T "$mount" -o OPTIONS)"
  case ",${options:-}," in
    *,rw,*) ;;
    *) die "mount $mount is no longer read-write; refusing" ;;
  esac
}

# The non-destructive counterpart to prepare_data_disk: no mkfs, no mount, no
# fstab entry. validate_data_root (called from enroll_finish_install right
# after this, with ALLOW_SHARED_FILESYSTEM=1) is what actually re-enforces
# the 70%-of-available-bytes cap — the same rule and the same code path the
# unmanaged --allow-shared-filesystem mode has always used. This function
# only has to get the mount check done first and the directory created.
prepare_shared_directory() {
  local token_file="$1" mount="$2" data_root="$3"
  log '--- preparing a cache directory on an existing filesystem (nothing is formatted) ---'
  log "target: $data_root (on $mount)"
  verify_shared_mount_present "$mount"
  post_stage "$token_file" "preparing cache directory $data_root"
  ensure_traversable_ancestors "$data_root"
  install -d -m 0755 "$data_root"
  log '--- cache directory preparation complete ---'
}

# ── Phase 2: TLS + binary + finish ──────────────────────────────────────────

generate_enroll_tls() {
  local ip="$1" cert_out="$2" key_out="$3"
  [[ "$ip" =~ ^[0-9a-fA-F:.]{2,45}$ ]] || die 'refusing to generate TLS material for a malformed endpoint address'
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
    -keyout "$key_out" -out "$cert_out" -days 3650 -subj "/CN=$ip" \
    -addext "subjectAltName=IP:$ip" >/dev/null 2>&1 \
    || die 'failed to generate the self-signed data-plane TLS keypair'
  chmod 600 "$key_out"
}

compute_spki_pin() {
  local key_file="$1"
  openssl pkey -in "$key_file" -pubout -outform der 2>/dev/null | openssl dgst -sha256 -r | awk '{print $1}'
}

fetch_agent_binary() {
  local token_file="$1" dest="$2" token curl_config headers_file expected_sha actual_sha
  IFS= read -r token < "$token_file"
  [[ "$token" =~ ^ctok_[a-z0-9]+$ ]] || die 'enrollment token is not a cache ctok'
  curl_config="$INSTALL_TEMP_DIR/binary-curl.conf"
  headers_file="$INSTALL_TEMP_DIR/binary-headers"
  umask 077
  printf 'header = "Authorization: Bearer %s"\n' "$token" > "$curl_config"
  token=''
  curl --config "$curl_config" --silent --show-error --fail-with-body \
      --dump-header "$headers_file" --output "$dest" \
      "$CONTROL_PLANE_URL/internal/cache-nodes/enrollment/agent-binary" \
    || die 'failed to fetch the cache-agent binary from the control plane'
  expected_sha="$(awk -F': ' 'tolower($1)=="x-platinum-agent-sha256"{gsub("\r","",$2); print tolower($2)}' "$headers_file" | tail -1)"
  [[ "$expected_sha" =~ ^[0-9a-f]{64}$ ]] || die 'control plane did not return a valid X-Platinum-Agent-Sha256 header'
  actual_sha="$(sha256sum "$dest" | awk '{print $1}')"
  [ "$actual_sha" = "$expected_sha" ] || die 'cache-agent binary failed sha256 verification against X-Platinum-Agent-Sha256'
  chmod 0755 "$dest"
}

enroll_finish_install() {
  local token_file="$1"
  [ "$(id -u)" -eq 0 ] || die 'installation must run as root'
  require_command getent
  require_command groupadd
  require_command useradd
  require_command install
  require_command runuser
  require_command systemctl
  require_command sed

  if [ "$PLAN_TARGET_KIND" = directory ]; then
    # Directory target: the box already re-verified the mount and the 70%
    # cap in prepare_shared_directory, but validate_data_root is the single
    # source of truth for that arithmetic (same rule the unmanaged
    # --allow-shared-filesystem path enforces) and also sets DEDICATED_MOUNT,
    # which write_cache_agent_dropin below depends on to leave
    # ConditionPathIsMountPoint off a plain directory.
    DATA_ROOT="$PLAN_DATA_ROOT"
    ALLOW_SHARED_FILESYSTEM=1
  else
    DATA_ROOT="$ENROLL_DATA_ROOT"
    ALLOW_SHARED_FILESYSTEM=0
  fi
  CAPACITY_BYTES="$PLAN_CAPACITY_BYTES"
  validate_capacity
  validate_data_root
  derive_memory_limits

  LISTEN="$PLAN_ENDPOINT_HOST:$PLAN_ENDPOINT_PORT"
  validate_listen
  [ "$LISTEN_LOOPBACK" -eq 0 ] || die 'the approved plan endpoint resolved to a loopback address; refusing'
  # Register the endpoint EXACTLY as the control plane already recorded it,
  # rather than re-assembling one from parts. Re-assembling is how the two
  # strings drift (a default port appearing or disappearing, a case change)
  # and every drift is a topology-mismatch 409 after the disk work is done.
  REGISTER_ENDPOINT="$PLAN_ENDPOINT"

  post_stage "$token_file" 'installing cache-agent (systemd)'
  local stage="$INSTALL_TEMP_DIR/staged"
  install -d -m 0700 "$stage"
  if [ "$BINARY_SOURCE_EXPLICIT" -eq 1 ]; then
    [ -f "$BINARY_SOURCE" ] && [ -x "$BINARY_SOURCE" ] || die "cache-agent binary is not executable: $BINARY_SOURCE"
  else
    BINARY_SOURCE="$stage/cache-agent"
    fetch_agent_binary "$token_file" "$BINARY_SOURCE"
  fi
  write_enroll_cache_agent_unit "$stage/platinum-cache-agent.service"
  write_enroll_cache_agent_alert_unit "$stage/platinum-cache-agent-alert.service"
  write_enroll_onfailure_alert_script "$stage/platinum-onfailure-alert"
  UNIT_SOURCE="$stage/platinum-cache-agent.service"
  ALERT_UNIT_SOURCE="$stage/platinum-cache-agent-alert.service"
  ALERT_SCRIPT_SOURCE="$stage/platinum-onfailure-alert"
  validate_binary

  post_stage "$token_file" "generating tls key · san $PLAN_ENDPOINT_HOST"
  local tls_cert="$stage/data-cert.pem" tls_key="$stage/data-key.pem"
  generate_enroll_tls "$PLAN_ENDPOINT_HOST" "$tls_cert" "$tls_key"
  TLS_CERT_SOURCE="$tls_cert"
  TLS_KEY_SOURCE="$tls_key"
  SPKI_PIN_HEX="$(compute_spki_pin "$tls_key")"
  [[ "$SPKI_PIN_HEX" =~ ^[0-9a-f]{64}$ ]] || die 'failed to compute the SPKI pin for the generated certificate'
  validate_tls_inputs

  if ! getent group platinum-cache >/dev/null 2>&1; then
    groupadd --system platinum-cache
  fi
  if ! id -u platinum-cache >/dev/null 2>&1; then
    useradd --system --gid platinum-cache --home-dir /nonexistent --shell /usr/sbin/nologin platinum-cache
  fi
  install -d -m 0700 -o platinum-cache -g platinum-cache "$DATA_ROOT/chunks"
  if ! runuser -u platinum-cache -- test -x "$DATA_ROOT"; then
    refuse_untraversable_data_root platinum-cache "$DATA_ROOT"
  fi
  if ! runuser -u platinum-cache -- test -w "$DATA_ROOT/chunks"; then
    die "platinum-cache cannot write the cache directory: $DATA_ROOT/chunks"
  fi

  post_stage "$token_file" 'registering with control plane'
  local response_temp="$INSTALL_TEMP_DIR/register-response.json"
  local node_key_temp="$INSTALL_TEMP_DIR/node-key"
  local grant_keyring_temp="$INSTALL_TEMP_DIR/grant-keyring"
  local node_id_temp="$INSTALL_TEMP_DIR/node-id"
  local region_temp="$INSTALL_TEMP_DIR/region"
  register_node "$token_file" "$response_temp" "$node_key_temp" "$grant_keyring_temp" "$node_id_temp" "$region_temp"
  : > "$token_file"

  local node_id region
  IFS= read -r node_id < "$node_id_temp"
  IFS= read -r region < "$region_temp"
  REGISTERED_NODE_ID="$node_id"

  local env_temp="$INSTALL_TEMP_DIR/cache-agent.env" dropin_temp="$INSTALL_TEMP_DIR/storage.conf"
  write_env_file "$env_temp" "$node_id" "$region"
  write_cache_agent_dropin "$dropin_temp"

  install -d -m 0755 /etc/platinum "$DROPIN_DIR"
  install -d -m 0755 /usr/local/libexec
  install -d -m 0700 -o platinum-cache -g platinum-cache /var/lib/platinum-cache-agent
  install -m 0755 -o root -g root "$BINARY_SOURCE" "$BINARY_DEST"
  install -m 0644 -o root -g root "$UNIT_SOURCE" "$UNIT_DEST"
  install -m 0644 -o root -g root "$ALERT_UNIT_SOURCE" "$ALERT_UNIT_DEST"
  install -m 0755 -o root -g root "$ALERT_SCRIPT_SOURCE" "$ALERT_SCRIPT_DEST"
  install -m 0644 -o root -g root "$dropin_temp" "$DROPIN_DIR/20-storage.conf"
  install -m 0600 -o root -g root "$env_temp" "$ENV_DEST"
  install -m 0600 -o platinum-cache -g platinum-cache "$node_key_temp" "$NODE_KEY_DEST"
  install -m 0600 -o platinum-cache -g platinum-cache "$grant_keyring_temp" "$GRANT_KEYRING_DEST"
  install -m 0644 -o root -g root "$tls_cert" "$TLS_CERT_DEST"
  install -m 0600 -o platinum-cache -g platinum-cache "$tls_key" "$TLS_KEY_DEST"

  systemctl daemon-reload
  systemctl enable platinum-cache-agent.service >/dev/null
  systemctl restart platinum-cache-agent.service
  local ready=0 attempt service_state
  for attempt in {1..300}; do
    if curl --fail --silent --show-error --max-time 2 http://127.0.0.1:9092/readyz >/dev/null 2>&1; then
      ready=1
      break
    fi
    service_state="$(systemctl is-active platinum-cache-agent.service 2>/dev/null || true)"
    case "$service_state" in
      failed|inactive|deactivating) die "cache service entered $service_state before readiness" ;;
    esac
    sleep 1
  done
  [ "$ready" -eq 1 ] || die 'cache service did not become ready within 5 minutes; inspect /startupz and the journal'
  systemctl is-active --quiet platinum-cache-agent.service || die 'cache service readiness was not accepted by systemd'

  INSTALL_COMPLETED=1
  # Consumed: removing the token file is also what makes
  # platinum-cache-enroll.service's ConditionPathExists skip a re-run on the
  # next boot.
  rm -f "$ENROLL_TOKEN_DEST"
  log 'managed cache node installed, registered, and ready'
  printf 'Status: systemctl status --no-pager platinum-cache-agent\n'
  printf 'Health (present the SPKI pin, not curl -k): https://%s/healthz\n' "$LISTEN"
  printf 'Cache data remains disposable and is never removed by this installer.\n'
}

enroll_apply_cleanup() {
  local status="$?"
  # Report BEFORE cleaning up, never after. ENROLL_CURRENT_TOKEN_FILE lives
  # inside $INSTALL_TEMP_DIR, and post_stage writes its curl config and body
  # there too — so with cleanup_install_temp first the -s test below was
  # always false and the failed=1 tick was never sent. Observed live: phase 2
  # died and the panel kept showing state=installing, install_stage
  # "generating tls key", install_failed null, forever. Cleanup still always
  # runs; it just runs second.
  if [ "$status" -ne 0 ] && [ -n "$ENROLL_CURRENT_TOKEN_FILE" ] && [ -s "$ENROLL_CURRENT_TOKEN_FILE" ]; then
    post_stage "$ENROLL_CURRENT_TOKEN_FILE" "${ENROLL_LAST_STAGE:-inventory: probing disks + nics}" 1 \
      'installer exited non-zero; see journalctl -u platinum-cache-enroll for the reason' || true
  fi
  cleanup_install_temp
  return "$status"
}

enroll_apply_plan() {
  require_command curl
  require_command python3
  require_command udevadm
  require_command lsblk
  require_command blkid
  require_command wipefs
  require_command flock
  require_command mkfs.ext4
  require_command openssl
  require_command sha256sum
  require_command findmnt
  require_command mountpoint

  [ -f "$ENROLL_TOKEN_DEST" ] \
    || die "no persisted enrollment token at $ENROLL_TOKEN_DEST; phase 1 (--enroll) may not have completed, or this node is already installed"
  INSTALL_TEMP_DIR="$(mktemp -d)"
  trap cleanup_install_temp EXIT
  local token_file="$INSTALL_TEMP_DIR/token"
  install -m 0600 -o root -g root "$ENROLL_TOKEN_DEST" "$token_file"
  local tok
  IFS= read -r tok < "$token_file"
  [[ "$tok" =~ ^ctok_[a-z0-9]+$ ]] || die 'persisted enrollment token is invalid; re-run phase 1'
  tok=''
  ENROLL_CURRENT_TOKEN_FILE="$token_file"
  trap enroll_apply_cleanup EXIT

  post_stage "$token_file" 'awaiting disk choice'
  local plan_file="$INSTALL_TEMP_DIR/plan.json"
  poll_plan "$token_file" "$plan_file"

  local fields
  fields="$(extract_plan_fields "$plan_file")" || die 'plan failed the on-box charset/shape check'
  local PLAN_TARGET_KIND='device' PLAN_BY_ID='' PLAN_SERIAL='' PLAN_WWN='' PLAN_SIZE_BYTES='' PLAN_MODEL='' PLAN_FS_LABEL='' \
        PLAN_MOUNT='' PLAN_DATA_ROOT='' \
        PLAN_ENDPOINT='' PLAN_ENDPOINT_HOST='' PLAN_ENDPOINT_PORT='' \
        PLAN_CAPACITY_BYTES='' PLAN_WEIGHT='' PLAN_NODE_ID='' PLAN_REGION='' PLAN_EXPIRES_AT=''
  while IFS='=' read -r key val; do
    case "$key" in
      TARGET_KIND) PLAN_TARGET_KIND="$val" ;;
      BY_ID) PLAN_BY_ID="$val" ;;
      SERIAL) PLAN_SERIAL="$val" ;;
      WWN) PLAN_WWN="$val" ;;
      SIZE_BYTES) PLAN_SIZE_BYTES="$val" ;;
      MODEL) PLAN_MODEL="$val" ;;
      FS_LABEL) PLAN_FS_LABEL="$val" ;;
      MOUNT) PLAN_MOUNT="$val" ;;
      DATA_ROOT) PLAN_DATA_ROOT="$val" ;;
      ENDPOINT) PLAN_ENDPOINT="$val" ;;
      ENDPOINT_HOST) PLAN_ENDPOINT_HOST="$val" ;;
      ENDPOINT_PORT) PLAN_ENDPOINT_PORT="$val" ;;
      CAPACITY_BYTES) PLAN_CAPACITY_BYTES="$val" ;;
      WEIGHT) PLAN_WEIGHT="$val" ;;
      NODE_ID) PLAN_NODE_ID="$val" ;;
      REGION) PLAN_REGION="$val" ;;
      EXPIRES_AT) PLAN_EXPIRES_AT="$val" ;;
    esac
  done <<<"$fields"

  check_token_not_near_expiry "$PLAN_EXPIRES_AT" \
    || die 'enrollment token expires too soon to safely prepare a disk — re-mint'

  if [ "$PLAN_TARGET_KIND" = directory ]; then
    verify_shared_mount_present "$PLAN_MOUNT"
    # Storage kind still describes the physical medium underneath, same as
    # the device path below — it is independent of whether this apply
    # formats a disk or reuses a directory on one already mounted.
    local dir_mount_source dir_mount_rota
    dir_mount_source="$(findmnt -n -T "$PLAN_MOUNT" -o SOURCE 2>/dev/null || true)"
    if [[ "$dir_mount_source" == *nvme* ]]; then
      STORAGE_KIND=nvme
    else
      dir_mount_rota="$(lsblk -ndo ROTA "$dir_mount_source" 2>/dev/null || true)"
      if [ "$dir_mount_rota" = 1 ]; then STORAGE_KIND=hdd; else STORAGE_KIND=sata-ssd; fi
    fi

    if [ "$DRY_RUN" -eq 1 ]; then
      log "dry-run complete; directory target $PLAN_DATA_ROOT passed every guard, no files or services changed"
      return 0
    fi

    prepare_shared_directory "$token_file" "$PLAN_MOUNT" "$PLAN_DATA_ROOT"
    enroll_finish_install "$token_file"
    return 0
  fi

  assert_device_path_is_by_id "$PLAN_BY_ID"
  assert_fingerprint_complete "$PLAN_SERIAL" "$PLAN_WWN" "$PLAN_SIZE_BYTES" "$PLAN_MODEL"

  post_stage "$token_file" 'verifying disk fingerprint'
  local facts_file="$INSTALL_TEMP_DIR/facts.json"
  gather_device_facts "$PLAN_BY_ID" "$PLAN_SERIAL" "$PLAN_WWN" "$PLAN_SIZE_BYTES" "$PLAN_MODEL" "$facts_file"
  local dfields
  dfields="$(read_device_facts "$facts_file")"
  local EXISTS='' REALPATH='' KNAME='' SERIAL_MATCH='' WWN_MATCH='' SIZE_MATCH='' MODEL_MATCH='' \
        ROTATIONAL='' HOLDERS='' MOUNTED_AT='' IS_OS_DISK='' IS_PV='' IS_MD='' SIGNATURE='' \
        EXISTING_FSTYPE='' EXISTING_LABEL='' EXCL_OK='' REVERIFY_SERIAL_OK='' FLOCK_OK=''
  while IFS='=' read -r key val; do
    case "$key" in
      EXISTS) EXISTS="$val" ;; REALPATH) REALPATH="$val" ;; KNAME) KNAME="$val" ;;
      SERIAL_MATCH) SERIAL_MATCH="$val" ;; WWN_MATCH) WWN_MATCH="$val" ;;
      SIZE_MATCH) SIZE_MATCH="$val" ;; MODEL_MATCH) MODEL_MATCH="$val" ;;
      ROTATIONAL) ROTATIONAL="$val" ;;
      HOLDERS) HOLDERS="$val" ;; MOUNTED_AT) MOUNTED_AT="$val" ;;
      IS_OS_DISK) IS_OS_DISK="$val" ;; IS_PV) IS_PV="$val" ;; IS_MD) IS_MD="$val" ;;
      SIGNATURE) SIGNATURE="$val" ;;
      EXISTING_FSTYPE) EXISTING_FSTYPE="$val" ;; EXISTING_LABEL) EXISTING_LABEL="$val" ;;
      EXCL_OK) EXCL_OK="$val" ;; REVERIFY_SERIAL_OK) REVERIFY_SERIAL_OK="$val" ;; FLOCK_OK) FLOCK_OK="$val" ;;
    esac
  done <<<"$dfields"

  [ "$EXISTS" = 1 ] || die "plan device $PLAN_BY_ID is not present on this box"
  # The unconditional refusals come first, so the operator is told the real
  # reason. Running the fingerprint comparison first meant an OS disk was
  # reported as a size/serial mismatch — a message that sends someone looking
  # for a swapped disk instead of at the disk they actually picked.
  assert_not_os_disk "$IS_OS_DISK"
  assert_fields_match_plan "$SERIAL_MATCH" "$WWN_MATCH" "$SIZE_MATCH" "$MODEL_MATCH"
  assert_not_mounted "$MOUNTED_AT"
  assert_no_holders "$HOLDERS"
  assert_not_lvm_pv "$IS_PV"
  assert_not_md_member "$IS_MD"
  assert_exclusive_open "$EXCL_OK"
  assert_serial_reverified "$REVERIFY_SERIAL_OK"

  if [[ "$PLAN_BY_ID" == /dev/disk/by-id/nvme-* ]]; then
    STORAGE_KIND=nvme
  elif [ "$ROTATIONAL" = 1 ]; then
    STORAGE_KIND=hdd
  else
    STORAGE_KIND=sata-ssd
  fi

  local skip_mkfs=0
  if is_our_own_prior_format "$EXISTING_FSTYPE" "$EXISTING_LABEL" "$PLAN_FS_LABEL"; then
    skip_mkfs=1
    log "device already carries our own '$PLAN_FS_LABEL' filesystem from a prior attempt; skipping mkfs"
  else
    local confirmed_serial=''
    if [ -n "$SIGNATURE" ] && [ "$ALLOW_WIPE_SIGNATURES" -eq 1 ]; then
      [ -t 0 ] || die 'refusing to wipe existing signatures without an interactive terminal to confirm the device serial'
      IFS= read -r -p "device $PLAN_BY_ID already holds a signature ($SIGNATURE). Type its serial to confirm wiping it: " confirmed_serial
    fi
    assert_signature_allowed "$SIGNATURE" "$ALLOW_WIPE_SIGNATURES" "$confirmed_serial" "$PLAN_SERIAL"
  fi

  if [ "$DRY_RUN" -eq 1 ]; then
    log "dry-run complete; $PLAN_BY_ID passed every guard, no files or services changed"
    return 0
  fi

  prepare_data_disk "$token_file" "$REALPATH" "$PLAN_FS_LABEL" "$ENROLL_DATA_ROOT" "$skip_mkfs"
  enroll_finish_install "$token_file"
}

run_enroll() {
  validate_enroll_inputs
  if [ "$APPLY_PLAN_MODE" -eq 1 ]; then
    enroll_apply_plan
  else
    enroll_phase1_probe_and_handoff
  fi
}

main() {
  parse_args "$@"
  if [ "$ENROLL_MODE" -eq 1 ]; then
    run_enroll
    return 0
  fi
  validate_inputs
  print_plan
  if [ "$DEDICATED_MOUNT" -ne 1 ]; then
    printf 'WARNING: shared-filesystem mode can contend with other workloads; eviction does not protect their reserved space.\n' >&2
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    log 'dry-run complete; no files or services changed and stdin was not read'
    return 0
  fi
  install_service
}

if [[ "${BASH_SOURCE[0]}" = "$0" ]]; then
  main "$@"
fi
