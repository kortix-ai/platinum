#!/usr/bin/env bash
# THE ORIGIN THE SECRET PROOF NEEDS, ON ANY HOST.
#
# secrets-live-e2e.sh proves injection by reading the ORIGIN's own log: a
# response cannot prove it, because response hygiene deliberately strips
# protected values before the guest sees them. That origin used to exist by
# hand on one production box, which is why the proof could not run anywhere
# else — including a new region, where "do credentials actually work here?" is
# exactly the question.
#
# So the fixture installs itself, on whichever host the caller names, and
# removes itself afterwards:
#
#   verify/origin-fixture.sh install <ssh-target>
#   verify/origin-fixture.sh remove  <ssh-target>
#
# What it is: an HTTPS listener on the host's own address serving one route and
# appending every request header to a log. The guest reaches it by an /etc/hosts
# line, and the egress proxy — which terminates TLS on the way out — must trust
# its certificate, so the certificate is added to the HOST's trust store for the
# duration and taken out again on removal. That is the part worth being careful
# about, and the reason remove is not optional: a test certificate left in a
# host's trust store is a standing trust decision nobody made deliberately.
set -euo pipefail

ACTION=${1:?usage: origin-fixture.sh install|remove <ssh-target>}
TARGET=${2:?usage: origin-fixture.sh install|remove <ssh-target>}
ORIGIN=${PT_ORIGIN_NAME:-e2e-origin.pt-test}
DIR=/tmp/pt-e2e-origin
CA_NAME=pt-e2e-origin

remote() { ssh -o BatchMode=yes "$TARGET" "$@"; }

case "$ACTION" in
install)
  remote "sudo bash -s" <<REMOTE
set -euo pipefail
mkdir -p "$DIR"
cd "$DIR"
if [ ! -f origin.pem ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 \
    -keyout origin.key -out origin.crt \
    -subj "/CN=$ORIGIN" -addext "subjectAltName=DNS:$ORIGIN" >/dev/null 2>&1
  cat origin.key origin.crt > origin.pem
fi
: > received.log
chmod 666 received.log
install -m 0644 origin.crt /usr/local/share/ca-certificates/${CA_NAME}.crt
update-ca-certificates >/dev/null 2>&1 || true
# The HOST has to resolve the name too. The egress proxy does its own lookup on
# the way out — it does not take the guest's /etc/hosts on trust — so without
# this the request dies as "resolve e2e-origin.pt-test", which reads exactly
# like a blocked destination.
HOST_ADDR=\$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -1)
sed -i "/[[:space:]]${ORIGIN}\$/d" /etc/hosts
printf '%s %s\n' "\${HOST_ADDR:-127.0.0.1}" "$ORIGIN" >> /etc/hosts
cat > server.py <<'PY'
import http.server, ssl, sys
LOG = "/tmp/pt-e2e-origin/received.log"
class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def do_GET(self):
        with open(LOG, "a") as f:
            f.write(f"{self.command} {self.path}\n")
            for k, v in self.headers.items():
                f.write(f"{k}: {v}\n")
            f.write("--\n")
        body = b"origin-ok\n"
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a): pass
srv = http.server.HTTPServer(("0.0.0.0", 443), H)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain("/tmp/pt-e2e-origin/origin.pem")
srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
srv.serve_forever()
PY
pkill -f "$DIR/server.py" 2>/dev/null || true
setsid python3 "$DIR/server.py" >"$DIR/server.log" 2>&1 &
sleep 1
pgrep -f "$DIR/server.py" >/dev/null || { echo "origin did not start"; cat "$DIR/server.log"; exit 1; }
echo "origin listening on :443 as $ORIGIN"
# THE EGRESS PROXY CACHES THE SYSTEM ROOT POOL AT STARTUP. A certificate added
# after the host agent started is not trusted by it, and the only symptom is
# upstream-tls-fail on every request to this origin — which reads like a broken
# policy, not a stale process. Restart when asked; otherwise say so plainly.
if [ "\${PT_ORIGIN_RESTART_AGENT:-}" = "1" ]; then
  systemctl restart platinum-host-agent
  sleep 10
  echo "host agent restarted so it trusts the fixture certificate"
else
  started=\$(systemctl show -p ActiveEnterTimestampMonotonic --value platinum-host-agent 2>/dev/null || echo 0)
  if [ "\${started:-0}" != "0" ]; then
    echo "NOTE: platinum-host-agent is already running and caches the trust store at startup."
    echo "      If requests to $ORIGIN fail with upstream-tls-fail, restart it:"
    echo "        ssh <host> sudo systemctl restart platinum-host-agent"
    echo "      or re-run this with PT_ORIGIN_RESTART_AGENT=1."
  fi
fi
REMOTE
  ;;
remove)
  remote "sudo bash -s" <<REMOTE
set -uo pipefail
pkill -f "$DIR/server.py" 2>/dev/null || true
rm -f /usr/local/share/ca-certificates/${CA_NAME}.crt
update-ca-certificates --fresh >/dev/null 2>&1 || true
sed -i "/[[:space:]]${ORIGIN}\$/d" /etc/hosts
rm -rf "$DIR"
echo "origin removed and its certificate taken back out of the host trust store"
REMOTE
  ;;
*)
  echo "usage: origin-fixture.sh install|remove <ssh-target>" >&2; exit 2 ;;
esac
