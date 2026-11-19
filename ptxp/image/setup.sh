#!/bin/bash
# pt-experience box setup, rev 4. Runs as root.
#   Template build:  PT_IMAGE_BUILD=1 bash pt-box-setup.sh
#   Existing box:    sudo bash pt-box-setup.sh   (ptxp upgrade; same script, idempotent)
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
REV=4
NODE_MAJOR=22          # the author's repos (R22); a repo's mise.toml/.nvmrc picks another
BUN_VERSION=1.4.3      # pinned for the author's repos (R22); never latest
GITLEAKS_VERSION=8.28.0
CLOUDFLARED_VERSION=2026.10.0
DOTENVX_VERSION=2.32.4  # a repo's own node_modules/.bin/dotenvx (suna 1.75, platinum 2.18) wins in its scripts
PNPM_PIN=8.11.0        # suna's packageManager, cached for corepack so the first install needs no download
GO_VERSION=1.27
PW_VERSION=1.61.0      # first Playwright with Ubuntu 26.04 browser deps
PT=/opt/pt             # dev-owned tool root on the box's own disk (never the shared home)
UARCH=$(uname -m); ARCH=$(dpkg --print-architecture)
BUILD=${PT_IMAGE_BUILD:-0}
DL=$(mktemp -d); chmod 755 "$DL"
log() { printf '== %s %s\n' "$(date +%T)" "$*"; }   # steady output: the builder fails a build silent for 10 min

# --- 0. apt and dpkg tuned for one big transaction --------------------------
cat > /etc/apt/apt.conf.d/90pt <<'EOF'
APT::Install-Recommends "false";
APT::Install-Suggests "false";
Acquire::Retries "5";
Acquire::http::Timeout "30";
EOF
[ "$BUILD" = 1 ] && echo force-unsafe-io > /etc/dpkg/dpkg.cfg.d/90pt-unsafe-io

log "apt bootstrap"
apt-get update -q
apt-get install -y -q ca-certificates curl gnupg

# --- 1. downloads that need no apt lock run in the background ----------------
fetch() { curl -fsSL --retry 5 --retry-all-errors -o "$DL/$1" "$2"; }
fetch awscli.zip "https://awscli.amazonaws.com/awscli-exe-linux-${UARCH}.zip" & P_AWS=$!
{ fetch rustup-init "https://static.rust-lang.org/rustup/dist/${UARCH}-unknown-linux-gnu/rustup-init" && chmod 755 "$DL/rustup-init"; } & P_RUST=$!
fetch mise-install.sh https://mise.run & P_MISE=$!
fetch cloudflared.deb "https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-${ARCH}.deb" & P_CFD=$!
GL_ARCH=$([ "$ARCH" = amd64 ] && echo x64 || echo arm64)
fetch gitleaks.tgz "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_${GL_ARCH}.tar.gz" & P_GL=$!

# --- 2. third-party repos, then everything apt in ONE transaction -----------
. /etc/os-release
install -d -m 755 /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli.gpg
echo "deb [arch=$ARCH signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $VERSION_CODENAME stable" > /etc/apt/sources.list.d/docker.list
echo "deb [arch=$ARCH signed-by=/etc/apt/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list
apt-get update -q
[ "${PT_UPGRADE:-0}" = 1 ] && apt-get -y -q full-upgrade

log "apt install"
apt-get install -y -q \
  sudo locales tzdata less file tree procps psmisc lsof strace htop btop \
  iproute2 iputils-ping dnsutils netcat-openbsd openssh-client rsync socat bubblewrap e2fsprogs xfsprogs \
  zip unzip xz-utils zstd bzip2 \
  zsh zsh-autosuggestions zsh-syntax-highlighting tmux neovim vim nano \
  git git-lfs gh git-delta ripgrep fd-find fzf bat eza zoxide jq sqlite3 \
  build-essential clang lld cmake ninja-build pkg-config autoconf automake libtool \
  libssl-dev zlib1g-dev libffi-dev libsqlite3-dev libreadline-dev libbz2-dev liblzma-dev libncurses-dev libpq-dev \
  python3 python3-dev python3-venv python3-pip \
  postgresql-client redis-tools \
  docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin iptables

# GNU coreutils: agents write GNU-flavoured shell all day; 26.04 defaults to uutils.
if ! ls --version 2>/dev/null | grep -q GNU; then
  apt-get install -y -q --allow-remove-essential coreutils-from-gnu coreutils-from-uutils-
fi
ls --version | grep -q GNU

log "locale, aliases"
sed -i 's/^# *en_US.UTF-8 UTF-8/en_US.UTF-8 UTF-8/' /etc/locale.gen
locale-gen en_US.UTF-8 >/dev/null && update-locale LANG=en_US.UTF-8
ln -sf /usr/bin/fdfind /usr/local/bin/fd
ln -sf /usr/bin/batcat /usr/local/bin/bat
# The macOS clipboard commands scripts call (platinum's env.sh keys): the computer's clipboard
# over the link. Box setup writes the same shims (and /usr/local/bin/security, pt-postgres).
printf '#!/bin/sh\nexec /usr/local/bin/ptxp local copy\n' > /usr/local/bin/pbcopy
printf '#!/bin/sh\nexec /usr/local/bin/ptxp local paste\n' > /usr/local/bin/pbpaste
chmod 755 /usr/local/bin/pbcopy /usr/local/bin/pbpaste

# --- 3. the user and the local tool root -------------------------------------
log "user dev"
if id ubuntu >/dev/null 2>&1 && [ "$(id -u ubuntu)" = 1000 ]; then userdel -r ubuntu 2>/dev/null || userdel ubuntu; fi
id dev >/dev/null 2>&1 || useradd -m -d /home/dev -s /usr/bin/zsh -u 1000 -U dev
usermod -aG docker dev
getent group kvm >/dev/null && usermod -aG kvm dev || true
echo 'dev ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/dev && chmod 440 /etc/sudoers.d/dev
install -d -m 755 -o dev -g dev "$PT" /work /work/.cache
install -d -m 755 -o dev -g dev /work/.kortix /work/.cache/pnpm-store /work/.data
for d in bin npm npm/bin npm/lib mise mise/state bun pnpm corepack rustup cargo go uv ms-playwright; do install -d -o dev -g dev "$PT/$d"; done

# One environment for login shells, zsh, su/sudo (PAM) and agents' subshells.
install -d -m 755 /etc/pt-experience
cat > /etc/pt-experience/env.sh <<'EOF'
# Platinum Experience: binaries and toolchains on this box's disk, config on the shared home.
PT=/opt/pt
export MISE_DATA_DIR=$PT/mise MISE_STATE_DIR=$PT/mise/state MISE_CACHE_DIR=/work/.cache/mise
export NPM_CONFIG_PREFIX=$PT/npm BUN_INSTALL=$PT/bun PNPM_HOME=$PT/pnpm
export RUSTUP_HOME=$PT/rustup CARGO_HOME=$PT/cargo
export GOPATH=$PT/go GOBIN=$PT/go/bin GOMODCACHE=/work/.cache/go/mod GOCACHE=/work/.cache/go/build
export UV_PYTHON_INSTALL_DIR=$PT/uv/python UV_TOOL_DIR=$PT/uv/tools UV_TOOL_BIN_DIR=$PT/uv/bin
export PLAYWRIGHT_BROWSERS_PATH=$PT/ms-playwright
export XDG_CACHE_HOME=/work/.cache npm_config_cache=/work/.cache/npm BUN_INSTALL_CACHE_DIR=/work/.cache/bun
export UV_CACHE_DIR=/work/.cache/uv PIP_CACHE_DIR=/work/.cache/pip TURBO_CACHE_DIR=/work/.cache/turbo
# /opt/pt first: the shared home's ~/.local/bin never shadows this box's toolchains.
export PATH="$PT/bin:$PT/npm/bin:$PT/bun/bin:$PT/pnpm:$PT/cargo/bin:$PT/go/bin:$PT/uv/bin:$PT/mise/shims:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$HOME/.local/bin"
# pnpm reads npm_config_store_dir; PNPM_STORE_DIR is what scripts look at. Corepack: a repo's
# packageManager picks pnpm; outside one, corepack's pinned known-good release, never latest.
export PNPM_STORE_DIR=/work/.cache/pnpm-store npm_config_store_dir=/work/.cache/pnpm-store KORTIX_HOME=/work/.kortix
export COREPACK_HOME=$PT/corepack COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_DEFAULT_TO_LATEST=0
# A mise.toml under /work (onboarding writes /work/mise.toml) needs no `mise trust` prompt.
export MISE_TRUSTED_CONFIG_PATHS=/work
export BROWSER=/usr/local/bin/pt-open IS_SANDBOX=1 COLORTERM=truecolor LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8
[ -f /etc/pt-env ] && . /etc/pt-env
[ -f /etc/pt-experience/box ] && export PT_BOX="$(cat /etc/pt-experience/box)"
EOF
ln -sf /etc/pt-experience/env.sh /etc/profile.d/pt-experience.sh
grep -q pt-experience/env.sh /etc/zsh/zshenv 2>/dev/null || echo '. /etc/pt-experience/env.sh' >> /etc/zsh/zshenv
# zsh defaults live in /etc/zsh (box setup writes /etc/pt-experience/zshrc); ~/.zshrc is the user's.
# Ubuntu's global compinit would audit and dump into the shared home on every shell: ours caches on /work.
grep -q skip_global_compinit /etc/zsh/zshenv 2>/dev/null || echo 'skip_global_compinit=1' >> /etc/zsh/zshenv
grep -q pt-experience/zshrc /etc/zsh/zshrc 2>/dev/null || echo '[ -f /etc/pt-experience/zshrc ] && . /etc/pt-experience/zshrc' >> /etc/zsh/zshrc
# pam_env (su, sudo -i, login) reads /etc/environment: the exec API's plain `sh` sees the same tools.
cat > /etc/environment <<'EOF'
PATH="/opt/pt/bin:/opt/pt/npm/bin:/opt/pt/bun/bin:/opt/pt/pnpm:/opt/pt/cargo/bin:/opt/pt/go/bin:/opt/pt/uv/bin:/opt/pt/mise/shims:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
MISE_DATA_DIR=/opt/pt/mise
MISE_STATE_DIR=/opt/pt/mise/state
MISE_CACHE_DIR=/work/.cache/mise
NPM_CONFIG_PREFIX=/opt/pt/npm
RUSTUP_HOME=/opt/pt/rustup
CARGO_HOME=/opt/pt/cargo
COREPACK_HOME=/opt/pt/corepack
COREPACK_ENABLE_DOWNLOAD_PROMPT=0
COREPACK_DEFAULT_TO_LATEST=0
PNPM_STORE_DIR=/work/.cache/pnpm-store
npm_config_store_dir=/work/.cache/pnpm-store
KORTIX_HOME=/work/.kortix
LANG=en_US.UTF-8
EOF

# Unprivileged user namespaces: bubblewrap (Claude Code's sandbox) and Chromium's sandbox
# need them; the Ubuntu guest kernel restricts them via AppArmor. The VM is the boundary.
cat > /etc/sysctl.d/60-pt-experience.conf <<'EOF'
kernel.apparmor_restrict_unprivileged_userns = 0
fs.inotify.max_user_watches = 1048576
fs.inotify.max_user_instances = 8192
EOF
# Open files: dev servers, watchers and Docker on one box (no systemd: pam_limits for login shells).
cat > /etc/security/limits.d/60-pt-experience.conf <<'EOF'
* soft nofile 65536
* hard nofile 1048576
EOF

# Docker: default bridge networking (the kmod disk supplies bridge/veth/nf_tables/overlay).
install -d /etc/docker
[ -f /etc/docker/daemon.json ] || echo '{ "log-driver": "local" }' > /etc/docker/daemon.json

# Storage classes (docs/internal/storage-classes.md): a box made from this
# image places its rebuildable data on the scratch disk from the start
# (ptxp placement.rs; xfsprogs above makes its reflink deps filesystem).
echo on > /etc/pt-experience/placement

# --- 4. version manager + runtimes (as dev, into /opt/pt) --------------------
log "mise + runtimes"
wait $P_MISE
MISE_INSTALL_PATH=/usr/local/bin/mise sh "$DL/mise-install.sh" >/dev/null
install -d /etc/mise
cat > /etc/mise/config.toml <<EOF
# Box defaults. Your ~/.config/mise/config.toml (shared home) and a project's mise.toml win.
[tools]
node = "$NODE_MAJOR"
bun = "$BUN_VERSION"
go = "$GO_VERSION"
uv = "latest"
yq = "latest"
[settings]
idiomatic_version_file_enable_tools = ["node"]
EOF
as_dev() { runuser -u dev -- env HOME=/home/dev bash -c ". /etc/pt-experience/env.sh; $1"; }
as_dev "mise install --yes && mise reshim"
# pnpm through corepack: each repo's packageManager picks its version (suna: 8.11), never latest.
as_dev "corepack enable --install-directory $PT/npm/bin pnpm yarn && corepack install -g pnpm@$PNPM_PIN >/dev/null"

log "cloudflared $CLOUDFLARED_VERSION, gitleaks $GITLEAKS_VERSION"
wait $P_CFD && dpkg -i "$DL/cloudflared.deb" >/dev/null
wait $P_GL && tar -xzf "$DL/gitleaks.tgz" -C /usr/local/bin gitleaks && chmod 755 /usr/local/bin/gitleaks

wait $P_RUST
{ if [ -x "$PT/cargo/bin/rustup" ]; then as_dev "rustup update stable"; else
    as_dev "$DL/rustup-init -y -q --no-modify-path --profile minimal --default-toolchain stable -c clippy,rustfmt,rust-src,rust-analyzer"; fi; } & P_RUSTUP=$!

log "aws cli"
wait $P_AWS
( cd "$DL" && unzip -q awscli.zip && ./aws/install --update -i /usr/local/aws-cli -b /usr/local/bin >/dev/null )

# --- 5. coding agents: npm into the dev-owned prefix, self-updating per box --
log "coding agents"
as_dev "npm install -g --no-fund --no-audit @anthropic-ai/claude-code @openai/codex opencode-ai @earendil-works/pi-coding-agent @dotenvx/dotenvx@$DOTENVX_VERSION"
# This box's live context (~/.pt/context.md → /run/pt/context.md, written by ptxp agent) in
# front of every session: Claude Code's managed SessionStart hook, opencode's system
# instructions. Box setup rewrites both (ptxp skill_box.rs, byte-identical; a test checks).
install -d -m 755 /etc/claude-code/managed-settings.d /etc/opencode
printf '%s\n' '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"cat ~/.pt/context.md 2>/dev/null || true","timeout":5}]}]}}' > /etc/claude-code/managed-settings.d/ptxp.json
printf '%s\n' '{"$schema":"https://opencode.ai/config.json","instructions":["~/.pt/context.md"]}' > /etc/opencode/opencode.json

log "browser system deps (Playwright $PW_VERSION, chromium)"
# root (it runs apt); node resolves through the mise shims on env.sh's PATH
bash -c ". /etc/pt-experience/env.sh; npx -y playwright@$PW_VERSION install-deps chromium" >/dev/null

wait $P_RUSTUP

# --- 6. bill of materials, cleanup -------------------------------------------
log "versions"
as_dev 'for c in node bun pnpm "go version" uv rustc cargo python3 claude codex opencode pi gh aws docker cloudflared "gitleaks version" dotenvx "tmux -V" git zsh; do
  set -- $c; printf "%s\t%s\n" "$1" "$( ( [ $# -gt 1 ] && "$@" || "$1" --version ) 2>&1 | head -1)"; done' > /etc/pt-experience/versions.tsv
cat /etc/pt-experience/versions.tsv
echo "$REV" > /etc/pt-experience/rev
apt-get clean
rm -rf /var/lib/apt/lists/* "$DL" /root/.npm /root/.cache
if [ "$BUILD" = 1 ]; then
  rm -f /etc/dpkg/dpkg.cfg.d/90pt-unsafe-io
  rm -rf /work/.cache/* /tmp/* /home/dev/.npm /home/dev/.cache
fi
log "done rev $REV"
