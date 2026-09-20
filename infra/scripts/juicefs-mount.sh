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
# Optional per-host read-through: send this mount's object traffic at a storage
# node instead of straight at the provider. The node is an S3 endpoint in front
# of the SAME bucket, so PT_JUICEFS_S3_BUCKET keeps naming the real bucket and
# the path-style key the node sees is /<bucket>/<filesystem-name>/chunks/...
#
# BLAST RADIUS. `--bucket` is not a read hint: EVERY object request of this
# mount goes through the node — GET, PUT, DELETE and listings alike. A node that
# is down is a mount that retries and then returns EIO on reads AND writes.
# It is also fixed at mount time, so reverting means blanking these keys and
# REMOUNTING, which tears the FUSE mount out from under every attached volume
# on this host. That is why it is static host configuration and not anything
# the control plane can hot-swap.
#
# The credentials are the NODE's local SigV4 identity, never the provider's:
# the node re-signs with its own upstream key, and handing it the provider pair
# would mean every compute host holds the bucket key. SSL_CERT_FILE points the
# Go client at the node's self-signed leaf; it is scoped to this process, so it
# cannot widen trust for anything else on the host.
read_via_args=''
if [ -n "${PT_JUICEFS_S3_READ_VIA:-}" ]; then
  # Re-asserted here as well as in apply-host-juicefs-env.sh because
  # /etc/platinum/juicefs.env can be hand-edited on a box. A plaintext endpoint
  # would make the certificate pin below meaningless, and a non-tailnet address
  # is one this mount has no business dialling.
  [[ "$PT_JUICEFS_S3_READ_VIA" =~ ^https://100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]+\.[0-9]+:[0-9]{4,5}$ ]] \
    || { echo 'PT_JUICEFS_S3_READ_VIA must be an https tailnet (100.64.0.0/10) host:port' >&2; exit 2; }
  export ACCESS_KEY="${PT_JUICEFS_S3_READ_VIA_ACCESS_KEY:?}"
  export SECRET_KEY="${PT_JUICEFS_S3_READ_VIA_SECRET_KEY:?}"
  export SSL_CERT_FILE="${PT_JUICEFS_S3_READ_VIA_CA_FILE:?}"
  [ -f "$SSL_CERT_FILE" ] && [ ! -L "$SSL_CERT_FILE" ] || { echo 'PT_JUICEFS_S3_READ_VIA_CA_FILE must be a regular file' >&2; exit 2; }
  # --check-storage fails the mount immediately when the node cannot be reached
  # or cannot answer for the bucket, rather than leaving a mounted filesystem
  # that EIOs on its first read.
  read_via_args="--bucket $PT_JUICEFS_S3_READ_VIA/${PT_JUICEFS_S3_BUCKET:?} --check-storage"
else
  export ACCESS_KEY="${PT_JUICEFS_S3_ACCESS_KEY:?}"
  export SECRET_KEY="${PT_JUICEFS_S3_SECRET_KEY:?}"
fi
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
  $control_socket $read_via_args \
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
