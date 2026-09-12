#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEPLOY="$ROOT/infra/deploy-hosts.sh"
WORKFLOW="$ROOT/.github/workflows/deploy-hosts.yml"

line_of() { grep -nF "$1" "$DEPLOY" | head -1 | cut -d: -f1; }
apply_line="$(line_of 'apply-host-volume-env.sh \"\$volume_carrier\"')"
restart_line="$(line_of 'sudo systemctl restart platinum-host-agent')"
[ "$apply_line" -lt "$restart_line" ]

grep -Fq 'PT_HOST_VOLUME_ENV_FILE' "$DEPLOY"
grep -Fq 'apply-host-volume-env.sh" --validate' "$DEPLOY"
grep -Fq 'Shared Volume config gate: six keys installed; host.env mode 0600' "$DEPLOY"
grep -Fq 'sudo rm -f' "$DEPLOY"
grep -Fq 'infra/env.sh host-volume' "$WORKFLOW"
grep -Fq 'secrets.DOTENV_PRIVATE_KEY' "$WORKFLOW"
grep -Fq 'PT_HOST_VOLUME_ENV_FILE:' "$WORKFLOW"
grep -Fq 'shared_volume_mode:' "$WORKFLOW"
grep -Fq 'options: [preserve, configure, disable]' "$WORKFLOW"
grep -Fq 'PT_HOST_VOLUME_ENV_MODE:' "$WORKFLOW"
grep -Fq 'PT_SHARED_VOLUME_DISABLE_CONFIRMED:' "$WORKFLOW"
grep -Fq 'PT_SHARED_VOLUME_READBACK_MODE:' "$WORKFLOW"
grep -Fq 'Shared Volume config: preserved (optional capability is outside this roll)' "$DEPLOY"
grep -Fq 'apply-host-volume-env.sh --clear /etc/platinum/host.env' "$DEPLOY"
grep -Fq 'chown -R platinum:platinum /opt/platinum/apps/edge/node_modules' "$DEPLOY"

# Destructive optional-state choices must be explicit and internally coherent.
! PT_HOST_FLEET=test PT_HOST_VOLUME_ENV_MODE=configure "$DEPLOY" >/dev/null 2>&1
! PT_HOST_FLEET=test PT_HOST_VOLUME_ENV_MODE=disable "$DEPLOY" >/dev/null 2>&1

printf 'deploy-hosts-volume-env: pass\n'
