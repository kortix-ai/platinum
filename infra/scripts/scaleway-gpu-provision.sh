#!/usr/bin/env bash
# Provision a Scaleway GPU instance + register it as an Platinum sandbox host.
#
# IMPORTANT — Scaleway GPU SKUs split into TWO product families:
#   * Instance (instance/v1)   — L4, L40S, H100-PCIe, H100-SXM. VIRTUALIZED.
#                                Boots in ~1 min, hourly billing, in-stock UI.
#                                **DOES NOT expose IOMMU to the guest** → no
#                                nested VFIO → Cloud Hypervisor cannot
#                                passthrough the GPU to a sub-VM. Useful for
#                                shared-GPU access from the host or for non-AEC
#                                workloads.
#   * Elastic Metal (baremetal/v3) — EM-T620E-H100, EM-T220E-L40S. BARE METAL.
#                                Real IOMMU, real VFIO. Provisioning takes
#                                hours-to-days; stock often empty in fr-par-2.
#                                **This is the path that actually works for
#                                per-sandbox GPU passthrough.**
#
# This script handles the Instance path (cheap, fast). To use it for GPU
# passthrough you'd also need either:
#   1. A patched Cloud Hypervisor that accepts /dev/vfio/noiommu-* OR
#   2. The host to give sandboxes shared GPU access (not implemented).
#
# Required env (set in /etc/platinum.env on the CP):
#   SCW_SECRET_KEY   — IAM API key (NOT the Object Storage key)
#   SCW_PROJECT_ID   — project to bill the instance to
#
# Args:
#   $1 = COMMERCIAL_TYPE (default L4-1-24G — cheapest GPU, €0.75/h)
#   $2 = ZONE            (default fr-par-2)
#   $3 = NAME            (default aec-gpu-$(date +%s))
set -euo pipefail
: "${SCW_SECRET_KEY:?set SCW_SECRET_KEY}"
: "${SCW_PROJECT_ID:?set SCW_PROJECT_ID}"
: "${PT_API_URL:=https://api.platinum.dev}"
: "${PT_ADMIN_TOKEN:?set PT_ADMIN_TOKEN (CP's ADMIN_TOKEN — for bootstrap-token mint + final unit override)}"

COMMERCIAL_TYPE="${1:-L4-1-24G}"
ZONE="${2:-fr-par-2}"
NAME="${3:-aec-gpu-$(date +%s)}"

log() { printf '\033[36m▶\033[0m %s\n' "$*"; }

log "1/5 lookup the SBS GPU image for $ZONE"
IMAGE_ID=$(curl -fsS -H "X-Auth-Token: $SCW_SECRET_KEY" \
  "https://api.scaleway.com/marketplace/v2/local-images?zone=$ZONE&image_label=ubuntu_noble_gpu_os_13_nvidia" |
  python3 -c "
import json, sys
for i in json.load(sys.stdin).get('local_images', []):
    if i.get('type') == 'instance_sbs' and '$COMMERCIAL_TYPE' in i.get('compatible_commercial_types', []):
        print(i['id']); break
")
[ -n "$IMAGE_ID" ] || { echo "no SBS GPU image for $COMMERCIAL_TYPE in $ZONE"; exit 1; }
echo "  image=$IMAGE_ID"

log "2/5 create + power on $COMMERCIAL_TYPE in $ZONE"
SRV=$(curl -fsS -X POST -H "X-Auth-Token: $SCW_SECRET_KEY" -H "Content-Type: application/json" \
  -d "{\"name\":\"$NAME\",\"commercial_type\":\"$COMMERCIAL_TYPE\",\"image\":\"$IMAGE_ID\",\"project\":\"$SCW_PROJECT_ID\",\"dynamic_ip_required\":true,\"tags\":[\"aec-gpu-host\"],\"enable_ipv6\":false}" \
  "https://api.scaleway.com/instance/v1/zones/$ZONE/servers" |
  python3 -c 'import json,sys;print(json.load(sys.stdin)["server"]["id"])')
echo "  server_id=$SRV"
curl -fsS -X POST -H "X-Auth-Token: $SCW_SECRET_KEY" -H "Content-Type: application/json" \
  -d '{"action":"poweron"}' \
  "https://api.scaleway.com/instance/v1/zones/$ZONE/servers/$SRV/action" >/dev/null

log "3/5 wait for state=running + public IP"
for i in $(seq 1 30); do
  IP=$(curl -fsS -H "X-Auth-Token: $SCW_SECRET_KEY" \
    "https://api.scaleway.com/instance/v1/zones/$ZONE/servers/$SRV" |
    python3 -c 'import json,sys;d=json.load(sys.stdin)["server"];print(d.get("state","?"),d.get("public_ip",{}).get("address",""))')
  echo "  $IP"
  [[ "$IP" == running\ *.*.*.* ]] && break
  sleep 5
done
PUBLIC_IP="${IP##* }"

log "4/5 wait for ssh, then bind GPU to vfio-pci (noiommu)"
for i in $(seq 1 30); do
  ssh -o ConnectTimeout=5 -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/tmp/scw_known_hosts root@"$PUBLIC_IP" 'echo ready' 2>/dev/null | grep -q ready && break
  sleep 5
done
GPU_BDF=$(ssh -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/tmp/scw_known_hosts root@"$PUBLIC_IP" \
  'lspci -nn | grep -iE "VGA|3D|NVIDIA" | head -1 | awk "{print \$1}"')
GPU_BDF="0000:$GPU_BDF"
echo "  GPU at $GPU_BDF"
ssh -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/tmp/scw_known_hosts root@"$PUBLIC_IP" "
  pkill -9 nvstats || true
  fuser -k /dev/nvidia* 2>/dev/null || true
  systemctl stop nvidia-persistenced 2>/dev/null || true
  echo 1 > /sys/module/vfio/parameters/enable_unsafe_noiommu_mode
  echo vfio-pci > /sys/bus/pci/devices/$GPU_BDF/driver_override
  echo $GPU_BDF > /sys/bus/pci/drivers/nvidia/unbind 2>/dev/null || true
  modprobe vfio-pci 2>/dev/null
  echo $GPU_BDF > /sys/bus/pci/drivers_probe
"

log "5/5 mint bootstrap token + register host"
HTOK=$(curl -fsS -X POST -H "Authorization: Bearer $PT_ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d "{\"label\":\"$NAME\",\"region\":\"${ZONE%-*}\",\"ttl_seconds\":3600}" \
  "$PT_API_URL/v1/admin/hosts/bootstrap-tokens" |
  python3 -c 'import json,sys;print(json.load(sys.stdin)["token_returned_once"])')
[[ "$HTOK" =~ ^htok_[A-Za-z0-9_-]+$ ]] || { echo "invalid bootstrap token response" >&2; exit 1; }
umask 077
HTOK_FILE=$(mktemp "${TMPDIR:-/tmp}/platinum-gpu-bootstrap.XXXXXX")
printf '%s\n' "$HTOK" > "$HTOK_FILE"
HTOK=''

cat <<EOF

────────────────────────────────────────────────────────────
GPU instance live: $NAME ($COMMERCIAL_TYPE) @ $PUBLIC_IP
server_id=$SRV
one-time bootstrap token saved mode 0600 at: $HTOK_FILE

Next steps (manual, until host-agent install is wired here):
  1. ssh root@$PUBLIC_IP
  2. rsync /opt/platinum from another host or 'git clone' if repo is public
  3. Securely stream the token over SSH (it never appears in argv or logs):
     ssh root@$PUBLIC_IP 'cd /opt/platinum && infra/scripts/scaleway-gpu-host-install.sh --token-stdin' < '$HTOK_FILE'
     rm -f '$HTOK_FILE' after registration succeeds
     OR follow DEPLOY.md → 'GPU support (VFIO passthrough)'

⚠ KNOWN LIMITATION: Scaleway Instance L4/L40S/H100 do NOT expose IOMMU
   to the guest. host-agent will register gpu_total=1 (vfio-pci bind
   succeeds via no-iommu) but Cloud Hypervisor refuses to attach the
   device — it opens /dev/vfio/<group> literally and no-iommu groups
   live at /dev/vfio/noiommu-<n>. Per-sandbox GPU passthrough needs
   Elastic Metal (bare metal) — see DEPLOY.md for the same scripts on
   an EM-T620E-H100 host.
EOF
