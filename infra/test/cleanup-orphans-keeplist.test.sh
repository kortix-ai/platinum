#!/usr/bin/env bash
#
# cleanup-orphans.sh --apply is the single highest-blast-radius command in this
# repo: it `rm -rf`s every template directory on every host that is not on a
# keep-list it builds by querying the control plane's database.
#
# The keep-list query used to be `sudo -u postgres psql -d platinum`, which on
# pt-cp fails ("sudo: unknown user postgres" — the CP has no local postgres, the
# DB is reached via DATABASE_URL). A failed query yields an EMPTY keep-list, and
# an empty keep-list makes every single directory an orphan. The deleted stage-2
# did the same thing to S3, against a bucket with no versioning and no object
# lock.
#
# So the property under test is not "the script works" — it is that the script
# REFUSES when it cannot prove what is live, and that it never gets near the
# destructive stage on the way to refusing.
#
# Mutants this kills (each verified by hand-applying it to the script and
# re-running this file):
#   1. drop the `[ -n "$LIVE_NAMES" ]` guard      -> refuse_on_empty_keeplist fails
#   2. downgrade the guard to a warning (exit 0)  -> refuse_on_empty_keeplist fails
#   3. guard unconditionally (refuse always)      -> proceeds_on_valid_keeplist fails
#   4. restore the `aws s3 rm` orphan stage       -> no_s3_delete_stage fails
#   5. restore `sudo -u postgres` as the query    -> keeplist_query_uses_database_url fails

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/cleanup-orphans.sh"

fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT
mkdir -p "$fixture/bin" "$fixture/home/.ssh"
printf 'Host pt-h1\n  HostName 203.0.113.1\n' > "$fixture/home/.ssh/config"

# scp is only ever called to push the keep-list to a host, and that is the first
# thing the destructive per-host stage does. Touching a sentinel here is how the
# test detects that the script got past the guard, without any host existing.
cat > "$fixture/bin/scp" <<'STUB'
#!/usr/bin/env bash
touch "$PT_TEST_SENTINEL"
exit 0
STUB

# ssh stub. `$PT_TEST_KEEPLIST` is what the CP's DB query returns; empty
# simulates the failure this guard exists for. Any ssh to a HOST (not pt-cp) is
# the destructive stage, so it trips the sentinel too.
cat > "$fixture/bin/ssh" <<'STUB'
#!/usr/bin/env bash
target=""
for a in "$@"; do case "$a" in -*) ;; *) target="$a"; break ;; esac; done
if [ "$target" = "pt-cp" ]; then
  cat >/dev/null 2>&1 || true            # drain the query on stdin
  # %b, not %s: the interesting cases are made of newlines, and $() would eat
  # them if the test tried to build them on the caller's side.
  printf '%b' "${PT_TEST_KEEPLIST:-}"
  # PT_TEST_QUERY_RC decouples "the query blew up" from "the query returned
  # nothing", because the guard has to hold for BOTH. rc=1 is today's pt-cp
  # ("sudo: unknown user postgres"); rc=0 with blank output is what the next
  # person gets after they "fix" the credentials but point at the wrong DB.
  [ "${PT_TEST_QUERY_RC:-0}" = "0" ] || { echo "sudo: unknown user postgres" >&2; exit 1; }
  exit 0
fi
touch "$PT_TEST_SENTINEL"
exit 0
STUB
chmod +x "$fixture/bin/scp" "$fixture/bin/ssh"

run_script() { # $1 = keep-list the CP returns, $2 = its exit code, rest = script args
  local keeplist="$1" qrc="$2"; shift 2
  rm -f "$fixture/sentinel"
  set +e
  PT_TEST_SENTINEL="$fixture/sentinel" PT_TEST_KEEPLIST="$keeplist" PT_TEST_QUERY_RC="$qrc" \
    HOME="$fixture/home" PATH="$fixture/bin:$PATH" \
    bash "$SCRIPT" "$@" >"$fixture/out" 2>&1
  RC=$?
  set -e
}

fail() { echo "FAIL: $*" >&2; echo "--- script output ---" >&2; cat "$fixture/out" >&2; exit 1; }

# Static checks run FIRST, deliberately. Re-adding the `s3 rm` stage also breaks
# the script at runtime (unbound $END/$B under `set -u`), so with the behavioural
# cases first that mutant died on "a valid keep-list must not refuse" — a true
# kill for an unrelated reason, which is a diagnostic that sends the next reader
# to the wrong line. Cheapest and most specific assertion first.
#
# Comments are stripped so the note explaining the removal cannot satisfy or trip
# the checks below.
body="$(sed 's/#.*//' "$SCRIPT")"

# --- 1. no S3 delete stage at all --------------------------------------------
# Stage 2 listed prod/backups/ + prod/archives/ and `s3 rm`'d every key whose
# basename was missing from the same unprovable query. The bucket has no
# versioning and no object lock. It is gone; keep it gone.
grep -qE 's3 +rm|delete-object|delete_objects' <<<"$body" &&
  { echo "FAIL: cleanup-orphans.sh deletes S3 objects again — use /internal/admin/orphan-backups" >&2; exit 1; }

# --- 2. the keep-list query must reach a database that exists -----------------
grep -q 'sudo -u postgres' <<<"$body" &&
  { echo "FAIL: keep-list query is back on 'sudo -u postgres' — that user does not exist on pt-cp" >&2; exit 1; }
grep -q 'DATABASE_URL' <<<"$body" ||
  { echo "FAIL: keep-list query no longer reads DATABASE_URL" >&2; exit 1; }

# --- 3. an unprovable keep-list is a hard refusal, in --apply mode ------------
# --apply is deliberate: dry-run refusing proves nothing about the dangerous path.
# Both shapes of "unprovable" are covered — a query that errors, and a query that
# succeeds and returns nothing. The pre-fix script survived neither on purpose:
# `grep -v '^$'` returned 1 into `set -o pipefail` and it aborted by accident,
# printing no reason. Accident is not a guard; it evaporates the moment someone
# adds `|| true` while fixing the credentials.
for qrc in 1 0; do
  run_script "" "$qrc" --apply
  [ "$RC" -ne 0 ] || fail "empty keep-list (query rc=$qrc) exited 0 — it must refuse"
  grep -qi refusing "$fixture/out" || fail "refusal is silent (query rc=$qrc) — say why"
  [ ! -e "$fixture/sentinel" ] || fail "reached the per-host delete stage with an EMPTY keep-list"
done

# Blank lines are not a keep-list either: `printf '\n\n' | sort -u` is non-empty
# as a string, and a naive `-n` check on unfiltered output would pass it through.
run_script '\n\n\n' 0 --apply
[ "$RC" -ne 0 ] || fail "a whitespace-only keep-list must refuse"
[ ! -e "$fixture/sentinel" ] || fail "reached the per-host delete stage on blank lines"

# --- 4. a real keep-list still works -----------------------------------------
# Without this, "refuse always" passes test 3 and the tool is dead instead of safe.
run_script 'kortix-base\nubuntu-22\n' 0 --apply
[ "$RC" -eq 0 ] || fail "a valid keep-list must not refuse (rc=$RC)"
[ -e "$fixture/sentinel" ] || fail "a valid keep-list never reached the per-host stage"

printf 'cleanup-orphans-keeplist: pass\n'
