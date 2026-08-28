#!/usr/bin/env bash
# Validate and atomically merge the dedicated Shared Volume S3 carrier into a
# host-agent EnvironmentFile. Values are intentionally never printed.
set -euo pipefail

VALIDATE_ONLY=0
PRINT_FINGERPRINT=0
if [ "${1:-}" = "--fingerprint" ]; then
  PRINT_FINGERPRINT=1
  SOURCE="${2:?usage: apply-host-volume-env.sh --fingerprint <carrier>}"
  TARGET=""
elif [ "${1:-}" = "--validate" ]; then
  VALIDATE_ONLY=1
  SOURCE="${2:?usage: apply-host-volume-env.sh --validate <carrier>}"
  TARGET=""
else
  SOURCE="${1:?usage: apply-host-volume-env.sh <carrier> [host-env]}"
  TARGET="${2:-/etc/platinum/host.env}"
fi
KEYS=(
  PT_VOLUME_S3_ENDPOINT
  PT_VOLUME_S3_REGION
  PT_VOLUME_S3_BUCKET
  PT_VOLUME_S3_PREFIX
  PT_VOLUME_S3_ACCESS_KEY
  PT_VOLUME_S3_SECRET_KEY
)

die() { echo "apply-host-volume-env: $*" >&2; exit 1; }
[ -f "$SOURCE" ] && [ ! -L "$SOURCE" ] || die "carrier must be a regular, non-symlink file"
[ "$(wc -c < "$SOURCE" | tr -d ' ')" -le 65536 ] || die "carrier is unexpectedly large"
source_mode="$(stat -c '%a' "$SOURCE" 2>/dev/null || stat -f '%Lp' "$SOURCE")"
[ "$source_mode" = 600 ] || die "carrier must be mode 0600"

if LC_ALL=C grep -q $'\r' "$SOURCE"; then die "carrier contains a carriage return"; fi
for key in "${KEYS[@]}"; do
  count="$(grep -c "^${key}=" "$SOURCE" || true)"
  [ "$count" -eq 1 ] || die "$key must occur exactly once"
  grep -q "^${key}=." "$SOURCE" || die "$key must not be empty"
done
line_count="$(grep -c . "$SOURCE" || true)"
[ "$line_count" -eq "${#KEYS[@]}" ] || die "carrier must contain exactly the six approved keys"
if grep -Ev '^(PT_VOLUME_S3_ENDPOINT|PT_VOLUME_S3_REGION|PT_VOLUME_S3_BUCKET|PT_VOLUME_S3_PREFIX|PT_VOLUME_S3_ACCESS_KEY|PT_VOLUME_S3_SECRET_KEY)=.+' "$SOURCE" >/dev/null; then
  die "carrier contains an unknown or malformed line"
fi

value_of() { sed -n "s/^$1=//p" "$2"; }
volume_bucket="$(value_of PT_VOLUME_S3_BUCKET "$SOURCE")"
volume_prefix="$(value_of PT_VOLUME_S3_PREFIX "$SOURCE")"
valid_bucket_name() {
  local name="$1"
  [ "${#name}" -ge 3 ] && [ "${#name}" -le 63 ] || return 1
  [[ "$name" =~ ^[a-z0-9][a-z0-9.-]*[a-z0-9]$ ]] || return 1
  case "$name" in *..*) return 1 ;; esac
  [[ ! "$name" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]
}
valid_bucket_name "$volume_bucket" || die "PT_VOLUME_S3_BUCKET is invalid"
case "/$volume_prefix/" in
  *'//'*) die "PT_VOLUME_S3_PREFIX must not contain an empty segment" ;;
  *'/./'*|*'/../'*) die "PT_VOLUME_S3_PREFIX must not contain traversal" ;;
esac
case "$volume_prefix" in /*|*/|*\\*|*%*|'') die "PT_VOLUME_S3_PREFIX must be a nonempty canonical subpath";; esac

if [ "$VALIDATE_ONLY" = 1 ]; then
  echo "apply-host-volume-env: validated six keys (values redacted)"
  exit 0
fi
if [ "$PRINT_FINGERPRINT" = 1 ]; then
  # Same non-secret, length-framed SHA-256 algorithm as the control plane and
  # host agent. Credentials intentionally never enter this calculation or its
  # output. URL normalization is deliberately performed by Python's stdlib so
  # CI does not depend on a third-party package just to gate a host rollout.
  endpoint="$(value_of PT_VOLUME_S3_ENDPOINT "$SOURCE")"
  region="$(value_of PT_VOLUME_S3_REGION "$SOURCE")"
  # Feed the non-secret coordinates over stdin rather than process arguments:
  # this helper runs on a shared CI runner where argv is more easily observed.
  # The carrier's one-key-per-line validation above excludes embedded newlines.
  printf '%s\n%s\n%s\n%s\n' "$endpoint" "$region" "$volume_bucket" "$volume_prefix" | python3 -c '
import hashlib
import sys
from urllib.parse import urlparse

endpoint, region, bucket, prefix = sys.stdin.read().splitlines()
raw = endpoint.strip()
if "://" not in raw:
    raw = "https://" + raw
u = urlparse(raw)
if u.scheme.lower() not in ("http", "https") or not u.hostname or u.username or u.password or u.query or u.fragment:
    raise SystemExit("invalid Shared Volume endpoint")
scheme = u.scheme.lower()
host = u.hostname.lower()
port = u.port
if (scheme == "https" and port == 443) or (scheme == "http" and port == 80):
    port = None
if ":" in host:
    host = "[" + host + "]"
if port is not None:
    host += ":" + str(port)
path = (u.path + ((";" + u.params) if u.params else "")).rstrip("/")
canonical = scheme + "://" + host + path
fields = [canonical, region.strip(), bucket.strip(), prefix.strip("/")]
if any(not f or "\x00" in f for f in fields):
    raise SystemExit("invalid Shared Volume coordinate")
payload = "|".join(f"{len(f.encode()):d}:{f}" for f in fields).encode()
print(hashlib.sha256(payload).hexdigest())
'
  exit 0
fi
[ -f "$TARGET" ] && [ ! -L "$TARGET" ] || die "target must be a regular, non-symlink file"

# Match the host-agent's fail-closed CAS namespace check before restarting it.
cas_bucket="$(value_of PT_S3_BUCKET "$TARGET" | tail -1)"
cas_prefix="$(value_of PT_S3_PREFIX "$TARGET" | tail -1)"
cas_prefix="${cas_prefix#/}"; cas_prefix="${cas_prefix%/}"
if [ -n "$cas_bucket" ] && [ "$cas_bucket" = "$volume_bucket" ]; then
  case "$volume_prefix:$cas_prefix" in
    "$cas_prefix:$cas_prefix"|"$cas_prefix"/*:"$cas_prefix"|"$volume_prefix":"$volume_prefix"/*|*:"")
      die "Shared Volume prefix overlaps the CAS namespace in the same bucket" ;;
  esac
fi

target_dir="$(dirname "$TARGET")"
tmp="$(mktemp "$target_dir/.host.env.shared-volume.XXXXXX")"
cleanup() { rm -f "$tmp"; }
trap cleanup EXIT
umask 077
awk -F= '
  BEGIN {
    drop["PT_VOLUME_S3_ENDPOINT"]=1; drop["PT_VOLUME_S3_REGION"]=1;
    drop["PT_VOLUME_S3_BUCKET"]=1; drop["PT_VOLUME_S3_PREFIX"]=1;
    drop["PT_VOLUME_S3_ACCESS_KEY"]=1; drop["PT_VOLUME_S3_SECRET_KEY"]=1;
  }
  $0 == "# Shared Volume object storage — managed by the canonical host rollout." { next }
  $1 in drop { next }
  /^[[:space:]]*$/ { blanks++; next }
  { while (blanks-- > 0) print ""; blanks=0; print }
' "$TARGET" > "$tmp"
{
  echo
  echo "# Shared Volume object storage — managed by the canonical host rollout."
  cat "$SOURCE"
} >> "$tmp"
chmod 0600 "$tmp"
mv -f "$tmp" "$TARGET"
trap - EXIT
echo "apply-host-volume-env: installed six keys atomically (values redacted)"
