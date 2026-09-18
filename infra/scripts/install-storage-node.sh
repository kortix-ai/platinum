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
#                           makes about the chosen disk on the box itself,
#                           formats and mounts it, fetches the sha256-verified
#                           binary, installs the unit, registers, and deletes the
#                           token.
#
# The safety assertions in phase 2 are a subset of install-cache-node.sh's
# device forensics: by-id addressing, OS-disk exclusion, mount/holder/PV/md-member
# exclusion, an exclusive open, and a signature gate. The cache installer's
# deeper closure walks (loop members, md parents, non-NVMe parents) are not
# reproduced here; a storage node is expected to be enrolled onto a disk that is
# already blank, and the signature gate refuses anything else unless an operator
# re-types the serial at this terminal.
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

# Paths the OS keeps for itself. Mirrors storageGuardOSRolePaths in
# hosts/host-agent/cmd/storage-agent/storageguard.go; this is the half that runs
# once, at install time, against the mount table as it is now.
OS_ROLE_PATHS=(/ /boot /boot/efi /var /var/log /var/lib /usr /etc /home /opt /srv /tmp /root)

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
  lsblk -J -b -o NAME,PATH,TYPE,SIZE,ROTA,RM,MODEL,SERIAL,WWN,FSTYPE,LABEL,PTTYPE,MOUNTPOINT \
    > "$lsblk_file" 2>/dev/null || die 'lsblk failed to enumerate block devices'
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
      "$NODE_ID_ARG" "$LISTEN_ADDR" <<'PY'
import json, os, subprocess, sys
out, lsblk_path, os_sources_path, by_id_path, node_name, listen = sys.argv[1:]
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

inventory = {
    'node_name': node_name,
    'listen': listen,
    'hostname': os.uname().nodename,
    'kernel': os.uname().release,
    'os_release': read('/etc/os-release')[:2000],
    'devices': devices,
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

fields = {
    'DEVICE': need(d.get('device_path'), r'/dev/disk/by-id/[A-Za-z0-9_.:+-]{1,180}', 'device_path'),
    'DEVICE_SERIAL': need(d.get('device_serial', ''), r'[A-Za-z0-9_.:+-]{0,64}', 'device_serial'),
    'FS_LABEL': need(d.get('fs_label') or default_label, r'[A-Za-z0-9_-]{1,12}', 'fs_label'),
    'MOUNT': need(d.get('mount') or default_mount, r'/[A-Za-z0-9_./-]{1,120}', 'mount'),
    'DATA_ROOT': need(d.get('data_root') or default_root, r'/[A-Za-z0-9_./-]{1,160}', 'data_root'),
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

prepare_filesystem() {
  local device="$1" label="$2" mount="$3" data_root="$4"
  log "formatting $device as ext4 (label $label)"
  wipefs -a "$device" >/dev/null
  mkfs.ext4 -q -F -L "$label" -m 0 -E lazy_itable_init=0,lazy_journal_init=0 "$device"
  install -d -m 0755 "$mount"
  local uuid; uuid="$(blkid -s UUID -o value "$(readlink -f "$device")")"
  [ -n "$uuid" ] || die 'the new filesystem reports no UUID'
  grep -q "^UUID=$uuid " /etc/fstab 2>/dev/null \
    || printf 'UUID=%s %s ext4 defaults,noatime,nofail 0 2\n' "$uuid" "$mount" >> /etc/fstab
  mount "$mount" 2>/dev/null || mount -o defaults,noatime "UUID=$uuid" "$mount"
  mountpoint -q "$mount" || die "$mount did not come up"
  # The boot-drift marker. Root-owned 0644 on purpose: the agent runs with an
  # empty CapabilityBoundingSet and must be able to read it, and it holds a node
  # id, not a secret. "unenrolled" is what a half-finished install leaves behind.
  printf '%s\n' unenrolled > "$mount/$STORAGE_MARKER_BASENAME"
  chown root:root "$mount/$STORAGE_MARKER_BASENAME"
  chmod 0644 "$mount/$STORAGE_MARKER_BASENAME"
  install -d -m 0700 -o "$SERVICE_USER" -g "$SERVICE_USER" "$data_root"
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
  python3 - "$body_file" "$NODE_ID_ARG" "$LISTEN" "$CAPACITY_BYTES" "$MOUNT" "$DATA_ROOT" <<'PY'
import json, os, sys
path, name, listen, capacity, mount, data_root = sys.argv[1:]
with open(path, 'w', encoding='utf-8') as f:
    json.dump({
        'node_name': name, 'listen': listen, 'capacity_bytes': int(capacity),
        'storage_mount': mount, 'data_root': data_root,
        'hostname': os.uname().nodename, 'storage_mode': 'dedicated-filesystem',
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
PT_STORAGE_ROOT=$DATA_ROOT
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
PT_STORAGE_GUARD_MOUNT=$MOUNT
EOF
  install -m 0640 -o root -g "$SERVICE_USER" "$INSTALL_TEMP_DIR/storage-agent.env" "$ENV_DEST"
}

install_units() {
  write_agent_unit_file "$INSTALL_TEMP_DIR/agent.service"
  install -m 0644 -o root -g root "$INSTALL_TEMP_DIR/agent.service" "$UNIT_DEST"
  write_alert_unit_file "$INSTALL_TEMP_DIR/alert.service"
  install -m 0644 -o root -g root "$INSTALL_TEMP_DIR/alert.service" "$ALERT_UNIT_DEST"
  install -d -m 0755 "$DROPIN_DIR"
  # The base unit is ProtectSystem=strict. This is the one mount it may write.
  cat > "$INSTALL_TEMP_DIR/20-storage.conf" <<EOF
[Unit]
RequiresMountsFor=$MOUNT
ConditionPathIsMountPoint=$MOUNT

[Service]
ReadWritePaths=$DATA_ROOT
EOF
  install -m 0644 -o root -g root "$INSTALL_TEMP_DIR/20-storage.conf" "$DROPIN_DIR/20-storage.conf"
  systemctl daemon-reload
  systemctl enable --now platinum-storage-agent.service
}

enroll_apply_plan() {
  require_command curl python3 lsblk findmnt blkid wipefs mkfs.ext4 sha256sum flock install systemctl useradd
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

  post_stage "$token_file" 'verifying the approved disk on the box'
  assert_device_is_safe_to_format "$DEVICE" "$DEVICE_SERIAL"
  ensure_service_user

  post_stage "$token_file" 'formatting and mounting the storage filesystem'
  prepare_filesystem "$DEVICE" "$FS_LABEL" "$MOUNT" "$DATA_ROOT"

  post_stage "$token_file" 'fetching the verified storage-agent binary'
  fetch_agent_binary "$BINARY_URL" "$BINARY_SHA256"

  post_stage "$token_file" 'registering the node'
  local response="$INSTALL_TEMP_DIR/register-response.json"
  register_node "$token_file" "$response"
  install_credentials_from_register "$response"
  # The marker now names the node this filesystem belongs to. Until this line
  # the agent's guard would refuse, which is exactly the state a half-finished
  # install should leave behind.
  printf '%s\n' "$NODE_ID" > "$MOUNT/$STORAGE_MARKER_BASENAME"
  chown root:root "$MOUNT/$STORAGE_MARKER_BASENAME"
  chmod 0644 "$MOUNT/$STORAGE_MARKER_BASENAME"

  write_env_file
  install_units

  post_stage "$token_file" 'storage node installed'
  # The token is single-use. Removing it is also what stops the oneshot from
  # running again on the next boot (ConditionPathExists), so it is the LAST
  # thing the apply does: a failure before this point is retryable, and a
  # failure after it would leave a node that is already registered.
  rm -f "$ENROLL_TOKEN_DEST"
  log "storage node $NODE_ID is live on $LISTEN"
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

main "$@"
