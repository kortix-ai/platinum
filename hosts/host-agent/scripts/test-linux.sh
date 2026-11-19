#!/usr/bin/env bash
# Run the host-agent vol suites on a Linux box the way CI does (the
# go-volfs-trixie leg), against a real pt-volfs, plus the root-only jail tests.
#
#   hosts/host-agent/scripts/test-linux.sh            # everything
#   PT_VOLFS_TEST_HELPER=/path/to/pt-volfs ...        # use this helper, skip the build
#   PT_TEST_SKIP_JAIL=1 ...                           # skip the sudo jail run
#
# pt-volfs needs libext2fs >= 1.47.2 (ext2fs_set_dtime). The helper is, in order:
# $PT_VOLFS_TEST_HELPER, a native build when the installed libext2fs-dev is new
# enough, or a docker build (cmd/pt-volfs/build.sh). With none of those the
# suites that need it would only skip, so this stops and says why.
set -euo pipefail
cd "$(dirname "$0")/.."
work="$(mktemp -d "${TMPDIR:-/tmp}/pt-test-linux.XXXXXX")"
trap 'rm -rf "$work"' EXIT
GO="${GO:-$(command -v go || echo /usr/bin/go)}"

helper="${PT_VOLFS_TEST_HELPER:-}"
if [ -n "$helper" ] && [ ! -x "$helper" ]; then
  echo "PT_VOLFS_TEST_HELPER=$helper is not executable" >&2; exit 1
fi
if [ -z "$helper" ]; then
  helper="$work/pt-volfs"
  probe="$work/probe.c"
  printf '#include <ext2fs/ext2fs.h>\nint main(void){(void)ext2fs_set_dtime;return 0;}\n' > "$probe"
  if command -v cc >/dev/null && cc -o "$work/probe" "$probe" -l:libext2fs.a -l:libcom_err.a 2>/dev/null; then
    make -s -C cmd/pt-volfs OUT="$helper"
    echo "pt-volfs: built natively"
  elif command -v docker >/dev/null; then
    bash cmd/pt-volfs/build.sh "$helper"
    echo "pt-volfs: built in docker"
  else
    echo "no pt-volfs: libext2fs-dev here is older than 1.47.2 (no ext2fs_set_dtime) and docker is absent." >&2
    echo "Build it elsewhere (cmd/pt-volfs/build.sh) and set PT_VOLFS_TEST_HELPER=<path>." >&2
    exit 1
  fi
fi
case "$helper" in /*) ;; *) helper="$PWD/$helper" ;; esac
command -v mke2fs >/dev/null || { echo "mke2fs (e2fsprogs) is required" >&2; exit 1; }

# pt-volfs refuses to serve as root, so CI runs the suites as nobody.
run_unpriv() {
  if [ "$(id -u)" = 0 ]; then
    chmod 755 "$work"; mkdir -p "$work/gocache"; chown 65534:65534 "$work/gocache"
    GOCACHE="$work/gocache" HOME="$work" setpriv --reuid=65534 --regid=65534 --clear-groups "$@"
  else
    "$@"
  fi
}
export PT_VOLFS_TEST_HELPER="$helper"
rc=0 # every suite runs; the exit code says whether any failed
"$GO" test -c -o "$work/host-agent.test" ./cmd/host-agent
chmod 755 "$work/host-agent.test"

echo "== vol packages (unprivileged, as CI) =="
run_unpriv "$GO" test -p 1 -count=1 -timeout 18m ./internal/volimg/ ./internal/volgw/ ./internal/volseq/ ./internal/vold/ || rc=1
echo "== cmd/host-agent (unprivileged, delta rig with real pt-volfs) =="
( cd cmd/host-agent && run_unpriv "$work/host-agent.test" -test.count=1 -test.timeout 18m ) || rc=1

if [ -z "${PT_TEST_SKIP_JAIL:-}" ]; then
  echo "== replica jail tests (root) =="
  if [ "$(id -u)" = 0 ]; then sudo=(); else sudo=(sudo); fi
  ( cd cmd/host-agent && env -u PT_VOLFS_TEST_HELPER "${sudo[@]}" "$work/host-agent.test" -test.count=1 -test.run 'TestReplicaJail' -test.v ) || rc=1
fi
exit $rc
