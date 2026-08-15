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
exit 0
SH
cat > "$TMP/bin/findmnt" <<'SH'
#!/usr/bin/env bash
printf '/dev/fake-cache ext4 rw,relatime\n'
SH
cat > "$TMP/bin/df" <<'SH'
#!/usr/bin/env bash
printf 'Size Avail\n1000000000 900000000\n'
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

printf '%s\n' 'test certificate input' > "$TMP/server-cert.pem"
printf '%s\n' 'test private key input' > "$TMP/server-key.pem"
chmod 600 "$TMP/server-key.pem"
"$SCRIPT" --dry-run --capacity-bytes 1 \
  "${COMMON[@]/127.0.0.1:8082/10.0.0.12:8082}" \
  --tls-cert-file "$TMP/server-cert.pem" --tls-key-file "$TMP/server-key.pem" >/dev/null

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
preflight_line="$(grep -nF 'runuser -u platinum-cache -- test -x "$DATA_ROOT"' "$SCRIPT" | cut -d: -f1)"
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
