#!/usr/bin/env bash
# Host-side vsock-rpc setup — the SINGLE source of truth for the CP↔host :18048
# control channel. Called by BOTH the one-command installer (server.ts /install.sh)
# and the standalone host-install.sh, so the two can never drift (a drift is
# exactly how the one-command silently shipped hosts with NO :18048 setup →
# proxy_reachable=false → scheduler-excluded). Idempotent.
#
# It does three things, after which the host is CP-reachable with NO operator step:
#   1. Self-signed ECDSA-P256 cert, basicConstraints=critical,CA:TRUE, SAN = this
#      host's IP(s). The CP pins each host cert as its own trust anchor; a CA:FALSE
#      cert is silently rejected by Bun's TLS client (the ~3-week waw-3 footgun).
#   2. Firewall :18048 to the CP IP only (L4 layer of the proxy's defence-in-depth).
#   3. POST the cert to the CP's bootstrap-authed /vsock-cert endpoint, which appends
#      it to the trust bundle and reloads it LIVE — the next 30 s reachability probe
#      then flips the host schedulable. This replaces the old manual "append the PEM
#      to PT_VSOCK_PROXY_CA + restart the CP" hand-off, whose omission was the silent
#      host-exclusion bug.
#
# Env:
#   PT_VSOCK_RPC_TOKEN  (required) shared secret, equals the CP's PT_VSOCK_PROXY_TOKEN
#   PT_CP_IP            (required) control-plane IP allowed to reach :18048
#   PT_API_URL          (for auto-trust) control-plane base URL for the cert POST
#   HOST_ID             (for auto-trust) this host's id (host_…)
#   PT_BOOTSTRAP_TOKEN  (for auto-trust) bootstrap token authenticating the POST
#   PUBLIC_IP           (optional) this host's public IP for the cert SAN; auto-detected if unset
#   PT_INTERNAL_IP      (optional) private-net IP, added to the SAN when set (CP may dial it)
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "setup-vsock-rpc: must run as root"; exit 1; }
: "${PT_VSOCK_RPC_TOKEN:?need PT_VSOCK_RPC_TOKEN = the CP PT_VSOCK_PROXY_TOKEN}"
: "${PT_CP_IP:?need PT_CP_IP = control-plane IP allowed to reach :18048}"

VSOCK_CERT=/etc/platinum/tls/host-vsock.crt
VSOCK_KEY=/etc/platinum/tls/host-vsock.key
mkdir -p /etc/platinum/tls

# 1. Cert — idempotent: keep an existing one so re-runs don't churn the CP trust
# bundle. SAN MUST list every IP the CP might dial :18048 on, or TLS fails
# ERR_TLS_CERT_ALTNAME_INVALID and the host is silently excluded.
if [ ! -s "$VSOCK_CERT" ] || [ ! -s "$VSOCK_KEY" ]; then
  PUBIP="${PUBLIC_IP:-$(curl -fsS --retry 3 https://api.ipify.org 2>/dev/null || echo)}"
  [ -n "$PUBIP" ] || { echo "setup-vsock-rpc: could not determine public IP for the cert SAN — set PUBLIC_IP"; exit 1; }
  SAN="IP:$PUBIP,IP:127.0.0.1"
  # The one-command installer's explicit HOST_IP is both PUBLIC_IP and PT_INTERNAL_IP — list it once.
  if [ -n "${PT_INTERNAL_IP:-}" ] && [ "$PT_INTERNAL_IP" != "$PUBIP" ]; then SAN="$SAN,IP:$PT_INTERNAL_IP"; fi
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
    -keyout "$VSOCK_KEY" -out "$VSOCK_CERT" \
    -subj '/CN=platinum-host-vsock-proxy' \
    -addext 'basicConstraints=critical,CA:TRUE' \
    -addext "subjectAltName=$SAN" \
    -days 825
  chmod 600 "$VSOCK_KEY"; chmod 644 "$VSOCK_CERT"
  echo "setup-vsock-rpc: generated $VSOCK_CERT (CA:TRUE, SAN $SAN)"
else
  echo "setup-vsock-rpc: keeping existing $VSOCK_CERT"
fi

# 2. Firewall :18048 to the CP IP only. platinum_filter is built by 01-bootstrap;
# put the rules in a dedicated chain we flush each run (idempotent even if PT_CP_IP
# changed). Insert the jump BEFORE any default-deny in the input chain, else the
# probe SYN is dropped first → proxy_reachable=false. Re-persist /etc/nftables.conf
# (01-bootstrap wrote a static base-only one; these runtime rules would be lost on
# reboot otherwise).
nft list chain inet platinum_filter input >/dev/null 2>&1 \
  || nft add chain inet platinum_filter input '{ type filter hook input priority 0; policy accept; }'
nft list chain inet platinum_filter vsock_rpc >/dev/null 2>&1 \
  && nft flush chain inet platinum_filter vsock_rpc \
  || nft add chain inet platinum_filter vsock_rpc
if ! nft list chain inet platinum_filter input | grep -q 'jump vsock_rpc'; then
  drop_h=$(nft -a list chain inet platinum_filter input | grep -E 'ct state new.*drop|policy drop' | grep -oE 'handle [0-9]+' | awk '{print $2}' | head -1 || true)
  if [ -n "$drop_h" ]; then
    nft insert rule inet platinum_filter input handle "$drop_h" tcp dport 18048 jump vsock_rpc
  else
    nft add rule inet platinum_filter input tcp dport 18048 jump vsock_rpc
  fi
fi
nft add rule inet platinum_filter vsock_rpc ip saddr "$PT_CP_IP" accept
nft add rule inet platinum_filter vsock_rpc drop
{ printf '#!/usr/sbin/nft -f\nflush ruleset\n'; nft list ruleset; } > /etc/nftables.conf
chmod 600 /etc/nftables.conf
nft -c -f /etc/nftables.conf >/dev/null 2>&1 \
  && echo "setup-vsock-rpc: firewalled :18048 to $PT_CP_IP + persisted /etc/nftables.conf" \
  || echo "setup-vsock-rpc: WARN /etc/nftables.conf failed validation — check before reboot"

# 3. Auto-trust: hand the cert to the CP so it trusts this host LIVE — no manual
# PEM append, no CP restart (the CP's /vsock-cert endpoint appends it + reloads the
# in-memory CA). The host serves :18048 only after its post-reboot host-agent start,
# so the trust lands first and the next probe (≤30 s after boot) flips it schedulable.
if [ -n "${PT_API_URL:-}" ] && [ -n "${HOST_ID:-}" ] && [ -n "${PT_BOOTSTRAP_TOKEN:-}" ]; then
  if curl -fsS --retry 3 --retry-delay 2 --max-time 15 -X POST \
       -H "Authorization: Bearer $PT_BOOTSTRAP_TOKEN" \
       -H "Content-Type: application/x-pem-file" \
       --data-binary @"$VSOCK_CERT" \
       "$PT_API_URL/internal/hosts/$HOST_ID/vsock-cert" >/dev/null 2>&1; then
    echo "setup-vsock-rpc: cert registered with CP (auto-trust) — schedulable ~30 s after :18048 is up"
  else
    echo "setup-vsock-rpc: WARN cert POST to CP failed — host stays unschedulable until a re-run; check $PT_API_URL reachability"
  fi
else
  echo "setup-vsock-rpc: PT_API_URL/HOST_ID/PT_BOOTSTRAP_TOKEN unset — skipping CP auto-trust (a manual cert append would be needed)"
fi
