#!/bin/bash
# /tmp IN A GUEST IS A SIZE-CAPPED DISK IMAGE, NOT RAM.
#
# pt-init used to mount /tmp as a tmpfs at 50% of RAM. A VM has no swap and a
# memory snapshot keeps tmpfs across stop/start, so every byte written to /tmp
# was RAM the workload lost for good. Prod 2026-09-24: 2 of 17 active 4 GiB
# sandboxes had /tmp full (1.96 GiB) and their agents ran out of memory.
#
# Both pt-init writers embed the same block. This suite runs that exact block
# under a PATH of recording stubs and asserts which mount it chooses: the disk
# image with its cap, or the old tmpfs whenever the disk path cannot work.
set -u
cd "$(dirname "$0")/.."
fail=0
pass() { echo "  PASS $*"; }
bad() { echo "  FAIL $*"; fail=1; }

block() { sed -n '/^# >>> pt-tmp/,/^# <<< pt-tmp/p' "$1"; }
DOCKER=$(block scripts/template-from-docker.sh)
ROOTFS=$(block scripts/build-guest-rootfs.sh)
[ -n "$DOCKER" ] || bad "template-from-docker.sh has no pt-tmp block"
[ -n "$ROOTFS" ] || bad "build-guest-rootfs.sh has no pt-tmp block"
if [ "$DOCKER" = "$ROOTFS" ]; then pass "both pt-init writers embed the same pt-tmp block"
else bad "the pt-tmp blocks differ:"; diff <(echo "$DOCKER") <(echo "$ROOTFS") | head -20; fi
if grep -nE '^mount -t tmpfs .* /tmp' scripts/template-from-docker.sh scripts/build-guest-rootfs.sh | grep -q .; then
  bad "a pt-init still mounts /tmp as tmpfs outside the pt-tmp fallback"
else pass "no pt-init mounts /tmp as tmpfs unconditionally"; fi

WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
# run <case> <df total KiB> <df avail KiB> [flags...]: executes the block with
# stubs on PATH; flags: nomkfs noloop failmount. Prints the recorded calls.
run() {
  local name=$1 total=$2 avail=$3; shift 3
  local d="$WORK/$name" flags=" $* "
  mkdir -p "$d/bin" "$d/dev" "$d/var"
  [[ $flags == *" noloop "* ]] || : > "$d/dev/loop-control"
  printf '#!/bin/sh\nprintf "Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/root %s 0 %s 50%% /\\n"\n' "$total" "$avail" > "$d/bin/df"
  printf '#!/bin/sh\necho "truncate $*" >> "%s/calls"\n: > "$3"\n' "$d" > "$d/bin/truncate"
  [[ $flags == *" nomkfs "* ]] || printf '#!/bin/sh\necho "mkfs.ext4 $*" >> "%s/calls"\n' "$d" > "$d/bin/mkfs.ext4"
  if [[ $flags == *" failmount "* ]]; then
    printf '#!/bin/sh\necho "mount $*" >> "%s/calls"\ncase "$*" in *ext4*) exit 1;; esac\n' "$d" > "$d/bin/mount"
  else
    printf '#!/bin/sh\necho "mount $*" >> "%s/calls"\n' "$d" > "$d/bin/mount"
  fi
  printf '#!/bin/sh\necho "chmod $*" >> "%s/calls"\n' "$d" > "$d/bin/chmod"
  chmod +x "$d"/bin/*
  for real in awk rm mkdir; do ln -s "$(command -v $real)" "$d/bin/$real"; done
  : > "$d/calls"
  PATH="$d/bin" PT_TMP_IMG="$d/var/pt-tmp.ext4" PT_TMP_DEV="$d/dev" /bin/sh -c "$DOCKER"
  cat "$d/calls"
}
expect() { # <case> <calls> <pattern> <message>
  if grep -qE -- "$3" <<<"$2"; then pass "$1: $4"; else bad "$1: $4 — calls were:"; echo "$2" | sed 's/^/        /'; fi
}
refuse() {
  if grep -qE -- "$3" <<<"$2"; then bad "$1: $4 — calls were:"; echo "$2" | sed 's/^/        /'; else pass "$1: $4"; fi
}

# A 20 GiB rootfs with 9.4 GiB free (the shape of a prod 4 GiB sandbox).
c=$(run disk 20598272 9829376)
expect disk "$c" "^truncate -s $(( 20598272 / 4 * 1024 )) " "sized at 25% of the rootfs (5029 MiB)"
expect disk "$c" "^mkfs\.ext4 .*-O \^has_journal" "formats the image without a journal"
expect disk "$c" "^mount -t ext4 -o loop,discard,relatime,nosuid,nodev .* /tmp$" "loop-mounts it on /tmp with discard, relatime, nosuid, nodev"
expect disk "$c" "^chmod 1777 /tmp$" "makes /tmp world-writable and sticky"
refuse disk "$c" "tmpfs" "does not mount a tmpfs"

# A small disk: the 1 GiB floor would leave under 1 GiB free, so the cap shrinks.
c=$(run small 4194304 1572864)
expect small "$c" "^truncate -s $(( (1572864 - 1048576) * 1024 )) " "never takes the rootfs within 1 GiB of full"

# A nearly full disk keeps the RAM tmpfs rather than a /tmp under 256 MiB.
c=$(run full 20598272 1153434)
expect full "$c" "^mount -t tmpfs -o size=50%,mode=1777,nosuid,nodev tmpfs /tmp$" "falls back to the tmpfs"
refuse full "$c" "^mkfs" "creates no image"

c=$(run nomkfs 20598272 9829376 nomkfs)
expect nomkfs "$c" "^mount -t tmpfs " "an image without mkfs.ext4 keeps the tmpfs"
c=$(run noloop 20598272 9829376 noloop)
expect noloop "$c" "^mount -t tmpfs " "a guest without a loop device keeps the tmpfs"
refuse noloop "$c" "^truncate" "and writes no image"

c=$(run failmount 20598272 9829376 failmount)
expect failmount "$c" "^mount -t tmpfs " "a failed loop mount falls back to the tmpfs"
if [ -e "$WORK/failmount/var/pt-tmp.ext4" ]; then bad "failmount: the unused image was left on the rootfs"
else pass "failmount: removes the unused image"; fi

# THE SWEEPER. A memory-snapshotted guest may never boot again, so /tmp needs
# an age-based cleanup. It follows systemd-tmpfiles: a file goes only when its
# atime, mtime AND ctime are all older than 10 days.
if grep -qE 'while sleep 3600; do pt_tmp_sweep /tmp; done' <<<"$DOCKER"; then pass "the sweeper runs hourly over /tmp"
else bad "no hourly pt_tmp_sweep /tmp loop in the block"; fi
if grep -qE -- '-atime \+10 -mtime \+10 -ctime \+10 -delete' <<<"$DOCKER"; then pass "files go only when atime, mtime and ctime are all 10+ days old"
else bad "the file sweep does not require atime, mtime and ctime all older than 10 days"; fi
if grep -qE -- '-xdev' <<<"$DOCKER"; then pass "the sweep never leaves the /tmp filesystem"; else bad "the sweep can cross into other mounts"; fi
# Run the real function with the host's find: an old-looking file whose ctime is
# fresh (an archive just extracted with its original mtimes) must survive.
S="$WORK/sweep"; mkdir -p "$S/pkg"
touch "$S/new"; touch -a -m -t 202001010000 "$S/extracted" "$S/pkg/lib.py"
sweepfn=$(sed -n '/^pt_tmp_sweep() {/,/^}/p' <<<"$DOCKER")
if find --version 2>/dev/null | grep -q 'GNU findutils'; then
  bash -c "$sweepfn; pt_tmp_sweep '$S'" 2>/dev/null
  if [ -e "$S/new" ] && [ -e "$S/extracted" ] && [ -e "$S/pkg/lib.py" ]; then pass "GNU find: a fresh file and a just-extracted old-mtime file both survive"
  else bad "the sweep deleted a file changed today: $(ls -R "$S" | tr '\n' ' ')"; fi
else
  echo "  NOTE host find is not GNU findutils; the live-find case runs in CI (ubuntu)"
fi
# busybox find ignores ctime, so the sweep must not run with it at all.
B="$WORK/busybox"; mkdir -p "$B/bin" "$B/t"; touch "$B/t/keep"
printf '#!/bin/sh\ncase "$1" in --version) echo "find: unrecognized: --version"; exit 1;; esac\necho "find $*" >> "%s/calls"\n' "$B" > "$B/bin/find"
chmod +x "$B/bin/find"; ln -s "$(command -v grep)" "$B/bin/grep"
PATH="$B/bin" /bin/sh -c "$sweepfn; pt_tmp_sweep '$B/t'"
if [ -s "$B/calls" ]; then bad "the sweep ran a non-GNU find: $(cat "$B/calls")"; else pass "a non-GNU find (busybox) never sweeps"; fi

exit $fail
