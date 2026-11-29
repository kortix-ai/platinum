#!/usr/bin/env bash
# Makes the crash cuts volfs_replay_test.go replays: ext4 images a real kernel
# wrote, copied while still mounted (the state an epoch taken without a guest
# freeze captures). Needs root, a loop device, e2fsprogs and python3.
#
#   wrap.img.gz          fast-commit journal at minimum size (1024 log blocks
#                        plus 16 fast-commit blocks), cut while its committed
#                        log runs past the kernel's wrap point
#   wrap-damaged.img.gz  wrap.img with one byte of a committed logged block
#                        flipped: the kernel refuses to recover it
#   fc.img.gz            cut with fast commits after the last full commit
set -euo pipefail
out="$(cd "$(dirname "$0")" && pwd)"
w="$(mktemp -d)"
mnt="$w/mnt"
mkdir "$mnt"
cleanup() {
	umount "$mnt" 2>/dev/null || true
	rm -rf "$w"
}
trap cleanup EXIT

# The same filesystem every run: features named in full (not the host's
# mke2fs.conf), a fixed UUID, hash seed and creation time. The cuts still
# depend on the kernel's timing, so a rerun makes equivalent images (the
# same shape, checked below), not identical bytes.
mk() {
	truncate -s 16M "$1"
	E2FSPROGS_FAKE_TIME=1767225600 mke2fs -q -F -t ext4 -b 4096 -I 256 -i 16384 -m 0 \
		-O ^metadata_csum_seed,^orphan_file,64bit,has_journal,extent,huge_file,flex_bg,metadata_csum,dir_nlink,extra_isize,fast_commit \
		-U 6c1e5a3e-0f6e-4b9a-9d55-5f0b1a6a2c01 -J size=4 \
		-E lazy_itable_init=0,lazy_journal_init=0,nodiscard,hash_seed=1f0c6a52-6a4b-4f31-8f3e-2d6f3b6b9a10 "$1"
}
scan() { python3 "$out/jscan.py" "$1"; }
field() { python3 -c 'import json,sys; print(eval(sys.argv[1], json.load(sys.stdin)))' "$1"; }

# wrap: commit=1 commits every second; nothing syncs, so the committed
# metadata is in the log and not yet home. The journal fills, the kernel
# checkpoints and the log runs on past the wrap point.
mk "$w/wrap.img"
mount -o loop,commit=1 "$w/wrap.img" "$mnt"
found=
for round in $(seq 1 2000); do  # each round's names and contents are fixed
	d="$mnt/r$((round % 6))"
	mkdir -p "$d"
	for i in $(seq 1 120); do
		printf '%s\n' "round $round file $i $(printf '%0*d' $((round % 7 * 300 + i)) 0)" >"$d/f$i"
	done
	rm -rf "$mnt/r$(((round + 3) % 6))"
	sleep 1.1
	cp --sparse=always "$w/wrap.img" "$w/cut"
	# The committed log must start before the wrap point and end after it.
	if [ "$(scan "$w/cut" | field 'wraps and start > 0 and end_block < start and any(b < start and s < end_seq for b, s in data)')" = True ]; then
		found=1
		break
	fi
done
umount "$mnt"
[ -n "$found" ] || { echo "the log never wrapped" >&2; exit 1; }
mv "$w/cut" "$w/wrap.img"

# wrap-damaged: flip a byte of a committed logged block past the wrap point
# whose transaction the kernel then refuses to replay.
ok=
for b in $(scan "$w/wrap.img" | field '" ".join(str(b) for b, s in data if b < start and s < end_seq)'); do
	cp --sparse=always "$w/wrap.img" "$w/dmg"
	phys=$(debugfs -R "bmap <8> $b" "$w/dmg" 2>/dev/null)
	python3 -c 'import sys; f=open(sys.argv[1],"r+b"); o=int(sys.argv[2])*4096+100; f.seek(o); c=f.read(1); f.seek(o); f.write(bytes([c[0]^0xff]))' "$w/dmg" "$phys"
	cp --sparse=always "$w/dmg" "$w/dmg.try"
	if ! mount -o loop "$w/dmg.try" "$mnt" 2>/dev/null; then
		ok=1
		break
	fi
	umount "$mnt"
done
[ -n "$ok" ] || { echo "no damaged block made the kernel refuse the journal" >&2; exit 1; }
mv "$w/dmg" "$w/wrap-damaged.img"

# fc: a full commit, then files written and fsynced: the fsyncs go to the
# fast-commit area, past the last full commit (commit=600: no other commit).
mk "$w/fc.img"
mount -o loop,commit=600 "$w/fc.img" "$mnt"
mkdir "$mnt/full"
for i in $(seq 1 20); do echo "full $i" >"$mnt/full/f$i"; done
sync -f "$mnt"
python3 - "$mnt" <<'EOF'
import os, sys
for i in range(1, 6):
    p = os.path.join(sys.argv[1], "full", "fsynced%d" % i)
    with open(p, "w") as f:
        f.write("fsynced %d\n" % i * 50)
        f.flush()
        os.fsync(f.fileno())
EOF
cp --sparse=always "$w/fc.img" "$w/cut"
umount "$mnt"
mv "$w/cut" "$w/fc.img"

for n in wrap wrap-damaged fc; do
	gzip -9n <"$w/$n.img" >"$out/$n.img.gz"
done
ls -l "$out"/*.img.gz
