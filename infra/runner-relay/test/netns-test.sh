#!/usr/bin/env bash
# End-to-end test of infra/runner-relay in network namespaces (Linux, root).
#
#   sudo bash infra/runner-relay/test/netns-test.sh          # on a Linux box or CI runner
#   bash infra/runner-relay/test/run-in-docker.sh            # anywhere with Docker
#
#   AZR_TEST_SCRIPTS=/path/to/old/infra/runner-relay bash infra/runner-relay/test/netns-test.sh
#                                               # run against another version
#
# Topology (all addresses are documentation/test ranges):
#
#   azt-vm 10.42.1.2 --pt-br0-- azt-host 198.51.100.2 --+
#                               (fake VM provider NAT)  |-- azt-inet: 198.51.100.1, 203.0.113.1
#                               azt-relay 203.0.113.2 --+   servers 20.60.81.165 ("Azure"),
#                                                           140.82.112.4 ("GitHub")
#                                                           and 192.0.2.80 (neither)
#
# The host is set up like the fast host: net.ipv4.conf.all.src_valid_mark=1
# (what Tailscale sets) and strict rp_filter (1) on the VM bridge. With those,
# a VM packet carrying the relay fwmark is reverse-path checked against the
# relay routing table; the scripts before this test existed had only a
# default route via the tunnel there, so every VM packet to Azure was dropped.
#
# The servers answer with the client address they see, so 203.0.113.2 means
# "came through the relay" and 198.51.100.2 means "went direct".
set -euo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
relay_dir="${AZR_TEST_SCRIPTS:-$repo/infra/runner-relay}"
work="$(mktemp -d /tmp/azt.XXXXXX)"
NS=(azt-inet azt-host azt-vm azt-relay)
PIDS=()

AZ=20.60.81.165 GH=140.82.112.4 OTHER=192.0.2.80 HOST_IP=198.51.100.2 RELAY_IP=203.0.113.2
BR=pt-br0

# shellcheck disable=SC2317,SC2329  # invoked by the EXIT trap
cleanup() {
  local p n
  stop_timer
  for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null || true; done
  for n in "${NS[@]}"; do ip netns del "$n" 2>/dev/null || true; done
  # $work is a mktemp -d path; only remove what we know is in it.
  if [ -n "$work" ] && [ -d "$work" ]; then
    find "$work" -mindepth 1 -delete 2>/dev/null || true
    rmdir "$work" 2>/dev/null || true
  fi
}
TIMER_PID=""
# shellcheck disable=SC2317,SC2329
stop_timer() { if [ -n "$TIMER_PID" ]; then kill "$TIMER_PID" 2>/dev/null || true; wait "$TIMER_PID" 2>/dev/null || true; TIMER_PID=""; fi; }
trap cleanup EXIT

fail=0
pass() { echo "PASS  $*"; }
bad()  { echo "FAIL  $*"; fail=1; }
inns() { local n="$1"; shift; ip netns exec "$n" "$@"; }
expect_src() { # label ns url want
  local got
  got="$(inns "$2" curl -s --max-time 5 "$3" || true)"
  if [ "$got" = "$4" ]; then pass "$1 (server saw $got)"; else bad "$1: server saw '${got:-nothing}', want $4"; fi
}

# Per-role environment: separate dirs because the namespaces share /etc.
host_env=(env AZR_NO_SYSTEMD=1 AZR_ETC="$work/host-etc" AZR_LIB="$work/host-lib" AZR_RUN="$work/host-run"
          AZR_WG_DIR="$work/host-wg" AZR_MIN_PREFIXES=1 AZR_DOWN_AFTER=1 AZR_UP_AFTER=1)
relay_env=(env AZR_NO_SYSTEMD=1 AZR_ETC="$work/relay-etc" AZR_LIB="$work/relay-lib" AZR_RUN="$work/relay-run"
           AZR_WG_DIR="$work/relay-wg")
host()  { inns azt-host "${host_env[@]}" "$@"; }
relay() { inns azt-relay "${relay_env[@]}" "$@"; }

for c in ip nft wg curl python3 ping; do command -v "$c" >/dev/null || { echo "missing $c"; exit 2; }; done

# --- topology -------------------------------------------------------------
for n in "${NS[@]}"; do ip netns add "$n"; inns "$n" ip link set lo up; done
ip link add i-h netns azt-inet type veth peer name h-up netns azt-host
ip link add i-r netns azt-inet type veth peer name r-up netns azt-relay
ip link add h-vm netns azt-host type veth peer name eth0 netns azt-vm

inns azt-inet ip addr add 198.51.100.1/24 dev i-h
inns azt-inet ip addr add 203.0.113.1/24 dev i-r
inns azt-inet ip link add srv type dummy
inns azt-inet ip addr add "$AZ/32" dev srv
inns azt-inet ip addr add "$OTHER/32" dev srv
inns azt-inet ip addr add "$GH/32" dev srv
for i in i-h i-r srv; do inns azt-inet ip link set "$i" up; done

inns azt-host ip addr add "$HOST_IP/24" dev h-up
inns azt-host ip link set h-up up
inns azt-host ip route add default via 198.51.100.1
inns azt-host ip link add "$BR" type bridge
inns azt-host ip addr add 10.42.0.1/16 dev "$BR"
inns azt-host ip link set h-vm master "$BR"
inns azt-host ip link set "$BR" up
inns azt-host ip link set h-vm up
# Like the fast host: Tailscale's src_valid_mark, strict rp_filter everywhere
# including the VM bridge.
inns azt-host sysctl -qw net.ipv4.ip_forward=1 net.ipv4.conf.all.rp_filter=1 net.ipv4.conf.default.rp_filter=1 \
  net.ipv4.conf.all.src_valid_mark=1 "net.ipv4.conf.$BR.rp_filter=1"

inns azt-vm ip addr add 10.42.1.2/16 dev eth0
inns azt-vm ip link set eth0 up
inns azt-vm ip route add default via 10.42.0.1

inns azt-relay ip addr add "$RELAY_IP/24" dev r-up
inns azt-relay ip link set r-up up
inns azt-relay ip route add default via 203.0.113.1
inns azt-relay ip link add tailscale0 type dummy   # lets --firewall on install

# A stand-in for the VM provider's own tables on the host: SNAT only on the
# uplink, forward policy accept, input drops new inbound connections.
inns azt-host nft -f - <<'EOF'
table inet fakeprov_nat {
  chain postrouting { type nat hook postrouting priority 100; ip saddr 10.42.0.0/16 oifname "h-up" masquerade; }
}
table inet fakeprov_filter {
  chain forward { type filter hook forward priority 0; policy accept;
    ct state established,related accept
    iifname "pt-br0" oifname "h-up" accept
    iifname "pt-br0" oifname "pt-br0" drop
  }
  chain input { type filter hook input priority 0;
    ct state established,related accept
    iifname "lo" accept
    ip protocol icmp accept
    ct state new drop
  }
}
EOF

# Background processes are started without a shell function so $! is the
# process itself (a backgrounded function would be a subshell).
ip netns exec azt-inet python3 -I "$repo/infra/runner-relay/test/echo_server.py" 443 8443 &
PIDS+=($!)
sleep 1

# --- before install: everything direct ------------------------------------
expect_src "before install: VM -> Azure goes direct" azt-vm "http://$AZ:443/" "$HOST_IP"

# --- install --------------------------------------------------------------
cat >"$work/tags.json" <<EOF
{"changeNumber": 1, "cloud": "Public", "values": [
  {"name": "Storage", "properties": {"addressPrefixes": ["20.60.81.0/24", "20.209.0.0/16", "2603:1000::/40"]}},
  {"name": "AzureCloud", "properties": {"addressPrefixes": ["192.0.2.0/24"]}}
]}
EOF
cat >"$work/meta.json" <<EOF
{"git": ["140.82.112.0/20", "192.30.252.0/22", "2a0a:a440::/29"],
 "web": ["140.82.112.0/20", "185.199.108.0/22"], "api": ["192.0.2.0/24"]}
EOF
if out="$(host bash "$relay_dir/host-setup.sh" preflight --vm-bridge "$BR" 2>&1)" \
   && printf '%s\n' "$out" | grep -q "10.42.0.0/16 $BR"; then pass "preflight passes and lists the VM return route"
else bad "preflight: $(printf '%s\n' "$out" | grep -m1 -E 'FAIL|usage' || printf '%s' "$out" | head -n 1)"; fi
relay sysctl -qw net.ipv4.ip_forward=0   # rollback must restore this
relay_fwd_before=0
# A host that was installed once before (and rolled back without --purge)
# still has its key in the old place; reinstall must keep that identity.
mkdir -p "$work/host-etc"
(umask 077; wg genkey >"$work/host-etc/wg.key")
legacy_pub="$(wg pubkey <"$work/host-etc/wg.key")"
host_pub="$(host bash "$relay_dir/host-setup.sh" keygen | awk '{print $NF}')"
if [ "$host_pub" = "$legacy_pub" ] && [ -s "$work/host-wg/azr0.key" ] && [ ! -e "$work/host-etc/wg.key" ]; then
  pass "keygen moved the old key to the WireGuard dir (AppArmor-readable), same public key"
else bad "keygen: key not moved to \$AZR_WG_DIR/azr0.key with the same public key"; fi
relay bash "$relay_dir/relay-setup.sh" install --host-ip "$HOST_IP" --host-pubkey "$host_pub" --firewall on >"$work/relay-install.log" 2>&1 \
  || { cat "$work/relay-install.log"; exit 1; }
if [ -s "$work/relay-wg/azr0.key" ]; then pass "relay key lives in the WireGuard dir"; else bad "relay key not in \$AZR_WG_DIR"; fi
relay_pub="$(relay wg show azr0 public-key)"
ip netns exec azt-relay python3 -I "$work/relay-lib/splice-proxy.py" 10.250.77.1 15001 >"$work/proxy.log" 2>&1 &
PIDS+=($!); proxy_pid=$!
sleep 0.5
host_install() {
  host bash "$relay_dir/host-setup.sh" install --relay-endpoint "$RELAY_IP:51820" --relay-pubkey "$relay_pub" \
    --vm-bridge "$BR" --prefixes-from-json "$work/tags.json" "$@" >"$work/host-install.log" 2>&1 \
    || { bad "host install $*: $(tail -n 3 "$work/host-install.log" | paste -sd' ' -)"; return 1; }
}
host_install || { cat "$work/host-install.log"; exit 1; }

if inns azt-host ip -4 rule show | grep -q '^5300:.*fwmark 0x7a000000/0xff000000 lookup 7120'; then pass "ip rule installed by the health check"; else bad "ip rule missing"; cat "$work/host-install.log"; fi
if inns azt-host ip -4 route show table 7120 | grep -q "^10.42.0.0/16 dev $BR"; then pass "table 7120 has the way back to the VM subnet"; else bad "table 7120 has no VM subnet route: $(inns azt-host ip -4 route show table 7120 | paste -sd';' -)"; fi
if [ "$(grep -c '^[0-9]' "$work/host-etc/prefixes-v4.txt")" = 2 ]; then pass "prefix list has the 2 Storage IPv4 prefixes (IPv6 and other tags ignored)"; else bad "prefix list wrong: $(cat "$work/host-etc/prefixes-v4.txt")"; fi

# The runbook's VM smoke check: the kernel's own route lookup for a marked
# VM packet arriving on the bridge, reverse-path check included.
smoke() { inns azt-host ip -4 route get "$AZ" from 10.42.1.2 iif "$BR" mark 0x7a000000 2>&1 | head -n 1; }
if smoke | grep -q 'dev azr0'; then pass "smoke: marked VM packet routes into azr0 ($(smoke))"; else bad "smoke: marked VM packet does not route into azr0: $(smoke)"; fi

# --- routing ---------------------------------------------------------------
expect_src "VM -> Azure :443 goes through the relay proxy"           azt-vm   "http://$AZ:443/"    "$RELAY_IP"
expect_src "VM -> Azure :8443 goes through the relay (forward+NAT)"  azt-vm   "http://$AZ:8443/"   "$RELAY_IP"
expect_src "VM -> non-Azure stays direct"                            azt-vm   "http://$OTHER:443/" "$HOST_IP"
expect_src "VM -> GitHub stays direct (GitHub relaying is off)"      azt-vm   "http://$GH:443/"    "$HOST_IP"
expect_src "host -> Azure goes through the relay"                    azt-host "http://$AZ:443/"    "$RELAY_IP"
expect_src "host -> non-Azure stays direct"                          azt-host "http://$OTHER:443/" "$HOST_IP"

for port in 443 8443; do
  n="$(inns azt-vm curl -s --max-time 20 -o /dev/null -w '%{size_download}' "http://$AZ:$port/bytes/8000000" || true)"
  if [ "$n" = 8000000 ]; then pass "8 MB download via tunnel on :$port (MTU/MSS ok)"; else bad "8 MB download via :$port got ${n:-0} bytes"; fi
done
if inns azt-host nft list chain inet azure_relay postrouting | grep -q 'maxseg size set rt mtu'; then pass "MSS clamp present"; else bad "MSS clamp missing"; fi
if grep -q 'policy drop' <(relay nft list chain inet azure_relay input); then pass "relay firewall (input policy drop) active while traffic flows"; else bad "relay firewall not loaded"; fi

# --- VM return route lost (bridge flap etc.): detected and re-added --------
inns azt-host ip -4 route del 10.42.0.0/16 table 7120 2>/dev/null || true
out="$(host bash "$work/host-lib/host-setup.sh" vm-check 2>&1 || true)"
if printf '%s\n' "$out" | grep -q 'vm-path: FAIL'; then pass "vm-check detects a missing VM return route ($(printf '%s\n' "$out" | grep -m1 FAIL))"; else bad "vm-check did not flag the missing VM return route: $(printf '%s\n' "$out" | head -n 1)"; fi
host bash "$work/host-lib/healthcheck.sh" >/dev/null 2>&1 || true
out="$(host bash "$work/host-lib/host-setup.sh" vm-check 2>&1 || true)"
if printf '%s\n' "$out" | grep -q 'vm-path: ok'; then pass "health check re-added the VM return route"; else bad "VM return route not re-added"; fi
expect_src "after re-add: VM -> Azure via relay" azt-vm "http://$AZ:443/" "$RELAY_IP"

# --- reinstall over a live install, then the opt-in GitHub set ---------------
host_install --relay-github on --github-meta-from-json "$work/meta.json" || true
expect_src "reinstall (GitHub on): VM -> Azure via relay"   azt-vm "http://$AZ:443/"    "$RELAY_IP"
expect_src "reinstall (GitHub on): VM -> GitHub via relay"  azt-vm "http://$GH:443/"    "$RELAY_IP"
expect_src "reinstall (GitHub on): VM -> non-Azure direct"  azt-vm "http://$OTHER:443/" "$HOST_IP"
if [ "$(grep -c '^[0-9]' "$work/host-etc/prefixes-github-v4.txt" 2>/dev/null)" = 3 ]; then pass "GitHub list has the 3 git+web IPv4 prefixes (api and IPv6 ignored)"; else bad "GitHub list wrong: $(cat "$work/host-etc/prefixes-github-v4.txt" 2>/dev/null)"; fi
host_install --relay-github off || true
expect_src "reinstall (GitHub off): VM -> GitHub direct again" azt-vm "http://$GH:443/" "$HOST_IP"
expect_src "reinstall (GitHub off): VM -> Azure via relay"     azt-vm "http://$AZ:443/" "$RELAY_IP"

# --- failover with the real timer cadence ------------------------------------
# Like azure-relay-health.timer: every 10 s, default AZR_DOWN_AFTER=2. The
# whole relay box drops off the network; VM traffic must be direct in ~20 s.
(
  while :; do
    t0=$(date +%s)
    inns azt-host "${host_env[@]}" AZR_DOWN_AFTER=2 AZR_UP_AFTER=2 bash "$work/host-lib/healthcheck.sh" >>"$work/timer.log" 2>&1 || true
    sleep $(( 10 - ($(date +%s) - t0) > 0 ? 10 - ($(date +%s) - t0) : 0 ))
  done
) &
TIMER_PID=$!
sleep 1
relay ip link set r-up down
t_down=$(date +%s); fell_back=""
while [ $(( $(date +%s) - t_down )) -lt 40 ]; do
  if [ "$(inns azt-vm curl -s --max-time 2 "http://$AZ:443/" || true)" = "$HOST_IP" ]; then fell_back=$(( $(date +%s) - t_down )); break; fi
  sleep 1
done
if [ -n "$fell_back" ] && [ "$fell_back" -le 30 ]; then pass "relay box down: VM -> Azure direct after ${fell_back} s (timer cadence, 2 failed checks)"
else bad "relay box down: VM -> Azure not direct within 30 s (${fell_back:-never})"; fi
expect_src "relay box down: VM -> non-Azure unaffected" azt-vm "http://$OTHER:443/" "$HOST_IP"
expect_src "relay box down: host -> Azure direct"        azt-host "http://$AZ:443/"   "$HOST_IP"
relay ip link set r-up up
relay ip route replace default via 203.0.113.1
t_up=$(date +%s); back=""
while [ $(( $(date +%s) - t_up )) -lt 45 ]; do
  if [ "$(inns azt-vm curl -s --max-time 2 "http://$AZ:443/" || true)" = "$RELAY_IP" ]; then back=$(( $(date +%s) - t_up )); break; fi
  sleep 1
done
if [ -n "$back" ]; then pass "relay box back: VM -> Azure via relay again after ${back} s"; else bad "relay box back: rule not restored within 45 s"; fi
stop_timer

# Run the health check like the timer would, until the rule is gone (max 5).
check_until_rule_gone() {
  local n
  for n in 1 2 3 4 5; do
    host bash "$work/host-lib/healthcheck.sh" >/dev/null 2>&1 || true
    if ! inns azt-host ip -4 rule show | grep -q '^5300:'; then echo "$n"; return 0; fi
    sleep 1
  done
  return 1
}

# --- failover: tunnel down -------------------------------------------------
relay ip link set azr0 down
if runs="$(check_until_rule_gone)"; then pass "tunnel down: health check removed the rule (after $runs check(s))"; else bad "rule still present with tunnel down"; fi
expect_src "tunnel down: VM -> Azure falls back to direct" azt-vm "http://$AZ:443/" "$HOST_IP"

relay ip link set azr0 up
relay ip addr replace 10.250.77.1/30 dev azr0
for _ in 1 2 3 4 5 6 7 8 9 10; do
  host bash "$work/host-lib/healthcheck.sh" >/dev/null 2>&1 && break
  sleep 1
done
if inns azt-host ip -4 rule show | grep -q '^5300:'; then pass "tunnel back: health check restored the rule"; else bad "rule not restored"; fi
expect_src "tunnel back: VM -> Azure via relay again" azt-vm "http://$AZ:443/" "$RELAY_IP"

# --- failover: relay proxy down ---------------------------------------------
kill "$proxy_pid"; wait "$proxy_pid" 2>/dev/null || true
for _ in $(seq 1 50); do
  inns azt-relay ss -Hltn 'sport = :15001' | grep -q . || break
  sleep 0.1
done
if runs="$(check_until_rule_gone)"; then pass "proxy down: health check removed the rule (after $runs check(s))"; else bad "rule still present with proxy down"; fi
expect_src "proxy down: VM -> Azure direct" azt-vm "http://$AZ:443/" "$HOST_IP"
ip netns exec azt-relay python3 -I "$work/relay-lib/splice-proxy.py" 10.250.77.1 15001 >>"$work/proxy.log" 2>&1 &
PIDS+=($!)
sleep 0.5
host bash "$work/host-lib/healthcheck.sh" >/dev/null 2>&1 || true
expect_src "proxy back: VM -> Azure via relay" azt-vm "http://$AZ:443/" "$RELAY_IP"

# --- self-heal after someone flushes our table -------------------------------
inns azt-host nft delete table inet azure_relay
expect_src "table flushed: VM -> Azure direct (safe)" azt-vm "http://$AZ:443/" "$HOST_IP"
host bash "$work/host-lib/healthcheck.sh" >/dev/null 2>&1 || true
expect_src "health check reloaded the table: via relay again" azt-vm "http://$AZ:443/" "$RELAY_IP"

# --- prefix refresh keeps the old list on bad input ---------------------------
echo '{"values": []}' >"$work/empty.json"
before="$(md5sum <"$work/host-etc/prefixes-v4.txt")"
if host bash "$work/host-lib/azure-prefixes.sh" refresh --from-json "$work/empty.json" >/dev/null 2>&1; then bad "refresh accepted an empty tag list"; fi
if [ "$(md5sum <"$work/host-etc/prefixes-v4.txt")" = "$before" ]; then pass "bad refresh kept the previous prefix list"; else bad "bad refresh changed the list"; fi
expect_src "after bad refresh: still via relay" azt-vm "http://$AZ:443/" "$RELAY_IP"

# --- rollback ---------------------------------------------------------------
host bash "$work/host-lib/host-setup.sh" rollback --purge >/dev/null 2>&1
left=""
inns azt-host ip -4 rule show | grep -q '^5300:' && left="$left rule"
inns azt-host nft list table inet azure_relay >/dev/null 2>&1 && left="$left nft-table"
inns azt-host ip link show azr0 >/dev/null 2>&1 && left="$left azr0"
[ -n "$(inns azt-host ip -4 route show table 7120 2>/dev/null)" ] && left="$left route-table"
[ -e "$work/host-etc" ] && left="$left etc-dir"
[ -e "$work/host-lib" ] && left="$left lib-dir"
[ -e "$work/host-wg/azr0.key" ] && left="$left wg-key"
if [ -z "$left" ]; then pass "host rollback removed everything"; else bad "host rollback left:$left"; fi
if host bash "$relay_dir/host-setup.sh" rollback --purge >/dev/null 2>&1; then pass "host rollback is idempotent (second run ok)"; else bad "second host rollback failed"; fi
if inns azt-host nft list table inet fakeprov_nat >/dev/null 2>&1; then pass "VM provider tables untouched"; else bad "VM provider table gone"; fi
expect_src "after rollback: VM -> Azure direct" azt-vm "http://$AZ:443/" "$HOST_IP"

relay bash "$work/relay-lib/relay-setup.sh" rollback --purge >/dev/null 2>&1
left=""
relay nft list table inet azure_relay >/dev/null 2>&1 && left="$left nft-table"
relay ip link show azr0 >/dev/null 2>&1 && left="$left azr0"
[ "$(relay sysctl -n net.ipv4.ip_forward)" = "$relay_fwd_before" ] || left="$left ip_forward"
[ -e "$work/relay-etc" ] && left="$left etc-dir"
[ -e "$work/relay-wg/azr0.key" ] && left="$left wg-key"
if [ -z "$left" ]; then pass "relay rollback removed everything (ip_forward restored)"; else bad "relay rollback left:$left"; fi

echo
if [ "$fail" = 0 ]; then echo "ALL PASSED"; else echo "SOME CHECKS FAILED"; fi
exit "$fail"
