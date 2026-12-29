#!/usr/bin/env bash
# Installs the Platinum control plane on a fresh Ubuntu x86_64 machine, in one command:
#
#   curl -fsSL https://raw.githubusercontent.com/kortix-ai/platinum/main/infra/compose/install.sh \
#     | bash -s -- --domain api.example.com --email you@example.com
#
# It installs Docker if missing, fetches the repository, writes infra/compose/.env
# with setup.sh, starts the stack, creates the bucket in the bundled object store,
# creates your account and an API key, and prints the command that enrolls a
# sandbox host. Safe to re-run: setup.sh keeps every secret, the account and the
# API key are kept, and only the host enrollment command is new each time.
# Re-running with a newer --version upgrades. The closing summary (URLs and the
# host enrollment command, no password or key) is saved next to --dir, root-only.
#
# Options:
#   --domain NAME          API hostname; its DNS must point at this machine (first run)
#   --email ADDRESS        your account, and the Let's Encrypt contact (first run)
#   --version TAG          image tag: a release X.Y.Z, edge, or sha-<12 hex>
#                          (default: the version already installed, else the latest
#                          release, else edge)
#   --build                build the images from the checkout instead of pulling
#                          them (setup.sh --build); --version then picks the commit,
#                          and a re-run without it rebuilds the checkout as it is,
#                          skipping the build when nothing changed
#   --source-version git:<12 hex>  the commit a --build image is stamped with
#                          (default: the checkout's)
#   --sbx-domain NAME      preview URLs <port>-<sandbox>.NAME (needs *.NAME pointing here)
#   --console-domain NAME  the web console on NAME (needs NAME pointing here)
#   --private-ip IP        the address sandbox hosts reach this machine on
#                          (default: the address of the default route)
#   --no-s3                no bundled object store (bring your own, see the docs)
#   --region NAME          the region enrolled hosts join (default eu-west)
#   --dir PATH             where the repository goes (default /opt/platinum-control-plane,
#                          or /opt/platinum when the control plane is already there)
#   --yes                  install Docker and packages without asking
set -euo pipefail

REPO_URL="${PT_INSTALL_REPO_URL:-https://github.com/kortix-ai/platinum.git}"
OPT="${PT_INSTALL_OPT:-/opt}"

usage() {
  local self="${BASH_SOURCE[0]:-}"
  if [ -f "$self" ]; then sed -n '2,35p' "$self" | sed 's/^# \{0,1\}//'
  else echo "usage: install.sh --domain api.example.com --email you@example.com [--version X.Y.Z] [options] (see infra/compose/install.sh)"; fi
  exit "${1:-0}"
}

if [ -t 1 ]; then B=$'\033[1m' R=$'\033[31m' G=$'\033[32m' Y=$'\033[33m' N=$'\033[0m'; else B="" R="" G="" Y="" N=""; fi
step() { echo; echo "${B}==> $*${N}"; }
warn() { echo "${Y}warning:${N} $*" >&2; }
die() { echo "${R}error:${N} $*" >&2; exit 1; }

# Everything runs inside main, called on the last line: with `curl | bash` the
# script arrives on stdin, so bash must read all of it before any command (apt,
# sudo, docker exec) can consume the rest as its own input.
main() {
HAVE_SRC_VERSION=0 DIR="" VERSION="" REGION=eu-west YES=0 EMAIL="" BUILD=0
SETUP_ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --domain|--sbx-domain|--console-domain|--private-ip) SETUP_ARGS+=("$1" "${2:?$1 needs a value}"); shift 2 ;;
    --email) EMAIL="${2:?--email needs a value}"; SETUP_ARGS+=(--email "$2"); shift 2 ;;
    --no-s3) SETUP_ARGS+=(--no-s3); shift ;;
    --version) VERSION="${2:?--version needs a value}"; VERSION="${VERSION#v}"; shift 2 ;;
    --build) BUILD=1; shift ;;
    --source-version) HAVE_SRC_VERSION=1; SETUP_ARGS+=(--source-version "${2:?--source-version needs a value}"); shift 2 ;;
    --region) REGION="${2:?--region needs a value}"; shift 2 ;;
    --dir) DIR="${2:?--dir needs a value}"; shift 2 ;;
    --yes|-y) YES=1; shift ;;
    -h|--help) usage 0 ;;
    *) echo "install.sh: unknown argument: $1 (see --help)" >&2; exit 2 ;;
  esac
done
case "$REGION" in *[!a-z0-9-]*|'') die "--region: lowercase letters, digits and dashes only: $REGION" ;; esac

# /opt/platinum is a sandbox host's directory: its installer replaces what is in it.
# So a control plane gets one of its own, and both fit on one machine. A control plane
# (or a source tree) that is already in /opt/platinum is used where it is.
if [ -z "$DIR" ]; then
  DIR="$OPT/platinum-control-plane"
  [ -f "$DIR/infra/compose/.env" ] || [ ! -f "$OPT/platinum/infra/compose/setup.sh" ] || DIR="$OPT/platinum"
fi

# --dir may hold a Platinum source tree without .git (an extracted tarball):
# it is used as it is. Any other non-empty directory is refused here, before
# anything is installed.
NOGIT=0
if [ ! -d "$DIR/.git" ] && [ -n "$(ls -A "$DIR" 2>/dev/null)" ]; then
  [ -f "$DIR/infra/compose/setup.sh" ] || die "$DIR exists and is not a Platinum checkout or source tree (no infra/compose/setup.sh); pick another --dir"
  NOGIT=1
  [ "$BUILD" = 0 ] || [ "$HAVE_SRC_VERSION" = 1 ] || [ -f "$DIR/infra/compose/.env" ] \
    || die "$DIR is not a git checkout: with --build, pass --source-version git:<12 hex> (the commit the tree was taken from)"
fi

# ── This machine ──────────────────────────────────────────────────────────
step "Checking this machine"
[ "$(uname -s)" = Linux ] || die "the control plane installer runs on Linux"
case "$(uname -m)" in x86_64|amd64) ;; *) die "the published images are linux/amd64 only (this machine is $(uname -m))" ;; esac
if [ -r /etc/os-release ]; then
  # Read in a subshell: os-release sets VERSION, which would replace --version.
  # shellcheck disable=SC1091
  os="$(. /etc/os-release; printf '%s|%s' "${ID:-}" "${PRETTY_NAME:-unknown}")"
  case "${os%%|*}" in ubuntu|debian) echo "${os#*|}" ;; *) warn "tested on Ubuntu; this is ${os#*|}. Continuing." ;; esac
fi

SUDO=()
if [ "$(id -u)" -ne 0 ]; then
  command -v sudo >/dev/null 2>&1 || die "run as root, or install sudo"
  SUDO=(sudo)
  sudo -v || die "sudo is needed to install packages and run Docker"
fi
as_root() { ${SUDO[@]+"${SUDO[@]}"} "$@"; }

confirm() {
  [ "$YES" = 1 ] && return 0
  { [ -r /dev/tty ] && : </dev/tty; } 2>/dev/null || die "$1 Re-run with --yes to allow it."
  local a
  printf '%s [Y/n] ' "$1" > /dev/tty
  read -r a < /dev/tty || a=n
  case "$a" in ''|y|Y|yes|YES) return 0 ;; esac
  die "cancelled"
}

missing=()
for c in git curl jq; do command -v "$c" >/dev/null 2>&1 || missing+=("$c"); done
if [ ${#missing[@]} -gt 0 ]; then
  command -v apt-get >/dev/null 2>&1 || die "missing ${missing[*]}; install them and re-run"
  confirm "Install ${missing[*]} with apt-get?"
  as_root apt-get update -qq
  as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${missing[@]}" ca-certificates >/dev/null
fi

docker_ok() { as_root docker compose version >/dev/null 2>&1 && as_root docker info >/dev/null 2>&1; }
if ! docker_ok; then
  confirm "Docker Engine with the Compose plugin is not installed. Install it now (get.docker.com)?"
  step "Installing Docker"
  if ! curl -fsSL https://get.docker.com | as_root sh; then
    warn "get.docker.com failed; trying the distribution's packages"
    as_root apt-get update -qq
    as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker.io docker-compose-v2
  fi
  as_root systemctl enable --now docker >/dev/null 2>&1 || true
  docker_ok || die "Docker is installed but 'docker compose' does not work; see the output above"
fi
# Plain `docker` when this user may use it, else through sudo.
if docker info >/dev/null 2>&1; then DOCKER=(docker); else DOCKER=(${SUDO[@]+"${SUDO[@]}"} docker); fi
echo "$("${DOCKER[@]}" --version), $("${DOCKER[@]}" compose version)"

COMPOSE_DIR="$DIR/infra/compose"
ENV_FILE="$COMPOSE_DIR/.env"
# The account and API key this installer created: mode 600, never committed (*.env).
CREDS="$COMPOSE_DIR/admin.env"
env_get() { [ -f "$1" ] || return 0; K="$2" awk -F= '$1 == ENVIRON["K"] { v = substr($0, length($1) + 2) } END { print v }' "$1"; }
cred_set() {
  local tmp="$CREDS.tmp.$$"
  ( umask 077; touch "$CREDS"
    K="$1" V="$2" awk -F= '$1 == ENVIRON["K"] { print ENVIRON["K"] "=" ENVIRON["V"]; d = 1; next } { print }
      END { if (!d) print ENVIRON["K"] "=" ENVIRON["V"] }' "$CREDS" > "$tmp" )
  chmod 600 "$tmp"; mv "$tmp" "$CREDS"
}

# ── Version and repository ────────────────────────────────────────────────
# The checkout and the images are the same version: a release X.Y.Z is tag
# vX.Y.Z, edge is main, sha-<12 hex> is that commit.
# A --build install (PLATINUM_VERSION=local) stays one: --version then only
# picks the commit to build, and without it the checkout is rebuilt as it is.
installed="$(env_get "$ENV_FILE" PLATINUM_VERSION)"
if [ "$installed" = local ]; then BUILD=1; installed=""; fi
KEEP_CHECKOUT=0
[ "$BUILD" = 0 ] || [ -n "$VERSION" ] || { [ ! -d "$DIR/.git" ] && [ "$NOGIT" = 0 ]; } || KEEP_CHECKOUT=1
if [ -z "$VERSION" ]; then VERSION="$installed"; fi
if [ -z "$VERSION" ] && [ "$KEEP_CHECKOUT" = 0 ]; then
  gh="$(printf '%s' "$REPO_URL" | sed -nE 's#^https://github\.com/([^/]+/[^/.]+)(\.git)?/?$#\1#p')"
  if [ -n "$gh" ]; then
    # The newest vX.Y.Z release: the repository publishes other releases too.
    tag="$(curl -fsSL --max-time 10 "https://api.github.com/repos/$gh/releases?per_page=100" 2>/dev/null \
      | jq -r '[.[] | select((.draft or .prerelease) | not) | .tag_name | select(test("^v[0-9]+\\.[0-9]+\\.[0-9]+$"))][0] // empty' 2>/dev/null || true)"
    [ -z "$tag" ] || VERSION="${tag#v}"
  fi
  [ -n "$VERSION" ] || VERSION=edge
fi
case "$VERSION" in
  '') REF=HEAD ;;
  [0-9]*.[0-9]*.[0-9]*) REF="v$VERSION" ;;
  edge) REF=main ;;
  sha-[0-9a-f]*) REF="${VERSION#sha-}" ;;
  *) die "--version: a release X.Y.Z, edge, or sha-<12 hex> (got $VERSION)" ;;
esac

# A remote serves a branch or tag by name; an abbreviated commit is found in main's history.
checkout_ref() {
  case "$VERSION" in
    sha-*) git -C "$DIR" fetch -q origin main || die "cannot fetch main from $REPO_URL"
           git -C "$DIR" checkout -q --detach "$REF" || die "commit $REF is not on main" ;;
    *) git -C "$DIR" fetch -q --depth 1 origin "$REF" || die "cannot fetch $REF from $REPO_URL"
       git -C "$DIR" checkout -q --detach FETCH_HEAD ;;
  esac
}
if [ "$NOGIT" = 1 ]; then
  step "Using the source tree in $DIR (not a git checkout)"
elif [ "$KEEP_CHECKOUT" = 1 ]; then
  step "Building the checkout in $DIR as it is (pass --version to fetch another)"
else
step "Fetching $REPO_URL at $REF into $DIR"
if [ -d "$DIR/.git" ]; then
  git -C "$DIR" diff --quiet HEAD -- || die "$DIR has local changes to tracked files (git -C $DIR status). Commit or revert them, then re-run."
  checkout_ref
elif [ -e "$DIR" ] && [ -n "$(ls -A "$DIR" 2>/dev/null)" ]; then
  die "$DIR exists and is not a Platinum checkout; pick another --dir"
else
  as_root mkdir -p "$DIR"
  [ ${#SUDO[@]} -eq 0 ] || as_root chown "$(id -u):$(id -g)" "$DIR"
  git -C "$DIR" init -q
  git -C "$DIR" remote add origin "$REPO_URL"
  checkout_ref
fi
fi
[ "$NOGIT" = 1 ] || echo "at $(git -C "$DIR" rev-parse --short HEAD)"
[ -x "$COMPOSE_DIR/setup.sh" ] || die "$REF has no infra/compose/setup.sh; pick a newer --version"

# ── .env ──────────────────────────────────────────────────────────────────
step "Writing $ENV_FILE"
if [ -z "$EMAIL" ] && [ -z "$(env_get "$CREDS" PT_ADMIN_EMAIL)" ] && [ -z "$(env_get "$ENV_FILE" PT_ADMIN_EMAILS)" ]; then
  die "--email is required on the first run (your account)"
fi
if [ "$BUILD" = 1 ]; then
  PT_ENV_FILE="$ENV_FILE" bash "$COMPOSE_DIR/setup.sh" ${SETUP_ARGS[@]+"${SETUP_ARGS[@]}"} --build
  VERSION="$(env_get "$ENV_FILE" PT_VERSION)"
else
  PT_ENV_FILE="$ENV_FILE" bash "$COMPOSE_DIR/setup.sh" ${SETUP_ARGS[@]+"${SETUP_ARGS[@]}"} --version "$VERSION"
fi

DOMAIN="$(env_get "$ENV_FILE" PT_DOMAIN)"
API_URL="$(env_get "$ENV_FILE" PT_PUBLIC_API_URL)"
case "$DOMAIN" in http://*) API_URL="${API_URL:-$DOMAIN}" ;; *) API_URL="${API_URL:-https://$DOMAIN}" ;; esac
PROFILES="$(env_get "$ENV_FILE" COMPOSE_PROFILES)"
has_profile() { case ",$PROFILES," in *",$1,"*) return 0 ;; esac; return 1; }
api_host="$(printf '%s' "$API_URL" | sed -E 's#^https?://##; s#[:/].*$##')"
if ! printf '%s' "$api_host" | grep -qE '^[0-9.]+$' && command -v getent >/dev/null 2>&1 && ! getent ahostsv4 "$api_host" >/dev/null 2>&1; then
  warn "$api_host does not resolve yet. Point its DNS A record at this machine: the certificate cannot be issued until it does."
fi

# ── Start ─────────────────────────────────────────────────────────────────
dc() { (cd "$COMPOSE_DIR" && "${DOCKER[@]}" compose "$@"); }
compose_fail() {
  echo >&2
  dc ps -a >&2 || true
  dc logs --tail 40 migrate server >&2 2>/dev/null || true
  die "$1"
}
# The version a clean tree last built. A re-run only rebuilds when the source
# or the images changed; a tree with local changes always builds.
images_built() {
  "${DOCKER[@]}" image inspect platinum-api:local >/dev/null 2>&1 || return 1
  has_profile console && ! "${DOCKER[@]}" image inspect platinum-web:local >/dev/null 2>&1 && return 1
  return 0
}
if [ "$BUILD" = 1 ]; then
  built="$(env_get "$CREDS" PT_BUILT_VERSION)"
  if [ "$NOGIT" = 0 ] && git -C "$DIR" diff --quiet HEAD -- && [ "$built" = "$VERSION" ] && images_built; then
    step "Images already built at $VERSION; skipping the build"
  else
    step "Building the images from source ($VERSION)"
    dc build || compose_fail "cannot build the images"
    if [ "$NOGIT" = 0 ] && git -C "$DIR" diff --quiet HEAD --; then cred_set PT_BUILT_VERSION "$VERSION"; else cred_set PT_BUILT_VERSION ""; fi
  fi
else
  step "Pulling the images"
  dc pull -q || compose_fail "cannot pull the images at $VERSION"
fi
step "Starting the stack (migrations run first)"
dc up -d --remove-orphans || compose_fail "docker compose up failed"

# The bundled store answers `weed shell` only once its master and filer are up,
# which takes a few seconds after start: list, create if absent, retry.
if has_profile s3; then
  bucket="$(env_get "$ENV_FILE" PT_S3_BUCKET)"; bucket="${bucket:-platinum}"
  step "Creating the bucket $bucket"
  weed() { printf '%s\n' "$1" | dc exec -T s3 weed shell 2>&1; }
  # The shell prints its "> " prompt before each answer line: ">   platinum<TAB>size:0".
  has_bucket() { weed s3.bucket.list | grep -E "^[>[:space:]]*$bucket([[:space:]]|\$)" >/dev/null; }
  ok=0
  for _ in $(seq 1 60); do
    if has_bucket; then ok=1; break; fi
    weed "s3.bucket.create -name $bucket" >/dev/null || true
    if has_bucket; then ok=1; break; fi
    sleep 2
  done
  [ "$ok" = 1 ] || compose_fail "could not create the bucket $bucket in the s3 service"
  echo "bucket $bucket ready"
fi

# Calls the API from inside the server container, so it works before DNS and
# TLS do. The request (credentials included) travels on stdin, never on a
# command line. Prints the HTTP status on the first line, then the body.
api() {
  jq -nc --arg m "$1" --arg p "$2" --arg t "${3-}" --arg b "${4-}" --arg o "$API_URL" '{m:$m,p:$p,t:$t,b:$b,o:$o}' |
    dc exec -T server bun -e '
      const q = JSON.parse(await Bun.stdin.text());
      const h = { "content-type": "application/json", origin: q.o };
      if (q.t) h.authorization = "Bearer " + q.t;
      try {
        const r = await fetch("http://127.0.0.1:3000" + q.p, { method: q.m, headers: h, body: q.b || undefined });
        console.log(r.status); console.log(await r.text());
      } catch (e) { console.log(0); console.log(String(e)); }' 2>/dev/null
}
# Signs up (or in) and mints an API key, in one call: the session cookie never
# leaves the container. Prints {"status":..,"signup":..,"key":..,"error":..}.
mint_key() {
  jq -nc --arg e "$1" --arg p "$2" --arg c "$3" --arg o "$API_URL" '{e:$e,p:$p,c:($c=="1"),o:$o}' |
    dc exec -T server bun -e '
      const q = JSON.parse(await Bun.stdin.text());
      const base = "http://127.0.0.1:3000", h = { "content-type": "application/json", origin: q.o };
      const out = (o) => console.log(JSON.stringify(o));
      try {
        let r = await fetch(base + (q.c ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email"), { method: "POST", headers: h,
          body: JSON.stringify(q.c ? { email: q.e, password: q.p, name: q.e.split("@")[0] } : { email: q.e, password: q.p }) });
        if (r.status !== 200) { out({ status: r.status, error: (await r.text()).slice(0, 300) }); process.exit(0); }
        const cookie = r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
        r = await fetch(base + "/v1/auth/api-keys", { method: "POST", headers: { ...h, cookie }, body: JSON.stringify({ name: "install" }) });
        const body = await r.text();
        let key = ""; try { key = JSON.parse(body).token || ""; } catch {}
        out(key ? { status: 200, key } : { status: r.status, error: body.slice(0, 300) });
      } catch (e) { out({ status: 0, error: String(e) }); }' 2>/dev/null
}

ok=0
for _ in $(seq 1 120); do
  if [ "$(api GET /health | head -n1)" = 200 ]; then ok=1; break; fi
  sleep 2
done
[ "$ok" = 1 ] || compose_fail "the server did not become healthy"
echo "server healthy"

# ── Account and API key ───────────────────────────────────────────────────
step "Creating your account and an API key"
email="$(env_get "$CREDS" PT_ADMIN_EMAIL)"; email="${email:-$EMAIL}"
[ -n "$email" ] || email="$(env_get "$ENV_FILE" PT_ADMIN_EMAILS | cut -d, -f1 | tr -d ' ')"
password="$(env_get "$CREDS" PT_ADMIN_PASSWORD)"
key="$(env_get "$CREDS" PT_TOKEN)"
NEW_PASSWORD="" NEW_KEY="" NOTE=""
if [ -n "$key" ] && [ "$(api GET '/v1/sandboxes?limit=1' "$key" | head -n1)" = 200 ]; then
  echo "kept the API key in $CREDS"
else
  key="" create=0
  if [ -z "$password" ]; then
    password="$(head -c 18 /dev/urandom | base64 | tr '+/' 'Xy')"
    create=1
  fi
  r="$(mint_key "$email" "$password" "$create")"
  key="$(printf '%s' "$r" | jq -r '.key // empty' 2>/dev/null || true)"
  if [ "$create" = 1 ]; then
    if [ -n "$key" ]; then
      NEW_PASSWORD="$password"; cred_set PT_ADMIN_EMAIL "$email"; cred_set PT_ADMIN_PASSWORD "$password"
    else
      password=""
      NOTE="Could not create the account $email: $(printf '%s' "$r" | jq -r '.error // .status' 2>/dev/null). If it already exists, sign in to the console and create an API key there."
    fi
  elif [ -z "$key" ]; then
    NOTE="Could not sign in as $email with the password in $CREDS (changed?). Create an API key in the console."
  fi
  if [ -n "$key" ]; then
    NEW_KEY="$key"; cred_set PT_API_URL "$API_URL"; cred_set PT_TOKEN "$key"
    echo "API key created for $email"
  fi
fi
[ -z "$NOTE" ] || warn "$NOTE"

# ── Host enrollment command ───────────────────────────────────────────────
step "Minting a host enrollment command"
ADMIN_TOKEN="$(env_get "$ENV_FILE" ADMIN_TOKEN)"
r="$(api POST /v1/admin/hosts/bootstrap-tokens "$ADMIN_TOKEN" \
  "$(jq -nc --arg l "host-$(date -u +%Y%m%d-%H%M%S)" --arg r "$REGION" '{label:$l,region:$r}')")"
[ "$(printf '%s\n' "$r" | head -n1)" = 201 ] || die "could not mint a host enrollment command (HTTP $(printf '%s\n' "$r" | head -n1))"
HOST_CMD="$(printf '%s\n' "$r" | tail -n +2 | jq -r .install_command)"
HOST_EXP="$(printf '%s\n' "$r" | tail -n +2 | jq -r .expires_at)"

# ── Public endpoint ───────────────────────────────────────────────────────
step "Checking $API_URL/health"
PUBLIC_OK=0
for _ in $(seq 1 30); do
  if curl -fsS --max-time 5 -o /dev/null "$API_URL/health" 2>/dev/null; then PUBLIC_OK=1; break; fi
  sleep 3
done
[ "$PUBLIC_OK" = 0 ] || echo "reachable"

# ── Summary ───────────────────────────────────────────────────────────────
CONSOLE="$(env_get "$ENV_FILE" PT_CONSOLE_DOMAIN)"
SBX="$(env_get "$ENV_FILE" PT_SBX_DOMAIN)"
console_line="off (re-run with --console-domain app.example.com)"
[ -z "$CONSOLE" ] || console_line="https://$CONSOLE"
case "$CONSOLE" in http://*) console_line="$CONSOLE" ;; esac
previews_line="off (re-run with --sbx-domain sbx.example.com)"
[ -z "$SBX" ] || previews_line="https://<port>-<sandbox>.$SBX"
[ -z "$(env_get "$ENV_FILE" PT_SBX_HTTP_SITE)" ] || previews_line="http://<port>-<sandbox>.$SBX"
cat <<EOF

${G}${B}Platinum control plane $VERSION is running.${N}

  API         $API_URL
  Console     $console_line
  Previews    $previews_line
  Account     $email
EOF
if [ -n "$NEW_PASSWORD" ]; then
  echo "  Password    $NEW_PASSWORD   (shown once; also saved in $CREDS)"
elif [ -n "$password" ]; then
  echo "  Password    saved in $CREDS"
fi
if [ -n "$NEW_KEY" ]; then
  cat <<EOF

Use it from your laptop (the SDKs and the CLI read these; shown once, also in $CREDS):

  export PT_API_URL=$API_URL
  export PT_TOKEN=$NEW_KEY
EOF
elif [ -n "$key" ]; then
  echo "  API key     saved in $CREDS"
fi
cat <<EOF

Enroll a sandbox host: run this as root on an Ubuntu 24.04 machine with /dev/kvm.
The token is single-use and expires $HOST_EXP. Re-run this installer for a new one.

  $HOST_CMD

Once the host is ready, create a sandbox with no template (pt sandbox create, or
create({}) in an SDK): the first one builds the default template, which takes a
few minutes; later ones start from it.

Settings live in $ENV_FILE; after editing it: cd $COMPOSE_DIR && ${DOCKER[*]} compose up -d
EOF

# The same facts, root-only, without the password or the API key. Kept outside
# the checkout: an unreadable file inside would break a --build's context.
SUMMARY="$(dirname "$DIR")/platinum-install-summary.txt"
{
  echo "Platinum control plane $VERSION, $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo
  echo "API       $API_URL"
  echo "Console   $console_line"
  echo "Previews  $previews_line"
  echo "Account   $email"
  echo "Password and API key: $CREDS"
  echo "Settings: $ENV_FILE"
  echo
  echo "Enroll a sandbox host (single use, expires $HOST_EXP):"
  echo
  echo "  $HOST_CMD"
} | as_root sh -c 'umask 077; cat > "$1" && chmod 600 "$1"' _ "$SUMMARY" \
  && { echo; echo "Saved this summary to $SUMMARY (root only)."; } \
  || warn "could not save the summary to $SUMMARY"

if [ "$PUBLIC_OK" != 1 ]; then
  echo
  die "$API_URL/health is not reachable from this machine yet. Check that $api_host points at this machine and that ports 80 and 443 are open, then re-run (nothing is lost)."
fi
}

main "$@"
