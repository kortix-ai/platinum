#!/usr/bin/env bash
set -euo pipefail
: "${PT_JUICEFS_VOLUMES_ENABLED:=0}"
[ "$PT_JUICEFS_VOLUMES_ENABLED" = 1 ] || exit 0
: "${PT_JUICEFS_META_URL:?}"
: "${PT_JUICEFS_META_PASSWORD_FILE:?}"
: "${PT_JUICEFS_META_TLS_CA_SHA256:?}"
: "${PT_JUICEFS_MOUNT_ROOT:?}"
: "${PT_JUICEFS_CACHE_DIR:?}"
: "${PT_JUICEFS_CACHE_SIZE_MIB:?}"
: "${PT_JUICEFS_FREE_SPACE_RATIO:?}"
: "${PT_JUICEFS_LOG_DIR:?}"
test "$(stat -c '%a' "$PT_JUICEFS_META_PASSWORD_FILE")" = 600
[ -f /etc/platinum/juicefs-meta-ca.pem ] && [ ! -L /etc/platinum/juicefs-meta-ca.pem ] || exit 2
test "$(stat -c '%a' /etc/platinum/juicefs-meta-ca.pem)" = 600
[ "$(sha256sum /etc/platinum/juicefs-meta-ca.pem | awk '{print $1}')" = "$PT_JUICEFS_META_TLS_CA_SHA256" ] || { echo 'JuiceFS metadata CA file mismatches carrier identity' >&2; exit 2; }
install -d -m 0700 -o root -g root "$PT_JUICEFS_MOUNT_ROOT" "$PT_JUICEFS_CACHE_DIR" "$PT_JUICEFS_LOG_DIR"
# The control socket is intentionally host-private and never lives in the
# JuiceFS tree.  Its durable marker is a crash fence, so /run cleanup cannot
# silently reopen a client after a host reboot.
install -d -m 0700 -o root -g root /run/platinum/juicefs /var/lib/platinum/juicefs
export ACCESS_KEY="${PT_JUICEFS_S3_ACCESS_KEY:?}"
export SECRET_KEY="${PT_JUICEFS_S3_SECRET_KEY:?}"
export AWS_REGION="${PT_JUICEFS_S3_REGION:?}"
export AWS_DEFAULT_REGION="$AWS_REGION"
# Keep mount output in a root-only rotating file. JuiceFS may print its raw
# metadata address on an error, so output passes through the root-only stream
# redactor. Preserve the actual client exit status; never hide a failed mount.
control_socket=''
if capabilities=$(/usr/local/bin/juicefs platinum-control --capabilities 2>/dev/null); then
  if printf '%s' "$capabilities" | python3 -c 'import json,sys; c=json.load(sys.stdin, object_pairs_hook=lambda p: (_ for _ in ()).throw(ValueError()) if len({k for k,v in p}) != len(p) else dict(p)); assert type(c.get("protocolVersion")) is int and c["protocolVersion"] == 1 and c.get("runtimeAbi") == "platinum-juicefs-control-v1" and c.get("sourceCommit") == "0b90c7db5a929ae6adc5faad948d108efd2c99f9"' 2>/dev/null; then
    control_socket='--platinum-control-socket /run/platinum/juicefs/control.sock'
  else
    echo 'JuiceFS checkpoint runtime capabilities are invalid' >&2
    exit 2
  fi
elif [ -e /var/lib/platinum/juicefs/control.state.json ] || [ -L /var/lib/platinum/juicefs/control.state.json ]; then
  # CE cannot reload this runtime's crash fence. Do not reopen a sealed client
  # when a preserve roll synced this helper before an explicit configure roll.
  echo 'JuiceFS checkpoint runtime is unavailable while a durable control fence exists' >&2
  exit 2
fi
set +e
# A one-second client heartbeat is the deliberately small Development
# quota-refresh bound for cross-host writers. It limits, but does not erase,
# CE's documented transient multi-client quota overshoot window.
/opt/platinum/infra/scripts/juicefs-with-meta-password.sh /usr/local/bin/juicefs mount --no-agent \
  $control_socket \
  --cache-dir "$PT_JUICEFS_CACHE_DIR" --cache-mode 0600 --cache-size "$PT_JUICEFS_CACHE_SIZE_MIB" \
  --heartbeat 1 \
  --free-space-ratio "$PT_JUICEFS_FREE_SPACE_RATIO" --attr-cache 1 --entry-cache 1 --dir-entry-cache 1 --open-cache 0 \
  --metrics 127.0.0.1:9567 "$PT_JUICEFS_META_URL" "$PT_JUICEFS_MOUNT_ROOT" 2>&1 \
  | /opt/platinum/infra/scripts/juicefs-safe-log.sh >>"$PT_JUICEFS_LOG_DIR/mount.log"
statuses=("${PIPESTATUS[@]}")
set -e
if [ "${statuses[1]:-1}" -ne 0 ]; then
  # Do not echo redactor output or environment values. A failed redactor makes
  # the mount unhealthy even if the client process happened to stay alive.
  exit 1
fi
exit "${statuses[0]}"
