#!/usr/bin/env bash
# THE APT PROXY ON THIS HOST (apt-cacher-ng).
#
# A pull-through cache of the public Ubuntu and Debian archives for the runner
# VMs on this host, listening on the sandbox bridge (10.42.0.1:3142), so the
# packages every job installs come from the host's disk instead of crossing
# the uplink again. Opt-in: only hosts that run runner VMs need it, and
# install-runner-cache.sh runs this with PT_APT_PROXY=1.
#
#   install-apt-proxy.sh                 install or update, then (re)start it
#   install-apt-proxy.sh --prestart      mount the cache volume, then the input rule
#                                        (the unit's ExecStartPre; never creates the volume)
#   install-apt-proxy.sh --firewall      the host input rule only
#   install-apt-proxy.sh --trim          free space in the cache volume (the trim timer)
#   install-apt-proxy.sh --print-config  the apt-cacher-ng settings this installs
#
# Runner VMs use it when runners.caches.aptProxy is http://10.42.0.1:3142 on the
# control plane (runners/caches.ts). In the VM (run-job.sh ci_apt_proxy) apt
# asks a detect script before each run, which names the proxy only for the
# stock Ubuntu and Debian http:// archives (it answers 403 to any other host)
# and only while its acng-report.html answers HTTP 200 within 1 s; otherwise
# DIRECT. A proxy that is down, hung or failing costs a second, never a failed
# install. https:// sources always go directly; containers are not changed.
#
# What it serves: ForceManaged, so only the archives apt-cacher-ng knows
# (archive.ubuntu.com and its mirrors, security.ubuntu.com, deb.debian.org and
# its mirrors), never an arbitrary URL; no CONNECT tunnels (PassThroughPattern
# matches nothing), so https:// sources go directly from the VM. Every file is
# fetched by the proxy itself and apt checks each one against the archive's
# signed index, so a guest cannot put content in the cache for another.
#
# Disk: guests decide what goes in this cache, so it never writes to the
# filesystem that holds the VMs, snapshots and volumes. It lives in its own
# ext4 volume, a fully allocated image file (/var/platinum/data/apt-cacher-ng.img,
# PT_APT_PROXY_MAX_GB, default 20) loop-mounted on the cache directory:
#   - a byte limit: the cache can never use more than the image's size, and the
#     image never grows after install (fallocate, not a sparse file);
#   - a free-space reserve on the host: install refuses to allocate the image
#     unless the data filesystem keeps PT_APT_PROXY_RESERVE_GB free after it
#     (default: 10% of that filesystem, at least 50 GiB);
#   - a free-space reserve in the volume: a timer (--trim, every 30 s) re-allocates
#     anything a discard punched out of the image, and deletes
#     the least recently used files once less than PT_APT_PROXY_FREE_PCT (15)
#     is free, until PT_APT_PROXY_TRIM_PCT (30) is, so the cache keeps room to
#     store new files. apt-cacher-ng's daily expiry still removes files the
#     archives no longer list. A burst that fills the volume between two trims
#     cuts that download short (apt-cacher-ng 3.7.4 answered 200 and stopped
#     the body at ENOSPC), which apt sees as a failed fetch: size the volume
#     well above what the host's runners fetch new in 30 s.
# The unit starts only with the volume mounted (--prestart fails otherwise), so
# apt-cacher-ng never falls back to writing into the bare directory.
#
# Settings: every PT_APT_PROXY_* value an install used is kept in
# /etc/platinum/apt-proxy.env and read back by every later run (the unit's
# hook, the trim timer, a reinstall) for any value not set in the environment,
# so a custom port or size survives a restart and a reinstall.
#
# Guests reach the port only through two input chains, and both are opened:
#   - pt_guest_in (host-agent): PT_GUEST_HOST_TCP_PORTS in host.env gets the port.
#     The agent reads it at start: restart it once after the first install.
#   - the host's own input chain (01-bootstrap.sh), where it exists: one tagged
#     rule for the bridge subnet, re-asserted on every start of the unit.
set -euo pipefail

MODE="${1:-install}"
NFT="${PT_NFT_BIN:-nft}"
HOST_ENV="${PT_HOST_ENV:-/etc/platinum/host.env}"
SETTINGS="${PT_APT_PROXY_SETTINGS:-/etc/platinum/apt-proxy.env}"
CONF_DIR="${PT_APT_PROXY_CONF_DIR:-/etc/apt-cacher-ng}"
UNIT_DIR="${PT_SYSTEMD_DIR:-/etc/systemd/system}"
SYSTEMCTL="${PT_SYSTEMCTL_BIN:-systemctl}"
DATA_DIR="${PT_APT_PROXY_DATA_DIR:-/var/platinum/data/apt-cacher-ng}"
IMAGE="$DATA_DIR.img"
OWNER="${PT_APT_PROXY_OWNER:-apt-cacher-ng}"
SCRIPT_PATH="/opt/platinum/infra/scripts/install-apt-proxy.sh"
BRIDGE="pt-br0"
BRIDGE_IP="10.42.0.1"
SUBNET="10.42.0.0/16"
TAG="pt-apt-proxy"
GIB=$((1024 * 1024 * 1024))
log() { echo "install-apt-proxy: $*"; }
die() { echo "install-apt-proxy: $*" >&2; exit 2; }

# The saved settings, for every value the environment does not set.
SAVED_KEYS="PT_APT_PROXY_PORT PT_APT_PROXY_MAX_GB PT_APT_PROXY_RESERVE_GB PT_APT_PROXY_FREE_PCT PT_APT_PROXY_TRIM_PCT"
if [ -r "$SETTINGS" ]; then
  while IFS='=' read -r k v; do
    case " $SAVED_KEYS " in *" $k "*) [ -n "${!k+x}" ] || export "$k=$v" ;; esac
  done < "$SETTINGS"
fi
PORT="${PT_APT_PROXY_PORT:-3142}"
MAX_GB="${PT_APT_PROXY_MAX_GB:-20}"
RESERVE_GB="${PT_APT_PROXY_RESERVE_GB:-}"
FREE_PCT="${PT_APT_PROXY_FREE_PCT:-15}"
TRIM_PCT="${PT_APT_PROXY_TRIM_PCT:-30}"

if ! [[ "$PORT" =~ ^[0-9]{2,5}$ ]] || (( PORT < 1024 || PORT > 65535 )); then
  die "PT_APT_PROXY_PORT must be 1024-65535, got '$PORT'"
fi
[[ "$MAX_GB" =~ ^[0-9]{1,5}$ ]] && (( MAX_GB >= 1 )) || die "PT_APT_PROXY_MAX_GB must be a whole number of GiB >= 1, got '$MAX_GB'"
[ -z "$RESERVE_GB" ] || [[ "$RESERVE_GB" =~ ^[0-9]{1,6}$ ]] || die "PT_APT_PROXY_RESERVE_GB must be a whole number of GiB, got '$RESERVE_GB'"
[[ "$FREE_PCT" =~ ^[0-9]{1,2}$ ]] && [[ "$TRIM_PCT" =~ ^[0-9]{1,2}$ ]] && (( FREE_PCT >= 1 && TRIM_PCT > FREE_PCT )) \
  || die "PT_APT_PROXY_FREE_PCT (1-98) must be below PT_APT_PROXY_TRIM_PCT (2-99), got '$FREE_PCT' and '$TRIM_PCT'"

config() {
  cat <<CONF
# Platinum (infra/scripts/install-apt-proxy.sh): the runner VMs' apt proxy.
# CacheDir is its own volume ($IMAGE), mounted by the unit's ExecStartPre.
CacheDir: $DATA_DIR
BindAddress: $BRIDGE_IP
Port: $PORT
# Only the archives apt-cacher-ng knows, never an arbitrary URL, and no CONNECT.
ForceManaged: 1
PassThroughPattern: ^\$
# security.ubuntu.com is in none of the stock Ubuntu mirror lists.
Remap-ubusec: security.ubuntu.com/ubuntu ; security.ubuntu.com/ubuntu
# Files the archives stopped listing go after 4 days.
ExThreshold: 4
CONF
}

# The unit drop-in and the trim timer.
unit_dropin() {
  cat <<UNIT
[Unit]
After=platinum-network.service
[Service]
SupplementaryGroups=platinum
ExecStartPre=+/bin/bash $SCRIPT_PATH --prestart
Restart=on-failure
RestartSec=5
UNIT
}
trim_service() {
  cat <<UNIT
[Unit]
Description=Platinum apt proxy: keep free space in its cache volume
[Service]
Type=oneshot
ExecStart=/bin/bash $SCRIPT_PATH --trim
UNIT
}
trim_timer() {
  cat <<UNIT
[Unit]
Description=Platinum apt proxy: keep free space in its cache volume
[Timer]
OnBootSec=1min
OnUnitActiveSec=30s
AccuracySec=5s
[Install]
WantedBy=timers.target
UNIT
}

# "<size> <avail>" in bytes of the filesystem holding $1.
fs_bytes() { df -B1 --output=size,avail "$1" | tail -1 | awk '{ print $1, $2 }'; }

# The cache volume. create: allocate and format it if missing, within the host
# reserve. Then mount it on DATA_DIR (unless it already is).
volume() {
  local create="$1"
  if [ ! -f "$IMAGE" ]; then
    [ "$create" = create ] || die "no cache volume $IMAGE: run install-apt-proxy.sh to create it"
    local size avail reserve want=$((MAX_GB * GIB))
    read -r size avail < <(fs_bytes "$(dirname "$IMAGE")")
    if [ -n "$RESERVE_GB" ]; then reserve=$((RESERVE_GB * GIB)); else
      reserve=$((size / 10)); (( reserve >= 50 * GIB )) || reserve=$((50 * GIB))
    fi
    if (( avail - want < reserve )); then
      die "a ${MAX_GB} GiB cache volume would leave $(( (avail - want) / GIB )) GiB free on $(dirname "$IMAGE"), under its $((reserve / GIB)) GiB reserve: lower PT_APT_PROXY_MAX_GB or free space"
    fi
    fallocate -l "$want" "$IMAGE.new" || { rm -f "$IMAGE.new"; die "cannot allocate $IMAGE (fallocate): the cache needs a fully allocated volume"; }
    # nodiscard: mkfs would otherwise punch the allocation back out of the file.
    mkfs.ext4 -q -F -m 0 -E nodiscard -L pt-apt-cache "$IMAGE.new" >/dev/null || { rm -f "$IMAGE.new"; die "mkfs.ext4 $IMAGE failed"; }
    chmod 0600 "$IMAGE.new" && mv -f "$IMAGE.new" "$IMAGE"
    log "cache volume $IMAGE: ${MAX_GB} GiB, allocated"
  else
    local have=$(( $(stat -c %s "$IMAGE") / GIB ))
    [ "$create" != create ] || [ "$have" = "$MAX_GB" ] || log "cache volume $IMAGE is ${have} GiB, not ${MAX_GB}: kept (to resize: stop apt-cacher-ng, unmount, remove it, reinstall)"
  fi
  mkdir -p "$DATA_DIR"
  if ! mountpoint -q "$DATA_DIR"; then
    if [ "$create" = create ] && [ -n "$(ls -A "$DATA_DIR")" ]; then
      # An install from before the volume kept the cache on the data filesystem.
      log "removing the old cache in $DATA_DIR from the data filesystem"
      find "$DATA_DIR" -mindepth 1 -delete
    fi
    mount -o loop,nodev,nosuid,noexec "$IMAGE" "$DATA_DIR" || die "cannot mount $IMAGE on $DATA_DIR"
    log "cache volume mounted on $DATA_DIR"
  fi
  mountpoint -q "$DATA_DIR" || die "$DATA_DIR is not a mount: apt-cacher-ng stays down"
  chown "$OWNER:$OWNER" "$DATA_DIR" && chmod 0750 "$DATA_DIR"
}

# Least recently read files first (relatime), each with its .head, until
# TRIM_PCT of the volume is free; nothing while FREE_PCT is. apt-cacher-ng's
# own state (_xstore, _actmp, ...) is left alone.
trim() {
  mountpoint -q "$DATA_DIR" || { log "trim: $DATA_DIR is not mounted"; return 0; }
  # A discard in the volume (fstrim.timer trims every mounted filesystem)
  # punches holes in the image; allocate them again, so the volume's bytes stay
  # set aside on the data filesystem. Data already written is not touched.
  fallocate -l "$(stat -c %s "$IMAGE")" "$IMAGE" || log "trim: cannot re-allocate $IMAGE"
  local size avail
  read -r size avail < <(fs_bytes "$DATA_DIR")
  if (( avail * 100 >= size * FREE_PCT )); then return 0; fi
  local need=$(( size * TRIM_PCT / 100 - avail )) freed=0 n=0 t s p
  local -a drop_cmd=(rm -f --)
  if [ "$(id -u)" -eq 0 ] && [ -n "${OWNER:-}" ] && [ "$OWNER" != "root" ]; then
    drop_cmd=(sudo -u "$OWNER" -- rm -f --)
  fi
  while IFS=' ' read -r -d '' t s p; do
    (( freed < need )) || break
    "${drop_cmd[@]}" "$p" "$p.head"
    freed=$((freed + s)); n=$((n + 1))
  done < <(find "$DATA_DIR" -mindepth 2 -type f ! -name '*.head' ! -path "$DATA_DIR/_*" ! -path "$DATA_DIR/lost+found/*" -printf '%A@ %s %p\0' | sort -zn)
  log "trim: removed $n files, $((freed / 1024 / 1024)) MiB, from $DATA_DIR"
}

# The host's input chain: accept new connections from the guest subnet on the
# bridge to the proxy port, ahead of the chain's closing drop. No chain:
# inbound is not filtered by it here, nothing to open.
firewall() {
  local listing
  if ! listing="$("$NFT" -a list chain inet platinum_filter input 2>/dev/null)"; then
    log "no inet platinum_filter input chain: nothing to open"; return 0
  fi
  if grep -F "comment \"$TAG\"" <<<"$listing" | grep -Fq "tcp dport $PORT "; then
    log "input already accepts tcp $PORT from $SUBNET on $BRIDGE"; return 0
  fi
  # A stale rule (another port) goes first.
  while read -r handle; do
    [ -n "$handle" ] && "$NFT" delete rule inet platinum_filter input handle "$handle"
  done < <(grep -F "comment \"$TAG\"" <<<"$listing" | sed -n 's/.*# handle \([0-9][0-9]*\).*/\1/p')
  if [ "$PORT" = "18048" ]; then
    echo "install-apt-proxy: PORT must not be vsock-rpc port 18048" >&2; exit 2
  fi
  local last_direct
  last_direct="$(grep -F 'comment "pt-direct-limit' <<<"$listing" | sed -n 's/.*# handle \([0-9][0-9]*\).*/\1/p' | tail -1 || true)"
  if [ -n "$last_direct" ]; then
    "$NFT" add rule inet platinum_filter input position "$last_direct" iifname "$BRIDGE" ip saddr "$SUBNET" tcp dport "$PORT" ct state new accept comment "\"$TAG\""
  else
    "$NFT" insert rule inet platinum_filter input iifname "$BRIDGE" ip saddr "$SUBNET" tcp dport "$PORT" ct state new accept comment "\"$TAG\""
  fi
  log "input now accepts tcp $PORT from $SUBNET on $BRIDGE"
}

# pt_guest_in: the port joins PT_GUEST_HOST_TCP_PORTS, whatever else is there.
guest_ports() {
  [ -f "$HOST_ENV" ] || { log "no $HOST_ENV: not a Platinum host?"; return 1; }
  local cur
  cur="$(sed -n 's/^PT_GUEST_HOST_TCP_PORTS=//p' "$HOST_ENV" | tail -1)"
  if tr ',' '\n' <<<"$cur" | tr -d ' ' | grep -qx "$PORT"; then
    log "host.env already offers tcp $PORT to guests"; return 0
  fi
  local next="${cur:+$cur,}$PORT"
  if grep -q '^PT_GUEST_HOST_TCP_PORTS=' "$HOST_ENV"; then
    sed -i "s/^PT_GUEST_HOST_TCP_PORTS=.*/PT_GUEST_HOST_TCP_PORTS=$next/" "$HOST_ENV"
  else
    echo "PT_GUEST_HOST_TCP_PORTS=$next" >> "$HOST_ENV"
  fi
  log "host.env PT_GUEST_HOST_TCP_PORTS=$next: restart platinum-host-agent once for its guest input chain to offer it"
}

package() {
  if dpkg -s apt-cacher-ng >/dev/null 2>&1; then log "apt-cacher-ng already installed"; return 0; fi
  # No tunnel for https:// (CONNECT), whatever the package would ask.
  echo "apt-cacher-ng apt-cacher-ng/tunnelenable boolean false" | debconf-set-selections
  DEBIAN_FRONTEND=noninteractive apt-get install -y -q apt-cacher-ng
}

# Atomic write of stdin to $1 with mode $2.
put() { cat > "$1.new" && chmod "$2" "$1.new" && mv -f "$1.new" "$1"; }

files() {
  install -d -m 0755 "$(dirname "$SETTINGS")"
  {
    echo "# Platinum apt proxy settings (install-apt-proxy.sh): read back by every run."
    echo "PT_APT_PROXY_PORT=$PORT"
    echo "PT_APT_PROXY_MAX_GB=$MAX_GB"
    [ -z "$RESERVE_GB" ] || echo "PT_APT_PROXY_RESERVE_GB=$RESERVE_GB"
    echo "PT_APT_PROXY_FREE_PCT=$FREE_PCT"
    echo "PT_APT_PROXY_TRIM_PCT=$TRIM_PCT"
  } | put "$SETTINGS" 0644
  install -d -m 0755 "$CONF_DIR"
  config | put "$CONF_DIR/zz-platinum.conf" 0644
  # /var/platinum is the platinum group's only; the bridge comes up with platinum-network.
  install -d -m 0755 "$UNIT_DIR/apt-cacher-ng.service.d"
  unit_dropin | put "$UNIT_DIR/apt-cacher-ng.service.d/platinum.conf" 0644
  trim_service | put "$UNIT_DIR/platinum-apt-proxy-trim.service" 0644
  trim_timer | put "$UNIT_DIR/platinum-apt-proxy-trim.timer" 0644
  "$SYSTEMCTL" daemon-reload
}

case "$MODE" in
  --prestart) volume mount; firewall ;;
  --firewall) firewall ;;
  --trim) trim ;;
  --print-config) config ;;
  install)
    package
    # The package starts it on its own default cache: stop it before the volume goes in.
    "$SYSTEMCTL" stop apt-cacher-ng || true
    volume create; files; guest_ports
    "$SYSTEMCTL" enable apt-cacher-ng
    "$SYSTEMCTL" restart apt-cacher-ng
    "$SYSTEMCTL" enable --now platinum-apt-proxy-trim.timer
    log "installed; health: curl -s -o /dev/null -w '%{http_code}' http://$BRIDGE_IP:$PORT/acng-report.html ; control plane: runners.caches.aptProxy = http://$BRIDGE_IP:$PORT" ;;
  *) echo "usage: install-apt-proxy.sh [--prestart|--firewall|--trim|--print-config]" >&2; exit 2 ;;
esac
