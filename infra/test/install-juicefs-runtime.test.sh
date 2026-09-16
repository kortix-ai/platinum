#!/usr/bin/env bash
set -euo pipefail
repo=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
target="$work/juicefs"
printf 'known-good' >"$target"
old=$(sha256sum "$target" | awk '{print $1}')
cp /usr/bin/true "$work/artifact"
printf '%064d  juicefs\n' 0 >"$work/digest"
reject() {
  if bash "$repo/infra/scripts/install-juicefs-runtime.sh" "$work/artifact" "$work/digest" "$1"; then
    echo 'invalid runtime unexpectedly installed' >&2; exit 1
  fi
  [ "$(sha256sum "$target" | awk '{print $1}')" = "$old" ]
  ! find "$work" -name '.juicefs.stage.*' -print -quit | grep -q .
}
reject "$target" # wrong SHA
sha256sum "$work/artifact" | sed 's|  .*|  juicefs|' >"$work/digest"
reject "$target" # valid SHA but wrong ABI
mkdir "$work/directory-target"
reject "$work/directory-target" # target must not be a directory
ln -s "$target" "$work/symlink-target"
reject "$work/symlink-target" # target must not be a symlink

# Exercise the JSON capability parser after a candidate has been staged. The
# host script must reject malformed, duplicate, and type-confused responses
# without replacing the known-good target. macOS cannot execute the Linux
# runtime, so the isolated PATH shims model only the two host predicates here.
mkdir "$work/bin"
cat >"$work/bin/file" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' 'ELF 64-bit LSB executable, x86-64'
EOF
cat >"$work/bin/install" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
args=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o|-g) shift; [ "$#" -gt 0 ] || exit 2; shift ;;
    *) args+=("$1"); shift ;;
  esac
done
/usr/bin/install "${args[@]}"
EOF
chmod 0755 "$work/bin/file" "$work/bin/install"
reject_capabilities() {
  local payload=$1
  cat >"$work/artifact" <<EOF
#!/usr/bin/env bash
printf '%s' '$payload'
EOF
  chmod 0755 "$work/artifact"
  sha256sum "$work/artifact" | sed 's|  .*|  juicefs|' >"$work/digest"
  if PATH="$work/bin:$PATH" bash "$repo/infra/scripts/install-juicefs-runtime.sh" "$work/artifact" "$work/digest" "$target"; then
    echo 'invalid runtime capabilities unexpectedly installed' >&2; exit 1
  fi
  [ "$(sha256sum "$target" | awk '{print $1}')" = "$old" ]
  ! find "$work" -name '.juicefs.stage.*' -print -quit | grep -q .
}
reject_capabilities 'not-json'
reject_capabilities '{"protocolVersion":1,"protocolVersion":1,"runtimeAbi":"platinum-juicefs-control-v1","sourceCommit":"0b90c7db5a929ae6adc5faad948d108efd2c99f9"}'
reject_capabilities '{"protocolVersion":true,"runtimeAbi":"platinum-juicefs-control-v1","sourceCommit":"0b90c7db5a929ae6adc5faad948d108efd2c99f9"}'
reject_capabilities '{"protocolVersion":1,"runtimeAbi":"platinum-juicefs-control-v1","sourceCommit":"wrong"}'

# A failure at the final rename is still pre-commit: the old runtime remains
# intact and the staged inode is removed. This is the atomic-replacement
# boundary the earlier parser failures do not reach.
cat >"$work/artifact" <<'EOF'
#!/usr/bin/env bash
printf '%s' '{"protocolVersion":1,"runtimeAbi":"platinum-juicefs-control-v1","sourceCommit":"0b90c7db5a929ae6adc5faad948d108efd2c99f9"}'
EOF
chmod 0755 "$work/artifact"
sha256sum "$work/artifact" | sed 's|  .*|  juicefs|' >"$work/digest"
cat >"$work/bin/mv" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
chmod 0755 "$work/bin/mv"
if PATH="$work/bin:$PATH" bash "$repo/infra/scripts/install-juicefs-runtime.sh" "$work/artifact" "$work/digest" "$target"; then
  echo 'runtime installed despite failed atomic replacement' >&2; exit 1
fi
[ "$(sha256sum "$target" | awk '{print $1}')" = "$old" ]
! find "$work" -name '.juicefs.stage.*' -print -quit | grep -q .
