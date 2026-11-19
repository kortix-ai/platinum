#!/bin/bash
# Runs on the bench CP under lane-run. Drives s3fam on both lane hosts, sequentially.
# Output: /root/s3fam/results.jsonl (+ per-host nic/qdisc snapshots).
set -u
OUT=/root/s3fam; mkdir -p $OUT
KEY=/root/.ssh/lane_hosts_ed25519
HOSTS="${HOSTS:-195.154.103.228 195.154.103.233}"
ROUNDS=${ROUNDS:-3}
PFX=nettest-s3v4/
S="ssh -o BatchMode=yes -o ConnectTimeout=15 -i $KEY"
log() { echo "$(date -u +%FT%TZ) $*" | tee -a $OUT/run.log; }

for h in $HOSTS; do
  scp -q -o BatchMode=yes -i $KEY /root/s3fam/s3fam ubuntu@$h:/tmp/s3fam && $S ubuntu@$h 'chmod +x /tmp/s3fam' || { log "scp to $h failed"; exit 1; }
done

first=${HOSTS%% *}
log "setup on $first"
$S ubuntu@$first "sudo -n /tmp/s3fam -prefix $PFX setup" 2>&1 | tail -3 | tee -a $OUT/run.log

run() { # host family label args...
  local h=$1 fam=$2 lbl=$3; shift 3
  $S ubuntu@$h "sudo -n /tmp/s3fam -prefix $PFX -family $fam -label $lbl $*" 2>>$OUT/err.log \
    | sed "s/^{/{\"host\":\"$h\",\"round\":$R,/" | tee -a $OUT/results.jsonl
}

for h in $HOSTS; do
  log "host $h: nic snapshot"
  $S ubuntu@$h 'tc -s qdisc show dev eno12399np0 | head -8; ip -s link show eno12399np0; sudo -n ethtool -S eno12399np0 | grep -iE "drop|discard|err" | grep -v ": 0$"' > $OUT/nic-before-$h.txt 2>&1
  for R in $(seq 1 $ROUNDS); do
    if [ $((R % 2)) -eq 1 ]; then order="4 6"; else order="6 4"; fi
    for fam in $order; do
      log "host $h round $R family $fam"
      run $h $fam put1   -op put   -streams 1  -size 64MiB -total 1GiB
      run $h $fam put16  -op put   -streams 16 -size 64MiB -total 2GiB
      run $h $fam get1   -op get   -streams 1  -size 64MiB -total 1GiB
      run $h $fam get16  -op get   -streams 16 -size 64MiB -total 2GiB
      run $h $fam c1s64  -op chunk -streams 64 -size 1MiB  -n 1024
      run $h $fam c1s1   -op chunk -streams 1  -size 1MiB  -n 128
      run $h $fam c4s16  -op chunk -streams 16 -size 4MiB  -n 256
    done
  done
  $S ubuntu@$h 'tc -s qdisc show dev eno12399np0 | head -8; ip -s link show eno12399np0; sudo -n ethtool -S eno12399np0 | grep -iE "drop|discard|err" | grep -v ": 0$"' > $OUT/nic-after-$h.txt 2>&1
done
log "cleanup"
$S ubuntu@$first "sudo -n /tmp/s3fam -prefix $PFX cleanup" 2>&1 | tail -3 | tee -a $OUT/run.log
log "done"
