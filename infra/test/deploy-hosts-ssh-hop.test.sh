#!/usr/bin/env bash
# deploy-hosts.yml reaches a host it cannot reach directly through the control
# plane. CI runners are guests on the fleet they roll, and a guest never reaches
# its own host's public address: prod 2026-10-30 run 41137132265 failed its
# preflight on 51.158.248.124 because the runner was a guest on it. Runs the
# workflow's own "Configure SSH to the hosts" script with ssh stubbed.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
WF="$HERE/../../.github/workflows/deploy-hosts.yml"
FAILED=0
pass() { echo "  ok   $1"; }
fail() { echo "  FAIL $1"; echo "     $2"; FAILED=1; }

T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
python3 - "$WF" > "$T/step.sh" <<'PY'
import sys
lines = open(sys.argv[1]).read().split("\n")
start = next(i for i, l in enumerate(lines) if l.strip() == "- name: Configure SSH to the hosts")
run = next(i for i in range(start, len(lines)) if lines[i].strip() == "run: |")
indent = None
out = []
for l in lines[run + 1:]:
    if l.strip() == "":
        out.append("")
        continue
    lead = len(l) - len(l.lstrip())
    if indent is None:
        indent = lead
    if lead < indent:
        break
    out.append(l[indent:])
print("\n".join(out))
PY

# Stubs. UNREACH: hosts that time out from the runner. DENY: hosts that refuse the key.
mkdir -p "$T/bin"
cat > "$T/bin/ssh" <<'SH'
#!/usr/bin/env bash
echo "ssh $*" >> "$CALLS"
jump=""; args=()
while [ $# -gt 0 ]; do
  case "$1" in
    -o) case "$2" in ProxyJump=*) jump="${2#ProxyJump=}" ;; esac; shift 2 ;;
    *) args+=("$1"); shift ;;
  esac
done
target="${args[0]}"
# ProxyJump also comes from ~/.ssh/config, exactly as for the real client.
[ -n "$jump" ] || jump=$(awk -v h="$target" '$1=="Host"{m=($2==h)} m && $1=="ProxyJump"{print $2}' "$HOME/.ssh/config")
if [ "${args[1]:-}" = ssh-keyscan ]; then  # the hop scanning for us
  echo "${args[${#args[@]}-1]} ssh-ed25519 AAAAhop"; exit 0
fi
if [ -z "$jump" ]; then
  case " $UNREACH " in *" $target "*) echo "ssh: connect to host $target port 22: Connection timed out" >&2; exit 255 ;; esac
fi
case " $DENY " in *" $target "*) echo "ubuntu@$target: Permission denied (publickey)." >&2; exit 255 ;; esac
exit 0
SH
cat > "$T/bin/ssh-keyscan" <<'SH'
#!/usr/bin/env bash
h="${!#}"
case " $UNREACH " in *" $h "*) exit 0 ;; esac
echo "$h ssh-ed25519 AAAAdirect"
SH
cat > "$T/bin/ssh-keygen" <<'SH'
#!/usr/bin/env bash
case "$*" in *-y*) echo "ssh-ed25519 AAAApub" ;; *-l*) echo "256 SHA256:fake ci (ED25519)" ;; esac
SH
printf '#!/usr/bin/env bash\nexit 0\n' > "$T/bin/sleep"
chmod +x "$T"/bin/*

run_step() { # HOSTS UNREACH DENY CP_HOSTS -> rc; output in $T/out
  rm -rf "$T/home"; mkdir -p "$T/home"; : > "$T/calls"; : > "$T/gh_out"
  (HOME="$T/home" PATH="$T/bin:$PATH" CALLS="$T/calls" GITHUB_OUTPUT="$T/gh_out" \
    EXPLICIT_HOSTS="$1" ENVIRONMENT_HOSTS="" DEPLOY_ENVIRONMENT=Production DEVELOPMENT_HOSTS_KNOWN_HOSTS="" \
    DEPLOY_KEY="fake-key" UNREACH="$2" DENY="$3" CP_HOSTS="$4" CP_KNOWN_HOSTS="10.9.9.9 ssh-ed25519 AAAAcp" \
    bash "$T/step.sh") > "$T/out" 2>&1
}
hop_for() { awk -v h="$1" '$1=="Host"{m=($2==h)} m && $1=="ProxyJump"{print $2}' "$T/home/.ssh/config"; }

echo "── the runner is a guest on one of the targets"
run_step "10.0.0.1 10.0.0.2" "10.0.0.2" "" "pt-cp=root@10.9.9.9 us-cp=root@10.8.8.8" && rc=0 || rc=$?
[ "$rc" = 0 ] && pass "the preflight succeeds" || fail "exit" "rc=$rc: $(tail -3 "$T/out")"
[ "$(hop_for 10.0.0.2)" = "root@10.9.9.9" ] && pass "the unreachable host is reached through the first CP" \
  || fail "hop" "$(cat "$T/home/.ssh/config")"
[ -z "$(hop_for 10.0.0.1)" ] && pass "a reachable host stays direct" || fail "direct" "$(cat "$T/home/.ssh/config")"
grep -q '^10.0.0.2 ssh-ed25519 AAAAhop' "$T/home/.ssh/known_hosts" && pass "its host key is pinned from the hop's scan" \
  || fail "pin" "$(cat "$T/home/.ssh/known_hosts")"
grep -q 'UserKnownHostsFile ~/.ssh/known_hosts ~/.ssh/known_hosts_cp' "$T/home/.ssh/config" \
  && grep -q '^10.9.9.9 ssh-ed25519 AAAAcp' "$T/home/.ssh/known_hosts_cp" \
  && pass "the hop itself is pinned from CP_KNOWN_HOSTS" || fail "cp pin" "$(cat "$T/home/.ssh/known_hosts_cp" 2>&1)"
grep -q 'reached through the control plane' "$T/out" && pass "the run says why" || fail "notice" "$(cat "$T/out")"

echo "── unreachable, and no control plane to hop through"
run_step "10.0.0.1 10.0.0.2" "10.0.0.2" "" "" && rc=0 || rc=$?
[ "$rc" = 1 ] && grep -q 'ubuntu@10.0.0.2 is unreachable over ssh after 4 tries' "$T/out" \
  && pass "fails as unreachable, as before" || fail "unreachable" "rc=$rc: $(tail -3 "$T/out")"

echo "── a host that refuses the deploy key"
run_step "10.0.0.1" "" "10.0.0.1" "pt-cp=root@10.9.9.9" && rc=0 || rc=$?
[ "$rc" = 1 ] && grep -q 'does not authorize the CI deploy key' "$T/out" && pass "fails on the key at once" \
  || fail "deny" "rc=$rc: $(tail -3 "$T/out")"
grep -q 'ProxyJump' "$T/calls" && fail "no hop for a refused key" "$(cat "$T/calls")" || pass "no hop is tried for a refused key"

echo "── unreachable directly, and the hop is refused the key"
run_step "10.0.0.2" "10.0.0.2" "10.0.0.2" "pt-cp=root@10.9.9.9" && rc=0 || rc=$?
[ "$rc" = 1 ] && grep -q 'does not authorize the CI deploy key' "$T/out" && pass "reported as the key, not a timeout" \
  || fail "hop deny" "rc=$rc: $(tail -3 "$T/out")"

echo "── a target that is not a plain address"
run_step '10.0.0.1;id' "" "" "pt-cp=root@10.9.9.9" && rc=0 || rc=$?
[ "$rc" = 1 ] && grep -q 'is not a plain address' "$T/out" && pass "refused before any ssh" \
  || fail "address" "rc=$rc: $(tail -3 "$T/out")"

exit $FAILED
