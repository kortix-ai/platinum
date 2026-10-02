#!/usr/bin/env bash
# Guard: nothing inside deploy-bundle.sh's remote heredocs may contain a backtick.
#
# deploy-bundle.sh ships its remote half with `ssh "$CP_HOST" "sudo -n bash -s"
# <<EOF` — an UNQUOTED heredoc. The LOCAL shell therefore expands the whole body
# before ssh ever sends it, which makes a backtick inside that body a command
# substitution that runs ON THE DEPLOY RUNNER, mid-deploy. Including backticks
# that are inside comments, where they look completely inert.
#
# This has reached main twice:
#   2026-08-09  a comment reading "Drop `systemctl set-property` drift" ran
#               `systemctl set-property` with no arguments on the runner and
#               failed the deploy with "Too few arguments", then
#               "d: unbound variable" as the same block's $d expanded away.
#   (undated)   a comment reading "so `psql` may be absent" had been quietly
#               executing psql on every single deploy, leaking a connection
#               error into the log that everyone had learned to ignore.
#
# Neither is visible in review — the diff reads as prose. So it is checked here
# instead. Deliberately a pure text check: the body must never be EVALUATED to
# validate it, because evaluating it is the exact hazard being guarded against.
#
# Remote variables in that body must be written \$foo / \$(cmd). If you genuinely
# need a local command's output inlined, use $(cmd) — never backticks — so the
# intent is explicit and this guard stays a bright line.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
f="$root/infra/deploy-bundle.sh"
[ -f "$f" ] || { echo "FAIL: $f not found"; exit 1; }

bash -n "$f" || { echo "FAIL: deploy-bundle.sh is not valid bash"; exit 1; }

# The remote half is several sessions (install, migrate, swap), each its own
# unquoted heredoc, and every one is expanded locally. Check them all.
starts="$(grep -n 'sudo -n bash -s" <<EOF' "$f" | cut -d: -f1)"
[ -n "$starts" ] || { echo "FAIL: could not find the remote heredoc opener — did the ssh line change? Update this guard."; exit 1; }

checked=""
for start in $starts; do
  end="$(awk -v s="$start" 'NR>s && /^EOF$/ { print NR; exit }' "$f")"
  [ -n "$end" ] || { echo "FAIL: unterminated heredoc starting at line $start"; exit 1; }

  body_start=$((start + 1))
  body_end=$((end - 1))

  # An ESCAPED backtick (\`) is fine — it reaches the remote as a literal and the
  # local shell never sees a substitution. Strip those pairs first, then anything
  # still holding a backtick is a live local command substitution.
  hits="$(sed -n "${body_start},${body_end}p" "$f" | sed 's/\\`//g' | grep -n '`' || true)"
  if [ -n "$hits" ]; then
    echo "FAIL: UNESCAPED backtick inside deploy-bundle.sh's unquoted remote heredoc (lines ${body_start}-${body_end})."
    echo "      The local shell will EXECUTE these during the deploy, comments included."
    echo "      Escape as \\\` if you meant a literal backtick."
    echo "$hits" | while IFS= read -r line; do
      echo "      $f:$((body_start + ${line%%:*} - 1)): ${line#*:}"
    done
    exit 1
  fi
  checked="${checked:+$checked, }${body_start}-${body_end}"
done

echo "deploy-bundle heredoc guard: clean (${checked}, no backticks)"
