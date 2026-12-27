#!/usr/bin/env bash
# Writes infra/compose/.env for the Platinum control plane.
#
#   ./setup.sh --domain api.example.com --version 1.2.3 [--email you@example.com]
#              [--sbx-domain sbx.example.com] [--console-domain app.example.com]
#              [--private-ip 10.0.0.5] [--no-s3] [--build] [--force]
#
# --version picks the published images (ghcr.io/kortix-ai/platinum-api and
# platinum-web): a release such as 1.2.3, `edge` for the latest main build, or
# sha-<12 hex> for one exact main commit. Both images always use the same one.
# Defaults to the release a vX.Y.Z checkout is at, else the value already in .env.
# --build builds both images from this checkout instead (docker-compose.build.yml);
# --no-build goes back to the published images.
#
# Safe to re-run. Every secret is generated once and kept on later runs, so an
# upgrade never rotates one. Flags you pass replace the matching setting; settings
# you leave out keep their current value. Values docker-compose.yml derives by
# itself (the API URLs from PT_DOMAIN, the Postgres and S3 addresses from
# PT_PRIVATE_IP) are not written, which keeps .env short. --force regenerates
# every secret: only for a fresh install, since a new POSTGRES_PASSWORD no longer
# opens an existing database. With --build, PT_VERSION is set from the checkout's
# commit on every run, so re-run this after pulling, before `docker compose up -d --build`.
set -euo pipefail

usage() {
  sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

die() { echo "setup.sh: $*" >&2; exit 1; }

HERE="$(cd "$(dirname "$0")" && pwd)"
ENV_FILE="${PT_ENV_FILE:-$HERE/.env}"

DOMAIN="" EMAIL="" SBX_DOMAIN="" CONSOLE_DOMAIN="" PRIVATE_IP="" VERSION="" SOURCE_VERSION=""
BUILD="" SET_SBX=0 SET_CONSOLE=0 NO_S3=0 FORCE=0 QUIET=0
while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN="${2:?--domain needs a value}"; shift 2 ;;
    --email) EMAIL="${2:?--email needs a value}"; shift 2 ;;
    --sbx-domain) SBX_DOMAIN="${2-}"; SET_SBX=1; shift 2 ;;
    --console-domain) CONSOLE_DOMAIN="${2-}"; SET_CONSOLE=1; shift 2 ;;
    --private-ip) PRIVATE_IP="${2:?--private-ip needs a value}"; shift 2 ;;
    --version) VERSION="${2:?--version needs a value}"; shift 2 ;;
    --build) BUILD=1; shift ;;
    --no-build) BUILD=0; shift ;;
    --source-version) SOURCE_VERSION="${2:?--source-version needs a value}"; shift 2 ;;
    --no-s3) NO_S3=1; shift ;;
    --force) FORCE=1; shift ;;
    --quiet) QUIET=1; shift ;;
    -h|--help) usage 0 ;;
    *) echo "setup.sh: unknown argument: $1" >&2; usage 2 ;;
  esac
done

say() { [ "$QUIET" = 1 ] || echo "$@"; }

# ── .env editing (awk, so it behaves the same with GNU and BSD tools) ─────
env_get() {
  [ -f "$ENV_FILE" ] || return 0
  K="$1" awk -F= '
    $1 == ENVIRON["K"] { v = substr($0, length($1) + 2); found = 1 }
    END {
      if (!found) exit
      q = substr(v, 1, 1)
      if (length(v) >= 2 && (q == "\"" || q == "\047") && substr(v, length(v), 1) == q) v = substr(v, 2, length(v) - 2)
      print v
    }' "$ENV_FILE"
}
or_else() { local v; v="$(env_get "$1")"; printf '%s' "${v:-$2}"; }
env_has() { [ -f "$ENV_FILE" ] && grep -q "^$1=" "$ENV_FILE"; }
env_set() {
  local tmp="$ENV_FILE.tmp.$$"
  K="$1" V="$2" awk -F= '
    $1 == ENVIRON["K"] { if (!done) print ENVIRON["K"] "=" ENVIRON["V"]; done = 1; next }
    { print }
    END { if (!done) print ENVIRON["K"] "=" ENVIRON["V"] }' "$ENV_FILE" > "$tmp"
  chmod 600 "$tmp"; mv "$tmp" "$ENV_FILE"
}
env_del() {
  env_has "$1" || return 0
  local tmp="$ENV_FILE.tmp.$$"
  K="$1" awk -F= '$1 != ENVIRON["K"]' "$ENV_FILE" > "$tmp"
  chmod 600 "$tmp"; mv "$tmp" "$ENV_FILE"
}

# ── Random values, from /dev/urandom (no openssl needed) ──────────────────
rand_hex() { head -c "$1" /dev/urandom | od -An -tx1 -v | tr -d ' \n'; }
rand_b64url() { head -c "$1" /dev/urandom | base64 | tr -d '\n=' | tr '+/' '-_'; }

# ── Addresses ─────────────────────────────────────────────────────────────
is_ipv4() {
  local IFS=. a
  # shellcheck disable=SC2086
  set -- $1
  [ $# -eq 4 ] || return 1
  for a in "$@"; do
    case "$a" in ''|*[!0-9]*) return 1 ;; esac
    [ "$a" -le 255 ] || return 1
  done
}
is_private_ipv4() {
  case "$1" in
    10.*|192.168.*) return 0 ;;
    172.1[6-9].*|172.2[0-9].*|172.3[01].*) return 0 ;;
    100.6[4-9].*|100.[7-9][0-9].*|100.1[01][0-9].*|100.12[0-7].*) return 0 ;;
  esac
  return 1
}
detect_ip() {
  local ip=""
  if command -v ip >/dev/null 2>&1; then
    ip=$(ip -4 -o route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") { print $(i + 1); exit }}')
  fi
  if [ -z "$ip" ] && command -v hostname >/dev/null 2>&1; then
    ip=$(hostname -I 2>/dev/null | awk '{print $1}')
  fi
  printf '%s' "$ip"
}

# Same defaults as docker-compose.yml, so a value equal to one can be dropped.
derived() {
  local d="$1" ip="$2"
  case "$3" in
    PT_PUBLIC_API_URL|PT_AUTH_BASE_URL) printf 'https://%s' "$d" ;;
    PT_API_HOST) printf '%s' "$d" ;;
    PT_POSTGRES_BIND|PT_S3_BIND) printf '%s' "${ip:-127.0.0.1}" ;;
    PT_CP_ADVERTISE_IP) printf '%s' "$ip" ;;
    PT_S3_ENDPOINT) printf 'http://%s:%s' "${ip:-s3}" "$(or_else PT_S3_PORT 9000)" ;;
    PT_EDGE_DATABASE_URL)
      printf 'postgres://%s:%s@%s:%s/%s' \
        "$(or_else POSTGRES_USER platinum)" "$(env_get POSTGRES_PASSWORD)" \
        "${ip:-postgres}" "$(or_else PT_POSTGRES_PORT 5432)" \
        "$(or_else POSTGRES_DB platinum)" ;;
  esac
}
DERIVED_KEYS="PT_PUBLIC_API_URL PT_AUTH_BASE_URL PT_API_HOST PT_POSTGRES_BIND PT_S3_BIND PT_CP_ADVERTISE_IP PT_S3_ENDPOINT PT_EDGE_DATABASE_URL"

# ── Validate ──────────────────────────────────────────────────────────────
[ -n "$DOMAIN" ] || DOMAIN="$(env_get PT_DOMAIN)"
[ -n "$DOMAIN" ] || die "--domain is required (the API hostname, e.g. api.example.com)"
case "$DOMAIN" in
  http://*) ;;
  https://*) DOMAIN="${DOMAIN#https://}" ;;
esac
DOMAIN="${DOMAIN%/}"
case "${DOMAIN#http://}" in
  *[!A-Za-z0-9.:-]*|'') die "--domain: not a hostname: $DOMAIN" ;;
esac
[ "$DOMAIN" != "api.example.com" ] || die "--domain: api.example.com is the placeholder; use your own hostname"
[ -z "$EMAIL" ] || case "$EMAIL" in *@*.*) ;; *) die "--email: not an email address: $EMAIL" ;; esac
[ -z "$PRIVATE_IP" ] || is_ipv4 "$PRIVATE_IP" || die "--private-ip: not an IPv4 address: $PRIVATE_IP"

# ── Create or open .env ───────────────────────────────────────────────────
umask 077
NEW=0
if [ ! -f "$ENV_FILE" ]; then
  NEW=1
  cat > "$ENV_FILE" <<'EOF'
# Platinum control plane settings, written by setup.sh. Safe to edit by hand:
# re-running setup.sh keeps every value here and never rotates a secret. Every
# setting, including the ones derived from these, is documented in env.example.
# Never commit this file.
EOF
fi
chmod 600 "$ENV_FILE"

OLD_DOMAIN="$(env_get PT_DOMAIN)"
OLD_IP="$(env_get PT_PRIVATE_IP)"

# Drop explicit values that only repeat what compose derives from the current
# PT_DOMAIN / PT_PRIVATE_IP (an .env made from env.example has them), so a new
# --domain or --private-ip below is not shadowed by a stale copy.
if [ -n "$OLD_DOMAIN" ]; then
  for k in $DERIVED_KEYS; do
    if env_has "$k"; then
      v="$(env_get "$k")"
      if [ -z "$v" ] || [ "$v" = "$(derived "$OLD_DOMAIN" "$OLD_IP" "$k")" ]; then env_del "$k"; fi
    fi
  done
fi

# Plain-HTTP API on a private address (http://10.0.0.5): compose cannot derive
# these from a URL, so they are written out.
case "$DOMAIN" in
  http://*)
    env_set PT_PUBLIC_API_URL "$DOMAIN"; env_set PT_AUTH_BASE_URL "$DOMAIN"
    env_set PT_API_HOST "${DOMAIN#http://}" ;;
esac

set_if_absent() { if [ -z "$(env_get "$1")" ]; then env_set "$1" "$2"; fi; }

env_set PT_DOMAIN "$DOMAIN"
[ "$SET_SBX" = 0 ] || env_set PT_SBX_DOMAIN "$SBX_DOMAIN"
if [ "$SET_CONSOLE" = 1 ]; then
  CONSOLE_DOMAIN="${CONSOLE_DOMAIN#https://}"; CONSOLE_DOMAIN="${CONSOLE_DOMAIN%/}"
  # Compose derives https://<PT_CONSOLE_DOMAIN>. A plain-HTTP console needs its
  # origin written out, or sign-in answers INVALID_ORIGIN.
  old_console="$(env_get PT_CONSOLE_DOMAIN)"
  case "$old_console" in
    http://*) [ "$(env_get PT_PUBLIC_APP_ORIGIN)" != "$old_console" ] || env_del PT_PUBLIC_APP_ORIGIN ;;
  esac
  env_set PT_CONSOLE_DOMAIN "$CONSOLE_DOMAIN"
  case "$CONSOLE_DOMAIN" in http://*) set_if_absent PT_PUBLIC_APP_ORIGIN "$CONSOLE_DOMAIN" ;; esac
fi
if [ "$SET_SBX" = 1 ]; then
  SBX_DOMAIN="${SBX_DOMAIN#https://}"; SBX_DOMAIN="${SBX_DOMAIN%/}"
  # http://<name>: previews over plain HTTP, for a private network without TLS.
  case "$SBX_DOMAIN" in
    http://*) SBX_DOMAIN="${SBX_DOMAIN#http://}"
      env_set PT_SBX_HTTP_SITE "http://*.$SBX_DOMAIN"; env_set PT_SBX_PUBLIC_PORT 80 ;;
    *) if [ -n "$(env_get PT_SBX_HTTP_SITE)" ]; then env_del PT_SBX_HTTP_SITE; env_del PT_SBX_PUBLIC_PORT; fi ;;
  esac
  env_set PT_SBX_DOMAIN "$SBX_DOMAIN"
fi
[ "$SET_CONSOLE" = 0 ] || env_set PT_CONSOLE_DOMAIN "$CONSOLE_DOMAIN"
if [ -n "$EMAIL" ]; then
  # Let's Encrypt refuses contact addresses on reserved domains: leave it unset.
  case "$(echo "${EMAIL#*@}" | tr '[:upper:]' '[:lower:]')" in
    example.com|example.net|example.org|*.example|*.test|*.invalid|*.localhost|localhost) ;;
    *) env_set PT_ACME_EMAIL "$EMAIL" ;;
  esac
  admins="$(env_get PT_ADMIN_EMAILS)"
  case ",$(echo "$admins" | tr -d ' ' | tr '[:upper:]' '[:lower:]')," in
    *",$(echo "$EMAIL" | tr '[:upper:]' '[:lower:]'),"*) ;;
    *) env_set PT_ADMIN_EMAILS "${admins:+$admins,}$EMAIL" ;;
  esac
fi

# Compose warns about an unset variable even inside ${VAR:+...}: keep the key.
env_has PT_ACME_EMAIL || env_set PT_ACME_EMAIL ""

# Private address: hosts reach Postgres, the bundled S3 store and the control
# channel allowlist on it.
IP_NOTE=""
if [ -n "$PRIVATE_IP" ]; then
  env_set PT_PRIVATE_IP "$PRIVATE_IP"
elif [ -z "$OLD_IP" ]; then
  # An address in --domain is the one hosts are given. The default route can be
  # on another network of this machine.
  PRIVATE_IP="${DOMAIN#http://}"; PRIVATE_IP="${PRIVATE_IP%:*}"
  { is_ipv4 "$PRIVATE_IP" && is_private_ipv4 "$PRIVATE_IP"; } || PRIVATE_IP="$(detect_ip)"
  [ -n "$PRIVATE_IP" ] || die "could not detect this machine's address; pass --private-ip"
  env_set PT_PRIVATE_IP "$PRIVATE_IP"
  IP_NOTE="detected"
fi
PRIVATE_IP="$(env_get PT_PRIVATE_IP)"

# ── Images ────────────────────────────────────────────────────────────────
# Build mode is remembered as COMPOSE_FILE, so plain `docker compose` commands
# pick up docker-compose.build.yml with no -f flags. Any other file listed there
# (docker-compose.single-server.yml) is kept, after the base and build files.
compose_files="$(env_get COMPOSE_FILE)"
EXTRA_FILES="$(printf '%s' "$compose_files" | awk -v RS=: '$0 != "" && $0 != "docker-compose.yml" && $0 != "docker-compose.build.yml" { printf "%s%s", (n++ ? ":" : ""), $0 }')"
if [ -z "$BUILD" ]; then
  case ":$compose_files:" in *:docker-compose.build.yml:*) BUILD=1 ;; *) BUILD=0 ;; esac
fi
compose_files="docker-compose.yml"
[ "$BUILD" = 0 ] || compose_files="$compose_files:docker-compose.build.yml"
[ -z "$EXTRA_FILES" ] || compose_files="$compose_files:$EXTRA_FILES"
if [ "$compose_files" = docker-compose.yml ]; then env_del COMPOSE_FILE; else env_set COMPOSE_FILE "$compose_files"; fi
if [ "$BUILD" = 1 ]; then
  env_set PLATINUM_VERSION local
  # The stamp for the image and its host agent, as git:<12 hex>: the server
  # serves the host bundle only when the agent carries exactly this stamp.
  if [ -z "$SOURCE_VERSION" ] && command -v git >/dev/null 2>&1 && git -C "$HERE" rev-parse --git-dir >/dev/null 2>&1; then
    SOURCE_VERSION="git:$(git -C "$HERE" rev-parse --short=12 HEAD)"
  fi
  [ -z "$SOURCE_VERSION" ] || case "$SOURCE_VERSION" in
    git:[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) ;;
    *) die "--source-version: must be git:<12 hex digits> (got $SOURCE_VERSION)" ;;
  esac
  if [ -n "$SOURCE_VERSION" ]; then env_set PT_VERSION "$SOURCE_VERSION"
  elif [ -z "$(env_get PT_VERSION)" ]; then die "not a git checkout: pass --source-version git:<12 hex commit>"; fi
else
  env_del PT_VERSION
  if [ -z "$VERSION" ] && command -v git >/dev/null 2>&1 && git -C "$HERE" rev-parse --git-dir >/dev/null 2>&1; then
    t="$(git -C "$HERE" describe --tags --exact-match HEAD 2>/dev/null || true)"
    case "$t" in v[0-9]*.[0-9]*.[0-9]*) VERSION="${t#v}" ;; esac
  fi
  [ -n "$VERSION" ] || VERSION="$(env_get PLATINUM_VERSION)"
  [ "$VERSION" != local ] || VERSION=""
  [ -n "$VERSION" ] || die "--version is required: a release such as 1.2.3, or edge (see README.md)"
  VERSION="${VERSION#v}"
  # A release number is checked strictly; anything else must be a valid image
  # tag (edge, sha-<12 hex>, or your own build pushed to a mirror).
  case "$VERSION" in
    [0-9]*) printf '%s' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' \
              || die "--version: not a release number (X.Y.Z): $VERSION" ;;
    *) printf '%s' "$VERSION" | grep -Eq '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$' \
              || die "--version: not an image tag: $VERSION" ;;
  esac
  env_set PLATINUM_VERSION "$VERSION"
fi

set_if_absent PT_PRODUCTION 1
# Your PT_ADMIN_EMAILS can always sign up; everyone else needs an invite.
env_has PT_SIGNUP_MODE || env_set PT_SIGNUP_MODE invite-only

# Optional services, as compose profiles: `docker compose up -d` then starts them
# with no --profile flag. The bundled S3 store is on unless you bring your own.
profiles="$(env_get COMPOSE_PROFILES)"
if ! env_has COMPOSE_PROFILES; then
  if [ "$NEW" = 1 ] || [ -z "$(env_get PT_S3_ENDPOINT)" ]; then profiles="s3"; fi
fi
has_profile() { case ",$profiles," in *",$1,"*) return 0 ;; esac; return 1; }
add_profile() { has_profile "$1" || profiles="${profiles:+$profiles,}$1"; }
del_profile() { profiles="$(echo ",$profiles," | sed "s/,$1,/,/g; s/^,//; s/,$//")"; }
[ "$NO_S3" = 0 ] || del_profile s3
if [ -n "$(env_get PT_CONSOLE_DOMAIN)" ]; then add_profile console; else del_profile console; fi
env_set COMPOSE_PROFILES "$profiles"

# ── Secrets: generated once, kept on every later run (unless --force) ─────
GENERATED="" KEPT=""
secret() {
  local k="$1" v="$2"
  if [ "$FORCE" = 1 ] || [ -z "$(env_get "$k")" ]; then
    env_set "$k" "$v"; GENERATED="$GENERATED $k"
  else
    KEPT="$KEPT $k"
  fi
}
secret POSTGRES_PASSWORD "$(rand_hex 24)"
secret ADMIN_TOKEN "$(rand_hex 32)"
secret EDGE_HMAC_SECRET "$(rand_hex 32)"
secret EDGE_HINT_SECRET "$(rand_hex 32)"
secret PT_BAUTH_SECRET "$(rand_hex 32)"
secret PT_SIG_PRIVATE_KEY "$(rand_b64url 32)"
secret PT_CACHE_GRANT_PRIVATE_KEY "$(rand_b64url 32)"
set_if_absent PT_CACHE_GRANT_ACTIVE_KID K1
secret PT_SECRETS_KEY "$(rand_hex 32)"
set_if_absent PT_SECRETS_ACTIVE_KID K1
secret "PT_SECRETS_KEY_$(env_get PT_SECRETS_ACTIVE_KID)" "$(rand_hex 32)"
secret PT_VSOCK_PROXY_TOKEN "$(rand_hex 32)"
if has_profile s3; then
  set_if_absent PT_S3_REGION us-east-1
  set_if_absent PT_S3_BUCKET platinum
  secret PT_S3_ACCESS_KEY "$(rand_hex 16)"
  secret PT_S3_SECRET_KEY "$(rand_hex 32)"
fi
# Drives keep file contents in object storage, so they come with it: the bundled
# store, or your own once its settings are in .env.
if [ -n "$(env_get PT_S3_BUCKET)" ] && [ -n "$(env_get PT_S3_ACCESS_KEY)" ] && { has_profile s3 || [ -n "$(env_get PT_S3_ENDPOINT)" ]; }; then
  secret PT_SHAREDFS_FILES_TOKEN "$(rand_hex 32)"
  add_profile drives
else
  # Not deleted: it is the key of any Drives this install already has.
  del_profile drives
fi
env_set COMPOSE_PROFILES "$profiles"

# The console and the API on sibling names share the session cookie, which the
# console's terminal needs (it connects to the API directly).
console="$(env_get PT_CONSOLE_DOMAIN)"
if [ -n "$console" ] && ! env_has PT_COOKIE_DOMAIN; then
  api_parent="${DOMAIN#*.}" console_parent="${console#*.}"
  case "$DOMAIN" in http://*) api_parent="" ;; esac
  if [ -n "$api_parent" ] && [ "$api_parent" = "$console_parent" ] && [ "$api_parent" != "$DOMAIN" ] \
     && case "$api_parent" in *.*) true ;; *) false ;; esac; then
    env_set PT_COOKIE_DOMAIN ".$api_parent"
  fi
fi

# ── Report ────────────────────────────────────────────────────────────────
say "Wrote $ENV_FILE"
say "  domain:     $DOMAIN"
say "  previews:   $(or_else PT_SBX_DOMAIN '(off: pass --sbx-domain)')"
say "  console:    $(or_else PT_CONSOLE_DOMAIN '(off: pass --console-domain)')"
say "  private IP: $PRIVATE_IP${IP_NOTE:+ ($IP_NOTE)}"
if [ "$BUILD" = 1 ]; then
  say "  images:     built from this checkout ($(env_get PT_VERSION))"
else
  say "  images:     $(or_else PT_API_IMAGE ghcr.io/kortix-ai/platinum-api), $(or_else PT_WEB_IMAGE ghcr.io/kortix-ai/platinum-web) at :$(env_get PLATINUM_VERSION)"
  printf '%s' "$(env_get PLATINUM_VERSION)" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' \
    || say "              (not a pinned release: pass --version X.Y.Z for production)"
fi
say "  profiles:   $(or_else COMPOSE_PROFILES '(none)')"
[ -z "$GENERATED" ] || say "  generated:  ${GENERATED# }"
[ -z "$KEPT" ] || say "  kept:       ${KEPT# }"
# The single-server override publishes nothing on PT_PRIVATE_IP.
case ":$compose_files:" in *:docker-compose.single-server.yml:*) PUBLISHED=0 ;; *) PUBLISHED=1 ;; esac
if [ "$PUBLISHED" = 1 ] && ! is_private_ipv4 "$PRIVATE_IP" && [ "$PRIVATE_IP" != "127.0.0.1" ]; then
  say ""
  s3note=""; if has_profile s3; then s3note=", the S3 store (:$(or_else PT_S3_PORT 9000))"; fi
  if has_profile drives; then s3note="$s3note, Drive metadata (:7600, :7601)"; fi
  say "NOTE: $PRIVATE_IP is a public address. Postgres (:$(or_else PT_POSTGRES_PORT 5432))$s3note"
  say "are published on it so sandbox hosts can reach them. Docker-published ports bypass ufw:"
  say "allow only your hosts in the DOCKER-USER chain, or use a private network (WireGuard,"
  say "Tailscale) and re-run with --private-ip."
fi
