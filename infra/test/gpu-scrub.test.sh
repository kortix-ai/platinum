#!/usr/bin/env bash
# The GPU scrub image (infra/gpu-scrub). pt-gpu-scrub, against a libcuda made of
# host memory: a receipt says ok only when all it was given was written and read
# back; every fault ends in a failed receipt. build-image.sh, against a fake
# podman: builds once per version of its files, and never replaces a good image
# with a failed build. And the image's driver and kernel are the cuda template's.
set -euo pipefail
cd "$(dirname "$0")/../.."
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
src=infra/gpu-scrub

gcc -O2 -Wall -Wextra -Wno-format-truncation -Werror -o "$T/scrub" $src/pt-gpu-scrub.c -ldl -lpthread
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
  "{\"ok\":true,\"device\":\"10de:2330\",\"uuid\":\"GPU-abababab-abab-abab-abab-abababababab\",\"total\":$((1206*mib)),\"free\":$((1206*mib)),\"scrubbed\":$((1206*mib)),\"verified\":$((1206*mib)),\"ms\":"
want "memory it could not get is missing from the receipt" "$(scrub env MOCK_VRAM_MIB=80 MOCK_FAULT=short || true)" "\"free\":$((80*mib)),\"scrubbed\":$((40*mib)),"
want "CUDA's own memory is taken before ours" "$(scrub env MOCK_VRAM_MIB=81 MOCK_FAULT=greedy)" "{\"ok\":true,"
want "writes that do nothing"     "$(scrub env MOCK_FAULT=stuck || true)" '{"ok":false,"error":"GPU memory did not read back'
want "one wrong bit"              "$(scrub env MOCK_FAULT=flip || true)"  '{"ok":false,"error":"GPU memory did not read back'
want "two chunks on one memory"   "$(scrub env MOCK_FAULT=alias || true)" '{"ok":false,"error":"GPU memory did not read back'
want "CUDA does not start"        "$(scrub env MOCK_FAULT=init || true)"  '{"ok":false,"error":"cuInit: CUDA_ERROR_UNKNOWN (999)"}'
want "a GPU left in MIG mode"     "$(scrub env MOCK_FAULT=nodev || true)" '{"ok":false,"error":"CUDA sees 0 devices'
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

mkdir -p "$T/bin" "$T/data/templates/_kernel"
cat > "$T/bin/podman" <<'S'
#!/usr/bin/env bash
echo "$*" >> "$LOG"
case "$1" in
  build) [ -z "${BUILD_FAILS:-}" ] ;;
  create) echo box1 ;;
  cp) echo "image $N" > "$3" ;;
esac
S
chmod +x "$T/bin/podman"
out="$T/data/builds/gpu-scrub.ext4"; export LOG="$T/log"
build() { : > "$LOG"; N="$1" BUILD_WITH="$T/bin/podman" bash "$T/repo/gpu-scrub/build-image.sh" "$out" 2>&1; }
mkdir -p "$T/repo"; cp -R infra/gpu-scrub "$T/repo/"; mkdir "$T/repo/scripts"; cp infra/scripts/{kernel-lib,pull-public-image}.sh "$T/repo/scripts/"
echo 'Linux version 6.8.0-99-generic (x@y)' > "$T/data/templates/_kernel/vmlinux"
if said=$(build 0); then fail "the wrong guest kernel is not an error"; fi
grep -q 'is 6.8.0-99-generic, the scrub image.s driver is built for 6.8.0-88-generic' <<<"$said" || fail "built for a guest kernel this host does not have"
[ ! -s "$LOG" ] && [ ! -e "$out" ] || fail "built all the same"
echo 'Linux version 6.8.0-88-generic (x@y)' > "$T/data/templates/_kernel/vmlinux"
if said=$(BUILD_FAILS=1 build 0); then fail "a failed build with no image to fall back on is not an error"; fi
[ ! -e "$out" ] || fail "a failed build left an image"
build 1 >/dev/null; [ "$(cat "$out")" = "image 1" ] || fail "no image after a build"
grep -q 'up to date' <<<"$(build 2)" || fail "built again from the same files"
[ ! -s "$LOG" ] || fail "podman ran for an image that is up to date"
echo '// changed' >> "$T/repo/gpu-scrub/pt-gpu-scrub.c"
grep -q 'WARN: the build failed' <<<"$(BUILD_FAILS=1 build 3)" || fail "a failed build is not said"
[ "$(cat "$out")" = "image 1" ] || fail "a failed build replaced the image"
[ ! -e "$out.new" ] || fail "a failed build left a file"
build 4 >/dev/null; [ "$(cat "$out")" = "image 4" ] || fail "not rebuilt after its files changed"
grep -q '^rm -f box1$' "$LOG" && grep -q '^rmi -f localhost/pt-gpu-scrub:' "$LOG" || fail "the build left its container or image: $(cat "$LOG")"
echo "ok: build-image.sh builds once per version, and only for this host's guest kernel"
