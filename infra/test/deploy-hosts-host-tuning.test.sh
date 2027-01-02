#!/usr/bin/env bash
# Per-host tuning: infra/host-tuning.tsv is the reviewed source,
# apply-host-tuning.sh writes exactly a named host's rows (and nothing on any
# other host), takes back a deleted row, refuses anything outside its allowlist,
# adds guest mitigation tokens only where the host's own state holds, and the
# roll runs it before the agent restart.
# shellcheck disable=SC2015,SC2016 # `a && b || fail` chains are assertions; single-quoted $ are literal patterns
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
APPLY="$ROOT/infra/scripts/apply-host-tuning.sh"
DEPLOY="$ROOT/infra/deploy-hosts.sh"
WF="$ROOT/.github/workflows/deploy-hosts.yml"
TSV="$ROOT/infra/host-tuning.tsv"
HA="$ROOT/hosts/host-agent/cmd/host-agent"

fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok: $*"; }

bash -n "$APPLY"
bash -n "$DEPLOY"
[ -x "$APPLY" ] || fail "apply-host-tuning.sh is not executable; the roll runs it directly"

T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
export PT_SYSCTL_DIR="$T/sysctl.d" PT_PROC_SYS="$T/proc/sys" PT_SYS_CPU="$T/cpu"
# Hermetic: no lower sysctl.d directories and no host addresses of this machine.
export PT_SYSCTL_LOWER_DIRS="$T/lib-sysctl.d" PT_HOST_TUNING_ADDRS=""
ENVF="$T/host.env"
SLOW="$T/proc/sys/net/ipv4/tcp_slow_start_after_idle"
CONF="$T/sysctl.d/99-zz-platinum-host-tuning.conf"
H=192.0.2.10
OTHER=198.51.100.7
FLEET_CMDLINE='PT_GUEST_CMDLINE_EXTRA="8250.nr_uarts=1 initcall_blacklist=jent_mod_init"'

# A Zen 2 host the guard accepts: SMT off in firmware, IBPB always-on (the
# fleet's spectre_v2=on), its own retbleed and SRSO mitigated (Linux 6.8 wording).
zen2_host() {
  echo 0 > "$T/cpu/smt/active"
  echo notsupported > "$T/cpu/smt/control"
  echo 'Mitigation: Retpolines; IBPB: always-on; STIBP: disabled; RSB filling; PBRSB-eIBRS: Not affected; BHI: Not affected' > "$T/cpu/vulnerabilities/spectre_v2"
  echo 'Mitigation: untrained return thunk; SMT disabled' > "$T/cpu/vulnerabilities/retbleed"
  echo 'Mitigation: SMT disabled' > "$T/cpu/vulnerabilities/spec_rstack_overflow"
}
# A host with the fleet profile and credentials, nothing tuned.
reset_host() {
  rm -rf "$T/sysctl.d" "$T/lib-sysctl.d" "$T/proc" "$T/cpu"
  mkdir -p "$T/sysctl.d" "$T/lib-sysctl.d" "$T/proc/sys/net/ipv4" "$T/cpu/smt" "$T/cpu/vulnerabilities"
  echo 1 > "$SLOW"
  printf 'net.core.somaxconn = 4096\n' > "$T/sysctl.d/90-other.conf"
  zen2_host
  cat > "$ENVF" <<SEED
CONTROL_PLANE_URL=https://api.example.test
PT_S3_SECRET_KEY=shhh
$FLEET_CMDLINE
PT_CH_PRIVDROP=1
SEED
  chmod 0600 "$ENVF"
  cp "$ENVF" "$T/seed.env"
}
tsv() { printf '%s\n' "$@" > "$T/t.tsv"; }
apply() { bash "$APPLY" "$1" "$T/t.tsv" "$ENVF"; }
count() { grep -c "^$1=" "$ENVF" || true; }
mode() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }

# ── the committed file ───────────────────────────────────────────────────────
bash "$APPLY" --check "$TSV" >/dev/null || fail "the committed infra/host-tuning.tsv does not validate"
pass "the committed infra/host-tuning.tsv validates"
# us-node1 carries exactly the parity settings the OVH host runs; nothing else
# (its CPU governor stays the kernel's: the direction is unmeasured on Zen 2).
node1=$(sed 's/#.*//' "$TSV" | awk '$1 == "23.29.127.142" { print $2 "=" $3 }' | LC_ALL=C sort | tr '\n' ' ')
[ "$node1" = "PT_CH_PREFAULT_THREADS=2 PT_CH_ZERO_PUNCH=1 PT_PREFAULT_SCHED_IDLE=1 PT_SCOPE_BUS_PREWARM=1 PT_TEARDOWN_IDLE_WEIGHT=1 PT_TEMPLATE_EVICT_AFTER_HOURS=168 net.ipv4.tcp_slow_start_after_idle=0 " ] \
  || fail "us-node1's committed rows are '$node1'"
pass "us-node1 carries exactly the OVH parity rows (incl. the scope-bus prewarm) and the prefault threads"
# The OVH us-east host is named only for the prefault rows; its other settings stay its own host.env lines.
ovh=$(sed 's/#.*//' "$TSV" | awk '$1 == "40.160.19.203" { print $2 "=" $3 }' | LC_ALL=C sort | tr '\n' ' ')
[ "$ovh" = "PT_CH_PREFAULT_THREADS=2 PT_PREFAULT_SCHED_IDLE=1 " ] || fail "the OVH host's committed rows are '$ovh'"
pass "the OVH us-east host carries exactly the prefault rows"
# More than one prefault thread only where the prefault runs at SCHED_IDLE: the pairing the A/B measured, so the
# extra threads take idle CPU only and a restore storm's vCPUs keep theirs.
unpaired=$(sed 's/#.*//' "$TSV" | awk '
  $2 == "PT_CH_PREFAULT_THREADS" && $3 + 0 >= 2 { threads[$1] = 1 }
  $2 == "PT_PREFAULT_SCHED_IDLE" && $3 == "1"   { idle[$1] = 1 }
  END { for (h in threads) if (!(h in idle)) print h }')
[ -z "$unpaired" ] || fail "prefault threads without PT_PREFAULT_SCHED_IDLE=1 on: $unpaired"
pass "every host with prefault threads runs its prefault at SCHED_IDLE"

# ── a host the file does not name is not touched ─────────────────────────────
reset_host
tsv "$H PT_CH_ZERO_PUNCH 1" "$H net.ipv4.tcp_slow_start_after_idle 0"
out=$(apply "$OTHER")
grep -q 'untouched' <<<"$out" || fail "unknown host: $out"
cmp -s "$ENVF" "$T/seed.env" || fail "an unknown host's host.env changed"
[ ! -e "$CONF" ] && [ "$(cat "$SLOW")" = 1 ] || fail "an unknown host's sysctls changed"
pass "a host the file does not name is left byte for byte"

# ── a named host gets its rows, once, and nothing else changes ───────────────
reset_host
tsv "# us-node1-like" "$H PT_CH_ZERO_PUNCH 1 # zero punch" "$H PT_TEMPLATE_EVICT_AFTER_HOURS 168" \
    "$H net.ipv4.tcp_slow_start_after_idle 0" "$OTHER PT_CPU_GOVERNOR performance"
out=$(apply "$H")
[ "$(count PT_CH_ZERO_PUNCH)" = 1 ] && grep -qx 'PT_CH_ZERO_PUNCH=1' "$ENVF" || fail "PT_CH_ZERO_PUNCH not written once: $(cat "$ENVF")"
[ "$(count PT_TEMPLATE_EVICT_AFTER_HOURS)" = 1 ] && grep -qx 'PT_TEMPLATE_EVICT_AFTER_HOURS=168' "$ENVF" || fail "eviction hours not written once"
! grep -q '^PT_CPU_GOVERNOR=' "$ENVF" || fail "another host's row landed here"
grep -qxF "$FLEET_CMDLINE" "$ENVF" || fail "the fleet profile's guest cmdline changed with no cmdline row"
grep -qx 'PT_S3_SECRET_KEY=shhh' "$ENVF" && grep -qx 'PT_CH_PRIVDROP=1' "$ENVF" || fail "an unrelated key or credential was lost"
[ "$(mode "$ENVF")" = 600 ] || fail "host.env mode loosened to $(mode "$ENVF")"
grep -qx 'net.ipv4.tcp_slow_start_after_idle = 0' "$CONF" && [ "$(mode "$CONF")" = 644 ] || fail "sysctl not persisted: $(cat "$CONF" 2>&1)"
[ "$(cat "$SLOW")" = 0 ] || fail "sysctl not applied now"
grep -q 'PT_CH_ZERO_PUNCH: unset -> 1' <<<"$out" && grep -q 'tcp_slow_start_after_idle: 1 -> 0' <<<"$out" \
  && grep -q '3 changed, 0 unchanged, 0 removed' <<<"$out" || fail "the roll log does not say what changed: $out"
pass "a named host gets its rows once, persisted and live, and says what changed"

cp "$ENVF" "$T/after.env"
out=$(apply "$H")
cmp -s "$ENVF" "$T/after.env" || fail "a re-apply changed host.env: $(diff "$T/after.env" "$ENVF")"
grep -q '0 changed, 3 unchanged, 0 removed' <<<"$out" || fail "re-apply: $out"
pass "a re-apply changes nothing and says so"

# A hand-set value of a managed key is replaced, not left beside the managed one.
reset_host
echo 'PT_TEMPLATE_EVICT_AFTER_HOURS=72' >> "$ENVF"
out=$(apply "$H")
[ "$(count PT_TEMPLATE_EVICT_AFTER_HOURS)" = 1 ] && grep -qx 'PT_TEMPLATE_EVICT_AFTER_HOURS=168' "$ENVF" \
  || fail "a hand-set PT_TEMPLATE_EVICT_AFTER_HOURS survived beside the managed one"
grep -q 'PT_TEMPLATE_EVICT_AFTER_HOURS: 72 -> 168' <<<"$out" || fail "hand-set replacement not logged: $out"
pass "a hand-set value of a managed key is replaced"

# ── a deleted row is taken off the host ──────────────────────────────────────
tsv "$H PT_CH_ZERO_PUNCH 1"
out=$(apply "$H")
! grep -q '^PT_TEMPLATE_EVICT_AFTER_HOURS=' "$ENVF" || fail "a deleted row's key stayed"
grep -qx 'PT_CH_ZERO_PUNCH=1' "$ENVF" || fail "a kept row went with the deleted one"
[ ! -e "$CONF" ] && [ "$(cat "$SLOW")" = 1 ] || fail "a deleted sysctl row stayed (conf or the kernel default)"
grep -q 'PT_TEMPLATE_EVICT_AFTER_HOURS removed' <<<"$out" && grep -q 'tcp_slow_start_after_idle removed.*back to 1' <<<"$out" \
  || fail "removal not logged: $out"
pass "a deleted row's key and sysctl are taken off the host"

# A deleted sysctl goes back to what the host's other sysctl.d files say.
reset_host
printf 'net.ipv4.tcp_slow_start_after_idle = 0\n' > "$T/sysctl.d/90-platinum-cp-net.conf"
tsv "$H net.ipv4.tcp_slow_start_after_idle 0"
apply "$H" >/dev/null
tsv "$H PT_CH_ZERO_PUNCH 1"
out=$(apply "$H")
[ "$(cat "$SLOW")" = 0 ] || fail "a deleted sysctl overrode the host's own sysctl.d value"
grep -q '90-platinum-cp-net.conf' <<<"$out" || fail "the restored value's source not logged: $out"
pass "a deleted sysctl returns to the host's other sysctl.d value"

# Every row deleted: the host is exactly as it was before it was tuned.
reset_host
tsv "$H PT_CH_ZERO_PUNCH 1" "$H PT_TEMPLATE_EVICT_AFTER_HOURS 168" "$H net.ipv4.tcp_slow_start_after_idle 0"
apply "$H" >/dev/null
tsv "$OTHER PT_CH_ZERO_PUNCH 1"
apply "$H" >/dev/null
cmp -s "$ENVF" "$T/seed.env" || fail "untuning left host.env different from before: $(diff "$T/seed.env" "$ENVF")"
[ ! -e "$CONF" ] && [ "$(cat "$SLOW")" = 1 ] || fail "untuning left the sysctl"
pass "a host whose rows are all deleted returns to exactly its untuned host.env"

# ── guest cmdline tokens join the fleet profile's, and leave with their row ──
reset_host
tsv "$H PT_GUEST_CMDLINE_EXTRA retbleed=off"
out=$(apply "$H")
grep -qx 'PT_GUEST_CMDLINE_EXTRA="8250.nr_uarts=1 initcall_blacklist=jent_mod_init retbleed=off"' "$ENVF" \
  || fail "retbleed=off not added beside the fleet tokens: $(grep CMDLINE "$ENVF")"
[ "$(count PT_GUEST_CMDLINE_EXTRA)" = 1 ] || fail "PT_GUEST_CMDLINE_EXTRA duplicated"
grep -q 'guest mitigation guard: SMT notsupported' <<<"$out" || fail "the guard's reading is not logged: $out"
cp "$ENVF" "$T/after.env"; apply "$H" >/dev/null
cmp -s "$ENVF" "$T/after.env" || fail "a re-apply changed the guest cmdline"
tsv "$OTHER PT_CH_ZERO_PUNCH 1"
apply "$H" >/dev/null
cmp -s "$ENVF" "$T/seed.env" || fail "deleting the token row did not restore the fleet cmdline exactly: $(grep CMDLINE "$ENVF")"
pass "a guest token joins the fleet profile's tokens and leaves with its row"

# A token of an owned family set by hand is replaced; a host with no line gets one and loses it.
reset_host
sed -i.bak 's/jent_mod_init"/jent_mod_init retbleed=auto"/' "$ENVF"
tsv "$H PT_GUEST_CMDLINE_EXTRA retbleed=off" "$H PT_GUEST_CMDLINE_EXTRA spectre_v2_user=off"
apply "$H" >/dev/null
grep -qx 'PT_GUEST_CMDLINE_EXTRA="8250.nr_uarts=1 initcall_blacklist=jent_mod_init retbleed=off spectre_v2_user=off"' "$ENVF" \
  || fail "a hand-set retbleed=auto was not replaced: $(grep CMDLINE "$ENVF")"
reset_host
sed -i.bak '/^PT_GUEST_CMDLINE_EXTRA=/d' "$ENVF"; cp "$ENVF" "$T/nocmd.env"
tsv "$H PT_GUEST_CMDLINE_EXTRA retbleed=off"
apply "$H" >/dev/null
grep -qx 'PT_GUEST_CMDLINE_EXTRA="retbleed=off"' "$ENVF" || fail "no line: token not added"
tsv "$OTHER PT_CH_ZERO_PUNCH 1"
apply "$H" >/dev/null
cmp -s "$ENVF" "$T/nocmd.env" || fail "no line: removal left $(grep CMDLINE "$ENVF")"
pass "owned-family tokens are replaced; a line the file added goes with its row"

# ── the guard: no guest token where the host's own state does not hold ───────
guard_case() {  # $1=sysfs file $2=its content $3=what
  reset_host
  printf '%s\n' "$2" > "$T/cpu/$1"
  tsv "$H PT_GUEST_CMDLINE_EXTRA retbleed=off" "$H PT_CH_ZERO_PUNCH 1"
  out=$(apply "$H") || fail "guard ($3): the apply failed instead of leaving the token out: $out"
  grep -q 'REFUSED' <<<"$out" || fail "guard ($3): not refused: $out"
  grep -qxF "$FLEET_CMDLINE" "$ENVF" || fail "guard ($3): the token landed: $(grep CMDLINE "$ENVF")"
  grep -qx 'PT_CH_ZERO_PUNCH=1' "$ENVF" || fail "guard ($3): the other rows did not apply"
}
guard_case smt/active 1 'SMT active'
guard_case smt/control on 'SMT on'
guard_case smt/control off 'plain nosmt: SMT can be switched back on at runtime'
guard_case vulnerabilities/spectre_v2 'Mitigation: Retpolines; IBPB: disabled; STIBP: disabled; RSB filling' 'IBPB off: KVM barrier is a no-op'
guard_case vulnerabilities/spectre_v2 'Mitigation: Retpolines; IBPB: conditional; STIBP: disabled; RSB filling' 'IBPB conditional: no barrier between processes that did not ask'
guard_case vulnerabilities/spectre_v2 'Vulnerable' 'host spectre_v2 off'
guard_case vulnerabilities/retbleed 'Vulnerable' 'host retbleed off'
guard_case vulnerabilities/spec_rstack_overflow 'Vulnerable: Safe RET, no microcode' 'no IBPB-extending microcode'
reset_host; rm -rf "$T/cpu"; mkdir -p "$T/cpu"
tsv "$H PT_GUEST_CMDLINE_EXTRA retbleed=off"
out=$(apply "$H"); grep -q 'REFUSED' <<<"$out" && grep -qxF "$FLEET_CMDLINE" "$ENVF" || fail "guard: unreadable sysfs was not refused: $out"
# A token added on an earlier roll is taken back when the host stops qualifying.
reset_host
tsv "$H PT_GUEST_CMDLINE_EXTRA retbleed=off"
apply "$H" >/dev/null
echo 1 > "$T/cpu/smt/active"
apply "$H" >/dev/null
grep -qxF "$FLEET_CMDLINE" "$ENVF" || fail "guard: a token stayed after the host stopped qualifying"
pass "guest tokens are left out (and taken back) wherever SMT, IBPB or a host mitigation does not hold"

# ── the teardown keys a host may run (teardown_yield.go, teardown_idle.go) ──
reset_host
tsv "$H PT_TEARDOWN_YIELD 1" "$H PT_TEARDOWN_YIELD_MAX_MS 5000" "$H PT_TEARDOWN_IDLE_WEIGHT 1"
out=$(apply "$H")
grep -qx 'PT_TEARDOWN_YIELD=1' "$ENVF" && grep -qx 'PT_TEARDOWN_YIELD_MAX_MS=5000' "$ENVF" && grep -qx 'PT_TEARDOWN_IDLE_WEIGHT=1' "$ENVF" \
  && [ "$(count PT_TEARDOWN_YIELD)" = 1 ] || fail "teardown keys not written once: $(grep '^PT_TEARDOWN' "$ENVF")"
tsv "$H PT_TEARDOWN_IDLE_WEIGHT 1"
apply "$H" >/dev/null
! grep -q '^PT_TEARDOWN_YIELD' "$ENVF" && grep -qx 'PT_TEARDOWN_IDLE_WEIGHT=1' "$ENVF" || fail "a deleted PT_TEARDOWN_YIELD row stayed: $(grep '^PT_TEARDOWN' "$ENVF")"
pass "PT_TEARDOWN_YIELD, its bound and PT_TEARDOWN_IDLE_WEIGHT are host tuning keys, and a deleted row goes"

# ── the network helper key (net_nospawn.go) ─────────────────────────────────
reset_host
tsv "$H PT_NET_NOSPAWN 1"
apply "$H" >/dev/null
grep -qx 'PT_NET_NOSPAWN=1' "$ENVF" && [ "$(count PT_NET_NOSPAWN)" = 1 ] || fail "PT_NET_NOSPAWN not written once: $(grep '^PT_NET_NOSPAWN' "$ENVF")"
tsv "$H PT_CH_ZERO_PUNCH 1"
apply "$H" >/dev/null
! grep -q '^PT_NET_NOSPAWN' "$ENVF" || fail "a deleted PT_NET_NOSPAWN row stayed: $(grep '^PT_NET_NOSPAWN' "$ENVF")"
pass "PT_NET_NOSPAWN is a host tuning key, and a deleted row goes"

# ── anything outside the allowlist refuses the whole file, before any write ──
reset_host
refuse() {  # $@=rows
  tsv "$@"
  if apply "$H" >/dev/null 2>"$T/err"; then fail "accepted: $*"; fi
  cmp -s "$ENVF" "$T/seed.env" && [ ! -e "$CONF" ] && [ "$(cat "$SLOW")" = 1 ] || fail "a refused file still changed the host: $*"
}
for row in "PT_CAS_COMPRESS zstd" "PT_LIVE_RESIZE all" "PT_FOO 1" "CONTROL_PLANE_URL https://evil.test" \
           "PT_CH_ZERO_PUNCH 2" "PT_CH_ZERO_PUNCH yes" \
           "PT_PREFAULT_SCHED_IDLE 2" "PT_PREFAULT_SCHED_IDLE on" "PT_PREFAULT_SCHED_IDLE true" \
           "PT_TEMPLATE_EVICT_AFTER_HOURS 0" "PT_TEMPLATE_EVICT_AFTER_HOURS 8761" "PT_TEMPLATE_EVICT_AFTER_HOURS 72h" "PT_TEMPLATE_EVICT_AFTER_HOURS 072" \
           'PT_CPU_GOVERNOR $(id)' "PT_CPU_GOVERNOR Performance" \
           "PT_GUEST_CMDLINE_EXTRA mitigations=off" "PT_GUEST_CMDLINE_EXTRA spec_rstack_overflow=microcode" \
           "PT_GUEST_CMDLINE_EXTRA init=/bin/sh" "PT_GUEST_CMDLINE_EXTRA retbleed=auto" "PT_GUEST_CMDLINE_EXTRA nospectre_v2" \
           "kernel.randomize_va_space 0" "net.ipv4.tcp_slow_start_after_idle 2" \
           "PT_CH_ZERO_PUNCH 1 extra" "PT_CH_ZERO_PUNCH" \
           "PT_TEARDOWN_YIELD 2" "PT_TEARDOWN_YIELD on" "PT_TEARDOWN_IDLE_WEIGHT 20" \
           "PT_TEARDOWN_YIELD_MAX_MS 100" "PT_TEARDOWN_YIELD_MAX_MS 60001" "PT_TEARDOWN_YIELD_MAX_MS 05000" "PT_TEARDOWN_YIELD_MAX_MS 5s" \
           "PT_NET_NOSPAWN 2" "PT_NET_NOSPAWN on" "PT_NET_NOSPAWN true"; do
  refuse "$H $row"
done
for ip in 023.29.127.142 300.1.1.1 node1 192.0.2 2001:DB8::1 2001:db8::1 \
          10.0.0.5 172.17.0.1 172.31.255.1 192.168.1.10 100.64.0.1 127.0.0.1 169.254.1.1 0.0.0.0 224.0.0.1 255.255.255.255; do refuse "$ip PT_CH_ZERO_PUNCH 1"; done
refuse "$H PT_CH_ZERO_PUNCH 1" "$H PT_CH_ZERO_PUNCH 0"
refuse "$H PT_GUEST_CMDLINE_EXTRA retbleed=off" "$H PT_GUEST_CMDLINE_EXTRA retbleed=off"
refuse "$H PT_CH_ZERO_PUNCH 1" "$OTHER PT_FOO 1"   # a bad row for another host refuses this one too
grep -q "line 2: 'PT_FOO' is not a host tuning key" "$T/err" || fail "the refusal does not name the row: $(cat "$T/err")"
pass "unknown keys, bad values, bad addresses, duplicates and stray fields refuse the whole file"

# The prefault's SCHED_IDLE (host-agent prefault_sched_idle.go) is a host.env key like the others.
reset_host
tsv "$H PT_PREFAULT_SCHED_IDLE 1"
out=$(apply "$H")
[ "$(count PT_PREFAULT_SCHED_IDLE)" = 1 ] && grep -qx 'PT_PREFAULT_SCHED_IDLE=1' "$ENVF" \
  && grep -q 'PT_PREFAULT_SCHED_IDLE: unset -> 1' <<<"$out" || fail "PT_PREFAULT_SCHED_IDLE not written once: $(cat "$ENVF")"
pass "PT_PREFAULT_SCHED_IDLE is a host tuning key"

# The agent's PID 1 scope connection prewarm (chscope_native_warm.go) is a host.env key like the others.
reset_host
tsv "$H PT_SCOPE_BUS_PREWARM 1"
out=$(apply "$H")
[ "$(count PT_SCOPE_BUS_PREWARM)" = 1 ] && grep -qx 'PT_SCOPE_BUS_PREWARM=1' "$ENVF" \
  && grep -q 'PT_SCOPE_BUS_PREWARM: unset -> 1' <<<"$out" || fail "PT_SCOPE_BUS_PREWARM not written once: $(cat "$ENVF")"
reset_host
refuse "$H PT_SCOPE_BUS_PREWARM on"
pass "PT_SCOPE_BUS_PREWARM is a host tuning key (0|1 only)"

# The restore prefault's thread count (prefault_threads.go, CH patch 0014) is a host.env key: 0..8.
reset_host
tsv "$H PT_CH_PREFAULT_THREADS 4"
out=$(apply "$H")
[ "$(count PT_CH_PREFAULT_THREADS)" = 1 ] && grep -qx 'PT_CH_PREFAULT_THREADS=4' "$ENVF" \
  && grep -q 'PT_CH_PREFAULT_THREADS: unset -> 4' <<<"$out" || fail "PT_CH_PREFAULT_THREADS not written once: $(cat "$ENVF")"
reset_host
refuse "$H PT_CH_PREFAULT_THREADS 9"
reset_host
refuse "$H PT_CH_PREFAULT_THREADS on"
pass "PT_CH_PREFAULT_THREADS is a host tuning key (0..8 only)"

# ── host.env safety ──────────────────────────────────────────────────────────
reset_host
tsv "$H PT_CH_ZERO_PUNCH 1"
ln -s "$ENVF" "$T/link.env"
if bash "$APPLY" "$H" "$T/t.tsv" "$T/link.env" >/dev/null 2>&1; then fail "a symlinked host.env was written"; fi
printf '%s\n' '# >>> host tuning: infra/host-tuning.tsv via infra/scripts/apply-host-tuning.sh (edit that file, not these lines)' >> "$ENVF"
echo 'PT_S3_ACCESS_KEY=after-a-broken-block' >> "$ENVF"
cp "$ENVF" "$T/broken.env"
if apply "$H" >/dev/null 2>&1; then fail "a block with no end marker was rewritten (it would drop every line after it)"; fi
cmp -s "$ENVF" "$T/broken.env" || fail "a broken block was touched"
pass "a symlinked host.env or a broken managed block is refused untouched"

# ── an ssh alias resolves to the host's own address, never guesses ───────────
reset_host
tsv "$H PT_CH_ZERO_PUNCH 1"
out=$(PT_HOST_TUNING_ADDRS="10.0.0.5 $H" bash "$APPLY" pt-alias "$T/t.tsv" "$ENVF")
grep -qx 'PT_CH_ZERO_PUNCH=1' "$ENVF" || fail "alias: the host's own address was not used: $out"
cp "$ENVF" "$T/after.env"
out=$(PT_HOST_TUNING_ADDRS="10.0.0.5" bash "$APPLY" pt-alias "$T/t.tsv" "$ENVF")
cmp -s "$ENVF" "$T/after.env" && grep -q untouched <<<"$out" || fail "alias: a host it could not identify was changed: $out"
pass "an alias roll uses the host's own address, and changes nothing when none matches"

# ── a block holding a key host tuning never writes is refused, value unsaid ──
reset_host
tsv "$H PT_CH_ZERO_PUNCH 1"
apply "$H" >/dev/null
awk '$0 == "# <<< host tuning" { print "PT_S3_SECRET_KEY=rotated-secret-value" } { print }' "$ENVF" > "$T/x" && cat "$T/x" > "$ENVF"
cp "$ENVF" "$T/hand.env"
if apply "$H" > "$T/out" 2> "$T/err"; then fail "a block holding PT_S3_SECRET_KEY was rewritten (the key would be deleted)"; fi
cmp -s "$ENVF" "$T/hand.env" || fail "a block holding a foreign key was touched"
grep -q 'line 3 of the host-tuning block' "$T/err" || fail "the refusal does not say where: $(cat "$T/err")"
! grep -q 'rotated-secret-value' "$T/out" "$T/err" || fail "a credential's value reached the roll log"
for line in '  PT_S3_ACCESS_KEY=indented-secret-value' 'export PT_FOO=indented-secret-value' 'pt_lower=indented-secret-value' '# host not-an-address' \
            'INDENTED_SECRET_VALUE==' '# and in PT_GUEST_CMDLINE_EXTRA: initcall_blacklist=jent_mod_init'; do
  reset_host; tsv "$H PT_CH_ZERO_PUNCH 1"; apply "$H" >/dev/null
  L="$line" awk '$0 == "# <<< host tuning" { print ENVIRON["L"] } { print }' "$ENVF" > "$T/x" && cat "$T/x" > "$ENVF"
  cp "$ENVF" "$T/hand.env"
  if apply "$H" > "$T/out" 2> "$T/err"; then fail "a block holding '$line' was rewritten (the line would be lost)"; fi
  cmp -s "$ENVF" "$T/hand.env" || fail "a block holding '$line' was touched"
  ! grep -qi 'indented.secret.value\|jent_mod_init' "$T/out" "$T/err" || fail "a foreign block line reached the roll log"
done
pass "a managed block holding a foreign key or line is refused untouched, and its value is never printed"

# ── a tuned host rolled by another address keeps its tuning ──────────────────
reset_host
tsv "$H PT_CH_ZERO_PUNCH 1" "$H net.ipv4.tcp_slow_start_after_idle 0"
apply "$H" >/dev/null
cp "$ENVF" "$T/after.env"
out=$(PT_HOST_TUNING_ADDRS="172.16.8.10 $H" bash "$APPLY" 172.16.8.10 "$T/t.tsv" "$ENVF")
cmp -s "$ENVF" "$T/after.env" && [ "$(cat "$SLOW")" = 0 ] && grep -q "own address $H is in" <<<"$out" \
  || fail "rolled by its private address, the host did not keep its public address's rows: $out"
out=$(PT_HOST_TUNING_ADDRS="172.16.8.10" bash "$APPLY" 172.16.8.10 "$T/t.tsv" "$ENVF")
cmp -s "$ENVF" "$T/after.env" && [ "$(cat "$SLOW")" = 0 ] && [ -e "$CONF" ] && grep -q "tuned as $H" <<<"$out" \
  || fail "rolled by an address it cannot tie to $H, the host's tuning was stripped: $out"
pass "a tuned host rolled by another address keeps its tuning (its own address, else untouched)"

# ── no cmdline row, now or last roll: the guest cmdline is not touched ───────
reset_host
sed -i.bak 's/^PT_GUEST_CMDLINE_EXTRA=.*/PT_GUEST_CMDLINE_EXTRA="8250.nr_uarts=1 spectre_v2=off retbleed=off spec_rstack_overflow=microcode"/' "$ENVF"
echo 'PT_GUEST_CMDLINE_EXTRA="retbleed=off"' >> "$ENVF"
grep '^PT_GUEST_CMDLINE_EXTRA=' "$ENVF" > "$T/cmd.before"
tsv "$H PT_CH_ZERO_PUNCH 1"
apply "$H" >/dev/null
grep '^PT_GUEST_CMDLINE_EXTRA=' "$ENVF" | cmp -s - "$T/cmd.before" || fail "a host with no cmdline row had its cmdline rewritten: $(grep CMDLINE "$ENVF")"
pass "a named host with no cmdline row keeps its PT_GUEST_CMDLINE_EXTRA lines as they are"

# A line that held only a replaced token keeps its key (the fleet gate reads it).
reset_host
sed -i.bak 's/^PT_GUEST_CMDLINE_EXTRA=.*/PT_GUEST_CMDLINE_EXTRA="retbleed=auto"/' "$ENVF"
tsv "$H PT_GUEST_CMDLINE_EXTRA retbleed=off"
apply "$H" >/dev/null
grep -qx 'PT_GUEST_CMDLINE_EXTRA="retbleed=off"' "$ENVF" || fail "retbleed=auto not replaced: $(grep CMDLINE "$ENVF")"
tsv "$OTHER PT_CH_ZERO_PUNCH 1"
apply "$H" >/dev/null
grep -qx 'PT_GUEST_CMDLINE_EXTRA=""' "$ENVF" || fail "a pre-existing line was dropped: $(grep CMDLINE "$ENVF" || echo none)"
pass "removing the last token of a line host tuning did not add keeps the line"

# ── host.env does not grow across rolls beside the CAS and live-resize blocks ─
reset_host
tsv "$H PT_CH_ZERO_PUNCH 1" "$H PT_TEMPLATE_EVICT_AFTER_HOURS 168"
for i in 1 2 3; do
  bash "$ROOT/infra/scripts/apply-host-cas-env.sh" zstd "$ENVF" >/dev/null
  bash "$ROOT/infra/scripts/apply-host-live-resize-env.sh" off "" "" off "$ENVF" >/dev/null
  apply "$H" >/dev/null
  cp "$ENVF" "$T/roll$i.env"
done
cmp -s "$T/roll2.env" "$T/roll3.env" || fail "host.env changed between two identical rolls: $(diff "$T/roll2.env" "$T/roll3.env")"
awk 'prev == "" && $0 == "" && NR > 1 { exit 1 } { prev = $0 }' "$ENVF" || fail "host.env carries a run of blank lines after a roll"
pass "three full rolls leave host.env byte-stable, with no run of blank lines"

# ── a deleted sysctl follows systemd's sysctl.d order across directories ─────
reset_host
tsv "$H net.ipv4.tcp_slow_start_after_idle 0"
apply "$H" >/dev/null
printf -- '-net/ipv4/tcp_slow_start_after_idle = 0\n' > "$T/lib-sysctl.d/50-vendor.conf"
tsv "$OTHER PT_CH_ZERO_PUNCH 1"
out=$(apply "$H")
[ "$(cat "$SLOW")" = 0 ] && grep -q 'lib-sysctl.d/50-vendor.conf' <<<"$out" || fail "a lower sysctl.d directory's value (slash form) was ignored: $out"
reset_host
tsv "$H net.ipv4.tcp_slow_start_after_idle 0"
apply "$H" >/dev/null
printf 'net.ipv4.tcp_slow_start_after_idle = 0\n' > "$T/lib-sysctl.d/50-vendor.conf"
printf 'net.ipv4.tcp_slow_start_after_idle = 1\n' > "$T/sysctl.d/50-vendor.conf"
tsv "$OTHER PT_CH_ZERO_PUNCH 1"
apply "$H" >/dev/null
[ "$(cat "$SLOW")" = 1 ] || fail "a same-named /etc file did not mask the lower one"
reset_host
tsv "$H net.ipv4.tcp_slow_start_after_idle 0"
apply "$H" >/dev/null
printf 'net.ipv4.tcp_slow_start_after_idle = 0\n' > "$T/lib-sysctl.d/50-vendor.conf"
ln -s /dev/null "$T/sysctl.d/50-vendor.conf"
tsv "$OTHER PT_CH_ZERO_PUNCH 1"
apply "$H" >/dev/null
[ "$(cat "$SLOW")" = 1 ] || fail "an /etc mask (a link to /dev/null) did not hide the lower file"
pass "a deleted sysctl returns to what systemd-sysctl would apply at boot"

# ── the readers still read what the file writes ──────────────────────────────
grep -q '"PT_CH_ZERO_PUNCH": true' "$HA/cgroup.go" || fail "cgroup.go no longer passes PT_CH_ZERO_PUNCH to Cloud Hypervisor"
grep -q 'strconv.Atoi(os.Getenv("PT_TEMPLATE_EVICT_AFTER_HOURS"))' "$HA/reaper.go" && grep -q 'evictAfterH <= 0' "$HA/reaper.go" \
  || fail "reaper.go's PT_TEMPLATE_EVICT_AFTER_HOURS parse moved; re-check the allowed range"
grep -q "s/^PT_CPU_GOVERNOR=//p" "$ROOT/infra/scripts/pin-cpu-performance.sh" || fail "pin-cpu-performance.sh no longer reads PT_CPU_GOVERNOR from host.env"
grep -q 'os.Getenv("PT_GUEST_CMDLINE_EXTRA")' "$HA/main.go" && grep -q 'guestSysctlArgs(lim) + guestCmdlineExtra()' "$HA/main.go" \
  || fail "main.go no longer appends PT_GUEST_CMDLINE_EXTRA last on the guest command line"
grep -q "PT_GUEST_CMDLINE_EXTRA) echo" "$ROOT/infra/scripts/host-install.sh" || fail "the fleet profile no longer sets PT_GUEST_CMDLINE_EXTRA; the merge rule can be revisited"
grep -q 'guestSRSOToken = "spec_rstack_overflow=microcode"' "$HA/guest_srso.go" || fail "guest_srso.go no longer owns spec_rstack_overflow"
grep -q 'envTeardownYield      = "PT_TEARDOWN_YIELD"' "$HA/teardown_yield.go" && grep -q 'os.Getenv(envTeardownYield)) == "1"' "$HA/teardown_yield.go" \
  || fail "teardown_yield.go no longer reads PT_TEARDOWN_YIELD as on at exactly 1"
grep -q 'envTeardownYieldMaxMs = "PT_TEARDOWN_YIELD_MAX_MS"' "$HA/teardown_yield.go" && grep -q 'teardownYieldMinMax     = 250 \* time.Millisecond' "$HA/teardown_yield.go" \
  && grep -q 'teardownYieldMaxMax     = 60 \* time.Second' "$HA/teardown_yield.go" || fail "teardown_yield.go's PT_TEARDOWN_YIELD_MAX_MS clamp moved; re-check the allowed range"
grep -q 'const envTeardownIdleWeight = "PT_TEARDOWN_IDLE_WEIGHT"' "$HA/teardown_idle.go" && grep -q 'os.Getenv(envTeardownIdleWeight)) == "1"' "$HA/teardown_idle.go" \
  || fail "teardown_idle.go no longer reads PT_TEARDOWN_IDLE_WEIGHT as on at exactly 1"
grep -q 'const envNetNoSpawn = "PT_NET_NOSPAWN"' "$HA/net_nospawn.go" && grep -q 'os.Getenv(envNetNoSpawn)) == "1"' "$HA/net_nospawn.go" \
  || fail "net_nospawn.go no longer reads PT_NET_NOSPAWN as on at exactly 1"
grep -q 'const envPrefaultSchedIdle = "PT_PREFAULT_SCHED_IDLE"' "$HA/prefault_sched_idle.go" \
  && grep -q 'strings.TrimSpace(os.Getenv(envPrefaultSchedIdle)) == "1"' "$HA/prefault_sched_idle.go" \
  || fail "prefault_sched_idle.go no longer reads PT_PREFAULT_SCHED_IDLE as 1 = on; re-check the allowed values"
grep -q 'func scopeBusPrewarmEnabled() bool { return os.Getenv("PT_SCOPE_BUS_PREWARM") == "1" }' "$HA/chscope_native_warm.go" \
  || fail "chscope_native_warm.go no longer reads PT_SCOPE_BUS_PREWARM as on at exactly 1"
grep -q 'strconv.Atoi(strings.TrimSpace(os.Getenv("PT_CH_PREFAULT_THREADS")))' "$HA/prefault_threads.go" \
  || fail "prefault_threads.go no longer reads PT_CH_PREFAULT_THREADS as an integer; re-check the allowed values"
grep -qE 'prefaultThreadsMax *= *8' "$HA/prefault_threads.go" \
  || fail "prefault_threads.go's thread cap is no longer 8; re-check PT_CH_PREFAULT_THREADS's allowed range (0..8)"
pass "every key's reader still reads it"

# ── the roll runs it, before the governor pin and the agent restart ──────────
grep -Fq "host_tuning_addr='\${H##*@}'" "$DEPLOY" || fail "deploy-hosts.sh does not pass the host's roll address"
call=$(grep -n 'apply-host-tuning.sh \\"\\$host_tuning_addr\\" /opt/platinum/infra/host-tuning.tsv /etc/platinum/host.env' "$DEPLOY" | head -1 | cut -d: -f1)
[ -n "$call" ] || fail "deploy-hosts.sh does not run apply-host-tuning.sh on the host"
grep -Fq 'GATE FAIL: host tuning did not apply' "$DEPLOY" && grep -q 'see above)\\"; exit 40' "$DEPLOY" || fail "deploy-hosts.sh does not gate the apply"
grep -Fq '*REFUSED*) echo \"::warning::host tuning on' "$DEPLOY" || fail "deploy-hosts.sh does not surface a refused guest token as a run warning"
sync_line=$(grep -n '/tmp/pt-staging/ /opt/platinum/' "$DEPLOY" | head -1 | cut -d: -f1)
pin_line=$(grep -n 'pin-cpu-performance.sh 2>&1' "$DEPLOY" | head -1 | cut -d: -f1)
restart_line=$(grep -n 'sudo systemctl restart platinum-host-agent' "$DEPLOY" | head -1 | cut -d: -f1)
[ "$sync_line" -lt "$call" ] && [ "$call" -lt "$pin_line" ] && [ "$call" -lt "$restart_line" ] \
  || fail "apply-host-tuning.sh runs at line $call: must be after the sync ($sync_line), before the governor pin ($pin_line) and the agent restart ($restart_line)"
for p in infra/host-tuning.tsv infra/scripts/apply-host-tuning.sh infra/test/deploy-hosts-host-tuning.test.sh; do
  grep -Fq "'$p'" "$WF" || fail "deploy-hosts.yml does not watch $p; changing it alone would never roll"
done
pass "the roll applies and gates it before the governor pin and the agent restart"

echo 'deploy-hosts host tuning: pass'
