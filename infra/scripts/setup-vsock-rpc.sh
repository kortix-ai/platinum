#!/usr/bin/env bash
# Host-side vsock-rpc setup — the SINGLE source of truth for the CP↔host :18048
# control channel. Called by BOTH the one-command installer (server.ts /install.sh)
# and the standalone host-install.sh, so the two can never drift (a drift is
# exactly how the one-command silently shipped hosts with NO :18048 setup →
# proxy_reachable=false → scheduler-excluded). Idempotent.
#
# It does three things, after which the host is CP-reachable with NO operator step:
#   1. Self-signed ECDSA-P256 cert, basicConstraints=critical,CA:TRUE, SAN = this
#      host's IP(s). The CP pins each host cert as its own trust anchor; a CA:FALSE
#      cert is silently rejected by Bun's TLS client (the ~3-week waw-3 footgun).
#   2. Firewall :18048 to the CP IP only (L4 layer of the proxy's defence-in-depth).
#   3. POST the cert to the CP's bootstrap-authed /vsock-cert endpoint, which appends
#      it to the trust bundle and reloads it LIVE — the next 30 s reachability probe
#      then flips the host schedulable. This replaces the old manual "append the PEM
#      to PT_VSOCK_PROXY_CA + restart the CP" hand-off, whose omission was the silent
#      host-exclusion bug.
#
# Env:
#   PT_VSOCK_RPC_TOKEN  (required) shared secret, equals the CP's PT_VSOCK_PROXY_TOKEN
#   PT_CP_IP            (required) control-plane IP allowed to reach :18048
#   PT_API_URL          (for auto-trust) control-plane base URL for the cert POST; also
#                       recorded beside the cert, so enrolling with ANOTHER control
#                       plane later makes a fresh cert that one can pin
#   HOST_ID             (for auto-trust) this host's id (host_…)
#   PT_BOOTSTRAP_TOKEN  (for auto-trust) bootstrap token authenticating the POST
#   PUBLIC_IP           (optional) this host's public IP for the cert SAN; auto-detected if unset
#   PT_INTERNAL_IP      (optional) private-net IP, added to the SAN when set (CP may dial it)
#   PT_CP_PRIVATE_IPS   (optional) space-separated CP private IPv4s; each one on-link on
#                       PT_INTERNAL_IP's interface is allowed to :18048 too
#   PT_CP_EXTRA_IPS     (optional) space-separated public IPv4s of the region's OTHER control
#                       planes (a second CP node beside PT_CP_IP's), allowed to :18048 too
#   PT_EDGE_PORT        (optional) the edge proxy's port, default 80. :80 stays open to
#                       everyone (base ruleset). Any other port, used when :80 is taken
#                       on this machine, is the control plane's alone: it is firewalled
#                       to the same addresses as :18048, loopback excepted.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "setup-vsock-rpc: must run as root"; exit 1; }
: "${PT_VSOCK_RPC_TOKEN:?need PT_VSOCK_RPC_TOKEN = the CP PT_VSOCK_PROXY_TOKEN}"
: "${PT_CP_IP:?need PT_CP_IP = control-plane IP allowed to reach :18048}"
EDGE_PORT="${PT_EDGE_PORT:-80}"
case "$EDGE_PORT" in ''|*[!0-9]*) echo "setup-vsock-rpc: PT_EDGE_PORT must be a port number, got '$EDGE_PORT'"; exit 1 ;; esac
[ "$EDGE_PORT" -ge 1 ] && [ "$EDGE_PORT" -le 65535 ] || { echo "setup-vsock-rpc: PT_EDGE_PORT out of range: $EDGE_PORT"; exit 1; }
EDGE_PORT=$((10#$EDGE_PORT))
EDGE_FW=""   # set: the edge port is firewalled like :18048
[ "$EDGE_PORT" = 80 ] || [ "$EDGE_PORT" = 18048 ] || EDGE_FW=1

# PT_VSOCK_TLS_DIR / PT_NFTABLES_CONF: test seams only (host.env hard-codes the paths).
TLS_DIR="${PT_VSOCK_TLS_DIR:-/etc/platinum/tls}"
NFT_CONF="${PT_NFTABLES_CONF:-/etc/nftables.conf}"
VSOCK_CERT="$TLS_DIR/host-vsock.crt"
VSOCK_KEY="$TLS_DIR/host-vsock.key"
# The control plane this cert was set up for (PT_API_URL, no trailing slash).
VSOCK_CP="$TLS_DIR/host-vsock.control-plane"
mkdir -p "$TLS_DIR"
CUR_CP="${PT_API_URL:-}"; CUR_CP="${CUR_CP%/}"

# 1. Cert — idempotent: keep an existing one so re-runs don't churn the CP trust
# bundle, but ONLY while its SAN still covers every IP the CP might dial :18048 on
# (public IP, 127.0.0.1, PT_INTERNAL_IP). A missing one fails TLS with
# ERR_TLS_CERT_ALTNAME_INVALID and the host is silently excluded — e.g. a re-run
# that adds HOST_IP for a private/tailnet CP must reach the SAN, so then the cert
# is regenerated (and re-POSTed in step 3).
cert_san_ips() {
  openssl x509 -in "$VSOCK_CERT" -noout -text 2>/dev/null \
    | grep -oE 'IP Address:[0-9a-fA-F.:]+' | sed 's/^IP Address://'
}
PUBIP="${PUBLIC_IP:-$(curl -fsS --retry 3 https://api.ipify.org 2>/dev/null || echo)}"
WANT_IPS=()
[ -z "$PUBIP" ] || WANT_IPS+=("$PUBIP")
WANT_IPS+=(127.0.0.1)
# The one-command installer's explicit HOST_IP is both PUBLIC_IP and PT_INTERNAL_IP — list it once.
if [ -n "${PT_INTERNAL_IP:-}" ] && [ "$PT_INTERNAL_IP" != "$PUBIP" ]; then WANT_IPS+=("$PT_INTERNAL_IP"); fi
REGEN=""
if [ ! -s "$VSOCK_CERT" ] || [ ! -s "$VSOCK_KEY" ]; then
  REGEN="no cert yet"
else
  HAVE_IPS=" $(cert_san_ips | tr '\n' ' ')"
  for ip in "${WANT_IPS[@]}"; do
    case "$HAVE_IPS" in *" $ip "*) ;; *) REGEN="${REGEN:+$REGEN, }SAN lacks $ip" ;; esac
  done
  # Set up for another control plane: that one pinned it, this one never did,
  # and it may name addresses this one has not registered for the host. A cert
  # with no record predates it and is kept: a missing file is not a re-home.
  PREV_CP=$(cat "$VSOCK_CP" 2>/dev/null || true); PREV_CP="${PREV_CP%/}"
  if [ -n "$PREV_CP" ] && [ -n "$CUR_CP" ] && [ "$PREV_CP" != "$CUR_CP" ]; then
    REGEN="${REGEN:+$REGEN, }set up for $PREV_CP, now $CUR_CP"
  fi
fi
gen_cert() {
  [ -n "$PUBIP" ] || { echo "setup-vsock-rpc: could not determine public IP for the cert SAN — set PUBLIC_IP"; exit 1; }
  local san="" ip
  for ip in "${WANT_IPS[@]}"; do san="${san:+$san,}IP:$ip"; done
  ( umask 077
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
      -keyout "$VSOCK_KEY" -out "$VSOCK_CERT" \
      -subj '/CN=platinum-host-vsock-proxy' \
      -addext 'basicConstraints=critical,CA:TRUE' \
      -addext "subjectAltName=$san" \
      -days 825 )
  chmod 600 "$VSOCK_KEY"; chmod 644 "$VSOCK_CERT"
  echo "setup-vsock-rpc: generated $VSOCK_CERT (CA:TRUE, SAN $san; reason: $1)"
}
if [ -n "$REGEN" ]; then
  gen_cert "$REGEN"
else
  echo "setup-vsock-rpc: keeping existing $VSOCK_CERT (SAN already covers ${WANT_IPS[*]})"
fi
# Record the control plane now: from here on this cert is the one for it, and
# its own host agent republishes it there on every start.
[ -z "$CUR_CP" ] || { printf '%s\n' "$CUR_CP" > "$VSOCK_CP"; chmod 644 "$VSOCK_CP"; }

# 2. Firewall :18048 to the CP IP only. platinum_filter is built by 01-bootstrap;
# put the rules in a dedicated chain we flush each run (idempotent even if PT_CP_IP
# changed). Insert the jump BEFORE any default-deny in the input chain, else the
# probe SYN is dropped first → proxy_reachable=false.
nft list chain inet platinum_filter input >/dev/null 2>&1 \
  || nft add chain inet platinum_filter input '{ type filter hook input priority 0; policy accept; }'
nft list chain inet platinum_filter vsock_rpc >/dev/null 2>&1 \
  && nft flush chain inet platinum_filter vsock_rpc \
  || nft add chain inet platinum_filter vsock_rpc
# grep without -q in these pipelines: -q exits on the match, nft dies of SIGPIPE, and
# pipefail turns a hit into a miss (a second jump, or a dropped base ruleset).
if ! nft list chain inet platinum_filter input | grep 'jump vsock_rpc' >/dev/null; then
  drop_h=$(nft -a list chain inet platinum_filter input | grep -E 'ct state new.*drop|policy drop' | grep -oE 'handle [0-9]+' | awk '{print $2}' | head -1 || true)
  if [ -n "$drop_h" ]; then
    nft insert rule inet platinum_filter input handle "$drop_h" tcp dport 18048 jump vsock_rpc
  else
    nft add rule inet platinum_filter input tcp dport 18048 jump vsock_rpc
  fi
fi
# A non-80 edge port goes first in the chain: the base ruleset accepts some ports
# (8080 among them) from anyone further down. Loopback is left to the base
# ruleset, so the installer's own probe of the edge still answers.
if [ -n "$EDGE_FW" ] && ! nft list chain inet platinum_filter input | grep "tcp dport $EDGE_PORT jump vsock_rpc" >/dev/null; then
  nft insert rule inet platinum_filter input iifname != '"lo"' tcp dport "$EDGE_PORT" jump vsock_rpc
fi
# The CP dials a host with an internal_ip on THAT address (probeHostProxy in
# invmAgent.ts), so the SYN comes from the CP's own address on the private
# network, not from PT_CP_IP. Allow each CP private address the installer passes
# (PT_CP_PRIVATE_IPS) that this host reaches directly on the interface holding
# PT_INTERNAL_IP: on-link there, no gateway. Anything else (the sandbox bridge,
# a Docker bridge, a routed address) stays dropped. Without this a host on the
# private network registered ready and was never schedulable
# (proxy_reachable=false) until an operator added the rule by hand (node-7, 2026-11-04).
CP_ALLOW=("$PT_CP_IP")
# A region with two control-plane nodes (us-east 2026-12-22: Orangeburg NY + Ashburn VA): a
# request answered by either may relay to any host, so each host admits both. Public IPv4s,
# deduplicated; anything else is skipped with a note.
is_ipv4() {
  local o; [[ "$1" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || return 1
  for o in ${1//./ }; do [ "$((10#$o))" -le 255 ] || return 1; done
}
CP_EXTRA_LIST="${PT_CP_EXTRA_IPS:-}"
for cp_extra in ${CP_EXTRA_LIST//,/ }; do
  if ! is_ipv4 "$cp_extra"; then
    echo "setup-vsock-rpc: not allowing PT_CP_EXTRA_IPS entry '$cp_extra' (not an IPv4 address)"; continue
  fi
  [[ " ${CP_ALLOW[*]} " == *" $cp_extra "* ]] || CP_ALLOW+=("$cp_extra")
done
INT_DEV=""
if [ -n "${PT_INTERNAL_IP:-}" ] && [ "${PT_INTERNAL_IP:-}" != "${PUBIP:-}" ]; then
  INT_DEV=$(ip -o -4 addr show 2>/dev/null | awk -v ip="$PT_INTERNAL_IP" '{ split($4, a, "/"); if (a[1] == ip) { print $2; exit } }')
fi
for cp_priv in ${PT_CP_PRIVATE_IPS:-}; do
  [[ "$cp_priv" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || continue
  [ "$cp_priv" != "$PT_CP_IP" ] && [ -n "$INT_DEV" ] || continue
  route=$(ip -o -4 route get "$cp_priv" 2>/dev/null || true)
  if [[ "$route" == *" dev $INT_DEV "* && "$route" != *" via "* ]]; then
    CP_ALLOW+=("$cp_priv")
  else
    echo "setup-vsock-rpc: not allowing CP private address $cp_priv (not on-link on ${INT_DEV})"
  fi
done
for cp_ip in "${CP_ALLOW[@]}"; do
  nft add rule inet platinum_filter vsock_rpc ip saddr "$cp_ip" accept
done
nft add rule inet platinum_filter vsock_rpc drop
CP_ALLOW_RULES=$(printf '        ip saddr %s accept\n' "${CP_ALLOW[@]}")

# Persist the same rules for boot as a marked block at the top of $NFT_CONF,
# rewritten on each run. Only Platinum's own table goes in the file: never
# `flush ruleset` (it would wipe Docker's and Tailscale's rules on a reload) and
# never a dump of the live ruleset (on a host running Docker or Tailscale it holds
# iptables-nft rules that `nft -f` refuses at boot, so nftables.service fails and
# none of these chains come back: :18048 open to the internet, no forward chain
# for egress policy). The file is applied with `nft -f` and merges into live
# state: the block declares the chains it needs, flushes only vsock_rpc, and its
# input chain starts with the jump, so the base ruleset's default-deny, appended
# to the same chain below it, comes after the jump.
BEGIN_MARK='# BEGIN pt-vsock-rpc (managed by setup-vsock-rpc.sh)'
END_MARK='# END pt-vsock-rpc'
BASE_NFT="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/nftables-base.nft"
rest=""
if [ -f "$NFT_CONF" ]; then
  rest=$(awk -v b="$BEGIN_MARK" -v e="$END_MARK" '
    $0 == b { skip = 1; next }
    skip && $0 == e { skip = 0; next }
    !skip' "$NFT_CONF" | sed '1{/^#!/d;}')
fi
# A file an older version of this script wrote: a live-ruleset dump, whose
# vsock_rpc chain sits outside the markers. Replace it with the base ruleset when
# this host runs it (01-bootstrap.sh), else with the block alone. The dump itself
# says so: after a reboot on that file nftables.service failed, so the live input
# chain lacks the base default-deny even on a host that had it.
if grep -qE '^[[:space:]]*chain vsock_rpc' <<<"$rest"; then
  if [ -f "$BASE_NFT" ] && { grep -q 'ct state new drop' <<<"$rest" \
       || nft list chain inet platinum_filter input 2>/dev/null | grep 'ct state new drop' >/dev/null; }; then
    rest=$(sed '1{/^#!/d;}' "$BASE_NFT")
    echo "setup-vsock-rpc: replaced a dumped ruleset in $NFT_CONF with $(basename "$BASE_NFT")"
  else
    rest=""
    echo "setup-vsock-rpc: dropped a dumped ruleset from $NFT_CONF"
  fi
fi
# Another file's `flush ruleset` (the distro default has one) would wipe the
# block above it and other software's rules; keep it as a comment.
rest=$(sed -E 's/^([[:space:]]*)flush ruleset/\1# flush ruleset  (disabled by setup-vsock-rpc.sh: keeps other tables)/' <<<"$rest")
# The edge port's jump, first in the persisted input chain (empty for :80).
EDGE_RULE=""
[ -z "$EDGE_FW" ] || EDGE_RULE="        iifname != \"lo\" tcp dport $EDGE_PORT jump vsock_rpc comment \"pt-vsock-rpc-edge\""$'\n'
tmp="$NFT_CONF.pt-new"
{
  printf '#!/usr/sbin/nft -f\n%s\n' "$BEGIN_MARK"
  cat <<NFT
table inet platinum_filter {
    chain vsock_rpc {
    }
    chain input {
        type filter hook input priority 0; policy accept;
${EDGE_RULE}        tcp dport 18048 jump vsock_rpc comment "pt-vsock-rpc"
    }
    chain forward {
        type filter hook forward priority 0; policy accept;
    }
}
flush chain inet platinum_filter vsock_rpc
table inet platinum_filter {
    chain vsock_rpc {
$CP_ALLOW_RULES
        drop
    }
}
NFT
  printf '%s\n' "$END_MARK"
  [ -z "$rest" ] || printf '%s\n' "$rest"
} > "$tmp"
chmod 600 "$tmp"
mv "$tmp" "$NFT_CONF"
nft -c -f "$NFT_CONF" >/dev/null 2>&1 \
  && echo "setup-vsock-rpc: firewalled :18048${EDGE_FW:+ and :$EDGE_PORT} to ${CP_ALLOW[*]} + persisted $NFT_CONF" \
  || echo "setup-vsock-rpc: WARN $NFT_CONF failed validation — check before reboot"

# 3. Auto-trust: hand the cert to the CP so it trusts this host LIVE — no manual
# PEM append, no CP restart (the CP's /vsock-cert endpoint appends it + reloads the
# in-memory CA). The host serves :18048 only after its post-reboot host-agent start,
# so the trust lands first and the next probe (≤30 s after boot) flips it schedulable.
#
# A 400 is the CP refusing THIS cert, typically a kept cert from an earlier
# enrollment whose SAN names an address this CP has not registered for the host.
# Keeping it would leave the host unschedulable for good (its agent republishes
# the same refused cert on every start), so make a fresh one and post that. Any
# other refusal is about the request, not the cert: 409 is the same CP declining
# a bootstrap token for an established host, which then keeps its pinned cert
# and republishes with its own key.
post_cert() {
  curl -sS --retry 3 --retry-delay 2 --max-time 15 -o /dev/null -w '%{http_code}' -X POST \
    -H "Authorization: Bearer $PT_BOOTSTRAP_TOKEN" \
    -H "Content-Type: application/x-pem-file" \
    --data-binary @"$VSOCK_CERT" \
    "$PT_API_URL/internal/hosts/$HOST_ID/vsock-cert" 2>/dev/null || true
}
if [ -n "${PT_API_URL:-}" ] && [ -n "${HOST_ID:-}" ] && [ -n "${PT_BOOTSTRAP_TOKEN:-}" ]; then
  code=$(post_cert)
  if [ "$code" = 400 ] && [ -z "$REGEN" ]; then
    echo "setup-vsock-rpc: CP refused the existing cert (400) — generating a fresh one for $CUR_CP"
    REGEN="refused by $CUR_CP"
    gen_cert "$REGEN"
    code=$(post_cert)
  fi
  case "$code" in
    2??) echo "setup-vsock-rpc: cert registered with CP (auto-trust) — schedulable ~30 s after :18048 is up" ;;
    409) echo "setup-vsock-rpc: CP already knows host $HOST_ID (409) — its agent republishes the cert with its own key on start" ;;
    *)   echo "setup-vsock-rpc: WARN cert POST to CP failed (HTTP ${code:-none}) — host stays unschedulable until a re-run; check $PT_API_URL reachability" ;;
  esac
else
  echo "setup-vsock-rpc: PT_API_URL/HOST_ID/PT_BOOTSTRAP_TOKEN unset — skipping CP auto-trust (a manual cert append would be needed)"
fi
