# pace.sh (workscan.rs): what placement.sh and cleanup.sh delete goes in
# batches, each after the box's disk is no longer stalled, so a deletion never
# pushes io "full" pressure over the guard's ceiling (host-agent pt-guard.sh
# PSI_CEIL, 50% unless /run/pt/guard.conf says otherwise). The wait is bounded
# (PACE_MAX seconds per batch), so a box whose disk is busy for other reasons
# still gets its space back, slowly. ionice cannot do this: the guests' virtio
# disks use the `none` scheduler, which ignores IO priorities.
PSI_CEIL=$(sed -n 's/^PT_GUARD_PSI_CEIL=\([0-9][0-9]*\)$/\1/p' "${PT_GUARD_CONF:-/run/pt/guard.conf}" 2>/dev/null | tail -n 1)
PSI_CEIL=${PSI_CEIL:-50}
PACE_AT=${PACE_AT:-$((PSI_CEIL * 7 / 10))}
PACE_MAX=${PACE_MAX:-60}
PACE_BATCH=${PACE_BATCH:-500}
PT_PSI_IO=${PT_PSI_IO:-/proc/pressure/io}
# iofull: io "full" pressure over the last 10 s, whole percent (0 when unknown).
iofull() { awk '/^full/ { v = $2; sub(/avg10=/, "", v); printf "%d\n", v; f = 1; exit } END { if (!f) print 0 }' "$PT_PSI_IO" 2>/dev/null || echo 0; }
pace() {
  pw=0
  while [ "$(iofull)" -ge "$PACE_AT" ] && [ "$pw" -lt "$PACE_MAX" ]; do sleep 1; pw=$((pw + 1)); done
  return 0
}
export -f iofull pace
export PACE_AT PACE_MAX PT_PSI_IO
# del_paced <path>: it and everything under it, PACE_BATCH entries at a time,
# deepest first, never into another filesystem (a placed folder's mount point
# stays, and so does every folder above it). 0 when it is gone.
del_paced() {
  [ -e "$1" ] || [ -L "$1" ] || return 0
  if [ -L "$1" ] || [ ! -d "$1" ]; then pace; rm -f -- "$1"; return; fi
  find "$1" -xdev -depth -print0 2>/dev/null | xargs -0 -r -n "$PACE_BATCH" bash -c 'pace; rm -df -- "$@" 2>/dev/null; true' _
  [ ! -e "$1" ]
}
# empty_paced <dir>: everything under it, paced, never into another filesystem
# below it; the folder itself (a mount point) stays. 0 when it is empty.
empty_paced() {
  [ -d "$1" ] || return 0
  find "$1" -xdev -mindepth 1 -depth -print0 2>/dev/null | xargs -0 -r -n "$PACE_BATCH" bash -c 'pace; rm -df -- "$@" 2>/dev/null; true' _
  [ -z "$(ls -A "$1" 2>/dev/null)" ]
}
