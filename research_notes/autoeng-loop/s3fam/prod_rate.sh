#!/bin/bash
# Read-only: per-second public vs private egress (uplink minus the private-network VLAN) and
# host-wide TCP OutSegs/RetransSegs, for D seconds. Prints one line per second + summary.
D=${1:-120}
UP=eno12399np0
PN=$(ls /sys/class/net | grep -E '^pn' | head -1)
tcp() { awk '/^Tcp:/{if(h){print $12, $13; exit} h=1}' /proc/net/snmp; }
rd() { echo "$(cat /sys/class/net/$UP/statistics/tx_bytes) $(cat /sys/class/net/$PN/statistics/tx_bytes 2>/dev/null || echo 0) $(tcp)"; }
prev=$(rd)
for i in $(seq 1 $D); do
  sleep 1
  cur=$(rd)
  set -- $prev $cur
  # $1 up_tx $2 pn_tx $3 out $4 retr | $5 up_tx $6 pn_tx $7 out $8 retr
  up=$(( ($5-$1)*8/1000000 )); pn=$(( ($6-$2)*8/1000000 )); pub=$((up-pn))
  out=$(( $7-$3 )); re=$(( $8-$4 ))
  echo "$pub $pn $out $re"
  prev=$cur
done > /tmp/.prate.$$
echo "pn=$PN"
sort -n /tmp/.prate.$$ | awk '{a[NR]=$1; s+=$1} END {printf "public tx Mb/s: mean %d p50 %d p90 %d p99 %d max %d\n", s/NR, a[int(NR*0.5)+1], a[int(NR*0.9)], a[int(NR*0.99)], a[NR]}'
awk '{s+=$2; if($2>m)m=$2} END {printf "private tx Mb/s: mean %d max %d\n", s/NR, m}' /tmp/.prate.$$
awk '{o+=$3; r+=$4} END {printf "tcp retrans %.2f%% (%d/%d)\n", 100*r/(o>0?o:1), r, o}' /tmp/.prate.$$
# retrans% bucketed by public rate
awk '{b=int($1/250)*250; o[b]+=$3; r[b]+=$4; n[b]++} END {for (k in o) printf "  public %4d-%4d Mb/s: %3d s, retrans %.2f%%\n", k, k+249, n[k], 100*r[k]/(o[k]>0?o[k]:1)}' /tmp/.prate.$$ | sort -n -k2
rm -f /tmp/.prate.$$
