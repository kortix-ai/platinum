#!/usr/bin/env bash
# Build apps/web on this machine and upload the finished build to Vercel.
# Vercel only hosts the output: it runs no build, so a deploy bills no Build
# CPU minutes. deploy-web.yml runs this script for all three lanes, so a green
# Development deploy proves the path that Staging and Production take.
# Adapted from CompanyOS's script of the same name (kortix-ai/CompanyOS#12245).
#
# usage: vercel-deploy-prebuilt.sh <main|staging|prod> [--no-alias] [--build-only]
#   lane          which values the build gets and which domains it serves
#                 (infra/scripts/web-lanes.sh)
#   --no-alias    upload, but leave the lane's domains where they are (a probe)
#   --build-only  pull and build, upload nothing
#
# Needs VERCEL_TOKEN, VERCEL_ORG_ID and VERCEL_PROJECT_ID in the environment.
# Run it from the repository root: the Vercel project's root directory is
# apps/web, and the build reads docs/, skills/ and ptxp/ next to it. The
# deployment URL is the last line on stdout; the CLI logs go to stderr.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=infra/scripts/web-lanes.sh
. "$here/web-lanes.sh"

usage() { echo "usage: $0 <main|staging|prod> [--no-alias] [--build-only]" >&2; exit 2; }
lane="${1:-}"
web_lane "$lane" || usage
shift
alias_domains=1
upload=1
while [ "$#" -gt 0 ]; do
  case "$1" in
    --no-alias) alias_domains=0 ;;
    --build-only) upload=0 ;;
    *) echo "unknown argument: $1" >&2; usage ;;
  esac
  shift
done

: "${VERCEL_TOKEN:?VERCEL_TOKEN is required}"
: "${VERCEL_ORG_ID:?VERCEL_ORG_ID is required}"
: "${VERCEL_PROJECT_ID:?VERCEL_PROJECT_ID is required}"
export VERCEL_TOKEN VERCEL_ORG_ID VERCEL_PROJECT_ID

prod=()
pull_scope=(--environment="$WEB_TARGET")
if [ "$WEB_TARGET" = production ]; then
  prod=(--prod)
else
  # main and staging each have their own NEXT_PUBLIC_SITE_URL and
  # NEXT_PUBLIC_API_ORIGIN, scoped to their git branch in the Preview
  # environment. Without --git-branch the build gets the generic Preview values.
  pull_scope+=(--git-branch="$lane")
fi

# 1. Project settings and the lane's environment variables.
vercel pull --yes "${pull_scope[@]}" >&2
env_file=".vercel/.env.${WEB_TARGET}.local"
test -f "$env_file" || { echo "::error::vercel pull wrote no $env_file" >&2; exit 1; }

# `vercel pull` cannot read a Sensitive variable and writes KEY="[SENSITIVE]".
# Drop those lines: the build sees the key unset instead of inlining the
# placeholder. The deployment still gets the real value at runtime.
placeholder='^[A-Za-z_][A-Za-z0-9_]*="\[SENSITIVE\]"$'
if grep -qE "$placeholder" "$env_file"; then
  echo "Sensitive values the build does not get (the runtime does): $(grep -E "$placeholder" "$env_file" | cut -d= -f1 | paste -sd, -)" >&2
  grep -vE "$placeholder" "$env_file" >"${env_file}.tmp" || true
  mv "${env_file}.tmp" "$env_file"
fi

# next build inlines both values into the pages and bakes NEXT_PUBLIC_API_ORIGIN
# into the /v1 and /api rewrites (apps/web/next.config.ts). A build without the
# lane's own values would serve the wrong site URL or proxy to the wrong API.
# Both are public URLs, so the log names them.
for key in NEXT_PUBLIC_SITE_URL NEXT_PUBLIC_API_ORIGIN; do
  value="$(sed -n "s/^${key}=\"\(.*\)\"$/\1/p" "$env_file" | tail -n1)"
  [ -n "$value" ] || { echo "::error::vercel pull gave the ${lane} build no ${key}" >&2; exit 1; }
  echo "${lane} build: ${key}=${value}" >&2
done

# 2. What a build on Vercel gets from the platform and a local build does not.
# VERCEL=1: next.config.ts takes its Vercel branch (no local Turbopack root).
# NEXT_ENABLE_ADAPTER and VERCEL_IMMUTABLE_STATIC_FILES_ENABLED are the two flags
# Vercel's own build machines set. Without the first, @vercel/next logs
# "Adapter none" and takes the older output path. Without the second, every
# script URL carries ?dpl=<id>, so browsers download all JavaScript again after
# every deploy; with it, scripts load from /_next/static/immutable/, a store
# shared by every deployment of the project, and an unchanged chunk keeps its URL.
export VERCEL=1
export NEXT_ENABLE_ADAPTER=1
export VERCEL_IMMUTABLE_STATIC_FILES_ENABLED=1
# Skew Protection (on for this project) needs a deployment ID. Vercel supplies
# one only to builds it runs, so this build sets its own: next.config.ts passes
# PLATINUM_VERCEL_DEPLOYMENT_ID to Next's deploymentId. Vercel refuses an ID the
# project already used, so the lane, the run and its attempt are part of it: two
# lanes built from one commit in one run collided without the lane. At most 32
# characters and never starting with "dpl_".
sha="$(git rev-parse HEAD)"
export PLATINUM_VERCEL_DEPLOYMENT_ID="p${sha:0:12}-${lane:0:1}-${GITHUB_RUN_ID:-$(date +%s)}-${GITHUB_RUN_ATTEMPT:-1}"
if [ "${#PLATINUM_VERCEL_DEPLOYMENT_ID}" -gt 32 ]; then
  echo "::error::deployment ID ${PLATINUM_VERCEL_DEPLOYMENT_ID} is longer than 32 characters" >&2; exit 1
fi
export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=6144}"
echo "Building ${lane} (${WEB_TARGET}) at ${sha:0:12} on this machine, deploymentId ${PLATINUM_VERCEL_DEPLOYMENT_ID}" >&2

vercel build ${prod[@]+"${prod[@]}"} --yes >&2
if [ "$upload" = 0 ]; then
  echo "Built ${lane} into .vercel/output; --build-only, nothing uploaded" >&2
  exit 0
fi

# 3. Upload the output. --archive=tgz: Vercel refuses more than 15,000 files.
# The meta names the commit and lane, so web-deploy-status.sh can tell which
# web inputs a domain serves and that this workflow built them.
url="$(vercel deploy --prebuilt --archive=tgz --yes ${prod[@]+"${prod[@]}"} \
  --meta "platinumWebCommit=${sha}" --meta "platinumWebLane=${lane}" | tail -n1)"
[[ "$url" =~ ^https://[a-z0-9.-]+\.vercel\.app$ ]] || { echo "::error::vercel deploy printed no deployment URL (got '${url}')" >&2; exit 1; }
echo "Deployed ${url}" >&2

# 4. The deployment must serve the site the way a Vercel build does: the home
# page prerendered, and its scripts from the shared immutable store. This is
# what the two flags above buy, and Vercel does not document them, so a change
# on its side fails here, on the Development deploy first. A preview lane is
# checked before its domains move. `--prod` has already moved production's, so
# a failure there leaves the workflow red over a live deployment: roll back.
# `vercel curl` passes the project's Deployment Protection with its automation
# bypass.
check="$(mktemp -d)"
trap 'rm -rf "$check"' EXIT
code="$(vercel curl / --deployment "$url" --yes -- -sS -D "$check/headers" -o "$check/home.html" -w '%{http_code}' 2>/dev/null | tail -n1)" || true
[ "$code" = 200 ] || { echo "::error::${url}/ answered HTTP ${code:-nothing}" >&2; exit 1; }
grep -qiE '^x-nextjs-prerender: *1' "$check/headers" || { echo "::error::${url}/ is not prerendered (no x-nextjs-prerender: 1)" >&2; exit 1; }
# grep exits 1 on no match, which pipefail would turn into an exit here.
count() { { grep -oE "$1" "$check/home.html" || true; } | wc -l | tr -d ' '; }
immutable="$(count 'src="/_next/static/immutable/[^"]+"')"
mutable="$(count 'src="/_next/static/chunks/[^"]+"')"
if [ "$immutable" = 0 ] || [ "$mutable" != 0 ]; then
  echo "::error::${url}/ loads ${immutable} scripts from /_next/static/immutable/ and ${mutable} from /_next/static/chunks/: the build lost Vercel's immutable static files" >&2
  exit 1
fi
echo "Checked ${url}/: prerendered, ${immutable} scripts from /_next/static/immutable/" >&2

# 5. The preview lanes' domains. `vercel deploy --prod` already assigned the
# production domains; Vercel does not promise to attach a git branch's domains
# to a CLI deployment, so main and staging are aliased explicitly. Through the
# REST API, not `vercel alias set`, which fails with CI's team-scoped token
# (vercel_api in web-lanes.sh).
if [ "$WEB_TARGET" = preview ] && [ "$alias_domains" = 1 ]; then
  id="$(vercel_api "/v13/deployments/${url#https://}" | jq -r '.id // empty')"
  [ -n "$id" ] || { echo "::error::could not read the deployment ID of ${url}" >&2; exit 1; }
  for domain in "${WEB_DOMAINS[@]}"; do
    printf '{"alias":"%s"}' "$domain" | vercel_api "/v2/deployments/${id}/aliases" -X POST --input - \
      | jq -e --arg d "$domain" '.alias == $d' >/dev/null \
      || { echo "::error::could not point ${domain} at ${url}" >&2; exit 1; }
    echo "Aliased ${domain} -> ${url}" >&2
  done
fi
echo "$url"
