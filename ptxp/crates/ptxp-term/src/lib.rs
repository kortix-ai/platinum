//! `ptxp attach`: this terminal window, on the box. Port of
//! packages/cli/src/commands/box/attach.ts and hook.ts.
//!
//! The same transport as the dashboard's Tabs: raw bytes over the
//! `/terminal` WebSocket, one hop. The PTY is sized from the guest side
//! (`stty` before tmux starts, then `tmux resize-window` over exec on every
//! SIGWINCH, debounced), so a resize never injects bytes into the stream.
//!
//! Each window is a tmux session `tab-<id>` owned by dev. A dropped
//! connection reconnects to the same session; closing the window (SIGHUP)
//! ends it, like a local terminal; `--keep` leaves it for `--tab`.
#![allow(unused_variables, dead_code)] // skeleton: remove once implemented

use ptxp_api::boxes::DevBox;
use ptxp_api::Ctx;

/// tmux on the box, on dev's socket (uid 1000).
pub const TMUX: &str = "tmux -S /tmp/tmux-1000/default";
/// tmux takes the screen with this; the bytes before it are the init line's echo.
pub const ALT_SCREEN_ON: &[u8] = b"\x1b[?1049h";
/// Coalesce SIGWINCH bursts (a window drag) into one resize exec.
pub const RESIZE_DEBOUNCE_MS: u64 = 120;
/// Reconnect attempts before giving up (backoff 300 ms × n, cap 5 s).
pub const MAX_RECONNECTS: u32 = 30;

#[derive(Clone, Debug, Default)]
pub struct AttachOpts {
    /// Reattach this tab (`abc123` or `tab-abc123`); a new one otherwise.
    pub tab: Option<String>,
    /// Leave the session running when this window closes.
    pub keep: bool,
    /// No `⬡ box · tab` line.
    pub quiet: bool,
    /// Started by the shell hook: fail fast and quietly (exit 1 → the local shell).
    pub from_hook: bool,
}

/// Attach until the session ends or the window closes; the exit code.
/// Wakes a sleeping box, remembers it in the box cache, and restores the
/// terminal on every path (panic included: see [`raw::install_panic_restore`]).
/// A cached box that never connects is looked up once, woken, and retried.
pub async fn attach(ctx: &Ctx, b: DevBox, opts: AttachOpts) -> anyhow::Result<i32> {
    todo!()
}

/// 6 hex chars.
pub fn new_tab_id() -> String {
    todo!()
}

/// `tab-<id>`, `[A-Za-z0-9_-]` only; a new id when `tab` is None.
pub fn session_name(tab: Option<&str>) -> String {
    todo!()
}

/// The first line sent on the socket: TERM, the PTY size, then
/// `exec su - dev -c "tmux new-session -A -s <session> …"`.
pub fn init_line(session: &str, cols: u16, rows: u16) -> String {
    todo!()
}

/// The `tab-*` sessions running on the box.
pub async fn list_tabs(ctx: &Ctx, b: &DevBox) -> anyhow::Result<Vec<String>> {
    todo!()
}

/// `tmux resize-window` for `session` (best effort).
pub async fn resize(ctx: &Ctx, b: &DevBox, session: &str, cols: u16, rows: u16) {
    todo!()
}

/// `tmux kill-session` (closing the window ends its session).
pub async fn kill(ctx: &Ctx, b: &DevBox, session: &str) {
    todo!()
}

/// Hides the init line's echo: holds output until tmux takes the screen
/// ([`ALT_SCREEN_ON`]) or the reveal timeout passes, then passes everything.
#[derive(Debug, Default)]
pub struct Reveal {
    held: Vec<u8>,
    open: bool,
}

impl Reveal {
    pub fn new() -> Reveal {
        Reveal::default()
    }
    /// Bytes to write now (from the alt-screen sequence on, once seen).
    pub fn push(&mut self, data: &[u8]) -> Option<Vec<u8>> {
        todo!()
    }
    /// The timeout passed: everything held, and pass-through from now on.
    pub fn flush(&mut self) -> Vec<u8> {
        todo!()
    }
    pub fn is_open(&self) -> bool {
        self.open
    }
}

/// The local terminal.
pub mod raw {
    use std::io;

    /// Raw mode until dropped: restores the saved termios, SGR reset, cursor shown.
    pub struct RawGuard {
        _private: (),
    }

    impl RawGuard {
        pub fn enter() -> io::Result<RawGuard> {
            todo!()
        }
    }

    impl Drop for RawGuard {
        fn drop(&mut self) {}
    }

    /// The release build aborts on panic (no Drop): this hook restores the
    /// terminal first, then runs the previous hook.
    pub fn install_panic_restore() {
        todo!()
    }

    /// (cols, rows) of the terminal on stdout, at least 2×2 (80×24 unknown).
    pub fn size() -> (u16, u16) {
        todo!()
    }
}

/// The shell hook: new terminal windows open on the box. A guarded block in
/// `~/.zshrc` (and `~/.bashrc` when bash is the login shell) that costs one
/// `[[ ]]` when it does not apply and can never lock the user out: any
/// failure, Ctrl-C while connecting, or no network falls through to the
/// local shell.
pub mod hook {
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

    /// The block. Skips: non-interactive, `PT_LOCAL`, `PT_INSIDE`, SSH, tmux,
    /// Claude Code / Codex subshells, Emacs, JetBrains, VS Code/Cursor,
    /// `SHLVL > 1`, `hook-off`, no `ptxp` on PATH. Runs `ptxp attach --from-hook`
    /// and `exit`s only when it succeeded.
    pub fn block(shell: Shell) -> String {
        todo!()
    }

    /// `text` without any block (and the blank line before it).
    pub fn strip(text: &str) -> String {
        todo!()
    }

    /// `.zshrc` always; `.bashrc` too when `shell_env` ($SHELL) ends in bash.
    pub fn rc_files(home: &Path, shell_env: &str) -> Vec<(PathBuf, Shell)> {
        todo!()
    }

    /// The block at the END of each rc file (after anything that sets PATH),
    /// replacing an older one; clears `hook-off`. The files written.
    pub fn install_in(home: &Path, shell_env: &str) -> io::Result<Vec<PathBuf>> {
        todo!()
    }
    pub fn uninstall_in(home: &Path, shell_env: &str) -> io::Result<Vec<PathBuf>> {
        todo!()
    }
    pub fn state_in(home: &Path, shell_env: &str) -> HookState {
        todo!()
    }

    /// [`install_in`] on `$HOME` and `$SHELL`.
    pub fn install() -> io::Result<Vec<PathBuf>> {
        todo!()
    }
    pub fn uninstall() -> io::Result<Vec<PathBuf>> {
        todo!()
    }
    pub fn state() -> HookState {
        todo!()
    }
    /// `ptxp hook on|off`: removes or creates `~/.config/platinum/hook-off`.
    pub fn set_enabled(on: bool) -> io::Result<()> {
        todo!()
    }
}
