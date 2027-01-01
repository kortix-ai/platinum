#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/install-cache-node.sh"
TMP="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$TMP/bin" "$TMP/cache-mount"
cat > "$TMP/bin/mountpoint" <<'SH'
#!/usr/bin/env bash
if [ "${PT_TEST_SHARED_FS:-0}" = 1 ]; then exit 1; fi
# One specific path answers "not a mount point" so a shared-filesystem case can
# be exercised alongside a dedicated one in the same run.
[ -n "${PT_TEST_NOT_MOUNTPOINT:-}" ] && [ "${!#}" = "$PT_TEST_NOT_MOUNTPOINT" ] && exit 1
exit 0
SH
cat > "$TMP/bin/findmnt" <<'SH'
#!/usr/bin/env bash
printf '/dev/fake-cache ext4 rw,relatime\n'
SH
cat > "$TMP/bin/df" <<'SH'
#!/usr/bin/env bash
printf 'Size Avail\n%s %s\n' "${PT_TEST_FS_SIZE:-1000000000}" "${PT_TEST_FS_AVAIL:-900000000}"
SH
cat > "$TMP/bin/du" <<'SH'
#!/usr/bin/env bash
# GNU `du -sB1 --one-file-system` stand-in: the installer only ever reads the
# first field, and macOS du has neither flag.
printf '%s\t%s\n' "${PT_TEST_DU_BYTES:-0}" "${!#}"
SH
cat > "$TMP/bin/stat" <<'SH'
#!/usr/bin/env bash
# Linux installer compatibility shim for running this regression test on macOS.
[ "$1" = -c ] || exit 2
case "$2" in
  %s) printf '%s\n' "$(wc -c < "$3" | tr -d '[:space:]')" ;;
  %a) printf '%s\n' 600 ;;
  %u) printf '%s\n' 0 ;;
  *) exit 2 ;;
esac
SH
cat > "$TMP/bin/sysctl" <<'SH'
#!/usr/bin/env bash
# The installer derives bounded index/process limits from physical RAM. macOS
# sandboxes may deny the real hw.memsize query, so keep this fixture explicit.
[ "$1" = -n ] && [ "$2" = hw.memsize ] || exit 2
printf '%s\n' 17179869184
SH
chmod +x "$TMP/bin/"*

cat > "$TMP/cache-agent" <<'SH'
#!/usr/bin/env bash
exit 0
SH
chmod +x "$TMP/cache-agent"

export PATH="$TMP/bin:$PATH"
COMMON=(
  --data-root "$TMP/cache-mount"
  --listen 127.0.0.1:8082
  --control-plane-url https://api.example.test
  --storage-kind sata-ssd
  --binary "$TMP/cache-agent"
  --token-stdin
)

output="$($SCRIPT --dry-run --capacity-bytes 800000000 "${COMMON[@]}" </dev/null)"
grep -Fq 'enrollment source:  stdin (one-time secret not displayed or persisted)' <<<"$output"
grep -Fq 'heartbeat key:      /etc/platinum/cache-node-api-key' <<<"$output"
grep -Fq 'grant trust root:   /var/lib/platinum-cache-agent/cache-grant-public-keys.json' <<<"$output"
grep -Fq 'enrollment endpoint:http://127.0.0.1:8082' <<<"$output"
grep -Fq 'dry-run complete; no files or services changed and stdin was not read' <<<"$output"

# Dry-run validates the plan without consuming the one-time ctok.
exec 8<<<'ctok_donotconsume'
$SCRIPT --dry-run --capacity-bytes 800000000 "${COMMON[@]}" <&8 >/dev/null
IFS= read -r untouched <&8
[ "$untouched" = 'ctok_donotconsume' ] || {
  echo 'dry-run consumed enrollment-token stdin' >&2
  exit 1
}
exec 8<&-

if "$SCRIPT" --dry-run --data-root /mnt --capacity-bytes 1 \
  --control-plane-url https://api.example.test --storage-kind sata-ssd \
  --binary "$TMP/cache-agent" --token-stdin >/dev/null 2>&1; then
  echo 'dangerous broad root was accepted' >&2
  exit 1
fi

ln -s "$TMP/cache-mount" "$TMP/cache-link"
if "$SCRIPT" --dry-run --data-root "$TMP/cache-link" --capacity-bytes 1 \
  --control-plane-url https://api.example.test --storage-kind sata-ssd \
  --binary "$TMP/cache-agent" --token-stdin >/dev/null 2>&1; then
  echo 'symbolic-link data root was accepted' >&2
  exit 1
fi

if "$SCRIPT" --dry-run --capacity-bytes 1 "${COMMON[@]/127.0.0.1:8082/0.0.0.0:8082}" >/dev/null 2>&1; then
  echo 'wildcard listener was accepted' >&2
  exit 1
fi

if "$SCRIPT" --dry-run --capacity-bytes 1 "${COMMON[@]/127.0.0.1:8082/localhost:8082}" >/dev/null 2>&1; then
  echo 'DNS localhost listener was accepted instead of requiring a literal loopback IP' >&2
  exit 1
fi

if "$SCRIPT" --dry-run --capacity-bytes 1 "${COMMON[@]/https:\/\/api.example.test/http:\/\/example.test}" >/dev/null 2>&1; then
  echo 'public plaintext control plane was accepted' >&2
  exit 1
fi

if "$SCRIPT" --dry-run --capacity-bytes 1 "${COMMON[@]/https:\/\/api.example.test/http:\/\/10.0.0.8}" >/dev/null 2>&1; then
  echo 'RFC1918 plaintext control plane was accepted' >&2
  exit 1
fi

if "$SCRIPT" --dry-run --capacity-bytes 1 "${COMMON[@]/https:\/\/api.example.test/http:\/\/localhost}" >/dev/null 2>&1; then
  echo 'DNS localhost control plane was accepted instead of requiring a literal loopback IP' >&2
  exit 1
fi

if "$SCRIPT" --dry-run --capacity-bytes 1 "${COMMON[@]/127.0.0.1:8082/10.0.0.12:8082}" >/dev/null 2>&1; then
  echo 'remote plaintext data listener was accepted' >&2
  exit 1
fi

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -keyout "$TMP/server-key.pem" -out "$TMP/server-cert.pem" -days 1 -subj /CN=10.0.0.12 >/dev/null 2>&1
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -keyout "$TMP/other-key.pem" -out "$TMP/other-cert.pem" -days 1 -subj /CN=10.0.0.12 >/dev/null 2>&1
chmod 600 "$TMP/server-key.pem" "$TMP/other-key.pem"
expected_pin="$(openssl x509 -in "$TMP/server-cert.pem" -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -r | awk '{print $1}')"
output="$("$SCRIPT" --dry-run --capacity-bytes 1 \
  "${COMMON[@]/127.0.0.1:8082/10.0.0.12:8082}" \
  --tls-cert-file "$TMP/server-cert.pem" --tls-key-file "$TMP/server-key.pem")"
# An operator-supplied certificate is pinned exactly like a generated one:
# hosts reject an https cache endpoint registered without a pin.
grep -Fq "SPKI pin (sha256):  $expected_pin" <<<"$output" || {
  echo 'operator-supplied TLS did not derive the SPKI pin hosts require' >&2
  exit 1
}
if "$SCRIPT" --dry-run --capacity-bytes 1 "${COMMON[@]/127.0.0.1:8082/10.0.0.12:8082}" \
  --tls-cert-file "$TMP/server-cert.pem" --tls-key-file "$TMP/other-key.pem" >/dev/null 2>&1; then
  echo 'a private key that does not match the served certificate was accepted' >&2
  exit 1
fi
printf '%s\n' 'not a certificate' > "$TMP/garbage-cert.pem"
if "$SCRIPT" --dry-run --capacity-bytes 1 "${COMMON[@]/127.0.0.1:8082/10.0.0.12:8082}" \
  --tls-cert-file "$TMP/garbage-cert.pem" --tls-key-file "$TMP/server-key.pem" >/dev/null 2>&1; then
  echo 'an unreadable certificate was accepted without a pin' >&2
  exit 1
fi

if "$SCRIPT" --dry-run --capacity-bytes 1 "${COMMON[@]}" \
  --control-plane-client-cert-file "$TMP/server-cert.pem" >/dev/null 2>&1; then
  echo 'partial control-plane mTLS identity was accepted' >&2
  exit 1
fi

if PT_TEST_SHARED_FS=1 "$SCRIPT" --dry-run --capacity-bytes 1 "${COMMON[@]}" >/dev/null 2>&1; then
  echo 'shared filesystem was accepted without explicit opt-in' >&2
  exit 1
fi

output="$(PT_TEST_SHARED_FS=1 "$SCRIPT" --dry-run --allow-shared-filesystem \
  --capacity-bytes 600000000 "${COMMON[@]}" </dev/null 2>&1)"
grep -Fq 'SHARED (explicit opt-in, 70% available-byte cap)' <<<"$output"
grep -Fq 'WARNING: shared-filesystem mode' <<<"$output"

if PT_TEST_SHARED_FS=1 "$SCRIPT" --dry-run --allow-shared-filesystem \
  --capacity-bytes 700000000 "${COMMON[@]}" >/dev/null 2>&1; then
  echo 'shared-filesystem budget above 70% of available bytes was accepted' >&2
  exit 1
fi

# Unit-test registration parsing and separation of the three credentials. The
# fake curl sees the ctok only in a 0600 curl config, returns a distinct node
# heartbeat key plus a pinned public verifier, and writes no real endpoint.
cat > "$TMP/bin/curl" <<'SH'
#!/usr/bin/env bash
output=''
config=''
request=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --output) output="$2"; shift 2 ;;
    --config) config="$2"; shift 2 ;;
    --data-binary) request="${2#@}"; shift 2 ;;
    *) shift ;;
  esac
done
grep -Fq 'Authorization: Bearer ctok_test1234' "$config"
python3 - "$request" <<'PY'
import json, sys
with open(sys.argv[1], encoding='utf-8') as f:
    body = json.load(f)
assert body['endpoint'] == 'http://127.0.0.1:8082'
assert body['capacity_bytes'] == 800000000
PY
cat > "$output" <<'JSON'
{"node":{"id":"cache_12345678","region":"fr-par","endpoint":"http://127.0.0.1:8082","capacity_bytes":800000000},"control_plane_api_key_returned_once":"pt_live_node_1234","data_plane_grant_public_key":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","data_plane_grant_active_kid":"active-2","data_plane_grant_public_keys":[{"kid":"active-2","public_key":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},{"kid":"previous-1","public_key":"BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"}],"data_plane_grant_purpose":"platinum.regional-cache.data.v1"}
JSON
SH
chmod +x "$TMP/bin/curl"

# shellcheck source=../scripts/install-cache-node.sh
source "$SCRIPT"
# The installer rejects unsupported capacity before enrollment. This ceiling
# is shared with CP and cache-agent and admits current 7.68 TB hardware.
CAPACITY_BYTES=32000000000000
validate_capacity
CAPACITY_BYTES=32000000000001
if (validate_capacity) >/dev/null 2>&1; then
  echo 'capacity above the shared 32 TB ceiling was accepted' >&2
  exit 1
fi
INSTALL_TEMP_DIR="$TMP/register"
mkdir -m 700 "$INSTALL_TEMP_DIR"
STORAGE_KIND=sata-ssd
MOUNT_FSTYPE=ext4
CONTROL_PLANE_URL=https://api.example.test
CAPACITY_BYTES=800000000
LISTEN=127.0.0.1:8082
LISTEN_LOOPBACK=1
printf 'ctok_test1234\n' > "$INSTALL_TEMP_DIR/ctok"
chmod 600 "$INSTALL_TEMP_DIR/ctok"
register_node "$INSTALL_TEMP_DIR/ctok" "$INSTALL_TEMP_DIR/response" \
  "$INSTALL_TEMP_DIR/node-key" "$INSTALL_TEMP_DIR/grant-keyring" \
  "$INSTALL_TEMP_DIR/node-id" "$INSTALL_TEMP_DIR/region"
[ "$(cat "$INSTALL_TEMP_DIR/node-key")" = 'pt_live_node_1234' ]
[ "$(cat "$INSTALL_TEMP_DIR/node-id")" = 'cache_12345678' ]
[ "$(cat "$INSTALL_TEMP_DIR/region")" = 'fr-par' ]
python3 - "$INSTALL_TEMP_DIR/node-key" "$INSTALL_TEMP_DIR/grant-keyring" <<'PY'
import json
import os
import stat
import sys

for path in sys.argv[1:]:
    assert stat.S_IMODE(os.stat(path).st_mode) == 0o600, path
with open(sys.argv[2], encoding='utf-8') as f:
    ring = json.load(f)
assert ring == {'active_kid': 'active-2', 'keys': [
    {'kid': 'active-2', 'public_key': 'A' * 43},
    {'kid': 'previous-1', 'public_key': 'B' * 43},
]}
PY

# An https endpoint never registers without a pin, and the refusal comes
# before curl spends the one-time ctok.
cat > "$TMP/bin/curl" <<SH
#!/usr/bin/env bash
touch "$TMP/curl-called"
exit 1
SH
chmod +x "$TMP/bin/curl"
REGISTER_ENDPOINT=https://10.0.0.12:8082
SPKI_PIN_HEX=''
if (register_node "$INSTALL_TEMP_DIR/ctok" "$INSTALL_TEMP_DIR/response" \
  "$INSTALL_TEMP_DIR/node-key" "$INSTALL_TEMP_DIR/grant-keyring" \
  "$INSTALL_TEMP_DIR/node-id" "$INSTALL_TEMP_DIR/region") >/dev/null 2>&1; then
  echo 'an https endpoint registered without an SPKI pin' >&2
  exit 1
fi
[ ! -e "$TMP/curl-called" ] || { echo 'pinless https registration reached the control plane' >&2; exit 1; }
REGISTER_ENDPOINT=''

# The shared branch has to compute the SAME ceiling the control plane approved
# against — Math.floor(available * 0.7). `available / 100 * 70` truncates twice
# and lands up to 69 bytes low, so approving at the stated ceiling always
# stranded the install with a one-time token already burned.
for a in 0 1 9 10 13 4095 4096 999999 1000000000 650000000000 3799000000000 32000000000000; do
  expected="$(python3 -c "import sys; print(int(sys.argv[1]) * 7 // 10)" "$a")"
  actual=$(( a / 10 * 7 + a % 10 * 7 / 10 ))
  [ "$actual" = "$expected" ] || {
    echo "shared 70% ceiling for $a: got $actual, control plane approves against $expected" >&2
    exit 1
  }
done

# …and the data root's own blocks are credited back, because
# prepare_shared_directory creates the directory BEFORE this re-reads df: the
# box otherwise measures a filesystem 4096 bytes smaller than the one the
# control plane approved against.
SHARED_DATA_ROOT="$TMP/cache-mount/var/platinum/cache-l2"
ALLOW_SHARED_FILESYSTEM=1
DATA_ROOT="$SHARED_DATA_ROOT"
mkdir -p "$DATA_ROOT"
CAPACITY_BYTES=630000000
if ! (
  export PT_TEST_FS_SIZE=1000000000 PT_TEST_FS_AVAIL=$((900000000 - 4096)) PT_TEST_DU_BYTES=4096
  export PT_TEST_NOT_MOUNTPOINT="$DATA_ROOT"
  validate_data_root
) >/dev/null 2>&1; then
  echo 'a shared budget at exactly the approved ceiling was stranded by the data root itself' >&2
  exit 1
fi
CAPACITY_BYTES=630000001
if (
  export PT_TEST_FS_SIZE=1000000000 PT_TEST_FS_AVAIL=$((900000000 - 4096)) PT_TEST_DU_BYTES=4096
  export PT_TEST_NOT_MOUNTPOINT="$DATA_ROOT"
  validate_data_root
) >/dev/null 2>&1; then
  echo 'a shared budget one byte above the approved ceiling was accepted' >&2
  exit 1
fi
ALLOW_SHARED_FILESYSTEM=0
DATA_ROOT="$TMP/cache-mount"
rm -rf "$TMP/cache-mount/var"

# ── the marker: a filesystem naming the cache node that owns it ────────────
# The file is not evidence of who wrote it — root wrote it, and root could
# write anything. Its value is that it LIVES ON THE FILESYSTEM: it travels with
# that filesystem through any mount topology, and it is absent from the bare
# mountpoint directory an unassembled array leaves behind. That is what turns
# "did my array come back at this path?" into a question answered by looking
# after the boot rather than predicted before it.
MARKER_MOUNT="$TMP/marker-mount"
mkdir -p "$MARKER_MOUNT"
[ "$(storage_marker_path "$MARKER_MOUNT")" = "$MARKER_MOUNT/.platinum-cache-node" ] || {
  echo 'the marker is not at the root of the claimed filesystem' >&2; exit 1; }
# A filesystem that carries no marker says nothing, and reading it is not an
# error the caller has to have anticipated.
if read_storage_marker "$MARKER_MOUNT" >/dev/null 2>&1; then
  echo 'an unmarked filesystem produced a marker value' >&2; exit 1
fi

write_storage_marker "$MARKER_MOUNT" unenrolled
[ "$(read_storage_marker "$MARKER_MOUNT")" = unenrolled ] || {
  echo 'the marker written before enrollment did not read back' >&2; exit 1; }
# 0644, not 0600: the agent runs as the unprivileged platinum-cache user with
# an empty CapabilityBoundingSet, so a 0600 root-owned marker is one it cannot
# open at all — its post-boot check would then refuse forever, on every node.
marker_mode="$(python3 -c 'import os,stat,sys; print(stat.S_IMODE(os.stat(sys.argv[1]).st_mode))' \
  "$MARKER_MOUNT/.platinum-cache-node")"
[ "$marker_mode" = 420 ] || { echo "the marker is not 0644 (got $marker_mode)" >&2; exit 1; }
# Registration hands back the node id, and the marker is restamped with it so
# the agent has something to compare its own id against.
write_storage_marker "$MARKER_MOUNT" cache_12345678
[ "$(read_storage_marker "$MARKER_MOUNT")" = cache_12345678 ] || {
  echo 'the marker was not restamped with the node id' >&2; exit 1; }

# A symlink cannot answer for a filesystem it does not live on: O_NOFOLLOW is
# what stops a link to a marker that really does say the right thing, planted
# on a filesystem that carries none.
mkdir -p "$TMP/marker-decoy" "$TMP/marker-symlinked"
printf 'cache_12345678\n' > "$TMP/marker-decoy/.platinum-cache-node"
chmod 644 "$TMP/marker-decoy/.platinum-cache-node"
ln -s "$TMP/marker-decoy/.platinum-cache-node" "$TMP/marker-symlinked/.platinum-cache-node"
if read_storage_marker "$TMP/marker-symlinked" >/dev/null 2>&1; then
  echo 'a symlinked marker was accepted' >&2; exit 1
fi
# A group- or world-WRITABLE marker is not one this installer wrote.
chmod 666 "$MARKER_MOUNT/.platinum-cache-node"
if read_storage_marker "$MARKER_MOUNT" >/dev/null 2>&1; then
  echo 'a world-writable marker was accepted' >&2; exit 1
fi
chmod 644 "$MARKER_MOUNT/.platinum-cache-node"
# A directory at the marker path is not a marker either.
rm -rf "$TMP/marker-dir"; mkdir -p "$TMP/marker-dir/.platinum-cache-node"
if read_storage_marker "$TMP/marker-dir" >/dev/null 2>&1; then
  echo 'a directory at the marker path was accepted' >&2; exit 1
fi

# The agent re-proves the claim at startup and on every heartbeat, and this is
# how it learns which filesystem to re-prove. A shared-directory node never
# made the claim, so the check is not armed for it at all — which is what keeps
# shared mode byte-identical to what it has always been.
DATA_ROOT="$TMP/cache-mount"
INDEX_MEMORY_BYTES=1 MAX_INDEX_ENTRIES=1 GO_MEMORY_LIMIT_BYTES=1 CAPACITY_BYTES=800000000
STORAGE_GUARD_MOUNT=''
write_env_file "$TMP/shared.env" cache_12345678 fr-par
if grep -q 'PT_CACHE_STORAGE_GUARD_MOUNT' "$TMP/shared.env"; then
  echo 'a shared-directory node armed the post-boot storage guard' >&2
  exit 1
fi
STORAGE_GUARD_MOUNT="$TMP/cache-mount"
write_env_file "$TMP/device.env" cache_12345678 fr-par
grep -Fqx "PT_CACHE_STORAGE_GUARD_MOUNT=$TMP/cache-mount" "$TMP/device.env" || {
  echo 'a device node did not tell the agent which filesystem to re-prove' >&2
  exit 1
}
STORAGE_GUARD_MOUNT=''

# Shared-directory mode must be what it always was. The env file a shared node
# gets is asserted key-for-key against the pre-md set, so a field added for
# device mode cannot quietly appear on a node that never claimed a filesystem.
python3 - "$TMP/shared.env" <<'PY'
import sys
expected = [
    'PT_CACHE_LISTEN', 'PT_CACHE_DATA_ROOT', 'PT_CACHE_ROOT', 'PT_CACHE_CAPACITY_BYTES',
    'PT_CACHE_CONTROL_PLANE_URL', 'PT_CACHE_NODE_ID', 'PT_CACHE_CONTROL_PLANE_API_KEY_FILE',
    'PT_CACHE_GRANT_PUBLIC_KEYRING_FILE', 'PT_CACHE_REGION', 'PT_CACHE_METRICS_LISTEN',
    'PT_CACHE_MAX_OBJECT_BYTES', 'PT_CACHE_INDEX_MEMORY_BYTES', 'PT_CACHE_MAX_INDEX_ENTRIES',
    'GOMEMLIMIT', 'PT_CACHE_HIGH_WATERMARK', 'PT_CACHE_LOW_WATERMARK',
    'PT_CACHE_MAX_CONCURRENT_DATA_REQUESTS', 'PT_CACHE_MAX_CONCURRENT_GETS',
    'PT_CACHE_MAX_CONCURRENT_PUTS',
]
with open(sys.argv[1], encoding='utf-8') as f:
    keys = [line.split('=', 1)[0] for line in f.read().splitlines()
            if line and not line.startswith('#')]
assert keys == expected, f'shared-mode env drifted: {keys}'
PY

grep -Fq 'ProtectSystem=strict' "$ROOT/infra/systemd/platinum-cache-agent.service"
grep -Fq 'StateDirectory=platinum-cache-agent' "$ROOT/infra/systemd/platinum-cache-agent.service"
grep -Fq 'StateDirectoryMode=0700' "$ROOT/infra/systemd/platinum-cache-agent.service"
grep -Fq 'EnvironmentFile=/etc/platinum/cache-agent.env' "$ROOT/infra/systemd/platinum-cache-agent.service"
grep -Fq 'User=platinum-cache' "$ROOT/infra/systemd/platinum-cache-agent.service"
grep -Fq 'OnFailure=platinum-cache-agent-alert.service' "$ROOT/infra/systemd/platinum-cache-agent.service"
grep -Fq 'StartLimitBurst=10' "$ROOT/infra/systemd/platinum-cache-agent.service"
grep -Fq 'ExecStart=/bin/sh /usr/local/libexec/platinum-onfailure-alert platinum-cache-agent' "$ROOT/infra/systemd/platinum-cache-agent-alert.service"
grep -Fq 'PT_CACHE_CONTROL_PLANE_API_KEY_FILE=/etc/platinum/cache-node-api-key' "$ROOT/infra/cache-agent.env.example"
grep -Fq 'PT_CACHE_GRANT_PUBLIC_KEYRING_FILE=/var/lib/platinum-cache-agent/cache-grant-public-keys.json' "$ROOT/infra/cache-agent.env.example"
grep -Fq 'PT_CACHE_TLS_CERT_FILE=/etc/platinum/cache-data-plane-cert.pem' "$ROOT/infra/cache-agent.env.example"
grep -Fq 'PT_CACHE_METRICS_LISTEN=127.0.0.1:9092' "$ROOT/infra/cache-agent.env.example"
grep -Fq 'install -m 0600 -o platinum-cache -g platinum-cache "$node_key_temp" "$NODE_KEY_DEST"' "$SCRIPT"
grep -Fq 'install -m 0600 -o platinum-cache -g platinum-cache "$grant_keyring_temp" "$GRANT_KEYRING_DEST"' "$SCRIPT"
grep -Fq 'ReadWritePaths=$DATA_ROOT' "$SCRIPT"
grep -Fq 'ConditionPathIsMountPoint=$DATA_ROOT' "$SCRIPT"
grep -Fq 'MemoryMax=$PROCESS_MEMORY_MAX_BYTES' "$SCRIPT"
grep -Fq 'runuser -u platinum-cache -- test -x "$DATA_ROOT"' "$SCRIPT"
grep -Fq 'runuser -u platinum-cache -- test -w "$DATA_ROOT/chunks"' "$SCRIPT"
preflight_line="$(grep -nF 'runuser -u platinum-cache -- test -x "$DATA_ROOT"' "$SCRIPT" | head -1 | cut -d: -f1)"
register_line="$(grep -nF 'register_node "$token_temp"' "$SCRIPT" | tail -1 | cut -d: -f1)"
if [ "$preflight_line" -ge "$register_line" ]; then
  echo 'service-user data-root preflight must run before token-consuming registration' >&2
  exit 1
fi

if grep -Eq 'PT_CACHE_(BEARER_)?TOKEN=' "$ROOT/infra/cache-agent.env.example"; then
  echo 'env example contains an inline bearer token' >&2
  exit 1
fi
if grep -Eq '^[[:space:]]*PT_CACHE_BEARER_TOKEN_FILE=' "$ROOT/infra/cache-agent.env.example"; then
  echo 'supervised env example enables a static bearer' >&2
  exit 1
fi
if grep -Eq 'ExecStart=.*(token|secret)' "$ROOT/infra/systemd/platinum-cache-agent.service"; then
  echo 'systemd command line carries token material' >&2
  exit 1
fi
if grep -Eq -- '--(token|secret)(=| )' "$SCRIPT"; then
  echo 'installer exposes a token-value command-line argument' >&2
  exit 1
fi

printf 'install-cache-node: pass\n'
