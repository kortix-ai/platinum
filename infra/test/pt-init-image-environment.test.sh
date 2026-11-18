#!/bin/bash
# THE IMAGE'S OWN /etc/environment IS NOT THE CONTAINER'S ENV (2026-11-16).
#
# pt-init (template-from-docker.sh) lands the create-time env in
# /etc/environment, from /etc/pt-env or the pt_env= cmdline token, then exports
# /etc/pt-image-env (the image's Config.Env) and /etc/environment. With no
# create-time env, /etc/environment was still exported: the image's own file,
# in pam_env syntax. Ubuntu ships
#     PATH="/usr/local/sbin:/usr/local/bin:...:/snap/bin"
# so every command got literal quotes in PATH, and lost the image's own ENV PATH
# (Harbor integration build on Terminal-Bench images, prod). Docker never
# applies /etc/environment to a container. This suite runs pt-init's env block
# exactly as the script embeds it, against a fake root, under each POSIX shell
# found, and checks:
#   1. no create-time env: the image's Config.Env PATH, no quotes, nothing from
#      the image's /etc/environment, and that file left as it was;
#   2. /etc/pt-env: its values win, and /etc/environment holds exactly them;
#   3. the legacy pt_env= cmdline token still lands and is exported.
# PT_INIT_SCRIPT=<file> runs it against another copy of the script.
set -u
cd "$(dirname "$0")/.."
fail=0
pass() { echo "  PASS $*"; }
bad() { echo "  FAIL $*"; fail=1; }

SCRIPT=${PT_INIT_SCRIPT:-scripts/template-from-docker.sh}
BLOCK=$(awk '/^(_pt_env_seeded=|if \[ -f \/etc\/pt-env \]; then)$/ && !s {s=1} s {print} s && /_pt_export_env_file \/etc\/environment$/ {exit}' "$SCRIPT")
printf '%s\n' "$BLOCK" | grep -q '_pt_export_env_file /etc/pt-image-env' \
  || { echo "  FAIL $SCRIPT: no env block from the /etc/pt-env seed to the /etc/environment export"; exit 1; }

WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
# Same block, rooted in a scratch directory instead of the guest's /.
printf '%s\n' "$BLOCK" | sed 's#/etc/#$ROOT/etc/#g' > "$WORK/block.sh"

IMAGE_PATH=/opt/venv/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
UBUNTU_ENV='PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/games:/usr/local/games:/snap/bin"'

# fresh_root <name>: a root with the image's Config.Env and Ubuntu's own /etc/environment.
fresh_root() {
  local r="$WORK/$1"; rm -rf "$r"; mkdir -p "$r/etc"
  printf 'PATH=%s\nLANG=C.UTF-8\n' "$IMAGE_PATH" > "$r/etc/pt-image-env"
  printf '%s\nSTALE_FROM_IMAGE=1\n' "$UBUNTU_ENV" > "$r/etc/environment"
  echo "$r"
}
# run_block <root> <cmdline>: pt-init's env afterwards under shell sh_, one KEY=VALUE per line.
run_block() { env -i ROOT="$1" CMDLINE="$2" "${sh_[@]}" -c '. "$0"; env' "$WORK/block.sh" | grep -v -E '^(ROOT|CMDLINE|PWD|SHLVL|OLDPWD|_)='; }
get() { printf '%s\n' "$1" | sed -n "s/^$2=//p"; }

shells=()
for s in dash sh 'bash --posix' 'busybox sh'; do command -v "${s%% *}" >/dev/null 2>&1 && shells+=("$s"); done
[ "${#shells[@]}" -gt 0 ] || bad "no POSIX shell found"

for s in "${shells[@]}"; do
  sh_=(${s})
  # 1. No create-time env.
  r=$(fresh_root none); before=$(cat "$r/etc/environment")
  out=$(run_block "$r" "console=ttyS0 root=/dev/vda")
  p=$(get "$out" PATH)
  [ "$p" = "$IMAGE_PATH" ] && pass "$s: no create env: PATH is the image's Config.Env PATH" \
    || bad "$s: no create env: PATH=$p (want $IMAGE_PATH)"
  case "$p" in *'"'*) bad "$s: no create env: PATH carries literal quotes" ;; esac
  [ -z "$(get "$out" STALE_FROM_IMAGE)" ] && pass "$s: no create env: nothing from the image's /etc/environment" \
    || bad "$s: no create env: the image's /etc/environment was exported"
  [ "$(cat "$r/etc/environment")" = "$before" ] && pass "$s: no create env: the image's /etc/environment is left as it was" \
    || bad "$s: no create env: /etc/environment was rewritten"

  # 2. Create-time env from /etc/pt-env.
  r=$(fresh_root ptenv); printf 'PATH=/custom/bin:/usr/bin:/bin\nGREETING=hello world\n' > "$r/etc/pt-env"
  out=$(run_block "$r" "console=ttyS0")
  [ "$(get "$out" PATH)" = /custom/bin:/usr/bin:/bin ] && [ "$(get "$out" GREETING)" = "hello world" ] \
    && pass "$s: /etc/pt-env: its values are exported and win over the image's" \
    || bad "$s: /etc/pt-env: PATH=$(get "$out" PATH) GREETING=$(get "$out" GREETING)"
  [ "$(cat "$r/etc/environment")" = "$(cat "$r/etc/pt-env")" ] && [ -z "$(get "$out" STALE_FROM_IMAGE)" ] \
    && pass "$s: /etc/pt-env: /etc/environment holds exactly the create-time env" \
    || bad "$s: /etc/pt-env: /etc/environment is not the create-time env"

  # 3. Legacy pt_env= cmdline token, no /etc/pt-env.
  r=$(fresh_root cmdline); tok=$(printf 'A=1&B=two' | base64 | tr -d '\n')
  out=$(run_block "$r" "console=ttyS0 pt_env=$tok quiet")
  [ "$(get "$out" A)" = 1 ] && [ "$(get "$out" B)" = two ] && [ "$(get "$out" PATH)" = "$IMAGE_PATH" ] \
    && pass "$s: pt_env= token: landed and exported over the image's env" \
    || bad "$s: pt_env= token: A=$(get "$out" A) B=$(get "$out" B) PATH=$(get "$out" PATH)"
done

[ "$fail" = 0 ] && echo "pt-init-image-environment: all passed" || echo "pt-init-image-environment: FAILED"
exit "$fail"
