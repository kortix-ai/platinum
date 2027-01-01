// The Platinum Experience: names and the box image, in one place.
// docs/internal/ptxp.md is the contract; keep the two in step.

export const TEMPLATE = 'pt-experience';
/** Bumped whenever the steps below change (written into the image; `ptxp image --rebuild`). */
export const TEMPLATE_REV = '2';
export const HOME_MOUNT = '/home/dev';
export const WORK = '/work';
export const BOX_PREFIX = 'box-';
export const META = { kind: 'pt.experience', box: 'pt.box', home: 'pt.home' } as const;
export const HOOK_BEGIN = '# >>> platinum experience >>>';
export const HOOK_END = '# <<< platinum experience <<<';

export function homeVolume(): string {
  return process.env.PT_HOME_VOLUME || 'home';
}

export const BOX_DEFAULTS = { cpu: 4, ram_mb: 8192, disk_gb: 40 };

// Every box runs this as root at first start (idempotent, re-run on each start).
// The home volume is mounted over /home/dev, so anything that must exist in it
// is created here, not baked into the image.
export const BOOTSTRAP = String.raw`set -e
if ! id dev >/dev/null 2>&1; then
  id ubuntu >/dev/null 2>&1 && userdel ubuntu 2>/dev/null || true
  useradd -M -d /home/dev -s /usr/bin/zsh -u 1000 dev
  echo "dev ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/dev && chmod 440 /etc/sudoers.d/dev
fi
install -d -o dev -g dev -m 755 /work /work/.cache
H=/home/dev
# Files written through the volume files API (onboarding) arrive owned by root.
find $H -xdev ! -user dev ! -path "$H/lost+found*" -exec chown -h dev:dev {} + 2>/dev/null || true
as_dev() { su - dev -s /bin/sh -c "$1"; }
[ -e $H/code ] || as_dev "ln -s /work $H/code"
[ -e $H/Desktop ] || as_dev "mkdir -p $H/Desktop"
[ -e $H/.pt ] || as_dev "mkdir -p $H/.pt"
printf '#!/bin/sh\nexec /home/dev/.local/bin/pt local open "$@"\n' > /usr/local/bin/pt-open && chmod 755 /usr/local/bin/pt-open
ln -sf /usr/local/bin/pt-open /usr/local/bin/xdg-open
cat > /etc/tmux.conf <<'PTTMUX'
# Platinum Experience: tmux that feels like your local terminal, not like tmux.
set -g default-terminal "tmux-256color"
set -ga terminal-features ",*:RGB:clipboard:extkeys:focus:title:usstyle:sync"
set -g escape-time 0
set -g status off
set -g history-limit 100000
set -g set-clipboard on
set -g allow-passthrough on
set -g focus-events on
set -g extended-keys always
set -g set-titles on
set -g set-titles-string "#{?PT_BOX,#{PT_BOX},box} · #{b:pane_current_path} — #{pane_current_command}"
set -g mouse off
set -g bell-action any
setw -g aggressive-resize on
# No alternate screen: output scrolls into your own terminal's scrollback,
# so trackpad scrolling, search and selection work exactly as they do locally.
set -ga terminal-overrides ",*:smcup@:rmcup@"
PTTMUX
if [ ! -e $H/.zshrc ]; then
  as_dev "cp /etc/pt-experience/zshrc $H/.zshrc"
fi
# Credentials uploaded through the files API land without their local modes.
for f in .claude/.credentials.json .codex/auth.json .aws/credentials .config/gh/hosts.yml .local/share/opencode/auth.json .npmrc; do
  [ -f "$H/$f" ] && chmod 600 "$H/$f" 2>/dev/null || true
done
[ -d $H/.ssh ] && chmod 700 $H/.ssh 2>/dev/null && find $H/.ssh -type f -name 'id_*' ! -name '*.pub' -exec chmod 600 {} + 2>/dev/null || true
if [ -f $H/.config/gh/hosts.yml ]; then as_dev "gh auth setup-git >/dev/null 2>&1 || true"; fi
echo ok
`;

const ZSHRC = String.raw`# Platinum Experience: this file lives on your home volume, so every box shares it.
# Put your own additions in ~/.zshrc.local.
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/usr/local/bin:$PATH"
HISTFILE=~/.zsh_history HISTSIZE=200000 SAVEHIST=200000
setopt SHARE_HISTORY INC_APPEND_HISTORY HIST_IGNORE_ALL_DUPS HIST_REDUCE_BLANKS AUTO_CD
autoload -Uz compinit && compinit -d /work/.cache/zcompdump
[ -f /usr/share/zsh-autosuggestions/zsh-autosuggestions.zsh ] && . /usr/share/zsh-autosuggestions/zsh-autosuggestions.zsh
[ -f /usr/share/zsh-syntax-highlighting/zsh-syntax-highlighting.zsh ] && . /usr/share/zsh-syntax-highlighting/zsh-syntax-highlighting.zsh
autoload -Uz vcs_info; precmd() { vcs_info }
zstyle ':vcs_info:git:*' formats ' %F{244}%b%f'
setopt PROMPT_SUBST
PROMPT='%F{white}%B\${PT_BOX:-box}%b%f %F{244}%~%f\${vcs_info_msg_0_} %F{white}›%f '
alias ll='ls -lah' g=git c=claude cx=codex
[ -f ~/.zshrc.local ] && . ~/.zshrc.local
cd /work 2>/dev/null || true
`;

const PROFILE = String.raw`# Platinum Experience: caches on the root disk, never on the shared home volume.
export XDG_CACHE_HOME=/work/.cache
export npm_config_cache=/work/.cache/npm
export BUN_INSTALL_CACHE_DIR=/work/.cache/bun
export UV_CACHE_DIR=/work/.cache/uv
export PIP_CACHE_DIR=/work/.cache/pip
export GOMODCACHE=/work/.cache/go/mod GOCACHE=/work/.cache/go/build
export CARGO_HOME=/work/.cache/cargo
export TURBO_CACHE_DIR=/work/.cache/turbo
export PATH="$HOME/.local/bin:$PATH"
# Links and logins open in the browser of the computer you are working from.
export BROWSER=/usr/local/bin/pt-open
export DISABLE_AUTOUPDATER=1
export IS_SANDBOX=1
export COLORTERM=truecolor
export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8
[ -f /etc/pt-env ] && . /etc/pt-env
[ -f /etc/pt-experience/box ] && export PT_BOX="$(cat /etc/pt-experience/box)"
`;

const b64 = (s: string) => Buffer.from(s).toString('base64');

/** The from-spec body of the box template. */
export function templateSpec(): Record<string, unknown> {
  const install = [
    'set -e',
    'export DEBIAN_FRONTEND=noninteractive',
    'apt-get update',
    'apt-get install -y --no-install-recommends ca-certificates curl wget gnupg git git-lfs tmux zsh zsh-autosuggestions zsh-syntax-highlighting sudo less nano vim ripgrep fd-find jq unzip zip xz-utils build-essential pkg-config python3 python3-venv python3-pip openssh-client rsync htop locales e2fsprogs procps file tree',
    'sed -i "s/# en_US.UTF-8/en_US.UTF-8/" /etc/locale.gen && locale-gen',
    'ln -sf /usr/bin/fdfind /usr/local/bin/fd',
    // Node 22 + gh, from their own repositories.
    'curl -fsSL https://deb.nodesource.com/setup_22.x | bash -',
    'install -d -m 755 /etc/apt/keyrings',
    'curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli.gpg',
    'echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list',
    'apt-get update && apt-get install -y nodejs gh',
    // AWS CLI v2.
    'cd /tmp && curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-$(uname -m).zip" -o awscli.zip && unzip -q awscli.zip && ./aws/install && rm -rf aws awscli.zip',
    // bun + uv system-wide.
    'curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash',
    'curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin INSTALLER_NO_MODIFY_PATH=1 sh',
    // The agents.
    'npm install -g @anthropic-ai/claude-code @openai/codex opencode-ai @mariozechner/pi-coding-agent',
    // The user.
    // Ubuntu images ship `ubuntu` as uid 1000; dev takes that uid (tmux's socket path depends on it).
    'id ubuntu >/dev/null 2>&1 && userdel -r ubuntu || true',
    'id dev >/dev/null 2>&1 || useradd -m -s /usr/bin/zsh -u 1000 dev',
    'echo "dev ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/dev && chmod 440 /etc/sudoers.d/dev',
    'install -d -m 755 /etc/pt-experience /work',
    `echo ${b64(ZSHRC)} | base64 -d > /etc/pt-experience/zshrc`,
    `echo ${b64(PROFILE)} | base64 -d > /etc/profile.d/pt-experience.sh`,
    `echo ${b64(BOOTSTRAP)} | base64 -d > /usr/local/bin/pt-experience-bootstrap && chmod 755 /usr/local/bin/pt-experience-bootstrap`,
    // zsh reads /etc/zsh/zprofile, not /etc/profile.d.
    'echo ". /etc/profile.d/pt-experience.sh" >> /etc/zsh/zshenv',
    `echo "${TEMPLATE_REV}" > /etc/pt-experience/rev`,
    'apt-get clean && rm -rf /var/lib/apt/lists/* /root/.npm',
  ].join('\n');
  return {
    name: TEMPLATE,
    base_image: 'docker.io/library/ubuntu:24.04',
    default_cpu: BOX_DEFAULTS.cpu,
    default_ram_mb: BOX_DEFAULTS.ram_mb,
    default_disk_gb: BOX_DEFAULTS.disk_gb,
    size_mb: 12288,
    steps: [{ op: 'run', cmd: install }],
  };
}
