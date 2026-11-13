#!/usr/bin/env bash
# A published ptxp release as a brand-new user of an org with PTXP gets it
# (DESIGN.md "Releases"; releases are never public):
#
#   release-smoke.sh <version> <commit sha>
#
# 0. without a key, platinum.dev does not know it (404, as any unknown path),
# 1. with the key (PTXP_SMOKE_TOKEN), it names this the latest release,
# 2. a clean HOME installs it with `curl …/install.sh | PLATINUM_API_KEY=… sh`,
# 3. `ptxp --version` names exactly this commit,
# 4. every target's archive, .sha256 and SHA256SUMS answer 200, and the
#    Linux box builds are this commit's (their stamp),
# 5. with a Development key (PTXP_SMOKE_DEV_TOKEN): the installed ptxp brings a throwaway box up on Development,
#    the box runs this build, and the box and its home volume are deleted.
#
# Environment: PTXP_DOWNLOAD_BASE (default https://www.platinum.dev/ptxp/releases),
# PTXP_INSTALL_URL (default https://www.platinum.dev/ptxp/install.sh),
# PTXP_SMOKE_WAIT (seconds to wait for `latest`, default 720).
# Keys are read from the environment only; never printed or passed as an
# argument (curl reads the header from a 0600 file). Without PTXP_SMOKE_TOKEN
# the smoke says so and passes: the release itself was checked in CI.
set -euo pipefail
if [ -z "${PTXP_SMOKE_TOKEN:-}" ]; then
  echo "· no PTXP_SMOKE_TOKEN (a Platinum key of an org with PTXP): the install smoke did not run"
  exit 0
fi

ver="${1:?usage: $0 <version> <sha>}"
sha="${2:?usage: $0 <version> <sha>}"
base="${PTXP_DOWNLOAD_BASE:-https://www.platinum.dev/ptxp/releases}"
base="${base%/}"
installer="${PTXP_INSTALL_URL:-https://www.platinum.dev/ptxp/install.sh}"
wait_s="${PTXP_SMOKE_WAIT:-720}"
work="$(mktemp -d)"
box="" vol=""
pass() { printf '✓ %s\n' "$*"; }
die() { printf '✗ %s\n' "$*" >&2; exit 1; }

cleanup() {
  set +e
  if [ -n "$box" ]; then
    echo "→ removing the throwaway box $box and its home $vol"
    smoke_env "$work/ptxp" rm "$box" --yes >/dev/null 2>&1 || echo "! could not remove $box: remove it by hand" >&2
    # The home volume, by the API (the key from the environment, over stdin).
    printf 'header = "Authorization: Bearer %s"\n' "$key" |
      curl -fsS -K - -X DELETE "$api/v1/volumes/$vol?missing_ok=true" -o /dev/null || echo "! could not delete the volume $vol" >&2
  fi
  rm -rf "$work"
}
trap cleanup EXIT
(umask 077 && printf 'Authorization: Bearer %s\n' "$PTXP_SMOKE_TOKEN" > "$work/auth.h")
get() { curl -H @"$work/auth.h" "$@"; }

# 0. Not public.
code="$(curl -sS -o /dev/null -w '%{http_code}' "$base/latest")"
[ "$code" = 404 ] || die "$base/latest answers $code without a key (want 404: PTXP is private, apps/web proxy.ts)"
pass "no key: $base/latest 404"

# 1. The newest release, as the installer asks for it.
deadline=$((SECONDS + wait_s))
while :; do
  got="$(get -fsSL "$base/latest" 2>/dev/null | tr -d ' \r\n\t' || true)"
  [ "$got" = "$ver" ] && break
  [ "$SECONDS" -lt "$deadline" ] || die "$base/latest says '${got:-nothing}', not $ver"
  sleep 20
done
pass "$base/latest = $ver"

# 2. A brand-new user: a clean HOME, the one-line install.
export HOME="$work/home" XDG_CONFIG_HOME="$work/home/.config" XDG_STATE_HOME="$work/home/.local/state" XDG_CACHE_HOME="$work/home/.cache"
mkdir -p "$HOME"
unset PTXP_VERSION PTXP_INSTALL_DIR PT_BOX
export PTXP_NO_ANIM=1 PTXP_NO_UPDATE=1
get -fsSL "$installer" | PLATINUM_API_KEY="$PTXP_SMOKE_TOKEN" sh >"$work/install.log" 2>&1 || { cat "$work/install.log" >&2; die "install.sh failed"; }
bin="$HOME/.local/bin/ptxp"
[ -x "$bin" ] || die "install.sh put no ptxp at ~/.local/bin"
cp "$bin" "$work/ptxp"
pass "install.sh installed $(tail -n 3 "$work/install.log" | tr -s ' \n' ' ' | cut -c1-120)"

# 3. The version is this commit.
arch="$(uname -m)"; case "$arch" in arm64) arch=aarch64 ;; esac
os="$(uname -s | tr '[:upper:]' '[:lower:]')"; case "$os" in darwin) os=macos ;; esac
line="$("$bin" --version </dev/null)"
[ "$line" = "ptxp $ver (${sha:0:12}, $arch-$os)" ] || die "ptxp --version says '$line', not $ver (${sha:0:12})"
pass "ptxp --version = $line"

# 4. Every file answers; the box builds are this commit's.
for t in aarch64-apple-darwin x86_64-apple-darwin x86_64-unknown-linux-musl aarch64-unknown-linux-musl; do
  for f in "ptxp-$t.tar.gz" "ptxp-$t.tar.gz.sha256"; do
    code="$(get -sSL -o "$work/$f" -w '%{http_code}' "$base/ptxp-v$ver/$f")"
    [ "$code" = 200 ] || die "$base/ptxp-v$ver/$f answers $code"
  done
  want="$(cut -d' ' -f1 < "$work/ptxp-$t.tar.gz.sha256")"
  have="$( (sha256sum "$work/ptxp-$t.tar.gz" 2>/dev/null || shasum -a 256 "$work/ptxp-$t.tar.gz") | cut -d' ' -f1)"
  [ "$want" = "$have" ] || die "ptxp-$t.tar.gz does not match its .sha256"
  case "$t" in
    *linux*)
      mkdir -p "$work/x-$t" && tar -xzf "$work/ptxp-$t.tar.gz" -C "$work/x-$t"
      grep -a -q "PTXP-BUILD:$sha:$ver;" "$work/x-$t/ptxp" || die "the $t box build is not stamped $sha"
      mkdir -p "$work/linux" && cp "$work/x-$t/ptxp" "$work/linux/ptxp-$t"
      ;;
  esac
  pass "ptxp-$t.tar.gz 200, sha256 ok"
done
code="$(get -sSL -o /dev/null -w '%{http_code}' "$base/ptxp-v$ver/SHA256SUMS")"
[ "$code" = 200 ] || die "SHA256SUMS answers $code"
pass "SHA256SUMS 200"

# 5. A box on Development, from this install alone (its box build is fetched by commit).
key="${PTXP_SMOKE_DEV_TOKEN:-}"
api="${PT_API_URL:-https://api-dev.platinum.dev}"
if [ -z "$key" ]; then
  echo "· no PTXP_SMOKE_DEV_TOKEN: the box on Development was not tried"
  exit 0
fi
case "$api" in *api-dev.platinum.dev*) ;; *) die "the box smoke runs on Development only (PT_API_URL=$api)" ;; esac
tag="$(LC_ALL=C tr -dc 'a-z0-9' </dev/urandom | head -c 6 || true)"
box="smoke-$tag" vol="home-smoke-$tag"
# The box builds just checked: a Development key is not a platinum.dev (prod) key.
smoke_env() { PLATINUM_API_KEY="$key" PT_API_URL="$api" PT_HOME_VOLUME="$vol" PT_LINK=0 PTXP_LINUX_BIN_DIR="$work/linux" "$@"; }
t0=$SECONDS
smoke_env "$work/ptxp" up "$box" --fresh --cpu 2 --ram 4 --plain </dev/null >"$work/up.log" 2>&1 || { tail -n 30 "$work/up.log" >&2; die "ptxp up $box failed"; }
pass "ptxp up $box on Development ($((SECONDS - t0)) s)"
on_box="$(smoke_env "$work/ptxp" exec "$box" -- /usr/local/bin/ptxp --version </dev/null 2>/dev/null | head -n1)"
case "$on_box" in
  "ptxp $ver (${sha:0:12}, "*) pass "the box runs $on_box" ;;
  *) die "the box runs '$on_box', not $ver (${sha:0:12})" ;;
esac
