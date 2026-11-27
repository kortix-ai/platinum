#!/bin/bash
# Warm-template prebake: runs inside a template-build VM, as root, against a
# checkout of the repository at a DEFAULT-BRANCH SHA chosen by the controller
# (never a PR, never a label). Fills the caches a job would otherwise spend
# its first minute on, then scrubs every credential it used.
#
# Env (from the warm-template build that runs this):
#   REPO_DIR             checkout, or just the files pnpm fetch reads (removed at the end; only the caches stay)
#   PNPM=1               pnpm fetch --frozen-lockfile into STORE_DIR
#   STORE_DIR            the store (default: the runner's default store); run-job.sh
#                        points pnpm at /opt/ci/warm/pnpm-store when it exists
#   MAX_GB               fail the build when the store plus the images (compressed and unpacked) is larger (default 8)
#   PLAYWRIGHT_VERSION   e.g. 1.48.2 (from the lockfile); empty: skip
#   PLAYWRIGHT_BROWSERS  e.g. "chromium firefox"
#   PREBAKE_IMAGES       space-separated image references, name:tag or name:tag@sha256:<digest>
#                        (checked by the warm-template build before they get here)
#   IMAGES_DIR           where their OCI archives go (default /opt/ci/warm/images);
#                        run-job.sh loads them into the job's Docker daemon
#   GO=1                 go mod download
#   GIT_TOKEN_FILE       short-lived installation token for private deps (deleted after)
set -euo pipefail
log() { echo "prebake: $*" >&2; }
as_runner() { sudo -u runner -H --preserve-env=PATH,COREPACK_ENABLE_DOWNLOAD_PROMPT bash -lc "$*"; }

[ -d "${REPO_DIR:?REPO_DIR required}" ] || { log "no checkout at $REPO_DIR"; exit 2; }
chown -R runner:runner "$REPO_DIR"
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0

if [ -n "${GIT_TOKEN_FILE:-}" ] && [ -f "$GIT_TOKEN_FILE" ]; then
  tok="$(cat "$GIT_TOKEN_FILE")"
  as_runner "git config --global url.'https://x-access-token:${tok}@github.com/'.insteadOf 'https://github.com/'"
  unset tok
fi

cap_bytes=$(( ${MAX_GB:-8} * 1073741824 ))
store_bytes=0
if [ "${PNPM:-0}" = 1 ] && [ -f "$REPO_DIR/pnpm-lock.yaml" ]; then
  log "pnpm fetch"
  # On the root disk: same filesystem as /home/runner/work, so the job's
  # `pnpm install` hardlinks from it instead of copying. Only the lockfile
  # (and package.json's packageManager, pnpm-workspace.yaml, .npmrc) is
  # read; nothing of the repository runs (fetch runs no lifecycle scripts).
  store_arg=
  if [ -n "${STORE_DIR:-}" ]; then
    install -d -o runner -g runner "$STORE_DIR"
    store_arg="--store-dir '$STORE_DIR'"
  fi
  as_runner "cd '$REPO_DIR' && corepack enable --install-directory ~/.local/bin >/dev/null 2>&1 || true; export PATH=\$HOME/.local/bin:\$PATH; pnpm fetch --frozen-lockfile --reporter=append-only $store_arg"
  # pnpm's metadata cache is not what an install with a lockfile reads.
  rm -rf /home/runner/.cache/pnpm
  if [ -n "${STORE_DIR:-}" ]; then
    store_bytes="$(du -sb "$STORE_DIR" | cut -f1)"
    log "store $STORE_DIR: $((store_bytes / 1048576)) MiB, $(find "$STORE_DIR" -type f | wc -l) files"
    if [ "$store_bytes" -gt "$cap_bytes" ]; then
      log "FATAL: the store is over ${MAX_GB:-8} GiB"
      exit 1
    fi
  fi
fi

if [ -n "${PLAYWRIGHT_VERSION:-}" ]; then
  log "playwright ${PLAYWRIGHT_VERSION}: ${PLAYWRIGHT_BROWSERS:-chromium}"
  # --with-deps needs root for apt; browsers land in the runner's ms-playwright cache.
  # shellcheck disable=SC2086 # the browser list, split on purpose
  PLAYWRIGHT_BROWSERS_PATH=/home/runner/.cache/ms-playwright \
    npx -y "playwright@${PLAYWRIGHT_VERSION}" install --with-deps ${PLAYWRIGHT_BROWSERS:-chromium}
  chown -R runner:runner /home/runner/.cache/ms-playwright
fi

# Docker images. No daemon here: a template build step is an unprivileged
# container (no iptables, no mounts), where dockerd cannot start. skopeo
# copies each image from its registry, for this build's linux/<arch>, into
# an OCI archive that keeps the registry's compressed layers and the tag;
# run-job.sh `docker load`s them into the job's daemon, in this order, and
# deletes each one. An image that cannot be copied is left out and listed as
# skipped: the job pulls it, as without a warm template. Functions, so a
# test can run them alone with stub tools.

# Bytes an OCI archive's layers take unpacked (what the daemon writes on load).
oci_unpacked_bytes() {
  local a="$1" m t d total=0
  m="$(tar -xOf "$a" index.json | jq -r '.manifests[0].digest')"
  while read -r t d; do
    case "$t" in
      *zstd*) total=$((total + $(tar -xOf "$a" "blobs/${d/://}" | zstd -dc | wc -c))) ;;
      *gzip*) total=$((total + $(tar -xOf "$a" "blobs/${d/://}" | gzip -dc | wc -c))) ;;
      *) total=$((total + $(tar -xOf "$a" "blobs/${d/://}" | wc -c))) ;;
    esac
  done < <(tar -xOf "$a" "blobs/${m/://}" | jq -r '.layers[] | "\(.mediaType) \(.digest)"')
  echo "$total"
}

prebake_images() {
  local dir="${IMAGES_DIR:-/opt/ci/warm/images}" list arch img ref full src out ok attempt n=0 packed unpacked=0 u
  list="${dir%/}.txt"
  command -v skopeo >/dev/null 2>&1 || {
    log "apt-get install skopeo"
    apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends skopeo >/dev/null
  }
  install -d -m 0755 "$dir"
  : > "$list"
  arch="$(dpkg --print-architecture)"
  for img in $PREBAKE_IMAGES; do
    n=$((n + 1))
    ref="${img%@*}"                                              # name:tag, what jobs ask for
    src="$ref"; [ "$img" = "$ref" ] || src="${ref%:*}@${img#*@}"  # name@sha256:..., when pinned
    # The archive's name, in full: Docker 29's containerd store keeps a
    # loaded name as written, and a job's `postgres:16-alpine` is looked up
    # as docker.io/library/postgres:16-alpine, so a short one is not found.
    if [ "$ref" = "${ref#*/}" ]; then full="docker.io/library/$ref"
    else case "${ref%%/*}" in *.*|*:*|localhost) full="$ref" ;; *) full="docker.io/$ref" ;; esac
    fi
    out="$dir/$(printf '%02d' "$n").tar"
    ok=0
    for attempt in 1 2 3; do
      if skopeo copy --quiet --override-os linux --override-arch "$arch" "docker://$src" "oci-archive:$out:$full"; then ok=1; break; fi
      rm -f "$out"
      log "skopeo copy $img: attempt $attempt failed"
      [ "$attempt" = 3 ] || sleep $((attempt * 5))
    done
    if [ "$ok" = 1 ]; then
      u="$(oci_unpacked_bytes "$out")"
      unpacked=$((unpacked + u))
      log "image $ref: $(( $(stat -c %s "$out") / 1048576 )) MiB, $((u / 1048576)) MiB unpacked"
      echo "ok $ref" >> "$list"
    else
      log "WARN: image $img not baked; jobs pull it"
      echo "skipped $img" >> "$list"
    fi
  done
  packed="$(du -sb "$dir" | cut -f1)"
  log "images $dir: $((packed / 1048576)) MiB, $((unpacked / 1048576)) MiB unpacked, $(grep -c '^ok ' "$list" || true) of $n"
  # What a job's disk holds once they are loaded (each archive deleted, but
  # Docker 29's containerd store keeps the compressed layers next to the
  # unpacked ones, as after a pull): the store, the layers as shipped and
  # as unpacked. It must fit the disk the VM gets for its warm template.
  if [ $(( store_bytes + packed + unpacked )) -gt "$cap_bytes" ]; then
    log "FATAL: the store ($((store_bytes / 1048576)) MiB) plus the images ($((packed / 1048576)) MiB, $((unpacked / 1048576)) MiB unpacked) is over ${MAX_GB:-8} GiB"
    exit 1
  fi
}
if [ -n "${PREBAKE_IMAGES:-}" ]; then prebake_images; fi

if [ "${GO:-0}" = 1 ] && [ -f "$REPO_DIR/go.mod" ]; then
  log "go mod download"
  as_runner "cd '$REPO_DIR' && go mod download"
fi

# ── scrub ──────────────────────────────────────────────────────────────────
log "scrub credentials"
as_runner "git config --global --unset-all url.https://x-access-token:*.insteadOf >/dev/null 2>&1; git config --global --remove-section credential >/dev/null 2>&1" || true
sed -i '/x-access-token/d' /home/runner/.gitconfig 2>/dev/null || true
rm -f /home/runner/.netrc /root/.netrc /home/runner/.docker/config.json /root/.docker/config.json /home/runner/.npmrc
[ -n "${GIT_TOKEN_FILE:-}" ] && rm -f "$GIT_TOKEN_FILE"
rm -rf "$REPO_DIR"

# Fail the build if any GitHub token survived anywhere on the rootfs (only
# when one was handed in: the scan reads the whole disk).
if [ -n "${GIT_TOKEN_FILE:-}" ] && grep -rIlE 'gh[pousr]_[A-Za-z0-9]{36}' / \
     --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev --exclude-dir=run \
     --exclude-dir=var/lib/docker 2>/dev/null | head -1 | grep -q .; then
  log "FATAL: a GitHub token is still on the rootfs"
  exit 1
fi
sync
log "done"
