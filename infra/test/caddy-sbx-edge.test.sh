#!/usr/bin/env bash
# infra/caddy/install-sbx-edge.sh, against a real Caddy (docker caddy:2) and a
# temp Caddyfile shaped like the CP's. Every claim is one behaviour the deploy
# relies on; a broken snippet must leave the main file byte-identical.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd); T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
PASS=0; FAIL=0; pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }; fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }
docker image inspect caddy:2 >/dev/null 2>&1 || docker pull -q caddy:2 >/dev/null 2>&1 || { echo "  SKIP: no docker caddy:2"; exit 0; }
export CADDY="docker run --rm -v $T:$T caddy:2 caddy" NO_RELOAD=1
main() { cat > "$T/Caddyfile" <<'C'
{
	auto_https disable_redirects
}
(security_headers_frameable) {
	header X-Content-Type-Options nosniff
}
(proxy_to_bun) {
	reverse_proxy 127.0.0.1:3000
}
api-dev.example {
	import proxy_to_bun
}
C
}
main; cp "$T/Caddyfile" "$T/orig"
OUT=$(bash "$HERE/caddy/install-sbx-edge.sh" sbx-dev.example "$T/Caddyfile" "$T/conf.d" eu-west us-east 2>&1); RC=$?
[ $RC -eq 0 ] && pass "installs and validates against a real caddy ($(echo "$OUT" | tail -1 | cut -c1-70))" || fail "installer exit $RC: $OUT"
grep -q '^\*\.sbx-dev\.example, \*\.eu-west\.sbx-dev\.example, \*\.us-east\.sbx-dev\.example {' "$T/conf.d/sbx.caddy" && pass "the site block names the bare domain and one wildcard per region" || fail "site block: $(head -2 "$T/conf.d/sbx.caddy")"
grep -q 'on_demand' "$T/conf.d/sbx.caddy" && grep -q 'ask http://127.0.0.1:3000/internal/tls-ask' "$T/Caddyfile" && pass "on-demand TLS with the CP's ask endpoint in the global block" || fail "on_demand/ask missing"
[ "$(grep -c '^import .*conf.d/\*\.caddy' "$T/Caddyfile")" = "1" ] && pass "the import line is present once" || fail "import lines: $(grep -c 'conf.d' "$T/Caddyfile")"
bash "$HERE/caddy/install-sbx-edge.sh" sbx-dev.example "$T/Caddyfile" "$T/conf.d" eu-west us-east >/dev/null 2>&1
[ "$(grep -c 'on_demand_tls' "$T/Caddyfile")" = "1" ] && [ "$(grep -c '^import .*conf.d' "$T/Caddyfile")" = "1" ] && pass "a second run changes nothing — idempotent" || fail "second run duplicated: $(grep -c on_demand_tls "$T/Caddyfile") global, $(grep -c 'conf.d' "$T/Caddyfile") imports"
main; printf '*.sbx-dev.example {\n\trespond "prod wildcard"\n}\n' >> "$T/Caddyfile"; rm -rf "$T/conf.d"
OUT=$(bash "$HERE/caddy/install-sbx-edge.sh" sbx-dev.example "$T/Caddyfile" "$T/conf.d" 2>&1)
echo "$OUT" | grep -q "already serves" && [ ! -f "$T/conf.d/sbx.caddy" ] && pass "a main file that already serves the wildcard (production) is left alone" || fail "touched a file that already had the block: $OUT"
main; cp "$T/Caddyfile" "$T/orig"; rm -rf "$T/conf.d"
# break the snippet's dependency: no proxy_to_bun snippet in this main file
sed -i '' -e '/^(proxy_to_bun)/,/^}/d' "$T/Caddyfile" 2>/dev/null || sed -i -e '/^(proxy_to_bun)/,/^}/d' "$T/Caddyfile"; cp "$T/Caddyfile" "$T/before"
OUT=$(bash "$HERE/caddy/install-sbx-edge.sh" sbx-dev.example "$T/Caddyfile" "$T/conf.d" 2>&1); RC=$?
[ $RC -ne 0 ] && cmp -s "$T/before" "$T/Caddyfile" && [ ! -f "$T/conf.d/sbx.caddy" ] && pass "a Caddyfile that does not validate with the edge is restored byte for byte, snippet removed (exit $RC)" || fail "broken config: exit $RC, main changed=$(cmp -s "$T/before" "$T/Caddyfile" || echo yes), snippet=$(ls "$T/conf.d" 2>/dev/null)"
EXPECTED_PASSES=7
[ "$FAIL" -eq 0 ] && [ "$PASS" -ne "$EXPECTED_PASSES" ] && { echo "  INCOMPLETE $PASS of $EXPECTED_PASSES"; exit 1; }
printf '\n  the sandbox edge installer: %s passed, %s failed\n' "$PASS" "$FAIL"; [ "$FAIL" -eq 0 ]
