# shellcheck shell=bash
# Shared defaults and helpers for the Azure Storage relay scripts.
# Sourced by host-setup.sh, relay-setup.sh, azure-prefixes.sh and
# healthcheck.sh. Every value can be overridden from the environment or from
# the saved config file (AZR_ETC/host.conf or AZR_ETC/relay.conf).

: "${AZR_ETC:=/etc/azure-relay}"          # config, keys, prefix list
: "${AZR_LIB:=/usr/local/lib/azure-relay}" # installed copies of these scripts
: "${AZR_RUN:=/run/azure-relay}"          # health-check state
: "${AZR_SYSTEMD_DIR:=/etc/systemd/system}"
: "${AZR_NO_SYSTEMD:=0}"                  # 1 = never touch systemd (tests, containers)

: "${AZR_IFACE:=azr0}"                    # WireGuard interface, both ends
: "${AZR_TUN_RELAY:=10.250.77.1}"         # tunnel address of the relay
: "${AZR_TUN_HOST:=10.250.77.2}"          # tunnel address of the host
: "${AZR_TUN_BITS:=30}"
: "${AZR_WG_PORT:=51820}"                 # relay UDP listen port
: "${AZR_MTU:=1420}"                      # 1500 - 80 (IPv6 outer worst case)
: "${AZR_PROXY_PORT:=15001}"              # relay splice proxy (tunnel side only)
: "${AZR_PROXY_PORTS:=80,443}"            # TCP ports the relay terminates
: "${AZR_TABLE:=7120}"                    # host routing table for the tunnel
: "${AZR_RULE_PRIO:=5300}"                # host ip rule priority
: "${AZR_MARK:=0x7a000000}"               # host fwmark; top byte only, so it
: "${AZR_MARK_MASK:=0xff000000}"          #   never collides with Tailscale's 0xff0000
: "${AZR_NFT_TABLE:=azure_relay}"         # our own nft table (family inet)
: "${AZR_SERVICE_TAG:=Storage}"           # Service Tag(s), comma separated
: "${AZR_MIN_PREFIXES:=50}"               # refuse a suspiciously short list
: "${AZR_WG_DIR:=/etc/wireguard}"         # WireGuard key dir; Ubuntu's AppArmor
                                          #   profile for wg only lets it read here
: "${AZR_VM_SUBNETS:=10.42.0.0/16}"       # host: VM subnets, CIDR or CIDR@IFNAME
                                          #   (plain CIDR = first VM bridge)
: "${AZR_RELAY_GITHUB:=0}"                # host: also relay GitHub's git+web ranges
: "${AZR_GITHUB_META_KEYS:=git,web}"      # which api.github.com/meta lists
: "${AZR_GITHUB_MIN_PREFIXES:=3}"

AZR_PREFIX_FILE="${AZR_PREFIX_FILE:-$AZR_ETC/prefixes-v4.txt}"
AZR_GITHUB_PREFIX_FILE="${AZR_GITHUB_PREFIX_FILE:-$AZR_ETC/prefixes-github-v4.txt}"

log()  { printf '%s azure-relay: %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
warn() { log "WARN: $*"; }
die()  { log "ERROR: $*"; exit 1; }

need_root() { [ "$(id -u)" -eq 0 ] || die "run as root"; }
need_cmd()  { local c; for c in "$@"; do command -v "$c" >/dev/null 2>&1 || die "missing command: $c"; done; }

# Load a saved KEY=VALUE config if present. It overrides the defaults above;
# command-line flags, parsed afterwards, override it.
load_conf() {
  local f="$1"
  [ -r "$f" ] || return 0
  # shellcheck disable=SC1090
  . "$f"
}

# Write KEY=VALUE lines for the named variables, atomically, mode 0644.
save_conf() {
  local f="$1"; shift
  local tmp v
  tmp="$(mktemp "$f.XXXXXX")"
  {
    echo "# Written by infra/runner-relay; edit and re-run install to apply."
    for v in "$@"; do printf '%s=%q\n' "$v" "${!v}"; done
  } >"$tmp"
  chmod 0644 "$tmp"
  mv -f "$tmp" "$f"
}

have_systemd() { [ "$AZR_NO_SYSTEMD" != 1 ] && [ -d /run/systemd/system ]; }

# WireGuard private key. It lives in AZR_WG_DIR (/etc/wireguard), not in
# AZR_ETC: from Ubuntu 25.04 on, the AppArmor profile for /usr/bin/wg only
# allows "rw @{etc_rw}/wireguard/{,**}", and AppArmor also revalidates file
# descriptors inherited across exec, so even "wg pubkey <file" fails for a
# key anywhere else.
wg_key_path() { echo "$AZR_WG_DIR/$AZR_IFACE.key"; }
legacy_wg_key() { echo "$AZR_ETC/wg.key"; }   # where releases before this one kept it

# Generate the key once (or move a legacy key over, keeping the same public
# key so the other side needs no change); print only the public key.
ensure_wg_key() {
  local key legacy
  key="$(wg_key_path)"; legacy="$(legacy_wg_key)"
  [ -d "$AZR_WG_DIR" ] || (umask 077; mkdir -p "$AZR_WG_DIR")
  if [ ! -s "$key" ] && [ -s "$legacy" ]; then
    install -m 0600 "$legacy" "$key"
    rm -f "$legacy"
    log "moved WireGuard key $legacy -> $key (AppArmor allows wg to read only $AZR_WG_DIR)"
  fi
  if [ ! -s "$key" ]; then
    (umask 077; wg genkey >"$key.new")
    mv -f "$key.new" "$key"
  fi
  chmod 0600 "$key"
  local pub
  pub="$(wg pubkey <"$key")" || die "wg could not read $key (AppArmor? see docs/internal/azure-relay.md)"
  [ -n "$pub" ] || die "empty WireGuard key at $key"
  echo "$pub"
}

# After "wg set ... private-key": prove the kernel got the key. A wg denied
# by AppArmor can leave the interface without one.
wg_check_key() {
  local want got
  want="$(wg pubkey <"$(wg_key_path)" 2>/dev/null)" || want=""
  got="$(wg show "$AZR_IFACE" public-key 2>/dev/null)" || got=""
  if [ -z "$want" ] || [ "$want" != "$got" ]; then
    die "$AZR_IFACE has public key '${got:-none}', want '${want:-unreadable}'; wg could not load $(wg_key_path) (AppArmor? see docs/internal/azure-relay.md)"
  fi
}

# If an AppArmor profile confines wg, the key must be under /etc/wireguard/.
apparmor_check() {
  local prof=/sys/kernel/security/apparmor/profiles
  [ -r "$prof" ] || return 0
  grep -qE '^wg \((enforce|complain)\)' "$prof" || return 0
  case "$(wg_key_path)" in
    /etc/wireguard/*) ;;
    *) die "AppArmor confines wg and only lets it read /etc/wireguard/; AZR_WG_DIR=$AZR_WG_DIR will not work" ;;
  esac
}

# The interface carrying the default route (the uplink).
default_uplink() { ip -4 route show default | awk '{for (i=1;i<NF;i++) if ($i=="dev") {print $(i+1); exit}}'; }

# --- VM return path (host side) ----------------------------------------
# Hosts running Tailscale set net.ipv4.conf.all.src_valid_mark=1, so the
# reverse-path check for a VM packet uses the packet's fwmark. A marked VM
# packet's reverse lookup then goes through our ip rule into AZR_TABLE; with
# only "default dev azr0" there, the way back to the VM points at the tunnel,
# strict rp_filter on the VM bridge drops the packet, and every VM loses
# Azure Storage. So AZR_TABLE also carries the VM subnets via their bridge.

# "NET DEV" lines: configured AZR_VM_SUBNETS plus each VM bridge's own
# connected routes from main (so a subnet added to the bridge is covered).
vm_return_routes() {
  local first="${AZR_VM_BRIDGES%% *}" s dev b
  [ -n "$first" ] || return 0
  {
    for s in $AZR_VM_SUBNETS; do
      case "$s" in *@*) dev="${s#*@}"; s="${s%@*}" ;; *) dev="$first" ;; esac
      echo "$s $dev"
    done
    for b in $AZR_VM_BRIDGES; do
      ip -4 route show table main dev "$b" scope link 2>/dev/null \
        | awk -v d="$b" '$1 ~ /^[0-9.]+(\/[0-9]+)?$/ {print $1, d}'
    done
  } | sort -u
}

link_up() { ip link show "$1" up 2>/dev/null | grep -q .; }

# (Re-)add the VM subnet routes to AZR_TABLE. Routes on a missing or down
# bridge are skipped: the kernel drops them with the link anyway, and no VM
# traffic arrives from it. Fails only if an up bridge cannot get its route.
ensure_vm_routes() {
  local net dev rc=0
  while read -r net dev; do
    [ -n "$net" ] || continue
    link_up "$dev" || continue
    ip -4 route replace "$net" dev "$dev" table "$AZR_TABLE" proto static 2>/dev/null \
      || { warn "could not add $net dev $dev to table $AZR_TABLE"; rc=1; }
  done < <(vm_return_routes)
  return "$rc"
}

# shellcheck disable=SC2086  # split on dots
ip2int() { local IFS=.; set -- $1; echo $(( ($1 << 24) | ($2 << 16) | ($3 << 8) | $4 )); }
int2ip() { echo "$(( ($1 >> 24) & 255 )).$(( ($1 >> 16) & 255 )).$(( ($1 >> 8) & 255 )).$(( $1 & 255 ))"; }

# A non-local address inside NET to stand in for a VM (last usable address).
vm_probe_ip() {
  local net="${1%/*}" bits="${1#*/}" n ip
  [ "$bits" = "$1" ] && bits=32
  n=$(( $(ip2int "$net") | ((1 << (32 - bits)) - 1) ))
  [ "$bits" -lt 31 ] && n=$(( n - 1 ))
  ip="$(int2ip "$n")"
  if ip -4 addr show | grep -q "inet $ip/"; then ip="$(int2ip $(( n - 1 )))"; fi
  echo "$ip"
}

# An address in the relayed set, for route lookups.
relayed_probe_dst() {
  grep -hvE '^\s*(#|$)' "$AZR_PREFIX_FILE" 2>/dev/null | head -n 1 | cut -d/ -f1
}

# Ask the kernel to route a marked packet from a VM address on each VM bridge
# to a relayed address, exactly as an arriving VM packet would be (this runs
# the reverse-path check, src_valid_mark and all). Healthy = it would leave
# through the tunnel. Prints one line per check; fails if any check fails.
vm_path_check() {
  local dst net dev src out rc=0
  dst="$(relayed_probe_dst)"
  [ -n "$dst" ] || { echo "vm-path: no prefix list"; return 1; }
  while read -r net dev; do
    [ -n "$net" ] || continue
    if ! link_up "$dev"; then echo "vm-path: $dev absent or down, skipped"; continue; fi
    src="$(vm_probe_ip "$net")"
    if out="$(ip -4 route get "$dst" from "$src" iif "$dev" mark "$AZR_MARK" 2>&1)" \
       && printf '%s\n' "$out" | grep -qE " dev $AZR_IFACE( |\$)"; then
      echo "vm-path: ok   $src ($dev) -> $dst leaves via $AZR_IFACE"
    else
      echo "vm-path: FAIL $src ($dev) -> $dst: $(printf '%s' "$out" | head -n 1)"
      rc=1
    fi
  done < <(vm_return_routes)
  return "$rc"
}

nft_table_exists() { nft list table inet "$AZR_NFT_TABLE" >/dev/null 2>&1; }

nft_delete_table() {
  if nft_table_exists; then nft delete table inet "$AZR_NFT_TABLE"; fi
}

# Install a copy of the scripts into AZR_LIB so units do not depend on the
# checkout they were run from.
install_lib() {
  local src="$1"
  mkdir -p "$AZR_LIB"
  install -m 0755 "$src"/host-setup.sh "$src"/relay-setup.sh "$src"/azure-prefixes.sh \
    "$src"/healthcheck.sh "$src"/splice-proxy.py "$AZR_LIB"/
  install -m 0644 "$src"/lib.sh "$AZR_LIB"/
}
