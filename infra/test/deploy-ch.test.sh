#!/usr/bin/env bash
# deploy-ch.sh installs a Cloud Hypervisor binary on a live host, so every way
# it can go wrong must leave the running binary untouched: a build missing a
# patch, a torn transfer, a wrong major version. And the swap must keep the
# replaced binary (rollback), its file capabilities, and never overwrite .prev
# on a re-run. Driven end to end against a fake host root: ssh, scp, sudo,
# getcap and setcap are stubs.
#
# Also guards deploy-hosts.sh against pgrep -f on the VMMs: a VMM wedged in
# exit_mm holds its mmap lock forever and any cmdline read blocks with it
# (prod 2026-10-16, 8 such VMMs on 4 hosts; the roll would never return).
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../deploy-ch.sh"
DH="$HERE/../deploy-hosts.sh"
FAILED=0
pass() { echo "  ok   $1"; }
fail() { echo "  FAIL $1"; echo "     $2"; FAILED=1; }

echo "── deploy-hosts.sh never reads a VMM's cmdline"
if grep -qE "pgrep -[a-z]*f[a-z]* *'?\[?c\]?loud-hypervisor" "$DH"; then
  fail "no pgrep -f on cloud-hypervisor" "$(grep -nE "pgrep -[a-z]*f[a-z]* *'?\[?c\]?loud-hypervisor" "$DH" | head -3)"
else
  pass "no pgrep -f / -af / -cf on cloud-hypervisor"
fi
grep -q "= cloud-hyperviso \]" "$DH" && pass "VMMs are found by comm (15 chars: cloud-hyperviso)" \
  || fail "comm match" "expected ch_pids() to compare comm with 'cloud-hyperviso'"
grep -q '/proc/\\$p/cgroup' "$DH" && pass "session VMs are named from the cgroup, not the cmdline" \
  || fail "cgroup" "expected live_vms() to read /proc/<pid>/cgroup"

echo "── deploy-ch.sh"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
STUB="$T/stub"; ROOT="$T/host"; mkdir -p "$STUB" "$ROOT/usr/local/bin" "$ROOT/tmp" "$ROOT/var/platinum/data/builds"
cat > "$STUB/ssh" <<'EOF'
#!/usr/bin/env bash
shift            # the host; the rest is the remote command line
exec bash -c "$*"
EOF
cat > "$STUB/scp" <<'EOF'
#!/usr/bin/env bash
while [ "${1#-}" != "$1" ]; do shift; done
cp "$1" "${2#*:}"
[ -n "${CORRUPT:-}" ] && printf x >> "${2#*:}"
exit 0
EOF
printf '#!/usr/bin/env bash\nexec "$@"\n' > "$STUB/sudo"
printf '#!/usr/bin/env bash\n[ -f "$1.caps" ] && echo "$1 $(cat "$1.caps")"\nexit 0\n' > "$STUB/getcap"
printf '#!/usr/bin/env bash\necho "$1" > "$2.caps"\n' > "$STUB/setcap"
command -v sha256sum >/dev/null || printf '#!/usr/bin/env bash\nshasum -a 256 "$@"\n' > "$STUB/sha256sum"
chmod +x "$STUB"/*
export PATH="$STUB:$PATH" PT_SSH="$STUB/ssh h" PT_SCP="$STUB/scp" PT_CH_ROOT="$ROOT"
# PT_SSH carries a fake host word the stub drops; deploy-ch.sh appends the real one.
export PT_SSH="$STUB/ssh"

mkbin() {  # mkbin <file> <version> <markers...>
  local f=$1 v=$2; shift 2
  { printf '#!/bin/sh\necho "cloud-hypervisor %s"\n' "$v"; for m in "$@"; do printf '# %s\n' "$m"; done; } > "$f"
  chmod +x "$f"
}
ALL=("prefault done" "no SEEK_HOLE" "UFFD handler: unregister " "checksum offload is unsafe" "io_uring transfer moved ")
CUR="$ROOT/usr/local/bin/cloud-hypervisor"
mkbin "$CUR" v52.0.0 "prefault done" "no SEEK_HOLE"          # the fleet today: 0003+0004, no 0005
echo cap_net_admin=ep > "$CUR.caps"
OLD=$(sha256sum "$CUR" | cut -c1-64)
mkbin "$T/new" v52.0.0 "${ALL[@]}"
NEW=$(sha256sum "$T/new" | cut -c1-64)
sha() { sha256sum "$1" | cut -c1-64; }

out=$(bash "$SCRIPT" patched h "$T/new" 2>&1) || true
[ "$(sha "$CUR")" = "$NEW" ] && pass "patched: the new binary is installed" || fail "install" "$out"
[ -f "$CUR.prev" ] && [ "$(sha "$CUR.prev")" = "$OLD" ] && pass "the replaced binary is kept as .prev" || fail ".prev" "$out"
[ "$(cat "$CUR.caps" 2>/dev/null)" = "cap_net_admin=ep" ] && pass "file capabilities carry over" || fail "caps" "got: $(cat "$CUR.caps" 2>/dev/null)"
[ "$(sha "$ROOT/var/platinum/data/builds/cloud-hypervisor-patched")" = "$NEW" ] && [ -f "$ROOT/var/platinum/data/builds/.ch-fork" ] \
  && pass "install.sh's fallback cache holds the new binary" || fail "cache" "$out"
ls "$ROOT/tmp" | grep -q . && fail "staging" "a staged binary was left in /tmp" || pass "no staged binary left behind"

out=$(bash "$SCRIPT" patched h "$T/new" 2>&1) || true
echo "$out" | grep -q "already installed" && [ "$(sha "$CUR.prev")" = "$OLD" ] \
  && pass "a re-run changes nothing and keeps the real .prev" || fail "idempotent" "$out"

mkbin "$T/nofix" v52.0.0 "prefault done" "no SEEK_HOLE"
mkbin "$T/other" v52.0.0 "prefault done" "no SEEK_HOLE" "x"
cp "$CUR" "$T/before"
out=$(bash "$SCRIPT" patched h "$T/nofix" 2>&1) && rc=0 || rc=$?
[ "$rc" != 0 ] && [ "$(sha "$CUR")" = "$NEW" ] && echo "$out" | grep -q "missing patch marker 'UFFD handler: unregister '" \
  && pass "a build without patch 0005 is refused before any host is touched" || fail "marker gate" "rc=$rc $out"

mkbin "$T/nocsum" v52.0.0 "prefault done" "no SEEK_HOLE" "UFFD handler: unregister "
out=$(bash "$SCRIPT" patched h "$T/nocsum" 2>&1) && rc=0 || rc=$?
[ "$rc" != 0 ] && [ "$(sha "$CUR")" = "$NEW" ] && echo "$out" | grep -q "missing patch marker 'checksum offload is unsafe'" \
  && pass "a build without patch 0006 (CVE-2026-99999) is refused before any host is touched" || fail "csum marker gate" "rc=$rc $out"

mkbin "$T/noiovec" v52.0.0 "prefault done" "no SEEK_HOLE" "UFFD handler: unregister " "checksum offload is unsafe"
out=$(bash "$SCRIPT" patched h "$T/noiovec" 2>&1) && rc=0 || rc=$?
[ "$rc" != 0 ] && [ "$(sha "$CUR")" = "$NEW" ] && echo "$out" | grep -q "missing patch marker 'io_uring transfer moved '" \
  && pass "a build without patch 0016 (lost direct-I/O writes) is refused before any host is touched" || fail "iovec marker gate" "rc=$rc $out"

mkbin "$T/v51" v51.1.0 "${ALL[@]}"
out=$(bash "$SCRIPT" patched h "$T/v51" 2>&1) && rc=0 || rc=$?
[ "$rc" != 0 ] && [ "$(sha "$CUR")" = "$NEW" ] && echo "$out" | grep -q "not v52" \
  && pass "a binary that is not v52 is refused on the host, current untouched" || fail "version gate" "rc=$rc $out"

mkbin "$T/new2" v52.0.0 "${ALL[@]}" "build 2"
out=$(CORRUPT=1 bash "$SCRIPT" patched h "$T/new2" 2>&1) && rc=0 || rc=$?
[ "$rc" != 0 ] && [ "$(sha "$CUR")" = "$NEW" ] && echo "$out" | grep -q "sha mismatch after transfer" \
  && pass "a torn transfer is refused, current untouched" || fail "sha gate" "rc=$rc $out"
ls "$ROOT/tmp" | grep -q . && fail "staging after refusal" "a refused binary was left in /tmp" || pass "a refused binary is removed"

out=$(bash "$SCRIPT" prev h 2>&1) || true
[ "$(sha "$CUR")" = "$OLD" ] && [ "$(sha "$CUR.rolledback")" = "$NEW" ] \
  && pass "prev rolls back to the replaced binary; the patched one is kept as .rolledback" || fail "prev" "$out"
[ "$(cat "$CUR.caps" 2>/dev/null)" = "cap_net_admin=ep" ] && pass "rollback keeps the capabilities" || fail "rollback caps" "$(cat "$CUR.caps" 2>/dev/null)"

out=$(bash "$SCRIPT" verify h 2>&1) || true
echo "$out" | grep -q "cloud-hypervisor v52.0.0 sha=${OLD:0:12}" && pass "verify reports version and sha" || fail "verify" "$out"

# 2026-12-25: lane-roll's bench cache held CH as 0644; scp kept the mode, the staged copy could not run its
# own --version, and every pre-prod gate's roll was refused as "Permission denied is not v52".
mkbin "$T/new644" v52.0.0 "${ALL[@]}" "build 3"
chmod 0644 "$T/new644"
N644=$(sha "$T/new644")
out=$(bash "$SCRIPT" patched h "$T/new644" 2>&1) && rc=0 || rc=$?
[ "$rc" = 0 ] && [ "$(sha "$CUR")" = "$N644" ] && [ -x "$CUR" ] && echo "$out" | grep -q "installed: .*cloud-hypervisor v52.0.0" \
  && pass "a 0644 binary is version-checked and installed executable" || fail "0644 staged binary" "rc=$rc $out"
ls "$ROOT/tmp" | grep -q . && fail "staging after 0644 install" "a staged binary was left in /tmp" || pass "the 0644 staged copy is removed"

exit $FAILED
