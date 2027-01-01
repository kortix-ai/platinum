#!/usr/bin/env bash
# The builder image (infra/build-vm). build-image.sh, against a fake podman and a
# fake bake: it builds each version of its Dockerfile once, succeeds only when that
# version is there, keeps the one the agent in place uses and leaves nothing else
# behind. What the image is made of is pinned. And a roll builds it before it puts
# the new agent in place, only on a host that builds in VMs.
set -euo pipefail
cd "$(dirname "$0")/../.."
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

src=infra/build-vm/Dockerfile
[ "$(grep -c '^FROM ' $src)" = 1 ] && grep -qE '^FROM \$\{REPO\}@sha256:[0-9a-f]{64}$' $src || fail "a base image without a digest"
grep -qE '^ARG SNAPSHOT=20[0-9]{6}T000000Z$' $src || fail "no dated snapshot of the archive"
echo "ok: the base and the archive are pinned"

mkdir -p "$T/bin" "$T/repo" "$T/data/builds"
cp -R infra/build-vm "$T/repo/"
cat > "$T/bin/podman" <<'S'
#!/usr/bin/env bash
echo "$*" >> "$LOG"
case "$1" in
  pull) case "$*" in *"${PULL_FAILS:-none}"*) exit 1 ;; esac ;;
  build) [ -z "${BUILD_FAILS:-}" ] ;;
esac
S
cat > "$T/bake" <<'S'
#!/usr/bin/env bash
echo "bake $*" >> "$LOG"
mkdir -p "$DATA/templates/$2"
[ -z "${BAKE_FAILS:-}" ] || { echo half > "$DATA/templates/$2/rootfs.ext4"; exit 1; }
echo "image $N" > "$DATA/templates/$2/rootfs.ext4"
S
printf '#!/bin/sh\n' > "$T/bin/sleep"
chmod +x "$T/bin/"*
dir="$T/data/builds"; export LOG="$T/log" DATA="$T/data"
build() { : > "$LOG"; N="$1" PATH="$T/bin:$PATH" PT_BAKE="$T/bake" PT_HOST_AGENT="$T/agent" bash "$T/repo/build-vm/build-image.sh" "$dir" 2>&1; }
image() { echo "$dir/build-vm-$(bash "$T/repo/build-vm/build-image.sh" --version).ext4"; }
clean() { [ ! -e "$T/data/templates/_build-vm" ] && grep -q '^rmi -f localhost/pt-build-vm:' "$LOG" || fail "$1 left its image or its template: $(cat "$LOG")"; }

if BUILD_FAILS=1 build 0 >/dev/null; then fail "a failed build is not an error"; fi; clean "a failed build"
if BAKE_FAILS=1 build 0 >/dev/null; then fail "a failed bake is not an error"; fi; clean "a failed bake"
if PULL_FAILS=ubuntu@ build 0 >/dev/null; then fail "a base that cannot be pulled is not an error"; fi
[ ! -e "$(image)" ] || fail "a failed build left an image"
PULL_FAILS=mirror.gcr.io build 1 >/dev/null || fail "Docker Hub is not asked when the mirror fails"; clean "a build"
grep -qE '^pull -q docker.io/library/ubuntu@sha256:[0-9a-f]{64}$' "$LOG" && grep -q -- "--build-arg REPO=docker.io/library/ubuntu " "$LOG" || fail "not the pinned base from Docker Hub: $(cat "$LOG")"
grep -qE '^bake localhost/pt-build-vm:[0-9a-f]{16} _build-vm --skip-pull ' "$LOG" || fail "not baked as a template is: $(cat "$LOG")"
v1=$(image); [ "$(cat "$v1")" = "image 1" ] || fail "no image after a build"
build 2 >/dev/null && [ ! -s "$LOG" ] || fail "built again from the same files"
echo cut > "$v1"; build 3 >/dev/null; [ "$(cat "$v1")" = "image 3" ] || fail "an image that is not what was built was kept"

# The next version. The agent in place needs the last one until it is replaced.
basename "$v1" > "$T/agent"
echo '# changed' >> "$T/repo/build-vm/Dockerfile"; v2=$(image)
[ "$v1" != "$v2" ] || fail "a changed Dockerfile, same version"
if BUILD_FAILS=1 build 4 >/dev/null; then fail "a failed build passes because an older image is there"; fi
[ "$(cat "$v1")" = "image 3" ] && [ ! -e "$v2" ] || fail "a failed build changed what is there"
build 5 >/dev/null; [ "$(cat "$v2")" = "image 5" ] || fail "the new version is not there"
[ "$(cat "$v1")" = "image 3" ] || fail "the running agent lost its image"
basename "$v2" > "$T/agent"; build 6 >/dev/null
[ ! -e "$v1" ] && [ ! -e "$v1.sha256" ] && [ -s "$v2" ] || fail "a version no agent uses was kept"
echo "ok: build-image.sh builds each version once, and fails when that version is not there"

used() { printf '%s\n' "$1" > "$T/host.env"; : > "$LOG"; N=7 PATH="$T/bin:$PATH" PT_HOST_ENV="$T/host.env" PT_BAKE="$T/bake" PT_HOST_AGENT="$T/agent" bash "$T/repo/build-vm/build-image.sh" --if-used "$dir" 2>&1; }
[ -z "$(used 'PT_BUILD_VM=0')" ] || fail "a host that builds without a VM builds the image"
grep -q 'is there' <<<"$(used 'PT_BUILD_VM=1')" || fail "a host that builds in VMs does not have it built"

# deploy-hosts.sh, the block it runs on the host.
line() { grep -nF -- "$1" infra/deploy-hosts.sh | cut -d: -f1; }
[ "$(line 'END build-vm')" -lt "$(line 'mv -f /usr/local/bin/.host-agent.new /usr/local/bin/host-agent')" ] || fail "the new agent is in place before its builder image"
printf '%s\n' '#!/usr/bin/env bash' '[ "$*" = "nice -n 19 timeout 1800 bash /opt/platinum/infra/build-vm/build-image.sh --if-used" ] || { echo "unexpected: sudo $*"; exit 99; }' 'echo "build-vm: said something"; exit "${BUILD_RC:-0}"' > "$T/bin/sudo"
chmod +x "$T/bin/sudo"
{ echo 'set -e'; sed -n '/BEGIN build-vm/,/END build-vm/p' infra/deploy-hosts.sh | sed 's/\\\([$"\\]\)/\1/g'; echo 'echo ROLLED ON'; } > "$T/block.sh"
rc=0; out="$(PATH="$T/bin:$PATH" bash "$T/block.sh" 2>&1)" || rc=$?
[ "$rc" = 0 ] && [ "$out" = '    build-vm: said something
ROLLED ON' ] || fail "a good build ($rc): $out"
rc=0; out="$(BUILD_RC=1 PATH="$T/bin:$PATH" bash "$T/block.sh" 2>&1)" || rc=$?
[ "$rc" = 42 ] && grep -q 'GATE FAIL: no builder image' <<<"$out" && ! grep -q 'ROLLED ON' <<<"$out" || fail "rolled on without an image ($rc): $out"
echo "ok: a roll has the image before the agent that uses it"
