#!/usr/bin/env bash
# infra/caddy/install-custom-domains.sh against Caddyfiles shaped like a control
# plane's: what it changes, what it refuses, that --check changes nothing, and
# that a failure leaves no trace. And that no deploy runs it: an operator does.
# With docker, also a real Caddy running the result: a customer's name gets a
# certificate only when the API says so, and the API's own site stays its own.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd); T=$(mktemp -d); I="$HERE/caddy/install-custom-domains.sh"
CID=""; STUB=""; trap '[ -n "$CID" ] && docker rm -f "$CID" >/dev/null 2>&1; [ -n "$STUB" ] && kill "$STUB" 2>/dev/null; rm -rf "$T" 2>/dev/null' EXIT
PASS=0; FAIL=0; pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }; fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }

# Try a command until it succeeds, for that many seconds of wall time: a loaded machine is slow, not wrong.
within() { local by=$((SECONDS+$1)); shift; until "$@"; do [ "$SECONDS" -lt "$by" ] || return 1; sleep 0.2; done; }

# The API: yes for one customer's name, no for the rest; any other path says what it was sent.
cat > "$T/api.py" <<'PY'
import http.server, sys, urllib.parse
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        u = urllib.parse.urlsplit(self.path); q = urllib.parse.parse_qs(u.query).get("domain", [""])[0]
        if u.path == "/internal/edge/tls-ask":
            code, body = (200, "ok") if q == "shop.example" else (403, "no")
            with open(sys.argv[1], "a") as f: f.write(f"{q} {code}\n")
        elif u.path == "/": code, body = 200, f"host={self.headers['Host']} site={self.headers['X-Pt-Custom-Site']} hint={self.headers['X-Pt-Route']}"
        else: code, body = 404, ""
        self.send_response(code); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body.encode())
    def log_message(self, *a): pass
s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); print(s.server_port, flush=True); s.serve_forever()
PY
python3 "$T/api.py" "$T/asked" > "$T/port" 2> "$T/api.log" & STUB=$!
stub_answers() { [ -s "$T/port" ] && [ "$(curl -s --noproxy '*' -o /dev/null -w '%{http_code}' -m 5 "http://127.0.0.1:$(cat "$T/port")/internal/edge/tls-ask?domain=probe.invalid")" = 403 ]; }
within 60 stub_answers || { fail "the stand-in API did not start in 60 s, so nothing was tested: $(cat "$T/api.log")"; exit 1; }
export PT_CP_API="http://127.0.0.1:$(cat "$T/port")" PT_DOMAIN_NODES=1 NO_RELOAD=1 CADDY=true
ASK="$PT_CP_API/internal/edge/tls-ask"

main() { # main [extra global line] — a control plane's Caddyfile
  rm -rf "$T/conf.d"
  { printf '# api.example → Bun\n\n{\n\tauto_https disable_redirects\n%s}\n' "${1:+	$1
}"; printf 'api.example {\n\trespond "api"\n}\n'; } > "$T/Caddyfile"; cp "$T/Caddyfile" "$T/before"
}
run() { OUT=$(bash "$I" "$@" "$T/Caddyfile" "$T/conf.d" 2>&1); RC=$?; }
state() { (cd "$T" && ls -A . conf.d 2>/dev/null | grep -v '^headers$'; cat Caddyfile conf.d/* 2>/dev/null) | cksum; }
untouched() { cmp -s "$T/before" "$T/Caddyfile" && [ ! -e "$T/conf.d/custom-domains.caddy" ]; }

main; run
[ $RC -eq 0 ] && grep -q "ask $ASK" "$T/Caddyfile" && grep -q '^https:// {' "$T/conf.d/custom-domains.caddy" && [ "$(grep -c '^import ' "$T/Caddyfile")" = 1 ] \
  && pass "a single node gets the ask, the site and the import" || fail "install: exit $RC $OUT"
[ "$(grep -v -e on_demand_tls -e "ask $ASK" -e '^import' -e '^$' "$T/Caddyfile" | grep -vxF '	}')" = "$(grep -v '^$' "$T/before")" ] && pass "every line the file had is still there, in order" || fail "the main file lost lines: $(diff "$T/before" "$T/Caddyfile")"
cp "$T/Caddyfile" "$T/one"; cp "$T/conf.d/custom-domains.caddy" "$T/site1"; run
[ $RC -eq 0 ] && echo "$OUT" | grep -q 'nothing to do' && cmp -s "$T/one" "$T/Caddyfile" && cmp -s "$T/site1" "$T/conf.d/custom-domains.caddy" && pass "a second run changes nothing" || fail "second run: exit $RC $OUT"

KEPT=$(ls "$T"/Caddyfile.before-custom-domains.* 2>/dev/null | head -1)
[ -n "$KEPT" ] && cmp -s "$KEPT" "$T/before" && pass "the file as it was is kept, for the undo it prints" || fail "backup: $KEPT"
rm -f "$T"/Caddyfile.before-*

# --check: everything but the change.
main; W=$(state); run --check
[ $RC -eq 0 ] && [ "$(state)" = "$W" ] && echo "$OUT" | grep -q "ask $ASK" && echo "$OUT" | grep -q 'https:// {' && pass "--check shows what it would do and changes nothing" || fail "check: exit $RC $OUT"
main; W=$(state); CADDY=false run --check
[ $RC -eq 1 ] && [ "$(state)" = "$W" ] && echo "$OUT" | grep -q 'does NOT accept' && pass "--check says when Caddy would not take it, and changes nothing" || fail "check, invalid: exit $RC $OUT"
main; W=$(state); PT_DOMAIN_NODES=2 run --check
[ $RC -eq 3 ] && [ "$(state)" = "$W" ] && pass "--check refuses what the install would refuse" || fail "check, two nodes: exit $RC $OUT"
[ -z "$(grep -rlE 'install-custom-domains|custom-domains\.caddy' "$HERE/../.github" "$HERE"/*.sh "$HERE/scripts" "$HERE/systemd" "$HERE/caddy/install-sbx-edge.sh" 2>/dev/null)" ] && pass "no deploy, workflow or unit runs it" || fail "something runs the installer by itself"

# The sites that were there must not pass the marker on: a block, a matcher, one line, somebody else's.
main; cat >> "$T/Caddyfile" <<C
one.example {
	reverse_proxy ${PT_CP_API#http://}
}
two.example {
	reverse_proxy /v1/* ${PT_CP_API#http://} {
		header_up Host {host}
	}
	reverse_proxy 10.0.0.9:80
}
C
run; N=$(grep -c 'header_up -X-Pt-Custom-Site' "$T/Caddyfile"); cp "$T/Caddyfile" "$T/one"; run
[ "$N" = 2 ] && [ "$(sed -n '/^one.example/,/^}/p' "$T/Caddyfile" | tr -d '\t\n')" = "one.example {reverse_proxy ${PT_CP_API#http://} {header_up -X-Pt-Custom-Site}}" ] && grep -q 'reverse_proxy 10.0.0.9:80$' "$T/Caddyfile" && grep -q 'header_up Host {host}' "$T/Caddyfile" && cmp -s "$T/one" "$T/Caddyfile" \
  && pass "every site that proxies to the API drops the marker, once, and no other is touched" || fail "strip: $N $(cat "$T/Caddyfile")"
rm -f "$T"/Caddyfile.before-*

# What install-sbx-edge.sh leaves where previews are on demand.
OLD="on_demand_tls {
		ask $PT_CP_API/internal/tls-ask
	}"
main "$OLD"; mkdir -p "$T/conf.d"; echo '*.sbx.example { respond "preview" }' > "$T/conf.d/sbx.caddy"; cp "$T/conf.d/sbx.caddy" "$T/sbx"; run
[ $RC -eq 0 ] && [ "$(grep -c 'ask ' "$T/Caddyfile")" = 1 ] && grep -q "ask $ASK" "$T/Caddyfile" && cmp -s "$T/sbx" "$T/conf.d/sbx.caddy" && pass "the previews' ask is replaced by the one for both, and their site is left alone" || fail "migration: exit $RC $OUT $(cat "$T/Caddyfile")"
main "on_demand_tls {
		ask https://ask.example/mine
	}"; run
[ $RC -eq 3 ] && untouched && echo "$OUT" | grep -q 'https://ask.example/mine' && pass "an ask somebody else wrote is refused, not replaced" || fail "foreign ask: exit $RC $OUT"
printf 'api.example {\n\trespond "api"\n}\n' > "$T/Caddyfile"; rm -rf "$T/conf.d"; run
[ $RC -eq 0 ] && [ "$(head -1 "$T/Caddyfile")" = '{' ] && grep -q "ask $ASK" "$T/Caddyfile" && pass "a file with no global block gets one, first" || fail "no global block: exit $RC $OUT"

# More than one control plane.
main; PT_DOMAIN_NODES=2 run
[ $RC -eq 3 ] && untouched && echo "$OUT" | grep -q '2 nodes answer' && echo "$OUT" | grep -q 'storage' && pass "two nodes without shared storage are refused, and told why" || fail "two nodes: exit $RC $OUT"
main "storage file_system /var/lib/caddy"; PT_DOMAIN_NODES=2 run
[ $RC -eq 3 ] && untouched && pass "two nodes with storage on disk are refused" || fail "file_system: exit $RC $OUT"
main "# storage shared_kv is not configured yet"; PT_DOMAIN_NODES=2 run
[ $RC -eq 3 ] && untouched && pass "a storage line in a comment does not count" || fail "comment: exit $RC $OUT"
main "storage shared_kv {
		address 10.0.0.2
	}"; PT_DOMAIN_NODES=2 run
[ $RC -eq 0 ] && grep -q "ask $ASK" "$T/Caddyfile" && pass "two nodes that share a storage module are installed" || fail "shared storage: exit $RC $OUT"
main; PT_DOMAIN_NODES= run
[ $RC -eq 3 ] && untouched && pass "not knowing how many nodes there are is refused" || fail "unknown nodes: exit $RC $OUT"

# An API from before the ask, and none at all.
main; PT_CP_API="$PT_CP_API/older" run; [ $RC -eq 3 ] && untouched && pass "an API that does not answer the ask yet is refused" || fail "old API: exit $RC $OUT"
main; PT_CP_API=http://127.0.0.1:1 run; [ $RC -eq 3 ] && untouched && pass "an API that is down is refused" || fail "no API: exit $RC $OUT"

# Failures.
main; CADDY=false run
[ $RC -eq 1 ] && untouched && pass "a file that does not validate is restored byte for byte" || fail "invalid: exit $RC $OUT"
mkdir -p "$T/bin"; printf '#!/bin/sh\n[ "$1" = reload ] && exit 1\nexit 0\n' > "$T/bin/systemctl"; chmod +x "$T/bin/systemctl"
main; PATH="$T/bin:$PATH" NO_RELOAD=0 run
[ $RC -eq 1 ] && untouched && pass "a reload that fails is restored byte for byte" || fail "reload: exit $RC $OUT"

# An upgrade: a site from an earlier version is there. Its undo brings that one back.
older() { main; mkdir -p "$T/conf.d"; printf '# an earlier version\nhttps:// {\n\trespond "earlier"\n}\n' > "$T/conf.d/custom-domains.caddy"; cp "$T/conf.d/custom-domains.caddy" "$T/oldsite"; }
as_before() { cmp -s "$T/before" "$T/Caddyfile" && cmp -s "$T/oldsite" "$T/conf.d/custom-domains.caddy"; }
no_backups() { [ -z "$(ls "$T"/Caddyfile.before-* "$T"/conf.d/*.before-* 2>/dev/null)" ]; }
undo() { echo "$OUT" | sed -n 's/^  To undo: \(.*\) && systemctl reload caddy$/\1/p' > "$T/undo"; [ -s "$T/undo" ] && bash -e "$T/undo"; }
older; run
[ $RC -eq 0 ] && ! as_before && undo && as_before && pass "the undo it prints after an upgrade brings back both files as they were" || fail "undo, upgrade: exit $RC $OUT"
rm -f "$T"/Caddyfile.before-*
main; run
[ $RC -eq 0 ] && undo && untouched && pass "the undo it prints after a first install removes the site" || fail "undo, first install: exit $RC $OUT"
rm -f "$T"/Caddyfile.before-*
older; CADDY=false run
[ $RC -eq 1 ] && as_before && no_backups && pass "an upgrade that does not validate leaves the earlier site, and no backups" || fail "upgrade, invalid: exit $RC $OUT"

# A write that fails half way. This cat stops after 40 bytes into the file $FAIL_AT names: once, or every time.
mkdir -p "$T/cat"; cat > "$T/cat/cat" <<S
#!/bin/sh
if [ /dev/stdout -ef "\$FAIL_AT" ] && { [ "\$FAIL" = always ] || [ ! -e "$T/failed" ]; }; then : > "$T/failed"; $(command -v cat) "\$@" | head -c 40; exit 1; fi
exec $(command -v cat) "\$@"
S
chmod +x "$T/cat/cat"
torn() { rm -f "$T/failed"; PATH="$T/cat:$PATH" FAIL_AT="$T/$1" FAIL=$2 run; [ -e "$T/failed" ]; }
for at in Caddyfile conf.d/custom-domains.caddy; do
  older; torn $at once && [ $RC -eq 1 ] && as_before && no_backups && echo "$OUT" | grep -q 'restored, nothing changed' \
    && pass "a write that fails half way into $at puts both files back" || fail "torn $at: exit $RC $OUT"
done
main; torn conf.d/custom-domains.caddy once; [ -e "$T/failed" ] && [ $RC -eq 1 ] && untouched && no_backups && pass "and on a first install leaves no site" || fail "torn, first install: exit $RC $OUT"
older; torn conf.d/custom-domains.caddy always; echo "$OUT" | sed -n 's/^  \(cp .*\)/\1/p' > "$T/undo"
[ $RC -eq 1 ] && echo "$OUT" | grep -q 'COULD NOT RESTORE' && [ -s "$T/undo" ] && bash -e "$T/undo" && as_before && pass "when it cannot put them back it says so, and how, from backups it leaves" || fail "torn for good: exit $RC $OUT"
rm -f "$T"/Caddyfile.before-*
# Stopped from outside while Caddy judges the result.
printf '#!/bin/sh\nkill -TERM $PPID\nexec sleep 1\n' > "$T/bin/stop"; chmod +x "$T/bin/stop"
older; OUT=$(CADDY="exec $T/bin/stop" bash "$I" "$T/Caddyfile" "$T/conf.d" 2>&1); RC=$?
[ $RC -ne 0 ] && as_before && no_backups && pass "stopped half way, it puts both files back (exit $RC)" || fail "stopped: exit $RC $OUT"

rm "$T/Caddyfile"; run; [ $RC -eq 2 ] && pass "no Caddyfile: says so" || fail "no file: exit $RC $OUT"

EXPECTED_PASSES=30
if ! docker image inspect caddy:2 >/dev/null 2>&1 && ! docker pull -q caddy:2 >/dev/null 2>&1; then echo "  SKIP live claims: no docker caddy:2"
else
  EXPECTED_PASSES=39
  export CADDY="docker run --rm -v $T:$T caddy:2 caddy"
  main "local_certs
	admin off
	http_port 18081
	https_port 18444"; run
  [ $RC -eq 0 ] && pass "a real Caddy validates the result" || fail "validate: exit $RC $OUT"
  main "local_certs
	http_port 18081
	https_port 18444"; mkdir -p "$T/conf.d"; printf '*.sbx.example {\n\trespond "preview"\n}\n' > "$T/conf.d/sbx.caddy"; W=$(state); run --check
  [ $RC -eq 0 ] && [ "$(state)" = "$W" ] && pass "--check has a real Caddy judge the result, the other sites included" || fail "check, real: exit $RC $OUT"
  printf '*.sbx.example {\n\tno_such_directive\n}\n' > "$T/conf.d/sbx.caddy"; W=$(state); run --check
  [ $RC -eq 1 ] && [ "$(state)" = "$W" ] && echo "$OUT" | grep -q no_such_directive && pass "--check shows what a real Caddy objects to" || fail "check, real invalid: exit $RC $OUT"
  main "local_certs
	admin off
	http_port 18081
	https_port 18444"
  printf '\nhttps:// {\n\trespond "mine"\n}\n' >> "$T/before"; cp "$T/before" "$T/Caddyfile"; rm -rf "$T/conf.d"; run
  [ $RC -eq 1 ] && untouched && pass "a file with a catch-all of its own is restored: Caddy refuses two" || fail "own catch-all: exit $RC $OUT"
  # Ports of its own: another run may be on this machine.
  read -r HTTP HTTPS < <(python3 -c 'import socket; a, b = socket.socket(), socket.socket(); a.bind(("127.0.0.1", 0)); b.bind(("127.0.0.1", 0)); print(a.getsockname()[1], b.getsockname()[1])')
  main "local_certs
	admin off
	http_port $HTTP
	https_port $HTTPS"; printf 'old.example {\n\treverse_proxy %s\n}\n' "${PT_CP_API#http://}" >> "$T/Caddyfile"; run
  # get <name>: BODY, CODE (000: no HTTP answer), the headers in $T/headers, and curl's own exit code as the result.
  get() { rm -f "$T/headers"; BODY=$(curl -sk --noproxy '*' -m 30 --resolve "$1:$HTTPS:127.0.0.1" -H 'X-Pt-Route: forged' -H 'X-Pt-Custom-Site: forged' "https://$1:$HTTPS/" -D "$T/headers" -w '\n%{http_code}' 2>"$T/curl.log"); local rc=$?; CODE=${BODY##*$'\n'}; BODY=${BODY%$'\n'*}; return $rc; }
  saw() { echo "HTTP $CODE, body '$BODY'; Caddy says:"; docker logs "$CID" 2>&1 | tail -15; }
  # Both sites that name their host: Caddy gets each its certificate on its own, after it listens.
  up() { get old.example && [ "$CODE" = 200 ] && get api.example && [ "$CODE $BODY" = "200 api" ]; }
  gone() { [ "$(docker inspect -f '{{.State.Running}}' "$CID" 2>&1)" != true ]; }
  up_or_gone() { up || gone; }
  customer() { get shop.example && [ "$CODE $BODY" = "200 host=shop.example site=1 hint=None" ]; }
  CID=$(docker run -d --network host -v "$T:$T:ro" caddy:2 caddy run --config "$T/Caddyfile" --adapter caddyfile 2>"$T/docker.log")
  if [ -z "$CID" ]; then fail "docker did not start Caddy, so the live claims were not tested: $(cat "$T/docker.log")"
  elif ! within 90 up_or_gone || ! up; then fail "Caddy was not ready in 90 s, or ended, so the live claims were not tested: $(saw)"
  else
    pass "the API's own site still answers for its name"
    get old.example; RC=$?
    [ $RC -eq 0 ] && [ "$CODE $BODY" = "200 host=old.example:$HTTPS site=None hint=forged" ] && pass "a client's own marker does not get past a site that was there" || fail "forged marker: curl exit $RC, $(saw)"
    customer; RC=$?
    [ $RC -eq 0 ] && pass "a customer's name gets a certificate and reaches the API by its own Host, marked, with a forged hint dropped" || fail "customer: $(saw)"
    # Of an answer that is the customer's: no answer has no HSTS either.
    [ $RC -eq 0 ] && grep -q '^HTTP/' "$T/headers" && ! grep -qi 'strict-transport-security' "$T/headers" && pass "no HSTS is set for the customer" || fail "HSTS, or no customer's answer to look at: $(cat "$T/headers" 2>&1) $(saw)"
    # Refused in the TLS handshake (curl 35) because the API was asked and said no, by a Caddy that serves a customer
    # before and after. Any other failure (7: nothing listens, 28: too slow) proves nothing.
    customer; BEFORE=$?; : > "$T/asked"
    get nobody.example; RC=$?; NOBODY=$CODE; WHAT="curl exit $RC, HTTP $CODE, body '$BODY', the API was asked: $(tr '\n' ',' < "$T/asked")"
    customer; AFTER=$?
    [ $BEFORE -eq 0 ] && [ $AFTER -eq 0 ] && [ $RC -eq 35 ] && [ "$NOBODY" = 000 ] && grep -qx 'nobody.example 403' "$T/asked" && pass "a name the API says no to is refused in the TLS handshake, while a customer's is served" \
      || fail "unknown name: $WHAT; a customer before: $BEFORE, after: $AFTER (0 is served); $(saw)"
  fi
fi
[ "$FAIL" -eq 0 ] && [ "$PASS" -ne "$EXPECTED_PASSES" ] && { echo "  INCOMPLETE $PASS of $EXPECTED_PASSES"; exit 1; }
printf '\n  the custom-domain installer: %s passed, %s failed\n' "$PASS" "$FAIL"; [ "$FAIL" -eq 0 ]
