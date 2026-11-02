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
#   3. the flag survives a reinstall (host-install.sh HOST_CARRY).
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

echo; [ "$fail" = 0 ] && echo "  ch uid range: all passed" || echo "  ch uid range: FAILURES"
exit "$fail"
