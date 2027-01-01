#!/bin/bash
# sample.sh <secs> [vlan-dev]: one line per second on eno12399np0 — NIC tx Mb/s, band e5:1 and
# e5:2 Mb/s, cake drops, host-wide TCP retransmit %, and the test VLAN's tx Mb/s.
D=eno12399np0; N=${1:-60}; V=${2:-}
rd() {
  local nic vl q s
  nic=$(cat /sys/class/net/$D/statistics/tx_bytes)
  vl=0; [ -n "$V" ] && [ -e /sys/class/net/$V ] && vl=$(cat /sys/class/net/$V/statistics/tx_bytes)
  q=$(tc -s qdisc show dev $D | awk '$1=="qdisc"{h=$3} $1=="Sent"{s[h]=$2; d[h]=$7+0} END{printf "%d %d %d", s["e51:"]+0, s["e52:"]+0, d["e51:"]+0}')
  s=$(awk '/^Tcp:/{getline; print $12, $13; exit}' /proc/net/snmp)
  echo "$nic $vl $q $s"
}
prev=($(rd))
echo "t nic_mbit vlan_mbit e51_mbit e52_mbit e51_drops host_retr_pct"
for i in $(seq 1 $N); do
  sleep 1; cur=($(rd))
  awk -v t=$i -v a="${prev[*]}" -v b="${cur[*]}" 'BEGIN{split(a,p," "); split(b,c," ");
    os=c[6]-p[6]; rs=c[7]-p[7];
    printf "%d %.0f %.0f %.0f %.0f %d %.2f\n", t, (c[1]-p[1])*8/1e6, (c[2]-p[2])*8/1e6, (c[3]-p[3])*8/1e6, (c[4]-p[4])*8/1e6, c[5]-p[5], (os>0?100*rs/os:0)}'
  prev=("${cur[@]}")
done
