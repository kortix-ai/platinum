#!/usr/bin/env bash
# The web app is built in CI and uploaded to Vercel prebuilt; Vercel runs no
# build. Drives the real scripts with stub CLIs:
#   infra/scripts/vercel-deploy-prebuilt.sh  what the build sees, what is uploaded, which domains move
#   infra/scripts/web-deploy-status.sh       when a lane counts as serving a commit's web inputs
#   infra/scripts/dispatch-and-wait.sh       how a promotion binds to and judges the web deploy
# and checks that deploy-web.yml's push filter lists exactly the web inputs.
set -uo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
DEPLOY="$root/infra/scripts/vercel-deploy-prebuilt.sh"
STATUS="$root/infra/scripts/web-deploy-status.sh"
WAIT="$root/infra/scripts/dispatch-and-wait.sh"
WF="$root/.github/workflows/deploy-web.yml"
fails=0
ok()  { printf '  ok   %s\n' "$1"; }
bad() { printf '  FAIL %s\n' "$1"; fails=$((fails + 1)); }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
CANARY=not-a-real-credential # stands in for VERCEL_TOKEN
URL="https://platinum-abc123-kortixai.vercel.app"

# The stub Vercel CLI. It logs each call, writes what `vercel pull` writes,
# records what `vercel build` sees, and answers `vercel curl` and `vercel api`
# from fixtures.
cat >"$T/vercel-stub.sh" <<'EOF'
#!/usr/bin/env bash
set -eo pipefail
cmd="$1"; shift
printf '%s %s\n' "$cmd" "$*" >>"$STUB_DIR/calls.log"
case "$cmd" in
  pull)
    env_name="$(printf '%s\n' "$@" | sed -n 's/^--environment=//p')"
    branch="$(printf '%s\n' "$@" | sed -n 's/^--git-branch=//p')"
    mkdir -p .vercel
    {
      echo 'KEEP="project"'
      [ -n "${STUB_NO_SITE_URL:-}" ] || echo "NEXT_PUBLIC_SITE_URL=\"https://${branch:-prod}.example\""
      echo "NEXT_PUBLIC_API_ORIGIN=\"https://api-${branch:-prod}.example\""
      # What vercel 65.14.0 writes for a Sensitive variable it cannot read.
      echo 'HIDDEN_FLAG="[SENSITIVE]"'
    } >".vercel/.env.$env_name.local"
    echo "pulled $env_name" ;;
  build)
    {
      echo "VERCEL=$VERCEL"
      echo "NEXT_ENABLE_ADAPTER=$NEXT_ENABLE_ADAPTER"
      echo "VERCEL_IMMUTABLE_STATIC_FILES_ENABLED=$VERCEL_IMMUTABLE_STATIC_FILES_ENABLED"
      echo "DEPLOYMENT_ID=$PLATINUM_VERCEL_DEPLOYMENT_ID"
      cat .vercel/.env.*.local
    } >"$STUB_DIR/build.env"
    echo "built" ;;
  deploy)
    echo "Uploading [====] 10 MB"
    echo "$STUB_URL" ;;
  curl)
    headers="" body=""
    while [ "$#" -gt 0 ]; do
      case "$1" in -D) headers="$2"; shift ;; -o) body="$2"; shift ;; esac
      shift
    done
    case "${STUB_PAGE:-good}" in
      good) printf 'HTTP/2 200\r\nx-nextjs-prerender: 1\r\n\r\n' >"$headers"
            echo '<script src="/_next/static/immutable/chunks/a.js"></script><script src="/_next/static/immutable/chunks/b.js"></script>' >"$body" ;;
      mutable) printf 'HTTP/2 200\r\nx-nextjs-prerender: 1\r\n\r\n' >"$headers"
            echo '<script src="/_next/static/chunks/a.js?dpl=p1"></script>' >"$body" ;;
      dynamic) printf 'HTTP/2 200\r\n\r\n' >"$headers"
            echo '<script src="/_next/static/immutable/chunks/a.js"></script>' >"$body" ;;
    esac
    echo 200 ;;
  api)
    path="${1%%\?*}"
    case "$path" in
      /v2/deployments/*/aliases)
        body="$(cat)"; echo "$body" >>"$STUB_DIR/aliases.log"
        if [ -n "${STUB_ALIAS_FAIL:-}" ]; then echo '{"error":{"code":"forbidden"}}'; else echo "$body"; fi ;;
      /v13/deployments/*.vercel.app) echo '{"id":"dpl_stub","url":"x"}' ;;
      *) f="$STUB_DIR/api/$(printf '%s' "$path" | tr '/' '_').json"
         [ -f "$f" ] || { echo "Error: Response Error (404)" >&2; exit 1; }
         cat "$f" ;;
    esac ;;
  alias|whoami) echo "Error: User not found." >&2; exit 1 ;;
esac
EOF

# A repository with three commits: A, then B (changes no web input), then C
# (changes docs/, a web input).
repo="$T/repo"
mkdir -p "$repo/apps/web" "$repo/docs"
git -C "$repo" init -q
echo page >"$repo/apps/web/page.tsx"; echo readme >"$repo/README.md"; echo doc >"$repo/docs/a.md"
g() { git -C "$repo" -c user.email=t@example.test -c user.name=t "$@"; }
g add -A; g commit -qm A; A="$(g rev-parse HEAD)"
echo more >>"$repo/README.md"; g commit -qam B; B="$(g rev-parse HEAD)"
echo more >>"$repo/docs/a.md"; g commit -qam C; C="$(g rev-parse HEAD)"

# run_deploy <case> <args...>: the deploy script in a fresh copy of the repo at C.
run_deploy() {
  local name="$1"; shift
  local dir="$T/$name"
  rm -rf "$dir"; git clone -q "$repo" "$dir/work"; mkdir -p "$dir/api"
  (cd "$dir/work" && env -i PATH="$PATH" HOME="$dir" STUB_DIR="$dir" STUB_URL="$URL" \
      VERCEL_CLI="bash $T/vercel-stub.sh" VERCEL_TOKEN="$CANARY" VERCEL_ORG_ID=team_x VERCEL_PROJECT_ID=prj_x \
      GITHUB_RUN_ID=42425195629 GITHUB_RUN_ATTEMPT=2 ${STUB_ENV:-} \
      bash "$DEPLOY" "$@" >"$dir/stdout" 2>"$dir/stderr")
  echo $? >"$dir/rc"
}
calls() { cat "$T/$1/calls.log" 2>/dev/null; }

echo "vercel-deploy-prebuilt.sh, main:"
run_deploy main main
check "exits 0" '[ "$(cat $T/main/rc)" = 0 ]'
check "prints only the deployment URL on stdout" '[ "$(cat $T/main/stdout)" = "$URL" ]'
check "pulls Preview for git branch main" '[ "$(calls main | sed -n 1p)" = "pull --yes --environment=preview --git-branch=main" ]'
check "builds a preview (no --prod)" '[ "$(calls main | sed -n 2p)" = "build --yes" ]'
check "uploads prebuilt as tgz with the commit and lane" '[ "$(calls main | sed -n 3p)" = "deploy --prebuilt --archive=tgz --yes --meta platinumWebCommit=$C --meta platinumWebLane=main" ]'
check "checks the deployment before moving domains" 'calls main | sed -n 4p | grep -q "^curl / --deployment $URL --yes -- "'
check "looks up the new deployment's ID" '[ "$(calls main | sed -n 5p)" = "api /v13/deployments/${URL#https://}?teamId=team_x --raw" ]'
check "aliases dev.platinum.dev and preview.platinum.dev through the API" '[ "$(calls main | grep -c "^api /v2/deployments/dpl_stub/aliases?teamId=team_x --raw -X POST --input -")" = 2 ] && [ "$(cat $T/main/aliases.log)" = "{\"alias\":\"dev.platinum.dev\"}
{\"alias\":\"preview.platinum.dev\"}" ]'
check "no command that needs a user token (--scope, alias set, whoami)" '! grep -qE -- "--scope|^alias |^whoami" "$T/main/calls.log" && ! calls main | grep "^api " | grep -qv "teamId=team_x"'
check "the token never reaches a command line" '! grep -qF "$CANARY" "$T/main/calls.log"'
check "the build sees VERCEL=1" 'grep -qx "VERCEL=1" $T/main/build.env'
check "the build sees NEXT_ENABLE_ADAPTER=1" 'grep -qx "NEXT_ENABLE_ADAPTER=1" $T/main/build.env'
check "the build sees VERCEL_IMMUTABLE_STATIC_FILES_ENABLED=1" 'grep -qx "VERCEL_IMMUTABLE_STATIC_FILES_ENABLED=1" $T/main/build.env'
check "the build keeps the project values" 'grep -qx "KEEP=\"project\"" $T/main/build.env && grep -qx "NEXT_PUBLIC_API_ORIGIN=\"https://api-main.example\"" $T/main/build.env'
check "the build does not inline a [SENSITIVE] placeholder" '! grep -q HIDDEN_FLAG $T/main/build.env && grep -q "the build does not get (the runtime does): HIDDEN_FLAG" $T/main/stderr'
id="$(sed -n 's/^DEPLOYMENT_ID=//p' "$T/main/build.env")"
check "a unique deployment ID: commit, lane, run, attempt" '[ "$id" = "p${C:0:12}-m-42425195629-2" ]'
check "the deployment ID fits Vercel's 32 characters and is no dpl_ ID" '[ "${#id}" -le 32 ] && [ "${id#dpl_}" = "$id" ]'
check "next.config.ts passes that ID to Next's deploymentId" 'grep -qF "deploymentId: process.env.PLATINUM_VERCEL_DEPLOYMENT_ID || undefined" "$root/apps/web/next.config.ts"'

echo "vercel-deploy-prebuilt.sh, staging and prod:"
run_deploy staging staging
check "staging pulls Preview for git branch staging" '[ "$(calls staging | sed -n 1p)" = "pull --yes --environment=preview --git-branch=staging" ]'
sid="$(sed -n 's/^DEPLOYMENT_ID=//p' "$T/staging/build.env")"
check "the same commit in the same run gets another ID per lane" '[ -n "$sid" ] && [ "$sid" != "$id" ]'
check "staging aliases staging.platinum.dev only" '[ "$(cat $T/staging/aliases.log)" = "{\"alias\":\"staging.platinum.dev\"}" ]'
run_deploy prod prod
check "prod exits 0" '[ "$(cat $T/prod/rc)" = 0 ]'
check "prod pulls Production, no branch" '[ "$(calls prod | sed -n 1p)" = "pull --yes --environment=production" ]'
check "prod builds with --prod" '[ "$(calls prod | sed -n 2p)" = "build --prod --yes" ]'
check "prod uploads with --prod" '[ "$(calls prod | sed -n 3p)" = "deploy --prebuilt --archive=tgz --yes --prod --meta platinumWebCommit=$C --meta platinumWebLane=prod" ]'
check "prod sets no alias (--prod assigns the production domains)" '[ ! -e $T/prod/aliases.log ]'

echo "vercel-deploy-prebuilt.sh, probes and refusals:"
run_deploy noalias main --no-alias
check "--no-alias uploads and moves no domain" '[ "$(cat $T/noalias/rc)" = 0 ] && calls noalias | grep -q "^deploy " && [ ! -e $T/noalias/aliases.log ]'
run_deploy buildonly prod --build-only
check "--build-only builds and uploads nothing" '[ "$(cat $T/buildonly/rc)" = 0 ] && calls buildonly | grep -q "^build " && ! calls buildonly | grep -qE "^(deploy|api|curl) "'
STUB_ENV="STUB_PAGE=mutable" run_deploy mutable main
check "scripts outside /_next/static/immutable/ fail before any alias" '[ "$(cat $T/mutable/rc)" = 1 ] && [ ! -e $T/mutable/aliases.log ] && grep -q "lost Vercel.s immutable static files" $T/mutable/stderr'
STUB_ENV="STUB_PAGE=dynamic" run_deploy dynamic main
check "a home page that is no longer prerendered fails before any alias" '[ "$(cat $T/dynamic/rc)" = 1 ] && [ ! -e $T/dynamic/aliases.log ]'
STUB_ENV="STUB_ALIAS_FAIL=1" run_deploy aliasfail main
check "an alias Vercel did not confirm fails the deploy" '[ "$(cat $T/aliasfail/rc)" = 1 ] && grep -q "could not point dev.platinum.dev" $T/aliasfail/stderr'
STUB_ENV="STUB_NO_SITE_URL=1" run_deploy nosite main
check "a pull without the lane's NEXT_PUBLIC_SITE_URL fails before the build" '[ "$(cat $T/nosite/rc)" = 1 ] && ! calls nosite | grep -q "^build "'
run_deploy badlane staging-2
check "an unknown lane is a usage error" '[ "$(cat $T/badlane/rc)" = 2 ] && [ ! -s $T/badlane/calls.log ]'
STUB_ENV="VERCEL_TOKEN=" run_deploy notoken main
check "no token, no pull" '[ "$(cat $T/notoken/rc)" != 0 ] && grep -q "VERCEL_TOKEN is required" $T/notoken/stderr && [ ! -s $T/notoken/calls.log ]'

echo "web-deploy-status.sh:"
# fixture <case> <domain> <deployment json>: what `vercel api` answers for the domain.
fixture() {
  local dir="$T/status-$1" id="dpl_$RANDOM$RANDOM"
  mkdir -p "$dir/api"
  echo "{\"alias\":\"$2\",\"deployment\":{\"id\":\"$id\"}}" >"$dir/api/_v4_aliases_$2.json"
  echo "$3" >"$dir/api/_v13_deployments_$id.json"
}
run_status() {
  local name="$1"; shift
  (cd "$repo" && env -i PATH="$PATH" HOME="$T" STUB_DIR="$T/status-$name" VERCEL_CLI="bash $T/vercel-stub.sh" \
      bash "$STATUS" "$@" >"$T/status-$name/out" 2>&1)
  echo $?
}
ci() { echo "{\"readyState\":\"$2\",\"url\":\"x.vercel.app\",\"source\":\"cli\",\"meta\":{\"platinumWebCommit\":\"$1\"}}"; }
git_built() { echo "{\"readyState\":\"READY\",\"url\":\"y.vercel.app\",\"source\":\"git\",\"meta\":{\"githubCommitSha\":\"$1\"}}"; }

fixture same staging.platinum.dev "$(ci "$C" READY)"
check "serving the commit itself: current" '[ "$(run_status same staging "$C")" = 0 ]'
fixture equiv staging.platinum.dev "$(ci "$A" READY)"
check "an older commit with the same web inputs: current" '[ "$(run_status equiv staging "$B")" = 0 ] && grep -q "current (same web inputs" $T/status-equiv/out'
fixture changed staging.platinum.dev "$(ci "$A" READY)"
check "web inputs changed since the served commit: stale" '[ "$(run_status changed staging "$C")" = 1 ] && grep -q "web inputs changed between" $T/status-changed/out'
fixture building staging.platinum.dev "$(ci "$C" BUILDING)"
check "a deployment that is not READY: stale" '[ "$(run_status building staging "$C")" = 1 ]'
fixture gitbuilt staging.platinum.dev "$(git_built "$C")"
check "a Vercel git build of the commit: current" '[ "$(run_status gitbuilt staging "$C")" = 0 ]'
check "...but not --ci-built, so CI still deploys the lane once" '[ "$(run_status gitbuilt staging "$C" --ci-built)" = 1 ] && grep -q "not built by deploy-web.yml" $T/status-gitbuilt/out'
fixture unknown staging.platinum.dev "$(ci 0123456789012345678901234567890123456789 READY)"
check "a served commit this repository does not have: stale" '[ "$(run_status unknown staging "$C")" = 1 ]'
fixture half dev.platinum.dev "$(ci "$C" READY)"
check "every domain of the lane is checked (preview.platinum.dev missing: error)" '[ "$(run_status half main "$C")" = 2 ]'
fixture both dev.platinum.dev "$(ci "$C" READY)"
id2="dpl_both2"; echo "{\"deployment\":{\"id\":\"$id2\"}}" >"$T/status-both/api/_v4_aliases_preview.platinum.dev.json"
ci "$A" READY >"$T/status-both/api/_v13_deployments_$id2.json"
check "one stale domain makes the lane stale" '[ "$(run_status both main "$C")" = 1 ]'
mkdir -p "$T/status-usage"
check "an unknown lane is a usage error" '[ "$(run_status usage qa "$C")" = 2 ]'
check "lookups name the team in the query, never --scope" '! grep -q -- "--scope" $T/status-same/calls.log && grep -q "^api /v4/aliases/staging.platinum.dev?teamId=team_6wPTUrLXccl65xQAtgxIFIt6 --raw" $T/status-same/calls.log'

echo "dispatch-and-wait.sh:"
mkdir -p "$T/gh/bin"
# The stub gh: runs from fixtures, through the script's own jq filter.
cat >"$T/gh/bin/gh" <<'EOF'
#!/usr/bin/env bash
echo "$*" >>"$GH_DIR/gh.log"
case "$1 $2" in
  "workflow run") exit 0 ;;
  "run list")
    expr=""; while [ "$#" -gt 0 ]; do [ "$1" = --jq ] && expr="$2"; shift; done
    jq -r "$expr" "$GH_DIR/runs.json" ;;
  "run view")
    case "$*" in
      *"--json status"*) n=$(cat "$GH_DIR/polls" 2>/dev/null || echo 0); echo $((n + 1)) >"$GH_DIR/polls"
                         [ "$n" -ge 1 ] && echo completed || echo in_progress ;;
      *"--json conclusion"*) echo "$GH_CONCLUSION" ;;
      *"--json url"*) echo "https://github.com/kortix-ai/platinum/actions/runs/$3" ;;
    esac ;;
  *) echo "unexpected gh $*" >&2; exit 9 ;;
esac
EOF
chmod +x "$T/gh/bin/gh"
# Runs: the right commit dispatched now (in the future of any clock), the same
# commit from an earlier dispatch, and another commit.
cat >"$T/gh/runs.json" <<EOF
[{"databaseId": 111, "headSha": "$C", "createdAt": "2000-01-01T00:00:00Z"},
 {"databaseId": 222, "headSha": "$A", "createdAt": "2999-01-01T00:00:00Z"},
 {"databaseId": 333, "headSha": "$C", "createdAt": "2999-01-01T00:00:00Z"}]
EOF
run_wait() {
  rm -f "$T/gh/polls" "$T/gh/gh.log"
  env -i PATH="$T/gh/bin:$PATH" GH_DIR="$T/gh" GH_CONCLUSION="$1" DISPATCH_POLL_SECONDS=1 \
    bash "$WAIT" deploy-web.yml staging "$C" 1 >"$T/gh/out" 2>"$T/gh/err"
  echo $?
}
check "dispatches on the lane ref" '[ "$(run_wait success)" = 0 ] && grep -qx "workflow run deploy-web.yml --ref staging" $T/gh/gh.log'
check "binds to this commit's run created after the dispatch" '[ "$(tail -n1 $T/gh/out)" = "https://github.com/kortix-ai/platinum/actions/runs/333" ]'
check "a failed web deploy fails the promotion" '[ "$(run_wait failure)" = 1 ] && grep -q "promoted but NOT verified" $T/gh/err'
check "a cancelled web deploy fails the promotion" '[ "$(run_wait cancelled)" = 1 ]'
check "never gh run watch" '! grep -q "gh run watch" <(sed "s/[[:space:]]*#.*$//" "$WAIT")'
check "a short sha is a usage error" '[ "$(env -i PATH="$T/gh/bin:$PATH" bash "$WAIT" deploy-web.yml staging abc123 1 >/dev/null 2>&1; echo $?)" = 2 ]'

echo "deploy-web.yml:"
# shellcheck source=infra/scripts/web-lanes.sh
. "$root/infra/scripts/web-lanes.sh"
want=""
for p in "${WEB_INPUTS[@]}"; do
  if [ -d "$root/$p" ]; then want+="$p/**"$'\n'; else want+="$p"$'\n'; fi
done
have="$(sed -n '/^  push:/,/^  workflow_dispatch:/p' "$WF" | sed -n "s/^      - '\(.*\)'$/\1/p")"
check "the push filter lists exactly WEB_INPUTS" '[ "$(sort <<<"$have")" = "$(sort <<<"${want%$'"'"'\n'"'"'}")" ]'
for p in "${WEB_INPUTS[@]}"; do
  check "web input $p exists" '[ -e "$root/$p" ]'
done
check "the push trigger covers main only" '[ "$(sed -n "/^  push:/,/^    paths:/p" "$WF" | grep branches)" = "    branches: [main]" ]'
check "the token is read only by the steps that use it" '! sed -n "/^    env:/,/^    steps:/p" "$WF" | grep -q VERCEL_TOKEN'
for lane in staging prod; do
  check "promote-$lane.yml waits for the $lane web deploy" 'grep -qF "dispatch-and-wait.sh deploy-web.yml $lane \"\$(git rev-parse HEAD)\"" "$root/.github/workflows/promote-$lane.yml"'
done

[ "$fails" -eq 0 ] && { echo "vercel-deploy-prebuilt: all passed"; exit 0; }
echo "vercel-deploy-prebuilt: $fails failed"
exit 1
