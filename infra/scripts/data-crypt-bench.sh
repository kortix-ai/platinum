#!/usr/bin/env bash
# What dm-crypt (LUKS2 aes-xts-plain64, 512-bit key, 4 KiB sectors) costs the
# data volume: docs/internal/host-disk-encryption.md, "Measured cost".
#
#   sudo bash infra/scripts/data-crypt-bench.sh <outdir>                       RAM disk
#   sudo bash infra/scripts/data-crypt-bench.sh <outdir> --device /dev/md/ptdata --destroy
#
# RAM disk (brd, the default): the device is never the bottleneck, so every
# difference is the encryption; an upper bound on the relative cost.
# --device: the real data array of a DRAINED host during re-provisioning
# (migration runbook step 4), before the installer formats it. Every byte on it
# is destroyed; it refuses a mounted or open device.
#
# Configurations: plain; luks-wq (kernel default kcryptd workqueues); luks-nowq
# (no_read_workqueue + no_write_workqueue, what setup-data-crypt.sh sets);
# luks-rnowq (no_read_workqueue only). Per configuration: fio on the raw device
# (REPS runs of RUNTIME s each), buffered writes through XFS (writeback), and a
# restore-shaped microbenchmark on XFS reflink=1 (RREPS runs).
set -euo pipefail
OUT=${1:?usage: $0 <outdir> [--device <blockdev> --destroy]}
shift
DEV=""; DESTROY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --device) DEV=$2; shift 2 ;;
    --destroy) DESTROY=1; shift ;;
    *) echo "unknown argument $1" >&2; exit 2 ;;
  esac
done
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
REPS=${REPS:-3}; RUNTIME=${RUNTIME:-10}; RREPS=${RREPS:-10}
CONFIGS=${CONFIGS:-"plain luks-wq luks-nowq luks-rnowq"}
mkdir -p "$OUT"
MAP=ptbench; MNT="$OUT/mnt"; K="$OUT/.key"

cleanup() {
  set +e
  mountpoint -q "$MNT" && umount "$MNT"
  [ -e "/dev/mapper/$MAP" ] && cryptsetup close "$MAP"
  rm -f "$K"
  [ -n "${BRD:-}" ] && rmmod brd
}
trap cleanup EXIT

if [ -z "$DEV" ]; then
  if [ -d /sys/module/brd ]; then echo "brd is already loaded; refusing to take it over" >&2; exit 1; fi
  modprobe brd rd_nr=1 rd_size=$((4 * 1024 * 1024)) max_part=0
  BRD=1; DEV=/dev/ram0
else
  [ "$DESTROY" = 1 ] || { echo "--device destroys $DEV; add --destroy" >&2; exit 1; }
  [ -b "$DEV" ] || { echo "$DEV is not a block device" >&2; exit 1; }
  [ -z "$(lsblk -no MOUNTPOINT "$DEV" | tr -d '[:space:]')" ] || { echo "$DEV (or a holder) is mounted" >&2; exit 1; }
  [ -z "$(ls -A "/sys/class/block/$(basename "$(readlink -f "$DEV")")/holders" 2>/dev/null)" ] || { echo "$DEV has holders (open mapping?)" >&2; exit 1; }
fi
modprobe dm_crypt; modprobe aesni_intel 2>/dev/null || true
umask 077; head -c 64 /dev/urandom > "$K"
{
  echo "date $(date -u +%FT%TZ)"; echo "kernel $(uname -r)"; grep -m1 'model name' /proc/cpuinfo; echo "cpus $(nproc)"
  echo "device $DEV $(blockdev --getsize64 "$DEV") bytes"; cryptsetup --version; fio --version
  grep -E '^driver *: *xts' /proc/crypto | sort -u
} > "$OUT/env.txt"
for _ in $(seq 1 "$REPS"); do cryptsetup benchmark -c aes-xts-plain64 -s 512 2>/dev/null | tail -1; done > "$OUT/cryptsetup-benchmark.txt"

target_for() {  # $1=config → the block device to test (opens the mapping)
  case "$1" in
    plain) echo "$DEV"; return ;;
    luks-wq) set -- ;;
    luks-nowq) set -- --perf-no_read_workqueue --perf-no_write_workqueue ;;
    luks-rnowq) set -- --perf-no_read_workqueue ;;
  esac
  cryptsetup luksFormat --batch-mode --type luks2 --cipher aes-xts-plain64 --key-size 512 \
    --sector-size 4096 --pbkdf pbkdf2 --pbkdf-force-iterations 1000 --key-file "$K" "$DEV" >&2
  cryptsetup open --key-file "$K" --allow-discards "$@" "$DEV" "$MAP" >&2
  echo "/dev/mapper/$MAP"
}

fio_raw() {  # $1=config $2=device
  local cfg=$1 dev=$2
  local jobs=(
    "seqread --rw=read --bs=1M --iodepth=32 --numjobs=1"
    "seqread-8 --rw=read --bs=1M --iodepth=32 --numjobs=8 --offset_increment=256M --size=256M"
    "seqwrite --rw=write --bs=1M --iodepth=32 --numjobs=1"
    "randread --rw=randread --bs=4k --iodepth=32 --numjobs=4"
    "randwrite --rw=randwrite --bs=4k --iodepth=32 --numjobs=4"
    "randread-qd1 --rw=randread --bs=4k --iodepth=1 --numjobs=1"
  )
  local r j name
  # Fill once so reads hit written (decryptable) blocks.
  fio --name=fill --filename="$dev" --rw=write --bs=16M --direct=1 --ioengine=libaio --iodepth=8 --size=3G >/dev/null
  for r in $(seq 1 "$REPS"); do
    for j in "${jobs[@]}"; do
      # shellcheck disable=SC2086
      set -- $j; name=$1; shift
      fio --name="$name" --filename="$dev" --direct=1 --ioengine=libaio --time_based --runtime="$RUNTIME" \
        --ramp_time=2 --group_reporting --output-format=json "$@" > "$OUT/fio-$cfg-$name-r$r.json"
    done
  done
}

fs_bench() {  # $1=config $2=device: buffered writeback, then the restore microbenchmark
  mkfs.xfs -q -f -m reflink=1 "$2"
  mkdir -p "$MNT"; mount -o noatime "$2" "$MNT"
  local r
  for r in $(seq 1 "$REPS"); do
    fio --name=buffered-write --directory="$MNT" --rw=write --bs=1M --direct=0 --ioengine=psync \
      --numjobs=8 --size=192M --end_fsync=1 --group_reporting --output-format=json > "$OUT/fio-$1-bufwrite-r$r.json"
    rm -f "$MNT"/buffered-write.*
  done
  head -c $((1024 * 1024 * 1024)) /dev/urandom > "$MNT/rootfs.img"
  head -c $((1024 * 1024 * 1024)) /dev/urandom > "$MNT/mem.img"
  sync
  python3 -I - "$MNT" "$1" "$RREPS" >> "$OUT/restore.jsonl" <<'PY'
import json, os, random, subprocess, sys, time
mnt, cfg, reps = sys.argv[1], sys.argv[2], int(sys.argv[3])
def cold(p):
    fd = os.open(p, os.O_RDONLY); os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED); os.close(fd)
for r in range(reps):
    rng = random.Random(r)
    root, mem, clone = f"{mnt}/rootfs.img", f"{mnt}/mem.img", f"{mnt}/clone.img"
    os.sync(); cold(root); cold(mem)
    t0 = time.perf_counter()
    subprocess.run(["cp", "--reflink=always", "--", root, clone], check=True)   # restore_clone
    t1 = time.perf_counter()
    fd = os.open(mem, os.O_RDONLY)                                              # memory image, cold
    while os.read(fd, 1 << 20):
        pass
    os.close(fd)
    t2 = time.perf_counter()
    blocks = os.path.getsize(clone) // 4096
    fd = os.open(clone, os.O_RDWR)
    for _ in range(4096):                                                       # boot reads, cold
        os.pread(fd, 4096, rng.randrange(blocks) * 4096)
    t3 = time.perf_counter()
    buf = os.urandom(4096)
    for _ in range(16384):                                                      # first CoW writes
        os.pwrite(fd, buf, rng.randrange(blocks) * 4096)
    os.fsync(fd); os.close(fd)
    t4 = time.perf_counter()
    os.unlink(clone)
    print(json.dumps({"config": cfg, "rep": r, "clone_ms": (t1 - t0) * 1e3, "mem_read_1g_ms": (t2 - t1) * 1e3,
                      "rand_read_4096x4k_ms": (t3 - t2) * 1e3, "cow_write_16384x4k_fsync_ms": (t4 - t3) * 1e3}))
PY
  umount "$MNT"
}

: > "$OUT/restore.jsonl"
for c in $CONFIGS; do
  t="$(target_for "$c")"
  fio_raw "$c" "$t"
  fs_bench "$c" "$t"
  [ "$c" = plain ] || cryptsetup close "$MAP"
  echo "$c done" >&2
done
echo "done" > "$OUT/DONE"
