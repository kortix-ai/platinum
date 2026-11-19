#!/usr/bin/env bash
# setup-vsock-rpc.sh keeps the :18048 cert across re-installs against the SAME
# control plane (it is pinned there), and makes a fresh one when the host is
# enrolled with a different control plane, which never pinned the old one.
# nft/id/curl are stubbed; openssl is real. The curl stub plays the CP's
# POST /internal/hosts/:id/vsock-cert, answering from a queue of status codes.
set -u
cd "$(dirname "$0")/.." || exit 1
PASS=0; FAIL=0; pass() { echo "  PASS $1"; PASS=$((PASS+1)); }; fail() { echo "  FAIL $1"; FAIL=$((FAIL+1)); }
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
S="$W/state"; B="$W/bin"; TLS="$W/tls"; mkdir -p "$S" "$B"

printf '#!/bin/sh\necho 0\n' > "$B/id"
printf '#!/bin/sh\ncase "$*" in *"list chain inet platinum_filter input"*) echo "ct state new drop";; esac\nexit 0\n' > "$B/nft"
cat > "$B/curl" <<EOS
#!/usr/bin/env bash
S="$S"
EOS
cat >> "$B/curl" <<'EOS'
file=""; url=""
for a in "$@"; do case "$a" in @*) file="${a#@}" ;; http*) url="$a" ;; esac; done
[ -n "$file" ] || exit 6   # only the cert POST is expected
openssl x509 -in "$file" -noout -fingerprint -sha256 | cut -d= -f2 >> "$S/posted"
echo "$url" >> "$S/urls"
code=$(head -1 "$S/codes" 2>/dev/null); sed -i.bak 1d "$S/codes" 2>/dev/null
printf '%s' "${code:-200}"
EOS
chmod +x "$B/id" "$B/nft" "$B/curl"

fp()  { openssl x509 -in "$TLS/host-vsock.crt" -noout -fingerprint -sha256 | cut -d= -f2; }
san() { openssl x509 -in "$TLS/host-vsock.crt" -noout -ext subjectAltName 2>/dev/null | tail -1 | tr -d ' '; }
# run <api-url> [codes...]: one installer run; the CP answers the POSTs with codes.
run() {
  local api="$1"; shift
  : > "$S/posted"; : > "$S/urls"; printf '%s\n' "$@" > "$S/codes"
  OUT=$(PATH="$B:$PATH" PT_VSOCK_RPC_TOKEN=t PT_CP_IP=100.64.0.1 PT_VSOCK_TLS_DIR="$TLS" \
    PT_NFTABLES_CONF="$W/nftables.conf" PUBLIC_IP=203.0.113.5 \
    PT_API_URL="$api" HOST_ID=host_TEST PT_BOOTSTRAP_TOKEN=htok_test \
    bash scripts/setup-vsock-rpc.sh 2>&1)
}
posts() { wc -l < "$S/posted" | tr -d ' '; }

echo "first install"
run https://cp-a.example.com 200
[ -s "$TLS/host-vsock.crt" ] && pass "cert generated" || fail "cert generated: $OUT"
[ "$(cat "$TLS/host-vsock.control-plane")" = https://cp-a.example.com ] && pass "control plane recorded" || fail "control plane recorded"
grep -q 'cert registered with CP' <<<"$OUT" && pass "posted and trusted" || fail "posted and trusted: $OUT"
A=$(fp)

echo "re-install against the same control plane"
run https://cp-a.example.com/ 409
[ "$(fp)" = "$A" ] && pass "pinned cert kept (trailing slash is the same CP)" || fail "pinned cert kept: $OUT"
[ "$(posts)" = 1 ] && pass "a 409 does not regenerate" || fail "a 409 does not regenerate: $(posts) posts"
grep -q '(409)' <<<"$OUT" && pass "409 explained" || fail "409 explained: $OUT"

echo "a 503 from the same control plane is not a cert problem"
run https://cp-a.example.com 503
[ "$(fp)" = "$A" ] && pass "cert kept" || fail "cert kept on 503"
grep -q 'WARN cert POST to CP failed (HTTP 503)' <<<"$OUT" && pass "warned with the status" || fail "warned: $OUT"

echo "enrolled with a different control plane"
run https://cp-b.example.com 200
B1=$(fp)
[ "$B1" != "$A" ] && pass "fresh cert for the new control plane" || fail "fresh cert: $OUT"
grep -q 'set up for https://cp-a.example.com, now https://cp-b.example.com' <<<"$OUT" && pass "reason logged" || fail "reason logged: $OUT"
[ "$(head -1 "$S/posted")" = "$B1" ] && [ "$(posts)" = 1 ] && pass "the new cert is the one posted" || fail "the new cert is posted"
[ "$(cat "$TLS/host-vsock.control-plane")" = https://cp-b.example.com ] && pass "new control plane recorded" || fail "new control plane recorded"

echo "a cert from before the record, refused by a new control plane"
rm -f "$TLS/host-vsock.control-plane"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
  -keyout "$TLS/host-vsock.key" -out "$TLS/host-vsock.crt" -subj '/CN=old' \
  -addext 'basicConstraints=critical,CA:TRUE' \
  -addext 'subjectAltName=IP:203.0.113.5,IP:127.0.0.1,IP:100.100.1.1' -days 30 >/dev/null 2>&1
OLD=$(fp)
run https://cp-c.example.com 400 200
[ "$(fp)" != "$OLD" ] && pass "refused cert replaced" || fail "refused cert replaced: $OUT"
[ "$(posts)" = 2 ] && [ "$(sed -n 1p "$S/posted")" = "$OLD" ] && [ "$(sed -n 2p "$S/posted")" = "$(fp)" ] \
  && pass "old posted, refused, fresh one posted" || fail "post sequence"
[ "$(san)" = "IPAddress:203.0.113.5,IPAddress:127.0.0.1" ] && pass "fresh SAN is this host's addresses only" || fail "fresh SAN: $(san)"
grep -q 'cert registered with CP' <<<"$OUT" && pass "trusted after the retry" || fail "trusted after retry: $OUT"

echo "a cert from before the record, accepted: kept"
rm -f "$TLS/host-vsock.control-plane"
K=$(fp)
run https://cp-c.example.com 200
[ "$(fp)" = "$K" ] && [ "$(posts)" = 1 ] && pass "kept, posted once" || fail "kept on 200: $OUT"

echo "still refused after a fresh cert: no loop"
run https://cp-c.example.com 400 400
[ "$(posts)" = 2 ] && pass "one regeneration, then stop" || fail "posts: $(posts)"
grep -q 'WARN cert POST to CP failed (HTTP 400)' <<<"$OUT" && pass "warned" || fail "warned: $OUT"

echo "no auto-trust env (standalone installer): cert kept, control plane recorded"
K=$(fp); rm -f "$TLS/host-vsock.control-plane"
: > "$S/posted"
OUT=$(PATH="$B:$PATH" PT_VSOCK_RPC_TOKEN=t PT_CP_IP=100.64.0.1 PT_VSOCK_TLS_DIR="$TLS" \
  PT_NFTABLES_CONF="$W/nftables.conf" PUBLIC_IP=203.0.113.5 PT_API_URL=https://cp-c.example.com \
  bash scripts/setup-vsock-rpc.sh 2>&1)
[ "$(fp)" = "$K" ] && [ "$(posts)" = 0 ] && pass "kept, nothing posted" || fail "standalone: $OUT"
[ "$(cat "$TLS/host-vsock.control-plane")" = https://cp-c.example.com ] && pass "recorded" || fail "recorded"

echo
echo "setup-vsock-rpc-cert: $PASS passed, $FAIL failed"
[ "$FAIL" = 0 ]
