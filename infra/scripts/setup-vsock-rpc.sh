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
#   PT_MIGRATE_NFTABLES_CONF=1  same as --migrate-nftables-conf (below)
#
# --migrate-nftables-conf: back up an /etc/nftables.conf that starts with `flush
#   ruleset` but is NOT this script's old full dump, and replace it with the include
#   of Platinum's tables. Without it such a file is left untouched and the run fails.
set -euo pipefail
MIGRATE_NFT_CONF="${PT_MIGRATE_NFTABLES_CONF:-}"
for arg in "$@"; do
  case "$arg" in
    --migrate-nftables-conf) MIGRATE_NFT_CONF=1 ;;
    *) echo "setup-vsock-rpc: unknown argument $arg (only --migrate-nftables-conf)" >&2; exit 2 ;;
  esac
done
[ "$(id -u)" = 0 ] || { echo "setup-vsock-rpc: must run as root"; exit 1; }
: "${PT_VSOCK_RPC_TOKEN:?need PT_VSOCK_RPC_TOKEN = the CP PT_VSOCK_PROXY_TOKEN}"
: "${PT_CP_IP:?need PT_CP_IP = control-plane IP allowed to reach :18048}"

# PT_VSOCK_TLS_DIR / PT_NFTABLES_CONF: test seams only (host.env hard-codes the paths).
# The directory of PT_NFTABLES_CONF stands in for /etc: Platinum's persisted tables
# go to <it>/nftables.d/platinum.nft (ensure-direct-tcp-firewall.sh derives the same).
TLS_DIR="${PT_VSOCK_TLS_DIR:-/etc/platinum/tls}"
NFT_CONF="${PT_NFTABLES_CONF:-/etc/nftables.conf}"
ETC_DIR="$(dirname "$NFT_CONF")"
PLATINUM_NFT="$ETC_DIR/nftables.d/platinum.nft"
VSOCK_CERT="$TLS_DIR/host-vsock.crt"
VSOCK_KEY="$TLS_DIR/host-vsock.key"
mkdir -p "$TLS_DIR"

# 1. Cert — idempotent: keep an existing one so re-runs don't churn the CP trust
# bundle, but ONLY while its SAN still covers every IP the CP might dial :18048 on
# (public IP, 127.0.0.1, PT_INTERNAL_IP). A missing one fails TLS with
# ERR_TLS_CERT_ALTNAME_INVALID and the host is silently excluded — e.g. a re-run
# that adds HOST_IP for a private/tailnet CP must reach the SAN, so then the cert
# is regenerated (and re-POSTed in step 3).
cert_san_ips() {
  openssl x509 -in "$VSOCK_CERT" -noout -text 2>/dev/null \
    | grep -oE 'IP Address:[0-9a-fA-F.:]+' | sed 's/^IP Address://'
}
PUBIP="${PUBLIC_IP:-$(curl -fsS --retry 3 https://api.ipify.org 2>/dev/null || echo)}"
WANT_IPS=()
[ -z "$PUBIP" ] || WANT_IPS+=("$PUBIP")
WANT_IPS+=(127.0.0.1)
# The one-command installer's explicit HOST_IP is both PUBLIC_IP and PT_INTERNAL_IP — list it once.
if [ -n "${PT_INTERNAL_IP:-}" ] && [ "$PT_INTERNAL_IP" != "$PUBIP" ]; then WANT_IPS+=("$PT_INTERNAL_IP"); fi
REGEN=""
if [ ! -s "$VSOCK_CERT" ] || [ ! -s "$VSOCK_KEY" ]; then
  REGEN="no cert yet"
else
  HAVE_IPS=" $(cert_san_ips | tr '\n' ' ')"
  for ip in "${WANT_IPS[@]}"; do
    case "$HAVE_IPS" in *" $ip "*) ;; *) REGEN="${REGEN:+$REGEN, }SAN lacks $ip" ;; esac
  done
fi
if [ -n "$REGEN" ]; then
  [ -n "$PUBIP" ] || { echo "setup-vsock-rpc: could not determine public IP for the cert SAN — set PUBLIC_IP"; exit 1; }
  SAN=""
  for ip in "${WANT_IPS[@]}"; do SAN="${SAN:+$SAN,}IP:$ip"; done
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
    -keyout "$VSOCK_KEY" -out "$VSOCK_CERT" \
    -subj '/CN=platinum-host-vsock-proxy' \
    -addext 'basicConstraints=critical,CA:TRUE' \
    -addext "subjectAltName=$SAN" \
    -days 825
  chmod 600 "$VSOCK_KEY"; chmod 644 "$VSOCK_CERT"
  echo "setup-vsock-rpc: generated $VSOCK_CERT (CA:TRUE, SAN $SAN; reason: $REGEN)"
else
  echo "setup-vsock-rpc: keeping existing $VSOCK_CERT (SAN already covers ${WANT_IPS[*]})"
fi

# 2. Firewall :18048 to the CP IP only. platinum_filter is built by 01-bootstrap;
# put the rules in a dedicated chain we flush each run (idempotent even if PT_CP_IP
# changed). Insert the jump BEFORE any default-deny in the input chain, else the
# probe SYN is dropped first → proxy_reachable=false. Then persist (below), else
# these runtime rules are lost on reboot.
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

# Persist ONLY Platinum's own tables, never `nft list ruleset`. A full dump also
# carries what Tailscale / podman-netavark installed through iptables-nft, as
# `xt target MASQUERADE`-style lines `nft -f` cannot load: nftables.service then
# fails at boot and the host comes up with NONE of this firewall (every port
# open). And a dump behind `flush ruleset` wipes those other owners' tables on
# every load. platinum_nat is host-install.sh's guest masquerade, which has no
# other boot path. Each table is replaced, not merged: `table` makes sure it
# exists, `delete table` drops it, the listing recreates it; nothing else is
# touched. Each file is validated (`nft -c -f`) before it replaces the old one; a
# failure keeps the old one, and the script still does step 3, then exits 1.
persist_fail() {
  rm -f "$1"
  echo "setup-vsock-rpc: ERROR $2 failed \`nft -c -f\` — kept the previous file; the :18048 rule is live but will NOT survive a reboot" >&2
  return 1
}
# First statement (comments and blank lines skipped) is `flush ruleset`.
starts_with_flush() {
  awk '!/^[[:space:]]*(#|$)/ { seen = 1; exit !($1 == "flush" && $2 == "ruleset") } END { if (!seen) exit 1 }' "$1"
}
# The distro's unmodified /etc/nftables.conf (Debian/Ubuntu: `flush ruleset` + an
# empty accept-all inet filter), proven by the nftables package's conffile md5.
is_stock_nftables_conf() {
  local want
  # shellcheck disable=SC2016  # ${Conffiles} is a dpkg-query field, not a shell expansion
  want="$(dpkg-query -W -f='${Conffiles}\n' nftables 2>/dev/null | awk '$1 == "/etc/nftables.conf" { print $2 }')" || true
  [ -n "$want" ] && [ "$(md5sum < "$1" | awk '{ print $1 }')" = "$want" ]
}
# Exactly what the old writer produced: `#!/usr/sbin/nft -f`, `flush ruleset`, then
# an unedited `nft list ruleset` (top-level `table … {`, tab-indented body, `}`) that
# holds this script's own chain vsock_rpc in inet platinum_filter and its 18048 jump.
is_old_vsock_dump() {
  awk '
    NR == 1 { if ($0 != "#!/usr/sbin/nft -f") { bad = 1; exit } next }
    NR == 2 { if ($0 != "flush ruleset") { bad = 1; exit } next }
    /^table / { pf = ($0 == "table inet platinum_filter {") }
    pf && $0 == "\tchain vsock_rpc {" { vr = 1 }
    pf && $0 == "\t\ttcp dport 18048 jump vsock_rpc" { jmp = 1 }
    /^(table [^ ]+ [^ ]+ \{|\t.*|\}|)$/ { next }
    /^# Warning: table [^ ]+ [^ ]+ is managed by iptables-nft, do not touch!$/ { next }
    { bad = 1; exit }
    END { exit (bad || !vr || !jmp) }
  ' "$1"
}
persist_platinum_nft() {
  local t tmp bak include
  mkdir -p "$ETC_DIR/nftables.d" || return 1
  tmp="$(mktemp "$PLATINUM_NFT.XXXXXX")" || return 1
  {
    printf '#!/usr/sbin/nft -f\n# Platinum-owned tables only, written by infra/scripts/setup-vsock-rpc.sh.\n'
    for t in platinum_filter platinum_nat; do
      nft list table inet "$t" >/dev/null 2>&1 || continue
      printf 'table inet %s\ndelete table inet %s\n' "$t" "$t"
      nft list table inet "$t"
    done
  } > "$tmp" || { rm -f "$tmp"; return 1; }
  nft -c -f "$tmp" >/dev/null || { persist_fail "$tmp" "$PLATINUM_NFT"; return 1; }
  chmod 600 "$tmp"; mv -f "$tmp" "$PLATINUM_NFT" || return 1

  # /etc/nftables.conf (what nftables.service loads) only has to include that file.
  # Kept as is if it already does. One without `flush ruleset` first (01-bootstrap's
  # static base, an operator's) keeps its content, include appended last so
  # Platinum's persisted tables win. One that starts with `flush ruleset` is
  # replaced by the include alone (after a backup) only when it is provably this
  # script's old output or the untouched distro default, or with
  # --migrate-nftables-conf; a hand-written firewall can start the same way, and
  # replacing it would drop its rules at boot.
  include="include \"$PLATINUM_NFT\""
  [ -f "$NFT_CONF" ] && grep -qxF "$include" "$NFT_CONF" && return 0
  if [ -s "$NFT_CONF" ] && starts_with_flush "$NFT_CONF" && [ "$MIGRATE_NFT_CONF" != 1 ] \
     && ! is_old_vsock_dump "$NFT_CONF" && ! is_stock_nftables_conf "$NFT_CONF"; then
    echo "setup-vsock-rpc: ERROR $NFT_CONF starts with \`flush ruleset\` but is neither the full dump the old setup-vsock-rpc.sh wrote nor the distro default, so it was left untouched and Platinum's firewall is NOT loaded from it at boot. Either add this line at its end: $include (and drop its \`flush ruleset\` if other tables, e.g. Tailscale's, must survive a reload), or rerun with --migrate-nftables-conf to back it up and replace it with that include." >&2
    return 1
  fi
  tmp="$(mktemp "$NFT_CONF.XXXXXX")" || return 1
  if [ -s "$NFT_CONF" ] && ! starts_with_flush "$NFT_CONF"; then
    { cat "$NFT_CONF"; printf '%s\n' "$include"; } > "$tmp"
  else
    printf '#!/usr/sbin/nft -f\n# Platinum persists only its own tables; see infra/scripts/setup-vsock-rpc.sh.\n%s\n' "$include" > "$tmp"
  fi
  nft -c -f "$tmp" >/dev/null || { persist_fail "$tmp" "$NFT_CONF"; return 1; }
  if [ -s "$NFT_CONF" ]; then
    bak="$(mktemp "$NFT_CONF.pre-platinum-include.$(date +%Y%m%d%H%M%S).XXXX")" || return 1
    cp -p "$NFT_CONF" "$bak" || return 1
    echo "setup-vsock-rpc: backed up the previous $NFT_CONF to $bak"
  fi
  chmod 600 "$tmp"; mv -f "$tmp" "$NFT_CONF"
}
PERSIST_FAILED=""
if persist_platinum_nft; then
  echo "setup-vsock-rpc: firewalled :18048 to $PT_CP_IP + persisted $PLATINUM_NFT (included from $NFT_CONF)"
else
  PERSIST_FAILED=1
fi

# The stock nftables.service stops with `nft flush ruleset`, so a restart would
# still wipe other owners' tables: clear its ExecStop (start/reload re-apply the
# file, which replaces only Platinum's tables), and enable it so the file loads at
# boot. Real host only (the test seam's directory is not /etc), and only once the
# file is good.
if [ -z "$PERSIST_FAILED" ] && [ "$ETC_DIR" = /etc ] && command -v systemctl >/dev/null 2>&1; then
  mkdir -p /etc/systemd/system/nftables.service.d
  printf '%s\n' '# setup-vsock-rpc.sh: no "nft flush ruleset" on stop/restart; it wipes Tailscale/podman tables.' \
    '[Service]' 'ExecStop=' > /etc/systemd/system/nftables.service.d/platinum-no-flush.conf
  systemctl daemon-reload || true
  systemctl enable nftables >/dev/null 2>&1 || echo "setup-vsock-rpc: WARN could not enable nftables.service — $NFT_CONF will not load at boot"
fi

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
[ -z "$PERSIST_FAILED" ] || { echo "setup-vsock-rpc: ERROR the :18048 firewall was NOT persisted (see above) — fix before this host reboots" >&2; exit 1; }
