#!/usr/bin/env bash
# Small, source-only helpers shared by the disposable rig scripts.

juicefs_rig_mode() {
  local path=$1
  if stat -c '%a' "$path" >/dev/null 2>&1; then
    stat -c '%a' "$path"
  else
    stat -f '%Lp' "$path"
  fi
}

juicefs_rig_require_mode() {
  local path=$1 expected=$2 actual
  actual=$(juicefs_rig_mode "$path") || return 1
  [[ "$actual" == "$expected" ]]
}

juicefs_rig_docker() {
  local config=${PT_JUICEFS_RIG_DOCKER_CONFIG:-}
  if [[ -n "$config" ]]; then
    [[ "$config" == /tmp/pt-jfs-docker-config.* && -d "$config" && ! -L "$config" ]] \
      || { echo 'juicefs-rig: PT_JUICEFS_RIG_DOCKER_CONFIG must be an existing non-symlink /tmp/pt-jfs-docker-config.* directory' >&2; return 64; }
    DOCKER_CONFIG="$config" docker "$@"
  else
    docker "$@"
  fi
}

juicefs_rig_compose() {
  local config=${PT_JUICEFS_RIG_DOCKER_CONFIG:-}
  if [[ -n "$config" ]]; then
    [[ "$config" == /tmp/pt-jfs-docker-config.* && -d "$config" && ! -L "$config" ]] \
      || { echo 'juicefs-rig: PT_JUICEFS_RIG_DOCKER_CONFIG must be an existing non-symlink /tmp/pt-jfs-docker-config.* directory' >&2; return 64; }
    # Docker Desktop discovers Compose through its default config's plugin
    # metadata. The standalone v2 binary keeps that discovery while still
    # applying the isolated auth config to every registry request.
    DOCKER_CONFIG="$config" docker-compose "$@"
  else
    docker compose "$@"
  fi
}
