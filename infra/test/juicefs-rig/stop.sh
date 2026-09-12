#!/usr/bin/env bash
set -euo pipefail

readonly PROJECT='pt-juicefs-rig-20260828'
readonly RIG_LABEL='com.platinum.juicefs-rig=pt-juicefs-rig-20260828'
RIG_ROOT=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
STATE="$RIG_ROOT/.state"
# shellcheck source=lib.sh
source "$RIG_ROOT/lib.sh"

die() { echo "juicefs-rig stop: $*" >&2; exit 64; }
[[ "$RIG_ROOT" == */infra/test/juicefs-rig ]] || die 'refusing to run outside infra/test/juicefs-rig'
[[ "$STATE" == "$RIG_ROOT/.state" && "$(dirname -- "$STATE")" == "$RIG_ROOT" ]] || die 'unsafe state path'
[[ -f "$STATE/rig-id" && ! -L "$STATE/rig-id" && "$(<"$STATE/rig-id")" == "$PROJECT" ]] || die 'fixed rig state marker is absent or mismatched'

compose() { juicefs_rig_compose --project-name "$PROJECT" --project-directory "$RIG_ROOT" -f "$RIG_ROOT/compose.yaml" "$@"; }
assert_label() {
  local kind=$1 id=$2 template
  case "$kind" in
    container) template='{{ index .Config.Labels "com.platinum.juicefs-rig" }}' ;;
    volume|network) template='{{ index .Labels "com.platinum.juicefs-rig" }}' ;;
    *) die "unsupported Docker resource kind: $kind" ;;
  esac
  [[ "$(juicefs_rig_docker "$kind" inspect --format "$template" "$id")" == "$PROJECT" ]] || die "refusing to remove unlabelled $kind $id"
}

# Compose down is scoped by the fixed project/config. The additional label
# checks ensure a modified Compose file cannot turn this into broad teardown.
while IFS= read -r id; do [[ -z "$id" ]] || assert_label container "$id"; done < <(juicefs_rig_docker ps -aq --filter "label=$RIG_LABEL")
while IFS= read -r id; do [[ -z "$id" ]] || assert_label volume "$id"; done < <(juicefs_rig_docker volume ls -q --filter "label=$RIG_LABEL")
while IFS= read -r id; do [[ -z "$id" ]] || assert_label network "$id"; done < <(juicefs_rig_docker network ls -q --filter "label=$RIG_LABEL")

compose down --volumes --remove-orphans

# Delete only state created by this exact fixed rig; this removes generated
# passwords and the self-signed private key. It never calls Docker prune.
rm -rf -- "$STATE"
printf 'juicefs-rig stop: removed only %s-labelled resources and rig state; no prune used\n' "$PROJECT"
