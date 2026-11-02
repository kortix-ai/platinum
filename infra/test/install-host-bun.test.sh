#!/usr/bin/env bash

set -euo pipefail

repo_root="$(cd "$(dirname "$0")/../.." && pwd)"
test_root="$(mktemp -d)"
trap 'rm -rf "$test_root"' EXIT

mkdir -p "$test_root/bin" "$test_root/install"
printf '0\n' > "$test_root/curl-count"

# curl records the URL it was asked for inside the "archive"; unzip unpacks the
# package directory that URL names, so a wrong package/dir pairing fails.
cat > "$test_root/bin/curl" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
count_file="${PT_TEST_CURL_COUNT:?}"
count="$(cat "$count_file")"
printf '%s\n' "$((count + 1))" > "$count_file"
output=''
url=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) output="$2"; shift 2 ;;
    http*) url="$1"; shift ;;
    *) shift ;;
  esac
done
printf '%s\n' "$url" > "$output"
printf '%s\n' "$url" > "${PT_TEST_LAST_URL:?}"
STUB

cat > "$test_root/bin/unzip" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
destination=''
archive=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    -d) destination="$2"; shift 2 ;;
    -q) shift ;;
    *) archive="$1"; shift ;;
  esac
done
package="$(basename "$(cat "$archive")" .zip)"
mkdir -p "$destination/$package"
cat > "$destination/$package/bun" <<'BUN'
#!/usr/bin/env bash
printf '1.4.2\n'
BUN
chmod +x "$destination/$package/bun"
STUB

chmod +x "$test_root/bin/curl" "$test_root/bin/unzip"
printf 'flags\t\t: fpu sse4_2 avx avx2 bmi2\n' > "$test_root/cpuinfo-avx2"
printf 'flags\t\t: fpu sse4_2 avx\n' > "$test_root/cpuinfo-old"

export PATH="$test_root/bin:$PATH"
export PT_TEST_CURL_COUNT="$test_root/curl-count"
export PT_TEST_LAST_URL="$test_root/last-url"
export PT_HOST_BUN_BIN="$test_root/install/bun"
export PT_HOST_BUN_MARKER="$test_root/install/bun-marker"
export PT_HOST_ARCH=x86_64
export PT_HOST_CPUINFO="$test_root/cpuinfo-avx2"
# The stub "archive" is the URL followed by a newline, so its sha256 is known.
# install_bun <package> pins PT_HOST_BUN_SHA256 to the archive that package's
# URL yields; a call that downloads a different package fails the checksum.
stub_sha() { printf '%s\n' "https://github.com/oven-sh/bun/releases/download/bun-v1.4.2/$1.zip" | sha256sum | cut -c1-64; }
install_bun() {
  PT_HOST_BUN_SHA256="$(stub_sha "${1:-bun-linux-x64-baseline}")" \
    bash "$repo_root/infra/scripts/install-host-bun.sh" >/dev/null
}
curls() { cat "$PT_TEST_CURL_COUNT"; }

# Default: baseline, even on an AVX2 CPU; idempotent.
install_bun
test "$($PT_HOST_BUN_BIN --version)" = '1.4.2'
test "$(curls)" = '1'
grep -q '/bun-v1.4.2/bun-linux-x64-baseline.zip$' "$PT_TEST_LAST_URL"
test "$(cat "$PT_HOST_BUN_MARKER")" = '1.4.2 baseline'
install_bun
test "$(curls)" = '1'

# A marker from the baseline-only installer (version only) still counts as baseline.
printf '1.4.2\n' > "$PT_HOST_BUN_MARKER"
install_bun
test "$(curls)" = '1'

# auto on an AVX2 CPU switches to the regular build once, then is idempotent.
PT_HOST_BUN_BUILD=auto install_bun bun-linux-x64
test "$(curls)" = '2'
grep -q '/bun-v1.4.2/bun-linux-x64.zip$' "$PT_TEST_LAST_URL"
test "$(cat "$PT_HOST_BUN_MARKER")" = '1.4.2 x64'
PT_HOST_BUN_BUILD=auto install_bun bun-linux-x64
test "$(curls)" = '2'

# auto on a CPU without AVX2 falls back to baseline.
PT_HOST_BUN_BUILD=auto PT_HOST_CPUINFO="$test_root/cpuinfo-old" install_bun
test "$(curls)" = '3'
grep -q '/bun-linux-x64-baseline.zip$' "$PT_TEST_LAST_URL"
# An unreadable cpuinfo is treated as no AVX2.
PT_HOST_BUN_BUILD=auto PT_HOST_CPUINFO="$test_root/missing" install_bun
test "$(curls)" = '3'

# Explicit x64, and a bad build name is refused.
PT_HOST_BUN_BUILD=x64 PT_HOST_CPUINFO="$test_root/cpuinfo-old" install_bun bun-linux-x64
test "$(curls)" = '4'
grep -q '/bun-linux-x64.zip$' "$PT_TEST_LAST_URL"
if PT_HOST_BUN_BUILD=bogus install_bun 2>/dev/null; then echo 'bogus build accepted' >&2; exit 1; fi


# ── The download is checksum-verified before anything is unpacked (M6) ──────
# A mismatching archive is refused: nothing installed, marker untouched.
cp "$PT_HOST_BUN_BIN" "$test_root/bun-before"
cp "$PT_HOST_BUN_MARKER" "$test_root/marker-before"
before="$(curls)"
rm -f "$PT_HOST_BUN_MARKER"   # force a reinstall
if PT_HOST_BUN_SHA256=0000000000000000000000000000000000000000000000000000000000000000 \
    bash "$repo_root/infra/scripts/install-host-bun.sh" >/dev/null 2>"$test_root/err"; then
  echo 'a checksum mismatch was installed' >&2; exit 1
fi
grep -q 'sha256 mismatch' "$test_root/err"
test "$(curls)" = "$((before + 1))"
cmp -s "$PT_HOST_BUN_BIN" "$test_root/bun-before"
test ! -e "$PT_HOST_BUN_MARKER"
cp "$test_root/marker-before" "$PT_HOST_BUN_MARKER"

# Without an override the PINNED digest is the one enforced (the stub archive
# is not the real release, so the pin rejects it and names itself).
rm -f "$PT_HOST_BUN_MARKER"
if env -u PT_HOST_BUN_SHA256 bash "$repo_root/infra/scripts/install-host-bun.sh" >/dev/null 2>"$test_root/err"; then
  echo 'the stub archive passed the pinned digest' >&2; exit 1
fi
grep -q 'pinned c678040f14fe0440eb839d37cbd0ce4c051a32da72806ac97de6a6aab6bf728f' "$test_root/err"
cmp -s "$PT_HOST_BUN_BIN" "$test_root/bun-before"
cp "$test_root/marker-before" "$PT_HOST_BUN_MARKER"

# A version with no pin and no PT_HOST_BUN_SHA256 is refused BEFORE downloading.
before="$(curls)"
if env -u PT_HOST_BUN_SHA256 PT_HOST_BUN_VERSION=9.9.9 \
    bash "$repo_root/infra/scripts/install-host-bun.sh" >/dev/null 2>"$test_root/err"; then
  echo 'an unpinned version was installed' >&2; exit 1
fi
grep -q 'no pinned sha256' "$test_root/err"
test "$(curls)" = "$before"

# Every archive the default version can pick has a pin, so bumping the default
# without its digests fails here, not halfway through a host roll.
default_version="$(sed -n 's/^BUN_VERSION="\${PT_HOST_BUN_VERSION:-\([0-9.]*\)}"$/\1/p' "$repo_root/infra/scripts/install-host-bun.sh")"
test -n "$default_version"
for pkg in bun-linux-x64 bun-linux-x64-baseline; do
  grep -Eq "^[[:space:]]+\"$default_version $pkg\"\)[[:space:]]+echo [0-9a-f]{64} ;;" "$repo_root/infra/scripts/install-host-bun.sh" \
    || { echo "no sha256 pin for $pkg $default_version" >&2; exit 1; }
done
# Every Bun version a deploy path installs through this script is pinned too.
cp_version="$(sed -n 's/^PT_CP_BUN_VERSION="\${PT_CP_BUN_VERSION:-\([0-9.]*\)}"$/\1/p' "$repo_root/infra/deploy-bundle.sh")"
test -n "$cp_version"
for pkg in bun-linux-x64 bun-linux-x64-baseline; do
  grep -Eq "^[[:space:]]+\"$cp_version $pkg\"\)[[:space:]]+echo [0-9a-f]{64} ;;" "$repo_root/infra/scripts/install-host-bun.sh" \
    || { echo "deploy-bundle.sh installs Bun $cp_version but $pkg has no pin" >&2; exit 1; }
done

echo 'install-host-bun: pass'
