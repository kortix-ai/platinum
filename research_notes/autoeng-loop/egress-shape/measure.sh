#!/bin/bash
# Bench CP, with the lane lock held: public upload + chunk GETs (v4, v6), private path alone, and
# private path under a saturating upload, on H, with the kernel default (open) vs the new
# classful shaper (prio). ABBA over ROUNDS. Restores the kernel default qdisc on exit.
set -u
D=/root/egress-shape-proof; OUT=${OUT:-$D/out}; mkdir -p $OUT
KEY=/root/.ssh/lane_hosts_ed25519
H=${H:-195.154.103.228}
ROUNDS=${ROUNDS:-2}; SHAPE=${SHAPE:-950}
PRIV_DST=${PRIV_DST:?}; PRIV_MODE=${PRIV_MODE:-tcp}; VDEV=${VDEV:-}; PRIV_PORT=${PRIV_PORT:-29991}
PFX=nettest-es/
SH="ssh -o BatchMode=yes -o ConnectTimeout=15 -i $KEY ubuntu@$H"
log() { echo "$(date -u +%FT%TZ) $*" | tee -a $OUT/measure.log; }
emit() { sed "s/^{/{\"host\":\"$H\",\"round\":$R,\"mode\":\"$mode\",/" | tee -a $OUT/measure.jsonl; }
restore() { $SH "sudo -n env PT_PUBLIC_EGRESS_MBIT=0 /tmp/es/tree/infra/scripts/egress-shape.sh; tc qdisc show dev eno12399np0 root" 2>&1 | tee -a $OUT/measure.log; }
trap 'log "exit: restoring the kernel default qdisc"; restore' EXIT
setmode() {
  if [ "$1" = open ]; then restore
  else $SH "sudo -n env PT_PUBLIC_EGRESS_MBIT=$SHAPE /tmp/es/tree/infra/scripts/egress-shape.sh; tc qdisc show dev eno12399np0 root | head -1" 2>&1 | tee -a $OUT/measure.log; fi
}
privcmd() {  # label secs
  if [ "$PRIV_MODE" = tcp ]; then echo "/tmp/es/netblast tcp -c $PRIV_DST:$PRIV_PORT -P 8 -t ${2}s -label $1"
  else echo "/tmp/es/netblast udp -c $PRIV_DST:$PRIV_PORT -P 4 -gso 1400 -t ${2}s -label $1"; fi
}
phase_s3() {  # fam
  log "round $R mode $mode s3 family $1"
  $SH "sudo -n /tmp/es/sample.sh 42 $VDEV > /tmp/es/sample.txt 2>&1 &
       sudo -n /tmp/es/s3fam -prefix $PFX -family $1 -label bg-put -op put -streams 16 -size 64MiB -total 4GiB > /tmp/es/bg.json 2>/tmp/es/bg.err &
       sleep 6
       sudo -n /tmp/es/s3fam -prefix $PFX -family $1 -label c1s64 -op chunk -streams 64 -size 1MiB -n 1024
       sudo -n /tmp/es/s3fam -prefix $PFX -family $1 -label c1s8 -op chunk -streams 8 -size 1MiB -n 256
       sudo -n /tmp/es/s3fam -prefix $PFX -family $1 -label c1s1 -op chunk -streams 1 -size 1MiB -n 128
       wait; cat /tmp/es/bg.json; cat /tmp/es/sample.txt >&2" 2>$OUT/sample-$mode-r$R-s3v$1.txt | emit
}
phase_priv() {
  log "round $R mode $mode private alone"
  $SH "sudo -n /tmp/es/sample.sh 17 $VDEV > /tmp/es/sample.txt 2>&1 & sleep 1; $(privcmd priv-alone 15); wait; cat /tmp/es/sample.txt >&2" \
    2>$OUT/sample-$mode-r$R-priv.txt | emit
}
phase_mix() {
  log "round $R mode $mode private under a saturating upload"
  $SH "sudo -n /tmp/es/sample.sh 40 $VDEV > /tmp/es/sample.txt 2>&1 &
       sudo -n /tmp/es/s3fam -prefix $PFX -family 6 -label bg-put-mix -op put -streams 16 -size 64MiB -total 4GiB > /tmp/es/bg.json 2>/tmp/es/bg.err &
       sleep 8; $(privcmd priv-under-upload 15); wait; cat /tmp/es/bg.json; cat /tmp/es/sample.txt >&2" \
    2>$OUT/sample-$mode-r$R-mix.txt | emit
}
R=0; mode=setup
log "setup chunks"; $SH "sudo -n /tmp/es/s3fam -prefix $PFX -setup-chunks 1024 -setup-chunks4 1 setup" 2>&1 | tail -1 | tee -a $OUT/measure.log
for R in $(seq 1 $ROUNDS); do
  if [ $((R % 2)) = 1 ]; then modes="open prio"; fams="6 4"; else modes="prio open"; fams="4 6"; fi
  for mode in $modes; do
    setmode $mode
    for f in $fams; do phase_s3 $f; done
    phase_priv
    phase_mix
  done
done
mode=cleanup; log "cleanup"; $SH "sudo -n /tmp/es/s3fam -prefix $PFX cleanup" 2>&1 | tail -1 | tee -a $OUT/measure.log
log "done"
