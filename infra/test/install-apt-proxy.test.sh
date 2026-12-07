#!/usr/bin/env bash
# The apt proxy's host pieces, without apt-cacher-ng or root: the input rule
# (against a fake nft), the cache's own bounded volume (fake mount, df and
# fallocate; a real mkfs.ext4 when there is one), the saved settings the unit's
# hook and a reinstall read back, the trim, and install-runner-cache.sh's opt-in.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="${APT_PROXY_SCRIPT:-$ROOT/infra/scripts/install-apt-proxy.sh}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
GIB=$((1024 * 1024 * 1024))

mkdir -p "$TMP/bin"
cat > "$TMP/bin/nft" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
state="$PT_FAKE_CHAIN"
[ -f "$state" ] || exit 1
case "$*" in
  "-a list chain inet platinum_filter input") awk '{ print $0 " # handle " NR }' "$state" ;;
  "insert rule inet platinum_filter input "*) shift 5; { echo "$*"; cat "$state"; } > "$state.new"; mv "$state.new" "$state" ;;
  "delete rule inet platinum_filter input handle "*) sed -i.bak "${7}d" "$state" ;;
  *) echo "fake nft: unexpected $*" >&2; exit 1 ;;
esac
SH
# A mount table in a file: "<image> <dir>" per line.
cat > "$TMP/bin/mount" <<'SH'
#!/usr/bin/env bash
[ "$1" = -o ] || { echo "fake mount: $*" >&2; exit 1; }
echo "$2" > "$PT_FAKE_MOUNTS.opts"; echo "$3 $4" >> "$PT_FAKE_MOUNTS"
SH
cat > "$TMP/bin/mountpoint" <<'SH'
#!/usr/bin/env bash
[ "$1" = -q ] && shift
[ -f "$PT_FAKE_MOUNTS" ] && awk -v d="$1" '$2 == d { f = 1 } END { exit !f }' "$PT_FAKE_MOUNTS"
SH
# df of a directory: a fake filesystem of PT_FAKE_FS_SIZE bytes, used = the
# apparent size of what is under PT_FAKE_FS_ROOT (or PT_FAKE_FS_USED).
cat > "$TMP/bin/df" <<'SH'
#!/usr/bin/env bash
used="${PT_FAKE_FS_USED:-$(du -sb --apparent-size "$PT_FAKE_FS_ROOT" | cut -f1)}"
echo "1B-blocks Avail"; echo "$PT_FAKE_FS_SIZE $((PT_FAKE_FS_SIZE - used))"
SH
# fallocate: a sparse file of the size (the test disk need not hold it).
cat > "$TMP/bin/fallocate" <<'SH'
#!/usr/bin/env bash
echo "$*" >> "$PT_FAKE_FALLOCATE_LOG"
[ "$1" = -l ] && truncate -s "$2" "$3"
SH
# mkfs.ext4: its arguments logged, then the real one where there is one.
real_mkfs="$(command -v mkfs.ext4 || true)"
cat > "$TMP/bin/mkfs.ext4" <<SH
#!/usr/bin/env bash
echo "\$*" >> "$TMP/mkfs.log"
if [ -n "$real_mkfs" ]; then exec "$real_mkfs" "\$@"; else touch "\${@: -1}"; fi
SH
printf '#!/usr/bin/env bash\nexit 0\n' > "$TMP/bin/dpkg"
printf '#!/usr/bin/env bash\necho "$*" >> "$PT_FAKE_SYSTEMCTL_LOG"\n' > "$TMP/bin/systemctl"
chmod +x "$TMP/bin/"*
export PATH="$TMP/bin:$PATH" PT_NFT_BIN="$TMP/bin/nft" PT_FAKE_CHAIN="$TMP/chain" PT_SYSTEMCTL_BIN="$TMP/bin/systemctl"
export PT_FAKE_SYSTEMCTL_LOG="$TMP/systemctl.log" PT_FAKE_MOUNTS="$TMP/mounts" PT_FAKE_FALLOCATE_LOG="$TMP/fallocate.log"
export PT_APT_PROXY_SETTINGS="$TMP/etc/platinum/apt-proxy.env" PT_APT_PROXY_CONF_DIR="$TMP/etc/apt-cacher-ng"
export PT_SYSTEMD_DIR="$TMP/systemd" PT_HOST_ENV="$TMP/host.env" PT_APT_PROXY_OWNER="$(id -un)"
DATA="$TMP/data/apt-cacher-ng"
export PT_APT_PROXY_DATA_DIR="$DATA" PT_FAKE_FS_ROOT="$TMP/data"
mkdir -p "$TMP/data"
fresh_chain() { printf 'tcp dport { 22, 80, 443 } accept\nct state new drop\n' > "$PT_FAKE_CHAIN"; }

# ─── firewall ────────────────────────────────────────────────────────────────
fresh_chain
rule='iifname pt-br0 ip saddr 10.42.0.0/16 tcp dport 3142 ct state new accept comment "pt-apt-proxy"'
"$SCRIPT" --firewall >/dev/null
head -1 "$PT_FAKE_CHAIN" | grep -Fq "$rule" || fail "rule not first: $(cat "$PT_FAKE_CHAIN")"
before="$(cat "$PT_FAKE_CHAIN")"
"$SCRIPT" --firewall >/dev/null
[ "$before" = "$(cat "$PT_FAKE_CHAIN")" ] || fail "second run changed the chain"
PT_APT_PROXY_PORT=3143 "$SCRIPT" --firewall >/dev/null
grep -Fq 'tcp dport 3143 ct state new accept comment "pt-apt-proxy"' "$PT_FAKE_CHAIN" || fail "new port not live"
[ "$(grep -c pt-apt-proxy "$PT_FAKE_CHAIN")" = 1 ] || fail "duplicate rules"
rm -f "$PT_FAKE_CHAIN"
"$SCRIPT" --firewall | grep -q 'nothing to open' || fail "missing chain not tolerated"
if PT_APT_PROXY_PORT='3142; reboot' "$SCRIPT" --firewall 2>/dev/null; then fail "accepted a bad port"; fi

# ─── settings ────────────────────────────────────────────────────────────────
conf="$("$SCRIPT" --print-config)"
grep -qx 'BindAddress: 10.42.0.1' <<<"$conf" || fail "not on the bridge"
grep -qx 'Port: 3142' <<<"$conf" || fail "port"
grep -qx "CacheDir: $DATA" <<<"$conf" || fail "cache not in its volume's directory"
grep -qx 'ForceManaged: 1' <<<"$conf" || fail "serves arbitrary URLs"
grep -qx 'PassThroughPattern: ^\$' <<<"$conf" || fail "CONNECT tunnels not closed"
grep -q '^Remap-ubusec: security.ubuntu.com/ubuntu' <<<"$conf" || fail "security.ubuntu.com refused under ForceManaged"

# ─── install: the cache gets its own bounded volume ──────────────────────────
# A 1000 GiB data filesystem with 300 GiB used: a 20 GiB volume leaves 680 free,
# over the default reserve (10%, at least 50 GiB).
export PT_FAKE_FS_SIZE=$((1000 * GIB)) PT_FAKE_FS_USED=$((300 * GIB))
fresh_chain; echo 'PT_GUEST_HOST_TCP_PORTS=7470' > "$PT_HOST_ENV"
# An install from before the volume left a cache in the bare directory.
mkdir -p "$DATA/old"; echo stale > "$DATA/old/pkg.deb"
PT_APT_PROXY_PORT=3143 "$SCRIPT" >/dev/null || fail "install failed"
[ -f "$DATA.img" ] || fail "no cache volume image"
[ "$(stat -c %s "$DATA.img")" = $((20 * GIB)) ] || fail "volume is not the 20 GiB default: $(stat -c %s "$DATA.img")"
grep -qx -- "-l $((20 * GIB)) $DATA.img.new" "$PT_FAKE_FALLOCATE_LOG" || fail "volume not allocated up front: $(cat "$PT_FAKE_FALLOCATE_LOG")"
# mkfs discards by default, which would punch the allocation back out of the file.
grep -q -- '-E nodiscard' "$TMP/mkfs.log" || fail "mkfs discards the volume's allocation: $(cat "$TMP/mkfs.log")"
grep -qx "$DATA.img $DATA" "$PT_FAKE_MOUNTS" || fail "volume not mounted on the cache dir: $(cat "$PT_FAKE_MOUNTS" 2>/dev/null)"
grep -q 'loop' "$PT_FAKE_MOUNTS.opts" && grep -q 'nodev' "$PT_FAKE_MOUNTS.opts" && grep -q 'noexec' "$PT_FAKE_MOUNTS.opts" || fail "mount options $(cat "$PT_FAKE_MOUNTS.opts")"
[ ! -e "$DATA/old/pkg.deb" ] || fail "old cache left on the data filesystem under the mount"
if command -v dumpe2fs >/dev/null 2>&1 && dumpe2fs -h "$DATA.img" >/dev/null 2>&1; then
  [ "$(dumpe2fs -h "$DATA.img" 2>/dev/null | sed -n 's/^Reserved block count: *//p')" = 0 ] || fail "volume keeps root-reserved blocks"
fi
grep -qx 'Port: 3143' "$PT_APT_PROXY_CONF_DIR/zz-platinum.conf" || fail "custom port not in the config"
grep -qx 'PT_GUEST_HOST_TCP_PORTS=7470,3143' "$PT_HOST_ENV" || fail "guest port: $(cat "$PT_HOST_ENV")"
dropin="$PT_SYSTEMD_DIR/apt-cacher-ng.service.d/platinum.conf"
grep -qx 'ExecStartPre=+/bin/bash /opt/platinum/infra/scripts/install-apt-proxy.sh --prestart' "$dropin" || fail "unit does not mount the volume before it starts: $(cat "$dropin")"
grep -qx 'ExecStart=/bin/bash /opt/platinum/infra/scripts/install-apt-proxy.sh --trim' "$PT_SYSTEMD_DIR/platinum-apt-proxy-trim.service" || fail "no trim service"
grep -qx 'OnUnitActiveSec=30s' "$PT_SYSTEMD_DIR/platinum-apt-proxy-trim.timer" || fail "no trim timer"
grep -qx 'enable --now platinum-apt-proxy-trim.timer' "$PT_FAKE_SYSTEMCTL_LOG" || fail "trim timer not enabled: $(cat "$PT_FAKE_SYSTEMCTL_LOG")"
grep -n 'stop apt-cacher-ng' "$PT_FAKE_SYSTEMCTL_LOG" | head -1 | grep -q '^1:' || fail "apt-cacher-ng not stopped before the volume goes in"

# The unit's hook, as systemd runs it (no PT_APT_PROXY_PORT in its environment),
# keeps the custom port: it is read back from the saved settings.
fresh_chain
env -u PT_APT_PROXY_PORT "$SCRIPT" --prestart >/dev/null || fail "prestart failed"
grep -Fq 'tcp dport 3143 ct state new accept comment "pt-apt-proxy"' "$PT_FAKE_CHAIN" || fail "restart hook lost the custom port: $(cat "$PT_FAKE_CHAIN")"
grep -q 'dport 3142' "$PT_FAKE_CHAIN" && fail "restart hook opened the default port"
[ "$(grep -c "$DATA" "$PT_FAKE_MOUNTS")" = 1 ] || fail "prestart mounted twice"
# A reinstall without the variable keeps it too; the environment still wins.
env -u PT_APT_PROXY_PORT "$SCRIPT" >/dev/null
grep -qx 'Port: 3143' "$PT_APT_PROXY_CONF_DIR/zz-platinum.conf" || fail "reinstall dropped the custom port"
PT_APT_PROXY_PORT=3144 "$SCRIPT" --print-config | grep -qx 'Port: 3144' || fail "environment does not override the saved port"

# The hook never creates the volume and never starts without it.
: > "$PT_FAKE_MOUNTS"; mv "$DATA.img" "$TMP/img.bak"
if "$SCRIPT" --prestart >/dev/null 2>&1; then fail "started without a cache volume"; fi
mv "$TMP/img.bak" "$DATA.img"
printf '#!/usr/bin/env bash\nexit 32\n' > "$TMP/bin/mount"
if "$SCRIPT" --prestart >/dev/null 2>&1; then fail "started with the volume unmounted"; fi

# The host reserve: no volume that would leave the data filesystem under it.
R="$TMP/r"; mkdir -p "$R"
run_r() { PT_APT_PROXY_SETTINGS="$R/s.env" PT_APT_PROXY_DATA_DIR="$R/apt" PT_FAKE_FS_ROOT="$R" "$SCRIPT" "$@"; }
if PT_FAKE_FS_USED=$((940 * GIB)) run_r >/dev/null 2>&1; then fail "allocated into the host reserve (default 10%)"; fi
[ ! -e "$R/apt.img" ] && [ ! -e "$R/apt.img.new" ] || fail "refused install left an image"
if PT_FAKE_FS_SIZE=$((200 * GIB)) PT_FAKE_FS_USED=$((140 * GIB)) run_r >/dev/null 2>&1; then fail "allocated into the 50 GiB floor"; fi
if PT_FAKE_FS_USED=$((500 * GIB)) PT_APT_PROXY_RESERVE_GB=490 run_r >/dev/null 2>&1; then fail "ignored PT_APT_PROXY_RESERVE_GB"; fi
for bad in PT_APT_PROXY_MAX_GB=0 PT_APT_PROXY_MAX_GB=1x PT_APT_PROXY_FREE_PCT=40 PT_APT_PROXY_RESERVE_GB=-1; do
  if env "$bad" "$SCRIPT" --print-config >/dev/null 2>&1; then fail "accepted $bad"; fi
done

# ─── trim: room is kept in the volume ────────────────────────────────────────
T="$TMP/t"; mkdir -p "$T/apt/ubuntu/pool" "$T/apt/_xstore"
echo "x $T/apt" > "$TMP/tmounts"
for i in 1 2 3 4 5 6 7 8; do
  head -c $((1024 * 1024)) /dev/zero > "$T/apt/ubuntu/pool/p$i.deb"; echo h > "$T/apt/ubuntu/pool/p$i.deb.head"
  touch -a -d "2026-01-0$i" "$T/apt/ubuntu/pool/p$i.deb"
done
head -c $((1024 * 1024)) /dev/zero > "$T/apt/_xstore/state"; touch -a -d 2025-01-01 "$T/apt/_xstore/state"
truncate -s 4096 "$T/apt.img"; : > "$PT_FAKE_FALLOCATE_LOG"
run_t() { PT_FAKE_MOUNTS="$TMP/tmounts" PT_APT_PROXY_SETTINGS="$T/s.env" PT_APT_PROXY_DATA_DIR="$T/apt" PT_FAKE_FS_ROOT="$T/apt" PT_FAKE_FS_USED= "$SCRIPT" --trim; }
# 10 MiB volume, ~9 MiB used: under 15% free, so it trims to 30% free (3 MiB):
# the oldest-read files first, each with its .head; apt-cacher-ng's state stays.
PT_FAKE_FS_SIZE=$((10 * 1024 * 1024)) run_t >/dev/null
# Every run first allocates the image's holes again (a discard punches them).
grep -qx -- "-l 4096 $T/apt.img" "$PT_FAKE_FALLOCATE_LOG" || fail "trim does not re-allocate the image: $(cat "$PT_FAKE_FALLOCATE_LOG")"
for i in 1 2; do [ ! -e "$T/apt/ubuntu/pool/p$i.deb" ] && [ ! -e "$T/apt/ubuntu/pool/p$i.deb.head" ] || fail "p$i (oldest) kept"; done
for i in 4 5 6 7 8; do [ -e "$T/apt/ubuntu/pool/p$i.deb" ] || fail "p$i (newer) removed"; done
[ -e "$T/apt/_xstore/state" ] || fail "trim removed apt-cacher-ng's own state"
avail=$(( 10 * 1024 * 1024 - $(du -sb --apparent-size "$T/apt" | cut -f1) ))
(( avail * 100 >= 10 * 1024 * 1024 * 30 )) || fail "trim stopped at $avail bytes free"
left="$(ls "$T/apt/ubuntu/pool" | wc -l)"
PT_FAKE_FS_SIZE=$((10 * 1024 * 1024)) run_t >/dev/null
[ "$(ls "$T/apt/ubuntu/pool" | wc -l)" = "$left" ] || fail "trimmed with enough room"
# Not mounted: nothing is touched.
: > "$TMP/tmounts"
PT_FAKE_FS_SIZE=$((1024 * 1024)) run_t | grep -q 'not mounted' || fail "trim ran on an unmounted dir"
[ "$(ls "$T/apt/ubuntu/pool" | wc -l)" = "$left" ] || fail "trim deleted from an unmounted dir"

# ─── every custom setting survives: the trim timer and a reinstall ───────────
# The timer and a reinstall run with no PT_APT_PROXY_* in their environment, so
# a custom size, reserve or trim threshold has to come back from the saved file.
U="$TMP/u"; mkdir -p "$U/apt"; echo "$U/apt.img $U/apt" > "$TMP/umounts"
run_u() { env -u PT_APT_PROXY_PORT PT_FAKE_MOUNTS="$TMP/umounts" PT_APT_PROXY_SETTINGS="$U/s.env" PT_APT_PROXY_DATA_DIR="$U/apt" "$@"; }
fresh_chain
run_u PT_FAKE_FS_ROOT="$U" PT_APT_PROXY_PORT=3145 PT_APT_PROXY_MAX_GB=2 PT_APT_PROXY_RESERVE_GB=60 \
  PT_APT_PROXY_FREE_PCT=20 PT_APT_PROXY_TRIM_PCT=50 "$SCRIPT" >/dev/null || fail "custom install failed"
for kv in PT_APT_PROXY_PORT=3145 PT_APT_PROXY_MAX_GB=2 PT_APT_PROXY_RESERVE_GB=60 PT_APT_PROXY_FREE_PCT=20 PT_APT_PROXY_TRIM_PCT=50; do
  grep -qx "$kv" "$U/s.env" || fail "$kv not saved: $(cat "$U/s.env")"
done
out="$(run_u PT_FAKE_FS_ROOT="$U" "$SCRIPT")" || fail "reinstall failed"
grep -q 'not 20' <<<"$out" && fail "reinstall forgot the custom size: $out"
grep -qx PT_APT_PROXY_MAX_GB=2 "$U/s.env" && grep -qx PT_APT_PROXY_RESERVE_GB=60 "$U/s.env" || fail "reinstall dropped saved settings: $(cat "$U/s.env")"
# 10 MiB volume with 18% free: over the default 15% (no trim), under the saved 20%.
mkdir -p "$U/apt/ubuntu/pool"
for i in 1 2 3 4 5 6 7 8; do head -c $((1024 * 1024)) /dev/zero > "$U/apt/ubuntu/pool/p$i.deb"; touch -a -d "2026-01-0$i" "$U/apt/ubuntu/pool/p$i.deb"; done
head -c $((200 * 1024)) /dev/zero > "$U/apt/ubuntu/pool/pad"; touch -a -d 2026-02-01 "$U/apt/ubuntu/pool/pad"
run_u PT_FAKE_FS_ROOT="$U/apt" PT_FAKE_FS_USED= PT_FAKE_FS_SIZE=$((10 * 1024 * 1024)) "$SCRIPT" --trim >/dev/null
[ ! -e "$U/apt/ubuntu/pool/p1.deb" ] || fail "trim timer ignored the saved PT_APT_PROXY_FREE_PCT"
avail=$(( 10 * 1024 * 1024 - $(du -sb --apparent-size "$U/apt" | cut -f1) ))
(( avail * 100 >= 10 * 1024 * 1024 * 50 )) || fail "trim timer ignored the saved PT_APT_PROXY_TRIM_PCT: $avail bytes free"

# ─── install-runner-cache.sh opt-in ─────────────────────────────────────────
rc="$ROOT/infra/scripts/install-runner-cache.sh"
grep -q '\[ "${PT_APT_PROXY:-0}" = 1 \] || return 0' "$rc" || fail "apt proxy not opt-in"
grep -q 'infra/scripts/install-apt-proxy.sh"' "$rc" || fail "runner cache install does not run the apt proxy install"

echo "install-apt-proxy: ok"
