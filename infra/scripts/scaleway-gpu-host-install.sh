#!/bin/bash
set -euo pipefail
BOOTSTRAP_TOKEN="$1"
API_URL="${2:-https://api.platinum.dev}"
log() { printf '\033[36m▶\033[0m %s\n' "$*"; }

log "1/7 apt deps (go, nft, qemu-utils, build deps)"
apt-get update -qq
apt-get install -y -q --no-install-recommends \
  golang-1.22 nftables qemu-utils \
  e2fsprogs xfsprogs xfsdump bridge-utils iproute2 jq \
  build-essential ca-certificates curl unzip 2>&1 | tail -3
[ -x /usr/lib/go-1.22/bin/go ] && ln -sf /usr/lib/go-1.22/bin/go /usr/local/bin/go
go version

log "2/7 Cloud Hypervisor v51.1 from upstream"
CH_VERSION="v51.1"
cd /tmp
curl -fL --retry 3 --retry-delay 2 \
  "https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download/${CH_VERSION}/cloud-hypervisor-static" \
  -o cloud-hypervisor
curl -fL --retry 3 --retry-delay 2 \
  "https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download/${CH_VERSION}/ch-remote-static" \
  -o ch-remote
# Verified before install (M6): GitHub's asset digests for the upstream v51.1
# x86_64 static release assets. A different CH_VERSION needs new digests here.
echo "a153dafae80bae92545c4a9165782454b6c03958dae5b128ca9b6e9f5102397d  cloud-hypervisor" | sha256sum -c -
echo "a1a978e16bdb4ec762e92cab00f4983f9ce722d7b191ac3a40f102feafcd9713  ch-remote" | sha256sum -c -
chmod +x cloud-hypervisor ch-remote
install -m 0755 cloud-hypervisor /usr/local/bin/cloud-hypervisor
install -m 0755 ch-remote /usr/local/bin/ch-remote
cloud-hypervisor --version

log "3/7 IP forward"
sysctl -wq net.ipv4.ip_forward=1
echo 'net.ipv4.ip_forward=1' > /etc/sysctl.d/99-aec-forward.conf

log "4/7 bridge + NAT"
BRIDGE=pt-br0
SUBNET=10.42.0.0/16
HOST_IP=10.42.0.1
EXT_IF=$(ip -o route get 1.1.1.1 | awk '{for(i=1;i<=NF;i++) if($i=="dev") print $(i+1)}')
if ! ip link show "$BRIDGE" >/dev/null 2>&1; then
  ip link add name "$BRIDGE" type bridge
  ip addr add "$HOST_IP/16" dev "$BRIDGE"
  ip link set "$BRIDGE" up
fi
nft list table inet platinum_filter >/dev/null 2>&1 || nft 'create table inet platinum_filter { chain forward { type filter hook forward priority 0; policy accept; } }'

# Always-on metadata/link-local guard chain. The host-agent is AUTHORITATIVE for
# this chain at runtime (it re-applies it every 60s); this only covers the
# window before the agent runs. Own base chain at priority -10 so it is
# evaluated before the priority-0 forward chain, destination-only so a guest
# cannot spoof past it. Blocks (reject) unless PT_EGRESS_GUARD_MODE=drop or counter.
GUARD_MODE="${PT_EGRESS_GUARD_MODE:-reject}"
# reject (the default, and the answer to anything unrecognised) blocks and
# answers at once (ICMP port unreachable) so a guest SDK probing metadata fails
# fast; drop discards; counter only counts (an explicit opt-out).
case "$GUARD_MODE" in
  counter) GUARD_V4=; GUARD_V6= ;;
  drop)    GUARD_V4=drop; GUARD_V6=drop ;;
  *)       GUARD_MODE=reject; GUARD_V4="reject with icmp port-unreachable"; GUARD_V6="reject with icmpv6 port-unreachable" ;;
esac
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
nft list table inet platinum_nat >/dev/null 2>&1 && nft delete table inet platinum_nat
nft add table inet platinum_nat
nft add chain inet platinum_nat postrouting '{ type nat hook postrouting priority 100 ; }'
nft add rule inet platinum_nat postrouting ip saddr "$SUBNET" oifname "$EXT_IF" masquerade

log "5/7 build invm-agent + host-agent"
mkdir -p /var/platinum/data/builds /etc/platinum /var/lib/platinum
cd /opt/platinum
(cd hosts/invm-agent && CGO_ENABLED=0 go build -o /var/platinum/data/builds/invm-agent ./cmd/invm-agent)
(cd hosts/host-agent && CGO_ENABLED=0 go build -o /usr/local/bin/host-agent ./cmd/host-agent)

log "6/7 env + systemd unit"
cat > /etc/platinum/host.env <<HOSTENV
CONTROL_PLANE_URL=$API_URL
ADMIN_TOKEN=$BOOTSTRAP_TOKEN
REGION=fr-par
ZONE=fr-par-2
HOSTENV
chmod 0600 /etc/platinum/host.env

# cgroup CPU-protection slices BEFORE the host-agent unit — its initLaunchMode()
# probes pt-vms.slice/pt-builds.slice at startup and falls back to NO protection
# (the #73 build-starvation boot bug) if they aren't loaded. Install +
# daemon-reload so they're loaded before the agent's first probe. Idempotent.
install -m 0644 infra/systemd/pt-vms.slice infra/systemd/pt-builds.slice /etc/systemd/system/
systemctl daemon-reload
install -m 0644 infra/systemd/platinum-host-agent.service /etc/systemd/system/
mkdir -p /etc/systemd/system/platinum-host-agent.service.d
cat > /etc/systemd/system/platinum-host-agent.service.d/override.conf <<'OVR'
[Service]
Environment=
EnvironmentFile=/etc/platinum/host.env
OVR

systemctl daemon-reload
systemctl enable --now platinum-host-agent

log "7/7 logs"
sleep 4
journalctl -u platinum-host-agent --since '15 seconds ago' --no-pager | tail -25
log "vfio devices:"
ls /sys/bus/pci/drivers/vfio-pci/ 2>&1 | grep '^0000:' || echo '(none)'
