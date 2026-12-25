#!/usr/bin/env bash
# Public posture check — the audit findings, as assertions.
#
# Run after a deploy (or from CI against production). Assertions marked FAIL are
# ours to fix in code/DNS; WARN marks a dashboard setting (Cloudflare/Vercel)
# that a missing record makes visible here rather than only in an audit.
#
#   bash infra/scripts/check-public-posture.sh
#   SITE=staging.platinum.dev API=api-staging.platinum.dev bash ...
#
# Exit status is 1 if any FAIL fired. WARN never fails the run.
set -u

SITE=${SITE:-www.platinum.dev}
API=${API:-api.platinum.dev}
# DMARC, CAA and DS live at the apex; a www CNAME answers with the target's
# records, which is why querying $SITE for them looked clean and was not.
APEX=${APEX:-${SITE#www.}}
PASS=0; FAIL=0; WARN=0
pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }
warn() { printf '  \033[33mWARN\033[0m %s\n' "$1"; WARN=$((WARN+1)); }
have() { command -v "$1" >/dev/null 2>&1; }

req() { curl -sS -o /dev/null -D - --max-time 20 "$@" 2>/dev/null; }
header() { awk -v k="$1" 'BEGIN{IGNORECASE=1} index(tolower($0), tolower(k)":")==1 {sub(/^[^:]*:[ ]*/,""); print; exit}'; }

# ── web: headers on an HTML route (the dashboard is the interesting one) ─────
echo "web: https://$SITE"
H=$(req "https://$SITE/dashboard")
[ -n "$(printf '%s' "$H" | header content-security-policy)" ] \
  && pass "Content-Security-Policy present" \
  || fail "no Content-Security-Policy (lib/security-headers.ts, next.config.ts)"
printf '%s' "$H" | header content-security-policy | grep -q "frame-ancestors" \
  && pass "CSP carries frame-ancestors" \
  || fail "CSP has no frame-ancestors"
# A policy that only pins framing constrains no script at all — the gap the
# 2026-10-23 audit found behind an otherwise present CSP.
printf '%s' "$H" | header content-security-policy | grep -q "script-src" \
  && pass "CSP constrains script-src" \
  || fail "CSP has no script-src (lib/security-headers.ts)"
[ -n "$(printf '%s' "$H" | header x-content-type-options)" ] \
  && pass "X-Content-Type-Options present" || fail "no X-Content-Type-Options"
[ -n "$(printf '%s' "$H" | header referrer-policy)" ] \
  && pass "Referrer-Policy present" || fail "no Referrer-Policy"
[ -n "$(printf '%s' "$H" | header permissions-policy)" ] \
  && pass "Permissions-Policy present" || warn "no Permissions-Policy on the site"

# ── web: security.txt + auth URLs ───────────────────────────────────────────
ST=$(curl -sS --max-time 20 "https://$SITE/.well-known/security.txt" 2>/dev/null || true)
if printf '%s' "$ST" | grep -q '^Contact:' && printf '%s' "$ST" | grep -q '^Expires:'; then
  pass "/.well-known/security.txt is RFC 9116 shaped"
else
  fail "/.well-known/security.txt missing Contact/Expires"
fi
CODE=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 "https://$SITE/login" 2>/dev/null || echo 000)
[ "$CODE" = "308" ] || [ "$CODE" = "307" ] || [ "$CODE" = "301" ] \
  && pass "/login redirects ($CODE)" || fail "/login is $CODE, expected a redirect to /dashboard#login"

# ── api: CORS for the site origin, and the shared header set ────────────────
echo "api: https://$API"
A=$(req -H "Origin: https://$SITE" "https://$API/openapi.json")
ACAO=$(printf '%s' "$A" | header access-control-allow-origin)
[ -n "$ACAO" ] && pass "CORS answers the site origin ($ACAO)" \
  || fail "no access-control-allow-origin for https://$SITE (PT_SITE_ORIGINS)"
printf '%s' "$A" | header vary | grep -qi origin \
  && pass "CORS varies on Origin" || warn "no Vary: Origin on the CORS answer"
[ -n "$(printf '%s' "$A" | header x-content-type-options)" ] \
  && pass "API sends X-Content-Type-Options" || fail "API missing X-Content-Type-Options"
[ -n "$(printf '%s' "$A" | header referrer-policy)" ] \
  && pass "API sends Referrer-Policy" || fail "API missing Referrer-Policy"

# ── DNS: the parts a dashboard owns ────────────────────────────────────────
echo "dns"
if have dig; then
  DMARC=$(dig +short TXT "_dmarc.$APEX" 2>/dev/null | tr -d '"' | head -1)
  case "$DMARC" in
    *p=reject*|*p=quarantine*) pass "DMARC enforces ($DMARC)" ;;
    *p=none*) warn "DMARC is monitor-only (p=none): $DMARC" ;;
    '') warn "no DMARC record on $APEX" ;;
    *) warn "unexpected DMARC: $DMARC" ;;
  esac
  CAA=$(dig +short CAA "$APEX" 2>/dev/null | head -1)
  [ -n "$CAA" ] && pass "CAA present ($CAA)" || warn "no CAA record — any CA may issue for the zone"
  DS=$(dig +short DS "$APEX" 2>/dev/null | head -1)
  [ -n "$DS" ] && pass "DNSSEC DS published" || warn "no DS record — DNSSEC is enabled on the zone but not delegated"
else
  warn "dig not installed; skipped DNS checks"
fi

# ── TLS: legacy protocol acceptance ────────────────────────────────────────
if have openssl; then
  echo "tls"
  # @SECLEVEL=0 on purpose: the default level refuses TLS 1.1 for cipher
  # reasons even when the endpoint still negotiates it, which is the question.
  if echo | openssl s_client -connect "$API:443" -tls1_1 -cipher 'ALL:@SECLEVEL=0' -brief >/dev/null 2>&1; then
    warn "$API still accepts TLS 1.1 (Cloudflare minimum TLS version is a dashboard setting)"
  else
    pass "$API rejects TLS 1.1"
  fi
fi

printf '\n%d pass, %d fail, %d warn\n' "$PASS" "$FAIL" "$WARN"
[ "$FAIL" -eq 0 ]
