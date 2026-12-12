#!/usr/bin/env bash
# POSIX-ish checks on a ptfs mount. A is the mount under test; B (optional)
# is a second mount of the same volume, as another machine sees it.
#   clients/ptfs/e2e/posix.sh A [B]
# Prints one line per check and exits non-zero when any failed.
set -u
A=${1:?mount}; B=${2:-}
W="$A/posix-$$"; WB=${B:+$B/posix-$$}
fails=0
ok()   { echo "PASS $1"; }
bad()  { echo "FAIL $1"; fails=$((fails+1)); }
check() { local name=$1; shift; if "$@" >/dev/null 2>&1; then ok "$name"; else bad "$name"; fi; }
# eventually NAME CMD...: CMD becomes true within 10 s (another machine's view)
eventually() { local name=$1; shift; for _ in $(seq 1 100); do if "$@" >/dev/null 2>&1; then ok "$name"; return; fi; sleep 0.1; done; bad "$name"; }

mkdir -p "$W/sub/deeper"                                 && ok "mkdir -p" || bad "mkdir -p"
printf 'hello\n' > "$W/a.txt"                            ; check "write+read" grep -qx hello "$W/a.txt"
printf 'more\n' >> "$W/a.txt"                            ; check "append" test "$(cat "$W/a.txt")" = $'hello\nmore'
printf 'XY' | dd of="$W/a.txt" bs=1 seek=1 conv=notrunc 2>/dev/null; check "write in the middle" test "$(head -c 5 "$W/a.txt")" = hXYlo
: > "$W/a.txt"                                           ; check "truncate to 0 (O_TRUNC)" test ! -s "$W/a.txt"
printf '0123456789' > "$W/t.txt"; truncate -s 4 "$W/t.txt" 2>/dev/null || python3 -c "import os;os.truncate('$W/t.txt',4)"
check "truncate(2)" test "$(cat "$W/t.txt")" = 0123
printf 'v1' > "$W/doc"; printf 'v2' > "$W/.doc.tmp"; mv "$W/.doc.tmp" "$W/doc"
check "editor save (write tmp, rename over)" test "$(cat "$W/doc")" = v2
mv "$W/doc" "$W/sub/doc2"                                ; check "rename across folders" test "$(cat "$W/sub/doc2")" = v2
mv "$W/sub" "$W/sub2"                                    ; check "rename a folder" test -f "$W/sub2/doc2"
ln -s sub2/doc2 "$W/link"                                ; check "symlink" test "$(cat "$W/link")" = v2
check "readlink" test "$(readlink "$W/link")" = sub2/doc2
printf '#!/bin/sh\necho ran\n' > "$W/run.sh"; chmod 755 "$W/run.sh"; check "chmod +x and exec" test "$("$W/run.sh")" = ran
touch -m -t 202001020304 "$W/run.sh"                     ; check "touch -m" test "$(date -r "$W/run.sh" +%Y%m%d%H%M 2>/dev/null || stat -f %Sm -t %Y%m%d%H%M "$W/run.sh")" = 202001020304
python3 - "$W/excl" <<'PY' && ok "O_EXCL" || bad "O_EXCL"
import os, sys
fd = os.open(sys.argv[1], os.O_CREAT | os.O_EXCL | os.O_WRONLY); os.close(fd)
try:
    os.open(sys.argv[1], os.O_CREAT | os.O_EXCL | os.O_WRONLY); sys.exit(1)
except FileExistsError:
    pass
PY
rmdir "$W/sub2" 2>/dev/null && bad "rmdir of a full folder refused" || ok "rmdir of a full folder refused"
rm "$W/excl"                                             ; check "unlink" test ! -e "$W/excl"
mkdir "$W/empty"; rmdir "$W/empty"                       ; check "rmdir" test ! -e "$W/empty"
head -c 3000000 /dev/urandom > "$W/rand.bin"; sum1=$(cksum < "$W/rand.bin")
if command -v git >/dev/null; then
  ( cd "$W" && git init -q repo && cd repo && git config user.email t@example.com && git config user.name t \
    && printf 'x\n' > f && git add f && git commit -qm one && printf 'y\n' >> f && git commit -qam two ) >/dev/null 2>&1
  check "git init, add, commit twice" test "$(cd "$W/repo" && git log --oneline 2>/dev/null | wc -l | tr -d ' ')" = 2
fi
if [ -n "$B" ]; then
  eventually "B sees A's new file" test -f "$WB/run.sh"
  eventually "B reads A's bytes" test "$(cksum < "$WB/rand.bin" 2>/dev/null)" = "$sum1"
  printf 'from B\n' > "$WB/fromB.txt"
  eventually "A sees B's file" grep -qx 'from B' "$W/fromB.txt"
  printf 'B changed it\n' > "$WB/fromB.txt"
  eventually "A sees B's change" grep -qx 'B changed it' "$W/fromB.txt"
  rm "$WB/fromB.txt"
  eventually "A sees B's removal" test ! -e "$W/fromB.txt"
  eventually "B sees A's rename" test -f "$WB/sub2/doc2"
fi
rm -rf "$W"                                              ; check "rm -rf" test ! -e "$W"
echo "failures: $fails"
exit $((fails > 0))
