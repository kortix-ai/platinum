#!/usr/bin/env bash
set -euo pipefail
source_repo=$(cd "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d)
cleanup_test() {
  local result=$?
  if [ "$result" -ne 0 ]; then
    find "$tmp" -name out -o -name engine.log | while read -r log; do
      printf '\n--- %s ---\n' "$log" >&2
      cat "$log" >&2
    done
  fi
  chmod -R -- u+w "$tmp" 2>/dev/null || true
  rm -rf -- "$tmp"
  return "$result"
}
trap cleanup_test EXIT
mode() {
  if [ "$(uname -s)" = Darwin ]; then
    stat -f %Lp "$1"
  else
    stat -c %a "$1"
  fi
}
snapshot_dist() {
  for name in juicefs juicefs.sha256; do
    path="$source_repo/dist/$name"
    if [ -e "$path" ]; then printf '%s %s %s %s\n' "$name" "$(wc -c <"$path")" "$(mode "$path")" "$(sha256sum "$path" | awk '{print $1}')"; else printf '%s absent\n' "$name"; fi
  done
}
before=$(snapshot_dist)
make_mocks() {
  local bin=$1
  mkdir -p "$bin"
  cat >"$bin/mktemp" <<'EOF'
#!/usr/bin/env bash
mkdir -p "$MOCK_WORK"; printf '%s\n' "$MOCK_WORK"
EOF
  cat >"$bin/git" <<'EOF'
#!/usr/bin/env bash
case "${MOCK_FAIL:-}:$*" in clone:clone*) exit 41;; esac
case "$*" in clone*) mkdir -p "${!#}";; *'rev-parse HEAD'*) printf '%s\n' '0b90c7db5a929ae6adc5faad948d108efd2c99f9';; esac
EOF
  cat >"$bin/file" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' 'ELF 64-bit LSB executable, x86-64'
EOF
  cat >"$bin/rm" <<'EOF'
#!/usr/bin/env bash
last=${!#}
if [ "$last" = "$MOCK_WORK" ] && [ "${MOCK_RM:-}" = fail-first ]; then
  n=$(cat "$MOCK_RM_COUNT" 2>/dev/null || printf 0)
  n=$((n+1)); printf %s "$n" >"$MOCK_RM_COUNT"
  if [ "$n" -eq 1 ]; then exit 1; fi
  exec /bin/rm "$@"
fi
if [ "$last" = "$MOCK_WORK" ] && [ "${MOCK_RM:-}" = fail-always ]; then exit 1; fi
exec /bin/rm "$@"
EOF
  cat >"$bin/podman" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$MOCK_ENGINE_LOG"
case "$*" in
  *':/cleanup'*)
    [ "${MOCK_FALLBACK:-}" != fail ] || exit 51
    body=${!#}; body=${body//\/cleanup/'"${MOCK_WORK}"'}
    /bin/sh -ec "$body"; exit $?;;
  *'go mod download'*) [ "${MOCK_FAIL:-}" != download ] || exit 44;;
  *'go build '*)
    [ "${MOCK_FAIL:-}" != build ] || exit 45
    printf '#!/usr/bin/env bash\n' >"$MOCK_WORK/juicefs"; chmod 0755 "$MOCK_WORK/juicefs"
    case "${MOCK_CASE:-}" in partial) /bin/rm -rf -- "$MOCK_WORK/gocache";; absent) /bin/rm -rf -- "$MOCK_WORK/gomod" "$MOCK_WORK/gocache";; esac;;
  *'platinum-control --capabilities'*) [ "${MOCK_FAIL:-}" != abi ] || exit 46; printf '%s\n' '{"runtimeAbi":"platinum-juicefs-control-v1"}';;
esac
EOF
  chmod 0755 "$bin"/*; ln -s podman "$bin/docker"
}
run_case() {
  local name=$1 engine=$2 fail=${3:-} rm_mode=${4:-} fallback=${5:-}
  local d="$tmp/$name"
  local work="$d/work space" fixture="$d/repo"
  mkdir -p "$work/gomod" "$work/gocache" "$work/sibling" "$d/external" "$fixture/infra/juicefs-runtime/patches"
  cp "$source_repo/infra/build-juicefs-runtime.sh" "$fixture/infra/"
  cp "$source_repo/infra/juicefs-runtime/runtime.lock" "$fixture/infra/juicefs-runtime/"
  cp "$source_repo/infra/juicefs-runtime/patches/0001-platinum-checkpoint-control.patch" "$fixture/infra/juicefs-runtime/patches/"
  printf external >"$d/external/value"; chmod 555 "$d/external"; ln -s "$d/external" "$work/gomod/nested-link"
  make_mocks "$d/bin"
  case "$name" in root-link) /bin/rm -rf -- "$work/gomod"; ln -s "$d/external" "$work/gomod";; esac
  set +e
  PATH="$d/bin:$PATH" TMPDIR="$d" MOCK_WORK="$work" MOCK_CASE="$name" MOCK_FAIL="$fail" MOCK_RM="$rm_mode" MOCK_FALLBACK="$fallback" MOCK_RM_COUNT="$d/rm.count" MOCK_ENGINE_LOG="$d/engine.log" CONTAINER_ENGINE="$engine" bash "$fixture/infra/build-juicefs-runtime.sh" >"$d/out" 2>&1
  printf %s "$?" >"$d/status"
  set -e
  [ "$(cat "$d/external/value")" = external ]
  [ "$(mode "$d/external")" = 555 ]
  [ "$(snapshot_dist)" = "$before" ]
}
assert_fallback() {
  local d
  d=$1
  grep -Fq -- '--platform linux/amd64 --pull=never --network none' "$d/engine.log"
  grep -Fq -- "-v $d/work space:/cleanup" "$d/engine.log"
  grep -Fq 'golang:1.25.7-bookworm@sha256:564e366a28ad1d70f460a2b97d1d299a562f08707eb0ecb24b659e5bd6c108e1' "$d/engine.log"
}
run_case normal podman; [ "$(cat "$tmp/normal/status")" = 0 ]; [ ! -e "$tmp/normal/work space" ]
run_case podman podman '' fail-first; [ "$(cat "$tmp/podman/status")" = 0 ]; [ ! -e "$tmp/podman/work space" ]; assert_fallback "$tmp/podman"
run_case docker docker '' fail-first; [ "$(cat "$tmp/docker/status")" = 0 ]; [ ! -e "$tmp/docker/work space" ]; assert_fallback "$tmp/docker"
run_case clone podman clone; [ "$(cat "$tmp/clone/status")" = 41 ]
run_case download podman download; [ "$(cat "$tmp/download/status")" = 44 ]
run_case build podman build; [ "$(cat "$tmp/build/status")" = 45 ]
run_case abi podman abi; [ "$(cat "$tmp/abi/status")" = 2 ]
run_case fallback-fail podman build fail-first fail; [ "$(cat "$tmp/fallback-fail/status")" = 45 ]; grep -Fq "warning: unable to cleanup runtime workspace: $tmp/fallback-fail/work space" "$tmp/fallback-fail/out"
run_case residual podman '' fail-always; [ ! -e "$tmp/residual/work space/gomod" ]; [ ! -e "$tmp/residual/work space/gocache" ]; [ -d "$tmp/residual/work space/sibling" ]
run_case partial podman '' fail-always; [ ! -e "$tmp/partial/work space/gomod" ]; [ -d "$tmp/partial/work space/sibling" ]
run_case absent podman '' fail-always; [ -d "$tmp/absent/work space/sibling" ]
run_case root-link podman '' fail-always; [ -L "$tmp/root-link/work space/gomod" ]; grep -Fq "warning: unable to cleanup runtime workspace: $tmp/root-link/work space" "$tmp/root-link/out"
