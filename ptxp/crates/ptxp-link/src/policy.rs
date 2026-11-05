//! The stored policy and the path check every file request goes through.
use super::{LinkError, LinkPolicy};
use std::io;
use std::path::{Component, Path, PathBuf};

/// The stored policy over the defaults; defaults when absent or unreadable.
pub fn read() -> LinkPolicy {
    read_from(&ptxp_api::paths::link_policy())
}

/// An older release's file gets today's defaults for what its user did not
/// choose ([`LinkPolicy::migrate`]), in memory: the file is rewritten only
/// when the user next changes a setting.
pub fn read_from(path: &Path) -> LinkPolicy {
    let mut p: LinkPolicy = std::fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    p.migrate();
    p
}

pub fn write(p: &LinkPolicy) -> io::Result<()> {
    write_to(&ptxp_api::paths::link_policy(), p)
}

/// Atomic (temp + rename) so a daemon reading it per request never sees half a file.
pub fn write_to(path: &Path, p: &LinkPolicy) -> io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let dir = path.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(dir)?;
    let tmp = dir.join(format!(".link.json.{}", std::process::id()));
    let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp)?;
    let mut text = serde_json::to_string_pretty(p).map_err(io::Error::other)?;
    text.push('\n');
    f.write_all(text.as_bytes())?;
    drop(f);
    std::fs::rename(&tmp, path)
}

/// `~`, `~/x` against `home`; a relative path is under `home` too (a box has
/// no idea of this computer's cwd). `.`/`..` folded lexically, so the part
/// that does not exist yet can never climb back out.
pub(crate) fn expand(p: &str, home: &Path) -> PathBuf {
    if let Some(rest) = p.strip_prefix(super::protocol::TMPDIR_ROOT) {
        if rest.is_empty() || rest.starts_with('/') {
            return normalize(&temp_dir().join(rest.trim_start_matches('/')));
        }
    }
    let raw = if p == "~" {
        home.to_path_buf()
    } else if let Some(rest) = p.strip_prefix("~/") {
        home.join(rest)
    } else {
        home.join(p) // absolute `p` replaces `home`
    };
    normalize(&raw)
}

/// A policy root (`~/x`, `$TMPDIR`) as a path here, symlinks not resolved.
pub fn expand_root(p: &str, home: &Path) -> PathBuf {
    expand(p, home)
}

/// This user's temp folder here: `$TMPDIR` (what the user's shell has, and
/// a fixture's), else macOS's per-user one (`confstr`, the same folder
/// launchd gives every app: screenshots dragged into a terminal live in its
/// `TemporaryItems`), else `/tmp`.
pub fn temp_dir() -> PathBuf {
    if let Some(t) = std::env::var_os("TMPDIR").filter(|v| !v.is_empty()) {
        return PathBuf::from(t);
    }
    #[cfg(target_os = "macos")]
    {
        let mut buf = vec![0u8; 1024];
        // SAFETY: confstr writes at most buf.len() bytes, NUL included.
        let n = unsafe { libc::confstr(libc::_CS_DARWIN_USER_TEMP_DIR, buf.as_mut_ptr().cast(), buf.len()) };
        if n > 1 && n <= buf.len() {
            buf.truncate(n - 1);
            if let Ok(s) = String::from_utf8(buf) {
                return PathBuf::from(s);
            }
        }
    }
    PathBuf::from("/tmp")
}

fn normalize(p: &Path) -> PathBuf {
    let mut out = PathBuf::from("/");
    for c in p.components() {
        match c {
            Component::Normal(s) => out.push(s),
            Component::ParentDir => {
                out.pop();
            }
            Component::RootDir | Component::CurDir | Component::Prefix(_) => {}
        }
    }
    out
}

/// `p` with every symlink resolved. A path that does not exist yet resolves
/// through its nearest existing ancestor; a dangling symlink on the way is
/// followed to where it points (else writing through it would land outside).
pub(crate) fn resolve(p: &Path) -> io::Result<PathBuf> {
    let mut p = p.to_path_buf();
    for _ in 0..40 {
        if let Ok(real) = std::fs::canonicalize(&p) {
            return Ok(real);
        }
        let mut cur = p.clone();
        let mut rest: Vec<std::ffi::OsString> = Vec::new();
        let next = loop {
            match std::fs::symlink_metadata(&cur) {
                Ok(md) if md.file_type().is_symlink() => {
                    let target = std::fs::read_link(&cur)?;
                    let base = cur.parent().unwrap_or(Path::new("/"));
                    let mut t = normalize(&base.join(target));
                    t.extend(rest.iter().rev());
                    break Some(t);
                }
                Ok(_) => {
                    let mut real = std::fs::canonicalize(&cur)?;
                    real.extend(rest.iter().rev());
                    return Ok(real);
                }
                Err(_) => match (cur.parent(), cur.file_name()) {
                    (Some(parent), Some(name)) => {
                        rest.push(name.to_os_string());
                        cur = parent.to_path_buf();
                    }
                    _ => break None,
                },
            }
        };
        match next {
            Some(t) => p = t,
            None => return Ok(p),
        }
    }
    Err(io::Error::other("too many levels of symbolic links"))
}

/// `p` resolved through symlinks (a path that does not exist yet through
/// its nearest existing ancestor) and inside an allowed root, else
/// [`LinkError::Denied`] naming the flag that would allow it.
pub fn allowed_path(policy: &LinkPolicy, p: &str, for_write: bool, home: &Path) -> Result<PathBuf, LinkError> {
    if p.contains('\0') {
        return Err(LinkError::Denied("a path with a NUL byte".into()));
    }
    let real = resolve(&expand(p, home))?;
    check(policy, p, &real, for_write, home)?;
    Ok(real)
}

/// [`allowed_path`] for the entry itself: its folder resolved, its last
/// component not followed (`fs.lstat` shows a symlink as a symlink; what it
/// points to is checked when something reads through it).
pub fn allowed_entry(policy: &LinkPolicy, p: &str, for_write: bool, home: &Path) -> Result<PathBuf, LinkError> {
    if p.contains('\0') {
        return Err(LinkError::Denied("a path with a NUL byte".into()));
    }
    let full = expand(p, home);
    let real = match (full.parent(), full.file_name()) {
        (Some(dir), Some(name)) => resolve(dir)?.join(name),
        _ => resolve(&full)?,
    };
    check(policy, p, &real, for_write, home)?;
    Ok(real)
}

/// One root boxes may reach, resolved, and whether they may write under it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Root {
    pub path: PathBuf,
    pub write: bool,
    /// The policy entry it came from (`~`, `$TMPDIR`).
    pub from: String,
}

/// Every root that exists here: `files` (writable when `write`) and
/// `read_only` (never). A folder in both is writable.
pub fn roots(policy: &LinkPolicy, home: &Path) -> Vec<Root> {
    let mut out: Vec<Root> = Vec::new();
    let list = policy.files.iter().map(|r| (r, policy.write)).chain(policy.read_only.iter().map(|r| (r, false)));
    for (r, write) in list {
        let Ok(path) = std::fs::canonicalize(expand(r, home)) else { continue };
        match out.iter_mut().find(|x| x.path == path) {
            Some(x) => x.write |= write,
            None => out.push(Root { path, write, from: r.clone() }),
        }
    }
    out
}

/// Where writes may land: `write_files` resolved (empty: anywhere writable).
pub fn write_under(policy: &LinkPolicy, home: &Path) -> Vec<PathBuf> {
    policy.write_files.iter().filter_map(|r| resolve(&expand(r, home)).ok()).collect()
}

/// An entry a box never reads (held back, or a login or key), whose
/// listing shows its name only.
pub fn hidden(policy: &LinkPolicy, real: &Path, home: &Path) -> bool {
    policy.deny.iter().any(|d| resolve(&expand(d, home)).is_ok_and(|d| real.starts_with(&d))) || protected(real, false, home).is_some()
}

fn check(policy: &LinkPolicy, p: &str, real: &Path, for_write: bool, home: &Path) -> Result<(), LinkError> {
    if for_write && !policy.write {
        return Err(LinkError::Denied("writing to this computer is not allowed: the user turned it off (ptxp link --allow-write there turns it back on)".into()));
    }
    let roots = roots(policy, home);
    if roots.is_empty() {
        let why = if policy.files.is_empty() && policy.read_only.is_empty() {
            "boxes may not reach files on this computer: the user turned them off (ptxp link --allow-files ~ there turns them back on)".to_string()
        } else {
            format!("none of the folders boxes may reach exists here ({})", policy.files.iter().chain(&policy.read_only).cloned().collect::<Vec<_>>().join(", "))
        };
        return Err(LinkError::Denied(why));
    }
    // Path::starts_with compares whole components: ~/Projects-evil is not under ~/Projects.
    let under: Vec<&Root> = roots.iter().filter(|r| real.starts_with(&r.path)).collect();
    if under.is_empty() {
        let all: Vec<String> = policy.files.iter().chain(&policy.read_only).cloned().collect();
        return Err(LinkError::Denied(format!("{p} is outside what boxes may reach ({})", all.join(", "))));
    }
    if for_write && !under.iter().any(|r| r.write) {
        return Err(LinkError::Denied(format!("{p} is read-only for boxes ({})", under.iter().map(|r| r.from.as_str()).collect::<Vec<_>>().join(", "))));
    }
    if policy.deny.iter().any(|d| resolve(&expand(d, home)).is_ok_and(|d| real.starts_with(&d))) {
        return Err(LinkError::Denied(format!("{p}: held back on this computer when you moved (ptxp link --status lists them)")));
    }
    if let Some(why) = protected(real, for_write, home) {
        return Err(LinkError::Denied(format!("{p}: {why}; no policy allows it")));
    }
    if for_write && !policy.write_files.is_empty() {
        let w = write_under(policy, home);
        if !w.iter().any(|r| real.starts_with(r)) {
            let to = policy.write_files.join(", ");
            return Err(LinkError::Denied(format!("boxes may write only to {to} here: the user narrowed it (ptxp link --allow-write there widens it)")));
        }
    }
    Ok(())
}

/// Logins and keys under the home that are never read from a box: other
/// providers' credentials (the box gets its own through the move, never
/// these files over the link), signing keys, browsers' cookie and password
/// stores.
const SECRET_STORES: &[&str] = &[
    ".aws", ".config/gh", ".netrc", ".gnupg", ".docker/config.json", ".kube", ".config/gcloud", ".azure",
    ".config/op", ".password-store", ".config/dotenvx", ".dotenvx", "Library/Application Support/dotenvx",
    ".npmrc", ".pypirc", ".config/hub", ".git-credentials", ".config/git/credentials", ".pgpass", ".my.cnf",
    ".claude/.credentials.json", ".codex/auth.json", ".local/share/opencode/auth.json", ".config/vercel",
    "Library/Application Support/com.vercel.cli", ".wrangler", "Library/Preferences/.wrangler", ".supabase",
    "Library/Cookies", "Library/Containers/com.apple.Safari", "Library/Safari", "Library/Mail",
    "Library/Messages", "Library/Group Containers/group.com.apple.notes",
];

/// A file name that holds a lane's keys or production values: dotenvx's
/// key files (every lane's private key), production profiles, and a
/// browser's cookie and login databases (wherever its profile lives).
fn secret_name(real: &Path, home: &Path) -> bool {
    let Some(name) = real.file_name().map(|n| n.to_string_lossy().to_ascii_lowercase()) else { return false };
    if name.starts_with(".env.keys") || name.starts_with(".env.prod") || name.starts_with(".env.production") || name.starts_with(".env.prd") {
        return true;
    }
    let browser = real.starts_with(home.join("Library/Application Support")) || real.starts_with(home.join(".mozilla")) || real.starts_with(home.join(".config/google-chrome"));
    browser
        && (name.starts_with("cookies")
            || name.starts_with("login data")
            || matches!(name.as_str(), "local state" | "key4.db" | "logins.json" | "cookies.sqlite" | "web data"))
}

/// Never reachable from a box, whatever link.json says. Reads: this
/// computer's Platinum login (an operator key, wider than the box's) and
/// the link files a box could rewrite to lift its own limits; ssh keys.
/// Writes, in addition: anything that runs or authenticates on its own (shell
/// startup, login items, `~/.local/bin` and this binary, git config and
/// hooks), which would make `exec: false` meaningless.
fn protected(real: &Path, for_write: bool, home: &Path) -> Option<&'static str> {
    let canon = |p: PathBuf| resolve(&p).unwrap_or(p);
    let h = canon(home.to_path_buf());
    let mut secret = vec![h.join(".config/platinum"), h.join(".ssh"), h.join("Library/Keychains")];
    if let Some(x) = std::env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
        secret.push(canon(PathBuf::from(x).join("platinum")));
    }
    secret.push(canon(ptxp_api::paths::config_dir()));
    if secret.iter().any(|d| real.starts_with(d)) {
        return Some("this computer's logins and link settings are never shared with boxes");
    }
    if SECRET_STORES.iter().any(|r| real.starts_with(canon(h.join(r)))) || secret_name(real, &h) {
        return Some("a login, key or production secret: it stays on this computer (move a login with ptxp move-file or ptxp onboard)");
    }
    if !for_write {
        return None;
    }
    // Shell, login items, git, package managers, and agents' and editors'
    // configs: each runs commands (hooks, tasks, scripts) on its own.
    const RUNS: &[&str] = &[
        ".zshrc", ".zprofile", ".zshenv", ".zlogin", ".zlogout", ".bashrc", ".bash_profile", ".bash_login",
        ".bash_logout", ".profile", ".inputrc", ".config/fish", ".config/zsh", ".oh-my-zsh", ".zsh", ".local/bin",
        "bin", "Library/LaunchAgents", "Library/LaunchDaemons", "Library/Application Scripts", "Library/Services",
        "Library/Workflows", ".config/autostart", ".gitconfig", ".config/git", ".npmrc", ".yarnrc", ".yarnrc.yml",
        ".bunfig.toml", ".config/environment.d", ".claude", ".claude.json", ".codex", ".config/opencode", ".opencode",
        ".pi", ".agents", ".cursor", ".gemini", ".config/goose", ".tmux.conf", ".config/tmux", ".vimrc", ".vim",
        ".config/nvim", ".emacs", ".emacs.d", ".cargo", ".rustup", ".config/mise", ".mise.toml", ".tool-versions",
        ".asdf", ".nvm", ".pyenv", ".direnvrc", ".config/direnv", ".hammerspoon", ".config/karabiner",
        "Library/Application Support/Code/User", "Library/Application Support/Cursor/User", ".vscode",
        ".vscode-insiders", ".config/Code",
    ];
    let mut runs: Vec<PathBuf> = RUNS.iter().map(|r| h.join(r)).collect();
    if let Some(x) = ptxp_term_zdotdir() {
        runs.push(canon(x));
    }
    if let Some(dir) = std::env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf)) {
        runs.push(canon(dir));
    }
    // In any folder (a repository's): what its tools run on their own.
    const RUN_NAMES: &[&str] = &[".envrc", "package.json", "Makefile", "makefile", "GNUmakefile", "justfile", "Justfile", ".tool-versions", "mise.toml", ".mise.toml", "mise.local.toml", ".npmrc", ".yarnrc", ".yarnrc.yml", "bunfig.toml", "lefthook.yml", ".pre-commit-config.yaml", "Taskfile.yml", "Procfile", "turbo.json", "build.rs"];
    let in_tree = real.components().any(|c| matches!(c.as_os_str().to_str(), Some(".git" | ".husky" | ".vscode" | ".idea" | ".claude" | ".codex" | ".cursor" | ".githooks")))
        || real.components().collect::<Vec<_>>().windows(2).any(|w| w[0].as_os_str() == "node_modules" && w[1].as_os_str() == ".bin");
    let named = real.file_name().and_then(|n| n.to_str()).is_some_and(|n| RUN_NAMES.contains(&n) || n.ends_with(".command") || n.ends_with(".app") || n.ends_with(".workflow") || n.ends_with(".terminal"));
    (in_tree || named || runs.iter().any(|d| real.starts_with(d))).then_some("a file that runs code on this computer")
}

/// zsh's `ZDOTDIR` when it is set here (its rc files run like ~/.zshrc).
fn ptxp_term_zdotdir() -> Option<PathBuf> {
    std::env::var_os("ZDOTDIR").filter(|v| !v.is_empty()).map(PathBuf::from)
}
