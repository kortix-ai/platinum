#!/usr/bin/env bash
# THE INSTALLER RESTARTS THE AGENT ONCE PER DEPLOY, NOT TWICE.
# The ADMIN_TOKEN swap block is extracted from host-install.sh verbatim and run
# with `systemctl`/`sleep` stubbed, against a temp host.env.
set -u
cd "$(dirname "$0")/.."
PASS=0; FAIL=0; pass() { echo "  PASS $1"; PASS=$((PASS+1)); }; fail() { echo "  FAIL $1"; FAIL=$((FAIL+1)); }
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
# The block: from the guard's `if` to its `fi`.
awk '/^if \[ -n "\$\{PT_ADMIN_TOKEN:-\}" \] && \[ "\$PT_ADMIN_TOKEN" != "\$PT_BOOTSTRAP_TOKEN" \]/{p=1} p{print} p&&/^fi$/{exit}' scripts/host-install.sh > "$W/block.sh"
[ -s "$W/block.sh" ] && pass "the ADMIN_TOKEN swap block exists in host-install.sh ($(wc -l < "$W/block.sh") lines)" || { fail "block not found"; exit 1; }
sed -i.bak "s|/etc/platinum/host.env|$W/host.env|g" "$W/block.sh"
mkdir -p "$W/bin"; printf '#!/bin/sh\necho "$*" >> %s/systemctl.log\n' "$W" > "$W/bin/systemctl"; printf '#!/bin/sh\nexit 0\n' > "$W/bin/sleep"; chmod +x "$W/bin/systemctl" "$W/bin/sleep"
# The installer runs on GNU sed (`sed -i "expr" file`); on macOS that form is a
# usage error, so give the block a GNU-compatible `sed -i` when there is none.
cat > "$W/bin/sed" <<'EOS'
#!/bin/sh
if [ "$1" = "-i" ]; then shift; expr="$1"; shift; exec perl -pi -e "$expr" "$@"; fi
exec /usr/bin/sed "$@"
EOS
chmod +x "$W/bin/sed"
run() { : > "$W/systemctl.log"; PATH="$W/bin:$PATH" PT_ADMIN_TOKEN="$1" PT_BOOTSTRAP_TOKEN=boot bash "$W/block.sh"; }
# 1) the file already carries the token (every redeploy): NO restart
printf 'ADMIN_TOKEN=tok_live\nOTHER=1\n' > "$W/host.env"; run tok_live
[ ! -s "$W/systemctl.log" ] && pass "host.env already holds ADMIN_TOKEN → no second restart" || fail "restarted although the token was already in place: $(cat "$W/systemctl.log")"
# 2) the file carries the bootstrap token (first install): swap + one restart
printf 'ADMIN_TOKEN=boot\nOTHER=1\n' > "$W/host.env"; run tok_live
grep -qx "ADMIN_TOKEN=tok_live" "$W/host.env" && pass "a bootstrap-token file is rewritten with the live token" || fail "host.env not rewritten: $(cat "$W/host.env")"
[ "$(grep -c 'restart platinum-host-agent' "$W/systemctl.log")" = "1" ] && pass "…and the agent is restarted exactly once for it" || fail "restarts: $(cat "$W/systemctl.log")"
# 3) no PT_ADMIN_TOKEN at all: nothing happens
printf 'ADMIN_TOKEN=boot\n' > "$W/host.env"; : > "$W/systemctl.log"; PATH="$W/bin:$PATH" PT_ADMIN_TOKEN= PT_BOOTSTRAP_TOKEN=boot bash "$W/block.sh"
[ ! -s "$W/systemctl.log" ] && grep -qx "ADMIN_TOKEN=boot" "$W/host.env" && pass "without PT_ADMIN_TOKEN the block is inert" || fail "block acted without a token"
echo; echo "  host-install second restart: $PASS passed, $FAIL failed"; [ "$FAIL" -eq 0 ]
