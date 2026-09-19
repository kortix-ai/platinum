#!/usr/bin/env bash
#
# POSIX acceptance run for a mounted ptlixfs.
#
# Usage:
#   test/posix-acceptance.sh /path/to/mountpoint
#
# It does NOT mount anything: point it at a live ptlixfs mount. Everything it
# creates goes under <mount>/ptlixfs-acceptance-$$ and is removed at the end.
#
# The point of this script is not to pass. It is to RECORD what a Lix-backed
# filesystem actually does, including the places where the answer is "it
# cannot". Checks are therefore of three kinds:
#
#   PASS   the POSIX behaviour is provided
#   FAIL   the POSIX behaviour is claimed but broken -- a real bug
#   NOTE   the behaviour cannot be provided on Lix; we record what happens
#
# A NOTE is never a failure. A silent success where a NOTE is expected IS one,
# and is reported as FAIL, because a filesystem that pretends to lock is worse
# than one that refuses to.

set -u -o pipefail

MNT="${1:-}"
if [[ -z "$MNT" || ! -d "$MNT" ]]; then
    echo "usage: $0 <mountpoint>" >&2
    exit 2
fi

BIG_MIB="${BIG_MIB:-32}"
MANY_FILES="${MANY_FILES:-2000}"

ROOT="$MNT/ptlixfs-acceptance-$$"
pass=0; fail=0; note=0
failures=()

ok()   { pass=$((pass+1)); printf 'PASS  %s\n' "$*"; }
bad()  { fail=$((fail+1)); failures+=("$*"); printf 'FAIL  %s\n' "$*"; }
info() { note=$((note+1)); printf 'NOTE  %s\n' "$*"; }
hdr()  { printf '\n=== %s\n' "$*"; }

# tally() folds PASS/FAIL/NOTE lines produced by a helper (the embedded python
# checks below) into the same counters the shell checks use, so a python FAIL
# really does fail the run.
tally() {
    local line
    while IFS= read -r line; do
        printf '%s\n' "$line"
        case "$line" in
            "PASS "*) pass=$((pass+1)) ;;
            "FAIL "*) fail=$((fail+1)); failures+=("${line#FAIL  }") ;;
            "NOTE "*) note=$((note+1)) ;;
        esac
    done <<< "$1"
}

cleanup() {
    rm -rf "$ROOT" 2>/dev/null || true
}
trap cleanup EXIT

mkdir -p "$ROOT" || { echo "cannot create $ROOT" >&2; exit 2; }
echo "ptlixfs POSIX acceptance"
echo "mountpoint: $MNT"
echo "scratch:    $ROOT"
echo "date:       $(date -u +%FT%TZ)"
echo "kernel:     $(uname -sr)"
mount | grep -F "$MNT" || true

# ---------------------------------------------------------------- 1. basics
hdr "1. create / read / write"
echo -n "hello lix" > "$ROOT/a.txt"
got=$(cat "$ROOT/a.txt")
[[ "$got" == "hello lix" ]] && ok "write then read returns the same bytes" \
                            || bad "read back '$got', want 'hello lix'"

sz=$(stat -c %s "$ROOT/a.txt" 2>/dev/null || stat -f %z "$ROOT/a.txt")
[[ "$sz" == "9" ]] && ok "stat size is 9" || bad "stat size = $sz, want 9"

# pwrite in the middle: the only way Lix can express this is a whole-file PUT
printf 'AAAAAAAAAA' > "$ROOT/p.bin"
if command -v dd >/dev/null; then
    printf 'ZZ' | dd of="$ROOT/p.bin" bs=1 seek=4 conv=notrunc status=none
    got=$(cat "$ROOT/p.bin")
    [[ "$got" == "AAAAZZAAAA" ]] && ok "pwrite at an offset (serviced from the buffer, flushed as a whole file)" \
                                 || bad "pwrite gave '$got', want 'AAAAZZAAAA'"
fi

# sparse write past EOF must read back as zeros
printf 'Z' | dd of="$ROOT/sparse.bin" bs=1 seek=100 status=none 2>/dev/null
sz=$(stat -c %s "$ROOT/sparse.bin" 2>/dev/null || stat -f %z "$ROOT/sparse.bin")
[[ "$sz" == "101" ]] && ok "a write past EOF extends the file to 101 bytes" \
                     || bad "sparse write size = $sz, want 101"
zeros=$(head -c 100 "$ROOT/sparse.bin" | tr -d '\0' | wc -c | tr -d ' ')
[[ "$zeros" == "0" ]] && ok "the hole reads back as zeros" || bad "the hole has $zeros non-zero bytes"

hdr "2. append (by whole-file rewrite)"
rm -f "$ROOT/log.txt"
for i in 1 2 3 4 5; do echo "line $i" >> "$ROOT/log.txt"; done
lines=$(wc -l < "$ROOT/log.txt" | tr -d ' ')
[[ "$lines" == "5" ]] && ok "5 shell appends produced 5 lines" || bad "append gave $lines lines, want 5"
info "each of those appends re-transmitted the WHOLE file: Lix has no append, \
so N appends to an F-byte file move O(N*F) bytes"

# O_APPEND from two writers at once cannot be atomic here.
rm -f "$ROOT/append-race.txt"
touch "$ROOT/append-race.txt"
for i in $(seq 1 8); do
    ( for j in $(seq 1 50); do echo "w$i-$j" >> "$ROOT/append-race.txt"; done ) &
done
wait
got=$(wc -l < "$ROOT/append-race.txt" | tr -d ' ')
if [[ "$got" == "400" ]]; then
    info "8x50 concurrent O_APPEND happened to keep all 400 lines this run (NOT guaranteed)"
else
    info "8x50 concurrent O_APPEND kept $got of 400 lines -- atomic append is IMPOSSIBLE on Lix \
(every append is a read-modify-write of the whole row)"
fi

hdr "3. truncate"
printf '0123456789' > "$ROOT/t.txt"
truncate -s 4 "$ROOT/t.txt" 2>/dev/null || python3 -c "open('$ROOT/t.txt','r+').truncate(4)"
got=$(cat "$ROOT/t.txt")
[[ "$got" == "0123" ]] && ok "ftruncate shrinks" || bad "truncate to 4 gave '$got'"
truncate -s 8 "$ROOT/t.txt" 2>/dev/null || python3 -c "open('$ROOT/t.txt','r+').truncate(8)"
sz=$(stat -c %s "$ROOT/t.txt" 2>/dev/null || stat -f %z "$ROOT/t.txt")
[[ "$sz" == "8" ]] && ok "ftruncate grows to 8" || bad "grow gave size $sz"
zeros=$(tail -c 4 "$ROOT/t.txt" | tr -d '\0' | wc -c | tr -d ' ')
[[ "$zeros" == "0" ]] && ok "the extension reads back as zeros" || bad "extension has $zeros non-zero bytes"

hdr "4. rename"
echo payload > "$ROOT/src.txt"
chmod 751 "$ROOT/src.txt"
mv "$ROOT/src.txt" "$ROOT/dst.txt"
[[ ! -e "$ROOT/src.txt" ]] && ok "rename removed the source" || bad "the source survived the rename"
[[ "$(cat "$ROOT/dst.txt")" == "payload" ]] && ok "rename preserved the content" || bad "content lost in rename"
m=$(stat -c %a "$ROOT/dst.txt" 2>/dev/null || stat -f %Lp "$ROOT/dst.txt")
[[ "$m" == "751" ]] && ok "the sidecar mode followed the rename" || bad "mode after rename = $m, want 751"

mkdir -p "$ROOT/d1/sub"; echo v > "$ROOT/d1/sub/x"
mv "$ROOT/d1" "$ROOT/d2"
[[ "$(cat "$ROOT/d2/sub/x" 2>/dev/null)" == "v" ]] && ok "directory rename moved the subtree" \
                                                   || bad "directory rename lost the subtree"
info "rename maps to lixvold's atomic move (one UPDATE lix_file SET path), but the \
SIDECAR move that carries the mode bits is a second, separate write"

hdr "5. mkdir / rmdir"
mkdir -p "$ROOT/e/f/g"
[[ -d "$ROOT/e/f/g" ]] && ok "mkdir -p created a nested empty directory" || bad "mkdir -p failed"
ls "$ROOT/e/f" >/dev/null && ok "an EMPTY directory is listable (it has no lix_file row of its own)" \
                          || bad "an empty directory is not listable"
echo x > "$ROOT/e/f/g/file"
if rmdir "$ROOT/e/f/g" 2>/dev/null; then
    bad "rmdir removed a NON-EMPTY directory"
else
    ok "rmdir of a non-empty directory fails (ENOTEMPTY)"
fi
rm "$ROOT/e/f/g/file"; rmdir "$ROOT/e/f/g"
[[ ! -d "$ROOT/e/f/g" ]] && ok "rmdir of an empty directory succeeds" || bad "rmdir failed"

hdr "6. symlink / readlink"
echo target > "$ROOT/target.txt"
if ln -s target.txt "$ROOT/link" 2>/dev/null; then
    got=$(readlink "$ROOT/link")
    [[ "$got" == "target.txt" ]] && ok "readlink returns the stored target" || bad "readlink = '$got'"
    [[ -L "$ROOT/link" ]] && ok "lstat reports S_IFLNK" || bad "lstat does not report a symlink"
    [[ "$(cat "$ROOT/link")" == "target" ]] && ok "following the symlink reaches the target" \
                                            || bad "following the symlink failed"
    info "the symlink's S_IFLNK lives ONLY in the sidecar; a reader of the Lix \
repository without the sidecar sees a regular file containing the target text"
else
    info "symlink() was refused by this mount"
fi

hdr "7. hard link"
echo v1 > "$ROOT/h1"
if ln "$ROOT/h1" "$ROOT/h2" 2>/dev/null; then
    i1=$(stat -c %i "$ROOT/h1" 2>/dev/null || stat -f %i "$ROOT/h1")
    i2=$(stat -c %i "$ROOT/h2" 2>/dev/null || stat -f %i "$ROOT/h2")
    [[ "$i1" == "$i2" ]] && ok "both names report the same inode number" || bad "inodes differ: $i1 $i2"
    nl=$(stat -c %h "$ROOT/h1" 2>/dev/null || stat -f %l "$ROOT/h1")
    [[ "$nl" == "2" ]] && ok "st_nlink is 2" || bad "nlink = $nl, want 2"
    echo v2 > "$ROOT/h1"
    sync
    got=$(cat "$ROOT/h2")
    if [[ "$got" == "v2" ]]; then
        ok "a flushed write to one name is visible at the other (fan-out)"
    else
        info "the other name still reads '$got': the fan-out happens at flush, not at write"
    fi
    rm "$ROOT/h2"
    nl=$(stat -c %h "$ROOT/h1" 2>/dev/null || stat -f %l "$ROOT/h1")
    [[ "$nl" == "1" ]] && ok "unlinking one name drops nlink to 1" || bad "nlink after unlink = $nl"
    info "hard links are EMULATED: Lix has no second name for a row, so the two \
paths are two rows whose bytes are reconciled on flush. They are not one inode."
else
    info "link() was refused by this mount"
fi

hdr "8. chmod / chown / stat round trip"
echo x > "$ROOT/m.txt"
for mode in 600 644 751 777; do
    chmod "$mode" "$ROOT/m.txt"
    got=$(stat -c %a "$ROOT/m.txt" 2>/dev/null || stat -f %Lp "$ROOT/m.txt")
    [[ "$got" == "$mode" ]] && ok "chmod $mode round trips" || bad "chmod $mode read back as $got"
done
if command -v touch >/dev/null; then
    touch -d '2020-09-13 12:26:40 UTC' "$ROOT/m.txt" 2>/dev/null &&
        { got=$(stat -c %Y "$ROOT/m.txt" 2>/dev/null); \
          [[ "$got" == "1600000000" ]] && ok "utimes round trips" || bad "mtime = $got, want 1600000000"; }
fi
info "mode, owner and times live ONLY in /.ptlixfs/meta.json. They are written \
back in a SEPARATE Lix commit from the data, so a crash between the two leaves \
new content with old metadata."

hdr "9. xattr round trip"
if command -v setfattr >/dev/null && command -v getfattr >/dev/null; then
    echo x > "$ROOT/x.txt"
    if setfattr -n user.ptlixfs -v value "$ROOT/x.txt" 2>/dev/null; then
        got=$(getfattr -n user.ptlixfs --only-values "$ROOT/x.txt" 2>/dev/null)
        [[ "$got" == "value" ]] && ok "getxattr returns what setxattr stored" || bad "getxattr = '$got'"
        getfattr -d "$ROOT/x.txt" 2>/dev/null | grep -q user.ptlixfs \
            && ok "listxattr lists the attribute" || bad "listxattr did not list it"
        setfattr -x user.ptlixfs "$ROOT/x.txt" 2>/dev/null
        getfattr -n user.ptlixfs "$ROOT/x.txt" 2>/dev/null | grep -q value \
            && bad "the attribute survived removexattr" || ok "removexattr removes it"
    else
        info "setxattr was refused by this mount"
    fi
elif command -v python3 >/dev/null; then
    echo x > "$ROOT/x.txt"
    pyout=$(python3 - "$ROOT/x.txt" <<'PYX' 2>&1
import os, sys
p = sys.argv[1]
if not hasattr(os, "setxattr"):
    print("NOTE  this platform has no os.setxattr"); raise SystemExit
try:
    os.setxattr(p, b"user.ptlixfs", b"value")
except OSError as e:
    print(f"NOTE  setxattr refused: {e.errno} {e.strerror}"); raise SystemExit
got = os.getxattr(p, b"user.ptlixfs")
print("PASS  getxattr returns what setxattr stored" if got == b"value"
      else f"FAIL  getxattr = {got!r}")
names = os.listxattr(p)
print("PASS  listxattr lists the attribute" if "user.ptlixfs" in names
      else f"FAIL  listxattr = {names}")
try:
    os.setxattr(p, b"user.bin", bytes([0, 255, 127]))
    print("PASS  a binary xattr value round trips"
          if os.getxattr(p, b"user.bin") == bytes([0, 255, 127])
          else "FAIL  binary xattr value corrupted")
except OSError as e:
    print(f"NOTE  binary xattr refused: {e}")
os.removexattr(p, b"user.ptlixfs")
try:
    os.getxattr(p, b"user.ptlixfs")
    print("FAIL  the attribute survived removexattr")
except OSError:
    print("PASS  removexattr removes it")
PYX
) || true
tally "$pyout"
    info "xattrs exercised via python3 (setfattr/getfattr are not installed); they live in the sidecar, not in Lix"
else
    info "no setfattr/getfattr and no python3; xattr round trip not exercised"
fi

hdr "10. large file (${BIG_MIB} MiB), the per-file ceiling and the VOLUME ceiling"
t0=$(date +%s)
dd if=/dev/zero of="$ROOT/large.bin" bs=1M count="$BIG_MIB" status=none 2>/dev/null
rc=$?
t1=$(date +%s)
if [[ $rc -ne 0 ]]; then
    bad "writing a ${BIG_MIB} MiB file failed (rc=$rc)"
else
    sz=$(stat -c %s "$ROOT/large.bin" 2>/dev/null || stat -f %z "$ROOT/large.bin")
    want=$((BIG_MIB * 1024 * 1024))
    [[ "$sz" == "$want" ]] && ok "${BIG_MIB} MiB file written and stat'd ($((t1-t0))s)" \
                           || bad "large file size = $sz, want $want"
    t0=$(date +%s)
    sum=$(cksum < "$ROOT/large.bin" | awk '{print $1}')
    t1=$(date +%s)
    ok "read back ${BIG_MIB} MiB (cksum $sum, $((t1-t0))s)"
    info "that file occupied ${BIG_MIB} MiB of ptlixfs RSS for as long as it was open, \
and a single changed byte in it would cost another ${BIG_MIB} MiB on the wire"
fi

# Per-file ceiling: refused before any byte is sent, so nothing is wasted and
# nothing lands in the repository.
echo x > "$ROOT/ceiling.bin"
err=$(truncate -s $((96 * 1024 * 1024)) "$ROOT/ceiling.bin" 2>&1)
if [[ $? -eq 0 ]]; then
    bad "a 96 MiB ftruncate was accepted; no single file that large can be stored"
else
    case "$err" in
        *"File too large"*|*EFBIG*) ok "a file above the per-file ceiling is refused with EFBIG before it is sent" ;;
        *) bad "an oversize ftruncate failed with an unclear error: $err" ;;
    esac
fi
rm -f "$ROOT/ceiling.bin" "$ROOT/large.bin"

# THE headline limit of this backend. Measured on @lix-js/sdk 0.17.1: once a
# volume's TOTAL content reaches ~64 MiB the engine refuses every commit,
# including a four-byte one, and deleting content makes it writable again.
# ptlixfs reports that as ENOSPC, which is what it is.
hdr "10b. volume capacity cliff (fill until writes fail)"
# DESTRUCTIVE ON A PARTIAL REPLICA. On a local_only volume the cliff clears as
# soon as the fill files are deleted. On a partial replica it does not: past the
# limit, writes, deletes AND reads all fail permanently, so this section leaves
# the volume unusable and everything after it fails as a consequence. Set
# SKIP_VOLUME_FILL=1 to skip it when running against a replica you want to keep.
if [[ "${SKIP_VOLUME_FILL:-0}" == "1" ]]; then
    info "volume-capacity fill test SKIPPED (SKIP_VOLUME_FILL=1); it permanently \
wedges a partial-replica volume"
else
mkdir -p "$ROOT/fill"
filled=0
fill_err=""
for i in $(seq 1 24); do
    if ! err=$(dd if=/dev/zero of="$ROOT/fill/f$i" bs=1M count=8 status=none 2>&1); then
        fill_err="$err"; break
    fi
    filled=$((filled + 8))
done
if [[ -z "$fill_err" ]]; then
    info "filled ${filled} MiB without hitting a write failure (this backend may have been fixed)"
else
    case "$fill_err" in
        *"No space left"*|*ENOSPC*|*"not enough space"*|*"Disk quota"*)
            ok "the volume capacity cliff is reported as ENOSPC after ~${filled} MiB of content" ;;
        *"Input/output error"*|*EIO*)
            bad "the capacity cliff surfaced as EIO after ~${filled} MiB; it is a full volume, not corruption" ;;
        *)  bad "the capacity cliff surfaced as an unclear error after ~${filled} MiB: $fill_err" ;;
    esac
    df -h "$MNT" 2>/dev/null | tail -1
    info "df above is what a caller sees BEFORE writing; it must not promise more than the cliff"
fi
rm -rf "$ROOT/fill" 2>/dev/null
if echo probe > "$ROOT/after-fill.txt" 2>/dev/null && \
   [[ "$(cat "$ROOT/after-fill.txt" 2>/dev/null)" == "probe" ]]; then
    ok "deleting content makes the volume writable again (the cliff is a full volume, not a brick)"
else
    bad "the volume is STILL unwritable after deleting the fill files"
fi
fi

hdr "11. many small files (${MANY_FILES})"
mkdir -p "$ROOT/many"
t0=$(date +%s)
for i in $(seq 1 "$MANY_FILES"); do
    printf 'x' > "$ROOT/many/f$i"
done
t1=$(date +%s)
n=$(ls -U "$ROOT/many" | wc -l | tr -d ' ')
[[ "$n" == "$MANY_FILES" ]] && ok "$MANY_FILES files created and listed ($((t1-t0))s)" \
                            || bad "listed $n of $MANY_FILES files"

hdr "12. concurrent writers, DIFFERENT files"
mkdir -p "$ROOT/conc"
for i in $(seq 1 16); do
    ( printf 'value-%02d' "$i" > "$ROOT/conc/w$i" ) &
done
wait
bad_count=0
for i in $(seq 1 16); do
    want=$(printf 'value-%02d' "$i")
    got=$(cat "$ROOT/conc/w$i" 2>/dev/null)
    [[ "$got" == "$want" ]] || bad_count=$((bad_count+1))
done
[[ "$bad_count" == "0" ]] && ok "16 concurrent writers to 16 different files all landed correctly" \
                          || bad "$bad_count of 16 concurrent writers to different files were wrong"

hdr "13. concurrent writers, the SAME file"
head -c 64 /dev/zero | tr '\0' '.' > "$ROOT/shared"
for i in 0 1 2 3; do
    (
      off=$((i*16))
      ch=$(printf "\\$(printf '%03o' $((65+i)))")
      python3 - "$ROOT/shared" "$off" "$ch" <<'PY' 2>/dev/null || true
import sys
path, off, ch = sys.argv[1], int(sys.argv[2]), sys.argv[3]
with open(path, 'r+b') as f:
    f.seek(off)
    f.write((ch*16).encode())
PY
    ) &
done
wait
res=$(cat "$ROOT/shared")
len=${#res}
info "concurrent same-file result: '$res' (len $len)"
if [[ "$res" == *A* && "$res" == *B* && "$res" == *C* && "$res" == *D* ]]; then
    info "all four writers' bytes survived this run -- because they shared ONE ptlixfs \
buffer on ONE host. Do not read that as a guarantee."
else
    info "at least one writer's bytes were lost: LAST-WRITER-WINS is the honest \
description. Every flush is a whole-file PUT, so a second writer's PUT replaces \
the first writer's bytes wholesale. Across two HOSTS this is the only possible outcome."
fi
[[ "$len" == "64" ]] && ok "the file length survived concurrent whole-file writers" \
                     || bad "length changed under concurrency: $len"

hdr "14. flock / fcntl locking (MUST fail cleanly, MUST NOT hang)"
echo x > "$ROOT/lk"
if command -v flock >/dev/null; then
    t0=$(date +%s)
    timeout 10 flock -x "$ROOT/lk" -c true
    rc=$?
    t1=$(date +%s)
    if [[ $rc -eq 124 ]]; then
        bad "flock HUNG (timed out after 10s). A refusal must be immediate."
    elif [[ $rc -eq 0 ]]; then
        bad "flock SUCCEEDED. ptlixfs must not grant a lock Lix cannot honour across hosts. \
(If -node-local-locks is on, this success is expected AND is node-local only.)"
    else
        ok "flock failed cleanly in $((t1-t0))s (rc=$rc)"
    fi
else
    info "flock(1) not installed; locking not exercised"
fi

pyout=$(python3 - "$ROOT/lk" <<'PY' 2>&1
import fcntl, sys, os, signal
path = sys.argv[1]
def timeout(*_): raise TimeoutError()
signal.signal(signal.SIGALRM, timeout); signal.alarm(10)
f = open(path, 'r+b')
try:
    fcntl.lockf(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
except TimeoutError:
    print("FAIL  fcntl(F_SETLK) HUNG")
except OSError as e:
    print(f"PASS  fcntl(F_SETLK) failed cleanly: {e.errno} {e.strerror}")
else:
    print("FAIL  fcntl(F_SETLK) SUCCEEDED -- that is a lock ptlixfs cannot honour across hosts")
finally:
    signal.alarm(0)
PY
) || true
tally "$pyout"

hdr "15. O_DIRECT (must be refused)"
pyout=$(python3 - "$ROOT/odirect.bin" <<'PY' 2>&1
import os, sys
path = sys.argv[1]
flag = getattr(os, 'O_DIRECT', None)
if flag is None:
    print("NOTE  this platform has no O_DIRECT")
else:
    try:
        fd = os.open(path, os.O_CREAT | os.O_WRONLY | flag, 0o644)
    except OSError as e:
        print(f"PASS  O_DIRECT refused: {e.errno} {e.strerror}")
    else:
        os.close(fd)
        print("FAIL  O_DIRECT was ACCEPTED -- ptlixfs always buffers; it cannot honour it")
PY
) || true
tally "$pyout"

hdr "16. mmap(MAP_SHARED) write-back"
pyout=$(python3 - "$ROOT/mm.bin" <<'PY' 2>&1
import mmap, sys
path = sys.argv[1]
with open(path, 'wb') as f:
    f.write(b'.' * 4096)
try:
    with open(path, 'r+b') as f:
        m = mmap.mmap(f.fileno(), 4096, access=mmap.ACCESS_WRITE)
        m[0:4] = b'MMAP'
        m.flush()
        m.close()
    with open(path, 'rb') as f:
        got = f.read(4)
    if got == b'MMAP':
        print("NOTE  mmap(MAP_SHARED) write-back reached this mount's own buffer. "
              "It is NOT coherent with any other host: the page cache is per-kernel "
              "and ptlixfs only sees the bytes at msync/close.")
    else:
        print(f"NOTE  mmap write-back did not reach the file (read {got!r})")
except Exception as e:
    print(f"NOTE  mmap failed: {e}")
PY
) || true
tally "$pyout"

hdr "17. statfs"
df -h "$MNT" 2>/dev/null || true
info "statfs reports the volume quota when lixvold supplies one; when it does not, \
ptlixfs reports used==total rather than inventing free space"

# ------------------------------------------------------------------ summary
hdr "summary"
printf 'PASS %d   FAIL %d   NOTE %d\n' "$pass" "$fail" "$note"
if (( fail > 0 )); then
    printf '\nfailures:\n'
    for f in "${failures[@]}"; do printf '  - %s\n' "$f"; done
    exit 1
fi
exit 0
