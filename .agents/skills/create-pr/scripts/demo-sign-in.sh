#!/usr/bin/env bash
# Sign an agent-browser session in to a local Platinum web app before recording a demo, so the
# video never shows the sign-in form or a password.
#
#   .agents/skills/create-pr/scripts/demo-sign-in.sh http://localhost:3000 "$SESSION"
#
# The account lives in output/pr/.demo-account (gitignored, 0600): line 1 the email, line 2 the
# password. Without that file the script signs up pr-demo-<epoch>@$PT_DEMO_DOMAIN (default
# example.test) with a random password and writes the file. PT_DEMO_ACCOUNT points at another
# account file. The password reaches curl through a file, never through a command argument.
#
# The web app must answer /api/auth on its own origin with a cookie the browser keeps: run it
# with `bun run dev:remote` in apps/web (a deployed API through the cookie relay) or against a
# local API.
set -euo pipefail

ORIGIN="${1:?usage: demo-sign-in.sh <web origin> <agent-browser session>}"
SESSION="${2:?usage: demo-sign-in.sh <web origin> <agent-browser session>}"
OUT="${PT_DEMO_DIR:-$PWD/output/pr}"
ACCOUNT="${PT_DEMO_ACCOUNT:-$OUT/.demo-account}"
mkdir -p "$OUT"
umask 077
JAR="$(mktemp)"; BODY="$(mktemp)"
trap 'rm -f "$JAR" "$BODY"' EXIT

path=sign-in/email
if [ ! -s "$ACCOUNT" ]; then
  email="pr-demo-$(date +%s)@${PT_DEMO_DOMAIN:-example.test}"
  pw="$(head -c 48 /dev/urandom | base64 | tr -dc A-Za-z0-9 | head -c 24)"
  printf '%s\n%s\n' "$email" "$pw" > "$ACCOUNT"
  unset pw
  path=sign-up/email
fi

# {email, password[, name]} built from the file on stdin: no secret in argv.
jq -Rn --arg path "$path" '[inputs] as $l
  | {email: $l[0], password: $l[1]}
  + (if $path == "sign-up/email" then {name: "PR Demo"} else {} end)' < "$ACCOUNT" > "$BODY"

code=$(curl -s -o /dev/null -w '%{http_code}' -c "$JAR" -X POST "$ORIGIN/api/auth/$path" \
  -H 'content-type: application/json' -H "origin: $ORIGIN" --data-binary "@$BODY")
if [ "$code" != 200 ]; then
  echo "demo-sign-in: POST /api/auth/$path answered $code" >&2
  [ "$path" = sign-up/email ] && rm -f "$ACCOUNT"
  exit 1
fi

me=$(curl -s -o /dev/null -w '%{http_code}' -b "$JAR" "$ORIGIN/v1/auth/me")
if [ "$me" != 200 ]; then
  echo "demo-sign-in: signed in, but /v1/auth/me answered $me: the cookie does not reach this origin (use dev:remote)" >&2
  exit 1
fi

# The browser signs itself in. Chrome refuses a __Secure- cookie injected over CDP, so the session
# cookie has to come from a real response to the page. A one-shot server on 127.0.0.1 hands the page
# the sign-in body once; the page posts it to /api/auth/sign-in/email. The password is never in argv
# and never on screen.
jq -Rn '[inputs] as $l | {email: $l[0], password: $l[1]}' < "$ACCOUNT" > "$BODY"
PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
python3 - "$BODY" "$PORT" "$ORIGIN" <<'PY' &
import http.server, sys
body, port, origin = open(sys.argv[1], 'rb').read(), int(sys.argv[2]), sys.argv[3]
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header('access-control-allow-origin', origin)
        self.send_header('content-type', 'application/json')
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a): pass
srv = http.server.HTTPServer(('127.0.0.1', port), H)
srv.timeout = 30
srv.handle_request()
PY
SERVER=$!
sleep 0.3

ab() { agent-browser --session "$SESSION" "$@"; }
ab open "$ORIGIN/dashboard#login" > /dev/null
status=$(ab --json eval "(async () => {
  const body = await (await fetch('http://127.0.0.1:$PORT/')).text();
  const r = await fetch('/api/auth/sign-in/email', { method: 'POST', credentials: 'include',
    headers: { 'content-type': 'application/json' }, body });
  return (await fetch('/v1/auth/me', { credentials: 'include' })).status + ':' + r.status;
})()" | jq -r '.data.result // "eval failed"')
wait "$SERVER" 2> /dev/null || true
if [ "${status%%:*}" != 200 ]; then
  echo "demo-sign-in: the browser did not keep a session (me:sign-in = $status)" >&2
  exit 1
fi
echo "signed in as $(head -1 "$ACCOUNT")"
