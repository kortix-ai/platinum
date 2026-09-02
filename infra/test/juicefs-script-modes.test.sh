#!/usr/bin/env bash
# Every host script that something EXECUTES must be executable in git.
#
# All nine JuiceFS scripts were committed 100644 while their object-FUSE
# sibling apply-host-volume-env.sh was 100755. deploy-hosts.sh runs
# apply-host-juicefs-env.sh directly in its local preflight, and
# platinum-juicefs-mount.service names juicefs-mount.sh as ExecStart, so a
# configure roll from a fresh clone died with "Permission denied" before it
# touched a host, and the unit would have shipped a non-executable ExecStart.
# rsync preserves the mode faithfully, which is exactly why this survived.
set -euo pipefail
repo=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
cd "$repo"

fail=0
# Anything named as an ExecStart/ExecStop in a unit, plus every script the
# deploy invokes directly rather than through `bash`.
# A path is only an invocation when it sits at a command position: start of
# line, after a separator, or after sudo. Merely NAMING a script -- the roll
# greps template-from-docker.sh for feature markers -- is not execution, and
# an earlier version of this guard failed on exactly that.
targets=$(
  { grep -hoE '^Exec(Start|Stop|StartPre)=[^ ]*/scripts/[a-z0-9-]+\.sh' infra/systemd/*.service 2>/dev/null
    grep -hE '(^|;|&&|\|\||\bsudo )[[:space:]]*"?(\$REPO_ROOT|/opt/platinum)/infra/scripts/[a-z0-9-]+\.sh' infra/deploy-hosts.sh 2>/dev/null \
      | grep -vE '\b(grep|sed|awk|cat|test|stat|sha256sum|install)\b' \
      | grep -oE '(\$REPO_ROOT|/opt/platinum)/infra/scripts/[a-z0-9-]+\.sh'
  } | sed -E 's|.*/scripts/|infra/scripts/|' | sort -u
)
[ -n "$targets" ] || { echo "no executed scripts discovered — the greps are wrong" >&2; exit 1; }

for t in $targets; do
  [ -e "$t" ] || continue
  mode=$(git ls-files -s -- "$t" | awk '{print $1}')
  [ -n "$mode" ] || continue
  if [ "$mode" != 100755 ]; then
    echo "$t is $mode in git but something executes it directly" >&2
    fail=1
  fi
done
[ "$fail" -eq 0 ] || exit 1
printf 'juicefs-script-modes: pass (%s executed scripts)\n' "$(echo "$targets" | wc -w | tr -d ' ')"
