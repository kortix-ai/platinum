#!/usr/bin/env bash
# Safety gates for the unified-volumes benchmark harness.
#
# These are refusals, not advice. Every function here returns non-zero to stop a run.
# Nothing in this file prints a credential, and nothing here accepts a credential.

# shellcheck disable=SC2034
UVBENCH_FORBIDDEN_BUCKETS="platinum-local-storage"
UVBENCH_BENCH_BUCKET="platinum-storage-bench-disposable"

# Disk floors. A shared compute host root filesystem must never be filled by this harness.
UVBENCH_ROOT_MIN_FREE_PCT="${UVBENCH_ROOT_MIN_FREE_PCT:-15}"
UVBENCH_ROOT_MIN_FREE_GIB="${UVBENCH_ROOT_MIN_FREE_GIB:-20}"
UVBENCH_BENCH_MIN_FREE_PCT="${UVBENCH_BENCH_MIN_FREE_PCT:-10}"

uvbench_die() { echo "REFUSED: $*" >&2; return 1; }

# --- runid -------------------------------------------------------------------

# A runid must exist and be a safe token. There is no default and no generated fallback:
# an unnamed run cannot be torn down reliably, so it is not allowed to start.
uvbench_validate_runid() {
  local runid="${1:-}"
  if [ -z "$runid" ]; then
    uvbench_die "--runid is required; a run with no id cannot be torn down safely"
    return 1
  fi
  if ! printf '%s' "$runid" | grep -Eq '^[a-z0-9][a-z0-9-]{2,40}$'; then
    uvbench_die "runid '$runid' must match ^[a-z0-9][a-z0-9-]{2,40}$"
    return 1
  fi
  return 0
}

uvbench_prefix() { printf 'uvbench-%s' "$1"; }

# Ownership gate. Teardown calls nothing else: if this says no, the harness does not
# touch the resource, whatever it looks like.
uvbench_owns() {
  local name="${1:-}" runid="${2:-}"
  [ -n "$name" ] || return 1
  uvbench_validate_runid "$runid" >/dev/null 2>&1 || return 1
  case "$name" in
    "uvbench-$runid"-*) return 0 ;;
    "uvbench-$runid")   return 0 ;;
    *) return 1 ;;
  esac
}

uvbench_assert_owned() {
  local name="${1:-}" runid="${2:-}"
  if ! uvbench_owns "$name" "$runid"; then
    uvbench_die "will not touch '$name': it is not named uvbench-$runid-*"
    return 1
  fi
  return 0
}

# --- object storage ----------------------------------------------------------

uvbench_s3_prefix() {
  local runid="${1:-}"
  uvbench_validate_runid "$runid" >/dev/null || return 1
  printf 'uvbench/%s/' "$runid"
}

uvbench_assert_bucket() {
  local bucket="${1:-}"
  local forbidden
  for forbidden in $UVBENCH_FORBIDDEN_BUCKETS; do
    if [ "$bucket" = "$forbidden" ]; then
      uvbench_die "bucket '$bucket' is production storage and is never touched by this harness"
      return 1
    fi
  done
  if [ "$bucket" != "$UVBENCH_BENCH_BUCKET" ]; then
    uvbench_die "bucket '$bucket' is not the disposable benchmark bucket ($UVBENCH_BENCH_BUCKET)"
    return 1
  fi
  return 0
}

# A full S3 key must live under the run's own prefix.
uvbench_assert_s3_key() {
  local bucket="${1:-}" key="${2:-}" runid="${3:-}"
  uvbench_assert_bucket "$bucket" || return 1
  local want
  want="$(uvbench_s3_prefix "$runid")" || return 1
  case "$key" in
    "$want"*) return 0 ;;
    *) uvbench_die "s3 key '$key' is outside this run's prefix '$want'"; return 1 ;;
  esac
}

# --- disk floors -------------------------------------------------------------

# Args: free_pct free_gib role(root|bench)
uvbench_check_free_space() {
  local free_pct="${1:-}" free_gib="${2:-}" role="${3:-root}"
  local min_pct min_gib
  if [ "$role" = "bench" ]; then
    min_pct="$UVBENCH_BENCH_MIN_FREE_PCT"; min_gib=0
  else
    min_pct="$UVBENCH_ROOT_MIN_FREE_PCT"; min_gib="$UVBENCH_ROOT_MIN_FREE_GIB"
  fi
  if [ "$free_pct" -lt "$min_pct" ]; then
    uvbench_die "$role filesystem free ${free_pct}% is below the ${min_pct}% floor"
    return 1
  fi
  if [ "$min_gib" -gt 0 ] && [ "$free_gib" -lt "$min_gib" ]; then
    uvbench_die "$role filesystem free ${free_gib} GiB is below the ${min_gib} GiB floor"
    return 1
  fi
  return 0
}

# --- hosts -------------------------------------------------------------------

# Refuses a host whose configs/hosts.json entry is disabled. Compute hosts currently
# serving another rig are disabled there, so this is what stops load reaching them.
uvbench_host_enabled() {
  local hosts_json="${1:-}" host_id="${2:-}"
  local enabled
  enabled="$(python3 - "$hosts_json" "$host_id" <<'PY'
import json, sys
try:
    with open(sys.argv[1]) as fh:
        doc = json.load(fh)
except Exception:
    print("missing"); raise SystemExit(0)
for h in doc.get("hosts", []):
    if h.get("id") == sys.argv[2]:
        print("yes" if h.get("enabled") else "no:" + (h.get("disabled_reason") or "disabled"))
        raise SystemExit(0)
print("unknown")
PY
)"
  case "$enabled" in
    yes) return 0 ;;
    no:*) uvbench_die "host '$host_id' is disabled in hosts.json: ${enabled#no:}"; return 1 ;;
    unknown) uvbench_die "host '$host_id' is not declared in hosts.json"; return 1 ;;
    *) uvbench_die "cannot read hosts file '$hosts_json'"; return 1 ;;
  esac
}
