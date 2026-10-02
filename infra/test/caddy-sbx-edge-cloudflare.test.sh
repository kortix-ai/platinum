#!/usr/bin/env bash
# infra/caddy/install-sbx-edge.sh picks its certificate mode from the caddy
# SERVICE, not only from the main Caddyfile. us-east (2026-10-02) had
# CLOUDFLARE_API_TOKEN in caddy's cf-token.conf drop-in and still served per-box
# on-demand certificates: 40 issued against Let's Encrypt's 50/week budget, and
# each new box's first preview waited 3-5 s on issuance. A stub caddy stands in
# for the binary (stock caddy:2 has no DNS modules), so this runs without docker.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd); T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
PASS=0; FAIL=0; pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }; fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }
export NO_RELOAD=1
SECRET="cf-test-token-value-must-never-print"

# stub caddy: `list-modules` prints the given modules, `validate` succeeds, `version` names itself
stub() { # $1 = path, $2 = modules (newline separated)
  cat > "$1" <<EOF
#!/usr/bin/env bash
case "\$1" in
  list-modules) printf '%s\n' "$2" ;;
  version) echo "v2.11.4-stub" ;;
  validate) exit 0 ;;
esac
EOF
  chmod +x "$1"
}
stub "$T/caddy-cf" $'http.handlers.reverse_proxy\ndns.providers.cloudflare\ntls.issuance.acme'
stub "$T/caddy-stock" $'http.handlers.reverse_proxy\ntls.issuance.acme'
printf 'CLOUDFLARE_API_TOKEN=%s\n' "$SECRET" > "$T/cf.env"
: > "$T/empty.env"
main() { printf '# CP Caddyfile\n{\n\tauto_https disable_redirects\n}\napi.example {\n\treverse_proxy 127.0.0.1:3000\n}\n' > "$T/Caddyfile"; rm -rf "$T/conf.d"; }

# 1. token + module: one wildcard per region through the service's own token
main
OUT=$(CADDY="$T/caddy-cf" CADDY_ENVFILES="$T/cf.env" bash "$HERE/caddy/install-sbx-edge.sh" sbx.example "$T/Caddyfile" "$T/conf.d" eu-west us-east 2>&1); RC=$?
[ $RC -eq 0 ] && grep -qF 'dns cloudflare {env.CLOUDFLARE_API_TOKEN}' "$T/conf.d/sbx.caddy" && ! grep -q 'on_demand' "$T/conf.d/sbx.caddy" \
  && pass "token in the caddy service + cloudflare module → wildcard, tls { dns cloudflare {env.CLOUDFLARE_API_TOKEN} }" \
  || fail "token+module: exit $RC, snippet=$(grep -E 'dns|on_demand' "$T/conf.d/sbx.caddy" 2>/dev/null | tr '\n' ' ') $OUT"
! grep -q 'on_demand_tls' "$T/Caddyfile" && pass "and no per-hostname ask is added to the global block" || fail "on_demand_tls added in wildcard mode"
echo "$OUT" | grep -q 'wildcard' && pass "it reports wildcard mode" || fail "mode not reported: $OUT"
if echo "$OUT" | grep -qF "$SECRET" || grep -rqF "$SECRET" "$T/Caddyfile" "$T/conf.d"; then fail "the token value leaked into output or config"; else pass "the token value is never printed or written — only {env.CLOUDFLARE_API_TOKEN}"; fi

# 2. token, no module: refuse loudly, change nothing, keep the snippet that is serving now
main; mkdir -p "$T/conf.d"; printf '*.us-east.sbx.example {\n\trespond "serving"\n}\n' > "$T/conf.d/sbx.caddy"
cp "$T/Caddyfile" "$T/before"; cp "$T/conf.d/sbx.caddy" "$T/snippet-before"
OUT=$(CADDY="$T/caddy-stock" CADDY_ENVFILES="$T/cf.env" bash "$HERE/caddy/install-sbx-edge.sh" sbx.example "$T/Caddyfile" "$T/conf.d" eu-west us-east 2>&1); RC=$?
[ $RC -ne 0 ] && echo "$OUT" | grep -q 'dns.providers.cloudflare' && echo "$OUT" | grep -q 'caddy add-package github.com/caddy-dns/cloudflare' \
  && pass "token without the module refuses with the exact fix (exit $RC)" || fail "token without module: exit $RC: $OUT"
cmp -s "$T/before" "$T/Caddyfile" && cmp -s "$T/snippet-before" "$T/conf.d/sbx.caddy" \
  && pass "and leaves the main file and the serving snippet byte-identical — no silent on-demand fallback" || fail "files changed on refusal"
echo "$OUT" | grep -qF "$SECRET" && fail "the refusal printed the token" || pass "the refusal does not print the token"

# 3. no token: on-demand exactly as before (the module is never even asked about)
main
OUT=$(CADDY="$T/caddy-stock" CADDY_ENVFILES="$T/empty.env" bash "$HERE/caddy/install-sbx-edge.sh" sbx.example "$T/Caddyfile" "$T/conf.d" eu-west 2>&1); RC=$?
[ $RC -eq 0 ] && grep -q 'on_demand' "$T/conf.d/sbx.caddy" && grep -q 'ask http://127.0.0.1:3000/internal/tls-ask' "$T/Caddyfile" \
  && pass "no token → on-demand with the CP's ask endpoint, unchanged" || fail "no-token path: exit $RC: $OUT"

# 4. a failed validation restores the snippet that was serving, not just the main file
main; mkdir -p "$T/conf.d"; printf '*.us-east.sbx.example {\n\trespond "serving"\n}\n' > "$T/conf.d/sbx.caddy"
cp "$T/Caddyfile" "$T/before"; cp "$T/conf.d/sbx.caddy" "$T/snippet-before"
OUT=$(CADDY=false CADDY_ENVFILES="$T/empty.env" bash "$HERE/caddy/install-sbx-edge.sh" sbx.example "$T/Caddyfile" "$T/conf.d" eu-west 2>&1); RC=$?
[ $RC -ne 0 ] && cmp -s "$T/before" "$T/Caddyfile" && cmp -s "$T/snippet-before" "$T/conf.d/sbx.caddy" \
  && pass "a Caddyfile that does not validate restores BOTH the main file and the previously serving snippet" \
  || fail "restore after failed validation: exit $RC, main same=$(cmp -s "$T/before" "$T/Caddyfile" && echo y || echo n), snippet same=$(cmp -s "$T/snippet-before" "$T/conf.d/sbx.caddy" 2>/dev/null && echo y || echo n)"

echo "caddy-sbx-edge-cloudflare: $PASS passed, $FAIL failed"; [ "$FAIL" -eq 0 ]
