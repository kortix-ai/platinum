#!/usr/bin/env bash
# Apply this host's rows of infra/host-tuning.tsv: host-agent keys into
# /etc/platinum/host.env, guest kernel tokens into its PT_GUEST_CMDLINE_EXTRA,
# host sysctls now and at boot. The canonical host roll (infra/deploy-hosts.sh)
# runs it on every host before the agent restart.
#
#   apply-host-tuning.sh <host-address> [tuning-file] [host-env]
#   apply-host-tuning.sh --check [tuning-file]     validate the file, change nothing
#
# <host-address> is the address the roll reached the host at (a public IPv4,
# as deploy-hosts.yml rolls). When the file does not name it (an operator's ssh
# alias, a private address), the host's own addresses are tried. A host the
# file no longer names is cleaned up only when it is the one the managed block
# says was tuned; any doubt about which host this is changes nothing.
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
#     fleet_default), so it is never replaced, and it is touched only on a host
#     with cmdline rows now or on the last roll (the block records the tokens
#     it added): a token of a family the file sets now is replaced by the
#     file's, a token the block recorded and the file no longer has is removed,
#     and every other token stays;
#   - sysctls go to /etc/sysctl.d/99-zz-platinum-host-tuning.conf (it sorts
#     after 99-sysctl.conf, so it wins at boot) and are set now; a deleted
#     row's sysctl goes back to what the host's other sysctl.d files set at
#     boot, else the kernel default.
# A host whose rows are all deleted is cleaned up the same way. Runs of blank
# lines in a named host's host.env are collapsed to one.
#
# WHEN IT TAKES EFFECT. Env keys at the agent restart later in the same roll
# (Cloud Hypervisor started after it gets PT_CH_ZERO_PUNCH; running VMs keep
# what they started with; PT_PREFAULT_SCHED_IDLE applies to the restores after
# it). PT_CPU_GOVERNOR at pin-cpu-performance.sh later in the same roll; a
# deleted governor row leaves the governor as it is until the next boot. Guest
# kernel tokens only at a COLD BOOT after the restart: a restore keeps the
# kernel state its snapshot booted with, so a template must be re-captured on
# the host before its restores carry a token. Sysctls at once.
# A reinstall (host-install.sh rewrites host.env) drops the block; the next roll
# writes it again.
#
# The allowlist below is the whole vocabulary. An unknown key, a value outside
# its range, a non-canonical address, a duplicate or a stray field refuses the
# WHOLE file before anything is written, on every host: a typo cannot
# half-apply, and CI runs --check on the committed file. A managed block that is
# broken, or holds a key this script never writes, is refused the same way
# (and that key's value is never printed: host.env carries credentials).
#
# GUEST MITIGATION TOKENS. retbleed=off, spectre_v2=off and spectre_v2_user=off
# drop a defence the guest kernel keeps against its own processes. A guest is
# kept apart from other guests and from the host by the HOST's state, so the
# tokens are added only where that state is read back, on every roll, as:
#   - SMT off for good: smt/active 0 and smt/control forceoff or notsupported
#     (no sibling thread runs another guest at the same time, and none can be
#     switched on at runtime: plain nosmt reads "off" and can);
#   - the host's spectre_v2 says "IBPB: always-on" (spectre_v2=on, the fleet's
#     01-bootstrap.sh line): a barrier on every switch between processes, so
#     between two VMs' hypervisor processes whatever KVM's own per-vCPU barrier
#     (svm_vcpu_load, Linux 6.8) tracks, and after any host process ran.
#     "conditional" barriers only processes that asked for it;
#   - its spectre_v2, retbleed and spec_rstack_overflow are mitigated or not
#     affected, never Vulnerable (the host keeps all its own mitigations).
# The guard runs at the roll, not at each boot: a host whose state changes
# between rolls keeps the token until its next roll takes it back.
# Otherwise the tokens are left out (taken back if an earlier roll added them,
# so guests keep their kernel's defaults), the roll prints REFUSED and why, and
# every other row still applies. spec_rstack_overflow= is NOT in the allowlist:
# the control plane chooses it per org and per sandbox (host-agent guest_srso.go).
set -euo pipefail

die() { echo "apply-host-tuning: $*" >&2; exit 1; }
say() { echo "host-tuning: $*"; }

SYSCTL_DIR=${PT_SYSCTL_DIR:-/etc/sysctl.d}
PROC_SYS=${PT_PROC_SYS:-/proc/sys}
SYS_CPU=${PT_SYS_CPU:-/sys/devices/system/cpu}
SYSCTL_CONF="$SYSCTL_DIR/99-zz-platinum-host-tuning.conf"
# Where systemd-sysctl also reads sysctl.d files (a same-named file in an
# earlier directory masks a later one); read only to restore a deleted row.
SYSCTL_LOWER_DIRS=${PT_SYSCTL_LOWER_DIRS-/run/sysctl.d /usr/local/lib/sysctl.d /usr/lib/sysctl.d}
BEGIN_MARK='# >>> host tuning: infra/host-tuning.tsv via infra/scripts/apply-host-tuning.sh (edit that file, not these lines)'
END_MARK='# <<< host tuning'
HOST_MARK='# host '
TOKENS_MARK='# and in PT_GUEST_CMDLINE_EXTRA: '
ADDED_MARK='# PT_GUEST_CMDLINE_EXTRA line added by host tuning'
DEFAULT_FILE="$(cd "$(dirname "$0")/.." && pwd)/host-tuning.tsv"

# ── the allowlist ────────────────────────────────────────────────────────────
# host.env keys the host-agent (or a script the roll runs) reads, and the values
# each takes. Each range is one its reader accepts as meant: reaper.go treats a
# non-positive or non-numeric PT_TEMPLATE_EVICT_AFTER_HOURS as 72, so 0 would be
# a silent default; pin-cpu-performance.sh ignores a governor that is not a name.
# PT_TEARDOWN_YIELD, PT_TEARDOWN_IDLE_WEIGHT and PT_PREFAULT_SCHED_IDLE are read
# as on only at exactly "1" (teardown_yield.go, teardown_idle.go,
# prefault_sched_idle.go), so 0 and 1 are the two meanings;
# teardownYieldMaxDelay clamps PT_TEARDOWN_YIELD_MAX_MS to 250..60000.
# PT_NET_NOSPAWN is read as on only at exactly "1" (net_nospawn.go).
# PT_SCOPE_BUS_PREWARM is read as on only at exactly "1" (chscope_native_warm.go).
# PT_CH_PREFAULT_THREADS 0..8 (prefault_threads.go reads 2..8 as on; 0, 1 or unset = one thread).
env_key() {
  case "$1" in PT_CH_ZERO_PUNCH|PT_TEMPLATE_EVICT_AFTER_HOURS|PT_CPU_GOVERNOR|PT_TEARDOWN_YIELD|PT_TEARDOWN_YIELD_MAX_MS|PT_TEARDOWN_IDLE_WEIGHT|PT_NET_NOSPAWN|PT_PREFAULT_SCHED_IDLE|PT_SCOPE_BUS_PREWARM|PT_CH_PREFAULT_THREADS) return 0 ;; esac
  return 1
}
env_value_ok() {  # $1=key $2=value
  case "$1" in
    PT_CH_ZERO_PUNCH|PT_TEARDOWN_YIELD|PT_TEARDOWN_IDLE_WEIGHT|PT_NET_NOSPAWN|PT_PREFAULT_SCHED_IDLE|PT_SCOPE_BUS_PREWARM) [[ "$2" =~ ^[01]$ ]] ;;
    PT_CH_PREFAULT_THREADS) [[ "$2" =~ ^[0-8]$ ]] ;;
    PT_TEARDOWN_YIELD_MAX_MS) [[ "$2" =~ ^[1-9][0-9]{2,4}$ ]] && [ "$2" -ge 250 ] && [ "$2" -le 60000 ] ;;
    PT_TEMPLATE_EVICT_AFTER_HOURS) [[ "$2" =~ ^[1-9][0-9]{0,3}$ ]] && [ "$2" -le 8760 ] ;;
    PT_CPU_GOVERNOR) [[ "$2" =~ ^(performance|schedutil|ondemand|conservative|powersave)$ ]] ;;
    *) return 1 ;;
  esac
}
# Guest kernel command line tokens, one per row, all of them guest mitigations
# switched off (see GUEST MITIGATION TOKENS above). Their family is the part
# before '=': one token per family per host.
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

# A canonical IPv4: no leading zeros, because the roll's address is compared as
# a string and 023.29.127.142 would silently match nothing. (IPv6 has several
# spellings of one address; the fleet is rolled by IPv4.)
valid_ip() {
  local o
  [[ "$1" =~ ^(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})$ ]] || return 1
  for o in "${BASH_REMATCH[@]:1}"; do [ "$o" -le 255 ] || return 1; done
}
# A row names a host by its PUBLIC address. A private, shared or local one
# (10/8, 172.16/12, 192.168/16, 100.64/10, 127/8, 169.254/16, 0/8, 224/3) is on
# many hosts at once (docker0's 172.17.0.1, a reused internal address) and would
# tune every one whose own addresses include it.
public_ip() {
  local a b
  IFS=. read -r a b _ _ <<<"$1"
  [ "$a" -ne 10 ] && [ "$a" -ne 127 ] && [ "$a" -ne 0 ] && [ "$a" -lt 224 ] || return 1
  ! { [ "$a" -eq 172 ] && [ "$b" -ge 16 ] && [ "$b" -le 31 ]; } || return 1
  ! { [ "$a" -eq 192 ] && [ "$b" -eq 168 ]; } || return 1
  ! { [ "$a" -eq 100 ] && [ "$b" -ge 64 ] && [ "$b" -le 127 ]; } || return 1
  ! { [ "$a" -eq 169 ] && [ "$b" -eq 254 ]; } || return 1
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
    if ! valid_ip "$ip"; then why="'$ip' is not a canonical IPv4 address"
    elif ! public_ip "$ip"; then why="'$ip' is a private, shared or local address; a row names a host by its public IPv4"; fi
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
        why="'$key' is not a host tuning key (allowed: PT_CH_ZERO_PUNCH, PT_TEMPLATE_EVICT_AFTER_HOURS, PT_CPU_GOVERNOR, PT_TEARDOWN_YIELD, PT_TEARDOWN_YIELD_MAX_MS, PT_TEARDOWN_IDLE_WEIGHT, PT_NET_NOSPAWN, PT_PREFAULT_SCHED_IDLE, PT_SCOPE_BUS_PREWARM, PT_CH_PREFAULT_THREADS, PT_GUEST_CMDLINE_EXTRA, net.ipv4.tcp_slow_start_after_idle)"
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

[ -f "$TARGET" ] && [ ! -L "$TARGET" ] || die "target must be a regular, non-symlink file"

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
block_lines() { awk -v b="$BEGIN_MARK" -v e="$END_MARK" '$0 == b { i = 1; next } $0 == e { i = 0; next } i' "$TARGET"; }
# The block is rewritten from the file, and dropped when the host's rows go:
# any line in it this script did not write (a credential pasted there, an
# indented assignment systemd still reads) would be deleted with it. Stop, and
# print no part of such a line, only where it is: it may be a credential.
n=0
while IFS= read -r l; do
  n=$((n + 1))
  case "$l" in
    "$HOST_MARK"*) valid_ip "${l#"$HOST_MARK"}" && continue ;;
    "$ADDED_MARK") continue ;;
    "$TOKENS_MARK"*)
      ok=1
      for t in ${l#"$TOKENS_MARK"}; do cmdline_token_ok "$t" || ok=0; done
      [ "$ok" = 0 ] || continue ;;
    [A-Z]*=*) env_key "${l%%=*}" && continue ;;
  esac
  die "line $n of the host-tuning block in $TARGET is not one host tuning writes; move it out of the block by hand (nothing was changed)"
done < <(block_lines)
old_block=$(block_lines | grep -E '^[A-Z_][A-Z0-9_]*=' || true)
recorded=$(block_lines | sed -n "s/^$HOST_MARK//p" | head -1)
if [ -z "$recorded" ] && [ -f "$SYSCTL_CONF" ]; then recorded=$(sed -n "s/^$HOST_MARK//p" "$SYSCTL_CONF" | head -1); fi

# ── which host this is ──────────────────────────────────────────────────────
in_file() { awk -F'\t' -v a="$1" '$1 == a { f = 1 } END { exit !f }' <<<"$ROWS"; }
own=${PT_HOST_TUNING_ADDRS-$(hostname -I 2>/dev/null || true)}
HOST=""
if valid_ip "$ADDR" && in_file "$ADDR"; then
  HOST=$ADDR
else
  matches=""
  for a in $own; do
    if in_file "$a"; then case " $matches " in *" $a "*) ;; *) matches+="$a " ;; esac; fi
  done
  set -f
  # shellcheck disable=SC2086
  set -- $matches
  set +f
  [ "$#" -le 1 ] || die "rolled as '$ADDR', and this host has several addresses the file names ($matches): roll it by its public IP"
  if [ "$#" -eq 1 ]; then
    HOST=$1
    say "rolled as '$ADDR'; this host's own address $HOST is in $(basename "$FILE")"
  fi
fi
if [ -z "$HOST" ]; then
  # Not named. Clean up only the host the block (or the sysctl file) says was
  # tuned, and only when this roll reached that host: a tuned host rolled by
  # another address keeps its tuning.
  if [ -z "$recorded" ]; then
    say "$ADDR is not in $(basename "$FILE") and was never tuned: untouched"
    exit 0
  fi
  if [ "$recorded" != "$ADDR" ] && case " $own " in *" $recorded "*) false ;; *) true ;; esac; then
    say "this host was tuned as $recorded but rolled as '$ADDR', and none of its own addresses is $recorded: untouched (roll it by $recorded)"
    exit 0
  fi
  HOST=$recorded
fi
host_rows=$(printf '%s' "$ROWS" | awk -F'\t' -v h="$HOST" '$1 == h')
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
  case "$control" in forceoff|notsupported) ;; *) guard_reason="SMT control is '${control:-unreadable}' (want forceoff or notsupported: SMT that cannot come back at runtime)"; return 1 ;; esac
  case "$v2" in ''|Vulnerable*) guard_reason="host spectre_v2 is '${v2:-unreadable}'"; return 1 ;; esac
  case "$v2" in *"IBPB: always-on"*) ;;
    *) guard_reason="host IBPB is not always-on (spectre_v2 '$v2'; boot the host with spectre_v2=on)"; return 1 ;;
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

# PT_GUEST_CMDLINE_EXTRA: only with cmdline rows now or recorded from the last
# roll. The last line outside the block (the one systemd uses) loses the tokens
# the block recorded and every token of a family the file sets now, then gains
# the file's tokens; every other token stays.
before_tokens=$(block_lines | sed -n "s/^$TOKENS_MARK//p" | head -1)
added_before=0
block_lines | grep -qxF -- "$ADDED_MARK" && added_before=1
cmd_last=$(awk -v b="$BEGIN_MARK" -v e="$END_MARK" '$0 == b { i = 1; next } $0 == e { i = 0; next } !i && /^PT_GUEST_CMDLINE_EXTRA=/ { n = NR } END { print n + 0 }' "$TARGET")
cmd_count=$(grep -c '^PT_GUEST_CMDLINE_EXTRA=' "$TARGET" || true)
old_cmd=$(last_value PT_GUEST_CMDLINE_EXTRA)
cmd_mode=keep cmd_line="" added_now=0
if [ -n "$want_tokens" ] || [ -n "$before_tokens" ]; then
  old_cmd_unq=$old_cmd
  case "$old_cmd_unq" in \"*\") old_cmd_unq=${old_cmd_unq#\"}; old_cmd_unq=${old_cmd_unq%\"} ;; \'*\') old_cmd_unq=${old_cmd_unq#\'}; old_cmd_unq=${old_cmd_unq%\'} ;; esac
  want_fams=""
  for t in $want_tokens; do want_fams+="${t%%=*} "; done
  new_tokens="" old_tokens=""
  set -f
  for t in $old_cmd_unq; do
    old_tokens+="$t "
    case " $before_tokens " in *" $t "*) continue ;; esac
    case " $want_fams " in *" ${t%%=*} "*) continue ;; esac
    new_tokens+="$t "
  done
  for t in $want_tokens; do
    case " $new_tokens " in *" $t "*) ;; *) new_tokens+="$t " ;; esac
  done
  set +f
  new_tokens=${new_tokens% } old_tokens=${old_tokens% }
  if [ -n "$want_tokens" ] && { [ "$cmd_count" -eq 0 ] || [ "$added_before" = 1 ]; }; then added_now=1; fi
  if [ "$new_tokens" != "$old_tokens" ] || [ "$cmd_count" -gt 1 ]; then
    if [ -n "$new_tokens" ]; then cmd_mode="set"; cmd_line="PT_GUEST_CMDLINE_EXTRA=\"$new_tokens\""
    elif [ "$added_before" = 1 ] || [ "$cmd_count" -eq 0 ]; then cmd_mode="drop"
    else cmd_mode="set"; cmd_line='PT_GUEST_CMDLINE_EXTRA=""'; fi
  fi
fi

target_dir="$(dirname "$TARGET")"
tmp="$(mktemp "$target_dir/.host.env.tuning.XXXXXX")"
cleanup() { rm -f "$tmp" "${sysctl_tmp:-}"; }
trap cleanup EXIT
umask 077
# The cmdline line goes through the environment, not -v, which would read its
# backslashes as escapes.
PT_TUNING_CMD_LINE="$cmd_line" awk -v b="$BEGIN_MARK" -v e="$END_MARK" -v keys="$want_keys " \
    -v mode="$cmd_mode" -v last="$cmd_last" '
  function emit(l) { if (blanks > 0) print ""; blanks = 0; print l }
  $0 == b { inblock = 1; next }
  inblock { if ($0 == e) inblock = 0; next }
  /^[A-Za-z_][A-Za-z0-9_]*=/ { k = $0; sub(/=.*/, "", k); if (index(keys, " " k " ")) next }
  /^PT_GUEST_CMDLINE_EXTRA=/ && mode != "keep" { if (mode == "set" && NR == last) emit(ENVIRON["PT_TUNING_CMD_LINE"]); next }
  /^[[:space:]]*$/ { blanks++; next }
  { emit($0) }
  END { if (mode == "set" && last == 0) emit(ENVIRON["PT_TUNING_CMD_LINE"]) }
' "$TARGET" > "$tmp"
# The block is written whenever the file names this host, even with no env key
# in it: it records which host was tuned and the tokens it added, so a later
# roll takes a deleted row's key, token or sysctl back off the right host.
if [ -n "$host_rows" ]; then
  {
    echo; echo "$BEGIN_MARK"
    echo "$HOST_MARK$HOST"
    [ -z "$want_env" ] || printf '%s\n' "$want_env"
    [ -z "$want_tokens" ] || echo "$TOKENS_MARK$want_tokens"
    [ "$added_now" = 0 ] || echo "$ADDED_MARK"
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
  if [ "$cmd_mode" = drop ]; then
    say "PT_GUEST_CMDLINE_EXTRA: ${old_cmd:-unset} -> removed (host tuning had added the line; no token left)"
  else
    say "PT_GUEST_CMDLINE_EXTRA: ${old_cmd:-unset} -> ${cmd_line#PT_GUEST_CMDLINE_EXTRA=} (guests cold-booted after the agent restart; restores keep the kernel state their snapshot booted with)"
  fi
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
# What the host's other sysctl.d files set for $1 at boot: "value<TAB>file", or
# nothing. As systemd-sysctl: a file name in an earlier directory masks the same
# name in a later one, the files apply in name order, the last assignment wins;
# a key may be written with dots or slashes, and with a leading '-'.
sysctl_boot_value() {
  local d f b seen=$'\n' list="" re
  re="^[[:space:]]*-\\?$(printf '%s' "$1" | sed 's/\./[.\/]/g')[[:space:]]*=[[:space:]]*\\([^[:space:]]*\\).*"
  # shellcheck disable=SC2086 # the lower directories are a space-separated list
  for d in "$SYSCTL_DIR" $SYSCTL_LOWER_DIRS; do
    for f in "$d"/*.conf; do
      [ -e "$f" ] || [ -L "$f" ] || continue
      b=${f##*/}
      [ "$f" != "$SYSCTL_CONF" ] || continue
      case "$seen" in *$'\n'"$b"$'\n'*) continue ;; esac
      # The name is taken even when the file is a mask (a link to /dev/null):
      # it hides the same name in the directories after it.
      seen+="$b"$'\n'
      [ -f "$f" ] || continue
      list+="$b"$'\t'"$f"$'\n'
    done
  done
  printf '%s' "$list" | LC_ALL=C sort -t$'\t' -k1,1 | cut -f2 | while IFS= read -r f; do
    v=$(sed -n "s/$re/\\1/p" "$f" | tail -1)
    [ -z "$v" ] || printf '%s\t%s\n' "$v" "$f"
  done | tail -1
}
old_sysctl=""
[ ! -f "$SYSCTL_CONF" ] || old_sysctl=$(sed -n 's/^[[:space:]]*\([a-z0-9_.]*\)[[:space:]]*=[[:space:]]*\([^[:space:]]*\).*/\1=\2/p' "$SYSCTL_CONF")
if [ -n "$want_sysctl" ]; then
  sysctl_tmp=$(mktemp "$SYSCTL_DIR/.host-tuning.XXXXXX")
  {
    echo "# Managed by infra/scripts/apply-host-tuning.sh from infra/host-tuning.tsv (the canonical host roll); edit that file."
    echo "$HOST_MARK$HOST"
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
  boot=$(sysctl_boot_value "$k")
  if [ -n "$boot" ]; then back=${boot%%$'\t'*} from=${boot#*$'\t'}
  else back=$(sysctl_default "$k") from="the kernel default"; fi
  sysctl_set "$k" "$back"
  removed=$((removed + 1))
  say "$k removed (was $v; no longer in $(basename "$FILE")): back to $back, $from"
done <<<"$old_sysctl"

trap - EXIT
say "$HOST: $changed changed, $unchanged unchanged, $removed removed"
