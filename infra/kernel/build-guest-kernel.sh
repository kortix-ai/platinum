#!/usr/bin/env bash
# Build the Platinum guest kernel: Ubuntu's own kernel, built so that a sandbox
# behaves like an ordinary VM (Docker networking, overlayfs, netfilter,
# WireGuard, binfmt_misc, ... built in, see builtin-dirs.txt).
#
#   build-guest-kernel.sh <out-dir>
#
# Needs an Ubuntu 24.04 x86_64 machine with the kernel build dependencies:
#   apt-get install build-essential bc bison flex libelf-dev libssl-dev dwarves \
#     zstd git curl cpio kmod rsync python3 gawk
#
# Inputs are pinned in guest-kernel.inputs (source tag + the Ubuntu modules package
# whose config and module list are the base). Output in <out-dir>:
#   vmlinux                          ELF image Cloud Hypervisor boots directly
#   modules-<kver>.tar.zst           /lib/modules/<kver> (modules.builtin + the
#                                    long tail still built as modules)
#   config                           the derived .config
#   SHA256SUMS
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
OUT=$(mkdir -p "$1" && cd "$1" && pwd)
# shellcheck source=guest-kernel.inputs
. "$HERE/guest-kernel.inputs"
WORK=${GUEST_KERNEL_WORK:-$(mktemp -d)}
JOBS=${JOBS:-$(nproc)}

echo "▶ Ubuntu config + module list from $UBUNTU_MODULES_DEB"
curl -fsSL -o "$WORK/modules.deb" "$UBUNTU_MODULES_URL"
echo "$UBUNTU_MODULES_SHA256  $WORK/modules.deb" | sha256sum -c -
rm -rf "$WORK/modx" && dpkg-deb -x "$WORK/modules.deb" "$WORK/modx"
UBU_CONFIG="$WORK/modx/boot/config-$UBUNTU_KVER"
MODROOT="$WORK/modx/lib/modules/$UBUNTU_KVER"

echo "▶ Source $UBUNTU_TAG ($UBUNTU_GIT)"
if [ ! -d "$WORK/src/.git" ]; then
  git clone -q --depth 1 --branch "$UBUNTU_TAG" "$UBUNTU_GIT" "$WORK/src"
fi
[ "$(git -C "$WORK/src" rev-parse HEAD)" = "$UBUNTU_COMMIT" ] \
  || { echo "ERROR: $UBUNTU_TAG is not $UBUNTU_COMMIT" >&2; exit 1; }

bash "$HERE/make-guest-config.sh" "$WORK/src" "$UBU_CONFIG" "$MODROOT" "$WORK/guest.config"

echo "▶ Build ($JOBS jobs)"
cd "$WORK/src"
cp "$WORK/guest.config" .config
# Fixed build metadata, so the same inputs and toolchain give the same image.
export KBUILD_BUILD_TIMESTAMP="$GUEST_KERNEL_TIMESTAMP" KBUILD_BUILD_USER=platinum KBUILD_BUILD_HOST=platinum
# An empty LOCALVERSION stops scripts/setlocalversion appending "+" for a source
# tree that is not at a release tag; the release is CONFIG_LOCALVERSION alone.
export LOCALVERSION=
make -s olddefconfig
make -s -j"$JOBS" vmlinux modules
KVER=$(make -s kernelrelease)
case "$KVER" in *+) echo "ERROR: kernel release $KVER carries a dirty-tree suffix" >&2; exit 1 ;; esac
rm -rf "$WORK/mods" && make -s INSTALL_MOD_PATH="$WORK/mods" INSTALL_MOD_STRIP=1 modules_install
rm -f "$WORK/mods/lib/modules/$KVER/build" "$WORK/mods/lib/modules/$KVER/source"
# Compress every module with zstd and rebuild the indexes, as Ubuntu's
# packaging does (543 MB → ~150 MB). kmod loads .ko.zst; so does the kernel
# itself through finit_module when the caller asks it to.
find "$WORK/mods/lib/modules/$KVER" -name '*.ko' -print0 | xargs -0 -P "$JOBS" -n 64 zstd -q --rm -19
depmod -b "$WORK/mods" "$KVER"

cp vmlinux "$OUT/vmlinux"
strip --strip-debug "$OUT/vmlinux"
cp .config "$OUT/config"
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$(date -d "$GUEST_KERNEL_TIMESTAMP" +%s)" \
  -C "$WORK/mods/lib/modules/$KVER" -cf - . | zstd -q -19 -T0 -o "$OUT/modules-$KVER.tar.zst" -f
( cd "$OUT" && sha256sum vmlinux "modules-$KVER.tar.zst" config > SHA256SUMS )

echo "✓ guest kernel $KVER in $OUT"
cat "$OUT/SHA256SUMS"
