#!/usr/bin/env bash
# THE API'S KEEP-ALIVE HINT, INSTALLED BY THE DEPLOY. Node's fetch (undici) closes an idle
# keep-alive connection after 4 s unless the response says how long the server keeps it
# (`Keep-Alive: timeout=N`, honoured up to 600 s). Our API answered with no hint, so a Node
# client whose calls were more than 4 s apart opened a new TCP+TLS connection for every call:
# measured 2026-12-11 from Amsterdam to us-east.api.platinum.dev, 78 ms on a reused connection
# and 243-284 ms on a new one. This puts the hint on every HTTP/1.1 response of the control
# plane's API site blocks, below the server's own idle timeout so the server never closes first.
#
# HTTP/1.1 ONLY. Keep-Alive is a connection-specific header, forbidden in HTTP/2 and HTTP/3, and
# Caddy does NOT drop it there: an unscoped `header Keep-Alive ...` reaches an h2 client, and
# curl/nghttp2 (and Node's http2) reset the connection with PROTOCOL_ERROR. The `protocol
# http/1.1` matcher keeps it off h2 and h3 (infra/test/caddy-api-keepalive.test.sh proves both).
#
# Which blocks: every top-level site block of the main Caddyfile whose address names an API host
# (a label `api` or `api-*`, no wildcard): api.platinum.dev, us-east.api.platinum.dev,
# api-dev.platinum.dev, api-staging.platinum.dev. Previews, storage and the IP fallback are left
# alone. The three lines it adds sit right under the block's opening line and are marked, so a
# re-run replaces them (a new value) and PT_API_KEEPALIVE_S=0 removes them.
#
# Idempotent and never breaks the API: nothing changes when the file already carries the hint;
# otherwise the file is backed up, `caddy validate` runs with the caddy service's environment
# before any reload, and a failure restores it byte for byte. The deploy calls it on every CP.
#
# usage: install-api-keepalive.sh [main-caddyfile]
#   PT_API_KEEPALIVE_S  the hint in seconds (default 120; 0 removes the hint). The deploy passes
#                       the lane profile's PT_API_KEEPALIVE_S when /etc/platinum.env has one, so a
#                       profile change rolls it back; a plain revert of this file would not (the
#                       lines stay in the Caddyfile and the installer leaves the box).
#   CADDY=<command>     the caddy binary (tests pass a docker wrapper)
#   NO_RELOAD=1         validate and install, do not reload the service
#   CADDY_ENVFILES      extra env files for validate, where there is no systemd (tests)
set -euo pipefail
MAIN=${1:-/etc/caddy/Caddyfile}
HINT=${PT_API_KEEPALIVE_S:-120}
CADDY=${CADDY:-caddy}
MARK='# pt-keepalive-hint'
MATCHER='@pt_keepalive_h1'

[ -f "$MAIN" ] || { echo "install-api-keepalive: $MAIN does not exist — Caddy is not set up here"; exit 2; }
case "$HINT" in ''|*[!0-9]*) echo "install-api-keepalive: PT_API_KEEPALIVE_S=$HINT is not a whole number of seconds"; exit 2 ;; esac

# THE SERVER MUST OUTLAST THE HINT. A client keeps an idle connection up to the hint; if Caddy
# closed it first, the client's next request could go out on a socket the server just closed
# (a reset, and a non-idempotent call fails). Caddy's default idle timeout is 5 min; a
# `timeouts { idle <d> }` in the file overrides it and must stay above the hint.
secs() { # a Go duration (90s, 5m, 1h30m, 2m30s) in whole seconds; empty when it is not one
  local d=$1 n=0 v u
  [[ $d =~ ^([0-9]+(ms|s|m|h))+$ ]] || return 0
  while [[ $d =~ ^([0-9]+)(ms|s|m|h)(.*)$ ]]; do
    v=${BASH_REMATCH[1]} u=${BASH_REMATCH[2]} d=${BASH_REMATCH[3]}
    case $u in ms) n=$((n + v / 1000)) ;; s) n=$((n + v)) ;; m) n=$((n + v * 60)) ;; h) n=$((n + v * 3600)) ;; esac
  done
  echo "$n"
}
if [ "$HINT" -gt 0 ]; then
  while read -r d; do
    s=$(secs "$d")
    if [ -z "$s" ] || [ "$s" -le "$HINT" ]; then
      echo "install-api-keepalive: REFUSING — the Caddyfile sets an idle timeout of '$d', not above the ${HINT} s hint."
      echo "  Clients would keep connections Caddy has already closed. Raise the idle timeout or lower PT_API_KEEPALIVE_S. Nothing was changed."
      exit 3
    fi
  done < <(sed -E 's/#.*//' "$MAIN" | awk '$1 == "idle" && NF >= 2 { print $2 }')
fi

# The new file: every managed line removed, then the hint added to each API site block.
# Written beside the real file (through a symlink) and moved over it, so a full disk or a
# kill never leaves a half-written Caddyfile for the next reload or restart to load.
DEST=$(readlink -f "$MAIN")
NEW=$(mktemp "$DEST.ka-new.XXXXXX"); BACKUP=$(mktemp "$DEST.ka-old.XXXXXX"); trap 'rm -f "$NEW" "$BACKUP"' EXIT
put() { # replace $DEST with $1's bytes, keeping $DEST's owner and mode
  local tmp; tmp=$(mktemp "$DEST.ka-put.XXXXXX")
  if cat "$1" > "$tmp" && chmod --reference="$DEST" "$tmp" && { chown --reference="$DEST" "$tmp" 2>/dev/null || true; } \
     && mv -f "$tmp" "$DEST"; then return 0; fi
  rm -f "$tmp"; return 1
}
RC=0
awk -v hint="$HINT" -v mark="$MARK" -v matcher="$MATCHER" '
  function api_site(code,   addrs, n, i, a) {
    sub(/\{[[:space:]]*$/, "", code)
    n = split(code, addrs, /[[:space:],]+/)
    for (i = 1; i <= n; i++) {
      a = tolower(addrs[i])
      sub(/^[a-z]+:\/\//, "", a); sub(/:[0-9]+$/, "", a); sub(/\/.*$/, "", a)
      if (a == "" || index(a, "*") || index(a, "{")) continue
      if (a ~ /(^|\.)api(-[a-z0-9-]+)?\.[a-z0-9.-]+$/) return 1
    }
    return 0
  }
  index($0, mark) || index($0, matcher) { next }
  {
    print
    code = $0; sub(/#.*/, "", code)
    if (depth == 0 && hint > 0 && code ~ /\{[[:space:]]*$/ && code !~ /^[[:space:]]*[({]/ && api_site(code)) {
      printf "\t%s for HTTP/1.1 clients: infra/caddy/install-api-keepalive.sh, re-applied by every CP deploy\n", mark
      printf "\t%s protocol http/1.1\n", matcher
      printf "\theader %s Keep-Alive \"timeout=%d\"\n", matcher, hint
      added++
    }
    depth += gsub(/\{/, "{", code) - gsub(/\}/, "}", code)
  }
  END { if (added == 0 && hint > 0) exit 4 }
' "$MAIN" > "$NEW" || RC=$?
if [ "$RC" -eq 4 ]; then
  # Not a success: a file whose API name sits on a line of its own before the `{`, or behind a
  # brace the scan cannot balance, would otherwise report "nothing to do" with no hint served.
  echo "install-api-keepalive: no API site block (an \`api\` or \`api-*\` name on the line that opens the block) in $MAIN — nothing changed"
  exit 4
elif [ "$RC" -ne 0 ]; then echo "install-api-keepalive: could not read $MAIN (awk exit $RC) — nothing changed"; exit 1; fi

if cmp -s "$MAIN" "$NEW"; then
  echo "install-api-keepalive: $MAIN already as wanted (hint ${HINT} s) — nothing to do"; exit 0
fi

caddy_env() { # the caddy SERVICE's environment, as install-sbx-edge.sh reads it; call in a subshell
  set -a
  for f in ${CADDY_ENVFILES:-} $(systemctl show caddy -p EnvironmentFiles --value 2>/dev/null | sed -E 's/ \(ignore_errors=(yes|no)\)//g; s/(^| )-/\1/g'); do
    [ -r "$f" ] && . "$f"
  done
  for kv in $(systemctl show caddy -p Environment --value 2>/dev/null); do export "$kv"; done
  set +a
}
validate() { ( caddy_env; $CADDY validate --config "$MAIN" --adapter caddyfile ); }

cp "$MAIN" "$BACKUP"
put "$NEW" || { echo "install-api-keepalive: could not write $DEST — nothing changed"; exit 1; }
if ! validate >/dev/null 2>&1; then
  echo "install-api-keepalive: the Caddyfile does not validate with the hint — restored $MAIN, nothing changed"
  validate 2>&1 | tail -3 || true
  put "$BACKUP"; exit 1
fi
BLOCKS=$(grep -c "^[[:space:]]*header $MATCHER " "$MAIN" || true)
WHAT="hint ${HINT} s on ${BLOCKS} API site block(s)"; [ "$HINT" -gt 0 ] || WHAT="hint removed"
if [ "${NO_RELOAD:-0}" = "1" ]; then echo "install-api-keepalive: $WHAT (validated; reload skipped)"; exit 0; fi
if systemctl reload caddy; then echo "install-api-keepalive: $WHAT, caddy reloaded"
else echo "install-api-keepalive: caddy reload failed — restored $MAIN"; put "$BACKUP"; systemctl reload caddy || true; exit 1; fi
