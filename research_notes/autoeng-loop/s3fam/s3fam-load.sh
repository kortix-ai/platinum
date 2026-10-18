#!/bin/bash
# Bench CP, under the lane lock: chunk GET latency while the same host saturates its public
# egress with a 16-stream upload (the prod pattern: stop-snapshot pushes beside resume fetches).
# Per family, unshaped vs cake just under the cap. Restores the qdisc at the end.
set -u
OUT=/root/s3fam; KEY=/root/.ssh/lane_hosts_ed25519
H=${H:-195.154.103.228}
ROUNDS=${ROUNDS:-2}
SHAPE=${SHAPE:-950}
PFX=nettest-s3v4/
S="ssh -o BatchMode=yes -o ConnectTimeout=15 -i $KEY ubuntu@$H"
log() { echo "$(date -u +%FT%TZ) $*" | tee -a $OUT/load.log; }
trap '$S "sudo -n tc qdisc show dev eno12399np0 root | grep -q cake && sudo -n tc qdisc del dev eno12399np0 root; tc qdisc show dev eno12399np0 root" | tee -a $OUT/load.log' EXIT

phase() { # family mode
  local fam=$1 mode=$2
  $S "sudo -n /tmp/s3fam -prefix $PFX -family $fam -label bg-$mode -op put -streams 16 -size 64MiB -total 4GiB > /tmp/s3fam-bg.json 2>/tmp/s3fam-bg.err &
      sleep 5
      sudo -n /tmp/s3fam -prefix $PFX -family $fam -label c1s64-$mode -op chunk -streams 64 -size 1MiB -n 1024
      sudo -n /tmp/s3fam -prefix $PFX -family $fam -label c1s1-$mode -op chunk -streams 1 -size 1MiB -n 128
      sudo -n /tmp/s3fam -prefix $PFX -family $fam -label c1s8-$mode -op chunk -streams 8 -size 1MiB -n 256
      wait; cat /tmp/s3fam-bg.json" 2>>$OUT/err.log | sed "s/^{/{\"host\":\"$H\",\"round\":$R,/" | tee -a $OUT/load.jsonl
}

log "setup"; $S "sudo -n /tmp/s3fam -prefix $PFX -setup-chunks 1024 -setup-chunks4 1 setup" 2>&1 | tail -1 | tee -a $OUT/load.log
for R in $(seq 1 $ROUNDS); do
  for mode in open cake; do
    if [ $mode = cake ]; then
      $S "sudo -n modprobe sch_cake; sudo -n tc qdisc replace dev eno12399np0 root cake bandwidth ${SHAPE}mbit besteffort; tc qdisc show dev eno12399np0 root" | tee -a $OUT/load.log
    else
      $S "sudo -n tc qdisc show dev eno12399np0 root | grep -q cake && sudo -n tc qdisc del dev eno12399np0 root; tc qdisc show dev eno12399np0 root" | tee -a $OUT/load.log
    fi
    if [ $((R % 2)) -eq 1 ]; then order="4 6"; else order="6 4"; fi
    for fam in $order; do
      log "round $R mode $mode family $fam"
      phase $fam $mode
    done
  done
done
log "load done"; $S "sudo -n /tmp/s3fam -prefix $PFX cleanup" 2>&1 | tail -1 | tee -a $OUT/load.log
