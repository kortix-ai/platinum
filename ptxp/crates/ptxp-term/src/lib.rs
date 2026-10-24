//! `ptxp attach`: this terminal window, on the box. Port of
//! packages/cli/src/commands/box/attach.ts and hook.ts.
//!
//! The same transport as the dashboard's Tabs: raw bytes over the
//! `/terminal` WebSocket, or the same bytes over the link's `/pty`; the two
//! race, led by the one that echoed faster on this box before ([`paths`]),
//! and each session's echoes are timed (`attach.echo`). The PTY is sized from the guest side
//! (`stty` before tmux starts, then `stty` on tmux's tty and `tmux
//! resize-window` over exec on every SIGWINCH, debounced), so a resize never
//! injects bytes into the stream.
//!
//! Each window is a tmux session `tab-<id>` owned by dev. A dropped
//! connection reconnects to the same session; closing the window (SIGHUP)
//! ends it, like a local terminal; `--keep` leaves it for `--tab`.

use ptxp_api::boxes::{self, BoxState, DevBox};
use ptxp_api::{cache, exec, sandbox, ws, ApiError, Ctx};
use std::time::Duration;

mod reveal;
mod session;

pub mod hook;
pub mod paths;
pub mod raw;

pub use reveal::Reveal;
pub use session::Timings;

/// tmux on the box, on dev's socket (uid 1000).
pub const TMUX: &str = "tmux -S /tmp/tmux-1000/default";
/// A program taking the alternate screen. tmux itself never sends it (the
/// box's tmux.conf has `smcup@`), so [`READY`] is what normally ends the hold.
pub const ALT_SCREEN_ON: &[u8] = b"\x1b[?1049h";
/// The init line prints `ESC _ptxp;<tty> ESC \` right before `exec su`: the
/// end of the echo, and the tty tmux's client will run on (for resizes). The
/// echoed line shows only the printf's source text, never these bytes.
pub const READY: &[u8] = b"\x1b_ptxp;";
/// Coalesce SIGWINCH bursts (a window drag) into one resize exec.
pub const RESIZE_DEBOUNCE_MS: u64 = 120;
/// Reconnect attempts before giving up (backoff 300 ms × n, cap 5 s).
pub const MAX_RECONNECTS: u32 = 30;
/// Output held while waiting for [`READY`] before showing it anyway.
pub const REVEAL_TIMEOUT: Duration = Duration::from_secs(2);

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
///
/// 0: the session ended, was detached, or the window closed. 130: Ctrl-C
/// before the box answered (the hook then stays local). A failure the user
/// should read is a `CliError` (e.g. "lost main", hint `ptxp attach main --tab …`).
pub async fn attach(ctx: &Ctx, b: DevBox, opts: AttachOpts) -> anyhow::Result<i32> {
    raw::install_panic_restore();
    let session = session_name(opts.tab.as_deref());
    let mut b = b;
    if b.state != BoxState::Running {
        let note = !opts.quiet && raw::is_tty(2);
        if note {
            eprint!("{}", ptxp_ui::paint(ptxp_ui::Tone::Dim, format!("waking {}…", b.name)));
        }
        let woke = boxes::wake(ctx, b).await;
        if note {
            eprint!("\r\x1b[K");
        }
        b = woke?;
    }
    cache::remember(&b);
    if !opts.quiet {
        eprintln!("{}", ptxp_ui::paint(ptxp_ui::Tone::Dim, format!("⬡ {} · {session}", b.name)));
    }
    let remote = ApiRemote {
        ctx,
        connect_timeout: if opts.from_hook { HOOK_CONNECT_TIMEOUT } else { CONNECT_TIMEOUT },
        via_link: Default::default(),
        size: raw::size,
    };
    let term = session::Term::stdio()?;
    let name = b.name.clone();
    let r = session::run(&remote, b, &session, &opts, term, session::Tuning::default()).await;
    if let Some(t) = last_timings() {
        paths::record(&name, true, &t.echo_link_us);
        paths::record(&name, false, &t.echo_api_us);
    }
    r
}

/// TCP + TLS + upgrade. A new window with no network falls back to the local
/// shell after [`HOOK_CONNECT_TIMEOUT`] (Ctrl-C does it at once).
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const HOOK_CONNECT_TIMEOUT: Duration = Duration::from_secs(6);
const EXEC_TIMEOUT: Duration = Duration::from_secs(10);

/// The timings of the last [`attach`] in this process (for metrics events).
pub fn last_timings() -> Option<Timings> {
    session::last_timings()
}

/// 6 hex chars.
pub fn new_tab_id() -> String {
    let mut b = [0u8; 3];
    if getrandom::fill(&mut b).is_err() {
        // No entropy source: the clock is unique enough for a tab name.
        let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        b = [(n >> 16) as u8, (n >> 8) as u8, n as u8];
    }
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// `tab-<id>`, `[A-Za-z0-9_-]` only; a new id when `tab` is None (or empty once cleaned).
pub fn session_name(tab: Option<&str>) -> String {
    let id: String = tab
        .map(|t| t.strip_prefix("tab-").unwrap_or(t))
        .unwrap_or("")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    format!("tab-{}", if id.is_empty() { new_tab_id() } else { id })
}

/// The first line sent on the socket, typed into the box's root `bash -l`:
/// TERM; the PTY size, no echo and no signals (keys typed while tmux starts
/// can neither show twice nor ^C the startup); [`READY`] with the tty; then
/// `exec su - dev -c "tmux -u new-session -A -s <session> …"` (`-u`: UTF-8
/// whatever the box's locale says).
pub fn init_line(session: &str, cols: u16, rows: u16) -> String {
    init_line_via(session, cols, rows, false)
}

/// [`init_line`] for the platform's root shell (`su - dev`) or, over the
/// link, the agent's shell that already runs as dev with a login
/// environment (its login shell is `$SHELL`).
pub fn init_line_via(session: &str, cols: u16, rows: u16, link: bool) -> String {
    let login = if link { "\"$SHELL\" -lc" } else { "su - dev -c" };
    format!(
        "export TERM=xterm-256color; stty cols {cols} rows {rows} -echo -icanon -isig -ixon 2>/dev/null; \
         printf '\\033_ptxp;%s\\033\\\\' \"$(tty)\"; \
         exec {login} \"tmux -u new-session -A -s {session} \\; set -g status off \\; set -w window-size manual \\; resize-window -x {cols} -y {rows}\"\n"
    )
}

/// `stty` on the tmux client's tty (else on every client of `session`), then
/// `resize-window`. Without the stty the client keeps the old size and clips
/// the window (the TS prototype only ran resize-window: a wider window drew
/// its old width).
pub fn resize_script(session: &str, cols: u16, rows: u16, tty: Option<&str>) -> String {
    let stty = match tty.filter(|t| is_pts(t)) {
        Some(t) => format!("stty -F {t} cols {cols} rows {rows} 2>/dev/null; "),
        None => format!(
            "for t in $({TMUX} list-clients -t {session} -F '#{{client_tty}}' 2>/dev/null); do stty -F \"$t\" cols {cols} rows {rows} 2>/dev/null; done; "
        ),
    };
    format!("{stty}{TMUX} resize-window -t {session} -x {cols} -y {rows} 2>/dev/null; true")
}

pub fn kill_script(session: &str) -> String {
    format!("{TMUX} kill-session -t {session} 2>/dev/null; true")
}

/// Prints `yes` while `session` exists.
pub fn has_session_script(session: &str) -> String {
    format!("{TMUX} has-session -t {session} 2>/dev/null && echo yes || echo no")
}

pub fn list_script() -> String {
    format!("{TMUX} ls -F '#{{session_name}}' 2>/dev/null || true")
}

/// `/dev/pts/<n>`: the only thing [`READY`] may put into a script.
fn is_pts(t: &str) -> bool {
    t.strip_prefix("/dev/pts/").is_some_and(|n| !n.is_empty() && n.len() < 8 && n.bytes().all(|c| c.is_ascii_digit()))
}

/// The `tab-*` sessions in `ls` output.
pub fn parse_tabs(stdout: &str) -> Vec<String> {
    stdout.lines().map(str::trim).filter(|s| s.starts_with("tab-")).map(String::from).collect()
}

/// The `tab-*` sessions running on the box.
pub async fn list_tabs(ctx: &Ctx, b: &DevBox) -> anyhow::Result<Vec<String>> {
    let r = exec::exec(ctx, b, &list_script(), Duration::from_secs(15)).await?;
    Ok(parse_tabs(&r.stdout))
}

/// `stty` + `tmux resize-window` for `session` (best effort).
pub async fn resize(ctx: &Ctx, b: &DevBox, session: &str, cols: u16, rows: u16) {
    let _ = exec::exec(ctx, b, &resize_script(session, cols, rows, None), EXEC_TIMEOUT).await;
}

/// `tmux kill-session` (closing the window ends its session).
pub async fn kill(ctx: &Ctx, b: &DevBox, session: &str) {
    let _ = exec::exec(ctx, b, &kill_script(session), EXEC_TIMEOUT).await;
}

/// The platform, as a session sees it.
struct ApiRemote<'a> {
    ctx: &'a Ctx,
    connect_timeout: Duration,
    /// The last connect went over the link.
    via_link: std::sync::atomic::AtomicBool,
    size: fn() -> (u16, u16),
}

/// How long the link's terminal may take at all.
const LINK_CONNECT_TIMEOUT: Duration = Duration::from_millis(2500);
/// The lead's head start over the other path (the link opens in ~150 ms
/// from Berlin, `/terminal` in ~70 ms through the edge).
const HEAD_START: Duration = Duration::from_millis(400);

impl session::Remote for ApiRemote<'_> {
    /// Both terminals race: the path that echoed faster on this box before
    /// ([`paths::lead`]) starts first, the other joins when the lead has not
    /// answered within [`HEAD_START`] (or failed), and the first open one
    /// wins: a path that is down or stale never costs more than that.
    async fn connect(&self, b: &DevBox) -> Result<ws::Ws, ApiError> {
        use std::sync::atomic::Ordering;
        let url = sandbox::terminal_ws_url(self.ctx, b);
        let auth = format!("Bearer {}", self.ctx.client.token().expose());
        let hdr = [("authorization", auth.as_str())];
        let api = ws::connect(&url, &hdr, self.connect_timeout);
        if std::env::var("PT_LINK_TERM").as_deref() == Ok("0") || ws::LinkTerm::read(&b.name).is_none() {
            self.via_link.store(false, Ordering::Relaxed);
            return api.await;
        }
        let (cols, rows) = (self.size)();
        let link = ws::connect_link_term(&b.name, cols, rows, LINK_CONNECT_TIMEOUT);
        let link_leads = paths::lead(&b.name) == paths::Lead::Link;
        let head_start = tokio::time::sleep(HEAD_START);
        tokio::pin!(link, api, head_start);
        let (mut link_done, mut api_err, mut late_on) = (false, None, false);
        loop {
            let (link_on, api_on) = if link_leads { (true, late_on || link_done) } else { (late_on || api_err.is_some(), true) };
            tokio::select! {
                l = &mut link, if link_on && !link_done => match l {
                    Some(w) => {
                        self.via_link.store(true, Ordering::Relaxed);
                        return Ok(w);
                    }
                    None if api_err.is_some() => return Err(api_err.take().unwrap_or_else(|| ApiError::Timeout("terminal".into()))),
                    None => link_done = true,
                },
                _ = &mut head_start, if !late_on => late_on = true,
                a = &mut api, if api_on && api_err.is_none() => match a {
                    Ok(w) => {
                        self.via_link.store(false, Ordering::Relaxed);
                        return Ok(w);
                    }
                    // The link may still answer; the platform's error is the one to report.
                    Err(e) if !link_done => api_err = Some(e),
                    Err(e) => return Err(e),
                },
            }
        }
    }
    async fn exec(&self, b: &DevBox, script: String) -> Option<String> {
        exec::exec(self.ctx, b, &script, EXEC_TIMEOUT).await.ok().filter(|r| r.ok()).map(|r| r.stdout)
    }
    async fn lookup(&self, b: &DevBox) -> anyhow::Result<DevBox> {
        let cur = boxes::get(self.ctx, &b.id).await?;
        if cur.state == BoxState::Running {
            return Ok(cur);
        }
        boxes::wake(self.ctx, cur).await
    }
    fn via_link(&self) -> bool {
        self.via_link.load(std::sync::atomic::Ordering::Relaxed)
    }
    fn remember(&self, b: &DevBox) {
        cache::remember(b);
    }
    fn forget(&self, b: &DevBox) {
        cache::forget(&b.name);
    }
    fn dim(&self, s: &str) -> String {
        ptxp_ui::paint(ptxp_ui::Tone::Dim, s).to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_names_are_clean() {
        assert_eq!(session_name(Some("abc123")), "tab-abc123");
        assert_eq!(session_name(Some("tab-abc123")), "tab-abc123");
        assert_eq!(session_name(Some("tab-tab-x")), "tab-tab-x");
        assert_eq!(session_name(Some("a b;$(rm -rf /)")), "tab-abrm-rf");
        let fresh = session_name(None);
        assert!(fresh.starts_with("tab-") && fresh.len() == 10, "{fresh}");
        assert_eq!(session_name(Some(";;")).len(), 10);
    }

    #[test]
    fn tab_ids_are_six_hex() {
        let a = new_tab_id();
        assert_eq!(a.len(), 6);
        assert!(a.bytes().all(|c| c.is_ascii_hexdigit()));
        assert!((0..20).map(|_| new_tab_id()).any(|b| b != a));
    }

    #[test]
    fn init_line_sizes_hides_and_marks() {
        let l = init_line("tab-abc", 120, 40);
        assert!(l.ends_with('\n') && l.matches('\n').count() == 1);
        assert!(l.contains("stty cols 120 rows 40 -echo -icanon -isig -ixon"));
        assert!(l.contains("tmux -u new-session -A -s tab-abc"));
        assert!(l.contains("resize-window -x 120 -y 40"));
        assert!(l.contains("exec su - dev -c"));
        // The echo of the line never contains the marker's bytes.
        assert!(!l.as_bytes().windows(READY.len()).any(|w| w == READY));
        assert!(!l.contains('\x1b'));
    }

    /// The line is valid bash, and running it prints exactly the marker (with
    /// the stty/su/tmux parts stubbed out).
    #[test]
    fn init_line_runs_in_bash() {
        let l = init_line("tab-x", 80, 24);
        let stubbed = format!("stty() {{ :; }}; tty() {{ echo /dev/pts/7; }}; su() {{ echo \"su:$*\"; }}; {}", l.replacen("exec su", "su", 1));
        let Ok(out) = std::process::Command::new("bash").arg("--norc").arg("-c").arg(&stubbed).output() else { return };
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        let o = out.stdout;
        assert!(o.starts_with(b"\x1b_ptxp;/dev/pts/7\x1b\\"), "{:?}", String::from_utf8_lossy(&o));
        let rest = String::from_utf8_lossy(&o[READY.len() + 12..]).to_string();
        assert_eq!(rest.trim(), "su:- dev -c tmux -u new-session -A -s tab-x \\; set -g status off \\; set -w window-size manual \\; resize-window -x 80 -y 24");
    }

    /// Over the link the shell is dev's already: the login shell, no su.
    #[test]
    fn the_link_init_line_runs_the_login_shell() {
        let l = init_line_via("tab-x", 80, 24, true);
        assert!(l.contains("exec \"$SHELL\" -lc \"tmux -u new-session -A -s tab-x") && !l.contains("su -"));
        let stubbed = format!("stty() {{ :; }}; tty() {{ echo /dev/pts/7; }}; SHELL=echo; {}", l.replacen("exec ", "", 1));
        let Ok(out) = std::process::Command::new("sh").arg("-c").arg(&stubbed).output() else { return };
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        let rest = String::from_utf8_lossy(&out.stdout[READY.len() + 12..]).to_string();
        assert_eq!(rest.trim(), "-lc tmux -u new-session -A -s tab-x \\; set -g status off \\; set -w window-size manual \\; resize-window -x 80 -y 24");
    }

    #[test]
    fn resize_targets_the_known_tty_only() {
        let s = resize_script("tab-a", 100, 30, Some("/dev/pts/3"));
        assert!(s.starts_with("stty -F /dev/pts/3 cols 100 rows 30"));
        assert!(s.contains("resize-window -t tab-a -x 100 -y 30"));
        assert!(!s.contains("list-clients"));
        // Anything but a pts path never reaches the script.
        for bad in ["/dev/pts/3; rm -rf /", "/etc/passwd", "/dev/pts/", "not a tty"] {
            let s = resize_script("tab-a", 100, 30, Some(bad));
            assert!(s.contains("list-clients -t tab-a") && !s.contains(bad), "{s}");
        }
        assert!(resize_script("tab-a", 1, 1, None).contains("for t in"));
    }

    #[test]
    fn scripts_are_valid_sh() {
        for s in [resize_script("tab-a", 10, 10, Some("/dev/pts/1")), resize_script("tab-a", 10, 10, None), kill_script("tab-a"), has_session_script("tab-a"), list_script()] {
            let Ok(out) = std::process::Command::new("sh").arg("-n").arg("-c").arg(&s).output() else { return };
            assert!(out.status.success(), "{s}: {}", String::from_utf8_lossy(&out.stderr));
        }
    }

    #[test]
    fn tabs_parse() {
        assert_eq!(parse_tabs("tab-a\nmain\n tab-b \n\n"), vec!["tab-a", "tab-b"]);
        assert!(parse_tabs("").is_empty());
    }
}
