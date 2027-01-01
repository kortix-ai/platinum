#!/bin/bash
# THE PER-VM CLOUD HYPERVISOR UID RANGE (PT_CH_UID_PER_VM=1).
#
#   1. the range ensure-ch-uid-range.sh reserves is exactly the agent's
#      (chPerVMUIDBase / chPerVMUIDCount / chPerVMSubidLine in ch_pervm_uid.go),
#      it is clear of every other range this repo provisions, and every installer
#      and the roll reach the script (through ensure-ch-vmm-user.sh);
#   2. the script appends its line once, keeps every other line byte for byte,
#      survives a file without a trailing newline, and refuses (exit 1, file
#      untouched) a host where another line overlaps the range;
#   3. the flag survives a reinstall (host-install.sh HOST_CARRY);
#   4. --exclusive (/install.sh --gpu) refuses a range anybody else uses, by account,
#      group, subordinate ids or a running process, and one it cannot check.
set -u
cd "$(dirname "$0")/.." || exit 1
ENSURE=scripts/ensure-ch-uid-range.sh
GO=../hosts/host-agent/cmd/host-agent/ch_pervm_uid.go
fail=0
pass() { echo "  PASS $*"; }
bad() { echo "  FAIL $*"; fail=1; }
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT

# --- 1. one range, the agent's, provisioned everywhere ------------------------
base=$(sed -n 's/^[[:space:]]*chPerVMUIDBase[[:space:]]*= \([0-9]*\).*/\1/p' "$GO")
count=$(sed -n 's/^[[:space:]]*chPerVMUIDCount[[:space:]]*= \([0-9]*\).*/\1/p' "$GO")
goline=$(sed -n 's/^[[:space:]]*chPerVMSubidLine[[:space:]]*= "\(.*\)".*/\1/p' "$GO")
first=$(sed -n 's/^first=\([0-9]*\)$/\1/p' "$ENSURE")
scount=$(sed -n 's/^count=\([0-9]*\)$/\1/p' "$ENSURE")
if [ -n "$base" ] && [ "$base" = "$first" ] && [ "$count" = "$scount" ] && [ "$goline" = "root:$first:$scount" ]; then
  pass "the script reserves exactly the agent's range (root:$first:$scount)"
else bad "agent base=${base:-?} count=${count:-?} line=${goline:-?} vs script first=${first:-?} count=${scount:-?}"; fi
overlaps() { [ "$1" -lt $((first + scount)) ] && [ "$first" -lt $(($1 + $2)) ]; }
for r in "100000 65536" "1073741824 268435456" "2147483647 4194304" "0 65536"; do
  # shellcheck disable=SC2086
  if overlaps $r; then bad "the range overlaps $r"; else pass "clear of $r"; fi
done
build=$(sed -n 's/^line="root:\([0-9]*\):\([0-9]*\)"$/\1 \2/p' scripts/ensure-build-userns.sh)
# shellcheck disable=SC2086
if [ -n "$build" ] && ! overlaps $build; then pass "clear of the build user namespaces ($build)"; else bad "overlaps the build range '${build:-?}'"; fi
if grep -qE '^[^#]*ensure-ch-uid-range\.sh' scripts/ensure-ch-vmm-user.sh; then pass "ensure-ch-vmm-user.sh runs it"
else bad "ensure-ch-vmm-user.sh never runs ensure-ch-uid-range.sh"; fi
for f in scripts/host-install.sh 01-bootstrap.sh deploy-hosts.sh; do
  if grep -qE '^[^#]*ensure-ch-vmm-user\.sh' "$f"; then pass "$f reaches it (ensure-ch-vmm-user.sh)"
  else bad "$f never runs ensure-ch-vmm-user.sh"; fi
done

# --- 2. the script ------------------------------------------------------------
line="root:$first:$scount"
D="$T/etc"; mkdir -p "$D"
PT_SUBID_DIR="$D" sh "$ENSURE" >/dev/null 2>&1 && [ "$(cat "$D/subuid")" = "$line" ] && [ "$(cat "$D/subgid")" = "$line" ] \
  && pass "missing files: created with exactly the line" || bad "fresh: $(cat "$D/subuid" 2>/dev/null)"
PT_SUBID_DIR="$D" sh "$ENSURE" >/dev/null 2>&1; PT_SUBID_DIR="$D" sh "$ENSURE" >/dev/null 2>&1
[ "$(grep -cxF "$line" "$D/subuid")" = 1 ] && [ "$(grep -cxF "$line" "$D/subgid")" = 1 ] \
  && pass "idempotent: one line after three runs" || bad "duplicated: $(cat "$D/subuid")"

D="$T/etc2"; mkdir -p "$D"
printf 'ubuntu:100000:65536\nroot:2147483647:4194304\npt-builder:1073741824:268435456' > "$D/subuid"   # no final newline
printf 'ubuntu:100000:65536\n' > "$D/subgid"
cp "$D/subuid" "$T/subuid.before"
PT_SUBID_DIR="$D" sh "$ENSURE" >/dev/null 2>&1
expect=$(printf '%s\n%s' "$(cat "$T/subuid.before")" "$line")
[ "$(cat "$D/subuid")" = "$expect" ] && pass "other lines kept byte for byte, a missing final newline is not joined" \
  || bad "subuid became: $(cat "$D/subuid")"
[ "$(sed -n 1p "$D/subgid")" = "ubuntu:100000:65536" ] && [ "$(sed -n 2p "$D/subgid")" = "$line" ] \
  && pass "subgid appended after its existing line" || bad "subgid became: $(cat "$D/subgid")"

D="$T/etc3"; mkdir -p "$D"
printf 'someone:1610600000:20000\n' > "$D/subuid"; : > "$D/subgid"
cp "$D/subuid" "$T/subuid3.before"
if PT_SUBID_DIR="$D" sh "$ENSURE" >"$T/out3" 2>&1; then bad "an overlapping line was accepted"
else
  cmp -s "$D/subuid" "$T/subuid3.before" && pass "an overlapping line is refused (exit 1) and the file is untouched" \
    || bad "file changed on refusal: $(cat "$D/subuid")"
  grep -q "overlaps $line" "$T/out3" && pass "the refusal names the clash" || bad "refusal said: $(cat "$T/out3")"
fi
D="$T/etc4"; mkdir -p "$D"
printf 'someone:1610678272:10\nother:1610612726:10\n' > "$D/subuid"; : > "$D/subgid"
PT_SUBID_DIR="$D" sh "$ENSURE" >/dev/null 2>&1 && grep -qxF "$line" "$D/subuid" \
  && pass "ranges that only touch its edges are not a clash" || bad "edge-adjacent ranges refused: $(cat "$D/subuid")"

# --- 3. carried across a reinstall --------------------------------------------
grep -qE '^HOST_CARRY=\$\(carry_keys /etc/platinum/host.env .*\bPT_CH_UID_PER_VM\b' scripts/host-install.sh \
  && pass "host-install.sh carries PT_CH_UID_PER_VM" || bad "PT_CH_UID_PER_VM missing from HOST_CARRY"

# --- 4. --exclusive ------------------------------------------------------------
if grep -q "^var chPrivDropBinary = \"/var/lib/platinum/ch-privdrop/cloud-hypervisor\"$" ../hosts/host-agent/cmd/host-agent/ch_privdrop.go \
  && [ "$(grep -c '/var/lib/platinum/ch-privdrop/cloud-hypervisor' "$ENSURE")" = 1 ]; then pass "our own hypervisor is the path the agent execs"
else bad "the script and chPrivDropBinary name different binaries"; fi
in=$((first + 64))
fresh() {  # a host nobody else uses the range on, with one VM of ours running
  D=$(mktemp -d "$T/x.XXXXXX"); P="$D/proc"; mkdir -p "$P"
  printf 'root:x:0:0:root:/root:/bin/bash\nplatinum-vmm:x:997:987::/nonexistent:/usr/sbin/nologin\n' > "$D/passwd"
  printf 'root:x:0:\nkvm:x:993:\n' > "$D/group"
  printf 'ubuntu:100000:65536\n' > "$D/subuid"; cp "$D/subuid" "$D/subgid"
  process 1 0 /usr/lib/systemd/systemd; process 70 $((first + 1)) /var/lib/platinum/ch-privdrop/cloud-hypervisor
  process 71 $((first + 2)) "/var/lib/platinum/ch-privdrop/cloud-hypervisor (deleted)"
}
process() {  # $1=pid $2=uid $3=program $4=state
  mkdir -p "$P/$1"; ln -s "$3" "$P/$1/exe"
  printf 'Name:\tx\nState:\t%s\nPid:\t%s\nUid:\t%s\t%s\t%s\t%s\n' "${4:-S (sleeping)}" "$1" "$2" "$2" "$2" "$2" > "$P/$1/status"
}
excl() { PT_SUBID_DIR="$D" PT_PROC_DIR="$P" sh "$ENSURE" --exclusive > "$T/out" 2>&1; }
refused() {  # $1=what $2=what it says; a refusal writes nothing
  cp -R "$D" "$T/was"; excl; r=$?; diff -r -x proc "$D" "$T/was" >/dev/null 2>&1 || bad "$1: the files changed"; rm -rf "$T/was"
  if [ "$r" = 0 ]; then bad "$1: accepted"; elif grep -q "$2" "$T/out"; then pass "$1: refused, by name"; else bad "$1: said $(cat "$T/out")"; fi
}
fresh; process 80 "$in" /usr/bin/x "Z (zombie)"
if excl && grep -qxF "$line" "$D/subuid"; then pass "a range used by our VMs alone is accepted, and reserved"; else bad "refused: $(cat "$T/out")"; fi
fresh; printf 'other:x:%s:100::/:/bin/sh\n' "$in" >> "$D/passwd"; refused "an account's uid in the range" "'other' in .*passwd"
fresh; printf 'other:x:1001:%s::/:/bin/sh\n' "$in" >> "$D/passwd"; refused "an account's gid in the range" "'other' in .*passwd"
fresh; printf 'team:x:%s:\n' "$in" >> "$D/group"; refused "a group in the range" "'team' in .*group"
fresh; printf 'other:%s:10\n' "$in" >> "$D/subuid"; refused "subordinate uids in the range" "'other:$in:10' in .*subuid"
fresh; printf 'other:%s:10\n' "$in" >> "$D/subgid"; refused "subordinate gids in the range" "'other:$in:10' in .*subgid"
fresh; process 81 "$in" /usr/bin/postgres; refused "another program in the range" "pid 81 (/usr/bin/postgres)"
for f in passwd group subuid subgid; do
  fresh; rm "$D/$f"; mkdir "$D/$f"; refused "an unreadable $f" "$f"
done
fresh; process 82 0 /usr/bin/x; rm "$P/82/status"; mkdir "$P/82/status"; refused "a process whose status cannot be read" "pid 82 (cannot read"
fresh; process 83 0 /usr/bin/x; printf 'Name:\tx\nState:\tS\n' > "$P/83/status"; refused "a status cut short" "pid 83 (cannot read"
fresh; process 84 0 /usr/bin/x; rm "$P/84/status"; (sleep 1; rm -r "$P/84") & excl && pass "a process that exits meanwhile is no clash" || bad "said $(cat "$T/out")"; wait
fresh; mkdir "$T/sick"; printf '#!/bin/sh\nexit 2\n' > "$T/sick/awk"; chmod +x "$T/sick/awk"
if PATH="$T/sick:$PATH" excl; then bad "a failing awk counted as no clash"; else pass "a failing awk is not an all-clear"; fi
fresh; rm -r "$P"; refused "no process list" "cannot read"
fresh; printf 'other:x:%s:100::/:/bin/sh\nedge:x:%s:100::/:/bin/sh\n' $((first - 1)) $((first + scount)) >> "$D/passwd"
excl && pass "ids next to the range are not in it" || bad "edge ids refused: $(cat "$T/out")"
fresh; printf 'other:x:%s:100::/:/bin/sh\n' "$in" >> "$D/passwd"
PT_SUBID_DIR="$D" PT_PROC_DIR="$P" sh "$ENSURE" >/dev/null 2>&1 && pass "without --exclusive the same host passes, as before" || bad "the plain run changed"

echo; [ "$fail" = 0 ] && echo "  ch uid range: all passed" || echo "  ch uid range: FAILURES"
exit "$fail"
