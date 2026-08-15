#!/usr/bin/env bash
# Install the provider-neutral Platinum regional cache service on an already
# provisioned Linux server. A dedicated data mount is the safe default, with an
# explicit bounded escape hatch for an existing shared filesystem. This script
# never partitions, formats, mounts, or deletes storage.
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
      --control-plane-url) [ "$#" -ge 2 ] || die '--control-plane-url needs a value'; CONTROL_PLANE_URL="$2"; shift 2 ;;
      --storage-kind) [ "$#" -ge 2 ] || die '--storage-kind needs a value'; STORAGE_KIND="$2"; shift 2 ;;
      --binary) [ "$#" -ge 2 ] || die '--binary needs a value'; BINARY_SOURCE="$2"; shift 2 ;;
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

validate_control_plane() {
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
  python3 - "$request_file" "$STORAGE_KIND" "$MOUNT_FSTYPE" "$register_endpoint" "$CAPACITY_BYTES" <<'PY'
import json, os, sys
path, kind, filesystem, endpoint, capacity = sys.argv[1:]
with open(path, 'w', encoding='utf-8') as f:
    json.dump({'agent_version': 'installer', 'storage_kind': kind, 'filesystem': filesystem,
               'endpoint': endpoint, 'capacity_bytes': int(capacity)}, f)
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
    die "platinum-cache cannot traverse the data root or one of its ancestors: $DATA_ROOT"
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
  cat > "$dropin_temp" <<EOF
[Unit]
RequiresMountsFor=$DATA_ROOT

[Service]
ReadWritePaths=$DATA_ROOT
MemoryHigh=$PROCESS_MEMORY_HIGH_BYTES
MemoryMax=$PROCESS_MEMORY_MAX_BYTES
EOF
  if [ "$DEDICATED_MOUNT" -eq 1 ]; then
    sed -i "/^RequiresMountsFor=/a ConditionPathIsMountPoint=$DATA_ROOT" "$dropin_temp"
  fi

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

main() {
  parse_args "$@"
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
