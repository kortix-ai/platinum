#!/usr/bin/env bash
# resnapshot-partial-residency.test.sh — does the snapshot-safety gate in
# pause.go still hold under patches/0004?
#
# prefault-holeaware.test.sh covers boot -> snapshot -> restore -> verify. That
# is NOT the cycle pause.go guards. pauseAndSave's gate protects
#
#     restore(ondemand) -> STOP-SNAP -> restore
#
# and it does so by waiting for CH's "UFFD handler: prefault done" marker, whose
# contract (waitForUFFDPrefault, pause.go) is stated as: "the background
# page-fault drain finished, guest RAM is fully resident, and a snapshot taken
# now will be COMPLETE."
#
# Under 0004 the middle clause is no longer literally true. The prefault now
# SKIPS pages that are holes in the snapshot file, so the marker fires with the
# majority of guest RAM deliberately non-resident. The string still matches, so
# the gate still opens. The question this script answers is whether the gate's
# GUARANTEE — the snapshot taken right after it is complete — survives.
#
# The claim under test: the skipped pages were holes in the source snapshot,
# i.e. genuinely zero, so re-snapshotting a partially-resident VM reads them as
# zero, which is correct. If that is wrong we get TORN SNAPSHOTS — the
# 2026-08-11 quarantine class. Reasoning does not settle it; a checksum does.
#
# SHAPE
#   gen0  cold boot, write FILL_MB of a known random pattern into guest RAM,
#         snapshot A, record A's apparent-vs-allocated size.
#   gen1  restore from A with memory_restore_mode=ondemand, wait for the exact
#         marker the gate greps for, and WITHOUT reading the pattern back
#         (reading would fault everything in and destroy the condition under
#         test) write a SECOND pattern into what is now hole territory, then
#         snapshot B while residency is still far below the allocation.
#   ...   repeated GENS times (B -> C -> ...), verifying nothing in between, so
#         any per-generation erosion compounds instead of being masked.
#   last  restore from the final snapshot and checksum BOTH patterns against
#         references taken before they were ever snapshotted.
#
# Pattern 1 tests pages that WERE data in the snapshot and must be prefaulted.
# Pattern 2 tests pages the guest wrote into previously-skipped territory after
# the handler had already exited — those faults are served by the kernel as
# fresh shmem pages, and they must still land in the next snapshot.
#
# Run it against BOTH binaries. The pre-0004 binary is the CONTROL: it prefaults
# densely, so it re-snapshots from full residency and MUST pass. A harness that
# cannot pass on the control is not measuring anything.
#
# Offline and throwaway: never touches a sandbox, the host-agent, the CP or the
# network. Run the binary under test from OUTSIDE /usr/local/bin — sweepOrphanCH
# (reaper.go) kills any cloud-hypervisor it finds at that path without a VM
# record, and would reap this probe mid-run.
#
# ENV: CH=<binary> TAG=<label> ROOTFS=<rootfs.ext4> RAM_MB FILL_MB POST_FILL_MB GENS KEEP
set -euo pipefail

# SKIP, don't FAIL, when the host prerequisites are absent — same reasoning as
# prefault-holeaware.test.sh: this boots a real VMM against a real guest kernel
# and rootfs, which no CI runner has, and the guarantee is carried by the host
# run recorded in the PR, not by a gate CI could meaningfully enforce.
if [ -z "${CH:-}" ] || [ ! -x "${CH:-/nonexistent}" ]; then
  echo "SKIP resnapshot-partial-residency: CH unset or not executable (host-only probe)" >&2
  exit 0
fi
if [ -z "${ROOTFS:-}" ] || [ ! -r "${ROOTFS:-/nonexistent}" ]; then
  echo "SKIP resnapshot-partial-residency: ROOTFS unset or unreadable (host-only probe)" >&2
  exit 0
fi
CH="$CH"
CHREMOTE="${CHREMOTE:-ch-remote}"
TAG="${TAG:-run}"
KERNEL="${KERNEL:-/var/platinum/data/templates/_kernel/vmlinux}"
ROOTFS="$ROOTFS"
WORK="${WORK:-/var/platinum/data/ram-probe/rs-$TAG-$$}"
CPUS="${CPUS:-2}"
RAM_MB="${RAM_MB:-4096}"
FILL_MB="${FILL_MB:-2048}"        # pattern 1: written before snapshot A
POST_FILL_MB="${POST_FILL_MB:-128}" # pattern 2: written after each restore
GENS="${GENS:-2}"                 # re-snapshot generations after A
KEEP="${KEEP:-0}"
# ADVERSARIAL ADDITIONS (not in the original script):
#  CORRUPT=1  -> after the LAST snapshot, punch a hole over every page that
#                holds the pattern magic. That is EXACTLY the torn-snapshot
#                failure mode under test: a page that held data becomes a hole,
#                so the restore reads it as zeros. If the harness cannot see
#                this, the harness proves nothing.
CORRUPT="${CORRUPT:-0}"
MAGIC="${MAGIC:-PLATINUM-RS-ADVERSARIAL-MAGIC-$(python3 -c 'import random;print("%016x"%random.getrandbits(64))')}"

fail() { printf '\n[FAIL] %s\n' "$*" >&2; exit 1; }
info() { printf '[rs] %s\n' "$*"; }
ok()   { printf '[rs]   PASS  %s\n' "$*"; }

[[ $EUID -eq 0 ]] || fail "run as root (smaps + tap-free VM spawn)"
# A CH launched from the deployed path is indistinguishable from an orphaned
# sandbox to sweepOrphanCH, which pgreps for exactly that string and SIGKILLs
# anything it cannot map to a tracked VM. Refuse rather than race the reaper.
case "$CH" in /usr/local/bin/*) fail "CH=$CH is the deployed path — sweepOrphanCH will reap this probe; copy the binary elsewhere";; esac
case "$WORK" in */data/vms/*|*/data/snapshots/*|*/data/templates/*) fail "WORK points at live state";; esac
[[ "$GENS" -ge 1 ]] || fail "GENS must be >= 1"
mkdir -p "$WORK"
PIDS=()
cleanup() { set +e; for p in "${PIDS[@]:-}"; do [[ -n "$p" ]] && kill -9 "$p" 2>/dev/null; done
  if [[ "$KEEP" == "1" ]]; then echo "[rs] KEEP=1 — leaving $WORK"; else rm -rf "$WORK"; fi; }
trap cleanup EXIT INT TERM

info "ch   $("$CH" --version 2>&1 | head -1)  [$CH]"
info "     sha256 $(sha256sum "$CH" | cut -d' ' -f1)"
info "tag  $TAG  ram=${RAM_MB}MiB fill=${FILL_MB}MiB post-fill=${POST_FILL_MB}MiB gens=$GENS"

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

# Sum of SEEK_DATA extents = the bytes the snapshot really stores. Apparent size
# is what ls reports; allocated is what a torn snapshot would silently shrink.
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

# ADVERSARIAL: exact count of 4 KiB pages that hold DATA in a snapshot file.
# The claim "the skip set is exactly the hole set, with no off-by-one" is
# checkable as arithmetic: prefaulted + served must equal this number.
cat >"$WORK/datapages.py" <<'PY'
import os, sys
f = os.open(sys.argv[1], os.O_RDONLY)
end = os.lseek(f, 0, os.SEEK_END); cur = 0; pages = set()
while cur < end:
    try: d = os.lseek(f, cur, os.SEEK_DATA)
    except OSError: break
    if d >= end: break
    h = min(os.lseek(f, d, os.SEEK_HOLE), end)
    for p in range(d // 4096, (h + 4095) // 4096): pages.add(p)
    cur = h
print(len(pages))
PY
datapages() { python3 "$WORK/datapages.py" "$1"; }
ms() { python3 -c "import sys;print('%.0f'%((float(sys.argv[1])-float(sys.argv[2]))*1000))" "$1" "$2"; }
chram() { python3 "$WORK/chram.py" "$1"; }
extents() { python3 "$WORK/extents.py" "$1"; }
console_start() { local d="$1" sock="$2"; rm -f "$d/cmd.fifo" "$d/console.log"; mkfifo "$d/cmd.fifo"; : >"$d/console.log"
  python3 "$WORK/console.py" "$sock" "$d/cmd.fifo" "$d/console.log" & PIDS+=("$!"); echo "$!" >"$d/console.pid"; }
# Send a command over the serial console and return its output.
#
# The predecessor (prefault-holeaware.test.sh) re-sent the command every ~6 s
# until it saw a result. That is fine for commands that answer inside the
# window and CORRUPTS the ones that do not: the guest tty echoes input the
# moment it arrives, even mid-command, so a re-send splices the echoed command
# line — which contains the end marker as a substring — into the middle of the
# still-running first invocation's output. Checksumming 2 GiB takes longer than
# 6 s, so the captured block came back as "checksum, checksum, <echoed shell
# line>, checksum…". That read as a second distinct checksum and reported
# CORRUPTION on a binary that had not corrupted anything.
#
# So: send once, and re-send only while the guest has not acknowledged — the
# marker appears in the log either as the tty's echo of the command or as the
# command's own first line of output, so its presence means the line landed and
# no further sends are safe.
gsh() { local d="$1" cmd="$2" to="${3:-25}"
  local n="${RANDOM}${RANDOM}"
  local end=$(( $(date +%s) + to ))
  local line; line="$(printf 'B=__B%s; E=__E%s; echo "${B}__"; %s; echo "${E}__"' "$n" "$n" "$cmd")"
  local i=0
  printf '%s\n' "$line" | timeout 5 tee "$d/cmd.fifo" >/dev/null 2>&1 || true
  while [[ $(date +%s) -lt $end ]]; do
    python3 "$WORK/grab.py" "$d/console.log" "$n" 2>/dev/null && return 0
    sleep 0.25
    i=$((i+1))
    if [[ $((i % 12)) -eq 0 ]] && ! grep -q "__B$n" "$d/console.log" 2>/dev/null; then
      printf '%s\n' "$line" | timeout 5 tee "$d/cmd.fifo" >/dev/null 2>&1 || true
    fi
  done; return 3; }

# Read a tagged value out of a guest command's output. Every guest command that
# produces a value tags its lines, and only tagged lines are parsed, so console
# noise — tty echo, kernel messages, a stray boot line — can never be mistaken
# for a result. Untagged output is a HARNESS failure and is named as one rather
# than being counted as a checksum.
tagged() { grep "^$1 " | sed "s/^$1 //" | tr -d '\r'; }

# Guest-side command builders. Both tag their output so `tagged` can pick the
# values out of whatever else is on the console.
ck_one_cmd() { printf 'cksum %s | tr -s " " | cut -d" " -f1,2 | sed "s/^/CK /"' "$1"; }
ck_set_cmd() { printf 'for f in %s/*; do cksum $f; done | tr -s " " | cut -d" " -f1,2 | sort -u | sed "s/^/SUM /"' "$1"; }
count_cmd()  { printf 'ls %s | wc -l | sed "s/^ *//;s/^/N /"' "$1"; }
strip_socks() { python3 - "$1" <<'PY'
import json, os, sys
cfg = json.load(open(sys.argv[1]))
for p in [(cfg.get("serial") or {}).get("socket"), (cfg.get("vsock") or {}).get("socket")]:
    if p and os.path.exists(p): os.unlink(p)
PY
}
serial_of() { python3 -c 'import json,sys;print((json.load(open(sys.argv[1])).get("serial") or {}).get("socket",""))' "$1"; }

# The literal the snapshot-safety gate greps for. Same string, same semantics,
# so a drift in CH's log line breaks this probe the same way it would break
# waitForUFFDPrefault — which is the point.
PREFAULT_MARKER="UFFD handler: prefault done"
wait_prefault() { local logf="$1" to="${2:-300}"
  local end=$(( $(date +%s) + to ))
  while [[ $(date +%s) -lt $end ]]; do
    grep -q "$PREFAULT_MARKER" "$logf" 2>/dev/null && return 0
    sleep 0.2
  done; return 1; }

CID=$(python3 -c "import random;print(random.randint(3000000,3999999))")

########################################################################
# GEN 0 — cold boot, write pattern 1, snapshot A.
########################################################################
info ""
info "=== gen0: cold boot, fill ${FILL_MB} MiB with a random pattern, snapshot A"
cp --reflink=auto "$ROOTFS" "$WORK/rootfs.ext4"
d="$WORK/g0"; mkdir -p "$d"
"$CH" -v --api-socket "$d/api.sock" --kernel "$KERNEL" \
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

# The patterns live in tmpfs = guest RAM. 64 MiB of /dev/urandom copied N times
# so every chunk has the SAME checksum: one distinct value proves all of it.
gsh "$d" "mount -t tmpfs -o size=${RAM_MB}M tmpfs /mnt 2>/dev/null; mkdir -p /mnt/g1 /mnt/g2; dd if=/dev/urandom of=/mnt/g1/pat bs=1M count=64 2>&1 | tail -1" 300 >/dev/null
# ADVERSARIAL: the original script never checks that /mnt is really tmpfs. If
# the mount silently failed the pattern would live on the ROOTFS DISK, not in
# guest RAM, and the whole probe would be vacuous — it would pass no matter what
# happened to memory. Assert it.
MNTFS="$(gsh "$d" 'grep " /mnt " /proc/mounts | awk "{print \$3}" | sed "s/^/FS /"' 60 | tagged FS | tr -d ' \r\n')"
info "guest /mnt filesystem type: '${MNTFS}'"
[[ "$MNTFS" == "tmpfs" ]] || fail "HARNESS: /mnt is '${MNTFS}', not tmpfs — the pattern would be on DISK, not in guest RAM; probe would be vacuous"
# ADVERSARIAL: stamp a locatable magic at the head of the pattern so the host
# can find the exact pages that hold guest pattern data inside memory-ranges and
# corrupt precisely those (and nothing else, so the guest cannot just crash).
gsh "$d" "printf '%s' '$MAGIC' | dd of=/mnt/g1/pat bs=1 conv=notrunc 2>&1 | tail -1" 120 >/dev/null
MAGOK="$(gsh "$d" "head -c ${#MAGIC} /mnt/g1/pat | sed 's/^/MG /'" 60 | tagged MG | tr -d '\r')"
[[ "$MAGOK" == "$MAGIC" ]] || fail "HARNESS: magic stamp did not land in the pattern (got '$MAGOK')"
info "magic stamped at head of pattern: $MAGIC"
REF1="$(gsh "$d" "$(ck_one_cmd /mnt/g1/pat)" 300 | tagged CK)"
[[ -n "$REF1" ]] || fail "HARNESS: no reference checksum for pattern 1 came back over the console"
gsh "$d" "i=1; while [ \$i -le $(( FILL_MB / 64 - 1 )) ]; do cp /mnt/g1/pat /mnt/g1/c\$i || break; i=\$((i+1)); done; echo done" 900 >/dev/null
PRE_N="$(gsh "$d" "$(count_cmd /mnt/g1)" 300 | tagged N | tr -d ' \n')"
PRE_SUMLIST="$(gsh "$d" "$(ck_set_cmd /mnt/g1)" 900 | tagged SUM | sort -u)"
PRE_SUMS="$(printf '%s\n' "$PRE_SUMLIST" | grep -c . || true)"
[[ -n "$PRE_N" ]] || fail "HARNESS: chunk count never came back over the console"
[[ "$PRE_SUMS" -ge 1 ]] || fail "HARNESS: pattern-1 checksum set never came back over the console"
info "pattern1: ${PRE_N} chunks in guest RAM, ${PRE_SUMS} distinct checksum(s), ref1=$REF1"
[[ "$PRE_SUMS" == "1" ]] || fail "pattern 1 was already inconsistent BEFORE any snapshot — fix the fixture, not the VMM"
FILLED="$(chram "$(cat "$d/ch.pid")")"
info "residency after fill ${FILLED} MiB of ${RAM_MB} MiB"

mkdir -p "$WORK/snap0"
"$CHREMOTE" --api-socket "$d/api.sock" pause >/dev/null || fail "pause (gen0)"
T0=$(date +%s.%N)
"$CHREMOTE" --api-socket "$d/api.sock" snapshot "file://$WORK/snap0" >/dev/null || fail "snapshot A"
T1=$(date +%s.%N)
kill -9 "$(cat "$d/ch.pid")" "$(cat "$d/console.pid")" 2>/dev/null || true; sleep 0.5
read -r A_APPARENT A_DATA <<<"$(extents "$WORK/snap0/memory-ranges")"
info "snapshot A  apparent ${A_APPARENT} MiB  allocated ${A_DATA} MiB  (holes $((A_APPARENT-A_DATA)) MiB)  written in $(ms "$T1" "$T0") ms"
[[ "$A_DATA" -lt "$A_APPARENT" ]] || fail "snapshot A has no holes — nothing for a hole-aware prefault to do; is this fs sparse-capable?"

SNAP_SIZES=("A apparent=${A_APPARENT} allocated=${A_DATA}")
REF2=""; POST_N=0
PARTIAL_SEEN=0

########################################################################
# GENS 1..N — restore ondemand, wait for the gate's marker, write into
# skipped territory, re-snapshot WITHOUT ever reading the pattern back.
########################################################################
prev="$WORK/snap0"; prev_label="A"
for g in $(seq 1 "$GENS"); do
  label="$(python3 -c "import sys;print(chr(65+int(sys.argv[1])))" "$g")"   # B, C, ...
  info ""
  info "=== gen$g: restore from $prev_label (ondemand), re-snapshot as $label while only partially resident"
  r="$WORK/g$g"; mkdir -p "$r"; strip_socks "$prev/config.json"
  # -v mirrors loadAndResume (pause.go): CH defaults to WARN and the marker the
  # snapshot-safety gate greps for is an info!() line.
  "$CH" -v --api-socket "$r/api.sock" \
    --restore "source_url=file://$prev,resume=true,memory_restore_mode=ondemand" \
    --seccomp true >"$r/ch.log" 2>&1 &
  PIDS+=("$!"); echo "$!" >"$r/ch.pid"
  for _ in $(seq 1 4000); do [[ -S "$r/api.sock" ]] && break; sleep 0.002; done
  RPID="$(cat "$r/ch.pid")"
  kill -0 "$RPID" || { cat "$r/ch.log"; fail "CH died restoring from $prev_label"; }
  console_start "$r" "$(serial_of "$prev/config.json")"
  gsh "$r" 'echo alive' 120 | grep -q alive || { tail -20 "$r/console.log"; fail "guest restored from $prev_label never answered"; }
  EARLY="$(chram "$RPID")"

  # THE GATE, replayed exactly: pauseAndSave will not memory-snapshot an
  # ondemand-restored session until this literal appears.
  PW0=$(date +%s.%N)
  wait_prefault "$r/ch.log" 600 || { tail -5 "$r/ch.log"; fail "gen$g: '$PREFAULT_MARKER' never appeared — the gate would degrade to a disk-only stop"; }
  PW1=$(date +%s.%N)
  MARKER_LINE="$(grep -h "$PREFAULT_MARKER" "$r/ch.log" | tail -1 | sed 's/.*UFFD handler/UFFD handler/')"
  GATE_RSS="$(chram "$RPID")"
  info "  gate opened after $(ms "$PW1" "$PW0") ms; residency at marker ${GATE_RSS} MiB of ${RAM_MB} MiB (was ${EARLY} MiB at first answer)"
  info "  ch: $MARKER_LINE"
  SKIPPED="$(printf '%s' "$MARKER_LINE" | sed -n 's/.*skipped=\([0-9]*\).*/\1/p')"
  if [[ -n "$SKIPPED" && "$SKIPPED" -gt 0 ]]; then
    PARTIAL_SEEN=1
    info "  hole-aware prefault: ${SKIPPED} pages ($((SKIPPED*4096/1048576)) MiB) deliberately NOT resident when the gate opened"
  else
    info "  dense prefault (no skipped= in the marker) — control mode, snapshot $label is taken from full residency"
  fi
  # ADVERSARIAL: the off-by-one class. A page wrongly classified as hole is
  # silent corruption. The number of pages the walk may legitimately skip is
  # bounded above by the number of HOLE pages in the source file, so
  # skipped > (total - data_pages) proves a data page was skipped.
  SRC_DP="$(datapages "$prev/memory-ranges")"
  TOTP="$(printf '%s' "$MARKER_LINE" | sed -n 's/.*total=\([0-9]*\).*/\1/p')"
  PFP="$(printf '%s' "$MARKER_LINE" | sed -n 's/.*prefaulted=\([0-9]*\).*/\1/p')"
  SVP="$(printf '%s' "$MARKER_LINE" | sed -n 's/.*served=\([0-9]*\).*/\1/p')"
  info "  source $prev_label: data pages=${SRC_DP}, hole pages=$((TOTP-SRC_DP)); marker: prefaulted=${PFP} served=${SVP} skipped=${SKIPPED:-0} total=${TOTP}"
  info "  prefaulted+served=$((PFP+SVP)) vs source data pages=${SRC_DP}"
  if [[ "${SKIPPED:-0}" -gt $((TOTP-SRC_DP)) ]]; then
    fail "OFF-BY-ONE: prefault skipped ${SKIPPED} pages but only $((TOTP-SRC_DP)) pages are holes in $prev_label — a DATA page was skipped"
  fi

  # Pattern 2: written AFTER the handler exited, so these faults are served by
  # the kernel as fresh shmem pages in territory the prefault skipped. They must
  # still be captured by snapshot $label.
  gsh "$r" "dd if=/dev/urandom of=/mnt/g2/p2 bs=1M count=${POST_FILL_MB} 2>&1 | tail -1" 600 >/dev/null
  NEWREF2="$(gsh "$r" "$(ck_one_cmd /mnt/g2/p2)" 300 | tagged CK)"
  [[ -n "$NEWREF2" ]] || fail "HARNESS: gen$g pattern-2 checksum never came back over the console"
  REF2="$NEWREF2"
  POST_N="$POST_FILL_MB"
  PRESNAP_RSS="$(chram "$RPID")"
  info "  wrote ${POST_FILL_MB} MiB of pattern 2 into skipped territory, ref2=$REF2"
  info "  residency immediately before snapshot $label: ${PRESNAP_RSS} MiB of ${RAM_MB} MiB"

  mkdir -p "$WORK/snap$g"
  "$CHREMOTE" --api-socket "$r/api.sock" pause >/dev/null || fail "pause (gen$g)"
  S0=$(date +%s.%N)
  "$CHREMOTE" --api-socket "$r/api.sock" snapshot "file://$WORK/snap$g" >/dev/null || fail "snapshot $label"
  S1=$(date +%s.%N)
  kill -9 "$RPID" "$(cat "$r/console.pid")" 2>/dev/null || true; sleep 0.5
  read -r APP DAT <<<"$(extents "$WORK/snap$g/memory-ranges")"
  info "snapshot $label  apparent ${APP} MiB  allocated ${DAT} MiB  (holes $((APP-DAT)) MiB)  written in $(ms "$S1" "$S0") ms"
  SNAP_SIZES+=("$label apparent=${APP} allocated=${DAT} presnap_rss=${PRESNAP_RSS} gate_rss=${GATE_RSS} skipped_pages=${SKIPPED:-0}")

  # A snapshot cannot legitimately store LESS than what was resident when it was
  # taken. If it does, pages that were live in RAM were written as holes — the
  # torn-snapshot signature, before any guest has even looked at them.
  if [[ "$DAT" -lt $(( PRESNAP_RSS - 64 )) ]]; then
    fail "TORN: snapshot $label stores ${DAT} MiB but ${PRESNAP_RSS} MiB was resident when it was taken — live pages were written as holes"
  fi
  prev="$WORK/snap$g"; prev_label="$label"
done

########################################################################
# ADVERSARIAL FAULT INJECTION — prove the harness can SEE a torn snapshot.
# Find every page of the final memory-ranges that holds the pattern magic and
# punch a hole over it. That is bit-for-bit the failure mode the probe claims to
# be looking for: a page that held guest data is stored as a hole, so the
# restore serves zeros. Only pattern pages are touched, so the guest cannot
# merely crash — it must come back with a different checksum, or the probe is
# blind.
########################################################################
if [[ "$CORRUPT" == "1" ]]; then
  info ""
  info "=== INJECT: punching holes over pattern pages in $prev_label/memory-ranges"
  read -r PRE_APP PRE_DAT <<<"$(extents "$prev/memory-ranges")"
  HITS="$(python3 - "$prev/memory-ranges" "$MAGIC" <<'PY'
import os, sys
path, magic = sys.argv[1], sys.argv[2].encode()
f = open(path, "rb"); sz = os.path.getsize(path)
CH = 1 << 26; off = 0; hits = []
prev = b""
while off < sz:
    buf = f.read(CH)
    if not buf: break
    hay = prev + buf
    base = off - len(prev)
    i = hay.find(magic)
    while i != -1:
        hits.append((base + i) & ~4095)
        i = hay.find(magic, i + 1)
    prev = buf[-len(magic):] if len(buf) >= len(magic) else buf
    off += len(buf)
hits = sorted(set(hits))
print(len(hits))
for h in hits: print(h)
PY
)"
  NHIT="$(printf '%s\n' "$HITS" | head -1)"
  [[ "${NHIT:-0}" -ge 1 ]] || fail "INJECT: magic not found in memory-ranges — cannot inject; the pattern may not be in the snapshot at all"
  printf '%s\n' "$HITS" | tail -n +2 | while read -r o; do
    fallocate --punch-hole --keep-size --offset "$o" --length 4096 "$prev/memory-ranges"
  done
  read -r POST_APP POST_DAT <<<"$(extents "$prev/memory-ranges")"
  info "  punched ${NHIT} page(s) holding the pattern magic"
  info "  $prev_label allocated ${PRE_DAT} MiB -> ${POST_DAT} MiB (apparent unchanged ${PRE_APP} -> ${POST_APP})"
  info "  EXPECTATION: the verify below MUST now fail with CONTENT. A PASS here means the probe is blind."
fi

########################################################################
# VERIFY — restore the last snapshot and read everything back. This is the
# first read of pattern 1 since before snapshot A.
########################################################################
info ""
info "=== verify: restore from $prev_label and checksum both patterns"
r="$WORK/verify"; mkdir -p "$r"; strip_socks "$prev/config.json"
"$CH" -v --api-socket "$r/api.sock" \
  --restore "source_url=file://$prev,resume=true,memory_restore_mode=ondemand" \
  --seccomp true >"$r/ch.log" 2>&1 &
PIDS+=("$!"); echo "$!" >"$r/ch.pid"
for _ in $(seq 1 4000); do [[ -S "$r/api.sock" ]] && break; sleep 0.002; done
VPID="$(cat "$r/ch.pid")"
console_start "$r" "$(serial_of "$prev/config.json")"
gsh "$r" 'echo alive' 120 | grep -q alive || { tail -20 "$r/console.log"; fail "guest restored from $prev_label never answered"; }
wait_prefault "$r/ch.log" 600 || info "  (no prefault marker on the verify restore)"
V_RSS="$(chram "$VPID")"
info "  verify-restore residency ${V_RSS} MiB of ${RAM_MB} MiB"

OUT_N="$(gsh "$r" "$(count_cmd /mnt/g1)" 300 | tagged N | tr -d ' \n')"
OUT_SUMLIST="$(gsh "$r" "$(ck_set_cmd /mnt/g1)" 1800 | tagged SUM | sort -u)"
OUT_SUMS="$(printf '%s\n' "$OUT_SUMLIST" | grep -c . || true)"
OUT_REF1="$(gsh "$r" "$(ck_one_cmd /mnt/g1/pat)" 300 | tagged CK)"
OUT_REF2="$(gsh "$r" "$(ck_one_cmd /mnt/g2/p2)" 300 | tagged CK)"
AFTER_READ_RSS="$(chram "$VPID")"
info "  pattern1 after ${GENS} re-snapshot generation(s): ${OUT_N} chunks, ${OUT_SUMS} distinct checksum(s), value=$OUT_REF1  (ref1=$REF1)"
info "  pattern2 after re-snapshot: value=$OUT_REF2  (ref2=$REF2)"
info "  residency after reading everything back: ${AFTER_READ_RSS} MiB"

# A console read that never came back is a HARNESS fault, not corruption. Naming
# them the same thing is how a probe reports a fault it did not observe.
[[ -n "$OUT_N" ]]      || fail "HARNESS: chunk count never came back over the console"
[[ "$OUT_SUMS" -ge 1 ]] || fail "HARNESS: pattern-1 checksum set never came back over the console"
[[ -n "$OUT_REF1" && -n "$OUT_REF2" ]] || fail "HARNESS: a pattern checksum never came back over the console"

[[ "$OUT_N" == "$PRE_N" ]] || fail "CONTENT: pattern-1 chunk count changed ${PRE_N} -> ${OUT_N} across the re-snapshot cycle"
if [[ "$OUT_SUMS" != "1" ]]; then
  printf '[rs]   distinct pattern-1 checksums observed:\n' >&2
  printf '%s\n' "$OUT_SUMLIST" | sed 's/^/[rs]     /' >&2
  fail "CONTENT: ${OUT_SUMS} distinct checksums across pattern 1 — memory was CORRUPTED by the re-snapshot"
fi
[[ "$OUT_REF1" == "$REF1" ]] || fail "CONTENT: pattern 1 changed across the re-snapshot cycle: '$REF1' -> '$OUT_REF1'"
ok "pattern 1 (${FILL_MB} MiB written before snapshot A) survived ${GENS} partial-residency re-snapshot generation(s) byte-identical"
[[ "$OUT_REF2" == "$REF2" ]] || fail "CONTENT: pattern 2 changed across the re-snapshot cycle: '$REF2' -> '$OUT_REF2'"
ok "pattern 2 (${POST_N} MiB written into skipped territory after the handler exited) survived byte-identical"

info ""
info "snapshot sizes (MiB):"
for s in "${SNAP_SIZES[@]}"; do info "  $s"; done
if [[ "$PARTIAL_SEEN" == "1" ]]; then
  ok "the re-snapshots WERE taken from partial residency — the risk case was exercised, not skipped"
else
  info "NOTE: no skipped= in any prefault marker; this run re-snapshotted from FULL residency (control binary)."
fi
info "ALL ASSERTIONS PASSED"
