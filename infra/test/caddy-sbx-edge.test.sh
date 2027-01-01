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
# The control plane's Caddyfile. A real one opens with comments like this one —
# Development's does — and the global block follows them.
# api-dev.example → Bun on :3000

{
	auto_https disable_redirects
}
api-dev.example {
	reverse_proxy 127.0.0.1:3000
}
C
}
main; cp "$T/Caddyfile" "$T/orig"
OUT=$(bash "$HERE/caddy/install-sbx-edge.sh" sbx-dev.example "$T/Caddyfile" "$T/conf.d" eu-west us-east 2>&1); RC=$?
[ $RC -eq 0 ] && pass "installs and validates against a real caddy, with a main file that has NO snippets to import ($(echo "$OUT" | tail -1 | cut -c1-70))" || fail "installer exit $RC: $OUT"
grep -q '^\*\.sbx-dev\.example, \*\.eu-west\.sbx-dev\.example, \*\.us-east\.sbx-dev\.example, \*\.apps\.sbx-dev\.example {' "$T/conf.d/sbx.caddy" && pass "the site block names the bare domain and one wildcard per region" || fail "site block: $(head -2 "$T/conf.d/sbx.caddy")"
grep -q 'on_demand' "$T/conf.d/sbx.caddy" && grep -q 'ask http://127.0.0.1:3000/internal/tls-ask' "$T/Caddyfile" && pass "on-demand TLS with the CP's ask endpoint in the global block" || fail "on_demand/ask missing"
[ "$(grep -c '^import .*conf.d/\*\.caddy' "$T/Caddyfile")" = "1" ] && pass "the import line is present once" || fail "import lines: $(grep -c 'conf.d' "$T/Caddyfile")"
# A client must never supply the CP→host-edge route hint. The block drops it
# before the request reaches the CP (the CP strips+re-signs too; this is the
# front-door layer). Both header_up removals must be present.
grep -q 'header_up -X-Pt-Route$' "$T/conf.d/sbx.caddy" && grep -q 'header_up -X-Pt-Route-Sig' "$T/conf.d/sbx.caddy" && pass "the block strips a client-supplied x-pt-route(-sig) hint" || fail "hint strip missing from the generated block"
bash "$HERE/caddy/install-sbx-edge.sh" sbx-dev.example "$T/Caddyfile" "$T/conf.d" eu-west us-east >/dev/null 2>&1
[ "$(grep -c 'on_demand_tls' "$T/Caddyfile")" = "1" ] && [ "$(grep -c '^import .*conf.d' "$T/Caddyfile")" = "1" ] && pass "a second run changes nothing — idempotent" || fail "second run duplicated: $(grep -c on_demand_tls "$T/Caddyfile") global, $(grep -c 'conf.d' "$T/Caddyfile") imports"
# a main file with NO global block at all, comments first: the installer must add one before the first site
printf '# comments first\n\napi-dev.example {\n\treverse_proxy 127.0.0.1:3000\n}\n' > "$T/Caddyfile"; rm -rf "$T/conf.d"
OUT=$(bash "$HERE/caddy/install-sbx-edge.sh" sbx-dev.example "$T/Caddyfile" "$T/conf.d" eu-west 2>&1); RC=$?
[ $RC -eq 0 ] && [ "$(grep -c '^{' "$T/Caddyfile")" = "1" ] && awk 'NR==1' "$T/Caddyfile" | grep -q '^# comments first' && pass "a main file without a global block gets exactly one, after its leading comments, and validates" || fail "no-global-block case: exit $RC, global blocks=$(grep -c '^{' "$T/Caddyfile"): $OUT"
# THE REGION WILDCARDS ARE NOT COVERED BY THE BARE ONE. *.sbx-dev.example stops
# at one label, so a main file serving it leaves *.eu-west.sbx-dev.example with
# no certificate of its own. Bailing on the whole install here is what left
# staging serving *.sbx-staging.platinum.dev while every
# *.<region>.sbx-staging.platinum.dev answered "tlsv1 alert internal error".
main; printf '*.sbx-dev.example {\n\trespond "prod wildcard"\n}\n' >> "$T/Caddyfile"; rm -rf "$T/conf.d"
OUT=$(bash "$HERE/caddy/install-sbx-edge.sh" sbx-dev.example "$T/Caddyfile" "$T/conf.d" eu-west us-east 2>&1); RC=$?
[ $RC -eq 0 ] && grep -q '^\*\.eu-west\.sbx-dev\.example, \*\.us-east\.sbx-dev\.example, \*\.apps\.sbx-dev\.example {' "$T/conf.d/sbx.caddy" \
  && pass "a main file serving the bare wildcard still gets the region wildcards it does not serve" \
  || fail "region blocks missing when the main file serves the bare wildcard: exit $RC, block=$(head -2 "$T/conf.d/sbx.caddy" 2>/dev/null): $OUT"
grep -qE '^\*\.sbx-dev\.example[ ,{]' "$T/conf.d/sbx.caddy" 2>/dev/null && fail "re-declared the bare wildcard the main file already serves" || pass "the bare wildcard the main file already serves is not re-declared"
# and when the main file serves every name there is genuinely nothing to do
main; printf '*.sbx-dev.example, *.eu-west.sbx-dev.example, *.us-east.sbx-dev.example, *.apps.sbx-dev.example {\n\trespond "all"\n}\n' >> "$T/Caddyfile"; rm -rf "$T/conf.d"
OUT=$(bash "$HERE/caddy/install-sbx-edge.sh" sbx-dev.example "$T/Caddyfile" "$T/conf.d" eu-west us-east 2>&1)
echo "$OUT" | grep -q "already serves" && [ ! -f "$T/conf.d/sbx.caddy" ] && pass "a main file serving the bare wildcard AND every region wildcard is left alone" || fail "touched a file that already had every block: $OUT"
main; cp "$T/Caddyfile" "$T/orig"; rm -rf "$T/conf.d"; cp "$T/Caddyfile" "$T/before"
# a validator that refuses everything stands in for any config caddy rejects
OUT=$(CADDY=false bash "$HERE/caddy/install-sbx-edge.sh" sbx-dev.example "$T/Caddyfile" "$T/conf.d" 2>&1); RC=$?
[ $RC -ne 0 ] && cmp -s "$T/before" "$T/Caddyfile" && [ ! -f "$T/conf.d/sbx.caddy" ] && pass "a Caddyfile that does not validate with the edge is restored byte for byte, snippet removed (exit $RC)" || fail "broken config: exit $RC, main changed=$(cmp -s "$T/before" "$T/Caddyfile" || echo yes), snippet=$(ls "$T/conf.d" 2>/dev/null)"
# THE SERVICE'S ENVIRONMENT. Development's Caddyfile reads a DNS provider token
# through {env.…}; the caddy unit supplies it, a bare `caddy validate` does not,
# and the third install on dev died on "API token '' appears invalid" with a
# Caddyfile the service was running fine. acme_ca {env.X} fails the same way in
# stock caddy when X is empty, so it stands in for the token here.
main; sed -i.bak 's/\tauto_https disable_redirects/\tauto_https disable_redirects\n\tacme_ca {env.SBX_TEST_CA}/' "$T/Caddyfile"; rm -f "$T/Caddyfile.bak"; rm -rf "$T/conf.d"; cp "$T/Caddyfile" "$T/before"
OUT=$(bash "$HERE/caddy/install-sbx-edge.sh" sbx-dev.example "$T/Caddyfile" "$T/conf.d" 2>&1); RC=$?
[ $RC -ne 0 ] && cmp -s "$T/before" "$T/Caddyfile" && pass "a {env.X} placeholder the validator cannot see fails validation — the fixture really depends on the environment (exit $RC)" || fail "expected a failure without the env, got exit $RC: $OUT"
printf 'SBX_TEST_CA=https://acme.example/directory\n' > "$T/caddy.env"
OUT=$(CADDY="docker run --rm -e SBX_TEST_CA -v $T:$T caddy:2 caddy" CADDY_ENVFILES="$T/caddy.env" bash "$HERE/caddy/install-sbx-edge.sh" sbx-dev.example "$T/Caddyfile" "$T/conf.d" 2>&1); RC=$?
[ $RC -eq 0 ] && [ -f "$T/conf.d/sbx.caddy" ] && pass "and validates once the installer reads the service's environment file — the running caddy's view, not a bare shell's" || fail "exit $RC with the env file: $OUT"
# WILDCARD MODE. A main file with a DNS provider (acme_dns) can issue *.<region>.<domain>
# through DNS-01, so the site block takes no on_demand and the global block no ask:
# one certificate, no per-request issuance, no per-sandbox CT-log entry. Stock caddy has
# no DNS provider module, so this mode is checked textually (CADDY=true skips validate).
main; sed -i.bak 's/\tauto_https disable_redirects/\tauto_https disable_redirects\n\tacme_dns cloudflare {env.CF_API_TOKEN}/' "$T/Caddyfile"; rm -f "$T/Caddyfile.bak"; rm -rf "$T/conf.d"
OUT=$(CADDY=true bash "$HERE/caddy/install-sbx-edge.sh" sbx-dev.example "$T/Caddyfile" "$T/conf.d" eu-west 2>&1); RC=$?
[ $RC -eq 0 ] && ! grep -q 'on_demand' "$T/conf.d/sbx.caddy" && echo "$OUT" | grep -q 'wildcard' \
  && pass "with acme_dns in the main file the site block takes NO on_demand — one wildcard certificate per region ($(echo "$OUT" | tail -1 | cut -c1-60))" || fail "wildcard mode: exit $RC, on_demand=$(grep -c on_demand "$T/conf.d/sbx.caddy" 2>/dev/null): $OUT"
! grep -q 'on_demand_tls' "$T/Caddyfile" && pass "and the global block gets no on_demand_tls ask — nothing per-hostname is left" || fail "on_demand_tls was added in wildcard mode"
# The per-site form: the provider lives in another site's tls block (Development's
# Caddyfile). The sandbox block must then carry the SAME dns line, or the wildcard
# cannot be issued for it.
main; printf 'api-dev.example {\n\ttls {\n\t\tdns cloudflare {env.CF_API_TOKEN}\n\t}\n\treverse_proxy 127.0.0.1:3000\n}\n' > "$T/Caddyfile"; rm -rf "$T/conf.d"
OUT=$(CADDY=true bash "$HERE/caddy/install-sbx-edge.sh" sbx-dev.example "$T/Caddyfile" "$T/conf.d" eu-west 2>&1); RC=$?
[ $RC -eq 0 ] && grep -q 'dns cloudflare {env.CF_API_TOKEN}' "$T/conf.d/sbx.caddy" && ! grep -q 'on_demand' "$T/conf.d/sbx.caddy" \
  && pass "a per-site dns provider in the main file is copied into the sandbox block — wildcard mode with its own tls { dns … }" || fail "per-site dns: exit $RC $(grep -E 'dns|on_demand' "$T/conf.d/sbx.caddy" 2>/dev/null | tr '\n' ' ') $OUT"
# +2 on 2026-09-22: the bare wildcard no longer swallows the whole install, so
# a main file serving it still gets its region blocks — two claims for that,
# one replacing the claim that asserted the bug. The guard caught the drift
# first (INCOMPLETE 15 of 13), which is what it is for.
EXPECTED_PASSES=16
[ "$FAIL" -eq 0 ] && [ "$PASS" -ne "$EXPECTED_PASSES" ] && { echo "  INCOMPLETE $PASS of $EXPECTED_PASSES"; exit 1; }
printf '\n  the sandbox edge installer: %s passed, %s failed\n' "$PASS" "$FAIL"; [ "$FAIL" -eq 0 ]
