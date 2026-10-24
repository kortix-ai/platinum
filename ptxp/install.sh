#!/bin/sh
# shellcheck disable=SC2088  # a ~ in a message is for reading, not expanding
# ptxp installer: curl -fsSL https://platinum.dev/ptxp/install.sh | sh
#
# Downloads the release archive for this computer, checks it against the
# release's SHA256SUMS, and installs ptxp to ~/.local/bin/ptxp. Served
# verbatim by apps/web (app/ptxp/install.sh/route.ts); the release layout it
# reads is ptxp/DESIGN.md "Releases". POSIX sh: it runs under dash, bash,
# zsh's sh and busybox.
#
#   sh install.sh [--version X.Y.Z] [--force] [--uninstall]
#   curl -fsSL https://platinum.dev/ptxp/install.sh | sh -s -- --version 0.1.0
#
# Environment:
#   PTXP_VERSION         the version to install (default: the latest release)
#   PTXP_DOWNLOAD_BASE   where releases live: <base>/ptxp-v<version>/<asset>
#                        (default: this repo's GitHub releases). Any other base
#                        names its latest release in <base>/latest.
#   PTXP_RELEASES_API    a GitHub releases listing to find the latest in
#   PTXP_INSTALL_DIR     default ~/.local/bin
#   NO_COLOR, PTXP_NO_ANIM, CI, TERM=dumb   plain output (DESIGN.md "Plain mode")
#
# Output goes to stderr. On a terminal one renderer owns it: an awk loop that
# draws the PTXP field (DESIGN.md "The brand", the same pure function of frame
# and width as ptxp-ui's brand::field), the title, finished steps and the
# active step's spinner and download bar, rewriting only rows that changed
# every 120 ms. The install itself only writes state files the renderer reads.
# Anything else gets the same lines with no animation or carriage returns.
#
# The whole script is functions until the last line, so a download cut short
# by the pipe runs nothing.

set -u

PTXP_REPO="kortix-ai/platinum"
PTXP_GITHUB_BASE="https://github.com/$PTXP_REPO/releases/download"

usage() {
  cat <<'EOF'
Install ptxp, the Platinum Experience: cloud-first development on Platinum.

  curl -fsSL https://platinum.dev/ptxp/install.sh | sh
  curl -fsSL https://platinum.dev/ptxp/install.sh | sh -s -- [options]

Options:
  --version X.Y.Z   install this version (default: the latest release)
  --force           reinstall even when this version is installed
  --uninstall       remove ptxp (your login in ~/.config/platinum stays)
  -h, --help        this help

Environment: PTXP_VERSION, PTXP_INSTALL_DIR (default ~/.local/bin),
PTXP_DOWNLOAD_BASE, NO_COLOR, PTXP_NO_ANIM.
EOF
}

# ── output ───────────────────────────────────────────────────────────────────

ui_init() {
  UI_TTY=0
  if [ -t 2 ] && [ "${TERM:-}" != dumb ]; then UI_TTY=1; fi
  UI_COLOR=0
  if [ "$UI_TTY" = 1 ] && [ -z "${NO_COLOR:-}" ]; then UI_COLOR=1; fi
  UI_ANIM=0
  if [ "$UI_COLOR" = 1 ] && [ -z "${PTXP_NO_ANIM:-}" ] && [ -z "${CI:-}" ]; then UI_ANIM=1; fi
  if [ "$UI_TTY" = 1 ]; then
    G_OK="✓" G_FAIL="✗" G_WARN="!" G_SKIP="–" G_ARROW="→" SEP="·" ELL="…"
  else
    G_OK="ok" G_FAIL="x" G_WARN="!" G_SKIP="-" G_ARROW="->" SEP="-" ELL="..."
  fi
  # The palette (DESIGN.md "Palette"): truecolor when the terminal says so,
  # else the 256-color column. Warn and Err color only their glyph.
  C_S="" C_D="" C_A="" C_W="" C_E="" C_0=""
  if [ "$UI_COLOR" = 1 ]; then
    esc="$(printf '\033')"
    C_S="${esc}[1m" C_0="${esc}[0m"
    case "${COLORTERM:-}" in
      truecolor | 24bit)
        C_D="${esc}[38;2;140;140;150m" C_A="${esc}[38;2;110;190;255m"
        C_W="${esc}[38;2;245;180;80m" C_E="${esc}[38;2;248;113;113m" UI_TRUE=1 ;;
      *)
        C_D="${esc}[38;5;245m" C_A="${esc}[38;5;75m"
        C_W="${esc}[38;5;215m" C_E="${esc}[38;5;203m" UI_TRUE=0 ;;
    esac
  fi
  ui_pid=""
  ui_stty=""
  ui_step=""
  ui_t0=0
}

# The renderer. Its text is awk, not shell; paths reach it through the
# environment (PTXP_UI_DIR), never -v (which rewrites backslashes) or a
# command string.
# shellcheck disable=SC2016
ui_awk='
function remeu(a, m) { a = a % m; if (a < 0) a += m; return a }
function absv(a) { return a < 0 ? -a : a }
function put(x, y, ch, tone, pri,   k) {
  if (y < 0 || y >= H || x < 0 || x >= W) return
  k = y * W + x
  if (CP[k] > pri) return
  CC[k] = ch; CT[k] = tone; CP[k] = pri
}
# DESIGN.md "The brand": frame f of the field, W x H cells, integer math.
function field(f,   x, y, k, cx, cy, hy, xl, c, si, t, base, w, ty, r, n, i, parts, eq) {
  for (k = 0; k < W * H; k++) { CC[k] = " "; CT[k] = ""; CP[k] = 0 }
  cx = int(W * 36 / 100); cy = int(H * 54 / 100); hy = int(H * 58 / 100); xl = int(W * 82 / 100)
  for (y = 0; y < H; y++) for (x = 0; x < W; x++) {
    if ((x * 37 + y * 53 + f * 11 + x * y * 3) % 101 < 3) put(x, y, "·", "F", 1)
    c = absv(x - cx) + 4 * absv(y - cy) + int(x / 6) - f
    if (x < xl && remeu(c, 24) == 12) put(x, y, ((x + y) % 5 == 0) ? "╌" : "·", "F", 2)
    if (y == hy && x % 2 == 0 && (x + f) % 13 < 2) put(x, y, "─", ((x + f) % 3 == 0) ? "A" : "D", 3)
    if (x >= IND && !(x < IND + MW && y >= 1 && y <= 4) && x % 4 == 0 && y > 0 && y < H - 1) {
      si = int(x / 4)
      if ((y + 2 * si + int(f / 2)) % 6 < 2) put(x, y, ((si + y) % 4 == 0) ? "┃" : "▎", "D", 4)
    }
  }
  for (t = 0; t < 3; t++) {
    base = int(H * TB[t] / 100)
    for (x = 0; x < W; x++) {
      w = (2 * x + f + 7 * t) % 16
      if (w > 7) w = 15 - w
      ty = base + int((w - 3) / 2)
      if (ty < 0) ty = 0
      if ((x + f + 13 * t) % 41 == 0) put(x, ty, "◆", "S", 6)
      else if ((x + f) % 12 == 0) put(x, ty, "•", "A", 6)
      else put(x, ty, "·", "A", 3)
    }
  }
  for (r = 0; r < 4; r++) {
    n = split(MARK[r], parts, "|")
    for (i = 1; i <= n; i++) {
      eq = index(parts[i], "=")
      put(IND + substr(parts[i], 1, eq - 1), r + 1, substr(parts[i], eq + 1), "S", 8)
    }
  }
}
# One band row: an SGR per tone run; blanks never switch tone.
function band_row(y,   x, k, s, cur) {
  s = ""; cur = ""
  for (x = 0; x < W; x++) {
    k = y * W + x
    if (CC[k] != " " && CT[k] != cur) { cur = CT[k]; s = s TONE[cur] }
    s = s CC[k]
  }
  return s RESET
}
function size(b) {
  if (b >= 1000000) return sprintf("%.1f MB", b / 1000000)
  if (b >= 1000) return sprintf("%.1f KB", b / 1000)
  return b " B"
}
function header_total(path,   line, n, t) {
  t = ""
  while ((getline line < path) > 0) {
    sub(/\r$/, "", line)
    if (tolower(substr(line, 1, 15)) == "content-length:") { n = substr(line, 16); gsub(/[^0-9]/, "", n); t = n }
  }
  close(path)
  return t + 0
}
function file_size(   got, cmd) {
  got = 0; cmd = "{ wc -c < \"$PTXP_UI_DIR/dl\"; } 2>/dev/null"
  cmd | getline got; close(cmd)
  return got + 0
}
function compose(   n, y, line, label, detail, mode, total, got, filled, bar, c, secs) {
  n = 0
  R[n++] = ""
  if (banner == 1) {
    field(frame)
    for (y = 0; y < H; y++) R[n++] = band_row(y)
  }
  R[n++] = " " BOLD "PTXP" RESET "  " DIM "the Platinum Experience · cloud-first development" RESET
  R[n++] = ""
  line = ""
  if ((getline line < titlef) <= 0) line = ""
  close(titlef)
  R[n++] = line
  R[n++] = ""
  while ((getline line < logf) > 0) R[n++] = line
  close(logf)
  label = ""; detail = ""; mode = ""
  if ((getline label < activef) > 0) { getline detail < activef; getline mode < activef }
  close(activef)
  if (label != "") {
    if (label != alabel) { alabel = label; af0 = frame }
    if (mode == "dl") {
      got = file_size(); total = header_total(UIDIR "/dl.h")
      detail = size(got)
      if (total > 0) {
        filled = int(got * 20 / total); if (filled > 20) filled = 20
        bar = AC
        for (c = 0; c < 20; c++) { if (c == filled) bar = bar FAINT; bar = bar (c < filled ? "█" : "░") }
        detail = bar RESET DIM "  " size(got) " / " size(total)
      } else detail = DIM detail
      secs = (frame - af0) * 0.12
      if (secs >= 0.36 && got > 0) detail = detail " · " size(got / secs) "/s"
      R[n++] = "  " AC SPIN[frame % 10 + 1] RESET " " sprintf("%-12s", label) " " detail RESET
    } else
      R[n++] = "  " AC SPIN[frame % 10 + 1] RESET " " sprintf("%-12s", label) (detail == "" ? "" : " " DIM detail RESET)
  } else alabel = ""
  return n
}
# Cursor to region row i (row 0 is the line the renderer started on); rows
# past the bottom are made with newlines.
function go(i) {
  if (i >= existing) {
    go(existing - 1)
    while (existing <= i) { printf "\n"; existing++; cur = existing - 1 }
    return
  }
  if (i < cur) printf "%s[%dA", ESC, cur - i
  else if (i > cur) printf "%s[%dB", ESC, i - cur
  cur = i
}
function draw(n,   i) {
  for (i = 0; i < n; i++) {
    if ((i in PREV) && PREV[i] == R[i]) continue
    PREV[i] = R[i]
    # A row scrolled off the top can no longer be reached: leave it.
    if (i < existing - TH) continue
    go(i); printf "\r%s[2K%s", ESC, R[i]
  }
  for (i = n; i < pn; i++) { if (i >= existing - TH) { go(i); printf "\r%s[2K", ESC }; delete PREV[i] }
  pn = n
  fflush()
}
BEGIN {
  ESC = "\033"; H = 6; IND = 3; MW = 36
  TB[0] = 30; TB[1] = 49; TB[2] = 72
  MARK[0] = "0=█|1=█|2=▀|3=▀|4=▀|5=▀|6=▄|9=▀|10=▀|11=▀|12=█|13=█|14=▀|15=▀|16=▀|19=▀|20=█|21=▄|24=▄|25=█|26=▀|29=█|30=█|31=▀|32=▀|33=▀|34=▀|35=▄"
  MARK[1] = "0=█|1=█|2=▄|3=▄|4=▄|5=▄|6=▀|12=█|13=█|21=▀|22=█|23=█|24=▀|29=█|30=█|31=▄|32=▄|33=▄|34=▄|35=▀"
  MARK[2] = "0=█|1=█|12=█|13=█|21=▄|22=█|23=█|24=▄|29=█|30=█"
  MARK[3] = "0=█|1=█|12=█|13=█|19=▄|20=█|21=▀|24=▀|25=█|26=▄|29=█|30=█"
  RESET = ESC "[0m"; BOLD = ESC "[1m"
  if (truecolor == 1) {
    DIM = ESC "[38;2;140;140;150m"; FAINT = ESC "[38;2;82;82;91m"; AC = ESC "[38;2;110;190;255m"
  } else {
    DIM = ESC "[38;5;245m"; FAINT = ESC "[38;5;239m"; AC = ESC "[38;5;75m"
  }
  TONE["S"] = RESET BOLD; TONE["D"] = RESET DIM; TONE["F"] = RESET FAINT; TONE["A"] = RESET AC
  W = width + 0
  if (dump == 1) {
    # One frame as text (tests): chars, a tab, one tone letter per cell.
    field(frame + 0)
    for (y = 0; y < H; y++) {
      a = ""; b = ""
      for (x = 0; x < W; x++) { k = y * W + x; a = a CC[k]; b = b (CT[k] == "" ? "." : CT[k]) }
      print a "\t" b
    }
    exit
  }
  split("⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏", SPIN, " ")
  UIDIR = ENVIRON["PTXP_UI_DIR"]
  titlef = UIDIR "/title"; logf = UIDIR "/log"; activef = UIDIR "/active"; stopf = UIDIR "/stop"
  TH = height + 0; if (TH < 5) TH = 24
  frame = 0; existing = 1; cur = 0; pn = 0; alabel = ""
  printf "%s[?25l%s[?7l", ESC, ESC
  while (1) {
    stopping = ((getline tmp < stopf) >= 0); close(stopf)
    n = compose()
    draw(n)
    if (stopping) break
    if (system("kill -0 " ppid " 2>/dev/null && { sleep 0.12 2>/dev/null || sleep 1; }") != 0) break
    frame++
  }
  go(n - 1)
  printf "\n%s[?7h%s[?25h", ESC, ESC
  fflush()
}
'

# ui_start: the renderer, on a terminal with animation; plain output prints
# the wordmark once.
ui_start() {
  if [ "$UI_ANIM" = 1 ]; then
    : > "$tmp/log"
    : > "$tmp/title"
    ui_dims="$(stty size < /dev/tty 2>/dev/null || true)"
    ui_rows="${ui_dims%% *}"
    ui_cols="${ui_dims##* }"
    case "$ui_cols" in "" | 0 | *[!0-9]*) ui_cols="${COLUMNS:-80}" ;; esac
    case "$ui_rows" in "" | 0 | *[!0-9]*) ui_rows="${LINES:-24}" ;; esac
    case "$ui_cols" in "" | *[!0-9]*) ui_cols=80 ;; esac
    # One column short of the edge, so a full row never wraps; capped at 120.
    ui_width=$((ui_cols - 1))
    [ "$ui_width" -le 120 ] || ui_width=120
    ui_banner=0
    [ "$ui_width" -lt 48 ] || ui_banner=1
    # Keys typed meanwhile (Ctrl-C's ^C too) would echo into the middle of a
    # frame's escape sequences, and Ctrl-C flushes the terminal's pending
    # output, half a frame with it, so the renderer loses track of the cursor.
    # Nothing reads keys here: echo and the flush are off until the end.
    ui_stty="$(stty -g < /dev/tty 2>/dev/null)" &&
      { stty -echo noflsh < /dev/tty 2>/dev/null || stty -echo < /dev/tty 2>/dev/null; } || ui_stty=""
    PTXP_UI_DIR="$tmp" awk -v banner="$ui_banner" -v truecolor="$UI_TRUE" \
      -v width="$ui_width" -v height="$ui_rows" -v ppid="$$" "$ui_awk" >&2 &
    ui_pid=$!
  else
    printf ' %sPTXP%s  %sthe Platinum Experience %s cloud-first development%s\n\n' "$C_S" "$C_0" "$C_D" "$SEP" "$C_0" >&2
  fi
}

# ui_stop: freeze the renderer on its last frame; the cursor and line wrap
# come back on every path (the awk loop also stops when this shell dies).
ui_stop() {
  if [ -n "$ui_pid" ]; then
    rm -f "$tmp/active"
    : > "$tmp/stop"
    wait "$ui_pid" 2>/dev/null
    ui_pid=""
    [ -z "$ui_stty" ] || stty "$ui_stty" < /dev/tty 2>/dev/null
    ui_stty=""
  fi
}

# A finished line: the renderer's list, or stderr.
ui_line() {
  if [ -n "$ui_pid" ]; then printf '%s\n' "$1" >> "$tmp/log"; else printf '%s\n' "$1" >&2; fi
}

title() {
  t_line="  $1${2:+  ${C_D}$2${C_0}}"
  if [ -n "$ui_pid" ]; then
    printf '%s\n' "$t_line" > "$tmp/title.tmp" && mv -f "$tmp/title.tmp" "$tmp/title"
  else
    printf '%s\n\n' "$t_line" >&2
  fi
}

# step <label> [detail] [mode]: the active step (written whole, then
# renamed, so a tick never reads half a file). Plain output prints only results.
step() {
  ui_step="$1"
  ui_t0="$(now_ms)"
  [ -n "$ui_pid" ] || return 0
  printf '%s\n%s\n%s\n' "$1" "${2:-}" "${3:-}" > "$tmp/active.tmp" && mv -f "$tmp/active.tmp" "$tmp/active"
}

# done_line <glyph> <label> <detail> [time]: `  ✓ label   detail   0.4s`.
done_line() {
  ui_step=""
  [ -z "$ui_pid" ] || rm -f "$tmp/active"
  dl_label="$(printf '%-12s' "$2")"
  ui_line "  $1 $dl_label${3:+ ${C_D}$3${C_0}}${4:+  ${C_D}$4${C_0}}"
}

ok() { done_line "${C_A}${G_OK}${C_0}" "$1" "${2:-}" "$(took)"; }
skip() { done_line "${C_D}${G_SKIP}${C_0}" "$1" "${2:-}"; }
warn() { done_line "${C_W}${G_WARN}${C_0}" "$1" "${2:-}"; }

# fail <message> [hint]: the active step fails with the message; the hint is
# the command or setting that fixes it. Printed after the renderer stops, so
# a long message wraps instead of being clipped, and the error ends the output.
fail() {
  f_label="${ui_step:-ptxp}"
  ui_stop
  done_line "${C_E}${G_FAIL}${C_0}" "$f_label" "$1"
  if [ -n "${2:-}" ]; then printf '    %s %s\n' "$G_ARROW" "$2" >&2; fi
  cleanup
  exit 1
}

note() { printf '  %s\n' "$1" >&2; }

# Milliseconds since the epoch: GNU/busybox date, else perl (macOS), else
# whole seconds.
now_ms() {
  nm="$(date +%s%N 2>/dev/null)"
  case "$nm" in
    *N | "" | *[!0-9]*)
      perl -MTime::HiRes=time -e 'printf "%d\n", time * 1000' 2>/dev/null || echo "$(($(date +%s) * 1000))" ;;
    *) echo "$((nm / 1000000))" ;;
  esac
}

took() {
  tk=$(($(now_ms) - ui_t0))
  if [ "$tk" -lt 100 ]; then printf '%dms' "$tk"; else printf '%d.%ds' "$((tk / 1000))" "$(((tk % 1000) / 100))"; fi
}

# 1234567 -> 1.2 MB
fmt_size() {
  if [ "$1" -ge 1000000 ]; then
    fs=$((($1 + 50000) / 100000)); printf '%d.%d MB' "$((fs / 10))" "$((fs % 10))"
  elif [ "$1" -ge 1000 ]; then
    fs=$((($1 + 50) / 100)); printf '%d.%d KB' "$((fs / 10))" "$((fs % 10))"
  else printf '%d B' "$1"; fi
}

# ~ for $HOME (display only).
tilde() {
  case "$1" in
    "$HOME") printf '~' ;;
    "$HOME"/*) printf '~%s' "${1#"$HOME"}" ;;
    *) printf '%s' "$1" ;;
  esac
}

# ── platform and release ─────────────────────────────────────────────────────

# The release target of this computer (DESIGN.md "Releases").
detect_target() {
  os="$(uname -s 2>/dev/null)"
  arch="$(uname -m 2>/dev/null)"
  case "$arch" in
    x86_64 | amd64) arch=x86_64 ;;
    arm64 | aarch64) arch=aarch64 ;;
    *) step "Platform"; fail "no ptxp build for $os $arch" "ptxp ships for macOS and Linux on x86_64 and arm64" ;;
  esac
  case "$os" in
    Darwin)
      # A shell under Rosetta reports x86_64 on Apple silicon: take the native build.
      if [ "$arch" = x86_64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = 1 ]; then arch=aarch64; fi
      target="$arch-apple-darwin"
      platform="macOS $([ "$arch" = aarch64 ] && echo arm64 || echo x86_64)" ;;
    Linux)
      # Static musl: one binary for every distribution, and the box's own.
      target="$arch-unknown-linux-musl"
      platform="Linux $arch" ;;
    MINGW* | MSYS* | CYGWIN*)
      step "Platform"; fail "Windows is not supported" "run this in WSL: wsl -- sh -c 'curl -fsSL https://platinum.dev/ptxp/install.sh | sh'" ;;
    *) step "Platform"; fail "no ptxp build for $os" "ptxp ships for macOS and Linux" ;;
  esac
}

# fetch <url> <file> [headers-file]: curl or wget into a file. Children never
# read stdin: under curl | sh, stdin is the rest of this script.
fetch() {
  rm -f "$2" "$2.err"
  if command -v curl >/dev/null 2>&1; then
    if [ -n "${3:-}" ]; then
      curl -fsSL --proto-redir =https --connect-timeout 15 --retry 2 --retry-delay 1 \
        -D "$3" -o "$2" "$1" 2>"$2.err" </dev/null
    else
      curl -fsSL --proto-redir =https --connect-timeout 15 --retry 2 --retry-delay 1 \
        -o "$2" "$1" 2>"$2.err" </dev/null
    fi
  elif command -v wget >/dev/null 2>&1; then
    case "$1" in
      file://*) cp "${1#file://}" "$2" 2>"$2.err" ;;
      *) wget -q -T 15 -O "$2" "$1" 2>"$2.err" </dev/null ;;
    esac
  else
    echo "neither curl nor wget is installed" > "$2.err"
    return 1
  fi
}

# Why a fetch failed, in one line.
fetch_error() {
  fe="$(sed -n 's/^curl: ([0-9]*) //p' "$1.err" 2>/dev/null | tail -n 1)"
  [ -n "$fe" ] || fe="$(tail -n 1 "$1.err" 2>/dev/null)"
  printf '%s' "${fe:-download failed}"
}

# The version to install: --version, PTXP_VERSION, else the latest release.
resolve_version() {
  step "Release"
  if [ -n "$want" ]; then
    version="$want"
    release_note="pinned"
  elif [ "$base" = "$PTXP_GITHUB_BASE" ] || [ -n "${PTXP_RELEASES_API:-}" ]; then
    api="${PTXP_RELEASES_API:-https://api.github.com/repos/$PTXP_REPO/releases?per_page=100}"
    fetch "$api" "$tmp/releases.json" ||
      fail "could not list releases: $(fetch_error "$tmp/releases.json")" "pick one: sh -s -- --version X.Y.Z"
    # Newest first; the first ptxp-v tag that is not a prerelease. The
    # listing is split at commas so pretty and compact JSON parse alike.
    version="$(tr ',' '\n' < "$tmp/releases.json" | awk -F'"' '
      /"tag_name"[ ]*:/ { tag = $4 }
      /"prerelease"[ ]*:[ ]*false/ { if (tag ~ /^ptxp-v/) { print tag; exit } }')"
    [ -n "$version" ] || fail "no ptxp release is published yet" "pick one: sh -s -- --version X.Y.Z"
    release_note="latest"
  else
    fetch "$base/latest" "$tmp/latest" ||
      fail "could not read $base/latest: $(fetch_error "$tmp/latest")" "pick one: sh -s -- --version X.Y.Z"
    version="$(tr -d ' \r\n\t' < "$tmp/latest")"
    release_note="latest"
  fi
  version="${version#ptxp-v}"
  version="${version#v}"
  case "$version" in
    "" | *[!0-9A-Za-z.+-]*) fail "not a version: $version" "versions look like 0.1.0" ;;
  esac
  tag="ptxp-v$version"
}

# The version an installed ptxp reports (`ptxp 0.1.0`), empty when none runs.
installed_version() {
  [ -x "$1" ] || return 0
  # The braces: a binary that dies on a signal makes dash print "Aborted".
  { "$1" --version </dev/null 2>/dev/null; } 2>/dev/null | awk 'NR == 1 { print $2 }'
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{ print $1 }'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$1" | awk '{ print $NF }'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{ print $1 }'
  fi
}

# ── install ──────────────────────────────────────────────────────────────────

# download <url>: the archive into $tmp/dl, SHA256SUMS beside it in parallel.
# The renderer draws the bar from the file's size and the Content-Length in
# $tmp/dl.h (curl writes headers as they arrive). Plain output gets a line
# per 10 % once a download runs past a second.
download() {
  step "Download" "$asset" dl
  fetch "$base/$tag/SHA256SUMS" "$tmp/SHA256SUMS" &
  sums_pid=$!
  fetch "$1" "$tmp/dl" "$tmp/dl.h" &
  dl_pid=$!
  if [ -z "$ui_pid" ]; then
    dl_shown=0 dl_ticks=0
    while kill -0 "$dl_pid" 2>/dev/null; do
      sleep 0.05 2>/dev/null || sleep 1
      dl_ticks=$((dl_ticks + 1))
      [ "$dl_ticks" -ge 20 ] && [ $((dl_ticks % 5)) = 0 ] || continue
      dl_total="$(tr -d '\r' < "$tmp/dl.h" 2>/dev/null | awk 'tolower($1) == "content-length:" { n = $2 } END { print n + 0 }')"
      dl_got="$(wc -c < "$tmp/dl" 2>/dev/null | tr -d ' ')"
      [ "${dl_total:-0}" -gt 0 ] && [ -n "$dl_got" ] || continue
      dl_pct=$((dl_got * 100 / dl_total / 10 * 10))
      if [ "$dl_pct" -gt "$dl_shown" ] && [ "$dl_pct" -lt 100 ]; then
        dl_shown=$dl_pct
        printf '    %d%% %s / %s\n' "$dl_pct" "$(fmt_size "$dl_got")" "$(fmt_size "$dl_total")" >&2
      fi
    done
  fi
  wait "$dl_pid"
  dl_rc=$?
  dl_pid=""
  wait "$sums_pid"
  sums_rc=$?
  sums_pid=""
  if [ "$dl_rc" != 0 ]; then
    case "$(fetch_error "$tmp/dl")" in
      *404* | *"open file"* | *"No such file"*)
        fail "ptxp $version has no build for $target" "check the version, or see https://github.com/$PTXP_REPO/releases" ;;
      *) fail "$(fetch_error "$tmp/dl")" "check the connection and run the installer again" ;;
    esac
  fi
  [ "$sums_rc" = 0 ] || fail "could not read SHA256SUMS: $(fetch_error "$tmp/SHA256SUMS")" "run the installer again"
  dl_bytes="$(wc -c < "$tmp/dl" | tr -d ' ')"
  ok "Downloaded" "$asset $SEP $(fmt_size "$dl_bytes")"
}

verify() {
  step "Verify"
  expected="$(awk -v a="$asset" '$2 == a || $2 == "*" a { print $1; exit }' "$tmp/SHA256SUMS")"
  [ -n "$expected" ] || fail "SHA256SUMS of $tag does not list $asset" "the release is incomplete; try another --version"
  actual="$(sha256_of "$tmp/dl")"
  [ -n "$actual" ] || fail "no sha256sum, shasum or openssl to check the download" "install one of them"
  [ "$actual" = "$expected" ] ||
    fail "checksum mismatch for $asset (got ${actual%"${actual#????????????}"}$ELL, want ${expected%"${expected#????????????}"}$ELL)" "nothing was installed; run the installer again"
  ok "Verified" "sha256 ${actual%"${actual#????????????}"}$ELL"
}

install_binary() {
  step "Install"
  mkdir -p "$tmp/x"
  tar -xzf "$tmp/dl" -C "$tmp/x" 2>"$tmp/tar.err" </dev/null ||
    fail "could not unpack $asset: $(tail -n 1 "$tmp/tar.err")" "run the installer again"
  src="$tmp/x/ptxp"
  [ -f "$src" ] || src="$(find "$tmp/x" -type f -name ptxp 2>/dev/null | head -n 1)"
  [ -n "$src" ] && [ -f "$src" ] || fail "$asset has no ptxp binary" "the release is broken; try another --version"
  mkdir -p "$dir" 2>/dev/null || fail "cannot create $(tilde "$dir")" "set PTXP_INSTALL_DIR to a directory you own"
  # Staged next to the target and renamed over it: a running ptxp (the link
  # daemon) keeps its old inode, where an in-place write fails with ETXTBSY.
  stage="$dir/.ptxp.$$"
  { cp "$src" "$stage" && chmod 755 "$stage"; } 2>/dev/null ||
    fail "cannot write to $(tilde "$dir")" "set PTXP_INSTALL_DIR to a directory you own"
  # It must run here before it replaces anything. On macOS this first exec
  # of a new file also pays the system's one-time scan (~0.2 s), here
  # rather than on the first `ptxp`.
  got="$(installed_version "$stage")"
  if [ -z "$got" ]; then
    rm -f "$stage"; stage=""
    fail "the downloaded ptxp does not run on this computer ($target)" "report it with the output of: uname -a"
  fi
  mv -f "$stage" "$dir/ptxp" || fail "cannot replace $(tilde "$dir/ptxp")" "check the permissions of $(tilde "$dir")"
  stage=""
  if [ -n "$have" ] && [ "$have" != "$got" ]; then
    ok "Installed" "$(tilde "$dir/ptxp") $SEP $have $G_ARROW $got"
  else
    ok "Installed" "$(tilde "$dir/ptxp")"
  fi
}

# PATH advice, after the renderer stopped so nothing clips it. The rc file is
# the user's: we print the line, never edit it.
path_advice() {
  case ":${PATH:-}:" in
    *":$dir:"*)
      first="$(command -v ptxp 2>/dev/null)"
      if [ -n "$first" ] && [ "$first" != "$dir/ptxp" ]; then
        printf '\n  %s%s%s %s comes first on your PATH; remove it or put %s before it\n' \
          "$C_W" "$G_WARN" "$C_0" "$(tilde "$first")" "$(tilde "$dir")" >&2
      fi
      return 0 ;;
  esac
  case "$dir" in
    "$HOME"/*) pdir="\$HOME${dir#"$HOME"}" ;;
    *) pdir="$dir" ;;
  esac
  case "$(basename "${SHELL:-sh}")" in
    zsh) rc="~/.zshrc" ;;
    bash) if [ "$(uname -s)" = Darwin ]; then rc="~/.bash_profile"; else rc="~/.bashrc"; fi ;;
    fish) rc="" ;;
    *) rc="~/.profile" ;;
  esac
  printf '\n  %s%s%s %s is not on your PATH. Add it, then open a new terminal:\n' "$C_W" "$G_WARN" "$C_0" "$(tilde "$dir")" >&2
  if [ -n "$rc" ]; then
    printf "      echo 'export PATH=\"%s:\$PATH\"' >> %s\n" "$pdir" "$rc" >&2
  else
    printf '      fish_add_path %s\n' "$(tilde "$dir")" >&2
  fi
}

do_install() {
  detect_target
  title "Installing ${C_S}ptxp${C_0}" "$platform"
  resolve_version
  ok "Release" "ptxp $version $SEP $release_note"
  asset="ptxp-$target.tar.gz"
  have="$(installed_version "$dir/ptxp")"
  if [ "$have" = "$version" ] && [ "$force" = 0 ]; then
    skip "Up to date" "$(tilde "$dir/ptxp") is $version ($G_ARROW --force reinstalls)"
    ui_stop
    path_advice
    return 0
  fi
  download "$base/$tag/$asset"
  verify
  install_binary
  ui_stop
  path_advice
  printf '\n  %s run %sptxp%s to move your development to the cloud%s\n' \
    "$G_ARROW" "$C_S" "$C_0$C_D" "$C_0" >&2
}

# The shell hook (`ptxp hook install`) sits in the rc files between these
# markers; the binary that wrote it removes it, while it still exists.
HOOK_BEGIN="# >>> platinum experience >>>"

hooked_rc() {
  for hr in "$HOME/.zshrc" "$HOME/.bashrc" "$HOME/.bash_profile"; do
    if [ -f "$hr" ] && grep -qF "$HOOK_BEGIN" "$hr" 2>/dev/null; then printf '%s\n' "$hr"; fi
  done
}

do_uninstall() {
  title "Uninstalling ${C_S}ptxp${C_0}"
  bin="$dir/ptxp"
  if [ ! -e "$bin" ]; then
    skip "Not installed" "nothing at $(tilde "$bin")"
    ui_stop
    return 0
  fi
  if [ -n "$(hooked_rc)" ]; then
    step "Shell hook"
    "$bin" hook uninstall </dev/null >/dev/null 2>&1
    left="$(hooked_rc | while read -r f; do tilde "$f"; printf ' '; done)"
    if [ -n "$left" ]; then
      warn "Shell hook" "still in ${left% }: delete the platinum experience block"
    else
      ok "Shell hook" "removed"
    fi
  fi
  step "Remove"
  rm -f "$bin" || fail "cannot remove $(tilde "$bin")" "check the permissions of $(tilde "$dir")"
  ok "Removed" "$(tilde "$bin")"
  skip "Kept" "~/.config/platinum (your login, shared with pt)"
  ui_stop
}

cleanup() {
  [ -z "${dl_pid:-}" ] || kill "$dl_pid" 2>/dev/null
  [ -z "${sums_pid:-}" ] || kill "$sums_pid" 2>/dev/null
  [ -z "${stage:-}" ] || rm -f "$stage"
  [ -z "${tmp:-}" ] || rm -rf "$tmp"
  dl_pid="" sums_pid="" stage="" tmp=""
}

# Ctrl-C: background jobs of a non-interactive shell ignore SIGINT, so the
# renderer and the downloads live on until we stop them here.
interrupted() {
  i_label="$ui_step"
  ui_stop
  if [ -n "$i_label" ]; then done_line "${C_E}${G_FAIL}${C_0}" "$i_label" "interrupted"; fi
  cleanup
  exit 130
}

main() {
  want="${PTXP_VERSION:-}"
  force=0
  mode=install
  while [ $# -gt 0 ]; do
    case "$1" in
      --version) [ $# -ge 2 ] || { echo "install.sh: --version needs a value" >&2; exit 2; }; want="$2"; shift ;;
      --version=*) want="${1#--version=}" ;;
      --force) force=1 ;;
      --uninstall) mode=uninstall ;;
      -h | --help) usage; exit 0 ;;
      # One frame of the field as text, for tests and parity with ptxp-ui.
      --dump-field) awk -v dump=1 -v width="${2:-80}" -v frame="${3:-0}" "$ui_awk"; exit 0 ;;
      *) echo "install.sh: unknown option $1 (see --help)" >&2; exit 2 ;;
    esac
    shift
  done
  [ -n "${HOME:-}" ] || { echo "install.sh: HOME is not set" >&2; exit 1; }
  dir="${PTXP_INSTALL_DIR:-$HOME/.local/bin}"
  base="${PTXP_DOWNLOAD_BASE:-$PTXP_GITHUB_BASE}"
  base="${base%/}"
  dl_pid="" sums_pid="" stage=""
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/ptxp-install.XXXXXX")" || { echo "install.sh: cannot create a temp dir" >&2; exit 1; }
  ui_init
  # Every exit restores the terminal (an unexpected one too: set -u).
  trap 'ui_stop; cleanup' EXIT
  trap interrupted INT TERM HUP
  ui_start
  if [ "$mode" = uninstall ]; then do_uninstall; else do_install; fi
  cleanup
}

main "$@"
