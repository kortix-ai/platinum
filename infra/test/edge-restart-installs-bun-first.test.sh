#!/usr/bin/env bash
# Every path that (re)starts platinum-edge-proxy must install the Bun the synced
# edge source requires first. A host roll that syncs new source and then exits
# at a gate, followed by a plain restart, would otherwise start the new edge on
# the old runtime.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
INFRA="$HERE/.."
FAILED=0
pass() { echo "  ok   $1"; }
fail() { echo "  FAIL $1"; echo "     $2"; FAILED=1; }

first_line() { grep -n -m1 -e "$2" "$1" | cut -d: -f1; }

echo "── edge restarts install Bun first"

dh="$INFRA/deploy-hosts.sh"
install_at="$(first_line "$dh" 'install-host-bun.sh')"
sync_at="$(first_line "$dh" '/tmp/pt-staging/ /opt/platinum/')"
restart_at="$(first_line "$dh" 'systemctl restart platinum-edge-proxy')"
if [ -n "$install_at" ] && [ -n "$sync_at" ] && [ "$install_at" -lt "$sync_at" ]; then
  pass "deploy-hosts.sh installs Bun before syncing source into /opt/platinum"
else
  fail "deploy-hosts.sh order" "install-host-bun.sh (line ${install_at:-none}) must precede the /opt/platinum sync (line ${sync_at:-none})"
fi
gate_between="$(sed -n "${install_at:-1},${sync_at:-1}p" "$dh" | grep -c 'exit [0-9]' || true)"
if [ "$gate_between" -eq 0 ]; then
  pass "no gate exits between the Bun install and the source sync"
else
  fail "deploy-hosts.sh gates" "found $gate_between exit(s) between the install and the sync"
fi
if [ "$(grep -c 'install-host-bun.sh' "$dh")" -eq 1 ] && [ "$install_at" -lt "$restart_at" ]; then
  pass "deploy-hosts.sh installs Bun once, before the edge restart"
else
  fail "deploy-hosts.sh single install" "expected exactly one install-host-bun.sh call, before the restart"
fi

# Every other script that restarts the edge on synced source.
for script in "$INFRA/restart-edge-proxy.sh" "$INFRA/scripts/host-install.sh"; do
  name="${script#"$INFRA/"}"
  i="$(first_line "$script" 'install-host-bun.sh')"
  r="$(first_line "$script" 'systemctl restart platinum-edge-proxy')"
  if [ -n "$i" ] && [ -n "$r" ] && [ "$i" -lt "$r" ]; then
    pass "$name installs Bun before restarting the edge"
  else
    fail "$name order" "install-host-bun.sh (line ${i:-none}) must precede the restart (line ${r:-none})"
  fi
done

# Discovery: a new restart site must be reviewed and added above. edge-env-sync.sh
# restarts at boot on unchanged source (no sync); the edge's runtime check warns
# rather than refuses, so it does not install (no network download at boot).
known="deploy-hosts.sh restart-edge-proxy.sh scripts/host-install.sh scripts/edge-env-sync.sh"
while IFS= read -r file; do
  rel="${file#"$INFRA/"}"
  case " $known " in
    *" $rel "*) ;;
    *) fail "unreviewed edge restart" "$rel restarts platinum-edge-proxy; install Bun first and list it here" ;;
  esac
done < <(grep -rl --include='*.sh' 'systemctl restart platinum-edge-proxy' "$INFRA" | grep -v '/test/')

grep -q "onUnsupported: 'warn'" "$INFRA/../apps/edge/src/server.ts" \
  && pass "the edge warns (does not refuse) below the Bun floor" \
  || fail "edge runtime check" "apps/edge/src/server.ts must call assertSupportedBunRuntime with onUnsupported: 'warn'"

exit $FAILED
