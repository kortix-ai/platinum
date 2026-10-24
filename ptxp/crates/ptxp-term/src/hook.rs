//! The shell hook: new terminal windows open on the box. A guarded block in
//! `~/.zshrc` (and `~/.bashrc` when bash is the login shell) that costs one
//! `[[ ]]` when it does not apply and can never lock the user out: any
//! failure, Ctrl-C while connecting, or no network falls through to the
//! local shell.
//!
//! Beyond hook.ts: it also skips shells without a terminal (`zsh -i -c env`,
//! which VS Code, Cursor and other apps run to read the login environment),
//! GNU screen, Neovim/Vim/Zed terminals and `TERM=dumb`; it runs once per
//! shell (`source ~/.zshrc` in a local shell does not attach); it finds
//! `~/.local/bin/ptxp` when PATH does not; and it says nothing when ptxp is gone.
//! rc files are replaced atomically, through a symlink to its target.
//!
//! The block goes at the TOP of the rc file, naming ptxp by the absolute
//! path it was installed from: a window that goes to the box should not
//! first run the user's whole local init (oh-my-zsh, nvm, compinit: 0.1–1 s)
//! only to throw it away. A login shell has run `.zprofile` already, and on
//! any failure the rest of the rc runs as before. The window's `$PWD` rides
//! along (`--cwd`), so a new tab opens where the last one was.
//!
//! `attach` exits 0 only for a session the user ended; a box shell that
//! ended at once (a broken `~/.zshrc` on the shared home) is non-zero, so a
//! bad box rc can never close every new local window.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

pub const BEGIN: &str = "# >>> platinum experience >>>";
pub const END: &str = "# <<< platinum experience <<<";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Shell {
    Zsh,
    Bash,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HookState {
    On,
    Off,
    Absent,
}

/// The block. Skips: non-interactive or no terminal, `PT_LOCAL`, `PT_INSIDE`,
/// SSH, tmux/screen, Claude Code / Codex subshells, Emacs, JetBrains, VS
/// Code/Cursor, Neovim/Vim/Zed, `TERM=dumb`, `SHLVL > 1`, `hook-off`, an
/// earlier run in this shell, no `ptxp`. Runs `ptxp attach --from-hook` and
/// `exit`s only when it succeeded. `exe`: the absolute ptxp to try first.
pub fn block(shell: Shell, exe: Option<&Path>) -> String {
    let interactive = match shell {
        Shell::Zsh => "-o interactive",
        Shell::Bash => "$- == *i*",
    };
    let exe = exe.map(|p| p.to_string_lossy().into_owned()).filter(|p| p.starts_with('/') && !p.contains(['\'', '\n']));
    let find = match &exe {
        Some(p) => format!("  __ptxp='{p}'\n  if [[ ! -x \"$__ptxp\" ]]; then\n    __ptxp=\"$HOME/.local/bin/ptxp\"\n    command -v ptxp >/dev/null 2>&1 && __ptxp=ptxp\n  fi"),
        None => "  __ptxp=\"$HOME/.local/bin/ptxp\"\n  command -v ptxp >/dev/null 2>&1 && __ptxp=ptxp".to_string(),
    };
    [
        BEGIN,
        "# New terminal windows open on your Platinum box. Local shell: PT_LOCAL=1, or `ptxp hook off`.",
        &format!("if [[ {interactive} && -t 0 && -t 1 && -z \"$__PTXP_HOOK\" && -z \"$PT_LOCAL\" && -z \"$PT_INSIDE\" \\"),
        "      && -z \"$SSH_CONNECTION$SSH_CLIENT$SSH_TTY\" && -z \"$TMUX$STY\" && -z \"$CLAUDECODE$CODEX_SANDBOX\" \\",
        "      && -z \"$INSIDE_EMACS$TERMINAL_EMULATOR$NVIM$VIM_TERMINAL$ZED_TERM\" && \"$TERM_PROGRAM\" != \"vscode\" \\",
        "      && \"$TERM\" != \"dumb\" && \"${SHLVL:-1}\" -le 1 && ! -e \"${XDG_CONFIG_HOME:-$HOME/.config}/platinum/hook-off\" ]]; then",
        "  __PTXP_HOOK=1",
        &find,
        "  if [[ \"$__ptxp\" == ptxp || -x \"$__ptxp\" ]]; then",
        "    if PT_INSIDE=1 \"$__ptxp\" attach --from-hook --cwd \"$PWD\"; then exit; fi",
        "    printf '\\033[2mptxp: staying local\\033[0m\\n'",
        "  fi",
        "  unset __ptxp",
        "fi",
        END,
    ]
    .join("\n")
}

/// `text` without any block (and the blank line before it). An unterminated
/// block is left alone: a half block is the user's to fix, not ours to eat
/// the rest of their file.
pub fn strip(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(i) = rest.find(BEGIN) {
        let Some(j) = rest[i..].find(END) else { break };
        let mut head = &rest[..i];
        // The newline that led into the block (and one blank line before it).
        head = head.strip_suffix('\n').unwrap_or(head);
        head = head.strip_suffix('\n').unwrap_or(head);
        out.push_str(head);
        let mut after = &rest[i + j + END.len()..];
        after = after.strip_prefix('\n').unwrap_or(after);
        if out.is_empty() && head.is_empty() {
            // A block at the top: the blank line after it was ours too.
            after = after.strip_prefix('\n').unwrap_or(after);
        }
        if !out.is_empty() && !after.is_empty() {
            out.push('\n');
        }
        rest = after;
    }
    out.push_str(rest);
    if text.ends_with('\n') && !out.is_empty() && !out.ends_with('\n') {
        out.push('\n');
    }
    out
}

/// `.zshrc` always; `.bashrc` too when `shell_env` ($SHELL) ends in bash.
pub fn rc_files(home: &Path, shell_env: &str) -> Vec<(PathBuf, Shell)> {
    let mut v = vec![(home.join(".zshrc"), Shell::Zsh)];
    if shell_env.ends_with("bash") {
        v.push((home.join(".bashrc"), Shell::Bash));
    }
    v
}

/// `text` with the block at the top (any older one removed).
pub fn with_block(text: &str, shell: Shell, exe: Option<&Path>) -> String {
    let base = strip(text);
    let base = base.trim_start_matches('\n');
    if base.is_empty() {
        format!("{}\n", block(shell, exe))
    } else {
        format!("{}\n\n{base}", block(shell, exe))
    }
}

/// The block at the TOP of each rc file, replacing an older one; clears
/// `hook-off`. The files written. Tests: no absolute ptxp (PATH finds it).
pub fn install_in(home: &Path, shell_env: &str) -> io::Result<Vec<PathBuf>> {
    install_at(home, shell_env, &off_in(home), None)
}
pub fn uninstall_in(home: &Path, shell_env: &str) -> io::Result<Vec<PathBuf>> {
    let mut done = Vec::new();
    for (path, _) in rc_files(home, shell_env) {
        let Some(cur) = read_opt(&path)? else { continue };
        let next = strip(&cur);
        if next != cur {
            write_atomic(&path, &next)?;
            done.push(path);
        }
    }
    Ok(done)
}
pub fn state_in(home: &Path, shell_env: &str) -> HookState {
    state_at(home, shell_env, &off_in(home))
}

/// [`install_in`] on `$HOME` and `$SHELL`.
pub fn install() -> io::Result<Vec<PathBuf>> {
    let exe = std::env::current_exe().ok().and_then(|e| fs::canonicalize(e).ok());
    install_at(&ptxp_api::paths::home(), &shell_env(), &ptxp_api::paths::hook_off(), exe.as_deref())
}
pub fn uninstall() -> io::Result<Vec<PathBuf>> {
    uninstall_in(&ptxp_api::paths::home(), &shell_env())
}
pub fn state() -> HookState {
    state_at(&ptxp_api::paths::home(), &shell_env(), &ptxp_api::paths::hook_off())
}
/// `ptxp hook on|off`: removes or creates `~/.config/platinum/hook-off`.
pub fn set_enabled(on: bool) -> io::Result<()> {
    set_enabled_at(&ptxp_api::paths::hook_off(), on)
}

/// [`set_enabled`] with the `hook-off` file named (tests: a fixture's).
pub fn set_enabled_at(off: &Path, on: bool) -> io::Result<()> {
    if on {
        match fs::remove_file(off) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    } else {
        if let Some(dir) = off.parent() {
            fs::create_dir_all(dir)?;
        }
        fs::write(off, "")
    }
}

/// The `hook-off` file under a fixture home (`$XDG_CONFIG_HOME` is the real
/// one's business: tests must never read it).
pub fn off_in(home: &Path) -> PathBuf {
    home.join(".config").join("platinum").join("hook-off")
}

fn shell_env() -> String {
    std::env::var("SHELL").unwrap_or_default()
}

fn install_at(home: &Path, shell_env: &str, off: &Path, exe: Option<&Path>) -> io::Result<Vec<PathBuf>> {
    let mut done = Vec::new();
    for (path, shell) in rc_files(home, shell_env) {
        let cur = read_opt(&path)?.unwrap_or_default();
        let next = with_block(&cur, shell, exe);
        if next != cur {
            write_atomic(&path, &next)?;
        }
        done.push(path);
    }
    set_enabled_at(off, true)?;
    Ok(done)
}

fn state_at(home: &Path, shell_env: &str, off: &Path) -> HookState {
    let installed = rc_files(home, shell_env).iter().any(|(p, _)| read_opt(p).ok().flatten().is_some_and(|t| t.contains(BEGIN)));
    if !installed {
        HookState::Absent
    } else if off.exists() {
        HookState::Off
    } else {
        HookState::On
    }
}

fn read_opt(p: &Path) -> io::Result<Option<String>> {
    match fs::read(p) {
        Ok(b) => Ok(Some(String::from_utf8_lossy(&b).into_owned())),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// Temp file + rename next to the real file (a dotfiles symlink is followed,
/// not replaced), keeping its mode. A crash never leaves half an rc file.
fn write_atomic(path: &Path, text: &str) -> io::Result<()> {
    let target = match fs::canonicalize(path) {
        Ok(t) => t,
        // A dangling symlink: write where it points.
        Err(_) => match fs::read_link(path) {
            Ok(l) if l.is_absolute() => l,
            Ok(l) => path.parent().unwrap_or(Path::new(".")).join(l),
            Err(_) => path.to_path_buf(),
        },
    };
    let dir = target.parent().unwrap_or(Path::new("."));
    let name = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = dir.join(format!(".{name}.ptxp-{}", std::process::id()));
    fs::write(&tmp, text)?;
    if let Ok(m) = fs::metadata(&target) {
        let _ = fs::set_permissions(&tmp, m.permissions());
    }
    fs::rename(&tmp, &target).inspect_err(|_| {
        let _ = fs::remove_file(&tmp);
    })
}

#[cfg(test)]
mod tests;
