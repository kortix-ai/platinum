#!/usr/bin/env bash
# On-host dnah→platinum migration. Assumes /tmp/ha /tmp/ia /tmp/ka + /tmp/infra-new/ staged.
set -uo pipefail
sudo systemctl stop platinum-host-agent 2>/dev/null || true
sudo pkill -9 cloud-hypervisor 2>/dev/null || true
for s in $(systemctl list-units 'dnah-vm-*.scope' --no-legend 2>/dev/null | awk '{print $1}'); do sudo systemctl stop "$s" 2>/dev/null || true; done

# data: XFS-loop mount migration if present, else move the dir
if [ -f /var/dnah/data.xfs ]; then
  mount | grep -q ' /var/dnah/data ' && sudo umount /var/dnah/data 2>/dev/null || true
  sudo mkdir -p /var/platinum
  sudo mv /var/dnah/data.xfs /var/platinum/data.xfs
  sudo sed -i 's#/var/dnah/data#/var/platinum/data#g' /etc/fstab
  sudo mkdir -p /var/platinum/data
  sudo systemctl daemon-reload
  mount | grep -q ' /var/platinum/data ' || sudo mount /var/platinum/data 2>/dev/null || true
elif [ -d /var/dnah ]; then
  sudo mkdir -p /var/platinum
  sudo cp -a /var/dnah/. /var/platinum/ 2>/dev/null || true
  sudo sed -i 's#/var/dnah#/var/platinum#g' /etc/fstab 2>/dev/null || true
fi
sudo mkdir -p /var/platinum/data/builds

# config
sudo mkdir -p /etc/platinum; [ -d /etc/dnah ] && sudo cp -an /etc/dnah/. /etc/platinum/ 2>/dev/null || true
[ -f /etc/platinum/host.env ] && sudo sed -i 's#/var/dnah#/var/platinum#g; s#/etc/dnah#/etc/platinum#g' /etc/platinum/host.env

# binaries
sudo install -m0755 /tmp/ha /usr/local/bin/host-agent
sudo install -m0755 /tmp/ia /var/platinum/data/builds/invm-agent
sudo install -m0755 /tmp/ka /var/platinum/data/builds/pt-ka

# host key dir
sudo mkdir -p /var/lib/platinum; [ -d /var/lib/daytonah ] && sudo cp -an /var/lib/daytonah/. /var/lib/platinum/ 2>/dev/null || true

# units
for u in /etc/systemd/system/platinum-host-agent.service /etc/systemd/system/platinum-host-agent.service.d/*.conf; do
  [ -f "$u" ] && sudo sed -i 's#/etc/dnah#/etc/platinum#g; s#/var/dnah#/var/platinum#g' "$u"
done
sudo rm -f /etc/dnah/host.env

# scripts
sudo mkdir -p /opt/platinum/infra/scripts
sudo cp /tmp/infra-new/scripts/*.sh /opt/platinum/infra/scripts/ 2>/dev/null || true
sudo cp /tmp/infra-new/*.sh /opt/platinum/infra/scripts/ 2>/dev/null || true

# bridge
sudo ip link del dnah-br0 2>/dev/null || true
ip link show pt-br0 >/dev/null 2>&1 || { sudo ip link add name pt-br0 type bridge; sudo ip addr add 10.42.0.1/16 dev pt-br0; sudo ip link set pt-br0 up; }

# nft: platinum_nat masquerade out the default-route iface, drop daytonah_*
OIF=$(ip route show default 2>/dev/null | grep -oE 'dev [^ ]+' | head -1 | awk '{print $2}')
sudo nft add table inet platinum_nat 2>/dev/null || true
sudo nft 'add chain inet platinum_nat postrouting { type nat hook postrouting priority srcnat ; }' 2>/dev/null || true
[ -n "$OIF" ] && sudo nft add rule inet platinum_nat postrouting ip saddr 10.42.0.0/16 oifname "$OIF" masquerade 2>/dev/null || true
sudo nft delete table inet daytonah_nat 2>/dev/null || true
sudo nft delete table inet daytonah_filter 2>/dev/null || true

# restart + verify
sudo systemctl daemon-reload
sudo systemctl restart platinum-host-agent 2>/dev/null || true
sleep 5
echo "AGENT=$(systemctl is-active platinum-host-agent 2>/dev/null)"
echo "VAR_DNAH=$(ls -d /var/dnah 2>/dev/null || echo gone)"
echo "ETC_DNAH=$(ls -d /etc/dnah 2>/dev/null || echo gone)"
echo "SELFTEST=$(sudo journalctl -u platinum-host-agent --no-pager -n 10 2>/dev/null | grep -c 'self-test passed')"
echo "NFT=$(sudo nft list tables 2>/dev/null | grep -oE 'platinum_nat|daytonah_(nat|filter)' | tr '\n' ',')"
sudo rm -rf /var/dnah 2>/dev/null || true
