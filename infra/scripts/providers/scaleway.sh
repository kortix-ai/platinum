#!/usr/bin/env bash
# Scaleway provisioner. Same contract as providers/aws.sh:
#
# Env in:
#   SCW_SECRET_KEY, SCW_PROJECT_ID
#   PROVIDER_SKU            (e.g. L4-1-24G)
#   PROVIDER_REGION         (e.g. fr-par-2)
#   PT_API_URL, PT_BOOTSTRAP_TOKEN, PT_ADMIN_TOKEN, PROVIDER_ID
#   PT_SCW_SSH_KEY_PATH    (local .pem-or-ed25519 path, default ~/.ssh/platinum_ed25519)
#
# Stdout (last line): {"instance_id":"...","public_ip":"...","region":"...","provider":"scaleway"}
#
# Known limitation (NOT a script bug — see scripts/scaleway-gpu-provision.sh
# comment): Scaleway Instance GPU SKUs (L4 / L40S / H100-*) do NOT expose
# IOMMU to the guest. host-agent will register gpu_total=N (vfio-pci binds
# via no-iommu) but Cloud Hypervisor refuses the device. Use Elastic Metal
# SKUs for per-sandbox passthrough.
set -euo pipefail
: "${SCW_SECRET_KEY:?}"; : "${SCW_PROJECT_ID:?}"
: "${PROVIDER_SKU:?}"
: "${PT_API_URL:?}"; : "${PT_BOOTSTRAP_TOKEN:?}"
ZONE="${PROVIDER_REGION:-fr-par-2}"
SKU="$PROVIDER_SKU"
KEY="${PT_SCW_SSH_KEY_PATH:-$HOME/.ssh/platinum_ed25519}"
[ -f "$KEY" ] || { echo "ssh key not at $KEY — set PT_SCW_SSH_KEY_PATH" >&2; exit 1; }
log() { printf '\033[36m▶\033[0m %s\n' "$*" >&2; }

scw() {
  curl -fsS -H "X-Auth-Token: $SCW_SECRET_KEY" -H 'Content-Type: application/json' "$@"
}

log "1/5 pick the SBS GPU image in $ZONE (NVIDIA-prepped Ubuntu Noble)"
IMAGE=$(scw "https://api.scaleway.com/marketplace/v2/local-images?zone=$ZONE&image_label=ubuntu_noble_gpu_os_13_nvidia" |
  python3 -c "
import json,sys
for i in json.load(sys.stdin).get('local_images', []):
    if i.get('type') == 'instance_sbs' and '$SKU' in i.get('compatible_commercial_types', []):
        print(i['id']); break
")
[ -n "$IMAGE" ] || { echo "no SBS GPU image for $SKU in $ZONE" >&2; exit 1; }
log "  image=$IMAGE"

log "2/5 create + power on"
NAME="aec-${SKU,,}-$(date +%s)"
SRV=$(scw -X POST -d "{\"name\":\"$NAME\",\"commercial_type\":\"$SKU\",\"image\":\"$IMAGE\",\"project\":\"$SCW_PROJECT_ID\",\"dynamic_ip_required\":true,\"tags\":[\"aec-gpu-host\"],\"enable_ipv6\":false}" \
  "https://api.scaleway.com/instance/v1/zones/$ZONE/servers" | python3 -c 'import json,sys;print(json.load(sys.stdin)["server"]["id"])')
log "  instance_id=$SRV"
scw -X POST -d '{"action":"poweron"}' "https://api.scaleway.com/instance/v1/zones/$ZONE/servers/$SRV/action" >/dev/null

log "3/5 wait for state=running + public IP"
for i in $(seq 1 30); do
  read STATE PUBLIC_IP < <(scw "https://api.scaleway.com/instance/v1/zones/$ZONE/servers/$SRV" |
    python3 -c 'import json,sys;d=json.load(sys.stdin)["server"];print(d.get("state","?"),d.get("public_ip",{}).get("address",""))')
  log "  $STATE $PUBLIC_IP"
  [[ "$STATE" == running && "$PUBLIC_IP" == *.*.*.* ]] && break
  sleep 5
done

log "4/5 wait for ssh + bind GPU (no-IOMMU mode — virtualized hypervisor caveat)"
for i in $(seq 1 30); do
  ssh -i "$KEY" -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/tmp/aec_scw_known_hosts -o ConnectTimeout=5 \
      root@"$PUBLIC_IP" 'echo ready' 2>/dev/null | grep -q ready && break
  sleep 5
done
# Pre-emptive: blacklist nvidia + force vfio-pci on first NVIDIA device (only useful for non-virt hypervisors)
ssh -i "$KEY" -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/tmp/aec_scw_known_hosts root@"$PUBLIC_IP" 'bash -s' <<'BIND' 2>&1 | tail -5 >&2 || true
pkill -9 nvstats 2>/dev/null || true
systemctl stop nvidia-persistenced 2>/dev/null || true
echo 1 > /sys/module/vfio/parameters/enable_unsafe_noiommu_mode 2>/dev/null || true
for bdf in $(lspci -D -nn | grep -iE '\[10de:' | awk '{print $1}'); do
  drv=$(readlink /sys/bus/pci/devices/$bdf/driver 2>/dev/null | xargs -n1 basename || true)
  [ -n "$drv" ] && [ "$drv" != "vfio-pci" ] && echo "$bdf" > /sys/bus/pci/drivers/$drv/unbind 2>/dev/null || true
  echo vfio-pci > /sys/bus/pci/devices/$bdf/driver_override 2>/dev/null || true
  echo "$bdf" > /sys/bus/pci/drivers_probe 2>/dev/null || true
done
BIND

log "5/5 rsync repo + run host-install.sh"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SCRIPT_REPO="$(cd "$SCRIPT_DIR/../../.." && pwd)"
rsync -az --delete -e "ssh -i $KEY -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/tmp/aec_scw_known_hosts" \
  --exclude=node_modules --exclude=bun.lock --exclude=dist --exclude=.git --exclude=.claude --exclude='*.png' \
  "$SCRIPT_REPO/apps" "$SCRIPT_REPO/packages" "$SCRIPT_REPO/hosts" "$SCRIPT_REPO/infra" "$SCRIPT_REPO/scripts" \
  root@"$PUBLIC_IP":/tmp/aec-repo/ >&2
# Credentials never belong in an SSH command line. Send a base64 envelope on
# stdin and materialize a root-only shell file in /run for the install process.
emit_install_env() {
  while [ "$#" -gt 0 ]; do
    printf '%s=%s\n' "$1" "$(printf %s "$2" | base64 | tr -d '\n')"
    shift 2
  done
}
emit_install_env \
  PROVIDER scaleway PROVIDER_INSTANCE_ID "$SRV" PROVIDER_REGION "$ZONE" PROVIDER_ID "${PROVIDER_ID:-}" \
  PT_API_URL "$PT_API_URL" PT_BOOTSTRAP_TOKEN "$PT_BOOTSTRAP_TOKEN" PT_ADMIN_TOKEN "${PT_ADMIN_TOKEN:-}" \
  PT_EDGE_HMAC_SECRET "${PT_EDGE_HMAC_SECRET:-}" PT_EDGE_HINT_SECRET "${PT_EDGE_HINT_SECRET:-}" PT_DATABASE_URL "${PT_DATABASE_URL:-}" \
  PT_SENTRY_DSN_B64 "$(printf %s "${PT_SENTRY_DSN:-}" | base64 | tr -d '\n')" \
  PT_SENTRY_ENV_B64 "$(printf %s "${PT_SENTRY_ENV:-}" | base64 | tr -d '\n')" \
  PT_HEARTBEAT_URL_B64 "$(printf %s "${PT_HEARTBEAT_URL:-}" | base64 | tr -d '\n')" \
  PT_HEARTBEAT_INTERVAL_S_B64 "$(printf %s "${PT_HEARTBEAT_INTERVAL_S:-}" | base64 | tr -d '\n')" \
  PT_ONFAILURE_URL_B64 "$(printf %s "${PT_ONFAILURE_URL:-}" | base64 | tr -d '\n')" |
ssh -i "$KEY" -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/tmp/aec_scw_known_hosts root@"$PUBLIC_IP" \
  'bash -c '\''umask 077; : > /run/platinum-host-install.env; while IFS="=" read -r k v; do printf "%s=%q\n" "$k" "$(printf %s "$v" | base64 -d)" >> /run/platinum-host-install.env; done'\'''
ssh -i "$KEY" -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/tmp/aec_scw_known_hosts root@"$PUBLIC_IP" \
  'bash -c '\''rm -rf /opt/platinum && mv /tmp/aec-repo /opt/platinum; set -a; . /run/platinum-host-install.env; set +a; bash /opt/platinum/infra/scripts/host-install.sh > /tmp/install.log 2>&1 & echo install started'\''' >&2

printf '{"instance_id":"%s","public_ip":"%s","region":"%s","provider":"scaleway","image":"%s","sku":"%s"}\n' \
  "$SRV" "$PUBLIC_IP" "$ZONE" "$IMAGE" "$SKU"
