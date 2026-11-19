//! The git CLI, run so the user's config cannot change what we parse:
//! no colour, no pager, no prompts, no optional locks (a status here must
//! never block the user's own git).

use std::path::Path;
use std::process::{Command, Stdio};

pub struct Out {
    pub ok: bool,
    pub out: Vec<u8>,
    pub err: String,
}

impl Out {
    pub fn text(&self) -> String {
        if self.ok {
            String::from_utf8_lossy(&self.out).trim().to_string()
        } else {
            String::new()
        }
    }
    /// NUL-separated fields (`-z` output).
    pub fn fields(&self) -> Vec<String> {
        if !self.ok {
            return vec![];
        }
        self.out.split(|b| *b == 0).filter(|f| !f.is_empty()).map(|f| String::from_utf8_lossy(f).into_owned()).collect()
    }
}

pub fn command(cwd: &Path) -> Command {
    let mut c = Command::new("git");
    c.current_dir(cwd)
        .args(["-c", "color.ui=false", "-c", "core.quotepath=off", "-c", "core.pager=cat"])
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_PAGER", "cat")
        .env("LC_ALL", "C")
        .stdin(Stdio::null());
    c
}

pub fn git(cwd: &Path, args: &[&str]) -> Out {
    match command(cwd).args(args).output() {
        Ok(o) => Out { ok: o.status.success(), out: o.stdout, err: String::from_utf8_lossy(&o.stderr).trim().to_string() },
        Err(e) => Out { ok: false, out: vec![], err: format!("git: {e}") },
    }
}

/// [`git`] that is killed after `limit` (its ssh too: its own process
/// group). For the calls that reach a remote: a blackholed host, or an ssh
/// that would ask for a passphrase or a host key, never holds a move.
pub fn git_within(cwd: &Path, args: &[&str], limit: std::time::Duration) -> Out {
    match ptxp_api::util::output_within(command(cwd).args(args), limit, true) {
        Ok(o) => Out {
            ok: o.status.success(),
            out: o.stdout,
            err: String::from_utf8_lossy(&o.stderr).trim().to_string(),
        },
        Err(e) => Out {
            ok: false,
            out: vec![],
            err: format!("git: {e}"),
        },
    }
}

/// [`git`] with `input` on stdin.
pub fn git_in(cwd: &Path, args: &[&str], input: &[u8]) -> Out {
    use std::io::Write;
    let child = command(cwd).args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn();
    let mut child = match child {
        Ok(c) => c,
        Err(e) => return Out { ok: false, out: vec![], err: format!("git: {e}") },
    };
    let mut stdin = child.stdin.take();
    let input = input.to_vec();
    // Written apart from the read, so a large answer cannot deadlock on a full pipe.
    let writer = std::thread::spawn(move || {
        if let Some(i) = stdin.as_mut() {
            let _ = i.write_all(&input);
        }
    });
    let o = child.wait_with_output();
    let _ = writer.join();
    match o {
        Ok(o) => Out { ok: o.status.success(), out: o.stdout, err: String::from_utf8_lossy(&o.stderr).trim().to_string() },
        Err(e) => Out { ok: false, out: vec![], err: format!("git: {e}") },
    }
}

/// Stdout straight into `file` (bundles and diffs can be large).
pub fn git_to(cwd: &Path, args: &[&str], file: &Path) -> Out {
    let f = match std::fs::File::create(file) {
        Ok(f) => f,
        Err(e) => return Out { ok: false, out: vec![], err: e.to_string() },
    };
    match command(cwd).args(args).stdout(f).stderr(Stdio::piped()).output() {
        Ok(o) => Out { ok: o.status.success(), out: vec![], err: String::from_utf8_lossy(&o.stderr).trim().to_string() },
        Err(e) => Out { ok: false, out: vec![], err: format!("git: {e}") },
    }
}

/// `git diff` as a patch `git apply` takes whatever the user configured
/// (`diff.noprefix`, `color.diff=always`, external diff tools, textconv,
/// `diff.relative`).
pub const DIFF: &[&str] = &[
    "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false", "-c", "diff.relative=false",
    "diff", "--binary", "--full-index", "--no-color", "--no-ext-diff", "--no-textconv",
    "--src-prefix=a/", "--dst-prefix=b/", "--ignore-submodules=all",
];
