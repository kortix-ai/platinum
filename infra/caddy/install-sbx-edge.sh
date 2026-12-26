#!/usr/bin/env bash
# THE SANDBOX EDGE, INSTALLED BY THE DEPLOY. Caddy on the control plane needs a
# site block for *.<PT_SBX_DOMAIN> (and *.<region>.<PT_SBX_DOMAIN>) that
# terminates TLS and proxies to the Bun CP — or every exposed-port URL is dead:
# measured on Development 2026-08-30 and 2026-09-04, "tlsv1 alert internal
# error" for any SNI under sbx-dev.platinum.dev, because /etc/caddy/Caddyfile
# there is hand-installed and never had the block.
#
# Certificates are ONE WILDCARD PER REGION (DNS-01) whenever Caddy can do DNS-01:
# a DNS provider in the main file, or CLOUDFLARE_API_TOKEN in the caddy service's
# environment with a binary that has dns.providers.cloudflare (see below). Only
# without any of those are they ON-DEMAND (one per hostname, on first handshake,
# HTTP-01 or TLS-ALPN on this box): Caddy asks the CP (/internal/tls-ask) before
# each issuance, so only hostnames of existing sandboxes ever get one.
#
# Idempotent, and it never breaks the API: the main Caddyfile is backed up,
# `caddy validate` runs before any reload, and a failure restores the backup
# byte for byte. A main file that already serves *.<domain> (production's
# wildcard block) is left alone.
#
# usage: install-sbx-edge.sh <sbx-domain> [main-caddyfile] [conf-dir] [region ...]
#   CADDY=<command>  the caddy binary (tests pass a docker wrapper)
#   NO_RELOAD=1      validate and install, do not reload the service
#   PT_E2B_DOMAIN    the E2B-compat domain (apps/api/src/compat/e2b/host.ts). When it is ONE label
#                    under <sbx-domain> (e2b.sbx-dev.platinum.dev), *.<label>.<sbx-domain> joins the
#                    block: api.<e2b>, the envd channel 49983-<id>.<e2b> and <port>-<id>.<e2b> are all
#                    one wildcard below the sandbox domain, whose DNS wildcard already points here, so
#                    the E2B SDK's commands/files reach the CP with no new record. Any other value is
#                    left alone (a dedicated domain needs its own DNS and certificate).
#   PT_APPS_DOMAIN   where apps' addresses live (<slug>.<this>, apps/api/src/appDomain.ts); unset it
#                    is apps.<sbx-domain>. Joins the block by the same rule.
set -euo pipefail
DOM=${1:?sbx domain, e.g. sbx-dev.platinum.dev}
MAIN=${2:-/etc/caddy/Caddyfile}
CONF=${3:-/etc/caddy/conf.d}
shift $(( $# > 3 ? 3 : $# )); REGIONS=("$@"); [ ${#REGIONS[@]} -gt 0 ] || REGIONS=(eu-west us-east)
CADDY=${CADDY:-caddy}
ASK="http://127.0.0.1:3000/internal/tls-ask"

[ -f "$MAIN" ] || { echo "install-sbx-edge: $MAIN does not exist — Caddy is not set up here"; exit 2; }

# WHICH NAMES STILL NEED A BLOCK. The bare wildcard and the region wildcards are
# SEPARATE certificates: *.sbx.example covers x.sbx.example and nothing deeper,
# so *.eu-west.sbx.example needs its own block or its SNI has no certificate at
# all. This used to bail on the whole install the moment the main file served
# the bare wildcard, which is how staging ended up serving
# *.sbx-staging.platinum.dev while every *.<region>.sbx-staging.platinum.dev
# answered "tlsv1 alert internal error" — measured 2026-09-22, both regions.
# So: skip only the names the main file already serves, and install the rest.
# A name in another file of $CONF is served too, and Caddy refuses a name given twice.
OTHERS=(); for f in "$CONF"/*.caddy; do [ -f "$f" ] && [ "$f" != "$CONF/sbx.caddy" ] && OTHERS+=("$f"); done
serves() { # is $1 already a site-block key in the main file, or in a file beside ours?
  local n; n=$(printf '%s' "$1" | sed 's/[.*]/\\&/g')
  grep -qE "(^|,[[:space:]]*)$n([[:space:]]*,|[[:space:]]*\{|[[:space:]]*$)" "$MAIN" ${OTHERS[@]+"${OTHERS[@]}"}
}
one_label() { # $1: the variable's name, $2: its domain. One label under $DOM: add its wildcard.
  local d label; d=$(printf '%s' "$2" | tr 'A-Z' 'a-z' | sed -E 's/^\.+|\.+$//g')
  case "$d" in
    "") ;;
    *.$DOM) label=${d%".$DOM"}
            if printf '%s' "$label" | grep -qE '^[a-z0-9]([a-z0-9-]*[a-z0-9])?$'; then REGIONS+=("$label")
            else echo "install-sbx-edge: $1=$d is more than one label under $DOM — not served here"; fi ;;
    *) echo "install-sbx-edge: $1=$d is not under $DOM — it needs its own DNS and certificate; not served here" ;;
  esac
}
one_label PT_E2B_DOMAIN "${PT_E2B_DOMAIN:-}"
one_label PT_APPS_DOMAIN "${PT_APPS_DOMAIN:-apps.$DOM}"
KEYS=()
serves "*.$DOM" || KEYS+=("*.$DOM")
for r in "${REGIONS[@]}"; do serves "*.$r.$DOM" || KEYS+=("*.$r.$DOM"); done
if [ ${#KEYS[@]} -eq 0 ]; then
  echo "install-sbx-edge: $MAIN (with $CONF) already serves *.$DOM and every wildcard under it — leaving it alone"; exit 0
fi

# The caddy SERVICE's environment, not this shell's: its Environment= and
# EnvironmentFile= (drop-ins included), plus CADDY_ENVFILES where there is no
# systemd (tests). Both the mode decision and `caddy validate` must see what the
# running caddy sees. Call it inside a subshell; it exports.
caddy_env() {
  set -a
  for f in ${CADDY_ENVFILES:-} $(systemctl show caddy -p EnvironmentFiles --value 2>/dev/null | sed -E 's/ \(ignore_errors=(yes|no)\)//g; s/(^| )-/\1/g'); do
    [ -r "$f" ] && . "$f"
  done
  for kv in $(systemctl show caddy -p Environment --value 2>/dev/null); do export "$kv"; done
  set +a
}

BACKUP=$(mktemp); cp "$MAIN" "$BACKUP"
# The snippet this run replaces, if any. A failed validation must leave the box
# serving exactly what it served before: deleting a previously working
# sbx.caddy would take every preview on this node down.
PREV=$(mktemp); HAD_PREV=0; [ -f "$CONF/sbx.caddy" ] && { cp "$CONF/sbx.caddy" "$PREV"; HAD_PREV=1; }
restore() { cp "$BACKUP" "$MAIN"; if [ "$HAD_PREV" = 1 ]; then cp "$PREV" "$CONF/sbx.caddy"; else rm -f "$CONF/sbx.caddy"; fi; }
trap 'rm -f "$BACKUP" "$PREV"' EXIT

# 1. the global option: Caddy refuses on-demand issuance without a permission endpoint.
#    The global block is the FIRST BLOCK, not the first byte: a real Caddyfile
#    opens with comments (Development's does — the first deploy prepended a
#    second global block and Caddy refused: "server block without any key is
#    global configuration, and if used, it must be first"). So: the first line
#    that is neither blank nor a comment decides. `{` → add inside it. Anything
#    else → a new global block goes right before it, after the comments.
# ONE WILDCARD CERTIFICATE WHEN THE MAIN FILE HAS A DNS PROVIDER (acme_dns).
# Per-hostname on-demand certificates cost the first request 2-4 s of issuance,
# publish every sandbox's hostname to the CT logs (which is where the scanner
# traffic that hit the request meter came from), and count against Let's
# Encrypt's per-registered-domain rate limit — a limit a busy day of sandboxes
# reaches. A wildcard needs the DNS-01 challenge, which is exactly what
# `acme_dns <provider>` in the global block provides; with it the site block
# gets ONE certificate for *.<region>.<domain> and no per-request issuance.
# Without a DNS provider on-demand stays: it is the only way to issue then.
# A provider is configured either globally (`acme_dns cloudflare …`, applies to
# every policy) or per site (`tls { dns cloudflare … }`, applies to that site
# only — Development's Caddyfile does it this way). In the per-site form the
# sandbox block must carry the same `dns …` line itself.
#
# The third source is the caddy SERVICE itself: a CLOUDFLARE_API_TOKEN in its
# environment (a cf-token.conf drop-in on both prod CPs) plus a binary that
# carries dns.providers.cloudflare is all a DNS-01 wildcard needs, whatever the
# main file says. us-east had exactly that token and was still on per-box
# on-demand certificates: 40 issued by 2026-10-02 against Let's Encrypt's
# 50-per-week budget, each new box's first preview waiting 3-5 s on issuance.
# A token with a binary that lacks the module is a broken install, not a reason
# to fall back: stop BEFORE touching anything and say exactly how to fix it.
DNS_LINE=$({ grep -E "^\s*dns\s+\S+" "$MAIN" || true; } | head -1 | sed -E 's/^[[:space:]]+//')   # no match is not an error under pipefail
CF_TOKEN=$( (caddy_env; [ -n "${CLOUDFLARE_API_TOKEN:-}" ] && echo yes) 2>/dev/null || true )   # presence only, never the value
CF_MODULE=""; [ "$CF_TOKEN" = yes ] && CF_MODULE=$( { $CADDY list-modules 2>/dev/null || true; } | grep -qE '^dns\.providers\.cloudflare([[:space:]]|$)' && echo yes || true )
if grep -qE "^\s*acme_dns\s+\S+" "$MAIN"; then MODE=wildcard; TLS_STANZA=""
elif [ -n "$DNS_LINE" ]; then MODE=wildcard; TLS_STANZA=$(printf '\ttls {\n\t\t%s\n\t}\n' "$DNS_LINE")
elif [ "$CF_TOKEN" = yes ] && [ "$CF_MODULE" = yes ]; then
  MODE=wildcard; TLS_STANZA=$(printf '\ttls {\n\t\tdns cloudflare {env.CLOUDFLARE_API_TOKEN}\n\t}\n')
elif [ "$CF_TOKEN" = yes ]; then
  echo "install-sbx-edge: REFUSING — the caddy service has CLOUDFLARE_API_TOKEN but $($CADDY version 2>/dev/null | head -1 || echo 'this caddy') has no dns.providers.cloudflare module."
  echo "  Falling back would issue one Let's Encrypt certificate per sandbox (50/week per domain) and delay every new box's first preview."
  echo "  Fix: caddy add-package github.com/caddy-dns/cloudflare && systemctl restart caddy   (or install the CP's cloudflare build at /usr/bin/caddy),"
  echo "       confirm with: caddy list-modules | grep dns.providers.cloudflare — then re-run this installer. Nothing was changed."
  exit 3
else MODE=on-demand; TLS_STANZA=$(printf '\ttls {\n\t\ton_demand\n\t}\n'); fi
if [ "$MODE" = on-demand ] && ! grep -qE "^\s*on_demand_tls" "$MAIN"; then
  awk -v ask="$ASK" '
    BEGIN { done = 0 }
    !done && ($0 ~ /^[[:space:]]*$/ || $0 ~ /^[[:space:]]*#/) { print; next }
    !done && $0 ~ /^[[:space:]]*\{[[:space:]]*$/ { print; print "\ton_demand_tls {"; print "\t\task " ask; print "\t}"; done = 1; next }
    !done { print "{"; print "\ton_demand_tls {"; print "\t\task " ask; print "\t}"; print "}"; print ""; print; done = 1; next }
    { print }
  ' "$MAIN" > "$MAIN.new" && mv "$MAIN.new" "$MAIN"
fi

# 2. the site block, over exactly the names the main file does not already serve.
mkdir -p "$CONF"
{
  printf '# Generated by infra/caddy/install-sbx-edge.sh — the sandbox preview edge for %s.\n' "$DOM"
  printf '%s' "${KEYS[0]}"; for k in "${KEYS[@]:1}"; do printf ', %s' "$k"; done; printf ' {\n'
  # Self-contained on purpose: Development's hand-installed Caddyfile predates
  # the repo's (security_headers_frameable)/(proxy_to_bun) snippets, and the
  # first deploy of this installer measured exactly that — "File to import not
  # found" — and restored the file. Nothing here imports from the main file.
  # on-demand mode issues per hostname and needs the stanza; wildcard mode (acme_dns) issues *.<region>.<domain> once and must NOT have it.
  [ -n "$TLS_STANZA" ] && printf '%s\n' "$TLS_STANZA"
  cat <<'BLK'
	encode zstd gzip
	header {
		-Server
		-X-Powered-By
		Strict-Transport-Security "max-age=31536000; includeSubDomains"
		X-Content-Type-Options nosniff
		+Content-Security-Policy "frame-ancestors https://platinum.dev https://www.platinum.dev https://app.platinum.dev"
		Referrer-Policy no-referrer
		X-Robots-Tag "noindex, nofollow"
	}
	reverse_proxy 127.0.0.1:3000 {
		header_up X-Real-IP {remote_host}
		header_up Host      {host}
		# Defence in depth: the CP→host-edge route hint is a signed credential
		# the CP builds itself; a client must never supply one. The CP strips and
		# re-signs it (sandboxProxy.ts), but drop it at the front door too.
		header_up -X-Pt-Route
		header_up -X-Pt-Route-Sig
		header_up -X-Pt-Peer-Ip
		header_up -X-Pt-Tcp
		header_up -X-Pt-Tcp-Claim
		header_up -X-Pt-Client
		header_up -X-Pt-Dst
		header_up -X-Pt-Proxy-Sig
		header_up -X-Pt-Direct-Close
		header_up -X-Pt-Edge-Verdict
		header_up -X-Pt-Edge-Served
		# response_header_timeout outlasts the CP's own wait for the host edge
		# (PROXY_RESPONSE_HEAD_TIMEOUT_S, 150 s, sandboxProxy.ts), which outlasts
		# the edge's 100 s for the app to start answering. At 90 s this cut apps
		# the edge would have carried. Sandbox names are DNS-only, so no CDN
		# origin limit sits in front of this block (api.platinum.dev's does).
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
} > "$CONF/sbx.caddy"

# 3. the import, once, at the end of the main file.
grep -qE "^import $CONF/\*\.caddy" "$MAIN" || printf '\nimport %s/*.caddy\n' "$CONF" >> "$MAIN"

# 4. prove it before it is live — WITH THE SERVICE'S ENVIRONMENT. The running
# caddy reads {env.X} placeholders (a DNS provider's API token, say) from its
# unit's Environment= and EnvironmentFile=; a bare `caddy validate` has neither,
# sees '', and rejects a Caddyfile the service runs happily. That is what failed
# the third install on dev: "API token '' appears invalid". CADDY_ENVFILES adds
# files where there is no systemd (tests).
validate() {
  ( caddy_env
    $CADDY validate --config "$MAIN" --adapter caddyfile )
}
if ! validate >/dev/null 2>&1; then
  echo "install-sbx-edge: the Caddyfile does not validate with the sandbox edge — restored $MAIN, nothing changed"
  validate 2>&1 | tail -3 || true
  restore; exit 1
fi
if [ "${NO_RELOAD:-0}" = "1" ]; then echo "install-sbx-edge: installed *.$DOM ($MODE certificates; validated; reload skipped)"; exit 0; fi
systemctl reload caddy && echo "install-sbx-edge: *.$DOM is served — $MODE TLS${MODE:+ }$( [ "$MODE" = on-demand ] && echo "(asking $ASK)" || echo "(one certificate per region wildcard, DNS-01)" )"
