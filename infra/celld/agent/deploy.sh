#!/usr/bin/env bash
# DEPLOY AN AGENT ONTO PLATINUM. Two sandboxes and one bucket write.
#
#   1. the WORKSPACE — an ordinary microVM from pt-agent-daemon.spec.json. It has
#      the shell, the filesystem and the compilers. Nothing about it is special;
#      it is a normal Platinum template.
#   2. the CELL — runtime `cell`, from ../pt-celld.spec.json. celld and nothing
#      else: the agent code is NOT in this image.
#   3. the WORKER — `celld deploy` writes the bundle to the org's bucket prefix,
#      where every cell in the org picks it up at startup.
#
# That split is the point. The image is the runtime; the agent is data in the
# bucket. Shipping new agent code is a bucket write, not an image build — and
# (RUNBOOK.md §redeploy) it does NOT reach a cell that is already running, which
# is why step 3 comes with a restart, not a hope.
#
# STATUS: written against the documented APIs and NOT yet run end to end. celld
# is not on any deployed environment right now — the cell runtime was reverted
# off main — so this has no environment to run against. Every command below is
# the one the docs specify; none of it is measured. Treat it accordingly.
set -euo pipefail
cd "$(dirname "$0")"

: "${PT_API_URL:?PT_API_URL is required, e.g. https://api-dev.platinum.dev}"
: "${PT_TOKEN:?PT_TOKEN is required}"
: "${PT_BUCKET:?PT_BUCKET is required, e.g. s3://daytonah}"
: "${PT_ORG_ID:?PT_ORG_ID is required — it is the bucket prefix the gateway scopes to}"
S3_ENDPOINT=${S3_ENDPOINT:-https://s3.fr-par.scw.cloud}
S3_REGION=${S3_REGION:-fr-par}
TOOL_TOKEN=${TOOL_TOKEN:-$(head -c 32 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9' | head -c 32)}

api() { curl -sS -H "Authorization: Bearer ${PT_TOKEN}" -H 'content-type: application/json' "$@"; }

echo "== 1. workspace template =="
npm run --silent spec
TPL=$(api -X POST "${PT_API_URL}/v1/templates/from-spec" -d @pt-agent-daemon.spec.json \
      | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))")
[ -n "$TPL" ] || { echo "template build did not return an id"; exit 1; }
echo "   template: $TPL"

echo "== 2. workspace sandbox =="
# The daemon runs commands, so its port is NOT public: the cell reaches it over
# the org's private network. Exposing 7070 publicly would put a shell on the
# internet behind one bearer token.
WS=$(api -X POST "${PT_API_URL}/v1/sandboxes" \
      -d "{\"templateId\":\"${TPL}\",\"envVars\":{\"TOKEN\":\"${TOOL_TOKEN}\"}}" \
      | python3 -c "import sys,json;d=json.load(sys.stdin);print(d.get('id',''))")
[ -n "$WS" ] || { echo "workspace sandbox was not created"; exit 1; }
WS_IP=$(api "${PT_API_URL}/v1/sandboxes/${WS}" | python3 -c "import sys,json;print(json.load(sys.stdin).get('internalIp',''))")
echo "   workspace: $WS at ${WS_IP:-<no internal ip yet>}"

echo "== 3. the cell =="
# No credentials in this request, deliberately: the host mints the sandbox its
# own S3 identity and points CELLD_ENDPOINT at the on-host gateway, which holds
# the provider key and applies the org prefix. Passing AWS_* here would hand the
# sandbox the whole bucket — see ../CREDENTIALS.md.
CELL=$(api -X POST "${PT_API_URL}/v1/sandboxes" \
        -d "{\"image\": $(cat ../pt-celld.spec.json), \"exposed_ports\": [8080]}" \
        | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))")
[ -n "$CELL" ] || { echo "cell sandbox was not created"; exit 1; }
echo "   cell: $CELL"

echo "== 4. the agent bundle =="
npm run --silent build
# The daemon URL is baked into the deployment, so the workspace must exist first.
python3 - "$WS_IP" "$TOOL_TOKEN" <<'PY'
import json, sys
cfg = json.load(open("wrangler.json"))
cfg.setdefault("vars", {})
cfg["vars"]["TOOL_DAEMON_URL"] = f"http://{sys.argv[1]}:7070"
cfg["vars"]["TOOL_DAEMON_TOKEN"] = sys.argv[2]
json.dump(cfg, open("wrangler.json", "w"), indent=2)
print("   wrangler.json points at the workspace")
PY
celld deploy . --bucket "${PT_BUCKET}/orgs/${PT_ORG_ID}" \
  --endpoint "${S3_ENDPOINT}" --region "${S3_REGION}"

echo "== 5. restart the cell so it loads the deployment =="
# Nodes load a deployment AT STARTUP. A cell that was already running keeps
# serving the old bundle, silently — the failure mode RUNBOOK.md documents.
api -X POST "${PT_API_URL}/v1/sandboxes/${CELL}/stop"  >/dev/null
api -X POST "${PT_API_URL}/v1/sandboxes/${CELL}/start" >/dev/null

echo
echo "cell     ${CELL}"
echo "workspace ${WS}"
echo "prompt it:"
echo "  curl -X POST \"\$PREVIEW_URL/prompt?c=session-1\" -H 'content-type: application/json' -d '{\"text\":\"hello\"}'"
