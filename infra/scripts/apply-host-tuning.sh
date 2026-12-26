#!/usr/bin/env bash
# Apply this host's rows of infra/host-tuning.tsv: host-agent keys into
# /etc/platinum/host.env, guest kernel tokens into its PT_GUEST_CMDLINE_EXTRA,
# host sysctls now and at boot. The canonical host roll (infra/deploy-hosts.sh)
# runs it on every host before the agent restart.
#
#   apply-host-tuning.sh <host-address> [tuning-file] [host-env]
#   apply-host-tuning.sh --check [tuning-file]     validate the file, change nothing
#
# <host-address> is the address the roll reached the host at (a public IP, as
# deploy-hosts.yml rolls). Anything else (an ssh alias from an operator's
# config) is matched against the host's own addresses instead.
#
# WHY A FILE. A per-host setting was a hand edit on the box: nobody reviewed
# it, nothing re-asserted it, a reinstall or a new host lost it, and hosts on
# the same job drifted apart (us-node1 ran without the zero punching, template
# retention and TCP idle setting the OVH host runs). Here it is a reviewed row,
# written by every roll and read back.
#
# WHAT IT TOUCHES. Only a host the file names. A host it does not name and
# never named (no managed block in host.env, no sysctl file) is left byte for
# byte as it was. On a named host the file is the truth for what it manages:
#   - each env key is written once, in a managed block at the end of host.env;
#     a hand-set line of the same key elsewhere is replaced; the block is
#     rewritten from the file on every roll, so a deleted row's key goes;
#   - PT_GUEST_CMDLINE_EXTRA belongs to the fleet profile (host-install.sh
#     fleet_default), so it is never replaced: every token of a family the
#     allowlist owns (retbleed=, spectre_v2=, spectre_v2_user=) is removed and
#     the file's tokens are added, so a deleted row takes its token away and
#     the fleet's own tokens stay;
#   - sysctls go to /etc/sysctl.d/99-zz-platinum-host-tuning.conf (it sorts
#     after 99-sysctl.conf, so it wins at boot) and are set now; a deleted
#     row's sysctl goes back to what the host's other sysctl.d files say, else
#     the kernel default.
# A host whose rows are all deleted is cleaned up the same way.
#
# WHEN IT TAKES EFFECT. Env keys at the agent restart later in the same roll
# (Cloud Hypervisor started after it gets PT_CH_ZERO_PUNCH; running VMs keep
# what they started with). PT_CPU_GOVERNOR at pin-cpu-performance.sh later in
# the same roll; a deleted governor row leaves the governor as it is until the
# next boot. Guest kernel tokens only at a COLD BOOT after the restart: a
# restore keeps the kernel state its snapshot booted with, so a template must
# be re-captured on the host before its restores carry a token. Sysctls at once.
#
# The allowlist below is the whole vocabulary. An unknown key, a value outside
# its range, a non-canonical address, a duplicate or a stray field refuses the
# WHOLE file before anything is written, on every host: a typo cannot
# half-apply, and CI runs --check on the committed file.
#
# GUEST MITIGATION TOKENS. retbleed=off, spectre_v2=off and spectre_v2_user=off
# drop a defence the guest kernel keeps against its own processes. A guest is
# kept apart from other guests and from the host by the HOST's state, so the
# tokens are added only where that state is read back, on every roll, as:
#   - SMT off: smt/active 0 and smt/control off, forceoff or notsupported (no
#     sibling thread runs another guest at the same time);
#   - the host's spectre_v2 says "IBPB: conditional" or "IBPB: always-on":
#     X86_FEATURE_USE_IBPB is set, without which KVM's barrier when a CPU loads
#     another vCPU (svm_vcpu_load, Linux 6.8) writes nothing;
#   - its spectre_v2, retbleed and spec_rstack_overflow are mitigated or not
#     affected, never Vulnerable (the host keeps all its own mitigations, and
#     on Zen 1/2 a non-Vulnerable SRSO means the IBPB-extending microcode).
# Otherwise the tokens are left out (guests keep their kernel's defaults), the
# roll prints REFUSED and why, and every other row still applies.
# spec_rstack_overflow= is NOT in the allowlist: the control plane chooses it
# per org and per sandbox (host-agent guest_srso.go).
set -euo pipefail

die() { echo "apply-host-tuning: $*" >&2; exit 1; }
say() { echo "host-tuning: $*"; }

SYSCTL_DIR=${PT_SYSCTL_DIR:-/etc/sysctl.d}
PROC_SYS=${PT_PROC_SYS:-/proc/sys}
SYS_CPU=${PT_SYS_CPU:-/sys/devices/system/cpu}
SYSCTL_CONF="$SYSCTL_DIR/99-zz-platinum-host-tuning.conf"
BEGIN_MARK='# >>> host tuning: infra/host-tuning.tsv via infra/scripts/apply-host-tuning.sh (edit that file, not these lines)'
END_MARK='# <<< host tuning'
DEFAULT_FILE="$(cd "$(dirname "$0")/.." && pwd)/host-tuning.tsv"

# ── the allowlist ────────────────────────────────────────────────────────────
# host.env keys the host-agent (or a script the roll runs) reads, and the values
# each takes. Each range is one its reader accepts as meant: reaper.go treats a
# non-positive or non-numeric PT_TEMPLATE_EVICT_AFTER_HOURS as 72, so 0 would be
# a silent default; pin-cpu-performance.sh ignores a governor that is not a name.
env_key() {
  case "$1" in PT_CH_ZERO_PUNCH|PT_TEMPLATE_EVICT_AFTER_HOURS|PT_CPU_GOVERNOR) return 0 ;; esac
  return 1
}
env_value_ok() {  # $1=key $2=value
  case "$1" in
    PT_CH_ZERO_PUNCH) [[ "$2" =~ ^[01]$ ]] ;;
    PT_TEMPLATE_EVICT_AFTER_HOURS) [[ "$2" =~ ^[1-9][0-9]{0,3}$ ]] && [ "$2" -le 8760 ] ;;
    PT_CPU_GOVERNOR) [[ "$2" =~ ^(performance|schedutil|ondemand|conservative|powersave)$ ]] ;;
    *) return 1 ;;
  esac
}
# Guest kernel command line tokens, one per row, all of them guest mitigations
# switched off (see GUEST MITIGATION TOKENS above). The families are what a
# tuned host's PT_GUEST_CMDLINE_EXTRA loses before the file's tokens are added.
CMDLINE_FAMILIES="retbleed spectre_v2 spectre_v2_user"
cmdline_token_ok() {
  case "$1" in retbleed=off|spectre_v2=off|spectre_v2_user=off) return 0 ;; esac
  return 1
}
# Host sysctls, their values, and the kernel default a deleted row returns to
# when no other sysctl.d file sets one.
sysctl_key() { [ "$1" = net.ipv4.tcp_slow_start_after_idle ]; }
sysctl_value_ok() {
  case "$1" in net.ipv4.tcp_slow_start_after_idle) [[ "$2" =~ ^[01]$ ]] ;; *) return 1 ;; esac
}
sysctl_default() {
  case "$1" in net.ipv4.tcp_slow_start_after_idle) echo 1 ;; esac
}

# A canonical IPv4 (no leading zeros: the roll's address is compared as a
# string, so 023.29.127.142 would silently match nothing) or a lower-case IPv6.
valid_ip() {
  local o
  if [[ "$1" =~ ^(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})$ ]]; then
    for o in "${BASH_REMATCH[@]:1}"; do [ "$o" -le 255 ] || return 1; done
    return 0
  fi
  [[ "$1" == *:* && "$1" =~ ^[0-9a-f:]+$ ]]
}

# ── parse + validate the whole file ─────────────────────────────────────────
# ROWS: "ip<TAB>key<TAB>value" lines, every one valid; dies listing every bad row.
parse_file() {
  local file=$1 n=0 raw line ip key value why errs="" seen="" id
  [ -f "$file" ] && [ -r "$file" ] || die "tuning file $file is missing or unreadable"
  ROWS=""
  while IFS= read -r raw || [ -n "$raw" ]; do
    n=$((n + 1))
    line=${raw%%#*}
    set -f
    # shellcheck disable=SC2086 # word-splitting the row into its fields is the point
    set -- $line
    set +f
    [ "$#" -eq 0 ] && continue
    if [ "$#" -ne 3 ]; then errs+="  line $n: want <host-ip> <KEY> <value>, got $# fields: $raw"$'\n'; continue; fi
    ip=$1 key=$2 value=$3 why=""
    valid_ip "$ip" || why="'$ip' is not a canonical IPv4 or lower-case IPv6 address"
    if [ -z "$why" ]; then
      if env_key "$key"; then
        env_value_ok "$key" "$value" || why="$key does not take '$value'"
        id="$ip $key"
      elif [ "$key" = PT_GUEST_CMDLINE_EXTRA ]; then
        cmdline_token_ok "$value" || why="guest cmdline token '$value' is not in the allowlist (retbleed=off, spectre_v2=off, spectre_v2_user=off; spec_rstack_overflow= is chosen per org by the control plane)"
        id="$ip cmdline ${value%%=*}"
      elif sysctl_key "$key"; then
        sysctl_value_ok "$key" "$value" || why="$key does not take '$value'"
        id="$ip $key"
      else
        why="'$key' is not a host tuning key (allowed: PT_CH_ZERO_PUNCH, PT_TEMPLATE_EVICT_AFTER_HOURS, PT_CPU_GOVERNOR, PT_GUEST_CMDLINE_EXTRA, net.ipv4.tcp_slow_start_after_idle)"
      fi
    fi
    if [ -z "$why" ] && grep -qxF -- "$id" <<<"$seen"; then
      why="a second row for $id (one value per key; one token per family)"
    fi
    if [ -n "$why" ]; then errs+="  line $n: $why"$'\n'; continue; fi
    seen+="$id"$'\n'
    ROWS+="$ip"$'\t'"$key"$'\t'"$value"$'\n'
  done < "$file"
  [ -z "$errs" ] || die "$file refused, nothing applied:"$'\n'"${errs%$'\n'}"
}

if [ "${1:-}" = --check ]; then
  FILE=${2:-$DEFAULT_FILE}
  parse_file "$FILE"
  rows=$(printf '%s' "$ROWS" | grep -c . || true)
  hosts=$(printf '%s' "$ROWS" | cut -f1 | sort -u | grep -c . || true)
  say "$FILE: $rows rows for $hosts hosts, all valid"
  exit 0
fi

ADDR="${1:?usage: apply-host-tuning.sh <host-address> [tuning-file] [host-env] | --check [tuning-file]}"
FILE=${2:-$DEFAULT_FILE}
TARGET=${3:-/etc/platinum/host.env}
parse_file "$FILE"

# ── which host this is ──────────────────────────────────────────────────────
HOST=""
if valid_ip "$ADDR"; then
  HOST=$ADDR
else
  own=${PT_HOST_TUNING_ADDRS:-$(hostname -I 2>/dev/null || true)}
  matches=""
  for a in $own; do
    printf '%s' "$ROWS" | cut -f1 | grep -qxF -- "$a" && matches+="$a "
  done
  set -f
  # shellcheck disable=SC2086
  set -- $matches
  set +f
  [ "$#" -le 1 ] || die "'$ADDR' is not an address and this host has several the file names ($matches): roll it by its public IP"
  HOST=${1:-}
  if [ -z "$HOST" ]; then
    # Not knowing which host this is is never a reason to change it: a host
    # tuned when it was rolled by IP keeps its tuning through an alias roll.
    say "'$ADDR' is not an address and none of this host's own addresses is in $(basename "$FILE"): untouched (roll it by its public IP)"
    exit 0
  fi
  say "'$ADDR' is not an address; this host's own address $HOST is in the file"
fi

[ -f "$TARGET" ] && [ ! -L "$TARGET" ] || die "target must be a regular, non-symlink file"

host_rows=$(printf '%s' "$ROWS" | awk -F'\t' -v h="$HOST" '$1 == h')

# The managed block must be whole: a begin with no end would make the rewrite
# below drop every line after it, credentials included.
begins=$(grep -cxF -- "$BEGIN_MARK" "$TARGET" || true)
ends=$(grep -cxF -- "$END_MARK" "$TARGET" || true)
if [ "$begins" -ne "$ends" ] || [ "$begins" -gt 1 ]; then
  die "$TARGET has $begins host-tuning begin and $ends end markers; fix it by hand (nothing was changed)"
fi
if [ "$begins" -eq 1 ] && ! awk -v b="$BEGIN_MARK" -v e="$END_MARK" '$0 == b { s = NR } $0 == e { f = NR } END { exit !(s < f) }' "$TARGET"; then
  die "$TARGET has its host-tuning end marker before its begin marker; fix it by hand (nothing was changed)"
fi

if [ -z "$host_rows" ] && [ "$begins" -eq 0 ] && [ ! -e "$SYSCTL_CONF" ]; then
  say "$HOST is not in $(basename "$FILE") and was never tuned: untouched"
  exit 0
fi

say "$HOST: $(printf '%s' "$host_rows" | grep -c . || true) rows in $(basename "$FILE")"
changed=0 unchanged=0 removed=0

# ── what the file wants for this host ───────────────────────────────────────
want_env=$(printf '%s' "$host_rows" | awk -F'\t' '$2 ~ /^PT_/ && $2 != "PT_GUEST_CMDLINE_EXTRA" { print $2 "=" $3 }')
want_tokens=$(printf '%s' "$host_rows" | awk -F'\t' '$2 == "PT_GUEST_CMDLINE_EXTRA" { printf "%s ", $3 }')
want_tokens=${want_tokens% }
want_sysctl=$(printf '%s' "$host_rows" | awk -F'\t' '$2 !~ /^PT_/ { print $2 "=" $3 }')
want_keys=" $(printf '%s\n' "$want_env" | cut -d= -f1 | tr '\n' ' ')"

# The host state the guest mitigation tokens need (see the header).
guard_reason=""
read_sys() { tr -d '\n' 2>/dev/null < "$SYS_CPU/$1" || true; }
mitigation_guard() {
  local active control v2 rb srso
  active=$(read_sys smt/active); control=$(read_sys smt/control)
  v2=$(read_sys vulnerabilities/spectre_v2)
  rb=$(read_sys vulnerabilities/retbleed)
  srso=$(read_sys vulnerabilities/spec_rstack_overflow)
  [ "$active" = 0 ] || { guard_reason="SMT is active (smt/active='${active:-unreadable}')"; return 1; }
  case "$control" in off|forceoff|notsupported) ;; *) guard_reason="SMT control is '${control:-unreadable}'"; return 1 ;; esac
  case "$v2" in ''|Vulnerable*) guard_reason="host spectre_v2 is '${v2:-unreadable}'"; return 1 ;; esac
  case "$v2" in *"IBPB: conditional"*|*"IBPB: always-on"*) ;;
    *) guard_reason="host IBPB is not on (spectre_v2 '$v2'): KVM's barrier between vCPUs would write nothing"; return 1 ;;
  esac
  case "$rb" in ''|Vulnerable*) guard_reason="host retbleed is '${rb:-unreadable}'"; return 1 ;; esac
  case "$srso" in ''|Vulnerable*) guard_reason="host spec_rstack_overflow is '${srso:-unreadable}'"; return 1 ;; esac
  say "guest mitigation guard: SMT $control, host spectre_v2 '$v2', retbleed '$rb', spec_rstack_overflow '$srso', kernel $(uname -r)"
}
if [ -n "$want_tokens" ] && ! mitigation_guard; then
  say "REFUSED guest cmdline tokens '$want_tokens': $guard_reason. Guests keep their kernel's mitigations; the other rows apply."
  want_tokens=""
fi

# ── host.env ────────────────────────────────────────────────────────────────
last_value() {  # $1=key → its last value in $TARGET (systemd's, the last line wins), or nothing
  sed -n "s/^$1=//p" "$TARGET" | tail -1
}
old_block=$(awk -v b="$BEGIN_MARK" -v e="$END_MARK" '$0 == b { i = 1; next } $0 == e { i = 0; next } i && /^[A-Z_][A-Z0-9_]*=/' "$TARGET")

# PT_GUEST_CMDLINE_EXTRA: the last line outside the block (the one systemd uses)
# loses the allowlist's families and gains the file's tokens.
cmd_last=$(awk -v b="$BEGIN_MARK" -v e="$END_MARK" '$0 == b { i = 1; next } $0 == e { i = 0; next } !i && /^PT_GUEST_CMDLINE_EXTRA=/ { n = NR } END { print n + 0 }' "$TARGET")
cmd_count=$(grep -c '^PT_GUEST_CMDLINE_EXTRA=' "$TARGET" || true)
old_cmd=$(last_value PT_GUEST_CMDLINE_EXTRA)
old_cmd_unq=$old_cmd
case "$old_cmd_unq" in \"*\") old_cmd_unq=${old_cmd_unq#\"}; old_cmd_unq=${old_cmd_unq%\"} ;; \'*\') old_cmd_unq=${old_cmd_unq#\'}; old_cmd_unq=${old_cmd_unq%\'} ;; esac
new_tokens=""
set -f
for t in $old_cmd_unq; do
  fam=${t%%=*}
  case " $CMDLINE_FAMILIES " in *" $fam "*) continue ;; esac
  new_tokens+="$t "
done
for t in $want_tokens; do
  case " $new_tokens " in *" $t "*) ;; *) new_tokens+="$t " ;; esac
done
set +f
new_tokens=${new_tokens% }
# shellcheck disable=SC2086 # splitting the old value into its tokens is the point
old_tokens=$(set -f; printf '%s ' $old_cmd_unq); old_tokens=${old_tokens% }
cmd_mode=keep cmd_line=""
if [ "$new_tokens" != "$old_tokens" ] || [ "$cmd_count" -gt 1 ]; then
  if [ -n "$new_tokens" ]; then cmd_mode="set"; cmd_line="PT_GUEST_CMDLINE_EXTRA=\"$new_tokens\""; else cmd_mode="drop"; fi
fi

target_dir="$(dirname "$TARGET")"
tmp="$(mktemp "$target_dir/.host.env.tuning.XXXXXX")"
cleanup() { rm -f "$tmp" "${sysctl_tmp:-}"; }
trap cleanup EXIT
umask 077
awk -v b="$BEGIN_MARK" -v e="$END_MARK" -v keys="$want_keys " \
    -v mode="$cmd_mode" -v line="$cmd_line" -v last="$cmd_last" '
  function emit(l) { while (blanks > 0) { print ""; blanks-- }; print l }
  $0 == b { inblock = 1; next }
  inblock { if ($0 == e) inblock = 0; next }
  /^[A-Za-z_][A-Za-z0-9_]*=/ { k = $0; sub(/=.*/, "", k); if (index(keys, " " k " ")) next }
  /^PT_GUEST_CMDLINE_EXTRA=/ && mode != "keep" { if (mode == "set" && NR == last) emit(line); next }
  /^[[:space:]]*$/ { blanks++; next }
  { emit($0) }
  END { if (mode == "set" && last == 0) emit(line) }
' "$TARGET" > "$tmp"
# The block is written whenever the file names this host, even with no env key
# in it: it is how a later roll knows the host was tuned and takes a deleted
# row's token or sysctl back off it.
if [ -n "$host_rows" ]; then
  {
    echo; echo "$BEGIN_MARK"
    [ -z "$want_env" ] || printf '%s\n' "$want_env"
    [ -z "$want_tokens" ] || echo "# and in PT_GUEST_CMDLINE_EXTRA: $want_tokens"
    echo "$END_MARK"
  } >> "$tmp"
fi

# Say what changes, against the values systemd reads today.
while IFS='=' read -r k v; do
  [ -n "$k" ] || continue
  was=$(last_value "$k")
  if [ "$was" = "$v" ]; then
    unchanged=$((unchanged + 1))
    printf '%s\n' "$old_block" | grep -qx -- "$k=$v" || say "$k=$v (was set by hand; now managed)"
  else
    changed=$((changed + 1)); say "$k: ${was:-unset} -> $v"
  fi
done <<<"$want_env"
while IFS='=' read -r k v; do
  [ -n "$k" ] || continue
  case "$want_keys " in *" $k "*) continue ;; esac
  removed=$((removed + 1))
  now=$(awk -v b="$BEGIN_MARK" -v e="$END_MARK" -v k="$k" '$0 == b { i = 1; next } $0 == e { i = 0; next } !i && index($0, k "=") == 1 { v = substr($0, length(k) + 2) } END { print v }' "$TARGET")
  say "$k removed (was $v; no longer in $(basename "$FILE"))${now:+; the hand-set $k=$now outside the block stays}"
done <<<"$old_block"
if [ "$cmd_mode" = keep ]; then
  [ -z "$want_tokens" ] || { unchanged=$((unchanged + 1)); say "PT_GUEST_CMDLINE_EXTRA carries '$want_tokens' already"; }
else
  changed=$((changed + 1))
  say "PT_GUEST_CMDLINE_EXTRA: ${old_cmd:-unset} -> ${cmd_line#PT_GUEST_CMDLINE_EXTRA=}${cmd_line:+ }(guests cold-booted after the agent restart; restores keep the kernel state their snapshot booted with)"
  [ "$cmd_mode" = drop ] && say "PT_GUEST_CMDLINE_EXTRA removed: no token left"
fi

if ! cmp -s "$tmp" "$TARGET"; then
  # The file carries S3 and volume credentials; never loosen its mode.
  existing_mode="$(stat -c '%a' "$TARGET" 2>/dev/null || stat -f '%Lp' "$TARGET" 2>/dev/null || echo 600)"
  chmod "0${existing_mode#0}" "$tmp" 2>/dev/null || chmod 0600 "$tmp"
  mv -f "$tmp" "$TARGET"
fi
rm -f "$tmp"

# Read back what systemd will read.
while IFS='=' read -r k v; do
  [ -n "$k" ] || continue
  [ "$(last_value "$k")" = "$v" ] || die "$k=$v did not land in $TARGET"
done <<<"$want_env"
landed=$(last_value PT_GUEST_CMDLINE_EXTRA)
for t in $want_tokens; do
  case " ${landed//\"/} " in *" $t "*) ;; *) die "guest cmdline token $t did not land in $TARGET" ;; esac
done

# ── sysctls ─────────────────────────────────────────────────────────────────
proc_path() { printf '%s/%s' "$PROC_SYS" "$(printf '%s' "$1" | tr . /)"; }
sysctl_set() {  # $1=name $2=value: now, read back
  local p; p=$(proc_path "$1")
  [ -e "$p" ] || die "$1: $p does not exist on this host"
  [ "$(tr -d '\n' < "$p")" = "$2" ] || printf '%s\n' "$2" > "$p" || die "$1: could not write $2"
  [ "$(tr -d '\n' < "$p")" = "$2" ] || die "$1 reads $(tr -d '\n' < "$p") after writing $2"
}
old_sysctl=""
[ ! -f "$SYSCTL_CONF" ] || old_sysctl=$(sed -n 's/^[[:space:]]*\([a-z0-9_.]*\)[[:space:]]*=[[:space:]]*\([^[:space:]]*\).*/\1=\2/p' "$SYSCTL_CONF")
if [ -n "$want_sysctl" ]; then
  sysctl_tmp=$(mktemp "$SYSCTL_DIR/.host-tuning.XXXXXX")
  {
    echo "# Managed by infra/scripts/apply-host-tuning.sh from infra/host-tuning.tsv (the canonical host roll); edit that file."
    printf '%s\n' "$want_sysctl" | sed 's/=/ = /'
  } > "$sysctl_tmp"
  chmod 0644 "$sysctl_tmp"
  if cmp -s "$sysctl_tmp" "$SYSCTL_CONF"; then rm -f "$sysctl_tmp"; else mv -f "$sysctl_tmp" "$SYSCTL_CONF"; fi
elif [ -e "$SYSCTL_CONF" ]; then
  rm -f "$SYSCTL_CONF"
fi
while IFS='=' read -r k v; do
  [ -n "$k" ] || continue
  was=$(tr -d '\n' 2>/dev/null < "$(proc_path "$k")" || true)
  sysctl_set "$k" "$v"
  if [ "$was" = "$v" ] && printf '%s\n' "$old_sysctl" | grep -qx -- "$k=$v"; then unchanged=$((unchanged + 1))
  else changed=$((changed + 1)); say "$k: ${was:-unreadable} -> $v (now, and at boot from $SYSCTL_CONF)"; fi
done <<<"$want_sysctl"
while IFS='=' read -r k v; do
  [ -n "$k" ] || continue
  case $'\n'"$want_sysctl"$'\n' in *$'\n'"$k="*) continue ;; esac
  # What the host's other sysctl.d files set at boot (the last file in name
  # order wins, as systemd-sysctl applies them), else the kernel default.
  back="" from="the kernel default"
  for f in "$SYSCTL_DIR"/*.conf; do
    [ -f "$f" ] && [ "$f" != "$SYSCTL_CONF" ] || continue
    x=$(sed -n "s/^[[:space:]]*${k//./\\.}[[:space:]]*=[[:space:]]*\\([^[:space:]]*\\).*/\\1/p" "$f" | tail -1)
    [ -z "$x" ] || { back=$x; from=$f; }
  done
  [ -n "$back" ] || back=$(sysctl_default "$k")
  sysctl_set "$k" "$back"
  removed=$((removed + 1))
  say "$k removed (was $v; no longer in $(basename "$FILE")): back to $back, $from"
done <<<"$old_sysctl"

trap - EXIT
say "$HOST: $changed changed, $unchanged unchanged, $removed removed"
