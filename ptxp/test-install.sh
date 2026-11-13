#!/bin/sh
# The installer against fake releases on a fixture HOME: file:// and http
# bases, the latest lookup (base/latest and a GitHub listing), up to date,
# --force, upgrade, every failure leaving the installed binary alone,
# --uninstall with the shell hook, curl | sh, plain and terminal output, and
# dash / bash --posix / busybox (Docker, when present).
#
#   ./test-install.sh            all
#   ./test-install.sh transcript only print a plain install's transcript
#
# The fake ptxp is a shell script: `--version` prints `ptxp <v>` after
# reading stdin, so an installer child that is not given </dev/null eats the
# piped script and the curl | sh case fails.
set -eu

here="$(cd "$(dirname "$0")" && pwd)"
installer="$here/install.sh"
work="$(mktemp -d "${TMPDIR:-/tmp}/ptxp-install-test.XXXXXX")"
http_pid="" port=""
trap 'rm -rf "$work"; [ -z "$http_pid" ] || kill "$http_pid" 2>/dev/null || true' EXIT

pass=0
ok() { pass=$((pass + 1)); printf 'ok %d - %s\n' "$pass" "$1"; }
die() { printf 'not ok - %s\n' "$1" >&2; [ ! -f "$work/err" ] || sed 's/^/# /' "$work/err" >&2; exit 1; }

targets="aarch64-apple-darwin x86_64-apple-darwin x86_64-unknown-linux-musl aarch64-unknown-linux-musl"

# release <version> [broken]: <base>/ptxp-v<version>/ with every target.
release() {
  rel="$work/rel/ptxp-v$1"
  mkdir -p "$rel" "$work/bin"
  if [ "${2:-}" = broken ]; then
    printf '#!/bin/sh\nexit 1\n' > "$work/bin/ptxp"
  else
    cat > "$work/bin/ptxp" <<EOF
#!/bin/sh
case "\${1:-}" in
  --version) read -r _ || true; echo "ptxp $1" ;;
  hook) case "\${2:-}" in
      uninstall) sed -i.bak '/# >>> platinum experience >>>/,/# <<< platinum experience <<</d' "\$HOME/.zshrc" && rm -f "\$HOME/.zshrc.bak" ;;
      install) echo "\$*" >> "\$HOME/.hook-installed" ;;
    esac ;;
esac
EOF
  fi
  for t in $targets; do "$here/package.sh" "$rel" "$t" "$work/bin/ptxp" >/dev/null; done
  "$here/package.sh" --sums "$rel" >/dev/null
}

fresh_home() {
  rm -rf "${work:?}/home"
  mkdir -p "$work/home"
}

# run [args…]: the installer, plain (stderr is a file), on the fixture HOME.
# GH names the gh it may fall back to; none by default (a runner's own gh,
# signed in, must never reach the real releases).
run() {
  HOME="$work/home" PATH="/usr/bin:/bin:/usr/sbin:/sbin:${EXTRA_PATH:-}" SHELL=/bin/zsh \
    PTXP_DOWNLOAD_BASE="${BASE:-file://$work/rel}" PTXP_GH="${GH:-$work/no-gh}" ${SH:-sh} "$installer" "$@" 2>"$work/err"
}

installed() { HOME="$work/home" "$work/home/.local/bin/ptxp" --version </dev/null; }
has() { grep -qF -- "$1" "$work/err" || die "${2:-output has: $1}"; }

release 0.1.0
echo 0.1.0 > "$work/rel/latest"

if [ "${1:-}" = transcript ]; then
  fresh_home
  run || true
  cat "$work/err"
  exit 0
fi

# ── install, up to date, force ───────────────────────────────────────────────
fresh_home
run || die "plain install exits 0"
[ "$(installed)" = "ptxp 0.1.0" ] || die "installs ~/.local/bin/ptxp"
has " PTXP  the Platinum Experience - cloud-first development"
has "ok Release      ptxp 0.1.0 - latest"
has "ok Verified     sha256"
has "ok Installed    ~/.local/bin/ptxp"
has "ok Shell hook   only in folders you add - ptxp hook add <folder>"
[ "$(cat "$work/home/.hook-installed")" = "hook install" ] || die "the installer puts the shell hook in (scoped: no folders yet)"
has "is not on your PATH"
has "echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> ~/.zshrc"
if grep -q "$(printf '\033')" "$work/err"; then die "plain output has no escapes"; fi
if grep -q "$(printf '\r')" "$work/err"; then die "plain output has no carriage returns"; fi
ok "plain install from file://, PATH advice, no escapes"

[ -z "$(find "$work/home/.local/bin" -name '.ptxp.*')" ] || die "no staging file left"
ok "no staging file left behind"

run || die "rerun exits 0"
has "- Up to date   ~/.local/bin/ptxp is 0.1.0"
ok "same version: up to date, no download"

run --force || die "--force exits 0"
has "ok Downloaded"
ok "--force reinstalls"

(EXTRA_PATH="$work/home/.local/bin" run) || die "on PATH"
if grep -q "not on your PATH" "$work/err"; then die "no PATH advice when on PATH"; fi
ok "no PATH advice when ~/.local/bin is on PATH"

# ── upgrade and pins ─────────────────────────────────────────────────────────
release 0.2.0
echo ptxp-v0.2.0 > "$work/rel/latest"
run || die "upgrade exits 0"
[ "$(installed)" = "ptxp 0.2.0" ] || die "upgrades to latest"
has "0.1.0 -> 0.2.0"
ok "upgrade to latest shows old -> new"

run --version 0.1.0 || die "pin exits 0"
[ "$(installed)" = "ptxp 0.1.0" ] || die "--version pins"
has "ptxp 0.1.0 - pinned"
(PTXP_VERSION=v0.2.0 run) || die "PTXP_VERSION exits 0"
[ "$(installed)" = "ptxp 0.2.0" ] || die "PTXP_VERSION pins"
run --version=0.1.0 || die "--version= exits 0"
[ "$(installed)" = "ptxp 0.1.0" ] || die "--version= pins"
ok "--version X, --version=X, PTXP_VERSION=vX"

# ── the GitHub listing ───────────────────────────────────────────────────────
cat > "$work/releases.json" <<'EOF'
[
  {
    "tag_name": "ptxp-v0.3.0-rc.1",
    "name": "ptxp 0.3.0-rc.1",
    "draft": false,
    "prerelease": true,
    "assets": [{ "name": "x", "state": "uploaded" }]
  },
  { "tag_name": "platinum-cli-v9.0.0", "draft": false, "prerelease": false },
  {
    "tag_name": "ptxp-v0.2.0",
    "draft": false,
    "prerelease": false
  }
]
EOF
(PTXP_RELEASES_API="file://$work/releases.json" run --force) || die "listing exits 0"
has "ptxp 0.2.0 - latest" "the listing picks the newest ptxp-v non-prerelease"
tr -d '\n ' < "$work/releases.json" > "$work/compact.json"
(PTXP_RELEASES_API="file://$work/compact.json" run --force) || die "compact listing exits 0"
has "ptxp 0.2.0 - latest" "compact JSON parses too"
echo '[{"tag_name":"platinum-cli-v1.0.0","prerelease":false}]' > "$work/none.json"
if (PTXP_RELEASES_API="file://$work/none.json" run); then die "no ptxp release fails"; fi
has "no ptxp release is published yet"
ok "GitHub listing: skips prereleases and other tags, pretty and compact"

# ── GitHub through gh, when platinum.dev cannot serve ────────────────────────
# A fake gh: signed in, lists ptxp-v0.2.0 as the newest, downloads from the
# fixture releases. It logs each call, so a case can tell whether it ran.
mkdir -p "$work/ghbin"
cat > "$work/ghbin/gh" <<EOF
#!/bin/sh
echo "\$*" >> "$work/gh.log"
case "\$1 \$2" in
  "auth token") echo gho_fake ;;
  "release list") echo ptxp-v0.2.0 ;;
  "release download")
    tag=\$3; d=""; shift 3
    while [ \$# -gt 0 ]; do [ "\$1" = -D ] && d=\$2; shift; done
    cp "$work/rel/\$tag/"* "\$d/" ;;
  *) exit 1 ;;
esac
EOF
chmod +x "$work/ghbin/gh"
printf '#!/bin/sh\nexit 1\n' > "$work/ghbin/gh-signed-out"
chmod +x "$work/ghbin/gh-signed-out"

run --version 0.1.0 >/dev/null || die "back to 0.1.0 before the gh cases"
: > "$work/gh.log"
(BASE="file://$work/nowhere" GH="$work/ghbin/gh" run) || die "latest through gh exits 0"
[ "$(installed)" = "ptxp 0.2.0" ] || die "gh installs the newest release"
has "ptxp 0.2.0 - latest, from GitHub"
has "GitHub" "the download says where it came from"
grep -q "release download ptxp-v0.2.0" "$work/gh.log" || die "gh downloaded the release"
ok "base without a latest: the newest release through gh, checksum checked"

(BASE="file://$work/nowhere" GH="$work/ghbin/gh" run --version 0.1.0) || die "a pin through gh exits 0"
[ "$(installed)" = "ptxp 0.1.0" ] || die "a pinned version through gh"
ok "base without the archive: a pinned version through gh"

cp "$work/rel/ptxp-v0.2.0/SHA256SUMS" "$work/sums.gh"
sed 's/^[0-9a-f]\{4\}/0000/' "$work/sums.gh" > "$work/rel/ptxp-v0.2.0/SHA256SUMS"
if (BASE="file://$work/nowhere" GH="$work/ghbin/gh" run --version 0.2.0); then die "a gh download with a bad checksum fails"; fi
has "checksum mismatch"
[ "$(installed)" = "ptxp 0.1.0" ] || die "a bad gh download keeps the binary"
cp "$work/sums.gh" "$work/rel/ptxp-v0.2.0/SHA256SUMS"
ok "gh download: SHA256SUMS still checked"

if (BASE="file://$work/nowhere" GH="$work/ghbin/gh-signed-out" run); then die "no base and gh signed out fails"; fi
has "could not read"
has "gh auth login"
: > "$work/gh.log"
(GH="$work/ghbin/gh" run --version 0.2.0) >/dev/null || die "a working base exits 0"
[ ! -s "$work/gh.log" ] || die "a working base never calls gh"
ok "gh signed out: the base's error and how to sign in; a working base never calls gh"

# ── failures keep the installed binary ───────────────────────────────────────
run --version 0.1.0 >/dev/null || die "back to 0.1.0"
before="$(installed)"
if run --version 9.9.9; then die "a missing version fails"; fi
has "x Download     ptxp 9.9.9 has no build for"
[ "$(tail -n 1 "$work/err")" != "" ] || die "the error ends the output"
[ "$(installed)" = "$before" ] || die "a missing version keeps the binary"
ok "missing version: fails, keeps the installed binary"

cp "$work/rel/ptxp-v0.2.0/SHA256SUMS" "$work/sums.bak"
sed 's/^[0-9a-f]\{4\}/0000/' "$work/sums.bak" > "$work/rel/ptxp-v0.2.0/SHA256SUMS"
if run --version 0.2.0; then die "a checksum mismatch fails"; fi
has "checksum mismatch"
has "nothing was installed"
[ "$(installed)" = "$before" ] || die "a checksum mismatch keeps the binary"
cp "$work/sums.bak" "$work/rel/ptxp-v0.2.0/SHA256SUMS"
ok "checksum mismatch: fails, keeps the installed binary"

: > "$work/rel/ptxp-v0.2.0/SHA256SUMS"
if run --version 0.2.0; then die "an unlisted asset fails"; fi
has "does not list"
cp "$work/sums.bak" "$work/rel/ptxp-v0.2.0/SHA256SUMS"
ok "SHA256SUMS without the asset: fails"

release 0.4.0 broken
if run --version 0.4.0; then die "a binary that does not run fails"; fi
has "does not run on this computer"
[ "$(installed)" = "$before" ] || die "a broken binary keeps the installed one"
[ -z "$(find "$work/home/.local/bin" -name '.ptxp.*')" ] || die "a broken binary leaves no staging file"
ok "binary that does not run: fails, keeps the installed binary"

if run --version '1.0;rm'; then die "a bad version fails"; fi
has "not a version"
if run --bogus; then die "an unknown option fails"; fi
ok "rejects bad versions and options"

# ── curl | sh ────────────────────────────────────────────────────────────────
fresh_home
HOME="$work/home" PATH="/usr/bin:/bin" PTXP_DOWNLOAD_BASE="file://$work/rel" \
  sh -s -- --version 0.2.0 < "$installer" 2>"$work/err" || die "piped install exits 0"
[ "$(installed)" = "ptxp 0.2.0" ] || die "piped install installs"
has "run ptxp to move your development to the cloud"
ok "curl | sh -s -- --version: children never eat the script"

# ── http ─────────────────────────────────────────────────────────────────────
if command -v python3 >/dev/null 2>&1; then
  port=$((20000 + $$ % 20000))
  python3 -I -m http.server "$port" --bind 127.0.0.1 --directory "$work/rel" >/dev/null 2>&1 &
  http_pid=$!
  i=0
  until curl -fs "http://127.0.0.1:$port/latest" >/dev/null 2>&1; do
    i=$((i + 1)); [ "$i" -lt 50 ] || die "http server starts"; sleep 0.1
  done
  fresh_home
  (BASE="http://127.0.0.1:$port" run) || die "http install exits 0"
  [ "$(installed)" = "ptxp 0.2.0" ] || die "http install installs latest"
  ok "install over http"
fi

# ── uninstall ────────────────────────────────────────────────────────────────
printf 'export A=1\n# >>> platinum experience >>>\nptxp attach\n# <<< platinum experience <<<\n' > "$work/home/.zshrc"
mkdir -p "$work/home/.config/platinum" && echo keep > "$work/home/.config/platinum/credentials"
run --uninstall || die "uninstall exits 0"
[ ! -e "$work/home/.local/bin/ptxp" ] || die "uninstall removes the binary"
if grep -q "platinum experience" "$work/home/.zshrc"; then die "uninstall removes the hook"; fi
grep -q "export A=1" "$work/home/.zshrc" || die "uninstall keeps the rest of .zshrc"
[ -f "$work/home/.config/platinum/credentials" ] || die "uninstall keeps the login"
has "ok Shell hook   removed"
has "ok Removed      ~/.local/bin/ptxp"
run --uninstall || die "a second uninstall exits 0"
has "Not installed"
ok "--uninstall: hook out, binary gone, login kept; idempotent"

# ── a terminal ───────────────────────────────────────────────────────────────
# tty_run <env…>: the installer on a pseudo-terminal, its screen in $tty_out.
# CI, PTXP_NO_ANIM and NO_COLOR are cleared first: each turns the renderer off
# (install.sh "Plain mode"), and a CI runner sets CI=true, so the terminal
# cases would test plain mode there. A case passes its own (NO_COLOR=1) after.
tty_run() {
  if [ "$(uname -s)" = Darwin ]; then
    env -u CI -u PTXP_NO_ANIM -u NO_COLOR HOME="$work/home" PATH="/usr/bin:/bin" TERM=xterm-256color PTXP_DOWNLOAD_BASE="file://$work/rel" "$@" \
      script -q "$tty_out" sh "$installer" </dev/null >/dev/null 2>&1
  else
    env -u CI -u PTXP_NO_ANIM -u NO_COLOR HOME="$work/home" PATH="/usr/bin:/bin" TERM=xterm-256color PTXP_DOWNLOAD_BASE="file://$work/rel" "$@" \
      script -qec "sh $installer" "$tty_out" </dev/null >/dev/null 2>&1
  fi
}

if command -v script >/dev/null 2>&1; then
  fresh_home
  tty_out="$work/tty"
  tty_run COLORTERM=truecolor || die "tty install exits 0"
  [ "$(installed)" = "ptxp 0.2.0" ] || die "tty install installs"
  e="$(printf '\033')"
  grep -q "${e}\[?25l" "$tty_out" || die "the renderer hides the cursor"
  grep -q "${e}\[?25h" "$tty_out" || die "and shows it again"
  grep -q "${e}\[?7h" "$tty_out" || die "and turns autowrap back on"
  grep -q "▀▀▀██▀▀▀" "$tty_out" || die "the mark is drawn"
  grep -q "38;2;110;190;255m✓" "$tty_out" || die "✓ is the accent"
  ok "terminal: animated field, accent ✓, cursor and wrap restored"

  fresh_home
  tty_run NO_COLOR=1 || die "NO_COLOR tty install exits 0"
  if grep -q "${e}\[" "$tty_out"; then die "NO_COLOR on a terminal: no escapes"; fi
  grep -q "✓ Installed" "$tty_out" || die "NO_COLOR keeps Unicode glyphs"
  ok "NO_COLOR on a terminal: Unicode, no escapes, no animation"
fi

# ── the field ────────────────────────────────────────────────────────────────
a="$(sh "$installer" --dump-field 80 5)"
b="$(sh "$installer" --dump-field 80 5)"
[ "$a" = "$b" ] || die "a frame is a pure function of (frame, width)"
[ "$(printf '%s\n' "$a" | wc -l | tr -d ' ')" = 6 ] || die "the band is 6 rows"
sh "$installer" --dump-field 80 40 | sed -n 2p | cut -f1 | grep -q "██▀▀▀▀▄" || die "the mark is on row 1 once condensed"
[ "$(sh "$installer" --dump-field 80 5)" != "$(sh "$installer" --dump-field 80 6)" ] || die "frames move"
ok "field: the binary's band (brand::installer_frames), 6 rows, mark on row 1, animates"

# ── other shells ─────────────────────────────────────────────────────────────
for s in dash "bash --posix"; do
  command -v "${s%% *}" >/dev/null 2>&1 || continue
  fresh_home
  (SH="$s" run) || die "$s install exits 0"
  [ "$(installed)" = "ptxp 0.2.0" ] || die "$s installs"
  ok "$s"
done

if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  # Alpine: busybox sh, busybox wget (no curl), musl; file://, and http from
  # this computer's server when Docker can reach it.
  docker run --rm --add-host=host.docker.internal:host-gateway -e HTTP_BASE="${port:+http://host.docker.internal:$port}" \
    -v "$work/rel:/rel:ro" -v "$installer:/install.sh:ro" alpine:3.20 sh -ec '
    PTXP_DOWNLOAD_BASE=file:///rel sh /install.sh 2>/tmp/err || { cat /tmp/err; exit 1; }
    grep -q "linux-musl" /tmp/err
    [ "$(~/.local/bin/ptxp --version </dev/null)" = "ptxp 0.2.0" ]
    if [ -n "$HTTP_BASE" ] && wget -q -T 3 -O /dev/null "$HTTP_BASE/latest"; then
      rm -rf ~/.local
      PTXP_DOWNLOAD_BASE="$HTTP_BASE" sh /install.sh 2>/tmp/err || { cat /tmp/err; exit 1; }
      [ "$(~/.local/bin/ptxp --version </dev/null)" = "ptxp 0.2.0" ]
      echo http
    fi
  ' > "$work/alpine" || die "alpine (busybox sh + wget)"
  ok "alpine: busybox sh, wget, musl target, file://$(grep -q http "$work/alpine" && echo ' and http')"
fi

# ── the real default base ────────────────────────────────────────────────────
# PTXP_TEST_LIVE=1: the installer as users run it, no base and no GitHub
# token: platinum.dev/ptxp/releases must serve the newest release.
if [ "${PTXP_TEST_LIVE:-}" = 1 ]; then
  fresh_home
  env -u PTXP_DOWNLOAD_BASE -u PTXP_RELEASES_API -u GITHUB_TOKEN -u GH_TOKEN HOME="$HOME" sh "$installer" </dev/null 2>"$work/err" || die "the default base installs (platinum.dev/ptxp/releases)"
  "$HOME/.local/bin/ptxp" --version </dev/null | grep -q '^ptxp ' || die "and the binary runs"
  ok "the default base: platinum.dev/ptxp/releases, no token"
else
  printf 'ok %d - # SKIP the real default base (PTXP_TEST_LIVE=1)\n' "$((pass + 1))"
  pass=$((pass + 1))
fi

printf '1..%d\n' "$pass"
