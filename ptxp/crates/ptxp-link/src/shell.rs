//! The shell a box's command runs in on this computer (`ptxp local exec`):
//! the user's login shell, with the PATH a new terminal tab has.
//!
//! A login shell run with `-c` reads the profile (`.zprofile`, Homebrew's
//! `shellenv`) but never the interactive rc file, where bun, nvm, pyenv,
//! mise and the like put their tools (`.zshrc`). Running every command
//! interactively would print the rc file's noise (prompts, starship, zle)
//! and run its hooks each time, so the interactive shell is asked for its
//! PATH once (`-i -l -c 'printf … "$PATH"'`, between markers so anything
//! else it prints is ignored), cached, and refreshed when an rc file
//! changes or the copy is ten minutes old. The command then runs in the
//! login shell with that PATH restored after the profile (macOS's
//! `/etc/zprofile` reorders PATH with path_helper, which would put
//! `/usr/bin/python3` ahead of a pyenv shim from `.zshrc`).
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

/// How long a captured PATH is used before it is captured again (in the
/// background: the command does not wait for it).
const FRESH: Duration = Duration::from_secs(600);
/// An interactive shell that takes longer than this to start is not asked again until an rc file changes.
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(8);
const BEGIN: &str = "__PTXP_PATH_BEGIN__";
const END: &str = "__PTXP_PATH_END__";

/// The rc files whose change makes the PATH captured again.
const RC_FILES: &[&str] = &[".zshrc", ".zprofile", ".zshenv", ".zlogin", ".bashrc", ".bash_profile", ".profile"];

/// A shell that takes `-l -c SCRIPT NAME ARG` and `eval` (POSIX family).
pub fn posix_family(shell: &Path) -> bool {
    let n = shell.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    matches!(n.as_str(), "zsh" | "bash" | "sh" | "dash" | "ksh" | "mksh" | "yash" | "ash")
}

/// One number per rc file: its mtime, or 0 when it is not there.
fn fingerprint(home: &Path) -> Vec<u128> {
    let zdot = std::env::var_os("ZDOTDIR").map(PathBuf::from);
    RC_FILES
        .iter()
        .flat_map(|f| [Some(home.join(f)), zdot.as_ref().map(|z| z.join(f))])
        .flatten()
        .map(|p| std::fs::metadata(p).and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos()))
        .collect()
}

struct Cached {
    shell: PathBuf,
    path: Option<String>,
    print: Vec<u128>,
    at: Instant,
    refreshing: bool,
}

static CACHE: Mutex<Option<Cached>> = Mutex::new(None);

/// The PATH between the markers in an interactive shell's output, if any.
pub fn parse_marked(out: &str) -> Option<String> {
    let start = out.rfind(BEGIN)? + BEGIN.len();
    let rest = &out[start..];
    let p = &rest[..rest.find(END)?];
    (!p.is_empty() && !p.contains('\n')).then(|| p.to_string())
}

/// Ask `shell`, interactive and login, for its PATH. None when it fails or hangs.
pub async fn capture(shell: &Path, home: &Path) -> Option<String> {
    let mut cmd = tokio::process::Command::new(shell);
    cmd.arg("-i")
        .arg("-l")
        .arg("-c")
        .arg(format!("printf '\\n{BEGIN}%s{END}\\n' \"$PATH\""))
        .env("PT_LOCAL", "1")
        .env("TERM", "dumb")
        .env("HOME", home)
        .current_dir(home)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .process_group(0)
        .kill_on_drop(true);
    let child = cmd.spawn().ok()?;
    let pid = child.id();
    match tokio::time::timeout(CAPTURE_TIMEOUT, child.wait_with_output()).await {
        Ok(Ok(o)) => parse_marked(&String::from_utf8_lossy(&o.stdout)),
        _ => {
            if let Some(p) = pid {
                // SAFETY: a signal to the process group this call started.
                unsafe { libc::killpg(p as i32, libc::SIGKILL) };
            }
            None
        }
    }
}

/// The interactive shell's PATH for `shell`: cached, captured again at once
/// when an rc file changed, in the background when the copy is old.
pub async fn interactive_path(shell: &Path, home: &Path) -> Option<String> {
    if !posix_family(shell) || std::env::var_os("PT_LINK_NO_RC_PATH").is_some() {
        return None;
    }
    let print = fingerprint(home);
    let stale = {
        let mut c = CACHE.lock().unwrap();
        match c.as_mut() {
            Some(c) if c.shell == shell && c.print == print => {
                if c.at.elapsed() > FRESH && !c.refreshing {
                    c.refreshing = true;
                    Some(c.path.clone())
                } else {
                    return c.path.clone();
                }
            }
            _ => None,
        }
    };
    if let Some(old) = stale {
        let (s, h, p) = (shell.to_path_buf(), home.to_path_buf(), print);
        tokio::spawn(async move {
            let path = capture(&s, &h).await;
            *CACHE.lock().unwrap() = Some(Cached { shell: s, path, print: p, at: Instant::now(), refreshing: false });
        });
        return old;
    }
    let path = capture(shell, home).await;
    *CACHE.lock().unwrap() = Some(Cached { shell: shell.to_path_buf(), path: path.clone(), print, at: Instant::now(), refreshing: false });
    path
}

/// What runs after the profile: the interactive PATH back, then the command
/// (`$1`), with no variable of ours left behind.
pub const WRAP: &str = r#"PATH=$__PTXP_PATH; export PATH; unset __PTXP_PATH; __ptxp_c=$1; shift; eval "unset __ptxp_c; $__ptxp_c""#;

/// `cmd` as the user's login shell runs it, with the interactive PATH
/// (`path`) when there is one. `PT_LOCAL=1` keeps a window hook in an rc
/// file from sending it back to a box.
pub fn command(shell: &Path, cmd: &str, path: Option<&str>) -> std::process::Command {
    let mut c = std::process::Command::new(shell);
    match path {
        Some(p) if posix_family(shell) => {
            // `$0` stays the shell, as with `-c` alone.
            c.arg("-l").arg("-c").arg(WRAP).arg(shell).arg(cmd).env("__PTXP_PATH", p);
        }
        _ => {
            c.arg("-l").arg("-c").arg(cmd);
        }
    }
    c.env("PT_LOCAL", "1");
    c
}
