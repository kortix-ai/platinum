#!/usr/bin/env bash
# Verify that the active control-plane listener is compatible with the host
# candidate before any host is mutated.  Branch state and /etc/platinum.env are
# not deployment evidence; the active colour's root manifest is.
#
# WHY THIS IS NOT AN EXACT-SHA COMPARISON.  deploy-cp.yml and deploy-hosts.yml
# have independent `on.push.paths` filters, so a commit touching only host
# paths rolls the hosts and never deploys the control plane.  An exact-SHA gate
# then waits for a control-plane version that will never exist, burns its whole
# retry window and aborts before touching a host — 14 of the 60 commits before
# this one are host-only, so roughly one main push in four failed that way.
#
# The invariant that actually matters is the one in deploy-hosts.yml's header:
# the control plane may LEAD the hosts (it is kept backward-compatible across a
# deploy), but the hosts must never lead the control plane on a change the
# control plane has to understand.  So compare PROTOCOL, not commit identity:
#
#   cp == candidate                        -> pass
#   candidate is an ancestor of cp         -> pass  (cp ahead: documented safe)
#   cp is an ancestor of candidate, and the
#     delta touches no deploy-cp trigger
#     path                                 -> pass  (no cp deploy was triggered,
#                                                    so none is ever coming)
#   cp is an ancestor of candidate, and the
#     delta DOES touch a trigger path      -> wait, then fail naming the files
#                                                   (a cp deploy IS in flight)
#   unresolvable sha / divergent history   -> fail fast
#
# The set of "control-plane-relevant" paths is parsed out of deploy-cp.yml at
# run time rather than duplicated here.  A copy would drift, and drift in this
# direction is silent: too small a set rolls hosts ahead of a protocol change,
# too large a set reintroduces the deadlock for the extra paths.  Deriving it
# from the workflow that actually triggers the deploy makes them equal by
# construction.
set -euo pipefail

CP_TARGET="${1:?usage: verify-control-plane-manifest.sh <cp-target> <git:sha>}"
EXPECTED_VERSION="${2:?usage: verify-control-plane-manifest.sh <cp-target> <git:sha>}"
SSH_BIN="${SSH_BIN:-ssh}"
ATTEMPTS="${PT_MANIFEST_VERIFY_ATTEMPTS:-20}"
SLEEP_SECONDS="${PT_MANIFEST_VERIFY_SLEEP_SECONDS:-2}"
REQUIRE_SHARED_VOLUMES_DISABLED="${PT_REQUIRE_SHARED_VOLUMES_DISABLED:-0}"
# Escape hatch for a deliberately coupled, operator-watched release: demand the
# exact pair and nothing else.
REQUIRE_EXACT="${PT_MANIFEST_REQUIRE_EXACT:-0}"
GATE_REPO="${PT_GATE_REPO:-$(cd "$(dirname "$0")/../.." && pwd)}"
DEPLOY_CP_WORKFLOW="${PT_DEPLOY_CP_WORKFLOW:-$GATE_REPO/.github/workflows/deploy-cp.yml}"
# A control plane deployed AFTER this job's checkout is legitimately absent from
# the clone, and that is the safe (cp-ahead) direction, so one refetch is worth
# it before declaring a commit unknown. Defaults on under Actions and off
# everywhere else, which keeps the offline suites hermetic without needing the
# workflow to pass anything.
ALLOW_FETCH="${PT_GATE_FETCH:-${GITHUB_ACTIONS:+1}}"
ALLOW_FETCH="${ALLOW_FETCH:-0}"

# Every failure path ends on this exact line: callers and the existing rollout
# fixtures grep for it, and it stays the single "did the gate refuse" signal.
LEGACY_FAIL='control-plane-manifest: unavailable:exact-candidate-not-serving'
refuse() { # <reason> [exit-code]
  echo "control-plane-manifest: refused:$1" >&2
  echo "$LEGACY_FAIL" >&2
  exit "${2:-1}"
}

[[ "$EXPECTED_VERSION" =~ ^git:[0-9a-f]{12}$ ]] || {
  echo "control-plane-manifest: unavailable:invalid-candidate-version" >&2
  exit 64
}
[[ "$ATTEMPTS" =~ ^[1-9][0-9]*$ && "$SLEEP_SECONDS" =~ ^[0-9]+$ ]] || {
  echo "control-plane-manifest: unavailable:invalid-retry-policy" >&2
  exit 64
}
[[ "$REQUIRE_SHARED_VOLUMES_DISABLED" = 0 || "$REQUIRE_SHARED_VOLUMES_DISABLED" = 1 ]] || {
  echo "control-plane-manifest: unavailable:invalid-shared-volume-policy" >&2
  exit 64
}
[[ "$REQUIRE_EXACT" = 0 || "$REQUIRE_EXACT" = 1 ]] || {
  echo "control-plane-manifest: unavailable:invalid-exact-policy" >&2
  exit 64
}

# --- the control-plane trigger set, read from deploy-cp.yml -----------------
# Collect `on.push.paths` entries: the quoted list items under `    paths:`
# inside the `  push:` block, skipping interleaved comments and blank lines.
cp_pathspecs=()
if [ "$REQUIRE_EXACT" = 0 ]; then
  [ -f "$DEPLOY_CP_WORKFLOW" ] || {
    echo "control-plane-manifest: unavailable:deploy-cp-workflow-missing" >&2
    exit 64
  }
  while IFS= read -r raw; do
    [ -n "$raw" ] || continue
    case "$raw" in
      */'**') cp_pathspecs+=( "${raw%'/**'}/" ) ;;        # apps/api/** -> apps/api/
      *'*'*)  cp_pathspecs+=( ":(glob)$raw" ) ;;          # any other glob
      *)      cp_pathspecs+=( "$raw" ) ;;                 # literal file
    esac
  done < <(awk '
    /^[[:space:]]*#/ { next }
    /^  push:/       { in_push = 1; next }
    /^  [a-z_]+:/    { in_push = 0; in_paths = 0 }
    in_push && /^    paths:[[:space:]]*$/ { in_paths = 1; next }
    in_paths {
      if ($0 ~ /^      - /) {
        line = $0
        sub(/^      - /, "", line)
        gsub(/^["'"'"']|["'"'"']$/, "", line)
        sub(/[[:space:]]+#.*$/, "", line)
        if (line != "") print line
        next
      }
      if ($0 ~ /^[[:space:]]*$/) next
      in_paths = 0
    }
  ' "$DEPLOY_CP_WORKFLOW")
  # A parser that silently matches nothing would classify every delta as
  # control-plane-clean and wave protocol changes straight onto the hosts.
  [ "${#cp_pathspecs[@]}" -gt 0 ] || {
    echo "control-plane-manifest: unavailable:deploy-cp-paths-unparsed" >&2
    exit 64
  }
fi

# --- history helpers --------------------------------------------------------
fetched=0
resolve() { # <git:sha> -> full commit sha on stdout, or nonzero
  local short="${1#git:}" out
  if out="$(git -C "$GATE_REPO" rev-parse -q --verify "${short}^{commit}" 2>/dev/null)"; then
    printf '%s\n' "$out"; return 0
  fi
  if [ "$ALLOW_FETCH" = 1 ] && [ "$fetched" = 0 ]; then
    fetched=1
    git -C "$GATE_REPO" fetch -q --no-tags origin >/dev/null 2>&1 || true
    if out="$(git -C "$GATE_REPO" rev-parse -q --verify "${short}^{commit}" 2>/dev/null)"; then
      printf '%s\n' "$out"; return 0
    fi
  fi
  return 1
}
is_ancestor() { git -C "$GATE_REPO" merge-base --is-ancestor "$1" "$2" 2>/dev/null; }

# The command reads the active local listener.  It never prints the CP target,
# database URL, or a storage coordinate; only the candidate version is compared.
remote='c=$(cat /etc/platinum/cp-active 2>/dev/null || true); [ "$c" = blue ] && hp=3001 || hp=3002; curl -fsS -m 5 "http://127.0.0.1:$hp/"'

last_reason='no-manifest'
last_detail=''
for attempt in $(seq 1 "$ATTEMPTS"); do
  # The exit status is KEPT. It used to be `2>/dev/null || true`, which
  # collapsed three different failures into one indistinguishable
  # `no-manifest`: ssh could not reach or authenticate to the node; ssh reached
  # it and the active colour served nothing on its private port; or something
  # was served that carries no version field. A Development roll burned its
  # full 15-minute retry window on this and the log said only `no-manifest` —
  # a symptom that cannot explain itself.
  #
  # stderr stays discarded rather than reported: ssh puts the target host in
  # its errors, and this script's contract is that it never prints the CP
  # target. The exit status carries the distinction without carrying the
  # address.
  if manifest="$($SSH_BIN -o BatchMode=yes -o ConnectTimeout=15 "$CP_TARGET" "$remote" 2>/dev/null)"; then
    ssh_rc=0
  else
    ssh_rc=$?
  fi
  # Private health historically exposed `version`; current releases also use
  # the root-manifest name `sourceVersion`. Accept either exact field so the
  # rollout gate matches the real listener contract during an upgrade.
  seen="$(printf '%s' "$manifest" | sed -n \
    -e 's/.*"sourceVersion":"\(git:[0-9a-f]\{12\}\)".*/\1/p' \
    -e 's/.*"version":"\(git:[0-9a-f]\{12\}\)".*/\1/p' | head -1)"
  shared_enabled="$(printf '%s' "$manifest" | sed -n \
    -e 's/.*"sharedVolumesEnabled":true.*/true/p' \
    -e 's/.*"sharedVolumesEnabled":false.*/false/p' | head -1)"
  # A compatible version still has to prove the feature is off in a lane that
  # ships no Shared Volume carrier. This holds on EVERY pass path below.
  volumes_ok=0
  if [ "$REQUIRE_SHARED_VOLUMES_DISABLED" = 0 ] || [ "$shared_enabled" = false ]; then volumes_ok=1; fi

  if [ -n "$seen" ] && [ "$seen" = "$EXPECTED_VERSION" ] && [ "$volumes_ok" = 1 ]; then
    echo "control-plane-manifest: ready"
    exit 0
  fi

  if [ -z "$seen" ]; then
    # Say WHICH of the three it was, so the next person does not have to guess.
    last_reason='no-manifest'
    if [ "$ssh_rc" -ne 0 ] && [ -z "$manifest" ]; then
      last_detail="ssh/curl exited $ssh_rc - the node was not reached, or the active colour's private port refused"
    elif [ -z "$manifest" ]; then
      last_detail="reached the node, but the active colour served an empty body on its private health port"
    else
      last_detail="served ${#manifest} bytes carrying neither sourceVersion nor version"
    fi
  elif [ "$volumes_ok" != 1 ]; then
    last_reason='shared-volumes-enabled-without-host-carrier'; last_detail=''
  elif [ "$REQUIRE_EXACT" = 1 ]; then
    last_reason='exact-required-version-mismatch'; last_detail="serving $seen"
  else
    # --- protocol compatibility ---------------------------------------------
    if ! cp_sha="$(resolve "$seen")"; then
      # Only a hand-deployed control plane serves a commit this clone (and its
      # origin) has never seen. More waiting cannot resolve it.
      refuse "control-plane-serving-unknown-commit ($seen)"
    fi
    if ! want_sha="$(resolve "$EXPECTED_VERSION")"; then
      refuse "candidate-unknown-commit ($EXPECTED_VERSION)"
    fi
    if is_ancestor "$want_sha" "$cp_sha"; then
      echo "control-plane-manifest: ready (control plane ahead at $seen; candidate $EXPECTED_VERSION is an ancestor)"
      exit 0
    fi
    if is_ancestor "$cp_sha" "$want_sha"; then
      delta="$(git -C "$GATE_REPO" diff --name-only "$cp_sha" "$want_sha" -- "${cp_pathspecs[@]}" 2>/dev/null || true)"
      if [ -z "$delta" ]; then
        echo "control-plane-manifest: ready (control plane at $seen; no control-plane-relevant change up to $EXPECTED_VERSION)"
        exit 0
      fi
      # deploy-cp.yml fires on these paths, so a control-plane deploy for this
      # push exists and may still be running its test gate. Keep waiting.
      last_reason='control-plane-behind-on-protocol-change'
      last_detail="$delta"
    else
      refuse "divergent-history (control plane $seen is not on the candidate's line)"
    fi
  fi
  [ "$attempt" -lt "$ATTEMPTS" ] && sleep "$SLEEP_SECONDS"
done

if [ "$last_reason" = 'control-plane-behind-on-protocol-change' ]; then
  echo "control-plane-manifest: the control plane must serve $EXPECTED_VERSION before these hosts roll — control-plane paths changed since it deployed:" >&2
  printf '  %s\n' $last_detail >&2
  echo "control-plane-manifest: run deploy-cp.yml for $EXPECTED_VERSION (or wait for its in-flight run) and re-run this roll." >&2
  refuse "$last_reason"
fi
refuse "$last_reason${last_detail:+ ($last_detail)}"
