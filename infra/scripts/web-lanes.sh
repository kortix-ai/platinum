# shellcheck shell=bash
# The three web lanes, sourced by vercel-deploy-prebuilt.sh and
# web-deploy-status.sh so the deploy and the release check agree.
#
#   main    -> Vercel target preview,    env for git branch main    -> dev.platinum.dev, preview.platinum.dev
#   staging -> Vercel target preview,    env for git branch staging -> staging.platinum.dev
#   prod    -> Vercel target production                             -> platinum.dev, www.platinum.dev
#
# main and staging carry branch-scoped Preview values (NEXT_PUBLIC_SITE_URL,
# NEXT_PUBLIC_API_ORIGIN), so their build pulls the Preview environment for
# that git branch. `vercel deploy --prod` assigns the production domains; the
# preview domains are aliased by vercel-deploy-prebuilt.sh.

# Everything the web build reads, as git pathspecs. A commit that changes none
# of them produces the same site, so deploy-web.yml lists the same paths as its
# push filter (infra/test/vercel-deploy-prebuilt.test.sh checks that), and
# web-deploy-status.sh compares these paths between two commits.
#   apps/web                  the app
#   apps/api/src/api          control-plane routes reflected in /openapi.json -> /docs/api
#   apps/api/src/openapi      OpenAPI generator + schema registry rendered at /docs/api
#   docs                      apps/web/scripts/sync-docs.mjs copies it into the docs site
#   skills/platinum/SKILL.md  the same script publishes it under /.well-known/agent-skills
#   ptxp/install.sh           apps/web/app/ptxp/install.sh/route.ts serves it (force-static)
#   the build recipe          this file, the build script and the workflow
# shellcheck disable=SC2034 # used by the scripts that source this file
WEB_INPUTS=(
  apps/web
  apps/api/src/api
  apps/api/src/openapi
  docs
  skills/platinum/SKILL.md
  ptxp/install.sh
  infra/scripts/web-lanes.sh
  infra/scripts/vercel-deploy-prebuilt.sh
  .github/workflows/deploy-web.yml
)

# web_lane <main|staging|prod>: sets WEB_TARGET and WEB_DOMAINS.
web_lane() {
  case "${1:-}" in
    main) WEB_TARGET=preview; WEB_DOMAINS=(dev.platinum.dev preview.platinum.dev) ;;
    staging) WEB_TARGET=preview; WEB_DOMAINS=(staging.platinum.dev) ;;
    prod) WEB_TARGET=production; WEB_DOMAINS=(platinum.dev www.platinum.dev) ;;
    *) return 1 ;;
  esac
}

# The Vercel CLI, pinned so the CLI that builds is the CLI that uploads. A
# custom deploymentId (Skew Protection on a prebuilt deploy) needs > 50.3.3.
# It reads VERCEL_TOKEN from the environment: the token never goes in argv.
read -r -a WEB_VERCEL_CLI <<<"${VERCEL_CLI:-npx --yes vercel@65.14.0}"
vercel() { "${WEB_VERCEL_CLI[@]}" "$@"; }

# vercel_api <path> [flags]: a Vercel REST call in the Kortix AI Corp team
# (VERCEL_ORG_ID in CI). The team goes in the query, never --scope: CI's
# VERCEL_TOKEN is scoped to the team and cannot read its own user, so every CLI
# command that resolves a scope or loads the user (`--scope`, `whoami`,
# `alias set`) fails with "User not found" (probe run 42858616702).
# `vercel api` with ?teamId= in the path works.
vercel_api() {
  local path="$1" team="${VERCEL_ORG_ID:-team_6wPTUrLXccl65xQAtgxIFIt6}"
  shift
  case "$path" in *\?*) path="${path}&teamId=${team}" ;; *) path="${path}?teamId=${team}" ;; esac
  vercel api "$path" --raw "$@"
}
