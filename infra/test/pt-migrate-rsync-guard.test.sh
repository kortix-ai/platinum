#!/usr/bin/env bash
# infra/pt-migrate-rsync-guard.sh + infra/scripts/apply-migrate-rsync-guard.sh
#
# The fleet host↔host migration key's forced command must permit ONLY the two
# invocations the real migration path emits (the `rsync --version` probe and a
# receiver-side `rsync --server … . <dest-under-data-root>` push) and refuse
# everything else — so a leaked shared key can move sandbox bytes but can no
# longer read or write arbitrary root files on a peer.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)        # infra/
GUARD="$HERE/pt-migrate-rsync-guard.sh"
APPLY="$HERE/scripts/apply-migrate-rsync-guard.sh"
ROOTDIR=/var/platinum/data/vms
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
PASS=0; FAIL=0
pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }

# A fake `rsync` so the guard's final exec records argv instead of transferring.
mkdir -p "$T/bin"
cat > "$T/bin/rsync" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$@" > "$T/rsync.args"
exit 0
EOF
chmod +x "$T/bin/rsync"

# run_guard "<SSH_ORIGINAL_COMMAND>" -> sets RC and leaves argv in $T/rsync.args
run_guard() {
  rm -f "$T/rsync.args"
  SSH_ORIGINAL_COMMAND="$1" PATH="$T/bin:$PATH" bash "$GUARD" "$ROOTDIR" >/dev/null 2>&1
  RC=$?
}
accept() { run_guard "$1"; [ "$RC" -eq 0 ] && pass "accepts: $2" || fail "REFUSED (rc=$RC) but should accept: $1"; }
reject() { run_guard "$1"; [ "$RC" -ne 0 ] && pass "rejects: $2" || fail "ACCEPTED but should refuse: $1"; }

echo "== guard: the two real migration invocations are accepted =="
# The exact probe host-agent sshProbeArgs() emits.
accept "rsync --version" "the liveness probe (rsync --version)"
# The exact receiver-side server argv for `rsync -a … peer:/var/platinum/data/vms/`
# on GNU rsync 3.x (the fleet runs this) …
accept "rsync --server -logDtpre.iLsfxCIvu . /var/platinum/data/vms/" "GNU rsync -a server push into the data root"
# … and the openrsync form (captured from the real sender argv on another libc).
accept "rsync --server -g -l -o -p -D -r -t --dirs . /var/platinum/data/vms/" "openrsync -a server push into the data root"
# A real per-sandbox subdir under the root is still inside the tree.
accept "rsync --server -logDtpre.iLsfxCIvu . /var/platinum/data/vms/sbx_abc/" "push into a sandbox subdir of the data root"
# Future-proofing: extra harmless flags the sender might add (numeric-ids etc.).
accept "rsync --server --numeric-ids -logDtpre.iLsfxCIvu . /var/platinum/data/vms/" "harmless extra server flags are allowed"

# Prove exec got the exact argv (not something rewritten).
run_guard "rsync --server -logDtpre.iLsfxCIvu . /var/platinum/data/vms/"
[ "$(tr '\n' ' ' < "$T/rsync.args")" = "--server -logDtpre.iLsfxCIvu . /var/platinum/data/vms/ " ] \
  && pass "exec receives the validated argv verbatim" || fail "argv mutated: $(cat "$T/rsync.args")"

echo "== guard: the attack argv the old 'first token = rsync' check allowed are refused =="
reject "rsync --server --sender -logDtpre.iLsfxCIvu . /etc/shadow" "--sender (arbitrary root-file READ)"
reject "rsync --server --sender -logDtpre.iLsfxCIvu . /var/platinum/data/vms/" "--sender even into the data root (this key may only receive)"
reject "rsync --server -logDtpre.iLsfxCIvu . /etc/cron.d/" "a write into /etc (out of tree)"
reject "rsync --server -logDtpre.iLsfxCIvu . /var/platinum/data/vms/../../../etc" ".. escape out of the data root"
reject "rsync --server -logDtpre.iLsfxCIvu . /root/.ssh/" "a write into /root/.ssh (out of tree)"
reject "rsync --rsh=/bin/sh --server -a . /var/platinum/data/vms/" "--rsh remote-shell smuggling"
reject "rsync --server -e/bin/sh.0 . /var/platinum/data/vms/" "a -e remote-shell fused into the flag bundle"
reject "rsync --server --daemon . /var/platinum/data/vms/" "--daemon mode"
reject "rsync --server --log-file=/etc/x -logDtpre.iLsfxCIvu . /var/platinum/data/vms/" "a path smuggled through --log-file="
reject "rsync --server -logDtpre.iLsfxCIvu . /var/platinum/data/vms/ . /etc/" "a second destination path"
reject "rsync --version; rm -rf /" "a command tail after the probe"
reject "true" "a non-rsync command (the 2026-09-15 probe bug used \`true\`)"
reject "scp -f /etc/shadow" "scp"
reject "rsync" "rsync with no server/version subcommand"
reject "rsync-evil --server . /var/platinum/data/vms/" "a program whose name merely starts with rsync"
reject "" "an empty/interactive command"

echo "== guard: options that turn a push into a peer-root write or a wipe are refused =="
reject "rsync --server -logDtprKe.iLsfxCIvu . /var/platinum/data/vms/" "-K (--keep-dirlinks) inside the flag bundle"
reject "rsync --server -K -logDtpre.iLsfxCIvu . /var/platinum/data/vms/" "a separate -K"
reject "rsync --server --keep-dirlinks -logDtpre.iLsfxCIvu . /var/platinum/data/vms/" "--keep-dirlinks"
reject "rsync --server --delete -logDtpre.iLsfxCIvu . /var/platinum/data/vms/" "--delete (a push from an empty tree wipes the data root)"
reject "rsync --server --delete-after -logDtpre.iLsfxCIvu . /var/platinum/data/vms/" "--delete-after"
reject "rsync --server --del -logDtpre.iLsfxCIvu . /var/platinum/data/vms/" "--del"

echo "== end to end with the real rsync: the dirlink escape and the --delete wipe stay contained =="
# The "peer" is local: a fake ssh hands the remote command to the guard exactly
# as sshd's forced command does, and the guard execs the real rsync receiver.
REAL_RSYNC=$(PATH=/usr/bin:/bin:/usr/local/bin command -v rsync 2>/dev/null || true)
if [ -n "$REAL_RSYNC" ] && "$REAL_RSYNC" --version 2>/dev/null | grep -q 'rsync  version 3'; then
  E="$T/e2e"; mkdir -p "$E/peer/vms" "$E/peer/outside"
  cat > "$E/fakessh" <<EOS
#!/bin/sh
shift
SSH_ORIGINAL_COMMAND="\$*" PATH=/usr/bin:/bin:/usr/local/bin exec sh "$GUARD" "$E/peer/vms"
EOS
  chmod +x "$E/fakessh"
  push() { "$REAL_RSYNC" "$@" >/dev/null 2>&1; }
  # The real migration push still lands.
  mkdir -p "$E/ok/sbx_ok/snap"; echo disk > "$E/ok/sbx_ok/rootfs.img"; ln -s ../rootfs.img "$E/ok/sbx_ok/snap/link"
  push -a -e "$E/fakessh" "$E/ok/sbx_ok" "peer:$E/peer/vms/"
  [ -f "$E/peer/vms/sbx_ok/rootfs.img" ] && [ -L "$E/peer/vms/sbx_ok/snap/link" ] \
    && pass "a real -a push (with a relative symlink) still lands" || fail "the real -a push no longer lands"
  # Push 1 plants a symlink out of the root; push 2 sends a real dir of that name with -K.
  mkdir -p "$E/a/sbx_evil"; ln -s "$E/peer/outside" "$E/a/sbx_evil/link"
  push -a -e "$E/fakessh" "$E/a/sbx_evil" "peer:$E/peer/vms/"
  mkdir -p "$E/b/sbx_evil/link"; echo owned > "$E/b/sbx_evil/link/cron-job"
  push -a -K -e "$E/fakessh" "$E/b/sbx_evil" "peer:$E/peer/vms/"
  [ ! -e "$E/peer/outside/cron-job" ] && pass "the two-push --keep-dirlinks escape writes nothing outside the root" \
    || fail "ESCAPE: -K push wrote $E/peer/outside/cron-job"
  # A --delete push from an empty tree must not remove another sandbox.
  mkdir -p "$E/empty"
  push -a --delete -e "$E/fakessh" "$E/empty/" "peer:$E/peer/vms/"
  [ -f "$E/peer/vms/sbx_ok/rootfs.img" ] && pass "a --delete push leaves the other sandboxes alone" \
    || fail "WIPE: a --delete push removed sbx_ok"
else
  echo "  SKIP: no GNU rsync 3 on this machine (CI and the fleet run it)"
fi

echo "== RED check: the ORIGINAL forced command accepted these very attacks =="
# Reproduce the old authorized_keys forced command verbatim and show it execs an
# out-of-tree write that the guard refuses. Proves the guard closes a real gap.
old_forced() {
  SSH_ORIGINAL_COMMAND="$1" PATH="$T/bin:$PATH" sh -c \
    'if [ "${SSH_ORIGINAL_COMMAND%% *}" = rsync ]; then exec $SSH_ORIGINAL_COMMAND; else echo "pt-host-migrate: rsync only"; exit 1; fi' \
    >/dev/null 2>&1
}
old_forced "rsync --server --sender -a . /etc/shadow"
[ $? -eq 0 ] && pass "old forced command DID exec \`rsync … . /etc/shadow\` (the gap)" || fail "old forced command unexpectedly refused — RED case not reproduced"

echo "== apply-migrate-rsync-guard.sh: install + refresh =="
GDST="$T/sbin/pt-migrate-rsync-guard"
run_apply() { PT_MIGRATE_GUARD_SRC="$GUARD" PT_MIGRATE_GUARD_DST="$GDST" PT_MIGRATE_AUTHKEYS="$1" PT_MIGRATE_DATA_ROOT=/var/platinum/data bash "$APPLY" "${2-}" ; }

# (1) Fresh install with a pubkey, preserving an unrelated key already present.
AK1="$T/ak1"; printf 'ssh-ed25519 AAAApreexisting ubuntu-login-stub\n' > "$AK1"
run_apply "$AK1" "ssh-ed25519 AAAAMIGKEYABC pt-host-migrate" >/dev/null 2>&1
[ -x "$GDST" ] && pass "the guard binary is installed, executable" || fail "guard not installed at $GDST"
grep -qF 'command="'"$GDST"' /var/platinum/data/vms",restrict ssh-ed25519 AAAAMIGKEYABC pt-host-migrate' "$AK1" \
  && pass "fresh install writes the confined forced command with the given key" || fail "forced command line wrong: $(grep pt-host-migrate "$AK1")"
grep -qF 'ssh-ed25519 AAAApreexisting ubuntu-login-stub' "$AK1" && pass "an unrelated authorized_keys entry is preserved" || fail "clobbered an unrelated key"
[ "$(grep -c 'pt-host-migrate' "$AK1")" = "1" ] && pass "exactly one pt-host-migrate line" || fail "duplicate pt-host-migrate lines"
run_apply "$AK1" "ssh-ed25519 AAAAMIGKEYABC pt-host-migrate" >/dev/null 2>&1
[ "$(grep -c 'pt-host-migrate' "$AK1")" = "1" ] && pass "install is idempotent (no duplicate on a second run)" || fail "second run duplicated the line"

# (2) REFRESH an OLD-STYLE line (the vulnerable forced command) with no pubkey arg:
#     reuse its key, swap to the guard. This is the roll path for the live fleet.
AK2="$T/ak2"
{
  printf 'ssh-ed25519 AAAAothadmin cp-deploy\n'
  printf 'command="if [ \\"${SSH_ORIGINAL_COMMAND%%%% *}\\" = rsync ]; then exec $SSH_ORIGINAL_COMMAND; else echo x; exit 1; fi",restrict ssh-ed25519 AAAAEXISTINGMIG pt-host-migrate\n'
} > "$AK2"
run_apply "$AK2" >/dev/null 2>&1
grep -qF 'command="'"$GDST"' /var/platinum/data/vms",restrict ssh-ed25519 AAAAEXISTINGMIG pt-host-migrate' "$AK2" \
  && pass "refresh rewrites the old forced command, reusing the host's existing key" || fail "refresh wrong: $(grep pt-host-migrate "$AK2")"
! grep -qF 'SSH_ORIGINAL_COMMAND' "$AK2" && pass "the vulnerable 'first token = rsync' forced command is gone after refresh" || fail "old forced command still present"
grep -qF 'ssh-ed25519 AAAAothadmin cp-deploy' "$AK2" && pass "refresh preserves other keys" || fail "refresh clobbered cp-deploy key"

# (3) Single-box host: no pt-host-migrate line, refresh is a safe no-op on the file.
AK3="$T/ak3"; printf 'ssh-ed25519 AAAAonlystub ubuntu\n' > "$AK3"; cp "$AK3" "$T/ak3.before"
run_apply "$AK3" >/dev/null 2>&1; RC=$?
[ "$RC" -eq 0 ] && cmp -s "$AK3" "$T/ak3.before" && pass "refresh on a host with no migration key leaves authorized_keys untouched" || fail "refresh touched a no-migration-key host (rc=$RC)"
[ -x "$GDST" ] && pass "the guard binary is still installed on a single-box host" || fail "guard missing after single-box refresh"

echo "== the confinement root follows host.env's DATA_ROOT when the host customizes it =="
AK5="$T/ak5"; : > "$AK5"
printf 'DATA_ROOT=/mnt/bigdisk/platinum\nOTHER=x\n' > "$T/host.env"
PT_MIGRATE_GUARD_SRC="$GUARD" PT_MIGRATE_GUARD_DST="$GDST" PT_MIGRATE_AUTHKEYS="$AK5" PT_MIGRATE_HOSTENV="$T/host.env" \
  bash "$APPLY" "ssh-ed25519 AAAAMIGKEYABC pt-host-migrate" >/dev/null 2>&1
grep -qF 'command="'"$GDST"' /mnt/bigdisk/platinum/vms",restrict' "$AK5" \
  && pass "a custom DATA_ROOT in host.env moves the guard's confinement root with it" || fail "custom data root ignored: $(grep pt-host-migrate "$AK5")"
# And the guard, pointed at that root, accepts a push there and refuses the default tree.
run_guard_at() { rm -f "$T/rsync.args"; SSH_ORIGINAL_COMMAND="$1" PATH="$T/bin:$PATH" bash "$GUARD" "$2" >/dev/null 2>&1; RC=$?; }
run_guard_at "rsync --server -logDtpre.iLsfxCIvu . /mnt/bigdisk/platinum/vms/" /mnt/bigdisk/platinum/vms
[ "$RC" -eq 0 ] && pass "guard accepts a push into the custom data root" || fail "guard refused the custom-root push (rc=$RC)"
run_guard_at "rsync --server -logDtpre.iLsfxCIvu . /var/platinum/data/vms/" /mnt/bigdisk/platinum/vms
[ "$RC" -ne 0 ] && pass "guard confined to the custom root refuses the default tree" || fail "guard accepted an out-of-(custom)-tree dest"

echo "== from= defense-in-depth (opt-in) is emitted when set =="
AK4="$T/ak4"; : > "$AK4"
PT_MIGRATE_GUARD_SRC="$GUARD" PT_MIGRATE_GUARD_DST="$GDST" PT_MIGRATE_AUTHKEYS="$AK4" PT_MIGRATE_FROM_CIDR="10.0.0.0/8" \
  bash "$APPLY" "ssh-ed25519 AAAAMIGKEYABC pt-host-migrate" >/dev/null 2>&1
grep -qE '^from="10\.0\.0\.0/8",command=' "$AK4" && pass "PT_MIGRATE_FROM_CIDR prepends a from= restriction" || fail "from= not emitted: $(cat "$AK4")"

echo "== deployment wiring: the fix reaches new hosts AND the live fleet =="
grep -qF 'apply-migrate-rsync-guard.sh' "$HERE/scripts/host-install.sh" && pass "host-install.sh wires the guard (fresh installs)" || fail "host-install.sh does not call apply-migrate-rsync-guard.sh"
grep -qF 'apply-migrate-rsync-guard.sh' "$HERE/deploy-hosts.sh" && pass "deploy-hosts.sh refreshes the guard on a roll (existing fleet)" || fail "deploy-hosts.sh does not refresh the guard — the fix never reaches rolled hosts"
grep -qF 'apply-migrate-rsync-guard.sh' "$HERE/../apps/api/src/server.ts" && pass "the one-command installer wires the guard" || fail "server.ts installer does not call apply-migrate-rsync-guard.sh"
# A change to these must actually trigger a host roll (deploy-hosts.yml path filter).
for f in 'infra/pt-migrate-rsync-guard.sh' 'infra/scripts/apply-migrate-rsync-guard.sh'; do
  grep -qF -- "'$f'" "$HERE/../.github/workflows/deploy-hosts.yml" && pass "deploy-hosts.yml path filter lists $f" || fail "deploy-hosts.yml does not list $f — a change to it won't roll"
done

printf '\n%s passed, %s failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
