#!/usr/bin/env bash
# Configure a control-plane node as the stable sandbox-preview TLS gateway.
#
# Secret handling is intentionally stdin-only. The first input line is either a
# scoped Cloudflare API token (preferred) or a legacy Global API Key. It is
# stored root-only for certbot's DNS-01 renewals and is never printed.
#
# Required environment:
#   PT_PREVIEW_API_DOMAIN=agent1-api.platinum.dev
#   PT_PREVIEW_SBX_DOMAIN=sbx-agent1.platinum.dev
# Optional:
#   PT_PREVIEW_REGION=eu-west
#   PT_PREVIEW_CF_AUTH=token|global-key       (default: token)
#   PT_PREVIEW_CF_EMAIL=operator@example.com (required for global-key)
#   PT_PREVIEW_ACME_EMAIL=operator@example.com
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
: "${PT_PREVIEW_API_DOMAIN:?set PT_PREVIEW_API_DOMAIN}"
: "${PT_PREVIEW_SBX_DOMAIN:?set PT_PREVIEW_SBX_DOMAIN}"

PREVIEW_REGION="${PT_PREVIEW_REGION:-eu-west}"
CF_AUTH="${PT_PREVIEW_CF_AUTH:-token}"
ACME_EMAIL="${PT_PREVIEW_ACME_EMAIL:-${PT_PREVIEW_CF_EMAIL:-}}"
[ -n "$ACME_EMAIL" ] || { echo "set PT_PREVIEW_ACME_EMAIL" >&2; exit 1; }

IFS= read -r CF_SECRET
[ -n "$CF_SECRET" ] || { echo "Cloudflare credential must be supplied on stdin" >&2; exit 1; }

case "$CF_AUTH" in
  token) CF_LINE="dns_cloudflare_api_token = $CF_SECRET" ;;
  global-key)
    : "${PT_PREVIEW_CF_EMAIL:?set PT_PREVIEW_CF_EMAIL for global-key auth}"
    CF_LINE=$(printf 'dns_cloudflare_email = %s\ndns_cloudflare_api_key = %s' \
      "$PT_PREVIEW_CF_EMAIL" "$CF_SECRET")
    ;;
  *) echo "PT_PREVIEW_CF_AUTH must be token or global-key" >&2; exit 1 ;;
esac
unset CF_SECRET

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -q --no-install-recommends certbot python3-certbot-dns-cloudflare \
  2>&1 | tail -3

install -d -m 0700 /etc/letsencrypt
umask 077
printf '%s\n' "$CF_LINE" > /etc/letsencrypt/cloudflare.ini
unset CF_LINE

CERT_NAME="preview-${PT_PREVIEW_SBX_DOMAIN//./-}"
certbot certonly --non-interactive --agree-tos --keep-until-expiring \
  --email "$ACME_EMAIL" --cert-name "$CERT_NAME" \
  --dns-cloudflare --dns-cloudflare-credentials /etc/letsencrypt/cloudflare.ini \
  --dns-cloudflare-propagation-seconds 30 \
  -d "*.${PT_PREVIEW_SBX_DOMAIN}" \
  -d "*.${PREVIEW_REGION}.${PT_PREVIEW_SBX_DOMAIN}"

install -d -m 0750 -o root -g caddy /etc/caddy/tls
install -m 0644 "/etc/letsencrypt/live/$CERT_NAME/fullchain.pem" \
  /etc/caddy/tls/preview-fullchain.pem
install -m 0640 -o root -g caddy "/etc/letsencrypt/live/$CERT_NAME/privkey.pem" \
  /etc/caddy/tls/preview-key.pem

# The API's Cloudflare Origin Certificate remains isolated to the API site.
# Preview DNS is intentionally DNS-only, so browsers require this public ACME
# certificate rather than the Cloudflare-only origin chain.
cat > /etc/caddy/Caddyfile <<CADDY
{
  admin off
}
${PT_PREVIEW_API_DOMAIN} {
  reverse_proxy 127.0.0.1:3000
  tls /etc/caddy/tls/origin.crt /etc/caddy/tls/origin.key
}
*.${PT_PREVIEW_SBX_DOMAIN}, *.${PREVIEW_REGION}.${PT_PREVIEW_SBX_DOMAIN} {
  reverse_proxy 127.0.0.1:3000
  tls /etc/caddy/tls/preview-fullchain.pem /etc/caddy/tls/preview-key.pem
}
CADDY

install -d -m 0755 /etc/letsencrypt/renewal-hooks/deploy
cat > /etc/letsencrypt/renewal-hooks/deploy/platinum-preview-caddy <<HOOK
#!/bin/sh
set -eu
install -m 0644 /etc/letsencrypt/live/$CERT_NAME/fullchain.pem /etc/caddy/tls/preview-fullchain.pem
install -m 0640 -o root -g caddy /etc/letsencrypt/live/$CERT_NAME/privkey.pem /etc/caddy/tls/preview-key.pem
systemctl restart caddy
HOOK
chmod 0755 /etc/letsencrypt/renewal-hooks/deploy/platinum-preview-caddy

caddy validate --config /etc/caddy/Caddyfile
# The lane deliberately sets `admin off`; Caddy's systemd reload action talks
# to the disabled admin API and fails without applying the config. Restart is
# therefore the only honest activation path. systemd waits for Caddy's new
# listener before returning, and the caller immediately verifies :443.
systemctl restart caddy
systemctl is-active --quiet caddy
ss -ltn | grep -qE ':443 '
echo "preview gateway ready for ${PT_PREVIEW_SBX_DOMAIN} (${PREVIEW_REGION})"
