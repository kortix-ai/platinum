#!/usr/bin/env bash
# Which build each web domain of a lane serves, and whether it is current.
# The release check (docs/development-release-runbook.md) and deploy-web.yml's
# skip both use it. It only reads.
#
# usage: web-deploy-status.sh <main|staging|prod> [<sha>] [--ci-built]
#   sha         the commit the lane should serve (default: origin/<lane>)
#   --ci-built  also require that deploy-web.yml built it. deploy-web.yml skips
#               a build only then, so the first CI run on each lane always
#               deploys even while a Vercel git build of the same commit serves.
#
# A domain is current when it points at a READY deployment built from a commit
# whose web inputs (WEB_INPUTS in web-lanes.sh) equal <sha>'s. An older commit
# that changed none of them serves the same site, so it counts as current.
#
# Exit 0 when every domain of the lane is current, 1 when any is not, 2 on a
# usage or lookup error. Needs `vercel login` or VERCEL_TOKEN, and a clone
# that can fetch the served commit.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=infra/scripts/web-lanes.sh
. "$here/web-lanes.sh"

usage() { echo "usage: $0 <main|staging|prod> [<sha>] [--ci-built]" >&2; exit 2; }
lane="${1:-}"
web_lane "$lane" || usage
shift
want=""
ci_built=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --ci-built) ci_built=1 ;;
    -*) usage ;;
    *) [ -z "$want" ] || usage; want="$1" ;;
  esac
  shift
done
if [ -z "$want" ]; then
  git fetch -q origin "$lane"
  want="origin/$lane"
fi
want="$(git rev-parse --verify "${want}^{commit}")"

# On failure the CLI's own message goes to stderr (it never contains the token).
api() {
  local err rc=0 out
  err="$(mktemp)"
  out="$(vercel_api "$1" 2>"$err")" || rc=$?
  [ "$rc" = 0 ] || grep -vE '^\s*$|^Vercel CLI' "$err" | tail -n3 >&2
  rm -f "$err"
  [ "$rc" = 0 ] && printf '%s\n' "$out"
}

stale=0
for domain in "${WEB_DOMAINS[@]}"; do
  alias_json="$(api "/v4/aliases/${domain}")" || { echo "${domain}: alias lookup failed" >&2; exit 2; }
  id="$(jq -r '.deployment.id // .deploymentId // empty' <<<"$alias_json")"
  [ -n "$id" ] || { echo "${domain}: points at no deployment" >&2; exit 2; }
  deployment="$(api "/v13/deployments/${id}")" || { echo "${domain}: deployment ${id} lookup failed" >&2; exit 2; }
  state="$(jq -r '.readyState // empty' <<<"$deployment")"
  url="$(jq -r '.url // empty' <<<"$deployment")"
  ci_commit="$(jq -r '.meta.platinumWebCommit // empty' <<<"$deployment")"
  commit="${ci_commit:-$(jq -r '.meta.githubCommitSha // empty' <<<"$deployment")}"
  if [ -n "$ci_commit" ]; then source="deploy-web.yml"; else source="Vercel ($(jq -r '.source // "unknown"' <<<"$deployment"))"; fi
  line="${domain} -> ${url} ${state}, built by ${source} from ${commit:0:12}"

  verdict="current"
  if [ "$state" != READY ]; then
    verdict="stale: the deployment is ${state:-in an unknown state}"
  elif [ -z "$commit" ]; then
    verdict="stale: the deployment names no commit"
  elif [ "$ci_built" = 1 ] && [ -z "$ci_commit" ]; then
    verdict="stale: not built by deploy-web.yml"
  elif [ "$commit" != "$want" ]; then
    if ! git cat-file -e "${commit}^{commit}" 2>/dev/null; then
      git fetch -q origin "$commit" 2>/dev/null || true
    fi
    if ! git cat-file -e "${commit}^{commit}" 2>/dev/null; then
      verdict="stale: ${commit:0:12} is not in this repository"
    elif ! git diff --quiet "$commit" "$want" -- "${WEB_INPUTS[@]}"; then
      verdict="stale: web inputs changed between ${commit:0:12} and ${want:0:12}"
    else
      verdict="current (same web inputs as ${want:0:12})"
    fi
  fi
  echo "${line}: ${verdict}"
  case "$verdict" in current*) ;; *) stale=1 ;; esac
done
exit "$stale"
