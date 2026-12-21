#!/usr/bin/env bash
# infra/caddy/install-sbx-edge.sh serves PT_E2B_DOMAIN when it is one label under the sandbox
# domain. The E2B SDK reaches a sandbox's commands/files at https://49983-<id>.<E2B domain>
# (apps/api/src/compat/e2b/host.ts); with E2B compat on and no domain, every one of those calls
# has nowhere to go (giga compat.e2b_envd_domain, Development, 2026-10-16..18). One label under
# the sandbox domain needs no new DNS record (its wildcard already points at the CP), only this
# wildcard in the sandbox edge's block. A stub caddy stands in for the binary (no docker).
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd); T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
PASS=0; FAIL=0; pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }; fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }
export NO_RELOAD=1
cat > "$T/caddy" <<'STUB'
#!/usr/bin/env bash
case "$1" in list-modules) printf 'http.handlers.reverse_proxy\ndns.providers.cloudflare\n' ;; version) echo v2-stub ;; validate) exit 0 ;; esac
STUB
chmod +x "$T/caddy"
printf 'CLOUDFLARE_API_TOKEN=x\n' > "$T/cf.env"
main() { printf '{\n\tauto_https disable_redirects\n}\napi.example {\n\treverse_proxy 127.0.0.1:3000\n}\n' > "$T/Caddyfile"; rm -rf "$T/conf.d"; }
run() { CADDY="$T/caddy" CADDY_ENVFILES="$T/cf.env" bash "$HERE/caddy/install-sbx-edge.sh" sbx-dev.example "$T/Caddyfile" "$T/conf.d" eu-west us-east 2>&1; }
keys() { grep -m1 '{$' "$T/conf.d/sbx.caddy"; }

main; OUT=$(PT_E2B_DOMAIN=e2b.sbx-dev.example run); RC=$?
[ $RC -eq 0 ] && keys | grep -qF '*.e2b.sbx-dev.example' && keys | grep -qF '*.eu-west.sbx-dev.example' && keys | grep -qF '*.sbx-dev.example' \
  && pass "PT_E2B_DOMAIN=e2b.<sbx domain> joins the block: $(keys)" || fail "e2b under sbx: exit $RC, keys=$(keys) $OUT"

main; OUT=$(PT_E2B_DOMAIN=E2B.sbx-dev.example. run); RC=$?
[ $RC -eq 0 ] && keys | grep -qF '*.e2b.sbx-dev.example' && pass "case and a trailing dot are normalised" || fail "normalise: $(keys) $OUT"

main; OUT=$(PT_E2B_DOMAIN=e2b.platinum.example run); RC=$?
[ $RC -eq 0 ] && ! grep -q 'e2b' "$T/conf.d/sbx.caddy" && echo "$OUT" | grep -q 'needs its own DNS and certificate' \
  && pass "a domain outside the sandbox domain is left alone, and says why" || fail "foreign: exit $RC $(keys) $OUT"

main; OUT=$(PT_E2B_DOMAIN=a.b.sbx-dev.example run); RC=$?
[ $RC -eq 0 ] && ! grep -q 'a\.b\.' "$T/conf.d/sbx.caddy" && echo "$OUT" | grep -q 'more than one label' \
  && pass "two labels deep is not served (one wildcard covers one label)" || fail "two labels: $(keys) $OUT"

main; OUT=$(run); RC=$?; BASE=$(keys)
main; OUT2=$(PT_E2B_DOMAIN= run); RC2=$?
[ $RC -eq 0 ] && [ $RC2 -eq 0 ] && [ "$BASE" = "$(keys)" ] && ! echo "$BASE" | grep -q e2b \
  && pass "unset or empty: the block is exactly what it was ($BASE)" || fail "unset changed the block: $BASE vs $(keys)"

main; printf '*.e2b.sbx-dev.example {\n\trespond ok\n}\n' >> "$T/Caddyfile"; OUT=$(PT_E2B_DOMAIN=e2b.sbx-dev.example run); RC=$?
[ $RC -eq 0 ] && ! keys | grep -qF '*.e2b.sbx-dev.example' && pass "a main file that already serves it keeps serving it (no duplicate key)" || fail "dup: $(keys) $OUT"

# Apps' addresses: <slug>.apps.<sbx domain> unless PT_APPS_DOMAIN says otherwise (apps/api/src/appDomain.ts).
main; OUT=$(run); RC=$?
[ $RC -eq 0 ] && keys | grep -qF '*.apps.sbx-dev.example' && pass "apps' addresses are in the block with nothing set" || fail "apps default: exit $RC $(keys) $OUT"

main; OUT=$(PT_APPS_DOMAIN=apps.other.example run); RC=$?
[ $RC -eq 0 ] && ! keys | grep -qF '*.apps.' && echo "$OUT" | grep -q 'PT_APPS_DOMAIN=apps.other.example is not under' \
  && pass "an apps domain of its own is left alone, and says why" || fail "apps elsewhere: exit $RC $(keys) $OUT"

main; mkdir -p "$T/conf.d"; printf '*.apps.sbx-dev.example {\n\trespond ok\n}\n' > "$T/conf.d/apps.caddy"; OUT=$(run); RC=$?
[ $RC -eq 0 ] && ! keys | grep -qF '*.apps.' && keys | grep -qF '*.us-east.sbx-dev.example' && grep -q 'respond ok' "$T/conf.d/apps.caddy" \
  && pass "a file beside ours that serves it keeps serving it (no duplicate key)" || fail "beside: exit $RC $(keys) $OUT"

echo "caddy-sbx-edge-e2b: $PASS passed, $FAIL failed"; [ "$FAIL" -eq 0 ]
