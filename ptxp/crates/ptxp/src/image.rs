//! The box image and box setup, as text (port of box/spec.ts, rebuilt on
//! docs/internal/ptxp.md "The box image"). The image is `ptxp/image/setup.sh`
//! run once at template build; box setup always runs THIS binary's
//! [`bootstrap_script`], not the image's copy, so a setup change reaches
//! existing boxes.

use base64::Engine;
use serde_json::{json, Value};

/// Bumped whenever the image steps change (`ptxp image --rebuild`). Matches
/// `REV` in ptxp/image/setup.sh.
pub const TEMPLATE_REV: &str = ptxp_api::spec::IMAGE_REV;

/// The image build: Ubuntu 26.04 + the stack, idempotent (also `sudo bash` on a box).
pub const SETUP_SH: &str = include_str!("../../../image/setup.sh");

/// `/usr/local/bin/pt-postgres`: a repo's loopback dev Postgres in Docker
/// (platinum's `DATABASE_URL`; on the Mac a launchd postgres). Baked into the
/// image and written by box setup, so older boxes have it too.
pub const PT_POSTGRES: &str = include_str!("../../../image/pt-postgres");

/// Ubuntu 26.04, pinned by digest (the platform takes no floating tags).
/// `PTXP_BASE_IMAGE` overrides it (the 24.04 fallback: `ubuntu:24.04`).
pub const BASE_IMAGE: &str = "docker.io/library/ubuntu:resolute-20261006@sha256:c098726dd9b9733f3e885f8de0ef375206a311b0a317eadc40d347b1115fb944";

/// The first line of the build step; `ptxp image` reads it back from the
/// live template to tell whether it is current.
pub fn rev_marker() -> String {
    format!("# ptxp image rev {TEMPLATE_REV}")
}

/// The `POST /v1/templates/from-spec` body: the base, the step that runs
/// setup.sh (first: [`template_rev`] reads its marker), the inline helper
/// files, the guest kernel's full module tree (`kernel_modules: container`:
/// overlayfs, bridge, veth, nf_tables for dockerd; the default runtime
/// profile carries only the transport modules), and the template's minimum
/// size (a box below it is refused: 2 vCPU / 4 GiB keep small test boxes
/// possible; ptxp always sends a size).
pub fn template_spec() -> Value {
    let b64 = base64::engine::general_purpose::STANDARD.encode(SETUP_SH);
    let base = std::env::var("PTXP_BASE_IMAGE").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| BASE_IMAGE.to_string());
    let cmd = format!(
        "{}\nset -e\necho {b64} | base64 -d > /tmp/pt-box-setup.sh\nPT_IMAGE_BUILD=1 bash /tmp/pt-box-setup.sh\nrm -f /tmp/pt-box-setup.sh",
        rev_marker()
    );
    json!({
        "name": ptxp_api::spec::TEMPLATE,
        "base_image": base,
        "default_cpu": 2,
        "default_ram_mb": 4096,
        "default_disk_gb": ptxp_api::spec::TEMPLATE_DISK_GB,
        "size_mb": 12288,
        "steps": [
            { "op": "run", "cmd": cmd },
            { "op": "copy", "content_b64": base64::engine::general_purpose::STANDARD.encode(PT_POSTGRES), "dst": "/usr/local/bin/pt-postgres", "mode": "755" },
            { "op": "kernel_modules", "profile": "container" },
        ],
    })
}

/// The rev a template's build spec was made from ("1" for the TS
/// prototype's, which wrote `/etc/pt-experience/rev`), or None.
pub fn template_rev(tpl: &Value) -> Option<String> {
    let spec = tpl.get("buildSpec").or_else(|| tpl.get("build_spec"))?;
    let cmd = spec.pointer("/steps/0/cmd")?.as_str()?;
    if let Some(rest) = cmd.strip_prefix("# ptxp image rev ") {
        return rest.lines().next().map(|s| s.trim().to_string());
    }
    let i = cmd.rfind("> /etc/pt-experience/rev")?;
    let head = cmd[..i].trim_end();
    let q = head.trim_end_matches(['"', '\'']);
    let start = q.rfind(['"', '\'', ' ']).map_or(0, |j| j + 1);
    Some(q[start..].to_string()).filter(|s| !s.is_empty())
}

/// Box setup as root (idempotent; create, fork, resize, up): dev holds uid
/// 1000, /work owned by dev, the home's ownership and credential modes,
/// ~/code → /work, Desktop, .pt, /etc/tmux.conf, the zsh defaults,
/// `gh auth setup-git`, BROWSER and xdg-open → `ptxp local open`. Prints
/// `ok` last. What keeps running is [`daemons_script`].
pub fn bootstrap_script() -> String {
    format!(
        r#"set -e
H=/home/dev
B={bin}
as_dev() {{ runuser -u dev -- env HOME=$H sh -c "$1"; }}
# dev holds uid 1000: tmux's socket path depends on it, and Ubuntu's image
# gives it to `ubuntu` (lesson 3).
if ! id -u dev >/dev/null 2>&1; then
  u=$(getent passwd 1000 | cut -d: -f1)
  if [ -n "$u" ]; then userdel "$u" 2>/dev/null || usermod -u 1999 "$u"; fi
  g=$(getent group 1000 | cut -d: -f1)
  if [ -n "$g" ] && [ "$g" != dev ]; then groupdel "$g" 2>/dev/null || groupmod -g 1999 "$g" 2>/dev/null || true; fi
  getent group dev >/dev/null || groupadd -g 1000 dev 2>/dev/null || groupadd dev
  useradd -M -d $H -s "$(command -v zsh || echo /bin/bash)" -u 1000 -g dev dev
fi
echo 'dev ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/dev && chmod 440 /etc/sudoers.d/dev
if getent group docker >/dev/null; then usermod -aG docker dev 2>/dev/null || true; fi
install -d -m 755 /etc/pt-experience
{work}install -d -m 755 /work /work/.cache /work/.cache/zsh /etc/pt-experience
chown dev:dev /work /work/.cache /work/.cache/zsh
chown dev:dev $H 2>/dev/null || true
# Files written through the volume files API arrive owned by root and
# without their local modes (lesson 4): the credentials now, the rest of the
# home in the background (a walk of a big home over FUSE takes seconds).
{own}
# A parent the upload already wrote (~/.local) is root's until the chown
# above reaches it: then root makes the folder and hands it to dev.
for d in Desktop .pt .local/bin .config; do [ -e "$H/$d" ] || as_dev "mkdir -p '$H/$d'" 2>/dev/null || {{ mkdir -p "$H/$d" && chown dev:dev "$H/$d"; }}; done
[ -e $H/code ] || [ -L $H/code ] || as_dev "ln -s /work $H/code"
# ~/.pt/context.md is this box's own (the home is shared): a link to /run;
# Claude Code's managed hook and opencode's system config put it in front
# of every session.
{agents}# The environment: rev 3 images have /etc/pt-experience/env.sh (profile.d
# links to it: never write through that link); older ones get it here.
if [ ! -f /etc/pt-experience/env.sh ]; then
  base64 -d > /etc/profile.d/pt-experience.sh <<'PTXP_B64'
{profile}
PTXP_B64
  grep -q profile.d/pt-experience.sh /etc/zsh/zshenv 2>/dev/null || echo '. /etc/profile.d/pt-experience.sh' >> /etc/zsh/zshenv
fi
base64 -d > /etc/pt-experience/zshrc <<'PTXP_B64'
{zshrc}
PTXP_B64
if [ ! -e $H/.zshrc ]; then
  as_dev "printf '%s\n' '# Your zsh config, on the home every box shares. The box defaults: /etc/pt-experience/zshrc.' '[ -f /etc/pt-experience/zshrc ] && . /etc/pt-experience/zshrc' '[ -f ~/.zshrc.local ] && . ~/.zshrc.local' > $H/.zshrc"
fi
base64 -d > /etc/tmux.conf <<'PTXP_B64'
{tmux}
PTXP_B64
# zsh defaults from /etc/zsh (a ~/.zshrc without the line still gets them,
# once); Ubuntu's global compinit would dump into the shared home.
grep -q skip_global_compinit /etc/zsh/zshenv 2>/dev/null || echo 'skip_global_compinit=1' >> /etc/zsh/zshenv
if [ -f /etc/zsh/zshrc ] || [ -d /etc/zsh ]; then grep -q pt-experience/zshrc /etc/zsh/zshrc 2>/dev/null || echo '[ -f /etc/pt-experience/zshrc ] && . /etc/pt-experience/zshrc' >> /etc/zsh/zshrc; fi
# Every setup (so existing boxes get it too): the PATH order, the author's
# repos' caches, moved secrets; the macOS names scripts call.
base64 -d > /etc/pt-experience/env-extra.sh <<'PTXP_B64'
{extra}
PTXP_B64
grep -q pt-experience/env-extra.sh /etc/zsh/zshenv 2>/dev/null || echo '[ -f /etc/pt-experience/env-extra.sh ] && . /etc/pt-experience/env-extra.sh' >> /etc/zsh/zshenv
# After pt-experience.sh in a login shell, as in zsh (zshenv): `-extra` sorted
# before `.sh`, so a bash -l (an agent's exec, the suna tooling) had env.sh's
# /work caches win over this file's scratch ones.
rm -f /etc/profile.d/pt-experience-extra.sh
ln -sf /etc/pt-experience/env-extra.sh /etc/profile.d/pt-experience.zz-extra.sh
# PATH: the image's env.sh set it whole in every zsh (zshenv), dropping a
# caller's own folders; path.sh adds only what is missing.
base64 -d > /etc/pt-experience/path.sh <<'PTXP_B64'
{path}
PTXP_B64
if [ -f /etc/pt-experience/env.sh ]; then sed -i 's|^export PATH="\$PT/bin:.*|. /etc/pt-experience/path.sh|' /etc/pt-experience/env.sh; fi
if [ -d /opt/pt ]; then
  install -d -o dev -g dev /opt/pt/bin
  base64 -d > /opt/pt/bin/pnpm <<'PTXP_B64'
{pnpm}
PTXP_B64
  chmod 755 /opt/pt/bin/pnpm && chown dev:dev /opt/pt/bin/pnpm
fi
base64 -d > /usr/local/bin/security <<'PTXP_B64'
{security}
PTXP_B64
chmod 755 /usr/local/bin/security
base64 -d > /usr/local/bin/pt-postgres <<'PTXP_B64'
{pg}
PTXP_B64
chmod 755 /usr/local/bin/pt-postgres
# git with a safety net (gitnet.rs): before a command that can destroy work no
# commit holds, a copy goes to /work/.recovered (`ptxp recover`). Never over a
# git someone else put in /usr/local/bin.
if [ -x /usr/bin/git ] && {{ [ ! -e /usr/local/bin/git ] || grep -q 'ptxp: git with a safety net' /usr/local/bin/git; }}; then
  base64 -d > /usr/local/bin/.git.ptxp <<'PTXP_B64'
{gitw}
PTXP_B64
  chmod 755 /usr/local/bin/.git.ptxp && mv -f /usr/local/bin/.git.ptxp /usr/local/bin/git
fi
printf '#!/bin/sh\nexec {bin} local copy\n' > /usr/local/bin/pbcopy && chmod 755 /usr/local/bin/pbcopy
printf '#!/bin/sh\nexec {bin} local paste\n' > /usr/local/bin/pbpaste && chmod 755 /usr/local/bin/pbpaste
# Coding agents read a pasted image with xclip / wl-paste: the computer's clipboard.
# notify-send: a tool or agent announcing a finished job reaches the computer.
for t in xclip wl-paste wl-copy notify-send; do printf '#!/bin/sh\nexec {bin} local %s -- "$@"\n' "$t" > /usr/local/bin/$t && chmod 755 /usr/local/bin/$t; done
# The computer's files at /mac (the link agent mounts them as dev, through
# sudo), and its paths as they are: a screenshot dragged into a terminal is
# /var/folders/…/T/TemporaryItems/…; a repo is /Users/<user>/…. Only where
# the box has nothing of its own; /tmp stays the box's.
grep -q ' /mac ' /proc/self/mountinfo 2>/dev/null || install -d -o dev -g dev -m 755 /mac
[ -e /Users ] || [ -L /Users ] || ln -s /mac/Users /Users
[ -e /var/folders ] || [ -L /var/folders ] || ln -s /mac/private/var/folders /var/folders
if [ ! -e /private/var/folders ] && [ ! -L /private/var/folders ]; then install -d -m 755 /private/var && ln -s /mac/private/var/folders /private/var/folders; fi
# File watchers of big monorepos (dev servers, tsc --watch) on top of each other.
printf 'fs.inotify.max_user_watches = 1048576\nfs.inotify.max_user_instances = 8192\n' > /etc/sysctl.d/61-ptxp-inotify.conf
sysctl -q -p /etc/sysctl.d/61-ptxp-inotify.conf 2>/dev/null || true
install -d -o dev -g dev /work/.kortix /work/.cache/pnpm-store /work/.data
[ -d /opt/pt ] && install -d -o dev -g dev /opt/pt/bin
# Links and logins open in the browser of the computer you work from.
printf '#!/bin/sh\nexec {bin} local open "$@"\n' > /usr/local/bin/pt-open && chmod 755 /usr/local/bin/pt-open
ln -sf /usr/local/bin/pt-open /usr/local/bin/xdg-open
# `open <url|file>` as on a Mac (scripts and agents call it): this computer's browser.
ln -sf /usr/local/bin/pt-open /usr/local/bin/open
if [ -f $H/.config/gh/hosts.yml ] && command -v gh >/dev/null 2>&1; then as_dev "gh auth setup-git >/dev/null 2>&1 || true"; fi
echo ok
"#,
        bin = ptxp_api::spec::BOX_BIN,
        agents = crate::skill_box::setup_script(),
        work = crate::work::work_script(),
        profile = b64(profile()),
        zshrc = b64(zshrc()),
        tmux = b64(tmux_conf()),
        extra = b64(&format!("{}{}", env_extra(), crate::work::env_block())),
        own = own_home_script().trim_end(),
        security = b64(security_shim()),
        path = b64(path_sh()),
        pnpm = b64(pnpm_wrapper()),
        pg = b64(PT_POSTGRES),
        gitw = b64(&crate::gitnet::wrapper(crate::gitnet::REAL_GIT, ptxp_api::spec::BOX_BIN)),
    )
}

/// The home's credentials owned by dev and 0600, the top of the home dev's.
/// Box setup runs it (the rest goes in the background, [`daemons_script`]).
pub fn own_home_script() -> &'static str {
    r#"H=/home/dev
for f in .claude/.credentials.json .codex/auth.json .aws/credentials .config/gh/hosts.yml .local/share/opencode/auth.json .npmrc .netrc .docker/config.json .config/platinum/credentials; do
  if [ -f "$H/$f" ]; then chown dev:dev "$H/$f" 2>/dev/null || true; chmod 600 "$H/$f" 2>/dev/null || true; fi
done
if [ -d $H/.pt/secrets ]; then chown -R dev:dev $H/.pt/secrets 2>/dev/null || true; chmod -R go-rwx $H/.pt/secrets 2>/dev/null || true; fi
if [ -d $H/.ssh ]; then
  chown -R dev:dev $H/.ssh 2>/dev/null || true; chmod 700 $H/.ssh 2>/dev/null || true
  find $H/.ssh -type f ! -name '*.pub' -exec chmod 600 {} + 2>/dev/null || true
fi
# ~/.pt/manifest.json has one writer, ptxp through the files API: a chown
# here is a change the mount syncs back, racing the next API write into
# "manifest (conflict …).json" copies. It stays root's (0644, readable);
# copies an older build left are removed (only ptxp's own).
find $H -maxdepth 2 -xdev ! -user dev ! -path "$H/lost+found*" ! -path "$H/.pt/manifest*" -exec chown -h dev:dev {} + 2>/dev/null || true
for f in "$H/.pt/manifest (conflict "*")".json; do [ -f "$f" ] && rm -f "$f"; done
true
"#
}

/// After onboarding's upload landed (the box booted while it went up): the
/// credentials, then every file the volume API wrote as root, whole. Only
/// non-dev files are changed; a home of 17k files is a few seconds of stat.
pub fn own_uploaded_script() -> String {
    format!("{}\nfind /home/dev -xdev ! -user dev ! -path '/home/dev/lost+found*' ! -path '/home/dev/.pt/manifest*' -exec chown -h dev:dev {{}} + 2>/dev/null; true\n", own_home_script())
}

/// /etc/pt-experience/env-extra.sh, for every shell (zshenv, profile.d):
/// `/opt/pt` before `~/.local/bin` (the shared home's bin must not shadow
/// the box's toolchains), the author's repos' needs (R22), and every
/// variable `ptxp move-secret --env` stored, for login shells.
pub fn env_extra() -> &'static str {
    r#"# Platinum Experience: rewritten by box setup.
if [ -n "$ZSH_VERSION" ]; then
  eval 'path=(${path:#$HOME/.local/bin} "$HOME/.local/bin")'
  __l=; eval '[[ -o login ]]' && __l=1
else
  __p=; __o=$IFS; IFS=:
  for __d in $PATH; do [ "$__d" = "$HOME/.local/bin" ] || __p="${__p:+$__p:}$__d"; done
  IFS=$__o; PATH="$__p:$HOME/.local/bin"; unset __p __o __d
  __l=1 # profile.d: a login shell
fi
export PATH PNPM_STORE_DIR=/work/.cache/pnpm-store npm_config_store_dir=/work/.cache/pnpm-store KORTIX_HOME=/work/.kortix
# corepack: a repo's packageManager, else its pinned default; never the latest pnpm.
export COREPACK_DEFAULT_TO_LATEST=0 COREPACK_ENABLE_DOWNLOAD_PROMPT=0
# dotenvx: keys come from the repo's .env.keys (moved secrets), never an Armor
# login on a box (platinum's infra/env.sh honours this).
export PT_ENV_NO_ARMOR=1
# Moved secrets (ptxp move-secret --env): login shells only, never printed.
# By name (never a glob: zsh stops on one that matches nothing, which an
# empty folder is, and printed that into every login shell).
if [ -n "$__l" ] && [ -d "$HOME/.pt/secrets/env" ]; then
  for __n in $(ls -A "$HOME/.pt/secrets/env" 2>/dev/null); do
    case "$__n" in ''|[0-9]*|*[!A-Za-z0-9_]*) continue ;; esac
    __f="$HOME/.pt/secrets/env/$__n"
    [ -f "$__f" ] || continue
    export "$__n=$(cat "$__f")"
  done
  unset __f __n
fi
unset __l
"#
}

/// /etc/pt-experience/path.sh, sourced by the image's env.sh in place of
/// its fixed `export PATH=…` (box setup rewrites that line): the box's tool
/// folders that are missing go in front of the first system folder, so a
/// caller's own folders stay first. A script that runs
/// `env PATH="$stub/bin:/usr/bin:/bin" zsh -c …` keeps its stub `gh`
/// (company's github-auth-realgit suite; zshenv sources env.sh in every zsh).
pub fn path_sh() -> &'static str {
    r#"# Platinum Experience: the box's tool folders on PATH. Box setup rewrites this file.
__pt_path() {
  [ -n "${ZSH_VERSION:-}" ] && emulate -L sh
  __add=; __p=; __in=; __o=$IFS
  for __d in /opt/pt/bin /opt/pt/npm/bin /opt/pt/bun/bin /opt/pt/pnpm /opt/pt/cargo/bin /opt/pt/go/bin /opt/pt/uv/bin /opt/pt/mise/shims; do
    case ":$PATH:" in *":$__d:"*) ;; *) __add="${__add:+$__add:}$__d" ;; esac
  done
  IFS=:
  for __d in $PATH; do
    if [ -z "$__in" ] && [ -n "$__add" ]; then
      case "$__d" in /usr/local/sbin|/usr/local/bin|/usr/sbin|/usr/bin|/sbin|/bin) __p="${__p:+$__p:}$__add"; __in=1 ;; esac
    fi
    __p="${__p:+$__p:}$__d"
  done
  IFS=$__o
  if [ -z "$__in" ] && [ -n "$__add" ]; then __p="${__p:+$__p:}$__add"; fi
  for __d in /usr/local/sbin /usr/local/bin /usr/sbin /usr/bin /sbin /bin; do
    case ":$__p:" in *":$__d:"*) ;; *) __p="${__p:+$__p:}$__d" ;; esac
  done
  PATH=$__p
  unset __add __p __in __o __d
}
__pt_path; unset -f __pt_path
export PATH
"#
}

/// /opt/pt/bin/pnpm: pnpm itself (corepack's, the next one on PATH), except
/// that `pnpm worktree …` in a checkout of kortix's worktree CLI (suna)
/// gets the dev keys the CLI hands a new worktree's API and web
/// (`SUNA_{API,WEB}_DOTENV_PRIVATE_KEY{,_DEV,_STAGING}`, scripts/worktree/
/// lib/launch-env.ts) from the primary checkout's moved `.env.keys`, for
/// that command and what it starts only. A new worktree has no `.env.keys`;
/// the Mac's CLI falls back to Armor, a box has none (round 1, S12).
pub fn pnpm_wrapper() -> &'static str {
    r#"#!/bin/sh
# ptxp: pnpm, plus the primary checkout's dotenvx dev keys for `pnpm worktree` (suna). Box setup writes it.
self=$(readlink -f "$0" 2>/dev/null || echo "$0")
real=; o=$IFS; IFS=:
for d in $PATH; do
  [ -n "$d" ] && [ -x "$d/pnpm" ] || continue
  [ "$(readlink -f "$d/pnpm" 2>/dev/null)" = "$self" ] && continue
  real="$d/pnpm"; break
done
IFS=$o
[ -n "$real" ] || { echo "pnpm: not on this box's PATH (corepack enable pnpm)" >&2; exit 127; }
if [ "${1:-}" = worktree ] && [ "${PTXP_WORKTREE_KEYS:-1}" != 0 ]; then
  c=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || c=
  r=${c%/.git}
  if [ -n "$c" ] && [ "$r" != "$c" ] && [ -f "$r/scripts/worktree/lib/launch-env.ts" ]; then
    for app in API WEB; do
      f="$r/apps/$(echo "$app" | tr 'A-Z' 'a-z')/.env.keys"
      [ -r "$f" ] || continue
      for s in "" _DEV _STAGING; do
        eval "cur=\${SUNA_${app}_DOTENV_PRIVATE_KEY$s:-}"
        [ -z "$cur" ] || continue
        v=$(sed -n "s/^[[:space:]]*\(export[[:space:]][[:space:]]*\)\{0,1\}DOTENV_PRIVATE_KEY$s[[:space:]]*=[[:space:]]*//p" "$f" | head -n 1)
        v=${v#\"}; v=${v%\"}; v=${v#\'}; v=${v%\'}
        [ -n "$v" ] && export "SUNA_${app}_DOTENV_PRIVATE_KEY$s=$v"
      done
    done
    unset v cur f
  fi
fi
exec "$real" "$@"
"#
}

/// /usr/local/bin/security on a box: `find-generic-password -s S [-a A] -w`
/// from `~/.pt/secrets/keychain/` (`ptxp move-secret --keychain`), exit 44
/// when absent, like macOS. Anything else is not supported here.
pub fn security_shim() -> &'static str {
    r#"#!/bin/sh
# ptxp: the macOS `security` scripts call, answered from secrets moved with
# `ptxp move-secret --keychain` (~/.pt/secrets/keychain/<service>[@<account>]).
[ "$1" = find-generic-password ] || { echo "security: only find-generic-password works on a box (ptxp move-secret)" >&2; exit 1; }
shift; s=; a=; w=
while [ $# -gt 0 ]; do
  case "$1" in
    -s) s=$2; shift 2 ;;
    -a) a=$2; shift 2 ;;
    -w) w=1; shift ;;
    *) shift ;;
  esac
done
d="$HOME/.pt/secrets/keychain"
f="$d/$s"; [ -n "$a" ] && f="$d/$s@$a"
# No -a: like macOS, the first item of that service, when only one is stored.
if [ -z "$a" ] && [ -n "$s" ] && [ ! -f "$f" ]; then
  set -- "$d/$s@"*
  [ $# -eq 1 ] && [ -f "$1" ] && f=$1
fi
[ -n "$s" ] && [ -f "$f" ] || { echo "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain." >&2; exit 44; }
if [ -n "$w" ]; then cat "$f"; echo; else echo "keychain: "ptxp""; echo "    "svce"<blob>="$s""; fi
"#
}

/// What keeps running after setup, started as a managed process by
/// [`crate::setup::setup_box`] (an exec's children are reaped when it
/// answers): dockerd (no systemd on a box: pt-init), the link agent, and
/// the ownership walk of the rest of the home.
/// On a box, the services a box is expected to have up, started if they are
/// not: dockerd (no systemd; nothing restarts it after a stop/start or a
/// wake). Called by `ptxp agent` and by every window's `ptxp hold`, both
/// running as dev (passwordless sudo), so whichever starts first brings the
/// box back. Detached, idempotent, never blocks or prints.
pub fn ensure_box_services() {
    if !std::path::Path::new("/etc/pt-experience/rev").exists() {
        return;
    }
    // The v2 layout: a scratch disk comes back empty after a move to another
    // host (it is never saved), so its folders and links are made again
    // before dockerd starts on it. Waited for: short, and dockerd needs it.
    if crate::work::scratch_here() && !std::path::Path::new(crate::work::SCRATCH_TMP).is_dir() {
        let script = crate::work::scratch_script();
        let mut c = if unsafe { libc::geteuid() } == 0 { std::process::Command::new("sh") } else {
            let mut c = std::process::Command::new("sudo");
            c.args(["-n", "sh"]);
            c
        };
        let _ = c.args(["-c", &script]).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status();
    }
    // Every placed folder (node_modules, .next, target, … on the scratch
    // disk's deps filesystem) mounted again before dockerd, the session
    // restore or a window's shell can write into its empty mount point
    // (placement.rs). Waited for: seconds, once per start.
    if crate::work::scratch_here() {
        crate::placement::ensure_now();
    }
    let up = std::process::Command::new("pgrep").args(["-x", "dockerd"]).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status();
    if matches!(up, Ok(s) if s.success()) {
        return;
    }
    let script = "command -v dockerd >/dev/null 2>&1 || exit 0; pgrep -x dockerd >/dev/null 2>&1 && exit 0; \
        rm -f /var/run/docker.pid /var/run/docker.sock; setsid dockerd >/var/log/dockerd.log 2>&1 </dev/null &";
    let prefix: &[&str] = if unsafe { libc::geteuid() } == 0 { &[] } else { &["sudo", "-n"] };
    let mut c = std::process::Command::new(prefix.first().copied().unwrap_or("sh"));
    if prefix.is_empty() {
        c.args(["-c", script]);
    } else {
        c.args(&prefix[1..]).args(["sh", "-c", script]);
    }
    let _ = c.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn();
}

pub fn daemons_script() -> String {
    format!(
        r#"B={bin}
if command -v dockerd >/dev/null 2>&1 && ! pgrep -x dockerd >/dev/null 2>&1; then
  # A pid file or socket left by the last boot (the root disk survives stop/start)
  # makes dockerd refuse to start: nothing is running, so they are stale.
  rm -f /var/run/docker.pid /var/run/docker.sock
  setsid dockerd >/var/log/dockerd.log 2>&1 </dev/null &
fi
# Running on a binary that setup replaced, or an older build than $B's:
# stopped, so the new one takes over; a newer one is kept (ptxp_keep).
# Only a ptxp counts: /tmp is on the root disk, so a fork or a scaled box
# boots with the pid file of the box it was copied from, and that pid can
# be any process here (the agent then never started on the copy).
{keep}live() {{ ptxp_keep "$(cat "$1" 2>/dev/null || true)"; }}
# The agent's box-local files (context, cleanup record, placement status) are
# in /run/pt, which the host mounts root's at every boot (guest_guard.go):
# dev's again at every start, as box setup makes it (skill_box.rs).
install -d -o dev -g dev -m 755 {run_dir} 2>/dev/null
if [ -x $B ] && ! live {agent_pid}; then
  install -d -m 750 -o root -g dev /run/pt-link
  # dev's log: this root shell opens it, and a later start as dev (the
  # computer's link) must still append to it.
  touch {agent_log} && chown dev:dev {agent_log} 2>/dev/null || true
  setsid runuser -u dev -- $B agent >>{agent_log} 2>&1 </dev/null &
fi
# The agent writes the box context now: an older build's separate writer stops.
if [ -f {old_ctx_pid} ]; then kill "$(cat {old_ctx_pid})" 2>/dev/null; rm -f {old_ctx_pid}; fi
setsid sh -c 'find /home/dev -xdev ! -user dev ! -path "/home/dev/lost+found*" ! -path "/home/dev/.pt/manifest*" -exec chown -h dev:dev {{}} + 2>/dev/null' >/dev/null 2>&1 </dev/null &
# pytest and httpx for the system python3 (Ubuntu's is externally managed:
# no pip install): platinum's offline flow runs `python3 -m pytest` for its
# SDK (round 1, P13). In the background, once.
if command -v apt-get >/dev/null 2>&1 && ! python3 -c 'import pytest, httpx' >/dev/null 2>&1; then
  setsid sh -c 'DEBIAN_FRONTEND=noninteractive apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -y -q python3-pytest python3-httpx' >/var/log/ptxp-python.log 2>&1 </dev/null &
fi
# The first window pays for nothing: zsh's completion dump built (0.56 s on a
# new box), zsh, its plugins and tmux read into the page cache.
setsid runuser -l dev -c 'zsh -il -c "tmux -V"' >/dev/null 2>&1 </dev/null &
sleep 0.2
"#,
        bin = ptxp_api::spec::BOX_BIN,
        keep = ptxp_link::protocol::AGENT_KEEP_SH,
        agent_pid = ptxp_link::protocol::AGENT_PIDFILE,
        agent_log = ptxp_link::protocol::AGENT_LOG,
        old_ctx_pid = "/run/pt-experience/context.pid",
        run_dir = ptxp_link::agent_context::DIR,
    )
}

fn b64(s: &str) -> String {
    let e = base64::engine::general_purpose::STANDARD.encode(s);
    // Heredoc lines of 76: base64 -d takes them, a log reads them.
    e.as_bytes().chunks(76).map(|c| std::str::from_utf8(c).unwrap_or("")).collect::<Vec<_>>().join("\n")
}

/// /etc/tmux.conf: no alternate screen, escape-time 0, extended keys
/// (csi-u: Shift+Enter in agents), truecolor, OSC 52, focus events, titles,
/// no status bar.
pub fn tmux_conf() -> &'static str {
    r##"# Platinum Experience: tmux that feels like your local terminal, not like tmux.
set -g default-terminal "tmux-256color"
set -ga terminal-features ",*:RGB:clipboard:extkeys:focus:title:usstyle:sync"
set -g escape-time 0
set -g status off
set -g history-limit 100000
set -g set-clipboard on
set -g allow-passthrough on
set -g focus-events on
set -g extended-keys always
set -gq extended-keys-format csi-u
set -g set-titles on
set -g set-titles-string "#{?PT_BOX,#{PT_BOX},box} · #{b:pane_current_path} — #{pane_current_command}"
set -g mouse off
set -g bell-action any
setw -g aggressive-resize on
# No alternate screen: output scrolls into your own terminal's scrollback,
# so trackpad scrolling, search and selection work exactly as they do locally.
set -ga terminal-overrides ",*:smcup@:rmcup@"
"##
}

/// The box's zsh defaults (/etc/pt-experience/zshrc). `~/.zshrc` lives on
/// the home volume and sources it; user additions go in ~/.zshrc.local.
pub fn zshrc() -> &'static str {
    r#"# Platinum Experience: the box's zsh defaults. Box setup rewrites this file;
# yours go in ~/.zshrc and ~/.zshrc.local (on the home every box shares).
# /etc/zsh/zshrc sources it, and so does the ~/.zshrc box setup wrote: once.
[[ -n $__PT_ZSHRC ]] && return 0
__PT_ZSHRC=1
typeset -U path
HISTFILE=~/.zsh_history HISTSIZE=200000 SAVEHIST=200000
setopt SHARE_HISTORY INC_APPEND_HISTORY HIST_IGNORE_ALL_DUPS HIST_REDUCE_BLANKS AUTO_CD INTERACTIVE_COMMENTS
# -C: the dump is reused without the audit (530 ms → 30 ms per prompt).
[ -d /work/.cache/zsh ] || mkdir -p /work/.cache/zsh 2>/dev/null
autoload -Uz compinit && compinit -C -d /work/.cache/zsh/zcompdump
[ -f /usr/share/zsh-autosuggestions/zsh-autosuggestions.zsh ] && . /usr/share/zsh-autosuggestions/zsh-autosuggestions.zsh
[ -f /usr/share/zsh-syntax-highlighting/zsh-syntax-highlighting.zsh ] && . /usr/share/zsh-syntax-highlighting/zsh-syntax-highlighting.zsh
(( $+commands[zoxide] )) && eval "$(zoxide init zsh)"
# The machine's name each prompt: `ptxp rename` rewrites the file, and a
# shell opened before keeps going under the new name.
autoload -Uz vcs_info; precmd() { vcs_info; [[ -r /etc/pt-experience/box ]] && PT_BOX=$(</etc/pt-experience/box) }
zstyle ':vcs_info:git:*' formats ' %F{244}%b%f'
setopt PROMPT_SUBST
PROMPT='%F{white}%B${PT_BOX:-box}%b%f %F{244}%~%f${vcs_info_msg_0_} %F{white}›%f '
alias ll='ls -lah' g=git c=claude cx=codex
[[ $PWD == $HOME ]] && cd /work 2>/dev/null
true
"#
}

/// /etc/profile.d/pt-experience.sh for images before rev 3 (rev 3 has
/// /etc/pt-experience/env.sh): caches on /work/.cache, BROWSER, PT_BOX.
pub fn profile() -> &'static str {
    r#"# Platinum Experience: caches on the root disk, never on the shared home volume.
export XDG_CACHE_HOME=/work/.cache
export npm_config_cache=/work/.cache/npm
export BUN_INSTALL_CACHE_DIR=/work/.cache/bun
export UV_CACHE_DIR=/work/.cache/uv
export PIP_CACHE_DIR=/work/.cache/pip
export GOMODCACHE=/work/.cache/go/mod GOCACHE=/work/.cache/go/build
export CARGO_HOME=/work/.cache/cargo
export TURBO_CACHE_DIR=/work/.cache/turbo
export PATH="/usr/local/bin:$PATH:$HOME/.local/bin"
# Links and logins open in the browser of the computer you are working from.
export BROWSER=/usr/local/bin/pt-open
export IS_SANDBOX=1
export COLORTERM=truecolor
export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8
[ -f /etc/pt-env ] && . /etc/pt-env
[ -f /etc/pt-experience/box ] && export PT_BOX="$(cat /etc/pt-experience/box)"
"#
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bash_n(script: &str) {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(tmp.path(), script).unwrap();
        let o = std::process::Command::new("bash").arg("-n").arg(tmp.path()).output().unwrap();
        assert!(o.status.success(), "bash -n: {}", String::from_utf8_lossy(&o.stderr));
    }

    /// The box's `security`: answers from moved secrets, 44 when absent;
    /// env-extra: /opt/pt first, moved variables in login shells only.
    #[test]
    fn the_macos_shims_and_env_work() {
        let h = tempfile::tempdir().unwrap();
        let d = h.path().join(".pt/secrets/keychain");
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("svc@me"), "s3cret").unwrap();
        let shim = h.path().join("security");
        std::fs::write(&shim, security_shim()).unwrap();
        let run = |args: &[&str]| std::process::Command::new("sh").arg(&shim).args(args).env("HOME", h.path()).output().unwrap();
        let o = run(&["find-generic-password", "-s", "svc", "-a", "me", "-w"]);
        assert_eq!((o.status.code(), String::from_utf8_lossy(&o.stdout).trim()), (Some(0), "s3cret"));
        assert_eq!(run(&["find-generic-password", "-s", "nope", "-w"]).status.code(), Some(44));
        // No -a: the service's one stored account (platinum's `dotenvx` Armor item).
        let o = run(&["find-generic-password", "-s", "svc", "-w"]);
        assert_eq!((o.status.code(), String::from_utf8_lossy(&o.stdout).trim()), (Some(0), "s3cret"));
        std::fs::write(d.join("svc@other"), "x").unwrap();
        assert_eq!(run(&["find-generic-password", "-s", "svc", "-w"]).status.code(), Some(44), "two accounts: ambiguous, like a miss");
        let e = h.path().join(".pt/secrets/env");
        std::fs::create_dir_all(&e).unwrap();
        std::fs::write(e.join("MY_TOKEN"), "t0k").unwrap();
        std::fs::write(e.join("bad-name"), "x").unwrap();
        let extra = h.path().join("extra.sh");
        std::fs::write(&extra, env_extra()).unwrap();
        let hb = h.path().join(".local/bin");
        let path = format!("{}:/opt/pt/npm/bin:/usr/bin:/bin", hb.display());
        for sh in ["sh", "bash"] {
            let o = std::process::Command::new(sh).arg("-c").arg(format!(". {}; echo \"$PATH|$MY_TOKEN|$KORTIX_HOME|$PT_ENV_NO_ARMOR\"", extra.display())).env("HOME", h.path()).env("PATH", &path).output().unwrap();
            assert_eq!(String::from_utf8_lossy(&o.stdout).trim(), format!("/opt/pt/npm/bin:/usr/bin:/bin:{}|t0k|/work/.kortix|1", hb.display()), "{sh}");
        }
        if std::path::Path::new("/bin/zsh").exists() {
            let zsh = |login: bool| {
                let mut c = std::process::Command::new("/bin/zsh");
                c.arg("-f");
                if login {
                    c.arg("-l");
                }
                let o = c.arg("-c").arg(format!(". {}; echo \"$PATH|$MY_TOKEN\"", extra.display())).env("HOME", h.path()).env("PATH", &path).output().unwrap();
                String::from_utf8_lossy(&o.stdout).trim().to_string()
            };
            assert_eq!(zsh(true), format!("/opt/pt/npm/bin:/usr/bin:/bin:{}|t0k", hb.display()));
            assert!(zsh(false).ends_with('|'), "not a login shell: no secrets");
            // An empty secrets folder: nothing printed (zsh's no-match error was, in every login shell).
            std::fs::remove_file(e.join("MY_TOKEN")).unwrap();
            std::fs::remove_file(e.join("bad-name")).unwrap();
            let o = std::process::Command::new("/bin/zsh").args(["-f", "-l", "-c"]).arg(format!(". {}; echo ok", extra.display())).env("HOME", h.path()).env("PATH", &path).output().unwrap();
            assert_eq!((String::from_utf8_lossy(&o.stdout).trim(), String::from_utf8_lossy(&o.stderr).trim()), ("ok", ""));
        }
    }

    /// path.sh keeps a caller's own folders first (a stub `gh`), adds the
    /// box's in front of the system ones, in sh and zsh; and is what the
    /// image's env.sh PATH line becomes.
    #[test]
    fn path_keeps_the_callers_folders_first() {
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("path.sh");
        std::fs::write(&f, path_sh()).unwrap();
        let mut shells = vec!["sh", "bash"];
        if std::process::Command::new("zsh").arg("-fc").arg("true").output().is_ok() {
            shells.push("zsh");
        }
        for sh in shells {
            let run = |path: &str| {
                let mut c = std::process::Command::new(sh);
                if sh == "zsh" {
                    c.arg("-f");
                }
                let o = c.arg("-c").arg(format!(". {}; echo \"$PATH\"", f.display())).env("PATH", path).output().unwrap();
                String::from_utf8_lossy(&o.stdout).trim().to_string()
            };
            let got = run("/stub/bin:/usr/local/bin:/usr/bin:/bin");
            assert!(got.starts_with("/stub/bin:/opt/pt/bin:/opt/pt/npm/bin:"), "{sh}: {got}");
            assert!(got.contains("/opt/pt/mise/shims:/usr/local/bin:/usr/bin:/bin"), "{sh}: {got}");
            assert!(got.ends_with(":/usr/local/sbin:/usr/sbin:/sbin"), "{sh}: {got}");
            let full = "/opt/pt/bin:/opt/pt/npm/bin:/opt/pt/bun/bin:/opt/pt/pnpm:/opt/pt/cargo/bin:/opt/pt/go/bin:/opt/pt/uv/bin:/opt/pt/mise/shims:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
            assert_eq!(run(full), full, "{sh}: a full PATH stays as it is");
        }
        // The line box setup rewrites is the image's.
        let line = SETUP_SH.lines().find(|l| l.starts_with("export PATH=\"$PT/bin:")).expect("env.sh's PATH line");
        let o = std::process::Command::new("sed").arg("s|^export PATH=\"\\$PT/bin:.*|. /etc/pt-experience/path.sh|").stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).spawn().and_then(|mut c| {
            use std::io::Write;
            c.stdin.take().unwrap().write_all(line.as_bytes())?;
            c.wait_with_output()
        }).unwrap();
        assert_eq!(String::from_utf8_lossy(&o.stdout).trim(), ". /etc/pt-experience/path.sh");
        assert!(bootstrap_script().contains(r#"sed -i 's|^export PATH="\$PT/bin:.*|. /etc/pt-experience/path.sh|'"#));
    }

    /// The pnpm wrapper: `pnpm worktree` in a suna-like checkout gets the
    /// primary's dev keys as SUNA_* (never staging/prod it does not hold);
    /// anything else passes through untouched.
    #[test]
    fn pnpm_worktree_gets_the_primarys_dev_keys() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let bin = d.path().join("bin");
        let real = d.path().join("real");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::create_dir_all(&real).unwrap();
        std::fs::write(bin.join("pnpm"), pnpm_wrapper()).unwrap();
        std::fs::write(real.join("pnpm"), "#!/bin/sh\necho \"args=$*|api=${SUNA_API_DOTENV_PRIVATE_KEY:-}|apidev=${SUNA_API_DOTENV_PRIVATE_KEY_DEV:-}|web=${SUNA_WEB_DOTENV_PRIVATE_KEY_DEV:-}|stg=${SUNA_API_DOTENV_PRIVATE_KEY_STAGING:-}\"\n").unwrap();
        for f in [bin.join("pnpm"), real.join("pnpm")] {
            std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let repo = d.path().join("suna");
        std::fs::create_dir_all(repo.join("scripts/worktree/lib")).unwrap();
        std::fs::write(repo.join("scripts/worktree/lib/launch-env.ts"), "").unwrap();
        std::fs::create_dir_all(repo.join("apps/api")).unwrap();
        std::fs::create_dir_all(repo.join("apps/web")).unwrap();
        std::fs::write(repo.join("apps/api/.env.keys"), "#/ keys\nDOTENV_PRIVATE_KEY=\"aaa\"\nDOTENV_PRIVATE_KEY_DEV=\"bbb\"\n").unwrap();
        std::fs::write(repo.join("apps/web/.env.keys"), "DOTENV_PRIVATE_KEY_DEV=ccc\n").unwrap();
        assert!(std::process::Command::new("git").args(["init", "-q"]).current_dir(&repo).status().unwrap().success());
        let path = format!("{}:{}:/usr/bin:/bin", bin.display(), real.display());
        let run = |args: &[&str], cwd: &std::path::Path| {
            let o = std::process::Command::new(bin.join("pnpm")).args(args).current_dir(cwd).env("PATH", &path).env_remove("SUNA_API_DOTENV_PRIVATE_KEY").output().unwrap();
            String::from_utf8_lossy(&o.stdout).trim().to_string()
        };
        assert_eq!(run(&["worktree", "start", "x"], &repo.join("apps")), "args=worktree start x|api=aaa|apidev=bbb|web=ccc|stg=");
        assert_eq!(run(&["install"], &repo), "args=install|api=|apidev=|web=|stg=");
        assert_eq!(run(&["worktree", "list"], d.path()), "args=worktree list|api=|apidev=|web=|stg=", "outside a checkout: nothing");
    }

    #[test]
    fn scripts_are_valid_shell() {
        bash_n(path_sh());
        bash_n(pnpm_wrapper());
        bash_n(&bootstrap_script());
        bash_n(security_shim());
        bash_n(env_extra());
        bash_n(&daemons_script());
        bash_n(SETUP_SH);
        bash_n(template_spec()["steps"][0]["cmd"].as_str().unwrap());
        assert!(bootstrap_script().trim_end().ends_with("echo ok"));
    }

    #[test]
    fn every_start_gives_the_agent_its_run_dir_before_it_starts() {
        // The host mounts /run/pt root's at every boot; box setup alone ran too rarely.
        let s = daemons_script();
        let mk = s.find("install -d -o dev -g dev -m 755 /run/pt ").expect("/run/pt made dev's");
        assert!(mk < s.find("$B agent").unwrap(), "before the agent starts");
    }

    #[test]
    fn the_spec_carries_setup_and_its_rev() {
        let s = template_spec();
        assert_eq!(s["name"], ptxp_api::spec::TEMPLATE);
        assert!(ptxp_api::spec::TEMPLATE.ends_with(&format!("-{TEMPLATE_REV}")), "one template name per image rev");
        let cmd = s["steps"][0]["cmd"].as_str().unwrap();
        assert!(cmd.starts_with(&rev_marker()));
        assert!(SETUP_SH.contains(&format!("REV={TEMPLATE_REV}\n")), "setup.sh REV and TEMPLATE_REV drifted");
        assert_eq!(template_rev(&json!({"buildSpec": s})).as_deref(), Some(TEMPLATE_REV));
        // The TS prototype's template wrote its rev at the end.
        let ts = json!({"buildSpec":{"steps":[{"op":"run","cmd":"set -e\napt-get update\necho \"1\" > /etc/pt-experience/rev\napt-get clean"}]}});
        assert_eq!(template_rev(&ts).as_deref(), Some("1"));
        assert_eq!(template_rev(&json!({})), None);
    }

    /// Rev 4: dockerd needs the full module tree; the Postgres helper is baked
    /// in and written by setup; the R22 pins are in setup.sh, never `latest`.
    #[test]
    fn the_image_carries_the_dev_flow_needs() {
        let s = template_spec();
        let steps = s["steps"].as_array().unwrap();
        assert!(steps.iter().any(|st| st["op"] == "kernel_modules" && st["profile"] == "container"));
        let copy = steps.iter().find(|st| st["op"] == "copy").unwrap();
        assert_eq!(copy["dst"], "/usr/local/bin/pt-postgres");
        let raw = base64::engine::general_purpose::STANDARD.decode(copy["content_b64"].as_str().unwrap()).unwrap();
        assert_eq!(raw, PT_POSTGRES.as_bytes());
        assert!(bootstrap_script().contains("/usr/local/bin/pt-postgres") && bootstrap_script().contains("skip_global_compinit"));
        for pin in ["NODE_MAJOR=22", "BUN_VERSION=1.4.3", "PNPM_PIN=8.11.0", "CLOUDFLARED_VERSION=", "DOTENVX_VERSION=", "GITLEAKS_VERSION=", "coreutils-from-gnu", "@earendil-works/pi-coding-agent", "PNPM_STORE_DIR=/work/.cache/pnpm-store", "KORTIX_HOME=/work/.kortix", "COREPACK_DEFAULT_TO_LATEST=0", "max_user_watches", "usermod -aG docker dev", "/usr/local/bin/pbcopy"] {
            assert!(SETUP_SH.contains(pin), "setup.sh lacks {pin}");
        }
        assert!(!SETUP_SH.contains("releases/latest") && !SETUP_SH.contains("pnpm = \"latest\"") && !SETUP_SH.contains("@mariozechner/pi-coding-agent"));
        // /opt/pt leads PATH, ~/.local/bin trails it.
        let path = SETUP_SH.lines().find(|l| l.starts_with("export PATH=\"$PT/bin")).unwrap();
        assert!(path.trim_end_matches('"').ends_with(":$HOME/.local/bin"));
    }

    /// The computer's paths and clipboard on a box: /mac, the links into it
    /// (only where the box has nothing), the clipboard shims; /tmp untouched.
    #[test]
    fn setup_maps_the_computers_paths_and_clipboard() {
        let b = bootstrap_script();
        for want in [
            "install -d -o dev -g dev -m 755 /mac",
            "[ -e /Users ] || [ -L /Users ] || ln -s /mac/Users /Users",
            "ln -s /mac/private/var/folders /var/folders",
            "ln -s /mac/private/var/folders /private/var/folders",
            "for t in xclip wl-paste wl-copy notify-send",
            "local %s -- \"$@\"",
        ] {
            assert!(b.contains(want), "box setup lacks {want}");
        }
        assert!(!b.contains("ln -s /mac/private/tmp") && !b.contains("/tmp /mac"), "/tmp stays the box's");
        // The same links the mount helper re-creates.
        assert!(ptxp_link::macfs::MOUNTPOINT == "/mac");
    }

    /// pt-postgres refuses what it must not run, and never shows the password.
    #[test]
    fn pt_postgres_takes_the_url_from_env_or_a_file() {
        if std::process::Command::new("python3").arg("--version").output().is_err() {
            return;
        }
        let d = tempfile::tempdir().unwrap();
        let bin = d.path().join("pt-postgres");
        std::fs::write(&bin, PT_POSTGRES).unwrap();
        let py = std::process::Command::new("python3").args(["-c", "import sys; print(sys.executable)"]).output().unwrap();
        let py = String::from_utf8_lossy(&py.stdout).trim().to_string();
        let run = |env: &[(&str, &str)], args: &[&str]| {
            // PATH without docker: nothing here may start a container.
            let mut c = std::process::Command::new(&py);
            c.arg(&bin).args(args).env_remove("DATABASE_URL").env("PATH", d.path());
            for (k, v) in env {
                c.env(k, v);
            }
            c.output().unwrap()
        };
        assert_eq!(run(&[], &["up"]).status.code(), Some(2), "no DATABASE_URL");
        let o = run(&[("DATABASE_URL", "postgres://u:hunter22@db.example.com:5432/x")], &["up"]);
        assert_eq!(o.status.code(), Some(3), "not loopback");
        assert!(!String::from_utf8_lossy(&o.stderr).contains("hunter22"));
        let f = d.path().join(".env.local");
        std::fs::write(&f, "A=1\nDATABASE_URL=\"postgres://u:hunter22@127.0.0.1:5432/p\"\n").unwrap();
        // A loopback URL from the file gets as far as docker (absent here).
        let o = run(&[], &["up", "--env-file", f.to_str().unwrap()]);
        assert_eq!(o.status.code(), Some(1));
        let all = format!("{}{}", String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr));
        assert!(!all.contains("hunter22"), "{all}");
        assert!(run(&[], &["--help"]).status.success());
    }

    #[test]
    fn box_files_carry_the_fixes() {
        // The prompt names the box: no escaped `\$` (the TS String.raw kept it).
        assert!(zshrc().contains("${PT_BOX:-box}") && !zshrc().contains("\\$"));
        // ~/.bun/bin must not lead PATH; the TS updater switch is gone.
        assert!(!zshrc().contains(".bun/bin") && !profile().contains("DISABLE_AUTOUPDATER"));
        assert!(tmux_conf().contains("smcup@:rmcup@") && tmux_conf().contains("extended-keys-format csi-u"));
        let b = bootstrap_script();
        assert!(b.contains("useradd -M -d $H") && b.contains("-u 1000"));
        assert!(b.contains("/usr/local/bin/ptxp local open"));
        assert!(!b.contains("echo ok\necho"));
    }

    #[test]
    fn bootstrap_runs_in_a_fake_root() {
        // The heredocs decode to exactly the files.
        let tmp = tempfile::tempdir().unwrap();
        let script = bootstrap_script();
        for (name, body) in [("tmux.conf", tmux_conf()), ("zshrc", zshrc())] {
            let start = script.find(&format!("> /etc/{}", if name == "zshrc" { "pt-experience/zshrc" } else { name })).unwrap();
            let rest = &script[start..];
            let a = rest.find("<<'PTXP_B64'\n").unwrap() + "<<'PTXP_B64'\n".len();
            let e = rest[a..].find("\nPTXP_B64").unwrap();
            let p = tmp.path().join(name);
            std::fs::write(&p, &rest[a..a + e]).unwrap();
            let o = std::process::Command::new("sh").arg("-c").arg("base64 -d < \"$0\"").arg(&p).output().unwrap();
            assert_eq!(String::from_utf8_lossy(&o.stdout), body, "{name}");
        }
    }

    /// The git safety net (gitnet.rs): every setup writes the wrapper to
    /// /usr/local/bin/git (ahead of /usr/bin on every standard PATH), so
    /// existing boxes get it on their next setup; never over another git.
    #[test]
    fn box_setup_puts_the_git_safety_net_ahead_of_git() {
        let script = bootstrap_script();
        let start = script.find("base64 -d > /usr/local/bin/.git.ptxp <<'PTXP_B64'\n").unwrap();
        let rest = &script[start..];
        let a = rest.find("<<'PTXP_B64'\n").unwrap() + "<<'PTXP_B64'\n".len();
        let e = rest[a..].find("\nPTXP_B64").unwrap();
        let raw = base64::engine::general_purpose::STANDARD.decode(rest[a..a + e].replace('\n', "")).unwrap();
        assert_eq!(String::from_utf8(raw).unwrap(), crate::gitnet::wrapper("/usr/bin/git", ptxp_api::spec::BOX_BIN));
        assert!(rest.contains("mv -f /usr/local/bin/.git.ptxp /usr/local/bin/git"));
        assert!(script.contains("grep -q 'ptxp: git with a safety net' /usr/local/bin/git"), "never over a git that is not ours");
        assert!(crate::gitnet::wrapper("a", "b").contains("\n# ptxp: git with a safety net."));
        assert_eq!(crate::gitnet::WRAPPER_PATH, "/usr/local/bin/git");
    }
}

#[cfg(test)]
mod dump {
    /// `PTXP_DUMP=<file> cargo test -p ptxp dump_bootstrap -- --ignored`: the script, for a look on a box.
    #[test]
    #[ignore]
    fn dump_bootstrap() {
        if let Ok(p) = std::env::var("PTXP_DUMP") {
            std::fs::write(p, super::bootstrap_script()).unwrap();
        }
    }

    /// Box setup never touches the manifest (its one writer is the files
    /// API) and removes only ptxp's own stray conflict copies.
    #[test]
    fn box_setup_leaves_the_manifest_to_the_api_and_removes_its_conflict_copies() {
        let h = tempfile::tempdir().unwrap();
        let pt = h.path().join(".pt");
        std::fs::create_dir_all(&pt).unwrap();
        for f in ["manifest.json", "manifest (conflict 2026-10-24 0857).json", "manifest (conflict 2026-10-24 0857 2).json", "notes (conflict 2026-10-24 0857).json"] {
            std::fs::write(pt.join(f), "{}").unwrap();
        }
        let s = crate::image::own_home_script().replacen("H=/home/dev", &format!("H={}", h.path().display()), 1);
        let o = std::process::Command::new("sh").arg("-c").arg(&s).output().unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        let mut left: Vec<String> = std::fs::read_dir(&pt).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        left.sort();
        assert_eq!(left, ["manifest.json", "notes (conflict 2026-10-24 0857).json"]);
        for script in [crate::image::own_home_script().to_string(), crate::image::own_uploaded_script(), crate::image::daemons_script()] {
            for l in script.lines().filter(|l| l.contains("chown -h dev:dev")) {
                assert!(l.contains(".pt/manifest*"), "a chown that reaches the manifest: {l}");
            }
        }
    }
}
