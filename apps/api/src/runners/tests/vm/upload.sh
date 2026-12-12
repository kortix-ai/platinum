#!/bin/bash
# Upload test report files to Platinum Runners' test analytics.
#
#   upload.sh [--format auto|junit|gojson|tap] FILE...
#
# Used by the runner image's post-job hook (job-completed.sh, beside this
# file) and by an explicit upload step. The URL and the VM's token come from
# PT_TESTS_URL / PT_TESTS_TOKEN, or from the VM's env file the controller
# wrote (/opt/platinum/agent.env, PT_TESTS_URL and PT_TESTS_TOKEN lines;
# PT_TESTS_ENV_FILE overrides the path). The job's identity (run, attempt,
# commit) comes from the GITHUB_* variables; the server checks the repository
# (by GITHUB_REPOSITORY_ID when set, so a rename does not refuse it) against
# the token. Never fails the job: a missing token or a failed upload is a
# message, and the exit status is 0. Bash 3.2-compatible (the tests run it on
# macOS).
set -uo pipefail

FORMAT=auto
if [ "${1:-}" = "--format" ]; then FORMAT="${2:-auto}"; shift 2; fi
[ $# -gt 0 ] || { echo "platinum tests: no report files given"; exit 0; }

ENV_FILE="${PT_TESTS_ENV_FILE:-/opt/platinum/agent.env}"
if [ -z "${PT_TESTS_TOKEN:-}" ] && [ -e "$ENV_FILE" ]; then
  # Written by the controller, possibly root-owned: the runner may sudo.
  envbody="$(cat "$ENV_FILE" 2>/dev/null || sudo -n cat "$ENV_FILE" 2>/dev/null || true)"
  while IFS= read -r line; do
    case "$line" in
      PT_TESTS_URL=*) PT_TESTS_URL="${line#PT_TESTS_URL=}" ;;
      PT_TESTS_TOKEN=*) PT_TESTS_TOKEN="${line#PT_TESTS_TOKEN=}" ;;
    esac
  done <<< "$envbody"
fi
if [ -z "${PT_TESTS_TOKEN:-}" ] || [ -z "${PT_TESTS_URL:-}" ]; then
  echo "platinum tests: no upload token on this runner (not a Platinum runner, or collection is off); skipping"
  exit 0
fi

MAX_BYTES="${PT_TESTS_MAX_FILE_BYTES:-10485760}"
WS="${GITHUB_WORKSPACE:-$PWD}"

# Percent-encode one query value, byte by byte.
enc() {
  local LC_ALL=C s="$1" out="" c i
  for ((i = 0; i < ${#s}; i++)); do
    c="${s:i:1}"
    case "$c" in
      [a-zA-Z0-9.~_-]) out="$out$c" ;;
      *) out="$out$(printf '%%%02X' "'$c")" ;;
    esac
  done
  printf '%s' "$out"
}

tmp="$(mktemp -d 2>/dev/null || mktemp -d -t platinum-tests)"
trap 'rm -f "$tmp"/body.gz "$tmp"/resp; rmdir "$tmp" 2>/dev/null' EXIT

for f in "$@"; do
  [ -f "$f" ] || { echo "platinum tests: $f: not a file"; continue; }
  size="$(wc -c < "$f" | tr -d ' ')"
  if [ "$size" -eq 0 ] || [ "$size" -gt "$MAX_BYTES" ]; then echo "platinum tests: $f: $size bytes, skipped"; continue; fi
  name="${f#"$WS"/}"
  q="name=$(enc "$name")&format=$(enc "$FORMAT")"
  q="$q&repo=$(enc "${GITHUB_REPOSITORY:-}")&run_id=$(enc "${GITHUB_RUN_ID:-}")&run_attempt=$(enc "${GITHUB_RUN_ATTEMPT:-1}")"
  q="$q&job=$(enc "${GITHUB_JOB:-}")&workflow=$(enc "${GITHUB_WORKFLOW:-}")&sha=$(enc "${GITHUB_SHA:-}")"
  q="$q&branch=$(enc "${GITHUB_HEAD_REF:-${GITHUB_REF_NAME:-}}")"
  # GitHub's repository id survives a rename that the name does not.
  [ -n "${GITHUB_REPOSITORY_ID:-}" ] && q="$q&repo_id=$(enc "$GITHUB_REPOSITORY_ID")"
  gzip -c "$f" > "$tmp/body.gz" || { echo "platinum tests: $f: gzip failed"; continue; }
  code="$(curl -sS -o "$tmp/resp" -w '%{http_code}' --max-time 30 --retry 3 --retry-connrefused --retry-delay 1 \
    -H "Authorization: Bearer $PT_TESTS_TOKEN" -H 'Content-Type: application/octet-stream' -H 'Content-Encoding: gzip' \
    --data-binary @"$tmp/body.gz" "${PT_TESTS_URL%/}/v1/runners/tests/upload?$q" 2>&1)"
  resp="$(head -c 300 "$tmp/resp" 2>/dev/null || true)"
  if [ "$code" = "200" ]; then echo "platinum tests: uploaded $name: $resp"; else echo "platinum tests: $name not uploaded ($code): $resp"; fi
done
exit 0
