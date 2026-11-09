#!/usr/bin/env bash
# host-install.sh KEEPS THE S3 ENDPOINT'S SCHEME. The host-agent decides TLS from an
# explicit http(s):// scheme (a bare host defaults to HTTPS), so a plain-HTTP store
# must reach host.env as http://. The S3_CARRY block is extracted verbatim.
set -u
cd "$(dirname "$0")/.."
PASS=0; FAIL=0; pass() { echo "  PASS $1"; PASS=$((PASS+1)); }; fail() { echo "  FAIL $1"; FAIL=$((FAIL+1)); }
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
awk '/^S3_CARRY=/{p=1} p{print} p&&/^done\)/{exit}' scripts/host-install.sh > "$W/block.sh"
[ -s "$W/block.sh" ] && pass "S3_CARRY block found" || { fail "block not found"; exit 1; }
sed -e "s|/etc/platinum/host.env|$W/host.env|g" "$W/block.sh" > "$W/run.sh"
printf 'echo "$S3_CARRY"\n' >> "$W/run.sh"
run() { env -u PT_S3_ENDPOINT -u PT_S3_USE_SSL -u PT_S3_BUCKET "$@" bash -euo pipefail "$W/run.sh"; }

out=$(run PT_S3_ENDPOINT=http://10.0.0.5:9000/)
grep -qxF 'PT_S3_ENDPOINT=http://10.0.0.5:9000' <<<"$out" && pass "http:// kept, trailing slash trimmed" || fail "http endpoint: $out"
out=$(run PT_S3_ENDPOINT=https://s3.example.com)
grep -qxF 'PT_S3_ENDPOINT=https://s3.example.com' <<<"$out" && pass "https:// kept" || fail "https endpoint: $out"
out=$(run PT_S3_ENDPOINT=s3.example.com:9000)
grep -qxF 'PT_S3_ENDPOINT=s3.example.com:9000' <<<"$out" && pass "bare host unchanged" || fail "bare endpoint: $out"
out=$(run PT_S3_USE_SSL=false)
grep -qxF 'PT_S3_USE_SSL=false' <<<"$out" && pass "PT_S3_USE_SSL carried" || fail "use_ssl: $out"
echo "$PASS passed, $FAIL failed"; [ "$FAIL" -eq 0 ]
