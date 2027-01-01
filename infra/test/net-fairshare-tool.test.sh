#!/usr/bin/env bash
# net-fairshare.sh, the manual fair-share tool, with tc/ip/id stubbed:
#   - teardown keeps the IFB whenever it cannot be sure no link redirects into it
#     (any link name, a link it cannot read, a listing that fails, a redirect
#     that survives its removal);
#   - attach refuses floors past the guest budget and undoes a failed batch.
set -u
cd "$(dirname "$0")/.."
PASS=0; FAIL=0; pass() { echo "  PASS $1"; PASS=$((PASS+1)); }; fail() { echo "  FAIL $1"; FAIL=$((FAIL+1)); }
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
mkdir -p "$W/bin" "$W/net" "$W/redir" "$W/tcfail"
cat > "$W/bin/id" <<'EOF'
#!/usr/bin/env bash
echo 0
EOF
cat > "$W/bin/ip" <<EOF
#!/usr/bin/env bash
echo "ip \$*" >> "$W/ip.log"
EOF
# tc: "filter show dev X ingress" (X is $4) reads $W/redir/X and $W/tcfail/X; "filter del dev X"
# removes the redirect unless $W/stuck exists; batches are logged, and fail
# when $W/batchfail exists; "class show dev IFB" prints $W/classes.
cat > "$W/bin/tc" <<EOF
#!/usr/bin/env bash
echo "tc \$*" >> "$W/tc.log"
case "\$*" in
  "filter show dev "*" ingress") d=\$4
    [ -e "$W/tcfail/\$d" ] && { echo "Error: cannot read" >&2; exit 2; }
    [ -e "$W/redir/\$d" ] && echo "action order 2: mirred (Egress Redirect to device pt-fair-tx) stolen"
    exit 0 ;;
  "filter del dev "*) [ -e "$W/stuck" ] || rm -f "$W/redir/\$4"; exit 0 ;;
  "-batch -") cat >> "$W/batch.log"; [ -e "$W/batchfail" ] && exit 1; exit 0 ;;
  "-force -batch -") cat >> "$W/undo.log"; exit 0 ;;
  "class show dev pt-fair-tx classid "*) exit 0 ;;
  "class show dev pt-fair-tx") cat "$W/classes" 2>/dev/null; exit 0 ;;
esac
exit 0
EOF
chmod +x "$W/bin/"*
export PT_FAIR_SYSNET="$W/net" PT_FAIR_CONF="$W/conf"
run() { PATH="$W/bin:$PATH" bash scripts/../net-fairshare.sh "$@" >"$W/out" 2>&1; }
reset() { rm -rf "$W/net"/* "$W/redir"/* "$W/tcfail"/* "$W"/*.log "$W/stuck" "$W/batchfail"; touch "$W/net/lo" "$W/net/pt-br0" "$W/net/pt-fair-tx"; }
ifb_deleted() { grep -qF 'ip link del pt-fair-tx' "$W/ip.log" 2>/dev/null; }

# teardown
reset; run teardown && ifb_deleted && pass "nothing redirects: the IFB goes" || fail "clean teardown: $(cat "$W/out")"
reset; touch "$W/net/pt-vm-9" "$W/redir/pt-vm-9"
run teardown; ! ifb_deleted && pass "a redirecting link with an unknown TAP name keeps the IFB" || fail "IFB deleted under pt-vm-9"
reset; touch "$W/net/pt-tap-1" "$W/tcfail/pt-tap-1"
FORCE=1 run teardown; ! ifb_deleted && grep -q "cannot tell" "$W/out" && pass "an unreadable link keeps the IFB, FORCE=1 included" || fail "unreadable link: $(cat "$W/out")"
reset; touch "$W/tcfail/pt-gone-1"
mv "$W/net" "$W/net.off"; mkdir "$W/net"; run teardown; rc=$?; rmdir "$W/net"; mv "$W/net.off" "$W/net"
[ $rc -ne 0 ] && ! ifb_deleted && pass "an empty or failed link listing keeps the IFB" || fail "empty listing deleted the IFB"
reset; touch "$W/net/pt-clo-2" "$W/redir/pt-clo-2"
FORCE=1 run teardown && ifb_deleted && pass "FORCE=1 removes the redirect, then the IFB" || fail "FORCE teardown: $(cat "$W/out")"
reset; touch "$W/net/pt-fork-2" "$W/redir/pt-fork-2" "$W/stuck"
FORCE=1 run teardown; ! ifb_deleted && grep -q "still redirecting" "$W/out" && pass "a redirect that survives its removal keeps the IFB" || fail "stuck redirect: $(cat "$W/out")"

# attach
printf 'GUEST=850\nFLOOR=50\nTX=500\n' > "$W/conf"
reset; : > "$W/classes"
for i in $(seq 1 15); do echo "class htb 1:$((256 + i)) parent 1:1 leaf ..." >> "$W/classes"; done
echo "class htb 1:2 parent 1:1 leaf ..." >> "$W/classes" # 15 guests + default = 16 x 50 = 800
run attach pt-tap-1 02:42:00:00:01:30 && grep -q 'classid 1:130' "$W/batch.log" && pass "a 17th floor fits (17 x 50 = 850)" || fail "17th attach: $(cat "$W/out")"
echo "class htb 1:130 parent 1:1 leaf ..." >> "$W/classes"
rm -f "$W/batch.log"
run attach pt-tap-2 02:42:00:00:01:31; ! [ -e "$W/batch.log" ] && grep -q refused "$W/out" && pass "an 18th floor (18 x 50 > 850) is refused before any tc batch" || fail "18th attach: $(cat "$W/out")"
reset; : > "$W/classes"; touch "$W/batchfail"
run attach pt-tap-3 02:42:00:00:01:32; grep -qF 'class del dev pt-fair-tx classid 1:132' "$W/undo.log" 2>/dev/null && grep -qF 'class del dev pt-br0 classid 2:132' "$W/undo.log" && grep -qF 'handle 0x132 flower' "$W/undo.log" \
  && pass "a failed attach removes its classes and RX filter" || fail "no undo: $(cat "$W/out")"

echo; echo "  net-fairshare tool: $PASS passed, $FAIL failed"; [ "$FAIL" -eq 0 ]
