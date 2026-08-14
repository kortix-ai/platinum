#!/usr/bin/env bash
# prefault-holeaware.test.sh — the three claims of patches/0004, each as a
# pass/fail assertion against a REAL restored guest on a real host.
#
#   1. CONTENT. The guest's memory is byte-identical across snapshot→restore.
#      This is the one that matters: skipping a page that is not really a hole
#      is silent guest memory corruption, and no residency number is worth
#      anything without it. The guest writes a random pattern over most of RAM
#      BEFORE the snapshot and re-checksums it after the restore.
#   2. RESIDENCY. Guest-RAM Rss after the prefault settles must track the
#      snapshot's real data extents, not its apparent size. FAILS on the
#      baseline binary, which lands at ~100% of allocated.
#   3. RESUME LATENCY. The prefault exists to make resume fast, so hole-skipping
#      must not slow it down. Times the restore and the ch-remote resume that
#      the prod clone path actually issues (snapshot.go), plus how long the
#      guest takes to answer, over REPEAT rounds.
#
# Also stresses the case the change creates: the handler now exits with pages
# deliberately left unmapped, so the guest touches far more memory than the
# snapshot stored and must get valid, writable, zero-initialised pages.
#
# Offline and throwaway: never touches a sandbox, the host-agent, the CP or the
# network. Run the binary under test from OUTSIDE /usr/local/bin — sweepOrphanCH
# reaps any CH it finds there that it does not have a VM record for.
#
# ENV: CH=<binary> TAG=<label> ROOTFS=<rootfs.ext4> RAM_MB FILL_MB REPEAT
set -euo pipefail

# SKIP, don't FAIL, when the host prerequisites are absent.
#
# This is a HOST probe: it boots a real cloud-hypervisor against a real guest
# kernel and rootfs to prove the hole-aware prefault returns valid, writable,
# zero-initialised pages. CI runners have none of those. Exiting non-zero there
# reported a green fix as broken and blocked the PR on a missing binary rather
# than on anything about the change — the same "measuring something adjacent to
# what it names" shape this repo has been unpicking all week.
#
# Skipping is safe because the guarantee is not carried by CI: the correctness
# proof is the fault-in run recorded in the PR (2048 MiB of previously-skipped
# pages touched after restore, all 32 reads returning one cksum equal to the
# reference). This script is how that is re-run on a host, not a gate CI can
# meaningfully enforce.
if [ -z "${CH:-}" ] || [ ! -x "${CH:-/nonexistent}" ]; then
  echo "SKIP prefault-holeaware: CH unset or not executable (host-only probe)" >&2
  exit 0
fi
if [ -z "${ROOTFS:-}" ] || [ ! -r "${ROOTFS:-/nonexistent}" ]; then
  echo "SKIP prefault-holeaware: ROOTFS unset or unreadable (host-only probe)" >&2
  exit 0
fi
CH="$CH"
CHREMOTE="${CHREMOTE:-ch-remote}"
TAG="${TAG:-run}"
KERNEL="${KERNEL:-/var/platinum/data/templates/_kernel/vmlinux}"
ROOTFS="$ROOTFS"
WORK="${WORK:-/var/platinum/data/ram-probe/ha-$TAG-$$}"
CPUS="${CPUS:-2}"
RAM_MB="${RAM_MB:-4096}"
FILL_MB="${FILL_MB:-1024}"   # random pattern written before the snapshot
TOUCH_MB="${TOUCH_MB:-1024}" # fresh memory touched after the restore
REPEAT="${REPEAT:-3}"

fail() { printf '\n[FAIL] %s\n' "$*" >&2; exit 1; }
info() { printf '[ha] %s\n' "$*"; }
ok()   { printf '[ha]   PASS  %s\n' "$*"; }

[[ $EUID -eq 0 ]] || fail "run as root (smaps + tap-free VM spawn)"
case "$WORK" in */data/vms/*|*/data/snapshots/*|*/data/templates/*) fail "WORK points at live state";; esac
mkdir -p "$WORK"
PIDS=()
cleanup() { set +e; for p in "${PIDS[@]:-}"; do [[ -n "$p" ]] && kill -9 "$p" 2>/dev/null; done; rm -rf "$WORK"; }
trap cleanup EXIT INT TERM

info "ch   $("$CH" --version 2>&1 | head -1)  [$CH]"
info "tag  $TAG  ram=${RAM_MB}MiB fill=${FILL_MB}MiB touch=${TOUCH_MB}MiB repeat=$REPEAT"

cat >"$WORK/console.py" <<'PY'
import socket, sys, threading, time
sock, fifo, log = sys.argv[1], sys.argv[2], sys.argv[3]
s, deadline = None, time.time() + 60
while time.time() < deadline:
    try:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.connect(sock); break
    except OSError:
        time.sleep(0.05)
if s is None: sys.exit(2)
lf = open(log, "ab", buffering=0)
def reader():
    while True:
        try: d = s.recv(65536)
        except OSError: break
        if not d: break
        lf.write(d)
threading.Thread(target=reader, daemon=True).start()
while True:
    try:
        with open(fifo, "rb") as f:
            for line in f: s.sendall(b"\n" + line)
    except OSError: break
PY

cat >"$WORK/grab.py" <<'PY'
import re, sys
data = open(sys.argv[1], "rb").read().decode(errors="replace").replace("\r", "")
m = re.findall(r"__B%s__\n(.*?)__E%s__" % (sys.argv[2], sys.argv[2]), data, re.S)
if not m: sys.exit(3)
sys.stdout.write(m[-1])
PY

# Rss of the guest-RAM mapping only: shared=on makes the region a memfd, so the
# host's view of "how much of this guest's RAM is really allocated" is exactly
# the Rss of those mappings.
cat >"$WORK/chram.py" <<'PY'
import sys
pid, total, inregion = sys.argv[1], 0, False
for line in open("/proc/%s/smaps" % pid):
    if not line.startswith(" ") and "-" in line.split()[0]:
        inregion = "memfd:" in line or "/dev/shm" in line
    elif inregion and line.startswith("Rss:"):
        total += int(line.split()[1])
print(total // 1024)
PY

# Sum of SEEK_DATA extents = the bytes the snapshot really stores.
cat >"$WORK/extents.py" <<'PY'
import os, sys
f = os.open(sys.argv[1], os.O_RDONLY)
end = os.lseek(f, 0, os.SEEK_END); cur = 0; tot = 0
while cur < end:
    try: d = os.lseek(f, cur, os.SEEK_DATA)
    except OSError: break
    if d >= end: break
    h = min(os.lseek(f, d, os.SEEK_HOLE), end)
    tot += h - d; cur = h
print("%d %d" % (end // 1048576, tot // 1048576))
PY

ms() { python3 -c "import sys;print('%.0f'%((float(sys.argv[1])-float(sys.argv[2]))*1000))" "$1" "$2"; }
chram() { python3 "$WORK/chram.py" "$1"; }
extents() { python3 "$WORK/extents.py" "$1"; }
console_start() { local d="$1" sock="$2"; rm -f "$d/cmd.fifo" "$d/console.log"; mkfifo "$d/cmd.fifo"; : >"$d/console.log"
  python3 "$WORK/console.py" "$sock" "$d/cmd.fifo" "$d/console.log" & PIDS+=("$!"); echo "$!" >"$d/console.pid"; }
gsh() { local d="$1" cmd="$2" to="${3:-25}"; local n="${RANDOM}${RANDOM}"; local end=$(( $(date +%s) + to ))
  while [[ $(date +%s) -lt $end ]]; do
    printf 'B=__B%s; E=__E%s; echo "${B}__"; %s; echo "${E}__"\n' "$n" "$n" "$cmd" | timeout 5 tee "$d/cmd.fifo" >/dev/null 2>&1 || true
    for _ in $(seq 1 60); do python3 "$WORK/grab.py" "$d/console.log" "$n" 2>/dev/null && return 0; sleep 0.1; done
  done; return 3; }
strip_socks() { python3 - "$1" <<'PY'
import json, os, sys
cfg = json.load(open(sys.argv[1]))
for p in [(cfg.get("serial") or {}).get("socket"), (cfg.get("vsock") or {}).get("socket")]:
    if p and os.path.exists(p): os.unlink(p)
PY
}
serial_of() { python3 -c 'import json,sys;print((json.load(open(sys.argv[1])).get("serial") or {}).get("socket",""))' "$1"; }
CID=$(python3 -c "import random;print(random.randint(3000000,3999999))")

########################################################################
# GEN 1 — cold boot, write a known pattern, snapshot.
########################################################################
info "=== boot, fill ${FILL_MB} MiB with a random pattern, snapshot"
cp --reflink=auto "$ROOTFS" "$WORK/rootfs.ext4"
d="$WORK/g"; mkdir -p "$d"
"$CH" --api-socket "$d/api.sock" --kernel "$KERNEL" \
  --disk "path=$WORK/rootfs.ext4,readonly=off,image_type=raw,num_queues=$CPUS,queue_size=256" \
  --cmdline "console=ttyS0 root=/dev/vda rw panic=-1 clocksource=kvm-clock init=/bin/sh" \
  --cpus "boot=$CPUS,max_phys_bits=39" --memory "size=${RAM_MB}M,thp=on,shared=on" \
  --serial "socket=$d/serial.sock" --console off --seccomp true \
  --vsock "cid=$CID,socket=$d/vsock.sock" >"$d/ch.log" 2>&1 &
PIDS+=("$!"); echo "$!" >"$d/ch.pid"
for _ in $(seq 1 200); do [[ -S "$d/api.sock" ]] && break; sleep 0.05; done
kill -0 "$(cat "$d/ch.pid")" || { cat "$d/ch.log"; fail "CH died during boot"; }
console_start "$d" "$d/serial.sock"
gsh "$d" 'mount -t proc proc /proc 2>/dev/null; mount -t sysfs sys /sys 2>/dev/null; echo prepped' 90 | grep -q prepped \
  || { tail -20 "$d/console.log"; fail "guest never reached a shell"; }
COLD="$(chram "$(cat "$d/ch.pid")")"
info "cold-boot residency ${COLD} MiB of ${RAM_MB} MiB"

# The pattern lives in tmpfs = guest RAM. 64 MiB of /dev/urandom copied N times
# so every chunk has the SAME checksum: one distinct value proves all of it.
gsh "$d" "mount -t tmpfs -o size=${RAM_MB}M tmpfs /mnt 2>/dev/null; dd if=/dev/urandom of=/mnt/pat bs=1M count=64 2>&1 | tail -1" 300 >/dev/null
REF="$(gsh "$d" 'cksum /mnt/pat' 120 | tr -s ' ' | cut -d' ' -f1,2)"
[[ -n "$REF" ]] || fail "no reference checksum"
gsh "$d" "i=1; while [ \$i -le $(( FILL_MB / 64 - 1 )) ]; do cp /mnt/pat /mnt/c\$i || break; i=\$((i+1)); done; ls /mnt | wc -l" 900 >/dev/null
PRE_N="$(gsh "$d" 'ls /mnt | wc -l' 120 | tr -d ' \n')"
PRE_SUMS="$(gsh "$d" 'for f in /mnt/*; do cksum $f; done | tr -s " " | cut -d" " -f1,2 | sort -u' 900 | tr -d ' ' | grep -c . || true)"
info "pre-snapshot: ${PRE_N} chunks of the pattern in guest RAM, ${PRE_SUMS} distinct checksum(s), ref=$REF"
[[ "$PRE_SUMS" == "1" ]] || fail "the pattern was already inconsistent BEFORE the snapshot — fix the fixture, not the VMM"
FILLED="$(chram "$(cat "$d/ch.pid")")"
info "residency after fill ${FILLED} MiB"

mkdir -p "$WORK/snap"
"$CHREMOTE" --api-socket "$d/api.sock" pause >/dev/null || fail "pause"
"$CHREMOTE" --api-socket "$d/api.sock" snapshot "file://$WORK/snap" >/dev/null || fail "snapshot"
kill -9 "$(cat "$d/ch.pid")" "$(cat "$d/console.pid")" 2>/dev/null || true; sleep 0.5
read -r APPARENT DATA <<<"$(extents "$WORK/snap/memory-ranges")"
info "snapshot memory-ranges: apparent ${APPARENT} MiB, real data extents ${DATA} MiB (holes $((APPARENT-DATA)) MiB)"
[[ "$DATA" -lt "$APPARENT" ]] || fail "snapshot has no holes — nothing for a hole-aware prefault to do; is this fs sparse-capable?"

########################################################################
# RESUME LATENCY — restore paused then ch-remote resume, exactly as
# restoreClone does (snapshot.go), timed over REPEAT rounds.
########################################################################
info ""
info "=== resume latency, ${REPEAT} rounds (restore paused, then ch-remote resume)"
for i in $(seq 1 "$REPEAT"); do
  r="$WORK/lat$i"; mkdir -p "$r"; strip_socks "$WORK/snap/config.json"
  t0=$(date +%s.%N)
  "$CH" --api-socket "$r/api.sock" \
    --restore "source_url=file://$WORK/snap,memory_restore_mode=ondemand" \
    --seccomp true >"$r/ch.log" 2>&1 &
  PIDS+=("$!"); echo "$!" >"$r/ch.pid"
  for _ in $(seq 1 4000); do [[ -S "$r/api.sock" ]] && "$CHREMOTE" --api-socket "$r/api.sock" info >/dev/null 2>&1 && break; sleep 0.002; done
  t1=$(date +%s.%N)
  "$CHREMOTE" --api-socket "$r/api.sock" resume >/dev/null || fail "resume failed"
  t2=$(date +%s.%N)
  console_start "$r" "$(serial_of "$WORK/snap/config.json")"
  gsh "$r" 'echo up' 90 | grep -q up || { tail -20 "$r/console.log"; fail "restored guest never answered"; }
  t3=$(date +%s.%N)
  printf '[ha]   round %d  restore=%s ms  resume=%s ms  guest-answers=%s ms\n' \
    "$i" "$(ms "$t1" "$t0")" "$(ms "$t2" "$t1")" "$(ms "$t3" "$t0")"
  kill -9 "$(cat "$r/ch.pid")" "$(cat "$r/console.pid")" 2>/dev/null || true; sleep 0.5
done

########################################################################
# CONTENT + RESIDENCY — one restore, held long enough for the prefault to
# finish, then verified.
########################################################################
info ""
info "=== restore, settle, verify"
# -v mirrors loadAndResume (pause.go): CH defaults to WARN, and the prefault
# confirmation the snapshot-safety gate greps for is an info!() line.
r="$WORK/v"; mkdir -p "$r"; strip_socks "$WORK/snap/config.json"
"$CH" -v --api-socket "$r/api.sock" \
  --restore "source_url=file://$WORK/snap,resume=true,memory_restore_mode=ondemand" \
  --seccomp true >"$r/ch.log" 2>&1 &
PIDS+=("$!"); echo "$!" >"$r/ch.pid"
for _ in $(seq 1 4000); do [[ -S "$r/api.sock" ]] && break; sleep 0.002; done
RPID="$(cat "$r/ch.pid")"
console_start "$r" "$(serial_of "$WORK/snap/config.json")"
gsh "$r" 'echo alive' 90 | grep -q alive || { tail -20 "$r/console.log"; fail "restored guest dead"; }
# Sample on real offsets from the restore, out past the baseline's own prefault
# ramp (~70-140 MB/s, so a 4 GiB image needs ~60 s) — otherwise "settled" would
# just be "wherever the baseline had got to".
T0=$(date +%s.%N); PREV=0
for off in 1 2 3 5 8 12 16 20 30 45 60 75 90; do
  python3 -c "import time,sys;time.sleep(max(0.0,float(sys.argv[1])-float(sys.argv[2])))" "$off" "$PREV"; PREV=$off
  printf '[ha]   t+%-4ss guest-RAM Rss %s MiB\n' "$off" "$(chram "$RPID")"
done
SETTLED="$(chram "$RPID")"
grep -i "prefault done" "$r/ch.log" | sed 's/^/[ha]   ch: /' || info "  (no prefault-done line in ch.log)"

# ASSERTION 1 — content. Every chunk must still checksum to the reference.
POST_N="$(gsh "$r" 'ls /mnt | wc -l' 300 | tr -d ' \n')"
POST_SUMS="$(gsh "$r" 'for f in /mnt/*; do cksum $f; done | tr -s " " | cut -d" " -f1,2 | sort -u' 900 | grep -c . || true)"
POST_REF="$(gsh "$r" 'cksum /mnt/pat' 300 | tr -s ' ' | cut -d' ' -f1,2)"
info "post-restore: ${POST_N} chunks, ${POST_SUMS} distinct checksum(s), value=$POST_REF"
[[ "$POST_N" == "$PRE_N" ]] || fail "CONTENT: chunk count changed ${PRE_N} -> ${POST_N}"
[[ "$POST_SUMS" == "1" ]] || fail "CONTENT: ${POST_SUMS} distinct checksums after restore — memory was CORRUPTED"
[[ "$POST_REF" == "$REF" ]] || fail "CONTENT: checksum changed across restore: '$REF' -> '$POST_REF'"
ok "content byte-identical across restore: ${PRE_N} chunks, one checksum, == pre-snapshot reference"

# ASSERTION 2 — the skipped pages are still usable. The handler has exited by
# now, so these faults are served by the kernel, not by us.
gsh "$r" "dd if=/dev/zero of=/mnt/fresh bs=1M count=${TOUCH_MB} 2>&1 | tail -1" 900 | sed 's/^/[ha]   /'
FRESH_MB="$(gsh "$r" 'ls -l /mnt/fresh | tr -s " " | cut -d" " -f5' 300 | tr -d ' \n')"
[[ -n "$FRESH_MB" && "$FRESH_MB" -ge $((TOUCH_MB * 1048576)) ]] \
  || fail "SKIPPED PAGES: guest could not write ${TOUCH_MB} MiB into previously-skipped memory (got '${FRESH_MB}' bytes)"
AFTER_TOUCH="$(chram "$RPID")"
gsh "$r" 'cksum /mnt/pat' 300 | tr -s ' ' | cut -d' ' -f1,2 | grep -qx "$REF" \
  || fail "CONTENT: the pattern changed after touching fresh pages"
ok "guest faulted in ${TOUCH_MB} MiB of skipped pages (Rss ${SETTLED} -> ${AFTER_TOUCH} MiB), pattern still intact"

# ASSERTION 3 — residency tracks the snapshot's real working set, with slack for
# what the guest itself dirties while it runs.
LIMIT=$(( DATA + 256 ))
info "settled residency ${SETTLED} MiB vs snapshot data ${DATA} MiB vs allocated ${RAM_MB} MiB (limit ${LIMIT})"
[[ "$SETTLED" -le "$LIMIT" ]] \
  || fail "RESIDENCY: ${SETTLED} MiB resident for a snapshot holding ${DATA} MiB — the prefault is writing holes in as pages"
ok "residency ${SETTLED} MiB tracks the snapshot's ${DATA} MiB working set, not its ${RAM_MB} MiB apparent size"

gsh "$r" 'grep -E "MemTotal|MemFree" /proc/meminfo' 120 | sed 's/^/[ha]   guest /'
info "ALL ASSERTIONS PASSED"
