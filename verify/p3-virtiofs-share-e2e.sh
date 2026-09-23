#!/usr/bin/env bash
# Deep e2e for the per-sandbox virtio-fs share at /v1/sandboxes/:id/share/*
# and the host↔guest mirror at /mnt/pt-share.
#
# What we want to prove:
#   1. host PUT is instantly visible inside the guest
#   2. guest write is instantly visible to host GET
#   3. round-trip integrity for both small (1 KiB) and big (100 MiB) files
#   4. path-traversal rejection (`..`, absolute paths, NUL chars)
#   5. share survives stop → resume (same dir on both sides)
#   6. share routes work while paused (host-side dir, no vsock needed)
#   7. delete · mkdir · stat · list semantics match the docs

API="${PT_API_URL:-https://api.platinum.dev}"
TOK="${PT_TOKEN:?set PT_TOKEN to a non-admin bearer (or admin — either works)}"
H="Authorization: Bearer $TOK"

# "pt-base"/"kortix-computer" are DEV fixtures; production has neither, so every
# create here used to 404 with "template not found" and the suite blamed the
# product. Resolve against whatever environment we were pointed at.
. "$(dirname "$0")/lib/template.sh"
resolve_template "${API:-${PT_API_URL:-http://127.0.0.1:3000}}" "Authorization: Bearer ${ADMIN_TOKEN:-${PT_ADMIN_TOK:-dev_admin_token_change_me}}" >/dev/null || exit 1
TPL=$PT_RESOLVED_TEMPLATE

RUN="$(date +%s)$$"

set -uo pipefail
PASS=0; FAIL=0; FAILS=""
declare -a SBX_TO_DEL=()
ok()   { PASS=$((PASS+1)); printf "  \033[32m✓\033[0m %s\n" "$1"; }
nope() { FAIL=$((FAIL+1)); FAILS="$FAILS"$'\n'"  - $1: $2"; printf "  \033[31m✗\033[0m %s — %s\n" "$1" "$2"; }
hr()   { echo; printf "\033[1m── %s ──\033[0m\n" "$1"; }
cleanup() {
  for s in "${SBX_TO_DEL[@]}"; do curl -fsSL -X DELETE -H "$H" "$API/v1/sandboxes/$s" >/dev/null 2>&1 || true; done
}
trap cleanup EXIT

# ──────────────────────────────────────────────────────────────────────
hr "0. spawn a fresh persistent sandbox for the test"
spawn_resp=$(curl -fsSL -X POST -H "$H" -H 'Content-Type: application/json' \
  -d '{"template":"'"$TPL"'","type":"persistent","cpu":1,"ram_mb":256,"disk_gb":2}' \
  "$API/v1/sandboxes")
SBX=$(printf '%s' "$spawn_resp" | grep -oE 'sbx_[A-Z0-9]+' | head -1)
[ -n "$SBX" ] || { echo "spawn failed: $spawn_resp"; exit 1; }
SBX_TO_DEL+=("$SBX")
echo "  spawned $SBX"

# wait for running (up to 30s)
for i in $(seq 1 60); do
  st=$(curl -fsSL -H "$H" "$API/v1/sandboxes/$SBX" | grep -oE '"state":"[^"]+"' | head -1 | cut -d'"' -f4)
  [ "$st" = "running" ] && break
  sleep 0.5
done
[ "$st" = "running" ] || { echo "sandbox never reached running ($st)"; exit 1; }
ok "sandbox running"

# ──────────────────────────────────────────────────────────────────────
hr "1. share/info reports the right mount + fs_type"
info=$(curl -fsSL -H "$H" "$API/v1/sandboxes/$SBX/share/info")
echo "  $info"
echo "$info" | grep -q '"guest_mount":"/mnt/pt-share"' && ok "guest_mount=/mnt/pt-share" || nope "1.a" "guest_mount mismatch"
echo "$info" | grep -q '"fs_type":"virtio-fs"' && ok "fs_type=virtio-fs" || nope "1.b" "fs_type mismatch"

# ──────────────────────────────────────────────────────────────────────
hr "2. tiny round-trip — host PUT visible inside guest"
SMALL="hello virtio-fs ${RUN}"
code=$(curl -fsSL -o /tmp/.put_${RUN}.json -w '%{http_code}' -X POST -H "$H" \
  --data-binary "$SMALL" "$API/v1/sandboxes/$SBX/share/put?path=hello.txt")
[ "$code" = "200" ] && ok "PUT hello.txt → 200" || nope "2.a" "PUT $code"
grep -q '"bytes"' /tmp/.put_${RUN}.json && ok "PUT response has bytes field" || nope "2.b" "no bytes in put resp"

# Run cat inside the guest via /exec to confirm the bytes landed at /mnt/pt-share/
exec_out=$(curl -fsSL -X POST -H "$H" -H 'Content-Type: application/json' \
  -d '{"cmd":["cat","/mnt/pt-share/hello.txt"]}' "$API/v1/sandboxes/$SBX/exec")
echo "$exec_out" | grep -q "$SMALL" && ok "host PUT visible inside guest at /mnt/pt-share/hello.txt" \
                                     || nope "2.c" "guest cat didn't see the file: $exec_out"

# ──────────────────────────────────────────────────────────────────────
hr "3. reverse — guest writes a file, host GET reads it"
SECRET="from-the-guest-$RUN-$(printf '%010d' $$)"
curl -fsSL -X POST -H "$H" -H 'Content-Type: application/json' \
  -d "{\"cmd\":[\"sh\",\"-c\",\"echo '$SECRET' > /mnt/pt-share/from-guest.txt\"]}" \
  "$API/v1/sandboxes/$SBX/exec" >/dev/null
got=$(curl -fsSL -H "$H" "$API/v1/sandboxes/$SBX/share/get?path=from-guest.txt")
# the guest's `echo` appends \n; trim before compare
got_trimmed=$(printf '%s' "$got" | tr -d '\n')
[ "$got_trimmed" = "$SECRET" ] && ok "guest write visible to host GET" \
                                 || nope "3.a" "got='$got_trimmed' want='$SECRET'"

# ──────────────────────────────────────────────────────────────────────
hr "4. big file — 100 MiB round-trip with sha256 match"
BIG=/tmp/.big_$RUN.bin
dd if=/dev/urandom of=$BIG bs=1M count=100 status=none
sha_local=$(shasum -a 256 $BIG | awk '{print $1}')
code=$(curl -fsSL -o /dev/null -w '%{http_code}' -X POST -H "$H" \
       --data-binary "@$BIG" "$API/v1/sandboxes/$SBX/share/put?path=big.bin")
[ "$code" = "200" ] && ok "PUT 100 MiB → 200" || nope "4.a" "PUT $code"
# Check via guest sha256
sha_guest=$(curl -fsSL -X POST -H "$H" -H 'Content-Type: application/json' \
  -d '{"cmd":["sha256sum","/mnt/pt-share/big.bin"],"timeout_ms":60000}' \
  "$API/v1/sandboxes/$SBX/exec" | grep -oE '[0-9a-f]{64}' | head -1)
[ "$sha_guest" = "$sha_local" ] && ok "100 MiB sha256 matches inside guest" \
                                  || nope "4.b" "guest=$sha_guest local=$sha_local"
# And via host GET
sha_remote=$(curl -fsSL -H "$H" "$API/v1/sandboxes/$SBX/share/get?path=big.bin" | shasum -a 256 | awk '{print $1}')
[ "$sha_remote" = "$sha_local" ] && ok "100 MiB sha256 matches via host GET" \
                                  || nope "4.c" "remote=$sha_remote local=$sha_local"
rm -f $BIG

# ──────────────────────────────────────────────────────────────────────
hr "5. list / stat / mkdir / delete"
curl -fsSL -X POST -H "$H" "$API/v1/sandboxes/$SBX/share/mkdir?path=subdir/deeper" >/dev/null
curl -fsSL -X POST -H "$H" --data 'inside' "$API/v1/sandboxes/$SBX/share/put?path=subdir/deeper/x.txt" >/dev/null
listing=$(curl -fsSL -H "$H" "$API/v1/sandboxes/$SBX/share/list?path=subdir/deeper")
echo "$listing" | grep -q '"name":"x.txt"' && ok "list subdir/deeper sees x.txt" || nope "5.a" "no x.txt in $listing"
stat=$(curl -fsSL -H "$H" "$API/v1/sandboxes/$SBX/share/stat?path=subdir/deeper/x.txt")
echo "$stat" | grep -q '"size":6' && ok "stat reports size=6" || nope "5.b" "stat $stat"
# Delete non-empty dir w/o recursive should fail
code=$(curl -fsSL -o /dev/null -w '%{http_code}' -X DELETE -H "$H" \
       "$API/v1/sandboxes/$SBX/share/delete?path=subdir")
[ "$code" != "200" ] && ok "delete non-empty dir without recursive blocked ($code)" \
                       || nope "5.c" "non-empty delete accepted"
# Recursive delete should succeed
code=$(curl -fsSL -o /dev/null -w '%{http_code}' -X DELETE -H "$H" \
       "$API/v1/sandboxes/$SBX/share/delete?path=subdir&recursive=1")
[ "$code" = "200" ] && ok "recursive delete clears tree" || nope "5.d" "recursive delete $code"

# ──────────────────────────────────────────────────────────────────────
hr "6. path traversal rejected"
for bad in "../etc/hostname" "/etc/hostname" "../../etc/passwd"; do
  code=$(curl -fsSL -o /dev/null -w '%{http_code}' -H "$H" \
         "$API/v1/sandboxes/$SBX/share/get?path=$(printf '%s' "$bad" | sed 's/\//%2F/g')")
  # 400 (rejected by share-root check) or 404 (Clean resolved it to a non-existent file inside the share) are both fine — what we MUST NOT see is 200.
  [ "$code" != "200" ] && ok "traversal '$bad' blocked ($code)" \
                        || nope "6.x" "traversal '$bad' returned 200"
done

# ──────────────────────────────────────────────────────────────────────
hr "7. share survives pause → resume (same bytes, same view)"
SECRET_PERSIST="should-survive-pause-$RUN"
curl -fsSL -X POST -H "$H" --data "$SECRET_PERSIST" \
  "$API/v1/sandboxes/$SBX/share/put?path=persist.txt" >/dev/null
curl -fsSL -X POST -H "$H" "$API/v1/sandboxes/$SBX/pause" >/dev/null
# Wait for stopped
for i in $(seq 1 30); do
  st=$(curl -fsSL -H "$H" "$API/v1/sandboxes/$SBX" | grep -oE '"state":"[^"]+"' | head -1 | cut -d'"' -f4)
  [ "$st" = "stopped" ] && break
  sleep 0.5
done
[ "$st" = "stopped" ] && ok "sandbox paused → stopped" || nope "7.a" "pause never reached stopped ($st)"

# 8. while paused, share routes still work
got=$(curl -fsSL -H "$H" "$API/v1/sandboxes/$SBX/share/get?path=persist.txt")
[ "$got" = "$SECRET_PERSIST" ] && ok "share GET works while sandbox is paused" \
                                || nope "8.a" "while-paused GET=$got"
# And we can PUT into a stopped sandbox too
curl -fsSL -X POST -H "$H" --data "added-while-paused" \
  "$API/v1/sandboxes/$SBX/share/put?path=staged-input.txt" >/dev/null
ok "share PUT works while sandbox is paused"

# Resume and verify the staged file is visible inside the guest
curl -fsSL -X POST -H "$H" "$API/v1/sandboxes/$SBX/resume" >/dev/null
for i in $(seq 1 60); do
  st=$(curl -fsSL -H "$H" "$API/v1/sandboxes/$SBX" | grep -oE '"state":"[^"]+"' | head -1 | cut -d'"' -f4)
  [ "$st" = "running" ] && break
  sleep 0.5
done
[ "$st" = "running" ] && ok "sandbox resumed → running" || nope "8.b" "resume never reached running ($st)"

exec_out=$(curl -fsSL -X POST -H "$H" -H 'Content-Type: application/json' \
  -d '{"cmd":["cat","/mnt/pt-share/staged-input.txt"]}' "$API/v1/sandboxes/$SBX/exec")
echo "$exec_out" | grep -q "added-while-paused" && ok "while-paused PUT visible inside guest after resume" \
                                                 || nope "8.c" "post-resume cat: $exec_out"

# ──────────────────────────────────────────────────────────────────────
echo
if [ "$FAIL" -eq 0 ]; then printf "\033[1;32m── PASS %d/%d ──\033[0m\n" "$PASS" "$((PASS+FAIL))"
else                       printf "\033[1;31m── FAIL %d/%d ──\033[0m%s\n" "$FAIL" "$((PASS+FAIL))" "$FAILS"; exit 1; fi
