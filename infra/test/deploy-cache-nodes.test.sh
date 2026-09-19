#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEPLOY="$ROOT/infra/deploy-cache-nodes.sh"

bash -n "$DEPLOY"
grep -Fq 'PT_CACHE_NODE_FLEET' "$DEPLOY"
grep -Fq 'platinum-cache-agent-alert.service' "$DEPLOY"
grep -Fq 'MemoryMax --value' "$DEPLOY"
grep -Fq 'http://127.0.0.1:9092/readyz' "$DEPLOY"
grep -Fq 'cache-node-api-key' "$DEPLOY"
grep -Fq 'sha256sum /usr/local/bin/platinum-cache-agent' "$DEPLOY"
if grep -Eq 'bootstrap-token|token-stdin|token-file' "$DEPLOY"; then
  echo 'cache upgrade path attempts enrollment or token handling' >&2
  exit 1
fi

# The old readiness wait was `seq 1 300`, a wall-clock guess about how long a
# cold index scan takes on a cache whose size is exactly what the guess cannot
# know. It must not come back.
if grep -Eq 'for _ in \$\(seq 1 [0-9]+\); do' "$DEPLOY"; then
  echo 'readiness wait is back on a wall-clock loop; it must wait on scan progress' >&2
  exit 1
fi
grep -Fq 'http://127.0.0.1:9092/startupz' "$DEPLOY"

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT

# ---------------------------------------------------------------------------
# The readiness wait, extracted verbatim from the remote heredoc and driven
# against a stubbed agent. Only the two durations are rewritten, so the test
# runs in seconds while the logic under test — what counts as progress, what
# counts as stuck, what happens when /startupz answers garbage — is the code
# that ships.
# ---------------------------------------------------------------------------
extract_wait() {
  sed -n '/# --- readiness wait: begin/,/# --- readiness wait: end/p' "$DEPLOY" \
    | sed -e 's/^stall_seconds=120$/stall_seconds=3/' \
          -e 's/^  sleep 2$/  sleep 0.2/' \
          -e 's/+ 1800 ))/+ 60 ))/'
}

# $1 = scenario name understood by the stub curl below.
run_wait() {
  local scenario="$1" bin="$WORK/bin-$1" out rc
  rm -rf "$bin"; mkdir -p "$bin"
  cat > "$bin/curl" <<STUB
#!/usr/bin/env bash
# Args end with the URL. The scenario decides what the agent is doing.
url="\${@: -1}"
state_file="$WORK/state-$scenario"
n=\$(( \$(cat "\$state_file" 2>/dev/null || echo 0) + 1 ))
printf '%s' "\$n" > "\$state_file"
case "$scenario:\$url" in
  scanning:*readyz)  [ "\$n" -lt 24 ] && exit 22 ;;
  stalled:*readyz)   exit 22 ;;
  garbage:*readyz)   exit 22 ;;
  unreachable:*)     exit 7 ;;
esac
case "$scenario:\$url" in
  *:*readyz)   exit 0 ;;
  # Files keep being counted: still working, however long it takes.
  scanning:*startupz) printf '{"Phase":"scan","FilesSeen":%d,"Complete":false}' "\$n" ; exit 0 ;;
  # Counted 4096 once and never moved again.
  stalled:*startupz)  printf '{"Phase":"scan","FilesSeen":4096,"Complete":false}' ; exit 0 ;;
  # A body that parses as nothing at all must fail CLOSED.
  garbage:*startupz)  printf '<html>502 Bad Gateway</html>' ; exit 0 ;;
esac
exit 0
STUB
  cat > "$bin/systemctl" <<'STUB'
#!/usr/bin/env bash
case "${1:-}" in is-active) echo activating ;; *) : ;; esac
exit 0
STUB
  chmod +x "$bin/curl" "$bin/systemctl"
  extract_wait > "$bin/wait.sh"
  set +e
  out="$(PATH="$bin:$PATH" bash "$bin/wait.sh" 2>&1)"; rc=$?
  set -e
  printf '%s\n' "$out"
  return $rc
}

# A node still counting files is waited on, well past where the old 300-second
# guess would have abandoned it.
if ! run_wait scanning >/dev/null; then
  echo 'a node making index-scan progress was abandoned' >&2
  exit 1
fi

# A node whose scan stopped moving fails fast, and says which number stopped.
if out="$(run_wait stalled)"; then
  echo 'a stalled index scan was reported ready' >&2
  exit 1
fi
case "$out" in
  *"no index-scan progress"*4096*) ;;
  *) echo "stalled node did not name the stall: $out" >&2; exit 1 ;;
esac

# An unparseable /startupz is no progress, so the wait ends rather than
# hanging to the ceiling on a body it cannot read.
if out="$(run_wait garbage)"; then
  echo 'a malformed /startupz was treated as readiness' >&2
  exit 1
fi
case "$out" in
  *"no index-scan progress"*) ;;
  *) echo "malformed /startupz did not fail closed: $out" >&2; exit 1 ;;
esac

# ---------------------------------------------------------------------------
# The fleet loop. One node that fails must not silently skip every node after
# it, and the run must still end non-zero with a summary naming the failure.
# ---------------------------------------------------------------------------
FLEETBIN="$WORK/fleetbin"
mkdir -p "$FLEETBIN"
cat > "$FLEETBIN/ssh" <<STUB
#!/usr/bin/env bash
for a in "\$@"; do
  case "\$a" in
    node-bad) echo "node-bad" >> "$WORK/attempted"; exit 255 ;;
    node-one|node-two) echo "\$a" >> "$WORK/attempted"; cat >/dev/null; exit 0 ;;
  esac
done
exit 0
STUB
cat > "$FLEETBIN/rsync" <<'STUB'
#!/usr/bin/env bash
exit 0
STUB
cat > "$FLEETBIN/file" <<'STUB'
#!/usr/bin/env bash
echo "$1: ELF 64-bit LSB executable, x86-64"
STUB
chmod +x "$FLEETBIN/ssh" "$FLEETBIN/rsync" "$FLEETBIN/file"

STAGE="$WORK/stage"
mkdir -p "$STAGE/dist"
printf 'not-a-real-binary\n' > "$STAGE/dist/cache-agent"
chmod +x "$STAGE/dist/cache-agent"

# deploy-cache-nodes.sh cds to its own repo root, so run a copy from a throwaway
# tree that carries only the files it touches.
mkdir -p "$STAGE/infra/systemd" "$STAGE/infra/scripts"
cp "$DEPLOY" "$STAGE/infra/deploy-cache-nodes.sh"
for f in infra/systemd/platinum-cache-agent.service infra/systemd/platinum-cache-agent-alert.service infra/scripts/onfailure-alert.sh; do
  [ -f "$ROOT/$f" ] && cp "$ROOT/$f" "$STAGE/$f"
done
( cd "$STAGE" && git init -q . && git add -A >/dev/null 2>&1 && \
  git -c user.email=t@t -c user.name=t commit -qm init >/dev/null 2>&1 )

set +e
FLEET_OUT="$(cd "$STAGE" && PATH="$FLEETBIN:$PATH" PT_ALLOW_STALE_DIST=1 \
  bash infra/deploy-cache-nodes.sh node-one node-bad node-two 2>&1)"
FLEET_RC=$?
set -e

if [ "$FLEET_RC" -eq 0 ]; then
  echo "a failed node produced a zero exit: $FLEET_OUT" >&2
  exit 1
fi
for n in node-one node-bad node-two; do
  if ! grep -Fq "$n" "$WORK/attempted"; then
    echo "$n was skipped after an earlier node failed:" >&2
    cat "$WORK/attempted" >&2
    echo "$FLEET_OUT" >&2
    exit 1
  fi
done
case "$FLEET_OUT" in
  *"1 of 3 node(s) failed"*node-bad*) ;;
  *) echo "the run did not summarise its failures: $FLEET_OUT" >&2; exit 1 ;;
esac

printf 'deploy-cache-nodes: pass\n'

# The memory envelope was written once at install time and never revisited, so a
# node kept an 8.34 GB ceiling on a 125 GB box forever. The deploy must refresh
# it, and must do so from the installer's own derivation rather than a second
# copy of the arithmetic that can drift away from it.
grep -Fq 'infra/scripts/install-cache-node.sh' "$DEPLOY"
grep -Fq 'derive_memory_limits' "$DEPLOY"
grep -Fq 'MemoryHigh=$PROCESS_MEMORY_HIGH_BYTES' "$DEPLOY"
grep -Fq 'MemoryMax=$PROCESS_MEMORY_MAX_BYTES' "$DEPLOY"
if grep -Eq 'PROCESS_MEMORY_(MAX|HIGH)_BYTES=\$\(\(' "$DEPLOY"; then
  echo 'deploy computes the memory envelope itself; it must source the installer derivation' >&2
  exit 1
fi
