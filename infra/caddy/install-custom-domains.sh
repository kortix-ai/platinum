#!/usr/bin/env bash
# CUSTOM DOMAINS FOR APPS: THE TLS SITE. Run by an operator, never by a deploy.
#
# A customer's own hostname (apps/api/src/apps/domains.ts) reaches this control
# plane by DNS alone, so no site block can name it: Caddy needs a catch-all
# `https://` site that gets a certificate at the first handshake, and an ask that
# says for which names. Until this has run, customers can add and verify domains,
# and they have no working HTTPS.
#
# What it changes, and nothing else:
#   1. the main Caddyfile's global on_demand_tls ask becomes
#      /internal/edge/tls-ask, which answers for custom domains AND for sandbox
#      previews. Caddy has one ask for every site, and the one
#      install-sbx-edge.sh writes answers for previews only;
#   2. <conf-dir>/custom-domains.caddy is written: the catch-all site. Every site
#      that names its host is more specific and keeps its certificate and headers;
#   3. `import <conf-dir>/*.caddy` is added to the main file if it is not there;
#   4. the main file's own sites drop X-Pt-Custom-Site from what clients send, in
#      each `reverse_proxy` to this API. The new site sets that header, and the API
#      takes it to mean "a customer's hostname, or nobody's". Forging it wins
#      nothing: the API answers a request that carries it with a custom domain's
#      app or a 404, never as itself, so a client only loses its own request. The
#      preview site (conf.d/sbx.caddy) is left as every deploy writes it: the API
#      does not look at the header on a preview's hostname.
#
# STEPS, on every node that customers' names lead to (see ONE NODE below)
#   1. Deploy a release that has /internal/edge/tls-ask (this checks).
#   2. PT_DOMAIN_NODES=<n> install-custom-domains.sh --check
#      Changes nothing: prints the diff, and whether Caddy accepts the result.
#   3. The same without --check. Keep the backup it names. The reload closes every
#      WebSocket open through this Caddy at once (terminals, browser views,
#      previews, apps); plain requests finish. So does the reload of a rollback.
#   4. Add a domain to an app, verify it, open it. Then open an existing name (the
#      API, a preview): they must be as before.
#
# ROLLBACK
#   Run, as root, the "To undo" line it printed. It puts back both files from the
#   backups beside them (*.before-custom-domains.<time>), and removes the site only
#   where this run added it. After a first install custom domains stop having HTTPS
#   at once; after an upgrade the site that was there before serves again.
#
# ROLLING BACK THE API to a release from before /internal/edge/tls-ask, with this
# installed: the ask gets no yes for any name, so Caddy issues NO new on-demand
# certificate. That includes sandbox previews on a node whose previews are on
# demand (`on_demand` in conf.d/sbx.caddy); previews on a wildcard certificate
# and every named site are not affected. Certificates Caddy already holds are
# served until they expire. So roll this back first, or right after.
#
# ONE NODE, OR SHARED CERTIFICATE STORAGE. Customers point their names at an app's
# own hostname, so what counts is how many nodes answer at that address, not how
# many the installation has: one node per region, each with an address of its own,
# is one. Caddy keeps certificates and ACME challenges in files of its own. Two
# nodes that both answer for a name each order it (against the CA's limits), and a
# challenge the CA sends to the node that did not order fails. So with more than
# one this refuses, unless the main file's global block has a `storage` that all of
# them share and that locks. `storage file_system` is refused too: from here a
# shared mount and a local directory look the same.
#
# PORT 80. The CA can prove a name on 443 alone. Where 80 is closed Caddy may try it
# first, fail, and go on with 443, so some names take a little longer the first time.
# A visitor who types http:// gets no answer there: this redirects nobody.
#
# Idempotent. `caddy validate` runs with the caddy service's environment before
# any reload. A failure of either, of a write, or an interruption before it is done
# puts both files back byte for byte; if even that fails it names the backups.
#
# usage: PT_DOMAIN_NODES=<n> install-custom-domains.sh [--check] [main-caddyfile] [conf-dir]
#   PT_DOMAIN_NODES  how many nodes answer at the address customers point at (required)
#   PT_CP_API        where Caddy reaches the API (default http://127.0.0.1:3000)
#   CADDY=<command>  the caddy binary (tests pass a docker wrapper)
#   NO_RELOAD=1      validate and install, do not reload the service
#   CADDY_ENVFILES   extra env files for validate, where there is no systemd (tests)
# exit: 0 installed or already so (--check: it would install), 1 failed and
#       restored (--check: Caddy would not accept it), 2 no Caddy here, 3 refused
set -euo pipefail
CHECK=0; if [ "${1:-}" = --check ]; then CHECK=1; shift; fi
MAIN=${1:-/etc/caddy/Caddyfile}
CONF=${2:-/etc/caddy/conf.d}
API=${PT_CP_API:-http://127.0.0.1:3000}
CADDY=${CADDY:-caddy}
ASK="$API/internal/edge/tls-ask"
SITE="$CONF/custom-domains.caddy"
me=install-custom-domains
refuse() { echo "$me: REFUSING — $1"; shift; for l in "$@"; do echo "  $l"; done; echo "  Nothing was changed."; exit 3; }

[ -f "$MAIN" ] || { echo "$me: $MAIN does not exist — Caddy is not set up here"; exit 2; }

# The global block's own directives, comments dropped: "<directive> <first argument>",
# and "ask <url>" for the ask inside on_demand_tls.
globals() {
  awk '
    { line = $0; sub(/(^|[[:space:]])#.*/, "", line) }
    line ~ /^[[:space:]]*$/ { next }
    !open { if (line ~ /^[[:space:]]*\{[[:space:]]*$/) { open = 1; depth = 1; next } exit }
    { n = split(line, w); if (depth == 1 || (depth == 2 && inask)) print w[1], (n > 1 ? w[2] : "")
      if (depth == 1) inask = (w[1] == "on_demand_tls")
      depth += gsub(/\{/, "{", line) - gsub(/\}/, "}", line); if (depth <= 0) exit }
  ' "$MAIN"
}
GLOBALS=$(globals)

case "${PT_DOMAIN_NODES:-}" in
  ''|*[!0-9]*|0) refuse "PT_DOMAIN_NODES is not set: how many nodes answer at the address customers point their names at (an app's own hostname)?" \
    "One node keeps its certificates on its own disk; more need shared certificate storage. One node per region, each with its own address, is PT_DOMAIN_NODES=1." ;;
esac
STORAGE=$(printf '%s\n' "$GLOBALS" | awk '$1 == "storage" { print $2; exit }')
if [ "$PT_DOMAIN_NODES" -gt 1 ]; then
  case "$STORAGE" in
    ''|file_system|'{')
      [ ! -f "$SITE" ] || echo "$me: WARNING — $SITE is already serving here, from when one node answered for it"
      refuse "$PT_DOMAIN_NODES nodes answer for customers' names and there is ${STORAGE:+only }${STORAGE:-no} certificate storage they share." \
        "Each node would order its own certificate for every customer domain, and ACME challenges would reach the wrong one." \
        "Give the global block of every node's Caddyfile the same \`storage\` module, one with locking (not file_system), then run this again." \
        "Custom domains can be added and verified meanwhile, but have no working HTTPS." ;;
  esac
fi

ASKS=$(printf '%s\n' "$GLOBALS" | awk '$1 == "ask" { print $2 }')
if printf '%s\n' "$GLOBALS" | grep -q '^on_demand_tls'; then
  case "$ASKS" in
    "$ASK"|"$API/internal/tls-ask"|"$API/internal/apps/tls-ask"|http://localhost:3000/internal/tls-ask) ;;
    *) refuse "$MAIN already asks ${ASKS:-something other than a URL} before on-demand certificates, which this did not write." \
         "Caddy has one ask for every site. Point it at $ASK by hand if that is wanted." ;;
  esac
fi

# The API must know the new ask before Caddy depends on it: an older one would
# refuse every on-demand certificate, previews included.
CODE=$(curl -s -o /dev/null -w '%{http_code}' -m 15 "$ASK?domain=probe.invalid" || true)
[ "$CODE" = 403 ] || refuse "the API here does not answer $ASK yet (HTTP ${CODE:-none}, want 403 for a name that is nobody's)." "Deploy it first."

HAD_SITE=0; if [ -f "$SITE" ]; then HAD_SITE=1; fi
STAMP="before-custom-domains.$(date +%Y%m%d%H%M%S).$$"
KEPT="$MAIN.$STAMP"; KEPT_SITE="$SITE.$STAMP" # not *.caddy: the import does not read it
# "backing-up" and "writing" are the states an exit of any kind must clean up after.
STATE=""; NEW=""; LOG=""; TRY=""
# Every step's own result counts: `set -e` is off inside a condition.
restore() {
  cat "$KEPT" > "$MAIN" && if [ "$HAD_SITE" = 1 ]; then cat "$KEPT_SITE" > "$SITE"; else rm -f "$SITE"; fi &&
    STATE="" && rm -f "$KEPT" "$KEPT_SITE"
}
finish() {
  if [ "$STATE" = writing ]; then
    if restore; then echo "$me: stopped before it was done — restored, nothing changed"
    else
      echo "$me: stopped before it was done, and COULD NOT RESTORE. Do not reload Caddy before this is done by hand:"
      echo "  $(undo)"
    fi
  elif [ "$STATE" = backing-up ]; then rm -f "$KEPT" "$KEPT_SITE"; fi
  rm -rf ${NEW:+"$NEW" "$NEW.strip"} ${LOG:+"$LOG"} ${TRY:+"$TRY"}
}
undo() { if [ "$HAD_SITE" = 1 ]; then echo "cp $KEPT $MAIN && cp $KEPT_SITE $SITE"; else echo "cp $KEPT $MAIN && rm -f $SITE"; fi; }
trap finish EXIT
NEW=$(mktemp); LOG=$(mktemp)

# 1. the ask: swapped for the one that answers for both, or added to the global
#    block, or a global block with it put before the first site (after the
#    comments a Caddyfile opens with, as install-sbx-edge.sh does).
if [ -n "$ASKS" ]; then
  awk -v old="$ASKS" -v new="$ASK" '
    !done && $1 == "ask" && $2 == old { i = index($0, old); $0 = substr($0, 1, i - 1) new substr($0, i + length(old)); done = 1 } { print }' "$MAIN" > "$NEW"
else
  awk -v ask="$ASK" '
    function block() { print "\ton_demand_tls {"; print "\t\task " ask; print "\t}" }
    !done && ($0 ~ /^[[:space:]]*$/ || $0 ~ /^[[:space:]]*#/) { print; next }
    !done && $0 ~ /^[[:space:]]*\{[[:space:]]*(#.*)?$/ { print; block(); done = 1; next }
    !done { print "{"; block(); print "}"; print ""; print; done = 1; next }
    { print }' "$MAIN" > "$NEW"
fi
# 2. the header is the new site's alone to set (see the top): dropped wherever
#    this file proxies to the API, the one-line form given a block for it.
awk -v up="${API#http://}" '
  $1 == "header_up" && $2 == "-X-Pt-Custom-Site" { next }
  $1 == "reverse_proxy" {
    ours = 0; for (i = 2; i <= NF; i++) if ($i == up || $i == "localhost:3000" && up == "127.0.0.1:3000") ours = 1
    if (ours) {
      match($0, /^[[:space:]]*/); pad = substr($0, 1, RLENGTH); block = ($NF == "{")
      if (block) print; else print $0 " {"
      print pad "\theader_up -X-Pt-Custom-Site"
      if (!block) print pad "}"
      next
    }
  }
  { print }' "$NEW" > "$NEW.strip" && mv "$NEW.strip" "$NEW"
# 3. the import, once, at the end (the same line install-sbx-edge.sh adds).
grep -qE "^import $CONF/\*\.caddy" "$NEW" || printf '\nimport %s/*.caddy\n' "$CONF" >> "$NEW"

site() {
  cat <<BLK
# Generated by infra/caddy/install-custom-domains.sh — apps on customers' own hostnames.
https:// {
	tls {
		on_demand
	}
	encode zstd gzip
	# The hostname is the customer's: no HSTS (includeSubDomains would bind every
	# name they have to HTTPS) and no framing policy. Those are the app's to set.
	header {
		-Server
		-X-Powered-By
	}
	reverse_proxy ${API#http://} {
		header_up X-Real-IP {remote_host}
		header_up Host      {host}
		# This site serves customers' names only: the API refuses one that is no app's.
		header_up X-Pt-Custom-Site 1
		# The route hint is a credential the control plane signs itself.
		header_up -X-Pt-Route
		header_up -X-Pt-Route-Sig
		transport http {
			versions                1.1
			dial_timeout            5s
			response_header_timeout 160s
			keepalive               2m
			keepalive_idle_conns    32
		}
		flush_interval -1
	}
}
BLK
}
if cmp -s "$MAIN" "$NEW" && [ "$HAD_SITE" = 1 ] && [ "$(site)" = "$(cat "$SITE")" ]; then
  echo "$me: already installed — nothing to do"; exit 0
fi
caddy_env() { # the caddy SERVICE's environment, as install-sbx-edge.sh reads it; call in a subshell
  set -a
  for f in ${CADDY_ENVFILES:-} $(systemctl show caddy -p EnvironmentFiles --value 2>/dev/null | sed -E 's/ \(ignore_errors=(yes|no)\)//g; s/(^| )-/\1/g'); do
    [ -r "$f" ] && . "$f"
  done
  for kv in $(systemctl show caddy -p Environment --value 2>/dev/null); do export "$kv"; done
  set +a
}
validate() { ( caddy_env; $CADDY validate --config "$1" --adapter caddyfile ); }
if [ "$CHECK" = 1 ]; then
  # The result, beside the real files: the same main file importing a copy of conf.d with the site in it.
  TRY=$(mktemp -d "$(dirname "$MAIN")/.custom-domains-check.XXXXXX")
  mkdir "$TRY/conf.d"; if [ -d "$CONF" ]; then cp "$CONF"/*.caddy "$TRY/conf.d/" 2>/dev/null || true; fi
  site > "$TRY/conf.d/custom-domains.caddy"
  awk -v from="import $CONF/*.caddy" -v to="import $TRY/conf.d/*.caddy" '$0 == from { print to; next } { print }' "$NEW" > "$TRY/Caddyfile"
  echo "$me: --check, nothing is changed. $MAIN would change by:"
  diff "$MAIN" "$NEW" | sed 's/^/    /' || true
  if [ "$HAD_SITE" = 1 ]; then echo "  $SITE would change by:"; site | diff "$SITE" - | sed 's/^/    /' || true
  else echo "  $SITE would be new:"; site | sed 's/^/    /'; fi
  if validate "$TRY/Caddyfile" > "$LOG" 2>&1; then echo "$me: Caddy accepts the result. Run it without --check to install."; exit 0; fi
  echo "$me: Caddy does NOT accept the result:"; tail -3 "$LOG"; exit 1
fi
mkdir -p "$CONF"
# Both backups before either file changes.
STATE=backing-up
cp -p "$MAIN" "$KEPT"; if [ "$HAD_SITE" = 1 ]; then cp -p "$SITE" "$KEPT_SITE"; fi
STATE=writing
cat "$NEW" > "$MAIN"
site > "$SITE"
if ! validate "$MAIN" > "$LOG" 2>&1; then
  restore
  echo "$me: the Caddyfile does not validate with the custom-domain site — restored, nothing changed"
  tail -3 "$LOG"; exit 1
fi
if [ "${NO_RELOAD:-0}" = 1 ]; then STATE=""; echo "$me: installed (validated; reload skipped)"
elif systemctl reload caddy; then STATE=""; echo "$me: customers' hostnames are served, with certificates on demand (asking $ASK)"
else restore; echo "$me: caddy reload failed — restored"; systemctl reload caddy || true; exit 1; fi
echo "  To undo: $(undo) && systemctl reload caddy"
