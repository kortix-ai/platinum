#!/usr/bin/env bash
# The control-plane compatibility gate that fences a host roll.
#
# The bug this suite exists to prevent: deploy-cp.yml and deploy-hosts.yml have
# independent `on.push.paths` filters, so a host-only commit rolls the hosts
# and never deploys the control plane. A gate demanding an exact SHA match then
# waits for a control-plane version that will never exist and aborts the roll
# after its full retry window — every host-only push to main went red that way.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
GATE="$ROOT/infra/scripts/verify-control-plane-manifest.sh"
DEPLOY_CP="$ROOT/.github/workflows/deploy-cp.yml"
DEPLOY_HOSTS="$ROOT/.github/workflows/deploy-hosts.yml"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# ssh stub: prints whatever the manifest file currently holds and records the
# call, so a test can assert fail-fast (1 call) vs waiting (N calls), and can
# flip the served version mid-window.
cat > "$TMP/ssh" <<'EOF'
#!/usr/bin/env bash
echo call >> "$CALLS"
printf '%s' "$(cat "$FAKE_MANIFEST_FILE")"
if [ -n "${FLIP_TO:-}" ] && [ "$(wc -l < "$CALLS" | tr -d ' ')" -ge "${FLIP_AFTER:-1}" ]; then
  printf '%s' "$FLIP_TO" > "$FAKE_MANIFEST_FILE"
fi
EOF
chmod +x "$TMP/ssh"

# ---- fixture history -------------------------------------------------------
# A -> B (control-plane change) -> C (host-only) -> D (host-only); E diverges
# from A. Mirrors the real shape: a protocol change followed by host-only fixes.
REPO="$TMP/repo"
git init -q "$REPO"
git -C "$REPO" config user.email t@t; git -C "$REPO" config user.name t
mkdir -p "$REPO/apps/api/src" "$REPO/hosts" "$REPO/infra"
seed() { printf '%s\n' "$2" > "$REPO/$1"; }
seed apps/api/src/x.ts 'v1'; seed hosts/agent.go 'v1'; seed infra/deploy-hosts.sh 'v1'
git -C "$REPO" add -A; git -C "$REPO" commit -qm A; A=$(git -C "$REPO" rev-parse --short=12 HEAD)
seed apps/api/src/x.ts 'v2'; git -C "$REPO" commit -qam B; B=$(git -C "$REPO" rev-parse --short=12 HEAD)
seed infra/deploy-hosts.sh 'v2'; git -C "$REPO" commit -qam C; C=$(git -C "$REPO" rev-parse --short=12 HEAD)
seed hosts/agent.go 'v2'; git -C "$REPO" commit -qam D; D=$(git -C "$REPO" rev-parse --short=12 HEAD)
git -C "$REPO" checkout -q -b side "$A"
seed hosts/agent.go 'side'; git -C "$REPO" commit -qam E; E=$(git -C "$REPO" rev-parse --short=12 HEAD)
git -C "$REPO" checkout -q -

# A deploy-cp.yml with the real structure, INCLUDING a comment interleaved in
# the paths list — deploy-cp.yml has one, and a parser that chokes on it would
# silently classify every delta as clean.
mkdir -p "$TMP/wf"
cat > "$TMP/wf/deploy-cp.yml" <<'EOF'
name: Deploy Control Plane
on:
  push:
    branches: [main, staging, prod]
    paths:
      - 'apps/api/**'
      - 'packages/**'
      # env.sh renders /etc/platinum.env during the deploy, so a change to it
      # is a change to the deploy.
      - 'infra/env.sh'
  workflow_dispatch:
jobs:
  deploy:
    runs-on: ubuntu-latest
EOF

manifest() { printf '{"status":"ok","version":"git:%s"}' "$1" > "$TMP/manifest.json"; }
run_gate() { # <candidate> [extra env assignments...]
  local cand="$1"; shift
  : > "$TMP/calls"
  env CALLS="$TMP/calls" FAKE_MANIFEST_FILE="$TMP/manifest.json" SSH_BIN="$TMP/ssh" \
    PT_GATE_REPO="$REPO" PT_DEPLOY_CP_WORKFLOW="$TMP/wf/deploy-cp.yml" PT_GATE_FETCH=0 \
    PT_MANIFEST_VERIFY_ATTEMPTS="${ATTEMPTS:-1}" PT_MANIFEST_VERIFY_SLEEP_SECONDS=0 \
    "$@" "$GATE" cp.example "git:$cand"
}
calls() { wc -l < "$TMP/calls" | tr -d ' '; }
fails() { if "$@" >"$TMP/out" 2>&1; then echo "expected failure: $*" >&2; exit 1; fi; }

# 1. Exact match still passes.
manifest "$D"; run_gate "$D" >/dev/null

# 2. THE REGRESSION. Control plane behind by a host-only delta (B -> D touches
#    only hosts/ and infra/deploy-hosts.sh). Must pass on the FIRST probe.
manifest "$B"; run_gate "$D" > "$TMP/out"
grep -Fq 'no control-plane-relevant change' "$TMP/out"
[ "$(calls)" = 1 ] || { echo 'host-only delta must pass without waiting' >&2; exit 1; }

# 3. Control plane AHEAD of the candidate — the documented "cp may lead" case.
manifest "$D"; run_gate "$B" > "$TMP/out"
grep -Fq 'control plane ahead' "$TMP/out"

# 4. Control plane behind on a REAL control-plane change (A -> B touches
#    apps/api/**): must refuse, name the file, and have WAITED (a matching
#    deploy-cp run was triggered by that same push and may still be running).
manifest "$A"; ATTEMPTS=2 fails run_gate "$B"
grep -Fq 'apps/api/src/x.ts' "$TMP/out"
grep -Fq 'run deploy-cp.yml' "$TMP/out"
grep -Fq 'unavailable:exact-candidate-not-serving' "$TMP/out"
[ "$(calls)" = 2 ] || { echo 'a protocol delta must retry, not fail fast' >&2; exit 1; }

# 5. ...and that wait converges when the control-plane deploy lands mid-window.
manifest "$A"
: > "$TMP/calls"
env CALLS="$TMP/calls" FAKE_MANIFEST_FILE="$TMP/manifest.json" SSH_BIN="$TMP/ssh" \
  FLIP_TO="$(printf '{"status":"ok","version":"git:%s"}' "$B")" FLIP_AFTER=1 \
  PT_GATE_REPO="$REPO" PT_DEPLOY_CP_WORKFLOW="$TMP/wf/deploy-cp.yml" PT_GATE_FETCH=0 \
  PT_MANIFEST_VERIFY_ATTEMPTS=3 PT_MANIFEST_VERIFY_SLEEP_SECONDS=0 \
  "$GATE" cp.example "git:$B" >/dev/null

# 6. A control plane serving a commit this clone has never seen cannot be
#    resolved by waiting — fail on the first probe.
manifest deadbeefdead; fails run_gate "$D"
grep -Fq 'control-plane-serving-unknown-commit' "$TMP/out"
[ "$(calls)" = 1 ] || { echo 'unknown commit must fail fast' >&2; exit 1; }

# 7. Divergent history is never compatible, and never converges.
manifest "$E"; fails run_gate "$D"
grep -Fq 'divergent-history' "$TMP/out"
[ "$(calls)" = 1 ] || { echo 'divergent history must fail fast' >&2; exit 1; }

# 8. The exact-pair escape hatch bypasses the compatibility logic entirely.
manifest "$B"; fails run_gate "$D" PT_MANIFEST_REQUIRE_EXACT=1
grep -Fq 'exact-required-version-mismatch' "$TMP/out"

# 9. A parser that matched nothing would wave every protocol change through,
#     so an unparseable trigger list must fail closed, not open.
printf 'name: x\non:\n  workflow_dispatch:\n' > "$TMP/wf/empty.yml"
manifest "$B"; fails run_gate "$D" PT_DEPLOY_CP_WORKFLOW="$TMP/wf/empty.yml"
grep -Fq 'deploy-cp-paths-unparsed' "$TMP/out"

# ---- the two workflows must stay consistent --------------------------------
# Parse the REAL deploy-cp.yml with the same extraction the gate uses.
real_cp_paths() {
  awk '
    /^[[:space:]]*#/ { next }
    /^  push:/       { in_push = 1; next }
    /^  [a-z_]+:/    { in_push = 0; in_paths = 0 }
    in_push && /^    paths:[[:space:]]*$/ { in_paths = 1; next }
    in_paths {
      if ($0 ~ /^      - /) { line = $0; sub(/^      - /, "", line); gsub(/^["'"'"']|["'"'"']$/, "", line); if (line != "") print line; next }
      if ($0 ~ /^[[:space:]]*$/) next
      in_paths = 0
    }' "$1"
}
got="$(real_cp_paths "$DEPLOY_CP")"
[ -n "$got" ] || { echo 'the gate cannot parse the real deploy-cp.yml trigger paths' >&2; exit 1; }
want='apps/api/**
packages/**
infra/deploy-bundle.sh
infra/cp-swap.sh
infra/cp-tree.sh
infra/caddy/**
infra/env.sh
infra/scripts/select-cp-targets.py
infra/scripts/cp-disk-maintenance.sh
infra/scripts/apply-hand-migrations.sh
infra/systemd/platinum-control-plane@.service
.github/workflows/deploy-cp.yml'
# Pinned deliberately: adding a control-plane trigger path changes which host
# rolls must wait for a control-plane deploy, so it should be a reviewed edit.
# infra/caddy/** (2026-09-04): the sandbox edge installer runs inside the CP
# deploy; it is not host protocol, and a host roll waiting on it is harmless.
# select-cp-targets.py scopes both deployments; waiting ensures the selected CP
# has completed the same rollout contract before any regional host mutation.
# cp-disk-maintenance.sh (2026-10-27): the deploy's root-disk preflight; not host
# protocol, and a host roll waiting on it is harmless.
# apply-hand-migrations.sh (2026-10-28): the deploy's hand-migration runner;
# schema, not host protocol, and a host roll waiting on it is harmless.
# cp-tree.sh (2026-11-06): the deploy's snapshot/restore of the control-plane
# tree around cp-swap; not host protocol, and a host roll waiting on it is harmless.
[ "$got" = "$want" ] || {
  echo 'deploy-cp.yml trigger paths changed — confirm the host gate should treat the new path as protocol-relevant, then update this list' >&2
  diff <(printf '%s\n' "$want") <(printf '%s\n' "$got") >&2 || true
  exit 1
}

# Any control-plane SOURCE file that also rolls hosts must redeploy the control
# plane too, or a host roll could carry it while the control plane stays stale.
while IFS= read -r hp; do
  case "$hp" in
    apps/api/*) grep -q '^apps/api/\*\*$' <<<"$got" || {
      echo "deploy-hosts.yml rolls on $hp but deploy-cp.yml would not redeploy" >&2; exit 1; } ;;
  esac
done < <(real_cp_paths /dev/null; awk '
  /^[[:space:]]*#/ { next }
  /^  push:/ { in_push = 1; next }
  /^  [a-z_]+:/ { in_push = 0; in_paths = 0 }
  in_push && /^    paths:[[:space:]]*$/ { in_paths = 1; next }
  in_paths {
    if ($0 ~ /^      - /) { line = $0; sub(/^      - /, "", line); gsub(/^["'"'"']|["'"'"']$/, "", line); if (line != "") print line; next }
    if ($0 ~ /^[[:space:]]*$/) next
    in_paths = 0
  }' "$DEPLOY_HOSTS")

# The gate only runs if a change to it rolls the hosts.
grep -Fq "infra/scripts/verify-control-plane-manifest.sh" "$DEPLOY_HOSTS"
# And it is still invoked with the candidate the workflow built.
grep -Fq 'verify-control-plane-manifest.sh "$cp_target" "git:${GITHUB_SHA:0:12}"' "$DEPLOY_HOSTS"

echo "verify-cp-compat-gate: all cases passed"
