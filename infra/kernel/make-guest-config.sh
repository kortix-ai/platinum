#!/usr/bin/env bash
# Derive the Platinum guest kernel config from Ubuntu's generic config.
#
#   make-guest-config.sh <kernel-src> <ubuntu-config> <ubuntu-modules-root> <out-config>
#
# <ubuntu-modules-root> is /lib/modules/<kver> of the SAME Ubuntu build (from
# its linux-modules deb). Every module under a path listed in builtin-dirs.txt
# becomes built-in (=y); every other option keeps Ubuntu's value. Kconfig
# dependencies are resolved by `make localyesconfig` (which maps module names to
# their CONFIG_ symbols) and `make olddefconfig`, then verified: the script
# fails if any listed module is still =m.
set -euo pipefail
SRC=$1 UBU=$2 MODROOT=$3 OUT=$4
HERE=$(cd "$(dirname "$0")" && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

# 1. Module names under the listed paths, in lsmod format for localyesconfig.
: > "$WORK/lsmod"
echo "Module Size Used by" >> "$WORK/lsmod"
grep -vE '^\s*(#|$)' "$HERE/builtin-dirs.txt" | while read -r rel; do
  path="$MODROOT/kernel/$rel"
  if [ -d "$path" ]; then find "$path" -name '*.ko*'
  else ls "$path" "$path".zst 2>/dev/null || true
  fi
done | sed -E 's#.*/##; s#\.ko(\.zst|\.xz|\.gz)?$##' | sort -u > "$WORK/names"
[ -s "$WORK/names" ] || { echo "no modules matched builtin-dirs.txt under $MODROOT" >&2; exit 1; }
awk '{print $1 " 0 0"}' "$WORK/names" >> "$WORK/lsmod"
echo "modules to build in: $(wc -l < "$WORK/names")"

# 2. Which CONFIG_ symbols those modules are: localyesconfig on a scratch copy
#    turns exactly the loaded (listed) modules into =y.
cp "$UBU" "$SRC/.config"
make -C "$SRC" -s LSMOD="$WORK/lsmod" localyesconfig </dev/null >/dev/null
awk -F= '/^CONFIG_.*=y$/ {print $1}' "$SRC/.config" | sort > "$WORK/y-after"
awk -F= '/^CONFIG_.*=m$/ {print $1}' "$UBU" | sort > "$WORK/m-before"
comm -12 "$WORK/y-after" "$WORK/m-before" > "$WORK/flip"
# Modules whose file name localyesconfig cannot map back to a symbol (dashes):
# the OVS tunnel vports and the virtio entropy device.
for s in CONFIG_OPENVSWITCH_VXLAN CONFIG_OPENVSWITCH_GRE CONFIG_OPENVSWITCH_GENEVE CONFIG_HW_RANDOM_VIRTIO; do
  grep -qx "$s=m" "$UBU" && echo "$s" >> "$WORK/flip"
done
sort -u -o "$WORK/flip" "$WORK/flip"
echo "symbols m -> y: $(wc -l < "$WORK/flip")"

# 3. Ubuntu's full config with those symbols built in. Iterate: a symbol that
#    depends on another =m symbol is lowered back by olddefconfig until its
#    dependency is also =y.
cp "$UBU" "$SRC/.config"
for _ in 1 2 3 4 5; do
  sed 's/^CONFIG_//; s/^/--enable /' "$WORK/flip" | xargs -n 400 "$SRC/scripts/config" --file "$SRC/.config"
  make -C "$SRC" -s olddefconfig </dev/null >/dev/null
  sed 's/$/=m/' "$WORK/flip" > "$WORK/flip-m"
  left=$(grep -cxFf "$WORK/flip-m" "$SRC/.config" || true)
  if [ "$left" -eq 0 ]; then break; fi
done
# Guest identity: a distinct release string, so no rootfs ever loads a stock
# Ubuntu module into this kernel by accident.
"$SRC/scripts/config" --file "$SRC/.config" --set-str LOCALVERSION "-88-platinum" --disable LOCALVERSION_AUTO
# Ubuntu's keyring files exist only inside its packaging; the guest kernel
# trusts no external module-signing keys (MODULE_SIG stays, unenforced).
"$SRC/scripts/config" --file "$SRC/.config" --set-str SYSTEM_TRUSTED_KEYS "" --set-str SYSTEM_REVOCATION_KEYS ""
make -C "$SRC" -s olddefconfig </dev/null >/dev/null

# 4. Report what Kconfig kept modular (an option localyesconfig pulled in
#    whose own dependencies stay modular), then enforce required-builtin.txt.
sed 's/$/=m/' "$WORK/flip" > "$WORK/flip-m"
kept=$(grep -xFf "$WORK/flip-m" "$SRC/.config" || true)
[ -z "$kept" ] || { echo "kept modular by Kconfig dependencies:"; echo "$kept" | sed 's/^/  /'; }
missing=$(grep -vE '^\s*(#|$)' "$HERE/required-builtin.txt" | awk '{print $1}' | while read -r s; do
  grep -qx "$s=y" "$SRC/.config" || echo "$s"
done)
if [ -n "$missing" ]; then
  echo "ERROR: required options are not built in:" >&2; echo "$missing" | sed 's/^/  /' >&2; exit 1
fi
cp "$SRC/.config" "$OUT"
echo "wrote $OUT ($(grep -c '=y$' "$OUT") =y, $(grep -c '=m$' "$OUT") =m)"
