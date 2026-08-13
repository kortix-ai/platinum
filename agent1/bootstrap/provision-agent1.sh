#!/usr/bin/env bash
# provision-agent1.sh — stand up the ENTIRE standalone agent1 cell on Scaleway,
# from an empty organization to a deployed, self-testing control plane, with one
# command. Idempotent: every resource is found-by-name before it is created, so
# re-running resumes rather than duplicates.
#
# This is the "full standalone business" button. It creates a SEPARATE Scaleway
# project so the lane's blast radius is its own — its API key cannot touch dev,
# staging, or prod resources.
#
# ─────────────────────────────────────────────────────────────────────────────
# WHAT YOU NEED (one credential this script cannot mint for itself):
#   An ORGANIZATION-level Scaleway API key with IAM permission (to create the
#   project + a scoped application key). The dev/staging/prod keys are
#   project-scoped and CANNOT create projects — that is by design.
#
#   export SCW_ORG_SECRET_KEY=...        # org-level secret key (IAM manager)
#   export SCW_DEFAULT_ORGANIZATION_ID=7b698f3e-1ddd-4336-8fb8-526dc1931d9a
#
# OPTIONAL:
#   export CLOUDFLARE_API_TOKEN=...      # Zone DNS Edit on platinum.dev; without
#                                        # it, DNS records are PRINTED not applied
#   export PT_AGENT1_REGION=fr-par       # default fr-par
#   export PT_AGENT1_CP_TYPE=PRO2-S      # control-plane instance SKU
#   export PT_AGENT1_HOST_OFFER=EM-I     # bare-metal sandbox host offer (substring match)
#   export PT_AGENT1_SSH_KEY=~/.ssh/platinum_agent1_ed25519   # created if absent
#
# SPEND GATE: creating the instance + bare-metal host costs real money
# (~€150–250/mo depending on SKU). Those phases refuse to run unless you pass:
#   export PT_AGENT1_CONFIRM_SPEND=yes
# Everything before them (project, IAM, key, network, bucket) is free/cheap and
# runs without the gate, so you can stage the account and inspect before buying.
#
# Usage:
#   agent1/bootstrap/provision-agent1.sh                 # run all ready phases
#   agent1/bootstrap/provision-agent1.sh --dry-run       # print the plan, touch nothing
#   agent1/bootstrap/provision-agent1.sh --only network  # one phase
#   agent1/bootstrap/provision-agent1.sh --from cp        # resume from a phase
#
# Phases, in order:
#   project → iam → sshkey → network → bucket → cp → host → dns → env → deploy → preview → verify
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"
STATE_DIR="$REPO_ROOT/agent1/state/provision"
mkdir -p "$STATE_DIR"

REGION="${PT_AGENT1_REGION:-fr-par}"
ZONE="${PT_AGENT1_ZONE:-${REGION}-2}"
CP_TYPE="${PT_AGENT1_CP_TYPE:-PRO2-S}"
HOST_OFFER="${PT_AGENT1_HOST_OFFER:-EM-I}"
SSH_KEY="${PT_AGENT1_SSH_KEY:-$HOME/.ssh/platinum_agent1_ed25519}"
PROJECT_NAME="platinum-agent1"
BUCKET="platinum-agent1"
PN_NAME="agent1-pn"
CP_NAME="agent1-cp"
HOST_NAME="agent1-host"
DOMAIN="platinum.dev"

DRY=0; ONLY=""; FROM=""
while [ $# -gt 0 ]; do case "$1" in
  --dry-run) DRY=1;;
  --only) ONLY="$2"; shift;;
  --from) FROM="$2"; shift;;
  *) echo "unknown arg: $1" >&2; exit 2;;
esac; shift; done

c()  { printf '\033[36m▶ %s\033[0m\n' "$*" >&2; }
ok() { printf '\033[32m✓ %s\033[0m\n' "$*" >&2; }
warn(){ printf '\033[33m! %s\033[0m\n' "$*" >&2; }
die(){ printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }
save(){ printf '%s' "$2" > "$STATE_DIR/$1"; }
load(){ cat "$STATE_DIR/$1" 2>/dev/null || true; }

command -v scw >/dev/null || die "scw CLI not installed (brew install scw)"
: "${SCW_DEFAULT_ORGANIZATION_ID:?set SCW_DEFAULT_ORGANIZATION_ID}"
: "${SCW_ORG_SECRET_KEY:?set SCW_ORG_SECRET_KEY (an IAM-capable org key — the dev key is project-scoped and cannot create projects)}"

# All org-scoped calls use the org key. Once the project key is minted (iam
# phase), resource calls switch to it via SCW_SECRET_KEY/SCW_ACCESS_KEY so every
# resource is billed and scoped to the agent1 project.
export SCW_SECRET_KEY="$SCW_ORG_SECRET_KEY"
export SCW_ACCESS_KEY="${SCW_ORG_ACCESS_KEY:-$SCW_ACCESS_KEY}"

phase_enabled() {
  local p="$1"
  [ -n "$ONLY" ] && { [ "$ONLY" = "$p" ] && return 0 || return 1; }
  if [ -n "$FROM" ]; then
    local order="project iam sshkey network bucket cp host dns env deploy preview verify"
    [[ " ${order#*$FROM} " == *" $p "* || "$FROM" == "$p" ]] && return 0 || return 1
  fi
  return 0
}
spend_ok() { [ "${PT_AGENT1_CONFIRM_SPEND:-no}" = "yes" ] || die "phase '$1' spends real money — re-run with PT_AGENT1_CONFIRM_SPEND=yes"; }
run() { if [ "$DRY" = 1 ]; then echo "  DRY: $*" >&2; else eval "$@"; fi; }

banner() {
  cat >&2 <<EOF
─────────────────────────────────────────────────────────────
 agent1 cell provisioner  (org ${SCW_DEFAULT_ORGANIZATION_ID})
   region=$REGION zone=$ZONE  cp=$CP_TYPE  host=$HOST_OFFER
   project=$PROJECT_NAME  bucket=$BUCKET  domain=agent1-api.$DOMAIN
   dry-run=$DRY  spend-confirmed=${PT_AGENT1_CONFIRM_SPEND:-no}
─────────────────────────────────────────────────────────────
EOF
}

# ── project ──────────────────────────────────────────────────────────────────
do_project() {
  c "project: ensure $PROJECT_NAME"
  local pid; pid=$(scw account project list name="$PROJECT_NAME" -o json 2>/dev/null \
    | python3 -c 'import json,sys;ps=json.load(sys.stdin);ps=ps if isinstance(ps,list) else ps.get("projects",[]);print(ps[0]["id"] if ps else "")' 2>/dev/null || true)
  if [ -z "$pid" ]; then
    [ "$DRY" = 1 ] && { echo "  DRY: scw account project create name=$PROJECT_NAME" >&2; return; }
    pid=$(scw account project create name="$PROJECT_NAME" description="Platinum agent1 — 24/7 continual-harness lane" -o json | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
  fi
  save project_id "$pid"; ok "project $pid"
}

# ── iam: application + policy scoped to the project + api key ─────────────────
do_iam() {
  local pid; pid=$(load project_id); [ -n "$pid" ] || [ "$DRY" = 1 ] || die "no project_id — run the project phase first"; pid="${pid:-DRY-project}"
  c "iam: application + project-scoped policy + api key"
  local app; app=$(scw iam application list name=agent1-provisioner -o json 2>/dev/null \
    | python3 -c 'import json,sys;a=json.load(sys.stdin);a=a if isinstance(a,list) else a.get("applications",[]);print(a[0]["id"] if a else "")' || true)
  if [ -z "$app" ]; then
    [ "$DRY" = 1 ] && { echo "  DRY: scw iam application create name=agent1-provisioner" >&2; }
    [ "$DRY" = 1 ] || app=$(scw iam application create name=agent1-provisioner description="agent1 lane resource manager" -o json | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
  fi
  save app_id "$app"
  # Least-privilege-ish for a lane manager: compute + bare-metal + object +
  # private-network, ALL restricted to the agent1 project only.
  if [ "$DRY" != 1 ] && [ -z "$(scw iam policy list application-id="$app" -o json 2>/dev/null | python3 -c 'import json,sys;p=json.load(sys.stdin);p=p if isinstance(p,list) else p.get("policies",[]);print(p[0]["id"] if p else "")')" ]; then
    scw iam policy create name=agent1-lane application-id="$app" \
      rules.0.project-ids.0="$pid" \
      rules.0.permission-set-names.0=InstancesFullAccess \
      rules.0.permission-set-names.1=ElasticMetalFullAccess \
      rules.0.permission-set-names.2=ObjectStorageFullAccess \
      rules.0.permission-set-names.3=PrivateNetworksFullAccess \
      rules.0.permission-set-names.4=VPCFullAccess >/dev/null
  fi
  # The API key is a secret — mint it, capture BOTH halves, store 0600 for the
  # env phase, never echo the secret to stdout.
  local keyfile="$STATE_DIR/agent1_scw_key.json"
  if [ ! -s "$keyfile" ]; then
    [ "$DRY" = 1 ] && { echo "  DRY: scw iam api-key create application-id=$app  (mints SCW_ACCESS_KEY/SECRET_KEY)" >&2; return; }
    umask 077; scw iam api-key create application-id="$app" description="agent1 lane key" -o json > "$keyfile"
  fi
  save scw_access_key "$(python3 -c 'import json;print(json.load(open("'"$keyfile"'"))["access_key"])')"
  save scw_secret_key "$(python3 -c 'import json;print(json.load(open("'"$keyfile"'")).get("secret_key",""))')"
  ok "iam ready — resource calls now use the agent1 project key"
}

# Switch resource-plane calls to the minted project key (falls back to org key
# in dry-run before the key exists).
use_project_key() {
  local ak sk; ak=$(load scw_access_key); sk=$(load scw_secret_key)
  [ -n "$sk" ] && { export SCW_ACCESS_KEY="$ak" SCW_SECRET_KEY="$sk"; }
  export SCW_DEFAULT_PROJECT_ID="$(load project_id)"
}

# ── ssh key ──────────────────────────────────────────────────────────────────
do_sshkey() {
  c "sshkey: ensure local key + register public half in the project"
  if [ ! -f "$SSH_KEY" ]; then
    [ "$DRY" = 1 ] && echo "  DRY: ssh-keygen -t ed25519 -f $SSH_KEY -N ''" >&2 \
      || ssh-keygen -t ed25519 -f "$SSH_KEY" -N '' -C agent1-lane >/dev/null
  fi
  use_project_key
  local pub; pub=$( [ -f "$SSH_KEY.pub" ] && cat "$SSH_KEY.pub" || echo "<pubkey>")
  if [ "$DRY" != 1 ]; then
    local have; have=$(scw iam ssh-key list -o json 2>/dev/null | python3 -c "import json,sys;k=json.load(sys.stdin);k=k if isinstance(k,list) else k.get('ssh_keys',[]);print(any('agent1' in (x.get('name') or '') for x in k))")
    [ "$have" = True ] || scw iam ssh-key create name=agent1-lane public-key="$pub" project-id="$(load project_id)" >/dev/null 2>&1 || true
  fi
  ok "sshkey ready ($SSH_KEY)"
}

# ── network ──────────────────────────────────────────────────────────────────
do_network() {
  use_project_key
  c "network: ensure VPC private network $PN_NAME"
  [ "$DRY" = 1 ] && { echo "  DRY: scw vpc private-network create name=$PN_NAME region=$REGION" >&2; return; }
  local pn; pn=$(scw vpc private-network list name="$PN_NAME" region="$REGION" -o json 2>/dev/null | python3 -c 'import json,sys;p=json.load(sys.stdin);p=p if isinstance(p,list) else p.get("private_networks",[]);print(p[0]["id"] if p else "")' || true)
  [ -n "$pn" ] || pn=$(scw vpc private-network create name="$PN_NAME" region="$REGION" project-id="$(load project_id)" -o json | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
  save pn_id "$pn"; ok "private-network $pn"
}

# ── bucket ───────────────────────────────────────────────────────────────────
do_bucket() {
  use_project_key
  c "bucket: ensure Object Storage $BUCKET in $REGION"
  [ "$DRY" = 1 ] && { echo "  DRY: scw object bucket create name=$BUCKET region=$REGION" >&2; return; }
  scw object bucket create name="$BUCKET" region="$REGION" 2>/dev/null || warn "bucket exists or create skipped"
  ok "bucket $BUCKET (endpoint https://s3.$REGION.scw.cloud)"
}

# ── cp instance ──────────────────────────────────────────────────────────────
do_cp() {
  spend_ok cp; use_project_key
  c "cp: ensure $CP_NAME ($CP_TYPE, $ZONE)"
  local id ip
  id=$(scw instance server list zone="$ZONE" name="$CP_NAME" -o json 2>/dev/null | python3 -c 'import json,sys;s=json.load(sys.stdin);s=s if isinstance(s,list) else s.get("servers",[]);print(s[0]["id"] if s else "")' || true)
  if [ -z "$id" ]; then
    [ "$DRY" = 1 ] && { echo "  DRY: scw instance server create type=$CP_TYPE image=ubuntu_noble name=$CP_NAME zone=$ZONE ip=new" >&2; return; }
    id=$(scw instance server create type="$CP_TYPE" image=ubuntu_noble name="$CP_NAME" zone="$ZONE" \
         project-id="$(load project_id)" ip=new tags.0=agent1 tags.1=control-plane -o json | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
    scw instance server action zone="$ZONE" "$id" action=poweron >/dev/null 2>&1 || true
  fi
  save cp_id "$id"
  c "cp: wait for running + public IP"
  for _ in $(seq 1 40); do
    ip=$(scw instance server get "$id" zone="$ZONE" -o json 2>/dev/null | python3 -c 'import json,sys;d=json.load(sys.stdin);print((d.get("public_ip") or {}).get("address") or "")' || true)
    [ -n "$ip" ] && break; sleep 6
  done
  [ -n "$ip" ] || die "cp never got a public IP"
  save cp_ip "$ip"; ok "cp $id @ $ip"
}

# ── bare-metal host ──────────────────────────────────────────────────────────
do_host() {
  spend_ok host; use_project_key
  c "host: resolve $HOST_OFFER bare-metal offer in $ZONE"
  [ "$DRY" = 1 ] && { echo "  DRY: scw baremetal server create offer=<$HOST_OFFER…> os=ubuntu_24.04 name=$HOST_NAME zone=$ZONE" >&2; return; }
  local offer; offer=$(scw baremetal offer list zone="$ZONE" -o json 2>/dev/null | python3 -c "
import json,sys
o=json.load(sys.stdin); o=o if isinstance(o,list) else o.get('offers',[])
cand=[x for x in o if '$HOST_OFFER' in (x.get('name') or '') and x.get('stock','')!='empty' and x.get('enable')!=False]
print(cand[0]['id'] if cand else '')")
  [ -n "$offer" ] || die "no available $HOST_OFFER offer in $ZONE (check stock / try another zone)"
  local osid; osid=$(scw baremetal os list zone="$ZONE" -o json 2>/dev/null | python3 -c "
import json,sys
o=json.load(sys.stdin); o=o if isinstance(o,list) else o.get('os',[])
u=[x for x in o if 'ubuntu' in (x.get('name','').lower()) and '24' in x.get('version','')]
print(u[0]['id'] if u else '')")
  local kid; kid=$(scw iam ssh-key list -o json 2>/dev/null | python3 -c "import json,sys;k=json.load(sys.stdin);k=k if isinstance(k,list) else k.get('ssh_keys',[]);a=[x for x in k if 'agent1' in (x.get('name') or '')];print(a[0]['id'] if a else '')")
  local id; id=$(scw baremetal server list zone="$ZONE" name="$HOST_NAME" -o json 2>/dev/null | python3 -c 'import json,sys;s=json.load(sys.stdin);s=s if isinstance(s,list) else s.get("servers",[]);print(s[0]["id"] if s else "")' || true)
  if [ -z "$id" ]; then
    id=$(scw baremetal server create offer-id="$offer" os-id="$osid" name="$HOST_NAME" zone="$ZONE" \
         project-id="$(load project_id)" ssh-key-ids.0="$kid" install.hostname="$HOST_NAME" -o json | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
  fi
  save host_id "$id"
  c "host: wait for delivery + IP (bare-metal install takes minutes)"
  local ip=""
  for _ in $(seq 1 60); do
    ip=$(scw baremetal server get "$id" zone="$ZONE" -o json 2>/dev/null | python3 -c 'import json,sys;d=json.load(sys.stdin);ips=d.get("ips",[]);print(ips[0]["address"] if ips else "")' || true)
    [ -n "$ip" ] && break; sleep 20
  done
  [ -n "$ip" ] || warn "host has no IP yet — re-run --only host to resume"
  save host_ip "$ip"; ok "host $id @ ${ip:-pending}"
}

# ── dns ──────────────────────────────────────────────────────────────────────
do_dns() {
  local cpip; cpip=$(load cp_ip)
  c "dns: API + preview gateway → $cpip"
  cat >&2 <<EOF
  Required Cloudflare records (zone $DOMAIN):
    A     agent1-api              $cpip                 (proxied)
    A     agent1                  $cpip                 (proxied)
    A     *.sbx-agent1            $cpip                 (DNS-ONLY — CP Caddy terminates TLS)
    A     *.eu-west.sbx-agent1    $cpip                 (DNS-ONLY — regional preview URLs)
EOF
  if [ -n "${CLOUDFLARE_API_TOKEN:-}" ] && [ "$DRY" != 1 ]; then
    c "dns: applying via Cloudflare API"
    local zid; zid=$(curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
      "https://api.cloudflare.com/client/v4/zones?name=$DOMAIN" | python3 -c 'import json,sys;print(json.load(sys.stdin)["result"][0]["id"])')
    cf_upsert() { # name ip proxied
      local name="$1" ip="$2" prox="$3"
      local rid; rid=$(curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
        "https://api.cloudflare.com/client/v4/zones/$zid/dns_records?name=$name.$DOMAIN&type=A" | python3 -c 'import json,sys;r=json.load(sys.stdin)["result"];print(r[0]["id"] if r else "")')
      local body="{\"type\":\"A\",\"name\":\"$name\",\"content\":\"$ip\",\"proxied\":$prox,\"ttl\":1}"
      if [ -n "$rid" ]; then
        curl -fsS -X PUT -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H 'Content-Type: application/json' \
          "https://api.cloudflare.com/client/v4/zones/$zid/dns_records/$rid" -d "$body" >/dev/null
      else
        curl -fsS -X POST -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H 'Content-Type: application/json' \
          "https://api.cloudflare.com/client/v4/zones/$zid/dns_records" -d "$body" >/dev/null
      fi
      ok "dns $name.$DOMAIN → $ip"
    }
    [ -n "$cpip" ] && { cf_upsert agent1-api "$cpip" true; cf_upsert agent1 "$cpip" true; }
    [ -n "$cpip" ] && {
      cf_upsert '*.sbx-agent1' "$cpip" false
      cf_upsert '*.eu-west.sbx-agent1' "$cpip" false
    }
  else
    warn "CLOUDFLARE_API_TOKEN not set — records printed above, add them manually"
  fi
}

# ── env: write real values back into .env.agent1 (ciphertext) ────────────────
do_env() {
  c "env: fold provisioned values into apps/api/.env.agent1 (ciphertext)"
  # Object Storage credentials = the project API key (Scaleway S3 uses IAM keys).
  local ak sk cpip dburl
  ak=$(load scw_access_key); sk=$(load scw_secret_key); cpip=$(load cp_ip)
  # On-box Postgres to start (bootstrap installs PG16); the harness's durability
  # objective earns managed PG later. Password is generated on the CP in do_cp
  # bootstrap; here we point DATABASE_URL at loopback on the CP.
  dburl="postgresql://platinum_admin@127.0.0.1:5432/platinum_agent1"
  if [ "$DRY" = 1 ]; then echo "  DRY: env.sh set agent1 {SCW_*,PT_S3_*,DATABASE_URL,SCW_PROJECT_ID}" >&2; return; fi
  bash infra/env.sh set agent1 SCW_ACCESS_KEY "$ak"
  bash infra/env.sh set agent1 SCW_SECRET_KEY "$sk"
  bash infra/env.sh set agent1 SCW_PROJECT_ID "$(load project_id)"
  bash infra/env.sh set agent1 SCW_ORG_ID "$SCW_DEFAULT_ORGANIZATION_ID"
  bash infra/env.sh set agent1 PT_S3_ACCESS_KEY "$ak"
  bash infra/env.sh set agent1 PT_S3_SECRET_KEY "$sk"
  # Reuse the browser-trusted CP wildcard for the e2b-compatible API/envd
  # hosts. Both host shapes are one label below this domain and therefore fit
  # the same DNS/TLS boundary as native previews.
  bash infra/env.sh set agent1 PT_E2B_DOMAIN "sbx-agent1.$DOMAIN"
  bash infra/env.sh check
  ok "env folded + isolation check passed — commit the ciphertext"
}

# ── deploy: bootstrap CP, render env, migrate, systemd, host-install ─────────
do_deploy() {
  local cpip; cpip=$(load cp_ip); local hostip; hostip=$(load host_ip)
  [ -n "$cpip" ] || [ "$DRY" = 1 ] || die "no cp_ip — run cp phase first"
  c "deploy: bootstrap $CP_NAME then blue-green deploy agent1"
  if [ "$DRY" = 1 ]; then
    echo "  DRY: ssh root@$cpip bash infra/01-bootstrap.sh (PT_HOST_ROLE=cp) + PG create" >&2
    echo "  DRY: PT_AGENT1_CP_SSH=$cpip infra/deploy-bundle.sh $CP_NAME" >&2
    echo "  DRY: host-install.sh on $hostip pointed at https://agent1-api.$DOMAIN" >&2
    return
  fi
  local S="ssh -i $SSH_KEY -o StrictHostKeyChecking=accept-new root@$cpip"
  c "deploy: rsync repo + 01-bootstrap.sh (Ubuntu base, PG16, systemd, Caddy)"
  rsync -az --delete -e "ssh -i $SSH_KEY -o StrictHostKeyChecking=accept-new" \
    --exclude node_modules --exclude .git --exclude dist --exclude '*.png' \
    apps packages hosts infra scripts root@"$cpip":/opt/platinum/
  $S 'PT_HOST_ROLE=cp bash /opt/platinum/infra/01-bootstrap.sh' 2>&1 | tail -8 >&2 || warn "bootstrap returned nonzero — inspect on box"
  $S "runuser -u postgres -- psql -tc \"SELECT 1 FROM pg_database WHERE datname='platinum_agent1'\" | grep -q 1 || runuser -u postgres -- createdb platinum_agent1" 2>/dev/null || true
  c "deploy: render env + blue-green swap via deploy-bundle.sh"
  # Requires DOTENV_PRIVATE_KEY_AGENT1 in the local .env.keys (it is, post-provision).
  cat >> ~/.ssh/config <<EOF
Host $CP_NAME
  HostName $cpip
  User root
  IdentityFile $SSH_KEY
  StrictHostKeyChecking accept-new
EOF
  PT_AGENT1_CP_SSH="$CP_NAME" infra/deploy-bundle.sh "$CP_NAME" 2>&1 | tail -12 >&2
  c "deploy: enable agent1 PostgreSQL WAL archive + PITR base backups"
  $S 'bash /opt/platinum/infra/postgres-pitr.sh install' 2>&1 | tail -12 >&2
  if [ -n "$hostip" ]; then
    c "deploy: join sandbox host $hostip to the lane"
    warn "run the host-install one-liner from agent1-api.$DOMAIN once DNS + a bootstrap token exist (docs/agent1.md §host)"
  fi
  ok "deploy done"
}

# ── preview: public TLS + stable multi-host routing through the CP ─────────────────
do_preview() {
  local cpip; cpip=$(load cp_ip)
  [ -n "$cpip" ] || [ "$DRY" = 1 ] || die "no cp_ip — run cp phase first"
  c "preview: public wildcard TLS + CP-routed multi-host gateway"
  if [ "$DRY" = 1 ]; then
    echo "  DRY: pipe CLOUDFLARE_API_TOKEN over stdin to configure-preview-gateway.sh on $CP_NAME" >&2
    return
  fi
  : "${CLOUDFLARE_API_TOKEN:?preview phase needs a scoped platinum.dev DNS Edit token}"
  rsync -az -e "ssh -i $SSH_KEY -o StrictHostKeyChecking=accept-new" \
    infra/configure-preview-gateway.sh root@"$cpip":/opt/platinum/infra/
  printf '%s\n' "$CLOUDFLARE_API_TOKEN" | ssh -i "$SSH_KEY" -o StrictHostKeyChecking=accept-new root@"$cpip" \
    "PT_PREVIEW_API_DOMAIN=agent1-api.$DOMAIN PT_PREVIEW_SBX_DOMAIN=sbx-agent1.$DOMAIN PT_PREVIEW_REGION=eu-west PT_PREVIEW_ACME_EMAIL=marko@kortix.ai bash /opt/platinum/infra/configure-preview-gateway.sh"
  ok "preview gateway configured"
}

# ── verify ───────────────────────────────────────────────────────────────────
do_verify() {
  c "verify: health + smoke + first bench"
  if [ "$DRY" = 1 ]; then echo "  DRY: curl /health ; run-verify smoke ; bench --lane agent1" >&2; return; fi
  curl -fsS "https://agent1-api.$DOMAIN/health" >&2 && ok "health OK" || warn "health not answering yet (DNS/TLS propagation)"
  bun agent1/run-verify.ts --lane agent1 --suite smoke 2>&1 | tail -4 >&2 || warn "smoke needs the lane fully up"
  ok "verify attempted — see reports/agent1/"
}

banner
for p in project iam sshkey network bucket cp host dns env deploy preview verify; do
  phase_enabled "$p" || continue
  "do_$p"
done
ok "provision-agent1 complete for the phases that ran. State: $STATE_DIR"
