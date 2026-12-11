#!/usr/bin/env bash
# infra/caddy/install-api-keepalive.sh: the API's `Keep-Alive: timeout=N` hint on HTTP/1.1, never on h2.
# Node's fetch drops an idle connection after 4 s unless the server sends this hint, so a Node client
# whose calls were more than 4 s apart paid a new TCP+TLS handshake on every call (us-east, 2026-12-11:
# 78 ms reused, 243-284 ms new). Part 1 runs the installer against CP-shaped Caddyfiles (the three live
# shapes: EU, us-east, Development) with a stub caddy; part 2 serves the result from a real Caddy
# (docker caddy:2) and reads the header over HTTP/1.1 and HTTP/2, plus the negative control: the same
# header without the protocol matcher breaks every HTTP/2 client (nghttp2 PROTOCOL_ERROR).
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd); T=$(mktemp -d); CID=""
trap '[ -z "$CID" ] || docker rm -f "$CID" >/dev/null 2>&1; rm -rf "$T"' EXIT
PASS=0; FAIL=0; pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }; fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }
I="$HERE/caddy/install-api-keepalive.sh"
printf '#!/usr/bin/env bash\nexit 0\n' > "$T/ok"; printf '#!/usr/bin/env bash\nexit 1\n' > "$T/no"; chmod +x "$T/ok" "$T/no"
export NO_RELOAD=1 CADDY="$T/ok"
hints() { grep -c '^[[:space:]]*header @pt_keepalive_h1 Keep-Alive "timeout=' "$1"; }

# The EU CP's shape: global block, snippets, the API site, preview wildcards, the IP fallback, conf.d.
eu() { cat > "$T/Caddyfile" <<'C'
# Platinum Caddy — TLS termination + per-domain routing.
{
	auto_https disable_redirects
}
(proxy_to_bun) {
	reverse_proxy 127.0.0.1:3000 {
		header_up Host {host}
		transport http {
			versions 1.1
			keepalive 2m
		}
		flush_interval -1
	}
}
api.example, eu-west.api.example {
	encode zstd gzip
	header X-Robots-Tag "noindex, nofollow"
	@ui path /dashboard* /_admin /_admin/*
	respond @ui "Use https://example for the panels." 404
	import proxy_to_bun
}
*.sbx.example {
	import proxy_to_bun
}
https://192.0.2.10 {
	tls internal
	import proxy_to_bun
}
import /etc/caddy/conf.d/*.caddy
C
}
# us-east's: its regional API name and a plain :80 block with a nested handle.
us() { cat > "$T/Caddyfile" <<'C'
{
	auto_https disable_redirects
	on_demand_tls {
		ask http://127.0.0.1:3000/internal/tls-ask
	}
}
us-east.api.example {
	encode zstd gzip
	reverse_proxy 127.0.0.1:3000
}
:80 {
	handle_path /pxe/* {
		root * /var/www/pxe
	}
	handle {
		reverse_proxy 127.0.0.1:3000
	}
}
C
}
# Development's: api-dev with a per-site DNS provider, a storage name that is not the API.
dev() { cat > "$T/Caddyfile" <<'C'
{
	auto_https disable_redirects
}
api-dev.example {
	tls {
		dns cloudflare {env.CLOUDFLARE_API_TOKEN}
	}
	reverse_proxy 127.0.0.1:3000
}
worker-storage-dev.example {
	reverse_proxy 127.0.0.1:3010
}
C
}

# 1. Each live shape: the hint lands in the API site blocks and nowhere else.
eu; cp "$T/Caddyfile" "$T/eu.orig"
OUT=$(bash "$I" "$T/Caddyfile" 2>&1); RC=$?
blk=$(awk '/^api\.example, eu-west\.api\.example \{/{f=1} f&&/^}/{exit} f' "$T/Caddyfile")
[ $RC -eq 0 ] && [ "$(hints "$T/Caddyfile")" = 1 ] && echo "$blk" | grep -q 'header @pt_keepalive_h1 Keep-Alive "timeout=120"' && echo "$blk" | grep -q '@pt_keepalive_h1 protocol http/1.1' \
  && pass "EU shape: the API block (api + eu-west.api) gets the hint, scoped to HTTP/1.1 ($OUT)" || fail "EU shape: exit $RC, hints=$(hints "$T/Caddyfile"): $OUT"
awk '/^\*\.sbx\.example \{/{f=1} /^https:\/\/192/{f=1} f' "$T/Caddyfile" | grep -q pt_keepalive && fail "a preview or IP-fallback block got the hint" || pass "the preview wildcard and the IP fallback are left alone"
us; OUT=$(bash "$I" "$T/Caddyfile" 2>&1); RC=$?
[ $RC -eq 0 ] && [ "$(hints "$T/Caddyfile")" = 1 ] && awk '/^us-east\.api\.example \{/{f=1} f&&/^}/{exit} f' "$T/Caddyfile" | grep -q pt_keepalive_h1 && ! awk '/^:80 \{/{f=1} f' "$T/Caddyfile" | grep -q pt_keepalive \
  && pass "us-east shape: us-east.api gets it, the :80 block does not" || fail "us-east shape: exit $RC, hints=$(hints "$T/Caddyfile"): $OUT"
dev; OUT=$(bash "$I" "$T/Caddyfile" 2>&1); RC=$?
[ $RC -eq 0 ] && [ "$(hints "$T/Caddyfile")" = 1 ] && awk '/^api-dev\.example \{/{f=1} f&&/^}/{exit} f' "$T/Caddyfile" | grep -q pt_keepalive_h1 \
  && pass "Development shape: api-dev gets it, worker-storage-dev does not" || fail "Development shape: exit $RC, hints=$(hints "$T/Caddyfile"): $OUT"

# 2. Idempotent, a new value replaces the old one, and 0 takes it out byte for byte.
eu; bash "$I" "$T/Caddyfile" >/dev/null 2>&1; cp "$T/Caddyfile" "$T/once"
OUT=$(CADDY="$T/no" bash "$I" "$T/Caddyfile" 2>&1); RC=$?
[ $RC -eq 0 ] && cmp -s "$T/once" "$T/Caddyfile" && echo "$OUT" | grep -q 'nothing to do' && pass "a second run changes nothing and validates nothing (a refusing validator is never asked)" || fail "second run: exit $RC: $OUT"
PT_API_KEEPALIVE_S=90 bash "$I" "$T/Caddyfile" >/dev/null 2>&1
[ "$(hints "$T/Caddyfile")" = 1 ] && grep -q 'Keep-Alive "timeout=90"' "$T/Caddyfile" && [ "$(grep -c 'pt-keepalive-hint' "$T/Caddyfile")" = 1 ] && pass "PT_API_KEEPALIVE_S=90 replaces the hint, one set of lines" || fail "new value: $(grep -n pt_keepalive "$T/Caddyfile")"
PT_API_KEEPALIVE_S=0 bash "$I" "$T/Caddyfile" >/dev/null 2>&1
cmp -s "$T/eu.orig" "$T/Caddyfile" && pass "PT_API_KEEPALIVE_S=0 removes it: the file is the original byte for byte" || fail "removal left: $(diff "$T/eu.orig" "$T/Caddyfile" | head -5)"
# The repo's reference Caddyfile already carries exactly what the installer writes.
cp "$HERE/caddy/Caddyfile" "$T/ref"; OUT=$(bash "$I" "$T/ref" 2>&1)
cmp -s "$HERE/caddy/Caddyfile" "$T/ref" && echo "$OUT" | grep -q 'nothing to do' && pass "infra/caddy/Caddyfile already matches the installer's output" || fail "reference Caddyfile drifts from the installer: $OUT"

# 3. Never breaks the API: a config caddy refuses is restored, and an idle timeout at or below the hint is refused.
eu; cp "$T/Caddyfile" "$T/before"
OUT=$(CADDY="$T/no" bash "$I" "$T/Caddyfile" 2>&1); RC=$?
[ $RC -ne 0 ] && cmp -s "$T/before" "$T/Caddyfile" && pass "a Caddyfile that does not validate is restored byte for byte (exit $RC)" || fail "broken config: exit $RC, changed=$(cmp -s "$T/before" "$T/Caddyfile" || echo yes)"
eu; sed -i.bak 's/^\tauto_https disable_redirects$/\tauto_https disable_redirects\n\tservers {\n\t\ttimeouts {\n\t\t\tidle 2m\n\t\t}\n\t}/' "$T/Caddyfile"; rm -f "$T/Caddyfile.bak"; cp "$T/Caddyfile" "$T/before"
OUT=$(bash "$I" "$T/Caddyfile" 2>&1); RC=$?
[ $RC -eq 3 ] && cmp -s "$T/before" "$T/Caddyfile" && pass "an idle timeout of 2m (not above the 120 s hint) is refused, nothing changed" || fail "idle 2m: exit $RC: $OUT"
sed -i 's/idle 2m/idle 5m/' "$T/Caddyfile"; OUT=$(bash "$I" "$T/Caddyfile" 2>&1); RC=$?
[ $RC -eq 0 ] && [ "$(hints "$T/Caddyfile")" = 1 ] && pass "an idle timeout of 5m is above it: installed" || fail "idle 5m: exit $RC: $OUT"
# A file with no API block it can see is a failure the deploy prints, not "nothing to do".
printf '{\n\tauto_https disable_redirects\n}\napi.example,\nother.example {\n\treverse_proxy 127.0.0.1:3000\n}\n' > "$T/Caddyfile"; cp "$T/Caddyfile" "$T/before"
OUT=$(bash "$I" "$T/Caddyfile" 2>&1); RC=$?
[ $RC -eq 4 ] && cmp -s "$T/before" "$T/Caddyfile" && echo "$OUT" | grep -q 'no API site block' && pass "no API block on the opening line: exit 4, nothing changed, said so" || fail "no API block: exit $RC: $OUT"
# The write keeps the file's mode (moved into place, not truncated in place) and leaves no temp files.
eu; chmod 640 "$T/Caddyfile"; bash "$I" "$T/Caddyfile" >/dev/null 2>&1
[ "$(stat -c %a "$T/Caddyfile")" = 640 ] && [ "$(hints "$T/Caddyfile")" = 1 ] && [ -z "$(ls "$T" | grep 'ka-')" ] && pass "the installed file keeps its mode (640) and no temp file is left beside it" || fail "mode $(stat -c %a "$T/Caddyfile"), temps: $(ls "$T" | grep 'ka-' | tr '\n' ' ')"

# 4. A real Caddy serving the installed file: the hint on HTTP/1.1, none on HTTP/2.
LIVE=0
if ! docker image inspect caddy:2 >/dev/null 2>&1 && ! docker pull -q caddy:2 >/dev/null 2>&1; then echo "  SKIP live claims: no docker caddy:2"
elif ! curl --version 2>/dev/null | grep -qi 'HTTP2'; then echo "  SKIP live claims: this curl has no HTTP/2"
else
  LIVE=1
  # us-east's shape (a :80 block with nested handles) through a real caddy validate, not the stub.
  us; OUT=$(CADDY="docker run --rm -v $T:$T caddy:2 caddy" bash "$I" "$T/Caddyfile" 2>&1); RC=$?
  [ $RC -eq 0 ] && [ "$(hints "$T/Caddyfile")" = 1 ] && pass "us-east shape validates in a real Caddy with the hint ($OUT)" || fail "us-east shape, real caddy: exit $RC: $OUT"
  # The fixture as installed, plus test-only globals and an upstream on :3000 that sends its own
  # Keep-Alive (Bun does): Caddy strips an upstream's hop-by-hop headers, so the client sees only Caddy's.
  eu; sed -i 's#^import /etc/caddy/conf.d.*##' "$T/Caddyfile"; bash "$I" "$T/Caddyfile" >/dev/null 2>&1
  awk '{ print } !d && /^\{$/ { print "\tlocal_certs\n\tskip_install_trust\n\thttps_port 8443"; d = 1 }' "$T/Caddyfile" > "$T/live"
  printf 'http://:3000 {\n\theader Keep-Alive "timeout=50"\n\trespond "upstream" 200\n}\nraw.example {\n\theader Keep-Alive "timeout=120"\n\timport proxy_to_bun\n}\n' >> "$T/live"
  CID=$(docker run -d -p 127.0.0.1::8443 -v "$T:/cfg:ro" caddy:2 caddy run --config /cfg/live --adapter caddyfile 2>/dev/null)
  P=$(docker port "$CID" 8443/tcp 2>/dev/null | head -1 | sed 's/.*://')
  get() { curl -sk --max-time 10 "$1" --resolve "$2:$P:127.0.0.1" -D - -o /dev/null "https://$2:$P/" 2>&1; echo "exit=$?"; }
  for _ in $(seq 1 50); do get --http1.1 api.example | grep -q '^HTTP/1.1 200' && break; sleep 0.2; done
  H1=$(get --http1.1 api.example); H2=$(get --http2 api.example)
  echo "$H1" | grep -qi '^keep-alive: timeout=120' && [ "$(echo "$H1" | grep -ci '^keep-alive:')" = 1 ] \
    && pass "HTTP/1.1 through Caddy: exactly one Keep-Alive, Caddy's timeout=120 (the upstream's own was dropped)" || fail "HTTP/1.1: $(echo "$H1" | tr -d '\r' | grep -iE '^(HTTP|keep-alive|exit)' | tr '\n' ' ')"
  echo "$H2" | grep -q '^HTTP/2 200' && ! echo "$H2" | grep -qi '^keep-alive' && echo "$H2" | grep -q 'exit=0' \
    && pass "HTTP/2 through Caddy: 200 with no keep-alive header, curl/nghttp2 accepts it" || fail "HTTP/2: $(echo "$H2" | tr -d '\r' | grep -iE '^(HTTP|keep-alive|exit)' | tr '\n' ' ')"
  # Negative control: why the matcher is there. Unscoped, Caddy sends it on h2 and the client resets.
  RAW=$(curl -sk --max-time 10 --http2 --resolve "raw.example:$P:127.0.0.1" -o /dev/null -v "https://raw.example:$P/" 2>&1)
  echo "$RAW" | grep -qiE 'PROTOCOL_ERROR|Invalid HTTP header field' && pass "control: the same header WITHOUT the matcher reaches HTTP/2 and nghttp2 kills the connection (PROTOCOL_ERROR)" \
    || fail "control: an unscoped Keep-Alive on h2 did not break the client — the matcher test proves nothing: $(echo "$RAW" | grep -iE 'keep-alive|error' | head -2)"
fi

EXPECTED_PASSES=$((13 + LIVE * 4))
[ "$FAIL" -eq 0 ] && [ "$PASS" -ne "$EXPECTED_PASSES" ] && { echo "  INCOMPLETE $PASS of $EXPECTED_PASSES"; exit 1; }
printf '\n  the API keep-alive hint installer: %s passed, %s failed\n' "$PASS" "$FAIL"; [ "$FAIL" -eq 0 ]
