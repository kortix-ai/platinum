#!/usr/bin/env bash
# The GPU scrub image (infra/gpu-scrub). pt-gpu-scrub, against a libcuda made of
# host memory: a receipt says ok only when all it was given was written and read
# back, as our pattern and then as zeros; every fault ends in a failed receipt.
# build-image.sh, against a fake podman: builds each version of its files once,
# and succeeds only when that version is there. And the image's driver and kernel
# are the cuda template's, and all it is made of is pinned.
set -euo pipefail
cd "$(dirname "$0")/../.."
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
src=infra/gpu-scrub

gcc -O2 -Wall -Wextra -Wno-format-truncation -Werror -DPT_SCRUB_VERSION='"v1"' -o "$T/scrub" $src/pt-gpu-scrub.c -ldl -lpthread
gcc -O2 -Wall -Wextra -Wno-format-truncation -Werror -shared -fPIC -o "$T/libcuda.so.1" $src/mock_libcuda.c
dev() { # name vendor device class
  mkdir -p "$T/sys/bus/pci/devices/$1"
  echo "$2" > "$T/sys/bus/pci/devices/$1/vendor"; echo "$3" > "$T/sys/bus/pci/devices/$1/device"; echo "$4" > "$T/sys/bus/pci/devices/$1/class"
}
dev 0000:00:03.0 0x1af4 0x1042 0x018000
dev 0000:00:04.0 0x10de 0x2330 0x030200
dev 0000:00:04.1 0x10de 0x22bb 0x040300 # the GPU's own audio function is no GPU
scrub() { env PT_SCRUB_SYS="$T/sys" LD_LIBRARY_PATH="$T" "$@" "$T/scrub" | sed -n 's/^PT-GPU-SCRUB //p'; }
want() { case "$2" in *"$3"*) echo "ok: $1" ;; *) fail "$1: got '$2', want '$3'" ;; esac; }

mib=1048576
want "all of a GPU is scrubbed and verified" "$(scrub env MOCK_VRAM_MIB=1206)" \
  "{\"ok\":true,\"version\":\"v1\",\"device\":\"10de:2330\",\"uuid\":\"GPU-abababab-abab-abab-abab-abababababab\",\"total\":$((1206*mib)),\"free\":$((1206*mib)),\"scrubbed\":$((1206*mib)),\"verified\":$((1206*mib)),\"zeroed\":$((1206*mib)),\"ms\":"
want "memory it could not get is missing from the receipt" "$(scrub env MOCK_VRAM_MIB=80 MOCK_FAULT=short || true)" "\"free\":$((80*mib)),\"scrubbed\":$((40*mib)),"
want "CUDA's own memory is taken before ours" "$(scrub env MOCK_VRAM_MIB=81 MOCK_FAULT=greedy)" "{\"ok\":true,"
want "writes that do nothing"     "$(scrub env MOCK_FAULT=stuck || true)" '{"ok":false,"error":"GPU memory did not read back'
want "zeros that are not written" "$(scrub env MOCK_FAULT=nozero || true)" '{"ok":false,"error":"GPU memory did not read back'
want "one wrong bit"              "$(scrub env MOCK_FAULT=flip || true)"  '{"ok":false,"error":"GPU memory did not read back'
want "two chunks on one memory"   "$(scrub env MOCK_FAULT=alias || true)" '{"ok":false,"error":"GPU memory did not read back'
want "CUDA does not start"        "$(scrub env MOCK_FAULT=init || true)"  '{"ok":false,"error":"cuInit: CUDA_ERROR_UNKNOWN (999)"}'
want "no device visible to CUDA"  "$(scrub env MOCK_FAULT=nodev || true)" '{"ok":false,"error":"CUDA sees 0 devices, want 1"}'
want "a crash leaves no receipt (PID 1 prints one)" "|$(scrub env MOCK_FAULT=crash 2>/dev/null || true)|" '||'
want "no libcuda"                 "$(PT_SCRUB_SYS="$T/sys" LD_LIBRARY_PATH=/none "$T/scrub" || true)" '{"ok":false,"error":"libcuda.so.1 did not load"}'
dev 0000:00:05.0 0x10de 0x2330 0x030200
want "two GPUs"                   "$(scrub env || true)" '{"ok":false,"error":"2 NVIDIA GPUs here, want 1"}'

# One kernel and one driver for the scrub and for tenants' templates.
for arg in DRIVER KVER KBUILD; do
  a=$(grep -m1 "^ARG $arg=" $src/Dockerfile) b=$(grep -m1 "^ARG $arg=" infra/templates/cuda/Dockerfile) || true
  [ -n "$a" ] && [ "$a" = "$b" ] || fail "$arg: the scrub image has '$a', the cuda template '$b'"
done
grep -oE '[0-9a-f]{64}  linux-headers[^"]*' infra/templates/cuda/Dockerfile > "$T/pins"
[ "$(wc -l < "$T/pins")" -eq 2 ] || fail "the cuda template no longer pins two header packages"
while read -r pin; do grep -qF -- "$pin" $src/Dockerfile || fail "not pinned in the scrub image: $pin"; done < "$T/pins"
echo "ok: same driver, kernel and headers as the cuda template"

grep '^FROM ' $src/Dockerfile | grep -vqE '^FROM (\$\{REPO\}@sha256:[0-9a-f]{64} AS index|index AS [a-z]+|scratch)$' && fail "a base image without a digest"
grep -qE '^ARG SNAPSHOT=20[0-9]{6}T000000Z$' $src/Dockerfile || fail "no dated snapshot of the archive"
[ "$(grep -c '^ARG DRIVER_VERSION=595\.[0-9.]*-0ubuntu' $src/Dockerfile)" = 2 ] && [ "$(grep '^ARG DRIVER_VERSION=' $src/Dockerfile | sort -u | wc -l)" -eq 1 ] || fail "not one exact driver version"
grep -oE '"[a-z-]*(nvidia)[^ "]*DRIVER\}[^" ]*"' $src/Dockerfile | grep -v '=\${DRIVER_VERSION}"$' && fail "a driver package without its version"
echo "ok: the base, the archive and the driver are pinned"

mkdir -p "$T/bin" "$T/data/templates/_kernel"
cat > "$T/bin/podman" <<'S'
#!/usr/bin/env bash
echo "$*" >> "$LOG"
case "$1" in
  pull) case "$*" in *"${PULL_FAILS:-none}"*) exit 1 ;; esac ;;
  build) [ -z "${BUILD_FAILS:-}" ] ;;
  create) echo box1 ;;
  cp) echo "image $N" > "$3" ;;
esac
S
printf '#!/bin/sh\n' > "$T/bin/sleep"
chmod +x "$T/bin/"*
dir="$T/data/builds"; export LOG="$T/log"
build() { : > "$LOG"; N="$1" PATH="$T/bin:$PATH" BUILD_WITH="$T/bin/podman" PT_HOST_AGENT="$T/agent" bash "$T/repo/gpu-scrub/build-image.sh" "$dir" 2>&1; }
image() { echo "$dir/gpu-scrub-$(bash "$T/repo/gpu-scrub/build-image.sh" --version).ext4"; }
mkdir -p "$T/repo"; cp -R infra/gpu-scrub "$T/repo/"; mkdir "$T/repo/scripts"; cp infra/scripts/kernel-lib.sh "$T/repo/scripts/"
echo 'Linux version 6.8.0-99-generic (x@y)' > "$T/data/templates/_kernel/vmlinux"
if said=$(build 0); then fail "the wrong guest kernel is not an error"; fi
grep -q 'is 6.8.0-99-generic, the scrub image.s driver is built for 6.8.0-88-generic' <<<"$said" || fail "built for a guest kernel this host does not have"
[ ! -s "$LOG" ] && [ ! -e "$(image)" ] || fail "built all the same"
echo 'Linux version 6.8.0-88-generic (x@y)' > "$T/data/templates/_kernel/vmlinux"
if BUILD_FAILS=1 build 0 >/dev/null; then fail "a failed build is not an error"; fi
if PULL_FAILS=ubuntu@ build 0 >/dev/null; then fail "a base that cannot be pulled is not an error"; fi
[ ! -e "$(image)" ] || fail "a failed build left an image"
PULL_FAILS=mirror.gcr.io build 1 >/dev/null || fail "Docker Hub is not asked when the mirror fails"
grep -qE '^pull -q docker.io/library/ubuntu@sha256:[0-9a-f]{64}$' "$LOG" && grep -q -- "--build-arg REPO=docker.io/library/ubuntu " "$LOG" || fail "not the pinned base from Docker Hub: $(cat "$LOG")"
grep -q -- "--build-arg VERSION=$(bash "$T/repo/gpu-scrub/build-image.sh" --version) " "$LOG" || fail "the program is not told its version"
v1=$(image); [ "$(cat "$v1")" = "image 1" ] || fail "no image after a build"
build 2 >/dev/null && [ ! -s "$LOG" ] || fail "built again from the same files"
echo cut > "$v1"; build 3 >/dev/null; [ "$(cat "$v1")" = "image 3" ] || fail "an image that is not what was built was kept"

# The next version. The agent in place needs the last one until it is replaced.
echo "gpu-scrub-$(basename "$v1" .ext4 | sed 's/^gpu-scrub-//').ext4" > "$T/agent"
echo '// changed' >> "$T/repo/gpu-scrub/pt-gpu-scrub.c"; v2=$(image)
[ "$v1" != "$v2" ] || fail "changed files, same version"
if said=$(BUILD_FAILS=1 build 4); then fail "a failed build passes because an older image is there: $said"; fi
[ "$(cat "$v1")" = "image 3" ] && [ ! -e "$v2" ] && [ ! -e "$v2.new" ] || fail "a failed build changed what is there"
build 5 >/dev/null; [ "$(cat "$v2")" = "image 5" ] || fail "the new version is not there"
[ "$(cat "$v1")" = "image 3" ] || fail "the running agent lost its image"
grep -q '^rm -f box1$' "$LOG" && grep -q '^rmi -f localhost/pt-gpu-scrub:' "$LOG" || fail "the build left its container or image: $(cat "$LOG")"
basename "$v2" > "$T/agent"; build 6 >/dev/null
[ ! -e "$v1" ] && [ ! -e "$v1.sha256" ] && [ -s "$v2" ] || fail "a version no agent uses was kept"
echo "ok: build-image.sh builds each version once, and fails when that version is not there"
