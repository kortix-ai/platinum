#!/usr/bin/env bash
# AWS EC2 provisioner — contract: read creds + provision args from env,
# launch one instance, wait for SSH, copy repo + run host-install.sh, print
# JSON envelope on the last stdout line.
#
# Env in (set by apps/api/src/api/providers.ts spawn):
#   AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION
#   PROVIDER_SKU            (e.g. g4dn.metal)
#   PROVIDER_REGION         (e.g. us-east-2 — overrides AWS_REGION)
#   PT_API_URL, PT_BOOTSTRAP_TOKEN, PT_ADMIN_TOKEN, PROVIDER_ID
#   PT_AWS_KEY_NAME        (EC2 key-pair name to attach for ssh)
#   PT_AWS_PEM_PATH        (local path to the .pem matching PT_AWS_KEY_NAME)
#   PT_AWS_SG_ID           (optional; default = launch-wizard auto)
#
# Stdout (last line, parsed by providers.ts):
#   {"instance_id":"i-...","public_ip":"x.y.z.w","region":"us-east-2","provider":"aws"}
#
# Pre-reqs the operator must have done ONCE:
#   - EC2 quota for "Running On-Demand G and VT instances" raised to ≥96
#   - Key-pair "PT_AWS_KEY_NAME" exists in the region
#   - Local .pem at PT_AWS_PEM_PATH (chmod 600)
#
# Out-of-scope for v1: VPC/subnet creation, security-group creation, AMI
# search-by-name. We assume the default VPC + auto-SG. If you need custom
# networking, set PT_AWS_SUBNET_ID + PT_AWS_SG_ID env vars.
set -euo pipefail
: "${AWS_ACCESS_KEY_ID:?}"; : "${AWS_SECRET_ACCESS_KEY:?}"
: "${PROVIDER_SKU:?}"
: "${PT_API_URL:?}"; : "${PT_BOOTSTRAP_TOKEN:?}"
REGION="${PROVIDER_REGION:-${AWS_REGION:-us-east-2}}"
SKU="$PROVIDER_SKU"
KEY_NAME="${PT_AWS_KEY_NAME:?set PT_AWS_KEY_NAME to a key-pair you control}"
PEM="${PT_AWS_PEM_PATH:?set PT_AWS_PEM_PATH to local .pem path}"
[ -f "$PEM" ] || { echo "PEM not at $PEM" >&2; exit 1; }
chmod 600 "$PEM" 2>/dev/null || true

# Stderr-only logging — stdout is reserved for the JSON envelope.
log() { printf '\033[36m▶\033[0m %s\n' "$*" >&2; }

# Prefer aws-cli if present (signed requests are simpler). Falls back to
# AWS Sig v4 over curl ONLY if you really insist on no-deps; for now require
# aws-cli. Most ops boxes already have it; install via `pip install awscli`
# or apt if not.
command -v aws >/dev/null 2>&1 || { echo "aws-cli required (pip install awscli)" >&2; exit 1; }
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
export AWS_DEFAULT_REGION="$REGION"

log "1/5 resolve latest Ubuntu 24.04 LTS x86_64 AMI in $REGION"
AMI=$(aws ec2 describe-images \
  --owners 099720109477 \
  --filters "Name=name,Values=ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*" \
            "Name=architecture,Values=x86_64" "Name=state,Values=available" \
  --query 'sort_by(Images,&CreationDate)[-1].ImageId' --output text)
[ -n "$AMI" ] && [ "$AMI" != None ] || { echo "no Ubuntu 24.04 AMI found in $REGION" >&2; exit 1; }
log "  AMI=$AMI"

log "2/5 launch $SKU in $REGION (200GB gp3 root, key=$KEY_NAME)"
RUN=$(aws ec2 run-instances \
  --image-id "$AMI" --instance-type "$SKU" --count 1 \
  --key-name "$KEY_NAME" \
  ${PT_AWS_SUBNET_ID:+--subnet-id "$PT_AWS_SUBNET_ID"} \
  ${PT_AWS_SG_ID:+--security-group-ids "$PT_AWS_SG_ID"} \
  --block-device-mappings '[{"DeviceName":"/dev/sda1","Ebs":{"VolumeSize":200,"VolumeType":"gp3","DeleteOnTermination":true}}]' \
  --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=aec-${SKU//./-}-$(date +%s)},{Key=aec-provider-id,Value=${PROVIDER_ID:-}}]" \
  --output json)
INSTANCE_ID=$(echo "$RUN" | jq -r '.Instances[0].InstanceId')
log "  instance_id=$INSTANCE_ID"

log "3/5 wait for state=running + public IP"
aws ec2 wait instance-running --instance-ids "$INSTANCE_ID"
PUBLIC_IP=$(aws ec2 describe-instances --instance-ids "$INSTANCE_ID" --query 'Reservations[0].Instances[0].PublicIpAddress' --output text)
log "  public_ip=$PUBLIC_IP"

log "4/5 wait for sshd"
for i in $(seq 1 40); do
  ssh -i "$PEM" -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/tmp/aec_aws_known_hosts -o ConnectTimeout=5 \
      ubuntu@"$PUBLIC_IP" 'echo ready' 2>/dev/null | grep -q ready && break
  sleep 5
done

# GPU bind happens HERE (not in host-install.sh) because the AWS bare-metal
# story is: nvidia driver isn't even loaded on the GPU SKU AMI, just nvidiafb.
# We blacklist + bind T4s (10de:1eb8) to vfio-pci. On bare-metal IOMMU groups
# are real, so CH passthrough works first try.
if [[ "$SKU" == g4dn.metal ]]; then
  log "  GPU SKU: bind 8x T4 (10de:1eb8) to vfio-pci"
  ssh -i "$PEM" -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/tmp/aec_aws_known_hosts ubuntu@"$PUBLIC_IP" 'sudo bash -s' <<'BIND'
set -e
cat > /etc/modprobe.d/aec-vfio.conf <<MOD
blacklist nvidia
blacklist nvidiafb
blacklist nouveau
options vfio-pci ids=10de:1eb8
softdep nvidia pre: vfio-pci
softdep nouveau pre: vfio-pci
MOD
cat > /etc/modules-load.d/aec-vfio.conf <<MOD
vfio
vfio_pci
vfio_iommu_type1
MOD
update-initramfs -u >/dev/null 2>&1
modprobe vfio-pci
for bdf in $(lspci -D -nn | grep '10de:1eb8' | awk '{print $1}'); do
  drv=$(readlink /sys/bus/pci/devices/$bdf/driver 2>/dev/null | xargs -n1 basename || true)
  [ -n "$drv" ] && [ "$drv" != "vfio-pci" ] && echo "$bdf" > /sys/bus/pci/drivers/$drv/unbind || true
  echo "vfio-pci" > /sys/bus/pci/devices/$bdf/driver_override
  echo "$bdf" > /sys/bus/pci/drivers_probe || true
done
BIND
fi

log "5/5 rsync repo + run host-install.sh"
# rsync the local checkout. Caller (providers.ts) runs us from /opt/platinum
# on CP, so SCRIPT_REPO is two levels up from this file.
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SCRIPT_REPO="$(cd "$SCRIPT_DIR/../../.." && pwd)"
rsync -az --delete -e "ssh -i $PEM -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/tmp/aec_aws_known_hosts" \
  --exclude=node_modules --exclude=bun.lock --exclude=dist --exclude=.git --exclude=.claude --exclude='*.png' \
  "$SCRIPT_REPO/apps" "$SCRIPT_REPO/packages" "$SCRIPT_REPO/hosts" "$SCRIPT_REPO/infra" "$SCRIPT_REPO/scripts" \
  ubuntu@"$PUBLIC_IP":/tmp/aec-repo/ >&2
# Credentials never belong in an SSH command line (visible in local/remote ps
# and shell telemetry). Send a base64 envelope on stdin and materialize a
# root-only shell file in /run; the install shell sources it before backgrounding.
emit_install_env() {
  while [ "$#" -gt 0 ]; do
    printf '%s=%s\n' "$1" "$(printf %s "$2" | base64 | tr -d '\n')"
    shift 2
  done
}
emit_install_env \
  PROVIDER aws PROVIDER_INSTANCE_ID "$INSTANCE_ID" PROVIDER_REGION "$REGION" PROVIDER_ID "${PROVIDER_ID:-}" \
  PT_API_URL "$PT_API_URL" PT_BOOTSTRAP_TOKEN "$PT_BOOTSTRAP_TOKEN" PT_ADMIN_TOKEN "${PT_ADMIN_TOKEN:-}" \
  PT_EDGE_HMAC_SECRET "${PT_EDGE_HMAC_SECRET:-}" PT_EDGE_HINT_SECRET "${PT_EDGE_HINT_SECRET:-}" PT_DATABASE_URL "${PT_DATABASE_URL:-}" \
  PT_SENTRY_DSN_B64 "$(printf %s "${PT_SENTRY_DSN:-}" | base64 | tr -d '\n')" \
  PT_SENTRY_ENV_B64 "$(printf %s "${PT_SENTRY_ENV:-}" | base64 | tr -d '\n')" \
  PT_HEARTBEAT_URL_B64 "$(printf %s "${PT_HEARTBEAT_URL:-}" | base64 | tr -d '\n')" \
  PT_HEARTBEAT_INTERVAL_S_B64 "$(printf %s "${PT_HEARTBEAT_INTERVAL_S:-}" | base64 | tr -d '\n')" \
  PT_ONFAILURE_URL_B64 "$(printf %s "${PT_ONFAILURE_URL:-}" | base64 | tr -d '\n')" |
ssh -i "$PEM" -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/tmp/aec_aws_known_hosts ubuntu@"$PUBLIC_IP" \
  'sudo bash -c '\''umask 077; : > /run/platinum-host-install.env; while IFS="=" read -r k v; do printf "%s=%q\n" "$k" "$(printf %s "$v" | base64 -d)" >> /run/platinum-host-install.env; done'\'''
ssh -i "$PEM" -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/tmp/aec_aws_known_hosts ubuntu@"$PUBLIC_IP" \
  'sudo bash -c '\''rm -rf /opt/platinum && mv /tmp/aec-repo /opt/platinum; set -a; . /run/platinum-host-install.env; set +a; bash /opt/platinum/infra/scripts/host-install.sh > /tmp/install.log 2>&1 & echo install started'\''' >&2

# Final JSON envelope — last line of stdout. providers.ts parses this.
printf '{"instance_id":"%s","public_ip":"%s","region":"%s","provider":"aws","ami":"%s","sku":"%s"}\n' \
  "$INSTANCE_ID" "$PUBLIC_IP" "$REGION" "$AMI" "$SKU"
