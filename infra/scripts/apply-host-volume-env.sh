#!/usr/bin/env bash
# Validate and atomically merge the dedicated Shared Volume S3 carrier into a
# host-agent EnvironmentFile. Values are intentionally never printed.
set -euo pipefail

VALIDATE_ONLY=0
if [ "${1:-}" = "--validate" ]; then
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
case "$volume_bucket" in *[!A-Za-z0-9._-]*|'') die "PT_VOLUME_S3_BUCKET is invalid";; esac
case "/$volume_prefix/" in
  *'//'*) die "PT_VOLUME_S3_PREFIX must not contain an empty segment" ;;
  *'/./'*|*'/../'*) die "PT_VOLUME_S3_PREFIX must not contain traversal" ;;
esac
case "$volume_prefix" in /*|*/|*\\*|*%*|'') die "PT_VOLUME_S3_PREFIX must be a nonempty canonical subpath";; esac

if [ "$VALIDATE_ONLY" = 1 ]; then
  echo "apply-host-volume-env: validated six keys (values redacted)"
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
