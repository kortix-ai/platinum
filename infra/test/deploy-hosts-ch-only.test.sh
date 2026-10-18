#!/usr/bin/env bash
# deploy-hosts.yml ch_only=true replaces Cloud Hypervisor and nothing else: a
# CH security fix (CVE-2026-99999, patches/0006) must reach hosts whose
# host-agent roll is still behind its canary gate. Runs the workflow's own roll
# script with every host-side script stubbed, and records what it called.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
WF="$HERE/../../.github/workflows/deploy-hosts.yml"
FAILED=0
pass() { echo "  ok   $1"; }
fail() { echo "  FAIL $1"; echo "     $2"; FAILED=1; }

T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
# The roll step's `run: |` block, dedented (stdlib only: no YAML module needed).
python3 - "$WF" > "$T/roll.sh" <<'PY'
import sys
lines = open(sys.argv[1]).read().split("\n")
start = next(i for i, l in enumerate(lines) if l.strip() == "- name: Roll one host at a time and read back core health")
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

mkdir -p "$T/w/infra/scripts" "$T/home/.ssh"
for s in infra/deploy-ch.sh infra/deploy-hosts.sh infra/scripts/verify-control-plane-manifest.sh \
         infra/scripts/verify-host-agent-readback.sh; do
  printf '#!/usr/bin/env bash\necho "%s $*" >> "$CALLS"\n' "$s" > "$T/w/$s"
done
printf '#!/usr/bin/env bash\necho "{\\"target\\":\\"cp1\\",\\"origin\\":\\"https://cp.example\\"}"\n' > "$T/w/infra/scripts/resolve-host-cp.sh"
chmod +x "$T"/w/infra/*.sh "$T"/w/infra/scripts/*.sh

run_roll() { # CH_MODE CH_ONLY → exit code; calls in $T/calls
  : > "$T/calls"
  (cd "$T/w" && HOME="$T/home" CALLS="$T/calls" HOSTS_INPUT="h1 h2" CP_HOSTS="eu-west=cp1" \
    CP_KNOWN_HOSTS="" GITHUB_SHA=0123456789abcdef CH_MODE="$1" CH_ONLY="$2" bash "$T/roll.sh") >/dev/null 2>&1
}

echo "── ch_only=true ch=patched"
run_roll patched true && rc=0 || rc=$?
[ "$rc" = 0 ] && pass "the roll succeeds" || fail "exit" "rc=$rc; calls: $(tr '\n' ';' < "$T/calls")"
[ "$(grep -c '^infra/deploy-ch.sh patched' "$T/calls")" = 2 ] && pass "CH installed on both hosts" \
  || fail "install" "$(tr '\n' ';' < "$T/calls")"
[ "$(grep -c '^infra/deploy-ch.sh verify' "$T/calls")" = 2 ] && pass "CH verified on both hosts" \
  || fail "verify" "$(tr '\n' ';' < "$T/calls")"
grep -q '^infra/deploy-hosts.sh' "$T/calls" && fail "no agent roll" "deploy-hosts.sh ran under ch_only" \
  || pass "deploy-hosts.sh never runs: no source sync, no host-agent restart"
grep -q '^infra/scripts/verify-host-agent-readback.sh' "$T/calls" && fail "no agent readback" "the agent was expected at the new version" \
  || pass "no agent-version readback (the agent was not touched)"
grep -q '^infra/scripts/verify-control-plane-manifest.sh' "$T/calls" && pass "every mutation is still fenced on the control-plane manifest" \
  || fail "cp fence" "verify-control-plane-manifest.sh never ran"

echo "── ch_only=true ch=prev"
run_roll prev true && rc=0 || rc=$?
[ "$rc" = 0 ] && [ "$(grep -c '^infra/deploy-ch.sh prev' "$T/calls")" = 2 ] && ! grep -q '^infra/deploy-hosts.sh' "$T/calls" \
  && pass "a rollback is CH-only too" || fail "prev" "rc=$rc; $(tr '\n' ';' < "$T/calls")"

echo "── ch_only=true ch=none"
run_roll none true && rc=0 || rc=$?
[ "$rc" != 0 ] && [ ! -s "$T/calls" ] && pass "refused before touching any host" || fail "none" "rc=$rc; $(tr '\n' ';' < "$T/calls")"

echo "── ch_only=false ch=patched (the full roll is unchanged)"
run_roll patched false && rc=0 || rc=$?
[ "$rc" = 0 ] && [ "$(grep -c '^infra/deploy-hosts.sh' "$T/calls")" = 2 ] && [ "$(grep -c '^infra/scripts/verify-host-agent-readback.sh' "$T/calls")" = 2 ] \
  && pass "CH then the agent roll and readback on each host" || fail "full roll" "rc=$rc; $(tr '\n' ';' < "$T/calls")"

echo "── the host-binary build is skipped under ch_only"
grep -A1 "name: Build host binaries" "$WF" | grep -q "ch_only != 'true'" && pass "Build host binaries is skipped" \
  || fail "build skip" "Build host binaries has no ch_only condition"

exit $FAILED
