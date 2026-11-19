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
//! Installing REPLACES every earlier block wherever it is (an older build
//! appended it at the END, after the user's init: there an instant prompt
//! (Powerlevel10k redirects the terminal while init runs), an `exec tmux`,
//! an early `return` or a plugin that sets `$TMUX` keeps it from ever
//! firing), whatever marker that build used ([`LEGACY_MARKERS`]). With
//! `ZDOTDIR` set zsh reads `$ZDOTDIR/.zshrc`, not `~/.zshrc`: the block goes
//! there, and a stale one in `~/.zshrc` is removed. A bash login shell
//! (macOS Terminal) reads `~/.bash_profile` (or `~/.bash_login`) instead of
//! `~/.bashrc`: an existing one gets the block too (one run per shell:
//! `__PTXP_HOOK`). A profile that does not exist is never created (bash
//! would then stop reading `~/.profile`).
//!
//! `attach` exits 0 only for a session the user ended; a box shell that
//! ended at once (a broken `~/.zshrc` on the shared home) is non-zero, so a
//! bad box rc can never close every new local window.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

pub const BEGIN: &str = "# >>> platinum experience >>>";
pub const END: &str = "# <<< platinum experience <<<";
/// Every marker pair a ptxp build ever wrote (the current one first): an
/// install replaces any of them, an uninstall removes any of them.
pub const LEGACY_MARKERS: [(&str, &str); 4] = [
    (BEGIN, END),
    ("# >>> ptxp >>>", "# <<< ptxp <<<"),
    ("# >>> platinum-experience >>>", "# <<< platinum-experience <<<"),
    ("# >>> pt box >>>", "# <<< pt box <<<"),
];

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
/// returns to this computer's shell when the box session ends (never closes
/// the window). `exe`: the absolute ptxp to try first.
/// What the block prints (printf escapes) after ptxp died by a signal: the
/// box program's modes off, the main screen back, the cursor shown.
const RESET_AFTER_KILL: &str = "\\033[?1049l\\033[?1000l\\033[?1002l\\033[?1003l\\033[?1006l\\033[?1004l\\033[?2004l\\033[=0;1u\\033[?2026l\\033[?7h\\033[?25h\\033[0m";

pub fn block(shell: Shell, exe: Option<&Path>) -> String {
    let interactive = match shell {
        Shell::Zsh => "-o interactive",
        Shell::Bash => "$- == *i*",
    };
    // zsh: also the window's real folder, no fork. bash has no fork-free
    // realpath: its $PWD only (the entries carry their real forms either way).
    let (real, glob) = match shell {
        Shell::Zsh => ("${PWD:A}", "$~__ptxp_v"),
        Shell::Bash => ("$PWD", "$__ptxp_v"),
    };
    let scope = [
        "  __ptxp_in=".to_string(),
        "  __ptxp_f=\"${XDG_CONFIG_HOME:-$HOME/.config}/platinum/hook-paths\"".to_string(),
        "  if [[ -r \"$__ptxp_f\" ]]; then".to_string(),
        format!("    __ptxp_r={real}"),
        "    while IFS=' ' read -r __ptxp_k __ptxp_v; do".to_string(),
        "      [[ -n \"$__ptxp_v\" ]] || continue".to_string(),
        "      case \"$__ptxp_k\" in".to_string(),
        "        p) [[ \"$PWD\" == \"$__ptxp_v\" || \"$PWD\" == \"${__ptxp_v%/}\"/* || \"$__ptxp_r\" == \"$__ptxp_v\" || \"$__ptxp_r\" == \"${__ptxp_v%/}\"/* ]] && { __ptxp_in=1; break; } ;;".to_string(),
        format!("        g) [[ \"$PWD\" == {glob} || \"$PWD\" == {glob}/* || \"$__ptxp_r\" == {glob} || \"$__ptxp_r\" == {glob}/* ]] && {{ __ptxp_in=1; break; }} ;;"),
        "      esac".to_string(),
        "    done < \"$__ptxp_f\"".to_string(),
        "  fi".to_string(),
    ]
    .join("\n");
    let exe = exe.map(|p| p.to_string_lossy().into_owned()).filter(|p| p.starts_with('/') && !p.contains(['\'', '\n']));
    let find = match &exe {
        Some(p) => format!("  __ptxp='{p}'\n  if [[ ! -x \"$__ptxp\" ]]; then\n    __ptxp=\"$HOME/.local/bin/ptxp\"\n    command -v ptxp >/dev/null 2>&1 && __ptxp=ptxp\n  fi"),
        None => "  __ptxp=\"$HOME/.local/bin/ptxp\"\n  command -v ptxp >/dev/null 2>&1 && __ptxp=ptxp".to_string(),
    };
    [
        BEGIN,
        "# New terminal windows in the folders of `ptxp hook list` open on your computer on Platinum;",
        "# every other shell stays local. One local window: PT_LOCAL=1. None: `ptxp hook off`.",
        &format!("if [[ {interactive} && -t 0 && -t 1 && -z \"$__PTXP_HOOK\" && -z \"$PT_LOCAL\" && -z \"$PT_INSIDE\" \\"),
        "      && -z \"$SSH_CONNECTION$SSH_CLIENT$SSH_TTY\" && -z \"$TMUX$STY\" && -z \"$CLAUDECODE$CODEX_SANDBOX\" \\",
        "      && -z \"$INSIDE_EMACS$TERMINAL_EMULATOR$NVIM$VIM_TERMINAL$ZED_TERM\" && \"$TERM_PROGRAM\" != \"vscode\" \\",
        "      && \"$TERM\" != \"dumb\" && \"${SHLVL:-1}\" -le 1 && ! -e \"${XDG_CONFIG_HOME:-$HOME/.config}/platinum/hook-off\" ]]; then",
        "  __PTXP_HOOK=1",
        &scope,
        "  if [[ -n \"$__ptxp_in\" ]]; then",
        &find,
        "  if [[ \"$__ptxp\" == ptxp || -x \"$__ptxp\" ]]; then",
        // Ctrl-C while it connects ends ptxp only: without the trap the shell
        // took the SIGINT too and stopped reading this rc, so the window was
        // local but without the user's own init (PATH, plugins). A handler,
        // not an ignore: ptxp gets SIGINT's default back at exec.
        "    trap : INT",
        // The terminal as it was before ptxp, put back after it whatever
        // ended it (even SIGKILL): this rc and the prompt never run on a
        // raw terminal. Killed by a signal: also every mode a box program
        // may have left on (mouse, kitty keys, the alternate screen).
        "    __ptxp_tty=$(stty -g 2>/dev/null)",
        "    if PT_INSIDE=1 \"$__ptxp\" attach --from-hook --cwd \"$PWD\"; then",
        "      printf '\\033[2mback on this computer · ptxp attach returns to your box\\033[0m\\n'",
        "    else",
        "      __ptxp_rc=$?",
        "      [[ -n \"$__ptxp_tty\" ]] && stty \"$__ptxp_tty\" 2>/dev/null",
        &format!("      (( __ptxp_rc > 128 )) && printf '{RESET_AFTER_KILL}'"),
        "      printf '\\033[2mptxp: staying local\\033[0m\\n'",
        "    fi",
        "    [[ -n \"$__ptxp_tty\" ]] && stty \"$__ptxp_tty\" 2>/dev/null",
        "    trap - INT",
        "  fi",
        "  fi",
        "  unset __ptxp __ptxp_in __ptxp_f __ptxp_r __ptxp_k __ptxp_v __ptxp_tty __ptxp_rc",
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
    // The earliest complete block of any marker pair, again and again.
    let next = |rest: &str| {
        LEGACY_MARKERS
            .iter()
            .filter_map(|(b, e)| {
                let i = rest.find(b)?;
                let j = rest[i..].find(e)?;
                Some((i, j, e.len()))
            })
            .min_by_key(|(i, _, _)| *i)
    };
    while let Some((i, j, end_len)) = next(rest) {
        let mut head = &rest[..i];
        // The newline that led into the block (and one blank line before it).
        head = head.strip_suffix('\n').unwrap_or(head);
        head = head.strip_suffix('\n').unwrap_or(head);
        out.push_str(head);
        let mut after = &rest[i + j + end_len..];
        after = after.strip_prefix('\n').unwrap_or(after);
        if out.is_empty() && head.is_empty() {
            // A block at the top: the blank line after it was ours too.
            after = after.strip_prefix('\n').unwrap_or(after);
        }
        // Adjacent blocks: one line break between what is left, never two.
        if !out.is_empty() && !out.ends_with('\n') && !after.is_empty() {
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
    rc_files_at(home, shell_env, None)
}

/// [`rc_files`], with zsh's `ZDOTDIR` (its `.zshrc` instead of `~/.zshrc`),
/// and bash's login profile when one exists.
pub fn rc_files_at(home: &Path, shell_env: &str, zdotdir: Option<&Path>) -> Vec<(PathBuf, Shell)> {
    let zdir = zdotdir.filter(|d| d.is_absolute()).unwrap_or(home);
    let mut v = vec![(zdir.join(".zshrc"), Shell::Zsh)];
    if shell_env.ends_with("bash") {
        v.push((home.join(".bashrc"), Shell::Bash));
        // Login shells read the first of these; only an existing one is touched.
        if let Some(p) = [".bash_profile", ".bash_login"].iter().map(|f| home.join(f)).find(|p| p.exists()) {
            v.push((p, Shell::Bash));
        }
    }
    v
}

/// Every file a block may be in (the ones written now, and `~/.zshrc` when
/// `ZDOTDIR` moved zsh's elsewhere): what uninstall and status look at.
fn all_rc_files(home: &Path, shell_env: &str, zdotdir: Option<&Path>) -> Vec<(PathBuf, Shell)> {
    let mut v = rc_files_at(home, shell_env, zdotdir);
    let plain = home.join(".zshrc");
    if !v.iter().any(|(p, _)| *p == plain) {
        v.push((plain, Shell::Zsh));
    }
    v
}

/// zsh's `ZDOTDIR`: the environment's, else a plain `ZDOTDIR=…` /
/// `export ZDOTDIR=…` line in `~/.zshenv` (`$HOME`, `${HOME}`, `~` expanded;
/// anything else, such as `$XDG_CONFIG_HOME`, only when that is set here).
pub fn zdotdir(home: &Path, env_zdotdir: Option<&str>, env_xdg: Option<&str>) -> Option<PathBuf> {
    let expand = |v: &str| -> Option<PathBuf> {
        let v = v.trim().trim_matches(['"', '\'']);
        let h = home.to_string_lossy();
        let mut s = v.to_string();
        if let Some(x) = env_xdg.filter(|x| x.starts_with('/')) {
            for f in ["${XDG_CONFIG_HOME:-$HOME/.config}", "${XDG_CONFIG_HOME:-${HOME}/.config}", "${XDG_CONFIG_HOME}", "$XDG_CONFIG_HOME"] {
                s = s.replace(f, x);
            }
        }
        for f in ["${XDG_CONFIG_HOME:-$HOME/.config}", "${XDG_CONFIG_HOME:-${HOME}/.config}"] {
            s = s.replace(f, &format!("{h}/.config"));
        }
        s = s.replace("${HOME}", &h).replace("$HOME", &h);
        if let Some(r) = s.strip_prefix("~/") {
            s = format!("{h}/{r}");
        }
        let p = PathBuf::from(s.trim_end_matches('/'));
        (p.is_absolute() && !p.to_string_lossy().contains('$')).then_some(p)
    };
    if let Some(z) = env_zdotdir.filter(|z| !z.is_empty()) {
        return expand(z);
    }
    let text = fs::read_to_string(home.join(".zshenv")).ok()?;
    text.lines().rev().find_map(|l| {
        let l = l.trim();
        let l = l.strip_prefix("export ").unwrap_or(l).trim_start();
        let v = l.strip_prefix("ZDOTDIR=")?;
        // `ZDOTDIR=x # comment`, `ZDOTDIR=x; …`
        let v = v.split(['#', ';']).next()?.trim();
        expand(v)
    })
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
    install_at(home, shell_env, &off_in(home), None, None)
}
/// [`install_in`] with a `ZDOTDIR` (tests: a fixture's).
pub fn install_in_zdotdir(home: &Path, shell_env: &str, zdotdir: Option<&Path>) -> io::Result<Vec<PathBuf>> {
    install_at(home, shell_env, &off_in(home), None, zdotdir)
}
pub fn uninstall_in(home: &Path, shell_env: &str) -> io::Result<Vec<PathBuf>> {
    uninstall_at(home, shell_env, None)
}
fn uninstall_at(home: &Path, shell_env: &str, zdotdir: Option<&Path>) -> io::Result<Vec<PathBuf>> {
    let mut done = Vec::new();
    for (path, _) in all_rc_files(home, shell_env, zdotdir) {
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
    state_at(home, shell_env, &off_in(home), None)
}

/// The ptxp the block names: the installed `~/.local/bin/ptxp` when there
/// is one (by that path, not through a symlink into a build folder, which a
/// `cargo build` or `cargo clean` would change under every new window),
/// else this binary.
pub fn hook_exe(home: &Path) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let installed = home.join(".local/bin/ptxp");
    if fs::metadata(&installed).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0) {
        return Some(installed);
    }
    std::env::current_exe().ok().and_then(|e| fs::canonicalize(e).ok())
}

/// [`install_in`] on `$HOME` and `$SHELL`. An install from before scoping
/// is migrated first ([`migrate`]; call it yourself for its line); a fresh
/// one gets `[hook] paths = []`: configured, firing nowhere.
pub fn install() -> io::Result<Vec<PathBuf>> {
    let home = ptxp_api::paths::home();
    let _ = migrate();
    let exe = hook_exe(&home);
    let files = install_at(&home, &shell_env(), &ptxp_api::paths::hook_off(), exe.as_deref(), env_zdotdir(&home).as_deref())?;
    if !scope().configured {
        scope::write_at(&scope_toml(), &scope_file(), &home, &[])?;
    }
    Ok(files)
}

/// An installed block that is not this build's (an older one: at the end
/// of the file, without `--cwd`, naming another ptxp), or one left where zsh
/// no longer looks. Never true without a block.
pub fn needs_update() -> bool {
    let home = ptxp_api::paths::home();
    needs_update_at(&home, &shell_env(), hook_exe(&home).as_deref(), env_zdotdir(&home).as_deref())
}

pub fn needs_update_at(home: &Path, shell_env: &str, exe: Option<&Path>, zdotdir: Option<&Path>) -> bool {
    let has = |t: &str| LEGACY_MARKERS.iter().any(|(b, _)| t.contains(b));
    let now = rc_files_at(home, shell_env, zdotdir);
    let stale_here = now.iter().any(|(p, shell)| read_opt(p).ok().flatten().is_some_and(|t| has(&t) && with_block(&t, *shell, exe) != t));
    let stale_elsewhere = all_rc_files(home, shell_env, zdotdir).iter().filter(|(p, _)| !now.iter().any(|(q, _)| q == p)).any(|(p, _)| read_opt(p).ok().flatten().is_some_and(|t| has(&t)));
    stale_here || stale_elsewhere
}

/// [`install`] again when [`needs_update`] (the switch kept), and
/// `hook-paths` brought to ptxp.toml. The files rewritten (empty: nothing
/// to do).
pub fn refresh() -> io::Result<Vec<PathBuf>> {
    let home = ptxp_api::paths::home();
    let _ = scope::sync_at(&scope_toml(), &scope_file(), &home);
    if !needs_update() {
        return Ok(Vec::new());
    }
    install()
}

/// `~/.config/platinum/ptxp.toml`, where `[hook] paths` lives.
pub fn scope_toml() -> PathBuf {
    ptxp_api::paths::config_dir().join("ptxp.toml")
}
/// `~/.config/platinum/hook-paths`, what the block reads.
pub fn scope_file() -> PathBuf {
    ptxp_api::paths::config_dir().join(scope::FILE)
}
/// `[hook] paths` of this computer.
pub fn scope() -> scope::Scope {
    scope::read_at(&scope_toml())
}

/// What [`migrate`] did to an install from before scoping.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Migrated {
    /// It opened every window on the box; now it opens none until a folder is added.
    WasGlobal,
    /// It was off; it stays off, now with an (empty) folder list.
    WasOff,
}

/// An install from before scoping (a block, no `[hook]` in ptxp.toml) made
/// path-scoped: `[hook] paths = []`, so no window opens on the box until a
/// folder is added (onboarding and `ptxp move` add theirs). There is no
/// local record of which folders moved before this build (the home's
/// manifest names only box paths), so nothing is guessed. Once only: the
/// table then exists. None: nothing to do.
pub fn migrate() -> io::Result<Option<Migrated>> {
    let home = ptxp_api::paths::home();
    migrate_at(&scope_toml(), &scope_file(), &home, state())
}

pub fn migrate_at(toml_path: &Path, compiled: &Path, home: &Path, state: HookState) -> io::Result<Option<Migrated>> {
    if state == HookState::Absent || scope::read_at(toml_path).configured {
        return Ok(None);
    }
    scope::write_at(toml_path, compiled, home, &[])?;
    Ok(Some(if state == HookState::On { Migrated::WasGlobal } else { Migrated::WasOff }))
}

/// The one line a migration says.
pub fn migrated_line(m: Migrated) -> &'static str {
    match m {
        Migrated::WasGlobal => "the shell hook now opens your computer on Platinum only in folders you choose, no longer in every new window: ptxp hook add <folder>",
        Migrated::WasOff => "the shell hook (off) now works per folder: ptxp hook add <folder>, then ptxp hook on",
    }
}
pub fn uninstall() -> io::Result<Vec<PathBuf>> {
    let home = ptxp_api::paths::home();
    uninstall_at(&home, &shell_env(), env_zdotdir(&home).as_deref())
}
pub fn state() -> HookState {
    let home = ptxp_api::paths::home();
    state_at(&home, &shell_env(), &ptxp_api::paths::hook_off(), env_zdotdir(&home).as_deref())
}

fn env_zdotdir(home: &Path) -> Option<PathBuf> {
    zdotdir(home, std::env::var("ZDOTDIR").ok().as_deref(), std::env::var("XDG_CONFIG_HOME").ok().as_deref())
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

fn install_at(home: &Path, shell_env: &str, off: &Path, exe: Option<&Path>, zdotdir: Option<&Path>) -> io::Result<Vec<PathBuf>> {
    let mut done = Vec::new();
    let now = rc_files_at(home, shell_env, zdotdir);
    for (path, shell) in &now {
        let cur = read_opt(path)?.unwrap_or_default();
        let next = with_block(&cur, *shell, exe);
        if next != cur {
            if let Some(d) = path.parent() {
                fs::create_dir_all(d)?;
            }
            write_atomic(path, &next)?;
        }
        done.push(path.clone());
    }
    // A block where zsh no longer looks (ZDOTDIR moved it) never fires: gone.
    for (path, _) in all_rc_files(home, shell_env, zdotdir).into_iter().filter(|(p, _)| !now.iter().any(|(q, _)| q == p)) {
        if let Some(cur) = read_opt(&path)? {
            let next = strip(&cur);
            if next != cur {
                write_atomic(&path, &next)?;
            }
        }
    }
    // The switch stays as it was: `ptxp hook on|off` own it, and with no
    // paths the block fires nowhere anyway.
    let _ = off;
    Ok(done)
}

fn state_at(home: &Path, shell_env: &str, off: &Path, zdotdir: Option<&Path>) -> HookState {
    let installed = rc_files_at(home, shell_env, zdotdir).iter().any(|(p, _)| read_opt(p).ok().flatten().is_some_and(|t| LEGACY_MARKERS.iter().any(|(b, _)| t.contains(b))));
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
        // Bytes that are not UTF-8 (a Latin-1 comment, a binary blob) would
        // come back as U+FFFD: such a file is the user's, never rewritten.
        Ok(b) => String::from_utf8(b).map(Some).map_err(|_| {
            io::Error::new(io::ErrorKind::InvalidData, format!("{} is not UTF-8 text, so ptxp does not edit it (save it as UTF-8, then: ptxp hook on)", p.display()))
        }),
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
    let r = (|| {
        use std::io::Write;
        let mut f = fs::File::create(&tmp)?;
        f.write_all(text.as_bytes())?;
        if let Ok(m) = fs::metadata(&target) {
            let _ = f.set_permissions(m.permissions());
        }
        f.sync_all()?;
        fs::rename(&tmp, &target)
    })();
    // A full disk or a read-only folder: no `.zshrc.ptxp-<pid>` left in ~.
    if r.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    r
}

pub mod scope;

#[cfg(test)]
mod tests;
