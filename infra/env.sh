#!/usr/bin/env bash
# Platinum env management — one entry point for the dotenvx profiles.
#
#   apps/api/.env.dev    encrypted profile for the DEV control plane   (dnah-cp)
#   apps/api/.env.prod   encrypted profile for the PROD control plane  (pt-cp)
#   apps/api/.env.local  plaintext, gitignored, YOUR machine only
#   apps/api/.env.keys   private decryption keys, gitignored, NEVER commit
#
# The encrypted files are the source of truth for /etc/platinum.env on the
# control planes. `render` is what closes the loop: it decrypts a profile and
# installs it on the box. Full runbook: docs/env-management.md
#
# Commands
#   check                  every profile decrypts, keypairs are distinct
#   ls      <profile>      key names in a profile (never values)
#   get     <profile> KEY  print one value (the only command that prints one)
#   set     <profile> KEY VALUE   encrypt a new value into the profile
#   pull    <profile>      write apps/api/.env.local from a profile (plaintext)
#   diff    <profile>      compare the profile against the LIVE box (names only)
#   render  <profile> [--apply]   install the profile as /etc/platinum.env
#
# `diff` and `render` need SSH to the target host; everything else is local.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
API="$ROOT/apps/api"
# Always the version pinned in apps/api — `bunx dotenvx` from the repo root
# resolves a different release whose flags differ, so pin the binary, not the
# name. --no-armor/--no-native are SUBCOMMAND flags (they follow the verb) and
# keep the CLI off the hosted vault and the OS keychain: a run is reproducible
# from .env.keys alone and never prompts, which is what CI needs.
DOTENVX_BIN="$API/node_modules/.bin/dotenvx"
# CI checks out without installing, so fall back to a PINNED bunx download.
DOTENVX_PINNED="@dotenvx/dotenvx@2.18.0"
# -fk is explicit because dotenvx resolves .env.keys relative to the CWD for
# some verbs: without it, `decrypt` from the repo root fails on files it can
# `get` fine. Pass the key file every time and the CWD stops mattering.
dx() {
  local verb="$1"; shift
  local fk=(); [ -f "$API/.env.keys" ] && fk=(-fk "$API/.env.keys")
  if [ -x "$DOTENVX_BIN" ]; then
    "$DOTENVX_BIN" "$verb" --no-armor --no-native "${fk[@]}" "$@"
  else
    bunx "$DOTENVX_PINNED" "$verb" --no-armor --no-native "${fk[@]}" "$@"
  fi
}

# Machine- or deploy-managed keys: they live ON the box, never in a profile.
# PT_SOURCE_VERSION is stamped by deploy-bundle.sh; PUBLIC_HOST_IP is per node.
PRESERVE=(PT_SOURCE_VERSION PUBLIC_HOST_IP)

die() { echo "error: $*" >&2; exit 1; }

# profile name → env file + ssh target of the control plane it configures
profile_file() {
  case "$1" in
    dev)  echo "$API/.env.dev" ;;
    prod) echo "$API/.env.prod" ;;
    *)    die "unknown profile '$1' (dev|prod)" ;;
  esac
}
profile_host() {
  case "$1" in
    dev)  echo "${PT_DEV_CP_SSH:-dnah-cp}" ;;
    prod) echo "${PT_PROD_CP_SSH:-pt-cp}" ;;
    *)    die "unknown profile '$1' (dev|prod)" ;;
  esac
}
# Probe rather than assume: dnah-cp logs in as a sudo user, pt-cp as root, and
# a new node could be either. One round trip settles it.
remote_sudo() {
  local host; host="$(profile_host "$1")"
  [ "$(ssh "$host" 'id -u' 2>/dev/null)" = "0" ] && echo "" || echo "sudo "
}

need_key() {
  local p="$1" var="DOTENV_PRIVATE_KEY_$(echo "$p" | tr '[:lower:]' '[:upper:]')"
  [ -n "${!var:-}" ] && return 0
  [ -f "$API/.env.keys" ] && grep -q "^$var=" "$API/.env.keys" && return 0
  die "no $var — put it in apps/api/.env.keys or export it (see docs/env-management.md)"
}

# Two tiers, on purpose. The FILE checks need no private key, so CI can run
# them on every PR and prove nothing plaintext was committed. The DECRYPT
# checks need a key and are skipped where there isn't one.
cmd_check() {
  local pub=() have_keys=1
  for p in dev prod; do
    local f; f="$(profile_file "$p")"
    [ -f "$f" ] || die "$f is missing"
    grep -q '^[A-Z_0-9]*="\?encrypted:' "$f" || die "$f has no encrypted values — run: bunx dotenvx encrypt -f $f"
    # No ${pub[-1]}: macOS ships bash 3.2, which has no negative subscripts.
    local this_pub; this_pub="$(grep -oE 'DOTENV_PUBLIC_KEY_[A-Z]+="[0-9a-f]+"' "$f" | head -1)"
    [ -n "$this_pub" ] || die "$f has no DOTENV_PUBLIC_KEY — it was never encrypted"
    pub+=("$this_pub")
  done
  [ "${pub[0]#*=}" != "${pub[1]#*=}" ] || die "dev and prod share a keypair — they must be distinct"
  echo "ok   keypairs are present and distinct"
  # A plaintext value in a committed profile is the failure this whole scheme
  # exists to prevent — fail loud, not quietly. The public key is the one line
  # that is meant to be readable.
  for p in dev prod; do
    local bad; bad="$(grep -E '^[A-Z_0-9]+=' "$(profile_file "$p")" \
      | grep -vE '^DOTENV_PUBLIC_KEY_[A-Z]+=' | grep -vE '^[A-Z_0-9]+="?encrypted:' | cut -d= -f1 || true)"
    [ -z "$bad" ] || die "$p profile has UNENCRYPTED values: $(echo "$bad" | tr '\n' ' ')— run: bunx dotenvx encrypt -f $(profile_file "$p")"
  done
  echo "ok   no plaintext values committed"

  for p in dev prod; do
    local var="DOTENV_PRIVATE_KEY_$(echo "$p" | tr '[:lower:]' '[:upper:]')"
    if [ -z "${!var:-}" ] && ! { [ -f "$API/.env.keys" ] && grep -q "^$var=" "$API/.env.keys"; }; then
      have_keys=0; continue
    fi
    local n; n="$(dx get -f "$(profile_file "$p")" --format json 2>/dev/null | grep -oE '"[A-Z_0-9]+":' | wc -l | tr -d ' ')"
    [ "$n" -gt 1 ] || die "$p profile did not decrypt with $var"
    echo "ok   $p — $((n - 1)) keys decrypt"
  done
  [ "$have_keys" = 1 ] || echo "note no private key here — decrypt checks skipped (file checks passed)"
}

cmd_ls()  { dx get -f "$(profile_file "$1")" --format json | grep -oE '"[A-Z_0-9]+":' | tr -d '":' | sort; }
cmd_get() { dx get "$2" -f "$(profile_file "$1")"; }
cmd_set() {
  local f; f="$(profile_file "$1")"
  dx set "$2" "$3" -f "$f" >/dev/null
  echo "set $2 in $(basename "$f") — commit the ciphertext, then deploy to apply"
}

cmd_pull() {
  local p="$1" f; f="$(profile_file "$p")"
  need_key "$p"
  umask 077
  { echo "# generated by infra/env.sh pull $p — plaintext, gitignored, do not commit"
    dx decrypt -f "$f" --stdout | grep -vE '^(#|DOTENV_PUBLIC_KEY)' | grep -vE '^\s*$'
  } > "$API/.env.local"
  echo "wrote apps/api/.env.local from the $p profile ($(grep -c '^[A-Z]' "$API/.env.local") keys)"
}

# Decrypted profile → the exact bytes /etc/platinum.env should contain.
render_body() {
  local p="$1"
  echo "# Rendered by infra/env.sh from apps/api/.env.$p — DO NOT EDIT ON THE BOX."
  echo "# Change values in the repo profile (bun run env:set) and redeploy."
  dx decrypt -f "$(profile_file "$p")" --stdout \
    | grep -vE '^(#|DOTENV_PUBLIC_KEY)' | grep -vE '^\s*$'
}

cmd_diff() {
  local p="$1" host sudo_ tmp_live tmp_new
  host="$(profile_host "$p")"; sudo_="$(remote_sudo "$p")"
  need_key "$p"
  tmp_live="$(mktemp)"; tmp_new="$(mktemp)"; trap 'rm -f "$tmp_live" "$tmp_new"' RETURN
  ssh "$host" "${sudo_}cat /etc/platinum.env" > "$tmp_live"
  render_body "$p" > "$tmp_new"
  # Names + a changed/added/removed verdict. Values NEVER printed: a drift
  # report that leaks the secret it is reporting on is worse than no report.
  dx get -f "$tmp_live" --format json > "$tmp_live.json"
  dx get -f "$tmp_new"  --format json > "$tmp_new.json"
  PRESERVE="${PRESERVE[*]}" node -e '
    const live = require(process.argv[1]), want = require(process.argv[2]);
    const skip = new Set((process.env.PRESERVE || "").split(" "));
    const names = [...new Set([...Object.keys(live), ...Object.keys(want)])].sort();
    let drift = 0;
    for (const k of names) {
      if (skip.has(k) || k.startsWith("DOTENV_PUBLIC_KEY")) continue;
      const inLive = k in live, inWant = k in want;
      if (inLive && !inWant)      { console.log(`  on box only  ${k}`); drift++; }
      else if (!inLive && inWant) { console.log(`  profile only ${k}`); drift++; }
      else if (String(live[k]) !== String(want[k])) { console.log(`  differs      ${k}`); drift++; }
    }
    console.log(drift ? `\n${drift} key(s) drift between the profile and the box` : "in sync — the box runs exactly what the profile says");
    process.exit(0);
  ' "$tmp_live.json" "$tmp_new.json"
  rm -f "$tmp_live.json" "$tmp_new.json"
}

cmd_render() {
  local p="$1" apply="${2:-}" host sudo_ tmp
  host="$(profile_host "$p")"; sudo_="$(remote_sudo "$p")"
  need_key "$p"
  tmp="$(mktemp)"; trap 'rm -f "$tmp"' RETURN
  render_body "$p" > "$tmp"
  echo "── $p → $host:/etc/platinum.env"
  cmd_diff "$p"
  if [ "$apply" != "--apply" ]; then
    echo "(dry run — pass --apply to install)"
    return 0
  fi
  # Preflight ON THE BOX: never silently drop a key the running CP relies on.
  # PT_ENV_ALLOW_REMOVE=1 is the deliberate escape hatch for a real removal.
  local keys_new; keys_new="$(grep -oE '^[A-Z_0-9]+' "$tmp" | sort -u | tr '\n' ' ')"
  ssh "$host" "${sudo_}bash -s" <<REMOTE
set -euo pipefail
missing=""
for k in \$(${sudo_}grep -oE '^[A-Z_0-9]+' /etc/platinum.env | sort -u); do
  case " $keys_new ${PRESERVE[*]} " in *" \$k "*) ;; *) missing="\$missing \$k" ;; esac
done
# Unescaped on purpose: the LOCAL value is interpolated into the remote script.
# \${PT_ENV_ALLOW_REMOVE} would read the ssh session's env, which never has it.
if [ -n "\$missing" ] && [ "${PT_ENV_ALLOW_REMOVE:-0}" != "1" ]; then
  echo "refusing: these keys exist on the box but not in the profile:\$missing" >&2
  echo "add them to the profile, or re-run with PT_ENV_ALLOW_REMOVE=1 to drop them" >&2
  exit 1
fi
REMOTE
  # Carry the machine-managed keys over, then install atomically at 0600.
  local preserved; preserved="$(ssh "$host" "${sudo_}grep -hE '^($(IFS='|'; echo "${PRESERVE[*]}"))=' /etc/platinum.env || true")"
  { cat "$tmp"; [ -n "$preserved" ] && { echo; echo "# machine-managed — preserved from the box"; echo "$preserved"; }; } \
    | ssh "$host" "${sudo_}bash -c 'umask 077; cat > /etc/platinum.env.new
      ${sudo_}cp -a /etc/platinum.env /etc/platinum.env.bak.\$(date +%Y%m%d-%H%M%S)
      ${sudo_}chmod 600 /etc/platinum.env.new && ${sudo_}mv /etc/platinum.env.new /etc/platinum.env'"
  echo "installed. restart the CP to pick it up (deploy does this for you)."
}

case "${1:-}" in
  check)  cmd_check ;;
  ls)     cmd_ls "${2:?profile}" ;;
  get)    cmd_get "${2:?profile}" "${3:?KEY}" ;;
  set)    cmd_set "${2:?profile}" "${3:?KEY}" "${4:?VALUE}" ;;
  pull)   cmd_pull "${2:?profile}" ;;
  diff)   cmd_diff "${2:?profile}" ;;
  render) cmd_render "${2:?profile}" "${3:-}" ;;
  *)      sed -n '2,30p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
