#!/usr/bin/env bash
# Shared helpers for the Volumes failure/recovery matrix.
#
# Nothing here prints a credential. The token is read from a file into a variable
# that is only ever passed to curl through an -H argument built at call time.

UVFAIL_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UVFAIL_BENCH="$(cd "$UVFAIL_ROOT/.." && pwd)"

# shellcheck source=../lib/safety.sh
source "$UVFAIL_BENCH/lib/safety.sh"

UVFAIL_API="${UVFAIL_API:-http://localhost:3082}"
UVFAIL_TOKEN_FILE="${UVFAIL_TOKEN_FILE:-/tmp/uv-key}"
UVFAIL_TEMPLATE="${UVFAIL_TEMPLATE:-uv-base}"
# allen-metal by default: it carries the fewest foreign sandboxes, and every
# service-restart case in this matrix is aimed at exactly one host.
UVFAIL_FAULT_HOST_ID="${UVFAIL_FAULT_HOST_ID:-host_01M29CPNJSJM87TW9XWARFRX18}"
UVFAIL_FAULT_HOST_SSH="${UVFAIL_FAULT_HOST_SSH:-allen-metal}"
UVFAIL_OTHER_HOST_SSH="${UVFAIL_OTHER_HOST_SSH:-pt-jfs-b}"
UVFAIL_CP_ENV="${UVFAIL_CP_ENV:-/Users/allenabraham999/pt-unified-volumes/verify/localhost-env}"

# Host root filesystem floor. A compute host root disk is shared with other
# people's sandboxes; this matrix aborts rather than approach it.
UVFAIL_HOST_MIN_FREE_GIB="${UVFAIL_HOST_MIN_FREE_GIB:-50}"

uvfail_prefix() { printf 'uvfail-%s' "$1"; }

# Ownership gate: teardown calls nothing else.
uvfail_owns() {
  local name="${1:-}" runid="${2:-}"
  [ -n "$name" ] || return 1
  case "$name" in
    "uvfail-$runid"-*) return 0 ;;
    *) return 1 ;;
  esac
}

# --- HTTP --------------------------------------------------------------------

uvfail_token() { cat "$UVFAIL_TOKEN_FILE"; }

# api <METHOD> <PATH> [curl args...] -> body on stdout
api() {
  local m="$1" p="$2"; shift 2
  curl -sS -m "${UVFAIL_HTTP_TIMEOUT:-180}" -X "$m" "$UVFAIL_API$p" \
    -H "Authorization: Bearer $(uvfail_token)" -H 'Content-Type: application/json' "$@"
}

# apist <METHOD> <PATH> [curl args...] -> "<code>\n<body>"
apist() {
  local m="$1" p="$2"; shift 2
  local body_file; body_file="$(mktemp)"
  local code
  code="$(curl -sS -m "${UVFAIL_HTTP_TIMEOUT:-180}" -o "$body_file" -w '%{http_code}' -X "$m" "$UVFAIL_API$p" \
    -H "Authorization: Bearer $(uvfail_token)" -H 'Content-Type: application/json' "$@" 2>/dev/null)" || code="000"
  printf '%s\n' "$code"
  cat "$body_file"
  rm -f "$body_file"
}

jget() { /usr/bin/python3 -c 'import sys,json
try: d=json.load(sys.stdin)
except Exception: sys.exit(0)
cur=d
for k in sys.argv[1].split("."):
    if k=="": continue
    if isinstance(cur,list):
        try: cur=cur[int(k)]
        except Exception: cur=None
    elif isinstance(cur,dict): cur=cur.get(k)
    else: cur=None
    if cur is None: break
print("" if cur is None else (cur if isinstance(cur,str) else json.dumps(cur)))' "$1"; }

# --- guest exec --------------------------------------------------------------

# gexec <sandbox_id> <shell command> [timeout_ms] -> prints stdout+stderr of the guest
gexec() {
  local sb="$1" cmd="$2" tmo="${3:-60000}"
  local payload; payload="$(/usr/bin/python3 -c 'import json,sys;print(json.dumps({"cmd":sys.argv[1],"timeout_ms":int(sys.argv[2])}))' "$cmd" "$tmo")"
  api POST "/v1/sandboxes/$sb/exec" -d "$payload"
}

# gfile <sandbox_id> <local script file> [timeout_ms] -> raw /exec JSON.
# A multi-line script travels as a file so no shell on the way has to be
# quoted through twice; gfilep returns just the guest's own output.
gfile() {
  local sb="$1" f="$2" tmo="${3:-60000}" payload
  payload="$(/usr/bin/python3 -c 'import json,sys;print(json.dumps({"cmd":open(sys.argv[1]).read(),"timeout_ms":int(sys.argv[2])}))' "$f" "$tmo")"
  api POST "/v1/sandboxes/$sb/exec" -d "$payload"
}
gfilep() {
  gfile "$@" | /usr/bin/python3 -c 'import sys,json
try: d=json.load(sys.stdin)
except Exception: print(""); raise SystemExit(0)
r=d.get("result") or {}
sys.stdout.write((r.get("stdout") or "")+(r.get("stderr") or ""))'
}

# gout <sandbox_id> <cmd> [timeout_ms] -> just the guest's stdout (trimmed)
gout() {
  gexec "$@" | /usr/bin/python3 -c 'import sys,json
try: d=json.load(sys.stdin)
except Exception: print(""); raise SystemExit(0)
r=d.get("result") or {}
sys.stdout.write((r.get("stdout") or "")+(r.get("stderr") or ""))'
}

# --- waiting -----------------------------------------------------------------

wait_volume_state() {
  local vol="$1" want="$2" secs="${3:-120}" i st
  for i in $(seq 1 "$secs"); do
    st="$(api GET "/v1/volumes/$vol" | jget state)"
    [ "$st" = "$want" ] && { printf '%s' "$st"; return 0; }
    sleep 1
  done
  printf '%s' "$st"; return 1
}

wait_sandbox_state() {
  local sb="$1" want="$2" secs="${3:-180}" i st
  for i in $(seq 1 "$secs"); do
    st="$(api GET "/v1/sandboxes/$sb" | jget state)"
    [ "$st" = "$want" ] && { printf '%s' "$st"; return 0; }
    sleep 1
  done
  printf '%s' "$st"; return 1
}

# wait_volume_quiesced <vol> <secs> -> "<state>/<attachment_count>"
# `state` alone is not enough: an abruptly killed VM leaves a volume reading
# available with a live attachment still counted, and an attach issued on that
# reading fails. Wait for both to agree.
wait_volume_quiesced() {
  local vol="$1" secs="${2:-120}" i row st ac
  for i in $(seq 1 "$secs"); do
    row="$(api GET "/v1/volumes/$vol")"
    st="$(printf '%s' "$row" | jget state)"; ac="$(printf '%s' "$row" | jget attachment_count)"
    [ "$st" = available ] && [ "$ac" = 0 ] && { printf '%s/%s' "$st" "$ac"; return 0; }
    sleep 1
  done
  printf '%s/%s' "$st" "$ac"; return 1
}

# wait_attachment <vol> <sandbox> <mount_path> <state> <secs>
wait_attachment() {
  local vol="$1" sb="$2" mp="$3" want="$4" secs="${5:-120}" i st
  for i in $(seq 1 "$secs"); do
    st="$(api GET "/v1/volumes/$vol/attachments" | /usr/bin/python3 -c 'import sys,json
rows=json.load(sys.stdin)
for r in rows:
  if r.get("sandbox_id")==sys.argv[1] and r.get("mount_path")==sys.argv[2]:
    print(r.get("state","")); break
else: print("")' "$sb" "$mp")"
    [ "$st" = "$want" ] && { printf '%s' "$st"; return 0; }
    sleep 1
  done
  printf '%s' "$st"; return 1
}

# host_ssh <host_id> -> the ssh alias for that host, or empty.
# Restarting a service on a host that is NOT the one under test would be a
# blast-radius mistake, so a case that cannot resolve its host skips instead.
UVFAIL_HOST_MAP="${UVFAIL_HOST_MAP:-host_01M29CPNJSJM87TW9XWARFRX18=allen-metal,host_01M29CNQSN8H17FSG8H0S2857Q=pt-jfs-b}"
host_ssh() {
  local want="${1:-}"
  [ -n "$want" ] || return 0
  printf '%s\n' "$UVFAIL_HOST_MAP" | tr ',' '\n' | while IFS='=' read -r hid alias; do
    [ "$hid" = "$want" ] && { printf '%s' "$alias"; break; }
  done
}

# host_sandboxes <host_id> -> "id:state,id:state" for every sandbox the control
# plane places on that host. Compared before and after a fault so a restart that
# disturbed someone else's sandbox cannot pass unnoticed.
host_sandboxes() {
  api GET /v1/sandboxes | /usr/bin/python3 -c '
import sys, json
rows = [s for s in json.load(sys.stdin) if s.get("hostId") == sys.argv[1]]
rows.sort(key=lambda r: r["id"])
print(",".join("%s:%s" % (s["id"], s["state"]) for s in rows))' "$1"
}

cp_healthy() { curl -fsS -m 5 "$UVFAIL_API/health" >/dev/null 2>&1; }

wait_cp() { local i; for i in $(seq 1 "${1:-60}"); do cp_healthy && return 0; sleep 1; done; return 1; }
