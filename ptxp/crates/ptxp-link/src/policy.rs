//! The stored policy and the path check every file request goes through.
use super::{LinkError, LinkPolicy};
use std::io;
use std::path::{Component, Path, PathBuf};

/// The stored policy over the defaults; defaults when absent or unreadable.
pub fn read() -> LinkPolicy {
    read_from(&ptxp_api::paths::link_policy())
}

pub fn read_from(path: &Path) -> LinkPolicy {
    std::fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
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
    let raw = if p == "~" {
        home.to_path_buf()
    } else if let Some(rest) = p.strip_prefix("~/") {
        home.join(rest)
    } else {
        home.join(p) // absolute `p` replaces `home`
    };
    normalize(&raw)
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
    if for_write && !policy.write {
        return Err(LinkError::Denied("writing to this computer is not allowed (ptxp link --allow-write)".into()));
    }
    if p.contains('\0') {
        return Err(LinkError::Denied("a path with a NUL byte".into()));
    }
    let roots: Vec<PathBuf> = policy.files.iter().filter_map(|r| std::fs::canonicalize(expand(r, home)).ok()).collect();
    if roots.is_empty() {
        let why = if policy.files.is_empty() {
            "boxes may not reach files on this computer (ptxp link --allow-files ~)".to_string()
        } else {
            format!("none of the folders boxes may reach exists here ({})", policy.files.join(", "))
        };
        return Err(LinkError::Denied(why));
    }
    let real = resolve(&expand(p, home))?;
    // Path::starts_with compares whole components: ~/Projects-evil is not under ~/Projects.
    if !roots.iter().any(|r| real.starts_with(r)) {
        return Err(LinkError::Denied(format!("{p} is outside what boxes may reach ({})", policy.files.join(", "))));
    }
    if let Some(why) = protected(&real, for_write, home) {
        return Err(LinkError::Denied(format!("{p}: {why}; no policy allows it")));
    }
    if for_write && !policy.write_files.is_empty() {
        let w: Vec<PathBuf> = policy.write_files.iter().filter_map(|r| resolve(&expand(r, home)).ok()).collect();
        if !w.iter().any(|r| real.starts_with(r)) {
            let to = policy.write_files.join(", ");
            return Err(LinkError::Denied(format!("boxes may write only to {to} here (ptxp link --allow-write)")));
        }
    }
    Ok(real)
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
    if !for_write {
        return None;
    }
    const RUNS: &[&str] = &[
        ".zshrc", ".zprofile", ".zshenv", ".zlogin", ".zlogout", ".bashrc", ".bash_profile", ".bash_login",
        ".bash_logout", ".profile", ".config/fish", ".oh-my-zsh", ".local/bin", "Library/LaunchAgents",
        "Library/LaunchDaemons", ".config/autostart", ".gitconfig", ".config/git", ".npmrc", ".config/environment.d",
    ];
    let mut runs: Vec<PathBuf> = RUNS.iter().map(|r| h.join(r)).collect();
    if let Some(dir) = std::env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf)) {
        runs.push(canon(dir));
    }
    let git = real.components().any(|c| c.as_os_str() == ".git");
    (git || runs.iter().any(|d| real.starts_with(d))).then_some("a file that runs code on this computer")
}
