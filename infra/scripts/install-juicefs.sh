#!/usr/bin/env bash
# Install the one approved JuiceFS CE client used by Platinum Development.
# Kept separate so a fresh host and an existing-host roll share the exact same
# immutable artifact and checksum verification.
set -euo pipefail
# Existing-host rolls invoke this root-only helper directly; a fresh installer
# passes the same variables in its process environment. Never make the binary
# installation an implicit staging/production side effect.
if [ -z "${PT_JUICEFS_VOLUMES_ENABLED:-}" ] && [ -r /etc/platinum/juicefs.env ]; then
  # This carrier also contains object-store credentials. It is an
  # EnvironmentFile, not shell source: never `.` it here, even as root. Read
  # only the two literal installer gate values and leave every credential as
  # inert text (including `$()`, backticks, spaces, and shell metacharacters).
  carrier_value() {
    key=$1
    awk -v key="$key" '
      index($0, key "=") == 1 {
        if (seen++) exit 3
        value = substr($0, length(key) + 2)
      }
      END { if (seen != 1) exit 2; print value }
    ' /etc/platinum/juicefs.env
  }
  PT_JUICEFS_VOLUMES_ENABLED=$(carrier_value PT_JUICEFS_VOLUMES_ENABLED) || {
    echo 'JuiceFS installer carrier enabled gate is invalid' >&2; exit 2;
  }
  PT_JUICEFS_ENVIRONMENT=$(carrier_value PT_JUICEFS_ENVIRONMENT) || {
    echo 'JuiceFS installer carrier environment gate is invalid' >&2; exit 2;
  }
fi
[ "${PT_JUICEFS_VOLUMES_ENABLED:-0}" = 1 ] && [ "${PT_JUICEFS_ENVIRONMENT:-}" = development ] \
  || { echo 'JuiceFS installer is Development-only and requires an enabled carrier' >&2; exit 2; }
version=1.4.1
arch=$(dpkg --print-architecture)
case "$arch" in
  amd64)
    archive_checksum=01ee09a21a9351a465e09906f113845e1c6a19bea70f530e5e2b2125b2dd3b82
    binary_checksum=1e111b642668992e04d62377e218a24e263f76af12370facb9097353e5b8d208
    ;;
  arm64)
    archive_checksum=1015ade83a7a93180a29f6c93ee5780a3eda52522331934ef2ef0cc0921995fd
    binary_checksum=1422869d1385c7c18b55c9a6b5a1c250e8c71f48c8dd5971425bf6fe2055890c
    ;;
  *) echo "unsupported JuiceFS architecture" >&2; exit 1 ;;
esac
# The fast path still uses a cryptographic pin, not a self-reported version.
# It avoids downloading on every existing-host roll while rejecting a replaced
# same-version executable before it can service a mount/bootstrap command.
if [ -x /usr/local/bin/juicefs ]; then
  installed_checksum=$(sha256sum /usr/local/bin/juicefs | awk '{print $1}')
  if [ "$installed_checksum" = "$binary_checksum" ]; then
    # Same case-insensitive, boundary-anchored match as the post-install check
    # below. The `-F "JuiceFS version"` form rejected the genuine pinned
    # artifact — which prints `juicefs version 1.4.1+2026-07-30.0b90c7d` — so
    # this fast path failed on exactly the hosts it exists to make fast: every
    # host that already had the correct, checksum-verified binary.
    /usr/local/bin/juicefs version 2>/dev/null | grep -Eqi "^juicefs version ${version//./\\.}([^0-9]|$)" || { echo 'JuiceFS verified binary reported an unexpected version' >&2; exit 1; }
    exit 0
  fi
fi
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
archive="$tmp/juicefs.tgz"
curl -fsSLo "$archive" --retry 3 --retry-all-errors --connect-timeout 10 --max-time 300 \
  "https://github.com/juicedata/juicefs/releases/download/v${version}/juicefs-${version}-linux-${arch}.tar.gz"
printf '%s  %s\n' "$archive_checksum" "$archive" | sha256sum -c -
tar -xzf "$archive" -C "$tmp"
# The immutable archive checksum authenticates every extracted byte. Derive a
# second, exact per-architecture executable digest from that verified archive
# before considering an already-installed client. Never trust `juicefs
# version`: a same-version trojan used to skip installation solely by printing
# 1.4.1. Tar must expose exactly a regular executable at the expected name;
# symlinks and surprising layouts fail closed.
[ -f "$tmp/juicefs" ] && [ ! -L "$tmp/juicefs" ] || { echo 'JuiceFS archive has no regular client binary' >&2; exit 1; }
extracted_checksum=$(sha256sum "$tmp/juicefs" | awk '{print $1}')
[ "$extracted_checksum" = "$binary_checksum" ] || { echo 'JuiceFS extracted binary checksum verification failed' >&2; exit 1; }
install -o root -g root -m 0755 "$tmp/juicefs" /usr/local/bin/juicefs
installed_checksum=$(sha256sum /usr/local/bin/juicefs | awk '{print $1}')
[ "$installed_checksum" = "$binary_checksum" ] || { echo 'JuiceFS installed binary checksum verification failed' >&2; exit 1; }
# The real CE binary prints `juicefs version 1.4.1+2026-07-30.0b90c7d` — all
# lowercase, with a build suffix. A `-F` match on "JuiceFS version 1.4.1"
# therefore failed on the genuine pinned artifact and exited 1 after a
# successful, fully checksum-verified install, aborting the host roll. Match
# case-insensitively, and anchor the boundary so 1.4.1 cannot match 1.4.10.
/usr/local/bin/juicefs version 2>/dev/null | grep -Eqi "^juicefs version ${version//./\\.}([^0-9]|$)" || { echo 'JuiceFS version verification failed' >&2; exit 1; }
