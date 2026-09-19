#!/usr/bin/env bash
# Write the CAS chunk codec selection into a host-agent EnvironmentFile.
#
# PT_CAS_COMPRESS decides whether NEW chunk uploads are wrapped in the v2 zstd
# envelope. Readers always handle both formats, so this is a producer-side
# rollout switch and never a data-format commitment.
#
# It exists as a script, rather than a line someone adds by hand, because of how
# the flag is parsed: hosts/host-agent/internal/cas/codec.go accepts exactly
# "zstd", "1", "true" or "on", and treats EVERYTHING else — including unset, and
# including plausible-looking spellings like "v2-zstd" — as raw. A typo does not
# fail, it silently keeps producers on v1 while the operator believes the
# rollout happened. That is the same shape of bug as an unset PT_L2_ISOLATION
# parsing as audit, and it is worth one script to make impossible.
#
# The May-2026 rollout set this through a hand-placed systemd drop-in that no
# installer wrote, so every host built afterwards silently came up raw. Keeping
# the value in host.env, written by the canonical rollout, is what stops it
# drifting back.
set -euo pipefail

MODE="${1:?usage: apply-host-cas-env.sh <zstd|raw> [host-env]}"
TARGET="${2:-/etc/platinum/host.env}"

die() { echo "apply-host-cas-env: $*" >&2; exit 1; }

# The operator vocabulary is deliberately two words. "zstd" is passed through
# verbatim because it is a token codec.go recognises; "raw" is passed through
# because it is not, which is exactly how the codec spells "off".
case "$MODE" in
  zstd) VALUE=zstd ;;
  raw)  VALUE=raw ;;
  v2-zstd|v2|zstd-v2)
    die "PT_CAS_COMPRESS does not recognise '$MODE' and would silently stay on raw; use 'zstd'" ;;
  v1-raw|v1|off|false|0)
    die "use 'raw' to disable; '$MODE' happens to work today only because it is unrecognised" ;;
  *) die "unknown codec mode '$MODE' (want: zstd, raw)" ;;
esac

[ -f "$TARGET" ] && [ ! -L "$TARGET" ] || die "target must be a regular, non-symlink file"

target_dir="$(dirname "$TARGET")"
tmp="$(mktemp "$target_dir/.host.env.cas.XXXXXX")"
cleanup() { rm -f "$tmp"; }
trap cleanup EXIT
umask 077

# Drop any previous managed block and any stray hand-set key, then re-add one.
# Collapsing runs of blank lines keeps repeated applies from growing the file.
awk '
  $0 == "# CAS chunk codec — managed by the canonical host rollout." { next }
  /^PT_CAS_COMPRESS=/ { next }
  /^[[:space:]]*$/ { blanks++; next }
  { while (blanks-- > 0) print ""; blanks=0; print }
' "$TARGET" > "$tmp"
{
  echo
  echo "# CAS chunk codec — managed by the canonical host rollout."
  echo "PT_CAS_COMPRESS=$VALUE"
} >> "$tmp"

# The file carries S3 and volume credentials; never loosen its mode.
existing_mode="$(stat -c '%a' "$TARGET" 2>/dev/null || echo 600)"
chmod "0${existing_mode#0}" "$tmp" 2>/dev/null || chmod 0600 "$tmp"
mv -f "$tmp" "$TARGET"
trap - EXIT

[ "$(sed -n 's/^PT_CAS_COMPRESS=//p' "$TARGET" | tail -1)" = "$VALUE" ] \
  || die "PT_CAS_COMPRESS did not land in $TARGET"
echo "apply-host-cas-env: PT_CAS_COMPRESS=$VALUE"
