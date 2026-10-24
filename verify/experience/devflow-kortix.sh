#!/usr/bin/env bash
# Dev-flow parity for the author's kortix repos on a PTXP box
# (docs/internal/ptxp-devflow-kortix.md, section 5). Run ON THE BOX as dev:
#
#   bash verify/experience/devflow-kortix.sh                 # every repo, servers included
#   bash verify/experience/devflow-kortix.sh --only suna     # base|suna|platinum|company (repeatable)
#   bash verify/experience/devflow-kortix.sh --no-stack      # skip dev servers and worktree start
#   bash verify/experience/devflow-kortix.sh --deep          # also the long suites
#
# Env: PTXP_CODE (code root, default: the first of /work /home/dev/code holding suna),
# PTXP_APPROVED_STAGING=1 (staging keys were approved), PTXP_APPROVED_COMPANY_ENV=1,
# DEVFLOW_TIMEOUT (seconds per server wait, default 900), DEVFLOW_C04_MAC_FAILS
# (space-separated company suites that fail on the Mac at the same commit:
# C04 then passes on parity) with DEVFLOW_C04_MAC_HEAD (that commit). The Mac
# baseline: `scripts/company-suites [--fast] | sed -nE 's/^suite: ([^ ]+) FAIL .*/\1/p'`.
#
# Prints one line per item: PASS|FAIL|WARN|SKIP <id> <what>, then a summary.
# Exit 0 only when no item FAILed. Never prints a secret value: decrypt checks
# count `encrypted:` markers, key checks read names only, logs are redacted
# before a tail is shown. Side effects, all on this box and undone where
# possible: package installs, forward-only migrations of the LOCAL Supabase and
# Postgres, a throwaway suna worktree (ptxp-parity-<id>) and platinum worktree,
# both removed with their branches. When nothing serves platinum's loopback
# DATABASE_URL, the box's own dev Postgres is started with the image's
# `pt-postgres up` (postgres:16 in Docker, data on /work/.data, kept: it is the
# box's dev DB, as launchd's postgres is the Mac's); on an image without it, a
# throwaway postgres:16 removed at the end.
set -uo pipefail

ONLY=(); DEEP=0; STACK=1
while [ $# -gt 0 ]; do
  case "$1" in
    --only) ONLY+=("$2"); shift 2 ;;
    --deep) DEEP=1; shift ;;
    --no-stack) STACK=0; shift ;;
    -h|--help) awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"; exit 0 ;;
    *) echo "devflow-kortix: unknown option $1" >&2; exit 2 ;;
  esac
done
want() { [ ${#ONLY[@]} -eq 0 ] && return 0; local o; for o in "${ONLY[@]}"; do [ "$o" = "$1" ] && return 0; done; return 1; }

ID="$(date +%s | tail -c 6)$$"
WAIT=${DEVFLOW_TIMEOUT:-900}
LOGS="${XDG_CACHE_HOME:-/work/.cache}/ptxp-devflow/$ID"
mkdir -p "$LOGS" && chmod 700 "$LOGS" "$(dirname "$LOGS")" 2>/dev/null
NPASS=0; NFAIL=0; NWARN=0; NSKIP=0; FAILED=()

# --- reporting ---------------------------------------------------------------
c() { [ -t 1 ] && [ -z "${NO_COLOR:-}" ] && printf '\033[%sm' "$1"; }
res() { # res PASS|FAIL|WARN|SKIP id text
  local tag=$1 id=$2; shift 2
  case $tag in
    PASS) NPASS=$((NPASS + 1)); printf '%sPASS%s %-4s %s\n' "$(c 32)" "$(c 0)" "$id" "$*" ;;
    FAIL) NFAIL=$((NFAIL + 1)); FAILED+=("$id"); printf '%sFAIL%s %-4s %s\n' "$(c 31)" "$(c 0)" "$id" "$*" ;;
    WARN) NWARN=$((NWARN + 1)); printf '%sWARN%s %-4s %s\n' "$(c 33)" "$(c 0)" "$id" "$*" ;;
    SKIP) NSKIP=$((NSKIP + 1)); printf '%sSKIP%s %-4s %s\n' "$(c 2)" "$(c 0)" "$id" "$*" ;;
  esac
}
# Mask anything that looks like a credential before a log tail reaches the terminal.
redact() {
  sed -E \
    -e 's/((KEY|SECRET|TOKEN|PASSWORD|PASS|PAT|DSN|DATABASE_URL|_URL)[A-Za-z0-9_]*["'"'"']?[=:] *["'"'"']?)[^"'"'"' ]+/\1***/g' \
    -e 's#(://[^:/@ ]+:)[^@ ]+@#\1***@#g' \
    -e 's/(sk|pk|rk|whsec|ghp|gho|github_pat|xox[abp]|sbp|eyJ)[A-Za-z0-9_.-]{12,}/\1_***/g' \
    -e 's/[A-Fa-f0-9]{40,}/<hex>/g'
}
tail_log() { echo "     ── last lines of $1 (redacted) ──"; tail -n "${2:-15}" "$1" 2>/dev/null | redact | sed 's/^/     | /'; }
# run <id> <text> <log-name> <cmd…>: PASS on exit 0, FAIL with a redacted tail otherwise.
run() {
  local id=$1 text=$2 log="$LOGS/$3.log"; shift 3
  local rc=0
  "$@" >"$log" 2>&1 || rc=$?
  if [ "$rc" = 0 ]; then res PASS "$id" "$text"; return 0; fi
  res FAIL "$id" "$text (exit $rc, log $log)"; tail_log "$log"; return 1
}
have() { command -v "$1" >/dev/null 2>&1; }
ver_ge() { [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -1)" = "$2" ]; } # ver_ge have want
port_busy() { ss -Hltn "sport = :$1" 2>/dev/null | grep -q .; }
# curl prints 000 itself when it cannot connect and exits non-zero: never append a
# second 000 ("000000" compared as a number is 0, which read as "answered").
http_code() { local c; c=$(curl -s -o /dev/null -m "${2:-5}" -w '%{http_code}' "$1" 2>/dev/null); case "$c" in [1-5][0-9][0-9]) echo "$c" ;; *) echo 000 ;; esac; }
wait_http() { # wait_http url seconds [max-code] -> 0 when the code is 1..max (default 399)
  local url=$1 left=$2 max=${3:-399} code
  while [ "$left" -gt 0 ]; do
    code=$(http_code "$url" 5)
    if [ "$code" != 000 ] && [ "$code" -le "$max" ]; then return 0; fi
    sleep 3; left=$((left - 3))
  done
  return 1
}

# Background servers we start: own session, killed by process group, never by pattern.
BG_PIDS=()
bg_start() { # bg_start <log> <dir> <cmd…>; sets BG
  local log=$1 dir=$2; shift 2
  ( cd "$dir" && exec setsid "$@" </dev/null >"$log" 2>&1 ) &
  BG=$!; BG_PIDS+=("$BG")
}
bg_stop() {
  local pid=$1 i
  kill -0 "$pid" 2>/dev/null || return 0
  kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null
  for i in $(seq 1 30); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
  kill -KILL -- "-$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
}
CLEANUPS=()
cleanup() {
  local p f
  for p in "${BG_PIDS[@]:-}"; do [ -n "$p" ] && bg_stop "$p"; done
  for f in "${CLEANUPS[@]:-}"; do [ -n "$f" ] && eval "$f" >/dev/null 2>&1; done
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Count `encrypted:` values dotenvx leaves after decrypting; never shows values.
# Prints the count, or "x" when dotenvx failed.
enc_left() { # enc_left <dotenvx-bin> <dir> <file> [extra args…]
  local dx=$1 dir=$2 f=$3; shift 3
  local out
  out=$(cd "$dir" && "$dx" get -f "$f" --format json "$@" 2>/dev/null) || { echo x; return; }
  printf '%s' "$out" | grep -o '"encrypted:' | wc -l | tr -d ' '
}
key_names() { grep -oE '^[A-Z_0-9]+=' "$1" 2>/dev/null | tr -d '=' | sort -u | tr '\n' ' '; }
mode_of() { stat -L -c %a "$1" 2>/dev/null; } # -L: moved secrets are symlinks into ~/.pt/secrets

# --- locate the repos --------------------------------------------------------
find_code() {
  local d
  for d in ${PTXP_CODE:-} /work /work/code "$HOME/code"; do
    [ -n "$d" ] || continue
    if [ -d "$d/suna/.git" ] || [ -d "$d/platinum/.git" ] || [ -d "$d/company/.git" ]; then echo "$d"; return; fi
  done
  echo "${PTXP_CODE:-/work}"
}
CODE=$(find_code)
SUNA="$CODE/suna"; PLAT="$CODE/platinum"; CO="$CODE/company"
echo "devflow-kortix: code root $CODE · logs $LOGS · run $ID"

# =============================================================================
# B: the box itself
# =============================================================================
if want base; then
  echo "── base"
  if [ "$(uname -s)" = Linux ] && [ "$(id -un)" = dev ] && [ "$(id -u)" = 1000 ] && [ "$HOME" = /home/dev ]; then
    res PASS B01 "Linux, dev uid 1000, HOME=/home/dev"
  else res FAIL B01 "expected Linux/dev/1000/home/dev, got $(uname -s)/$(id -un)/$(id -u)/$HOME"; fi

  macho=""
  IFS=: read -r -a pdirs <<<"$PATH"
  for d in "${pdirs[@]}"; do
    [ -d "$d" ] || continue
    for f in "$d"/*; do
      [ -f "$f" ] && [ -x "$f" ] || continue
      m=$(head -c4 "$f" 2>/dev/null | od -An -tx1 | tr -d ' \n')
      case "$m" in cffaedfe|cefaedfe|feedfacf|feedface|cafebabe) macho="$macho $f" ;; esac
    done
  done
  if [ -z "$macho" ]; then res PASS B02 "no Mach-O executable on PATH"
  else res FAIL B02 "Mach-O on PATH (exec format error):$(echo "$macho" | tr ' ' '\n' | head -8 | tr '\n' ' ')"; fi

  nv=$( (cd "${SUNA:-/}" 2>/dev/null || cd /; node -v) 2>/dev/null | tr -d v)
  case "$nv" in 22.*) res PASS B03 "node $nv (suna wants 22.x)" ;; "") res FAIL B03 "node missing" ;; *) res FAIL B03 "node $nv in suna (apps/web engines 22.x, CI 22)" ;; esac
  bv=$(bun --version 2>/dev/null || true)
  if [ -z "$bv" ]; then res FAIL B03 "bun missing"
  elif ! ver_ge "$bv" 1.4.2; then res FAIL B03 "bun $bv < 1.4.2 (platinum API bounds streamed files only on >= 1.4.2)"
  elif [ "$bv" != 1.4.3 ]; then res WARN B03 "bun $bv (suna CI pins 1.4.3; tests/bin/local.ts warns)"
  else res PASS B03 "bun $bv"; fi
  if [ -d "$SUNA" ]; then
    pv=$(cd "$SUNA" && pnpm -v 2>/dev/null || true)
    [ "$pv" = 8.11.0 ] && res PASS B03 "pnpm $pv in suna (packageManager)" || res FAIL B03 "pnpm '${pv:-missing}' in suna, want 8.11.0 (lockfile v6; pnpm 11 ignores package.json overrides)"
  fi
  gv=$(go env GOVERSION 2>/dev/null | tr -d go)
  if [ -n "$gv" ] && ver_ge "$gv" 1.24; then res PASS B03 "go $gv"; else res WARN B03 "go '${gv:-missing}' < 1.24 (suna app runtime skips)"; fi

  missing=""
  for t in git git-lfs gh jq lsof psql pg_isready python3 curl ss setsid cloudflared gitleaks dotenvx; do have "$t" || missing="$missing $t"; done
  [ -z "$missing" ] && res PASS B04 "tools present (cloudflared $(cloudflared --version 2>/dev/null | awk '{print $3}'), dotenvx $(dotenvx --version 2>/dev/null))" || res FAIL B04 "missing:$missing"
  shims=""; for t in pbcopy pbpaste security pt-open pt-postgres; do have "$t" || shims="$shims $t"; done
  [ -z "$shims" ] && res PASS B04 "box shims: pbcopy pbpaste security pt-open pt-postgres" || res FAIL B04 "box shims missing:$shims (box setup writes them)"
  have stripe && res PASS B04 "stripe CLI (optional)" || res SKIP B04 "stripe CLI absent (optional: pnpm stripe:listen, worktree --stripe)"
  have agent-browser && res PASS B04 "agent-browser $(agent-browser --version 2>/dev/null | awk '{print $2}')" || res WARN B04 "agent-browser absent (suna browser verification)"

  if docker info >/dev/null 2>&1; then
    res PASS B05 "docker daemon reachable as $(id -un)"
    docker compose version >/dev/null 2>&1 && res PASS B05 "docker compose" || res FAIL B05 "docker compose missing"
    run B05 "docker run hello-world" docker-hello docker run --rm hello-world || true
  else res FAIL B05 "docker info fails as $(id -un) (dockerd not started, or dev not in group docker)"; fi

  dc="$HOME/.docker/config.json"
  if [ -f "$dc" ] && grep -Eq '"credsStore" *: *"(desktop|osxkeychain)"|"currentContext" *: *"desktop-linux"' "$dc"; then
    res FAIL B06 "$dc carries Docker Desktop credsStore/currentContext from the Mac"
  else res PASS B06 "~/.docker/config.json portable"; fi

  kh="${KORTIX_HOME:-$HOME/.kortix}"
  case "$kh/" in "$HOME"/*) res FAIL B07 "worktree registry $kh/worktrees is on the shared home (set KORTIX_HOME=/work/.kortix)" ;;
    *) res PASS B07 "worktree registry per box ($kh)" ;; esac

  if [ -d "$SUNA" ]; then
    sp=$(cd "$SUNA" && pnpm store path 2>/dev/null || true)
    sd=$(stat -c %d "$(dirname "${sp:-/nonexistent}")" 2>/dev/null || echo ?)
    wd=$(stat -c %d "$CODE" 2>/dev/null || echo !)
    [ -n "$sp" ] && [ "$sd" = "$wd" ] && res PASS B08 "pnpm store on the code disk ($sp)" || res FAIL B08 "pnpm store '${sp:-?}' not on $CODE's filesystem (no hardlinks; FUSE home)"
  fi

  iw=$(sysctl -n fs.inotify.max_user_watches 2>/dev/null || echo 0)
  [ "$iw" -ge 524288 ] && res PASS B09 "inotify max_user_watches $iw" || res FAIL B09 "inotify max_user_watches $iw < 524288 (Next/Turbopack ENOSPC)"

  if unshare -Ur true 2>/dev/null; then res PASS B13 "unprivileged user namespaces (bubblewrap, Chromium sandbox)"
  else res FAIL B13 "unshare -Ur fails as $(id -un) (kernel.apparmor_restrict_unprivileged_userns)"; fi
  nf=$(ulimit -n 2>/dev/null || echo 0)
  [ "$nf" = unlimited ] || [ "$nf" -ge 65536 ] && res PASS B09 "open files limit $nf" || res WARN B09 "open files limit $nf < 65536 (watchers and dev servers)"

  run B10 "gh auth status" gh-auth gh auth status || true
  run B10 "git reaches a private-capable remote over HTTPS" git-ls-remote timeout 60 git ls-remote https://github.com/kortix-ai/suna.git HEAD || true

  bad=$(git config --global --get-all safe.directory 2>/dev/null | grep -cE '^/(Users|var/folders|private)/' || true)
  ok=$(git config --global --list 2>/dev/null | grep -ciE 'osxkeychain|code --wait' || true)
  [ "${bad:-0}" = 0 ] && [ "${ok:-0}" = 0 ] && res PASS B11 "~/.gitconfig portable" || res FAIL B11 "~/.gitconfig: $bad macOS safe.directory entries, $ok macOS helpers"

  leak=""
  for f in "$CODE"/*/apps/*/.env.keys "$CODE"/*/.env.keys; do
    [ -f "$f" ] && grep -q '^DOTENV_PRIVATE_KEY_PROD=' "$f" && leak="$leak $f"
  done
  for f in "$CODE"/*/apps/*/.vercel/.env.production.local; do [ -f "$f" ] && leak="$leak $f"; done
  [ -n "${DOTENVX_ARMOR_TOKEN:-}${DOTENV_ARMOR_TOKEN:-}" ] && leak="$leak env:ARMOR_TOKEN"
  [ -n "${DOTENV_PRIVATE_KEY_PROD:-}" ] && leak="$leak env:DOTENV_PRIVATE_KEY_PROD"
  [ -z "$leak" ] && res PASS B12 "no production key, prod env file or Armor token on the box" || res FAIL B12 "production-grade secret present:$leak"
fi

# =============================================================================
# S: suna
# =============================================================================
if want suna; then
  echo "── suna ($SUNA)"
  if [ ! -d "$SUNA/.git" ]; then res FAIL S01 "no checkout at $SUNA"; else
  cd "$SUNA" || exit 1
  origin=$(git remote get-url origin 2>/dev/null || true)
  case "$origin" in *kortix-ai/suna*) res PASS S01 "origin $origin, HEAD $(git rev-parse --abbrev-ref HEAD)" ;; *) res FAIL S01 "origin '$origin'" ;; esac
  STATUS0=$(git status --porcelain=v1 2>/dev/null | sort)

  hp=$(git config core.hooksPath || true)
  if [ -z "$hp" ]; then res FAIL S02 "core.hooksPath unset (fresh clone; pnpm ignore-scripts skips prepare)"
  else
    case "$hp" in /Users/*|/private/*) res FAIL S02 "core.hooksPath is a Mac path: $hp" ;;
      *) hd=$hp; case "$hd" in /*) ;; *) hd="$SUNA/$hd" ;; esac
         if [ -x "$hd/pre-commit" ] && [ -x "$hd/commit-msg" ] && [ -x "$hd/pre-push" ]; then res PASS S02 "hooks at $hp"; else res FAIL S02 "hooks missing in $hd"; fi ;;
    esac
    run S02 "pre-commit hook runs clean with nothing staged" hook-pre-commit git hook run pre-commit || true
  fi
  git config merge.i18n-catalog.driver >/dev/null && res PASS S03 "merge driver i18n-catalog registered" || res FAIL S03 "merge.i18n-catalog.driver missing (run sh scripts/register-merge-drivers.sh)"
  [ -n "$(git config user.email || true)" ] && res PASS S03 "commit identity $(git config user.name) set" || res FAIL S03 "no commit identity"

  run S04 "pnpm install --frozen-lockfile" suna-install pnpm install --frozen-lockfile || true
  STATUS1=$(git status --porcelain=v1 2>/dev/null | sort)
  [ "$STATUS0" = "$STATUS1" ] && res PASS S04 "install left git status unchanged" || res FAIL S04 "install changed git status (lockfile or tracked files rewritten)"
  sv=$(./node_modules/.bin/supabase --version 2>/dev/null | head -1)
  pin=$(python3 -c "import json;print(json.load(open('package.json'))['devDependencies'].get('supabase',''))" 2>/dev/null)
  [ -n "$sv" ] && [ "$sv" = "$pin" ] && res PASS S04 "supabase CLI $sv = pin" || res FAIL S04 "supabase CLI '$sv' != pin '$pin'"
  DX="$SUNA/node_modules/.bin/dotenvx"

  for app in api web; do
    k="apps/$app/.env.keys"
    if [ ! -e "$k" ]; then res FAIL S05 "$k missing (dev keys not moved)"; continue; fi
    n=$(key_names "$k"); m=$(mode_of "$(readlink -f "$k")")
    [ "$m" = 600 ] && res PASS S05 "$k mode 600" || res FAIL S05 "$k mode $m"
    case " $n " in *" DOTENV_PRIVATE_KEY "*) ;; *) res FAIL S05 "$k lacks DOTENV_PRIVATE_KEY (local profile)";; esac
    case " $n " in *" DOTENV_PRIVATE_KEY_DEV "*) res PASS S05 "$k has local + dev keys" ;; *) res FAIL S05 "$k lacks DOTENV_PRIVATE_KEY_DEV" ;; esac
    case " $n " in *" DOTENV_PRIVATE_KEY_PROD "*) res FAIL S05 "$k holds DOTENV_PRIVATE_KEY_PROD (production access)" ;; esac
    case " $n " in *" DOTENV_PRIVATE_KEY_STAGING "*)
      [ "${PTXP_APPROVED_STAGING:-0}" = 1 ] && res PASS S05 "$k staging key (approved)" || res WARN S05 "$k holds the staging key without PTXP_APPROVED_STAGING=1" ;; esac
    for f in .env .env.dev; do
      left=$(enc_left "$DX" "apps/$app" "$f")
      [ "$left" = 0 ] && res PASS S06 "apps/$app/$f decrypts (0 encrypted values left)" || res FAIL S06 "apps/$app/$f: ${left/x/dotenvx failed} encrypted values left"
    done
    left=$(enc_left "$DX" "apps/$app" .env.prod)
    if [ "$left" = x ] || [ "$left" != 0 ]; then res PASS S06 "apps/$app/.env.prod does not decrypt here"; else res FAIL S06 "apps/$app/.env.prod DECRYPTS on the box"; fi
  done
  if (cd apps/api && "$DX" get BLOCKED_COMMIT_TERMS -f .env 2>/dev/null | grep -q .); then res PASS S07 "commit guard can read BLOCKED_COMMIT_TERMS"; else res FAIL S07 "commit guard cannot decrypt BLOCKED_COMMIT_TERMS (it warns and allows)"; fi

  run S08 "kortix-api typecheck" suna-tc-api pnpm --filter kortix-api typecheck || true
  run S08 "kortix-api lint" suna-lint-api pnpm --filter kortix-api lint || true
  run S08 "web typecheck" suna-tc-web pnpm --filter Kortix-Computer-Frontend typecheck || true
  run S08 "@kortix/db typecheck" suna-tc-db pnpm --filter @kortix/db typecheck || true
  run S08 "pnpm check (touched packages)" suna-check pnpm check || true

  run S09 "worktree CLI unit tests" suna-wt-tests bun test scripts/worktree/__tests__ || true
  run S09 "test-guard unit test" suna-guard-test node --test scripts/test-guard.test.mjs || true
  pick() { local f; for f in "$@"; do [ -f "$f" ] && { echo "$f"; return; }; done; }
  af=$(pick apps/api/src/capture/events.test.ts apps/api/src/snapshots/runtime-freshness.test.ts)
  [ -n "$af" ] && { run S09 "kortix-api ${af#apps/api/}" suna-api-file pnpm --filter kortix-api test "./${af#apps/api/}" || true; } || res SKIP S09 "no known kortix-api test file"
  df=$(pick packages/db/scripts/catalog.test.ts packages/db/scripts/file-and-stamp.test.ts)
  [ -n "$df" ] && { run S09 "@kortix/db ${df#packages/db/}" suna-db-file pnpm --filter @kortix/db test "./${df#packages/db/}" || true; } || res SKIP S09 "no known @kortix/db test file"

  if [ "$STACK" = 1 ] && docker info >/dev/null 2>&1; then
    # S10: the primary stack, the way pnpm dev runs it.
    busy=""; for p in 3000 8008 8090; do port_busy $p && busy="$busy $p"; done
    if [ -n "$busy" ]; then res SKIP S10 "ports$busy already in use (another stack runs; not touching it)"; else
      if run S10 "local Supabase starts (kortix-local)" suna-sb-start bash -c 'cd supabase && ../node_modules/.bin/supabase status >/dev/null 2>&1 || { ../node_modules/.bin/supabase stop >/dev/null 2>&1; ../node_modules/.bin/supabase start; }'; then
        DBURL=$(cd supabase && ../node_modules/.bin/supabase status -o env 2>/dev/null | sed -n 's/^DB_URL="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' | head -1)
        if [ -n "$DBURL" ]; then
          run S10 "local DB prereqs + forward migrations (migrate:local)" suna-migrate env DATABASE_URL="$DBURL" bash -c \
            'if [ -f packages/db/scripts/test-prereqs.sql ]; then psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -f packages/db/scripts/test-prereqs.sql; fi && pnpm --filter @kortix/db migrate:local' || true
        else res FAIL S10 "supabase status gave no DB_URL"; fi
        unset DBURL
      fi
      bg_start "$LOGS/suna-dev.log" "$SUNA" pnpm dev; DEVPID=$BG
      if wait_http http://localhost:8008/v1/health "$WAIT" 299; then res PASS S10 "pnpm dev: API :8008/v1/health"; else res FAIL S10 "pnpm dev: API never healthy (log $LOGS/suna-dev.log)"; tail_log "$LOGS/suna-dev.log" 25; fi
      wait_http http://localhost:8090/health/live 120 299 && res PASS S10 "LLM gateway :8090" || res FAIL S10 "LLM gateway :8090 not live"
      wait_http http://localhost:3000/ "$WAIT" 499 && res PASS S10 "web :3000 answers (code $(http_code http://localhost:3000/ 60))" || res FAIL S10 "web :3000 never answered"
      turl=$(grep -oE 'https://[a-z0-9.-]+\.trycloudflare\.com' "$LOGS/suna-dev.log" | tail -1)
      if [ -n "$turl" ]; then wait_http "$turl/v1/health" 60 299 && res PASS S10 "tunnel $turl reaches the API (sandbox callback)" || res FAIL S10 "tunnel $turl does not answer /v1/health"
      else res WARN S10 "no cloudflared quick tunnel in the log (KORTIX_URL preset or provider not cloud)"; fi
      bg_stop "$DEVPID"; sleep 2
      left=""; for p in 3000 8008 8090; do port_busy $p && left="$left $p"; done
      [ -z "$left" ] && res PASS S10 "pnpm dev stopped cleanly (ports free)" || res FAIL S10 "ports$left still held after stop"

      run S11 "pnpm test -- --id ACC-4" suna-flow-acc4 timeout 1800 pnpm test -- --id ACC-4 || true

      # S12: a throwaway worktree through the real CLI, removed afterwards.
      WT="ptxp-parity-$ID"; WTDIR="$(dirname "$SUNA")/suna-$WT"
      CLEANUPS+=("cd '$SUNA' && pnpm worktree nuke '$WT' --force --yes; git worktree remove --force '$WTDIR'; git branch -D '$WT'")
      if run S12 "pnpm worktree create --name $WT --yes --no-start" suna-wt-create pnpm worktree create --name "$WT" --yes --no-start; then
        [ -f "$WTDIR/.kortix-worktree.json" ] && res PASS S12 "marker written in $WTDIR" || res FAIL S12 "no .kortix-worktree.json in $WTDIR"
        J=$(pnpm -s worktree list "$WT" --json 2>/dev/null)
        WAPI=$(printf '%s' "$J" | WT="$WT" python3 -c 'import json,os,sys
rows=[r for r in json.load(sys.stdin) if r.get("name")==os.environ["WT"]]
p=rows[0].get("ports",{}) if rows else {}
print(p.get("api",""), p.get("web",""))' 2>/dev/null)
        read -r PAPI PWEB <<<"$WAPI"
        if [ -n "${PAPI:-}" ]; then
          res PASS S12 "registry slot ports api $PAPI web $PWEB"
          bg_start "$LOGS/suna-wt-start.log" "$SUNA" pnpm worktree start "$WT" --no-tunnel; WTPID=$BG
          wait_http "http://localhost:$PAPI/v1/health" "$WAIT" 299 && res PASS S12 "worktree API :$PAPI healthy" || { res FAIL S12 "worktree API :$PAPI never healthy"; tail_log "$LOGS/suna-wt-start.log" 25; }
          wait_http "http://localhost:$PWEB/" "$WAIT" 499 && res PASS S12 "worktree web :$PWEB answers" || res FAIL S12 "worktree web :$PWEB never answered"
          run S12 "pnpm worktree stop $WT" suna-wt-stop pnpm worktree stop "$WT" || true
          bg_stop "$WTPID"; sleep 2
          { port_busy "$PAPI" || port_busy "$PWEB"; } && res FAIL S12 "slot ports still held after stop" || res PASS S12 "slot ports free after stop"
        else res FAIL S12 "pnpm worktree list --json gave no ports"; fi
      fi
      run S12 "pnpm worktree nuke $WT --force --yes" suna-wt-nuke pnpm worktree nuke "$WT" --force --yes || true
      if [ -n "$(git rev-parse --verify --quiet "refs/heads/$WT")" ]; then
        if [ -z "$(git log --oneline "origin/dev..$WT" 2>/dev/null)" ]; then git branch -D "$WT" >/dev/null 2>&1; fi
      fi
      [ ! -e "$WTDIR" ] && ! git worktree list --porcelain | grep -q "suna-$WT" && res PASS S12 "worktree removed, slot freed" || res FAIL S12 "worktree $WTDIR still present"
    fi
  else res SKIP S10 "servers, flow and worktree lifecycle (--no-stack or no Docker)"; fi

  run S13 "gh workflow view deploy-dev.yml (read only)" suna-gh-wf gh workflow view deploy-dev.yml -R kortix-ai/suna || true
  if [ "$DEEP" = 1 ]; then
    run S14 "pnpm test -- --sdk-only" suna-sdk timeout 3600 pnpm test -- --sdk-only || true
    run S14 "pnpm test -- --db-only tests/migration" suna-dbsuite timeout 3600 pnpm test -- --db-only tests/migration || true
  fi
  STATUS2=$(git status --porcelain=v1 2>/dev/null | sort)
  [ "$STATUS0" = "$STATUS2" ] && res PASS S01 "git status unchanged by this run" || res WARN S01 "git status changed during the run (generated files?)"
  fi
fi

# =============================================================================
# P: platinum
# =============================================================================
if want platinum; then
  echo "── platinum ($PLAT)"
  if [ ! -d "$PLAT/.git" ]; then res FAIL P01 "no checkout at $PLAT"; else
  cd "$PLAT" || exit 1
  origin=$(git remote get-url origin 2>/dev/null || true)
  case "$origin" in *kortix-ai/platinum*) res PASS P01 "origin $origin, HEAD $(git rev-parse --abbrev-ref HEAD)" ;; *) res FAIL P01 "origin '$origin'" ;; esac
  [ "$(git config core.hooksPath || true)" = .githooks ] && [ -x .githooks/pre-commit ] && res PASS P01 "hooks at .githooks" || res FAIL P01 "core.hooksPath != .githooks (run bash infra/install-git-hooks.sh)"
  have gitleaks && res PASS P01 "gitleaks $(gitleaks version 2>/dev/null)" || res FAIL P01 "gitleaks missing (pre-commit secret scan degraded)"
  STATUS0=$(git status --porcelain=v1 2>/dev/null | sort)

  run P02 "apps/api bun install --frozen-lockfile (postinstall builds sdk-ts)" plat-install-api bash -c 'cd apps/api && bun install --frozen-lockfile' || true
  run P02 "apps/web bun install --frozen-lockfile" plat-install-web bash -c 'cd apps/web && bun install --frozen-lockfile' || true
  run P02 "root bun install --frozen-lockfile" plat-install-root bun install --frozen-lockfile || true
  [ "$STATUS0" = "$(git status --porcelain=v1 2>/dev/null | sort)" ] && res PASS P02 "installs left git status unchanged" || res FAIL P02 "installs changed git status"

  k=apps/api/.env.keys
  if [ -e "$k" ]; then
    n=$(key_names "$k"); m=$(mode_of "$(readlink -f "$k")")
    [ "$m" = 600 ] && res PASS P03 "$k mode 600" || res FAIL P03 "$k mode $m"
    case " $n " in *" DOTENV_PRIVATE_KEY_DEV "*) res PASS P03 "$k has the dev key" ;; *) res FAIL P03 "$k lacks DOTENV_PRIVATE_KEY_DEV" ;; esac
    case " $n " in *" DOTENV_PRIVATE_KEY_PROD "*) res FAIL P03 "$k holds the production key" ;; esac
    case " $n " in *" DOTENV_PRIVATE_KEY_STAGING "*) [ "${PTXP_APPROVED_STAGING:-0}" = 1 ] && res PASS P03 "staging key (approved)" || res WARN P03 "$k holds the staging key without approval" ;; esac
  else res FAIL P03 "$k missing (dev key not moved; the box has no Armor session by design)"; fi

  out=$(cd apps/api && PT_ENV_NO_ARMOR=1 bun run env:check 2>&1); rc=$?
  printf '%s\n' "$out" > "$LOGS/plat-env-check.log"
  if [ $rc = 0 ] && printf '%s' "$out" | grep -q '^ok   dev'; then res PASS P04 "env:check: dev decrypts, every committed value is ciphertext"
  else res FAIL P04 "env:check exit $rc or dev does not decrypt"; tail_log "$LOGS/plat-env-check.log"; fi
  for lane in staging prod; do
    if printf '%s' "$out" | grep -q "^ok   $lane"; then
      [ "$lane" = staging ] && [ "${PTXP_APPROVED_STAGING:-0}" = 1 ] && res PASS P04 "staging decrypts (approved)" || res FAIL P04 "$lane DECRYPTS on the box"
    else res PASS P04 "$lane does not decrypt here"; fi
  done

  el=apps/api/.env.local
  if [ -f "$el" ]; then
    [ "$(mode_of "$el")" = 600 ] && res PASS P05 "$el mode 600" || res FAIL P05 "$el mode $(mode_of "$el")"
    lane=$(python3 - "$el" <<'PY'
import sys,re,urllib.parse
for l in open(sys.argv[1]):
    m=re.match(r'^PT_PUBLIC_API_URL=["\']?([^"\'\s]+)',l)
    if m: print(urllib.parse.urlparse(m.group(1)).hostname or ''); break
PY
)
    [ "$lane" = api-dev.platinum.dev ] && res PASS P05 "materialized profile is the dev lane" || res FAIL P05 "apps/api/.env.local points at '$lane', not api-dev.platinum.dev"
  else res FAIL P05 "$el missing (run: cd apps/api && bun run env:pull dev)"; fi

  if [ "$STACK" = 1 ] && [ -f "$el" ]; then
    # The dev profile's DATABASE_URL is loopback; on the Mac a Homebrew postgres serves it.
    PGLOOP=x
    eval "$(python3 - "$el" <<'PY'
import sys,re,shlex,urllib.parse
for l in open(sys.argv[1]):
    m=re.match(r'^DATABASE_URL=["\']?([^"\'\s]+)',l)
    if not m: continue
    u=urllib.parse.urlparse(m.group(1))
    loop=u.hostname in ('127.0.0.1','localhost','::1')
    print('PGLOOP=%d PGPORT_=%s PGUSER_=%s PGDB_=%s' % (loop, u.port or 5432, shlex.quote(u.username or ''), shlex.quote((u.path or '/').lstrip('/'))))
    print('export POSTGRES_PASSWORD=%s' % shlex.quote(urllib.parse.unquote(u.password or '')))
    break
PY
)"
    if [ "${PGLOOP:-0}" = 1 ]; then
      if pg_isready -q -h 127.0.0.1 -p "$PGPORT_" 2>/dev/null; then res PASS P06 "a Postgres serves the loopback DATABASE_URL (:$PGPORT_)"
      elif have pt-postgres && docker info >/dev/null 2>&1; then
        # The image's helper: the role, password and db from the file, through docker's env.
        run P06 "pt-postgres up: the box's dev Postgres (postgres:16, data on /work/.data)" plat-pg env -u POSTGRES_PASSWORD -u DATABASE_URL pt-postgres up --env-file "$el" || true
      elif docker info >/dev/null 2>&1; then
        PGC="ptxp-devflow-pg-$ID"
        CLEANUPS+=("docker rm -f '$PGC'")
        if POSTGRES_USER="$PGUSER_" POSTGRES_DB="$PGDB_" docker run -d --name "$PGC" -p "127.0.0.1:$PGPORT_:5432" \
             -e POSTGRES_USER -e POSTGRES_DB -e POSTGRES_PASSWORD --tmpfs /var/lib/postgresql/data postgres:16 >"$LOGS/plat-pg.log" 2>&1; then
          for _ in $(seq 1 60); do pg_isready -q -h 127.0.0.1 -p "$PGPORT_" && break; sleep 1; done
          pg_isready -q -h 127.0.0.1 -p "$PGPORT_" && res WARN P06 "nothing served :$PGPORT_; started a throwaway postgres:16 (onboarding must provide a persistent one)" || res FAIL P06 "throwaway postgres did not come up"
        else res FAIL P06 "could not start postgres:16"; tail_log "$LOGS/plat-pg.log"; fi
      else res FAIL P06 "no Postgres on :$PGPORT_ and no Docker"; fi
    elif [ "$PGLOOP" = x ]; then res FAIL P06 "apps/api/.env.local has no DATABASE_URL"
    else res PASS P06 "DATABASE_URL is not loopback"; fi
    unset POSTGRES_PASSWORD
    run P06 "bun run db:migrate" plat-migrate bash -c 'cd apps/api && bun run db:migrate' || true

    PPORT=$(grep -oE '^PORT=[0-9]+' "$el" | cut -d= -f2); PPORT=${PPORT:-3000}
    if port_busy "$PPORT"; then res SKIP P07 "port $PPORT busy (not touching another server)"; else
      bg_start "$LOGS/plat-api.log" "$PLAT/apps/api" bun run dev; PAPID=$BG
      wait_http "http://127.0.0.1:$PPORT/health" 180 299 && res PASS P07 "bun run dev: :$PPORT/health" || { res FAIL P07 "API :$PPORT/health never 2xx"; tail_log "$LOGS/plat-api.log" 25; }
      bg_stop "$PAPID"
    fi
  else res SKIP P06 "local Postgres, migrate and API run (--no-stack or no .env.local)"; fi

  run P08 "bun tests/test.ts validate" plat-flows bun tests/test.ts validate || true
  for f in apps/api/src/inlineTemplateName.test.ts apps/api/src/sandboxEnvExec.test.ts; do
    [ -f "$f" ] && { run P08 "bun test ${f#apps/api/}" "plat-$(basename "$f" .ts)" bash -c "cd apps/api && bun test ./${f#apps/api/}" || true; }
  done
  run P08 "apps/edge bun test" plat-edge bash -c 'cd apps/edge && bun install --frozen-lockfile >/dev/null && bun test' || true
  run P08 "apps/web bun test test" plat-web-test bash -c 'cd apps/web && bun test test' || true

  run P09 "apps/web lint" plat-web-lint bash -c 'cd apps/web && bun run lint' || true
  run P09 "apps/web typecheck" plat-web-tc bash -c 'cd apps/web && bun run typecheck' || true
  if [ "$STACK" = 1 ]; then
    if port_busy 3000; then res SKIP P09 "port 3000 busy"; else
      bg_start "$LOGS/plat-web.log" "$PLAT/apps/web" bun run dev; PWPID=$BG
      wait_http http://localhost:3000/ "$WAIT" 499 && res PASS P09 "web dev :3000 answers" || { res FAIL P09 "web dev :3000 never answered"; tail_log "$LOGS/plat-web.log"; }
      bg_stop "$PWPID"
    fi
  fi

  for mod in hosts/*/go.mod; do
    [ -f "$mod" ] || continue; d=$(dirname "$mod")
    run P10 "go vet ($d)" "plat-vet-$(basename "$d")" bash -c "cd '$d' && go vet ./..." || true
  done

  PWT="ptxp-parity-$ID"; PWTDIR="$(dirname "$PLAT")/platinum-$PWT"
  CLEANUPS+=("git -C '$PLAT' worktree remove --force '$PWTDIR'; git -C '$PLAT' branch -D '$PWT'")
  if run P11 "git worktree add from origin/main" plat-wt-add bash -c "git fetch -q origin main && git worktree add -q -b '$PWT' '$PWTDIR' origin/main"; then
    [ -z "$(git -C "$PWTDIR" status --porcelain)" ] && res PASS P11 "new worktree is clean" || res FAIL P11 "new worktree is dirty"
    run P11 "git worktree remove + branch delete" plat-wt-rm bash -c "git worktree remove '$PWTDIR' && git branch -D '$PWT'" || true
  fi

  run P12 "gh workflow view deploy-cp.yml (read only)" plat-gh-wf gh workflow view deploy-cp.yml -R kortix-ai/platinum || true
  [ -z "${PLATINUM_CI_TOKEN:-}" ] && res PASS P12 "PLATINUM_CI_TOKEN absent (promotions stay on the Mac unless approved)" || res WARN P12 "PLATINUM_CI_TOKEN present: this box can dispatch promotions"
  if [ "$DEEP" = 1 ]; then
    run P13 "bun tests/test.ts run offline" plat-offline timeout 5400 bun tests/test.ts run offline || true
  fi
  [ "$STATUS0" = "$(git status --porcelain=v1 2>/dev/null | sort)" ] && res PASS P01 "git status unchanged by this run" || res WARN P01 "git status changed during the run"
  fi
fi

# =============================================================================
# C: company
# =============================================================================
if want company; then
  echo "── company ($CO)"
  if [ ! -d "$CO/.git" ]; then res FAIL C01 "no checkout at $CO"; else
  cd "$CO" || exit 1
  origin=$(git remote get-url origin 2>/dev/null || true)
  case "$origin" in *kortix-ai/company*) res PASS C01 "origin $origin" ;; *) res FAIL C01 "origin '$origin'" ;; esac
  git remote get-url github >/dev/null 2>&1 && res PASS C01 "remote github" || res WARN C01 "remote github missing (carried from the Mac's .git/config)"
  [ "$(git config pull.ff || true)" = only ] && res PASS C01 "pull.ff=only" || res FAIL C01 "pull.ff != only (repo-local config not carried)"
  [ "$(git config user.name || true)" = "Kortix Agent" ] && res PASS C01 "identity Kortix Agent" || res FAIL C01 "identity '$(git config user.name || true)' (AGENTS.md requires Kortix Agent)"

  if have kortix; then
    kb=$(command -v kortix); m=$(head -c4 "$(readlink -f "$kb")" | od -An -tx1 | tr -d ' \n')
    case "$m" in cffaedfe|cafebabe) res FAIL C02 "kortix at $kb is a Mach-O binary" ;; *) res PASS C02 "kortix $(kortix --version 2>/dev/null | head -1 | awk '{print $NF}')" ;; esac
    run C03 "kortix validate" co-validate kortix validate || true
  else res FAIL C02 "kortix CLI missing (company-suites skips kortix validate)"; res SKIP C03 "kortix validate"; fi
  for t in bun node jq; do have $t || res FAIL C02 "$t missing"; done

  # C04 is parity, not company's own health: suites that fail the same way
  # on the Mac at the same commit are company's state, which PTXP must not
  # change. With the Mac baseline (DEVFLOW_C04_MAC_FAILS, its HEAD in
  # DEVFLOW_C04_MAC_HEAD) the item passes when the box fails exactly those.
  if [ "$DEEP" = 1 ]; then c4what="scripts/company-suites (full)"; c4args=(); c4t=3600; else c4what="scripts/company-suites --fast"; c4args=(--fast); c4t=1800; fi
  c4rc=0; timeout "$c4t" scripts/company-suites "${c4args[@]}" >"$LOGS/co-suites.log" 2>&1 || c4rc=$?
  box_fails=$(sed -nE 's/^suite: ([^ ]+) FAIL .*/\1/p' "$LOGS/co-suites.log" | sort -u | tr '\n' ' ' | sed 's/ $//')
  mac_fails=$(printf '%s\n' ${DEVFLOW_C04_MAC_FAILS:-} | sort -u | tr '\n' ' ' | sed 's/ $//')
  head_now=$(git rev-parse --short HEAD 2>/dev/null || true)
  if [ "$c4rc" = 0 ]; then res PASS C04 "$c4what"
  elif [ -z "${DEVFLOW_C04_MAC_FAILS+set}" ]; then
    res FAIL C04 "$c4what (exit $c4rc; failing: ${box_fails:-none parsed}; no Mac baseline: set DEVFLOW_C04_MAC_FAILS to the suites failing on the Mac at $head_now, log $LOGS/co-suites.log)"; tail_log "$LOGS/co-suites.log"
  elif [ -n "${DEVFLOW_C04_MAC_HEAD:-}" ] && [ "${DEVFLOW_C04_MAC_HEAD:0:7}" != "${head_now:0:7}" ]; then
    res FAIL C04 "$c4what: the Mac baseline is for ${DEVFLOW_C04_MAC_HEAD}, the box is at $head_now"
  elif [ "$box_fails" = "$mac_fails" ]; then
    res PASS C04 "$c4what: parity with the Mac at $head_now (the same ${box_fails:+suites fail on both: }${box_fails:-none})"
  else
    res FAIL C04 "$c4what: box fails [${box_fails}], the Mac fails [${mac_fails}] at $head_now (log $LOGS/co-suites.log)"; tail_log "$LOGS/co-suites.log"
  fi
  if [ -f .env ]; then
    # R23: a dev-lane move carries the file filtered to its non-credential keys;
    # only credential-bearing names (by name, never by value) mean secrets arrived.
    cred=$(key_names .env | tr ' ' '\n' | grep -cE 'ARMOR|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|_KEY$|API_KEY|ACCESS_KEY|_DSN$|DATABASE_URL$' || true)
    if [ "${PTXP_APPROVED_COMPANY_ENV:-0}" = 1 ]; then res PASS C05 "company/.env present (approved), mode $(mode_of .env)"
    elif [ "${cred:-0}" = 0 ]; then res PASS C05 "company/.env carries $(key_names .env | wc -w | tr -d ' ') non-credential keys only (business secrets held), mode $(mode_of .env)"
    else res FAIL C05 "company/.env on the box with $cred credential-named keys without approval (Armor token, live Stripe, Slack, agent-kortix token)"; fi
  else res PASS C05 "company/.env held on the Mac"; fi
  have security && res PASS C06 "security shim present" || res SKIP C06 "no security shim: scripts/kc and Keychain helpers are Mac-only"
  fi
fi

# --- summary -----------------------------------------------------------------
echo "devflow-kortix: $NPASS pass · $NFAIL fail · $NWARN warn · $NSKIP skip${FAILED[*]:+ · failed: $(printf '%s\n' "${FAILED[@]}" | sort -u | tr '\n' ' ')}"
echo "devflow-kortix: logs in $LOGS (mode 700; may hold service output, never shown unredacted)"
[ "$NFAIL" = 0 ]
