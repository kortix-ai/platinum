#!/usr/bin/env bash
# Platinum host networking: bridge + NAT for sandbox VMs.
# Each sandbox gets a TAP attached to pt-br0 (10.42.0.1/16, ~65k usable IPs).
# Outbound NAT via masquerade. IP forwarding already on (sysctl).
# Idempotent — safe to re-run.

set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run as root"; exit 1; }

BRIDGE=pt-br0
SUBNET=10.42.0.0/16
HOST_IP=10.42.0.1
NETMASK=255.255.0.0

EXT_IF=$(ip -o route get 1.1.1.1 | awk '{for(i=1;i<=NF;i++) if($i=="dev") print $(i+1)}')
echo "external interface: $EXT_IF"

log() { printf "\033[36m▶\033[0m %s\n" "$*"; }
ok() { printf "\033[32m✓\033[0m %s\n" "$*"; }

log "1/5 ensure bridge $BRIDGE exists"
if ! ip link show "$BRIDGE" >/dev/null 2>&1; then
  ip link add name "$BRIDGE" type bridge
  ip link set "$BRIDGE" up
  ok "created $BRIDGE"
else
  ok "$BRIDGE already exists"
fi
# Strip any stale addresses (e.g. /24 from an older revision of this script) — VMs
# boot with pt_mask=16, so anything else makes them unreachable until reconciled.
for stale in $(ip -o -4 addr show dev "$BRIDGE" | awk '{print $4}' | grep -v "^${HOST_IP}/16$" || true); do
  ip addr del "$stale" dev "$BRIDGE" 2>/dev/null || true
done
ip addr show dev "$BRIDGE" | grep -q "$HOST_IP/16" || ip addr add "$HOST_IP/16" dev "$BRIDGE"
ip link set "$BRIDGE" up

log "2/5 enable IPv4 forwarding"
sysctl -wq net.ipv4.ip_forward=1
sysctl -wq net.ipv4.conf.all.forwarding=1

log "3/5 nftables NAT rules (replace platinum_nat table idempotently)"
nft list table inet platinum_nat >/dev/null 2>&1 && nft delete table inet platinum_nat
nft add table inet platinum_nat
nft add chain inet platinum_nat postrouting '{ type nat hook postrouting priority 100 ; }'
nft add chain inet platinum_nat prerouting  '{ type nat hook prerouting priority -100 ; }'
# Masquerade outbound from sandboxes
nft add rule inet platinum_nat postrouting ip saddr "$SUBNET" oifname "$EXT_IF" masquerade
ok "nftables NAT installed"

log "4/5 forward+filter chain (allow established + sandbox→outbound; block sandbox→sandbox cross-talk later)"
# Populate the forward chain in the existing platinum_filter table, but ONLY on
# a host that has never been set up. The flush below is destructive: the
# host-agent inserts a per-sandbox `ip saddr <vm-ip> jump egress_<tap>` rule at
# the head of this chain for every sandbox with an egress policy, and nothing
# reconciles those back (applyEgressPolicy only runs on a CP command). So the
# sentinel has to match a rule THIS block actually creates. It used to grep for
# a literal `10.42.0.0/16`, which no forward rule ever contains, so the block
# ran on every invocation and wiped every live per-sandbox jump.
if ! nft list chain inet platinum_filter forward 2>/dev/null | grep -q "iifname \"$BRIDGE\" oifname \"$BRIDGE\" drop"; then
  nft 'flush chain inet platinum_filter forward' 2>/dev/null || true
  nft add rule inet platinum_filter forward ct state '{established, related}' accept
  nft add rule inet platinum_filter forward iifname "$BRIDGE" oifname "$EXT_IF" accept
  nft add rule inet platinum_filter forward iifname "$EXT_IF" oifname "$BRIDGE" ct state '{established, related}' accept
  # Block sandbox→sandbox by default — cross-VM L2 isolation on pt-br0.
  # (allow same TAP traffic by accepting iifname == oifname, drop other bridge↔bridge)
  nft add rule inet platinum_filter forward iifname "$BRIDGE" oifname "$BRIDGE" drop
  ok "forward chain set"
else
  ok "forward chain already configured (left intact: flushing it would drop live per-sandbox egress jumps)"
fi

log "5/5 always-on metadata/link-local guard chain"
# The host-agent is AUTHORITATIVE for this chain at runtime: it re-applies it
# every 60s (hosts/host-agent/cmd/host-agent/egress.go). This block only covers
# the window before the agent runs and after a reboot.
#
# Deliberately OUTSIDE the re-run conditional above: anything inside it would
# never land on an already-provisioned host. Own base chain at priority -10, so
# it is evaluated before the priority-0 forward chain regardless of the order
# per-sandbox jumps were inserted in, and every rule matches on DESTINATION
# only, which a guest cannot spoof.
GUARD_MODE="${PT_EGRESS_GUARD_MODE:-reject}"
# reject (the default, and the answer to anything unrecognised) blocks and
# answers at once (ICMP port unreachable) so a guest SDK probing metadata fails
# fast; drop discards; counter only counts (an explicit opt-out).
case "$GUARD_MODE" in
  counter) GUARD_V4=; GUARD_V6= ;;
  drop)    GUARD_V4=drop; GUARD_V6=drop ;;
  *)       GUARD_MODE=reject; GUARD_V4="reject with icmp port-unreachable"; GUARD_V6="reject with icmpv6 port-unreachable" ;;
esac
nft add table inet platinum_filter 2>/dev/null || true
nft list chain inet platinum_filter guard >/dev/null 2>&1 || \
  nft add chain inet platinum_filter guard '{ type filter hook forward priority -10 ; policy accept ; }'
nft flush chain inet platinum_filter guard
printf '%s\n' \
  "ip 169.254.0.0/16" "ip6 fe80::/10" "ip6 64:ff9b::/96" "ip6 2002:a9fe::/32" \
  "ip6 fd00:ec2::/64" "ip 192.0.0.192/32" "ip 127.0.0.0/8" |
while read -r fam cidr; do
  # shellcheck disable=SC2086  # GUARD_VERDICT is empty in counter mode, on purpose
  if [ "$fam" = ip6 ]; then GUARD_VERDICT=$GUARD_V6; else GUARD_VERDICT=$GUARD_V4; fi
  nft add rule inet platinum_filter guard "$fam" daddr "$cidr" counter $GUARD_VERDICT
done
nft add rule inet platinum_filter guard ct state established,related accept
ok "metadata guard chain installed (mode=$GUARD_MODE)"

# Persist via systemd unit so it survives reboot
cat > /etc/systemd/system/platinum-network.service << EOF
[Unit]
Description=Platinum host networking (bridge + NAT)
After=network-online.target nftables.service
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/bin/aec-network-up
ExecStop=/usr/local/bin/aec-network-down

[Install]
WantedBy=multi-user.target
EOF

# aec-network-up is a self-contained script — DON'T call back into
# 03-network.sh from here because /opt/platinum might not exist on boot
# (think: rsync deploy mid-update) and the call chain becomes brittle.
# Inline the bridge + NAT setup so the unit works as long as ip + nft are
# in the path. Idempotent (matches 03-network.sh semantics).
cat > /usr/local/bin/aec-network-up << EOF
#!/bin/sh
set -e
BRIDGE=$BRIDGE
SUBNET=$SUBNET
HOST_IP=$HOST_IP
# The IPv4 default route can come later than network-online.target: a NIC with a static IPv6 address next to
# DHCPv4 (OVH, 2026-12-07) counts as online before DHCP answers. Without the route there is no uplink, and the
# NAT rule below became \`oifname "" masquerade\`, a syntax error: the unit failed at every boot and the host
# had no bridge or NAT. Wait for it, 60 s at most, and refuse loudly rather than write an empty uplink.
i=0
while ! ip -4 route show default | grep -q .; do
  i=\$((i + 1)); [ "\$i" -ge "\${PT_NET_ROUTE_WAIT_S:-60}" ] && break; sleep 1
done
EXT_IF=\$(ip -o route get 1.1.1.1 | awk '{for(i=1;i<=NF;i++) if(\$i=="dev") print \$(i+1)}')
[ -n "\$EXT_IF" ] || { echo "aec-network-up: no IPv4 uplink (no default route after \${PT_NET_ROUTE_WAIT_S:-60} s); bridge and NAT not set up" >&2; exit 1; }
ip link show "\$BRIDGE" >/dev/null 2>&1 || { ip link add name "\$BRIDGE" type bridge; ip link set "\$BRIDGE" up; }
ip addr show dev "\$BRIDGE" | grep -q "\$HOST_IP/16" || ip addr add "\$HOST_IP/16" dev "\$BRIDGE"
ip link set "\$BRIDGE" up
sysctl -wq net.ipv4.ip_forward=1
sysctl -wq net.ipv4.conf.all.forwarding=1
nft list table inet platinum_nat >/dev/null 2>&1 && nft delete table inet platinum_nat
nft add table inet platinum_nat
nft add chain inet platinum_nat postrouting '{ type nat hook postrouting priority 100 ; }'
nft add rule  inet platinum_nat postrouting ip saddr "\$SUBNET" oifname "\$EXT_IF" masquerade
# Always-on metadata/link-local guard. The host-agent is AUTHORITATIVE for this
# chain at runtime; this only covers the post-reboot window before it starts.
GUARD_MODE=\${PT_EGRESS_GUARD_MODE:-reject}
case "\$GUARD_MODE" in
  counter) GUARD_V4=; GUARD_V6= ;;
  drop)    GUARD_V4=drop; GUARD_V6=drop ;;
  *)       GUARD_V4="reject with icmp port-unreachable"; GUARD_V6="reject with icmpv6 port-unreachable" ;;
esac
nft add table inet platinum_filter 2>/dev/null || true
nft list chain inet platinum_filter guard >/dev/null 2>&1 || \\
  nft add chain inet platinum_filter guard '{ type filter hook forward priority -10 ; policy accept ; }'
nft flush chain inet platinum_filter guard
printf '%s\\n' \\
  "ip 169.254.0.0/16" "ip6 fe80::/10" "ip6 64:ff9b::/96" "ip6 2002:a9fe::/32" \\
  "ip6 fd00:ec2::/64" "ip 192.0.0.192/32" "ip 127.0.0.0/8" |
while read -r fam cidr; do
  if [ "\$fam" = ip6 ]; then GUARD_VERDICT=\$GUARD_V6; else GUARD_VERDICT=\$GUARD_V4; fi
  nft add rule inet platinum_filter guard "\$fam" daddr "\$cidr" counter \$GUARD_VERDICT
done
nft add rule inet platinum_filter guard ct state established,related accept
EOF
chmod +x /usr/local/bin/aec-network-up

cat > /usr/local/bin/aec-network-down << EOF
#!/bin/sh
ip link delete $BRIDGE 2>/dev/null || true
nft delete table inet platinum_nat 2>/dev/null || true
EOF
chmod +x /usr/local/bin/aec-network-down

systemctl daemon-reload
systemctl enable platinum-network.service >/dev/null 2>&1

ok "Done. Bridge: $BRIDGE ($HOST_IP/16), NAT via $EXT_IF, persistent across reboots."
echo ""
ip a show "$BRIDGE"
echo ""
nft list table inet platinum_nat
