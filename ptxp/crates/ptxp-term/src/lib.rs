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
//! Each window is a held shell `tab-<id>` owned by dev ([`hold`]: the PTY's
//! bytes untouched, so every line lands in the local scrollback). A dropped
//! connection resumes the same session at the byte it lost; closing the
//! window (SIGHUP) ends it, like a local terminal; `--keep` leaves it for
//! `--tab`.

use ptxp_api::boxes::{self, BoxState, DevBox};
use ptxp_api::{cache, exec, sandbox, ws, ApiError, Ctx};
use std::time::Duration;

mod modes;
mod reveal;
mod session;

pub mod hold;
pub mod hook;
pub mod newwin;
pub mod paths;
pub mod raw;

pub use reveal::Reveal;
pub use session::{Answered, Gate, GateOutcome, Question, Timings};

/// ptxp on the box (box setup puts it there).
pub const BOX_PTXP: &str = "/usr/local/bin/ptxp";
/// What attach asks of the box's holder ([`hold::PROTO_ENV`]).
const HOLD_PROTO: &str = "PTXP_HOLD_PROTO=2";

/// This window (this attach process): its connections to the holder are
/// one window's ([`hold::CLIENT_ENV`]), a reconnect supersedes the last.
fn window_id() -> &'static str {
    static ID: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    ID.get_or_init(|| format!("{}{}", new_tab_id(), new_tab_id()))
}
/// A box-side `ptxp hold` call as dev (an exec runs as root; the sessions are dev's).
fn as_dev_hold(args: &str) -> String {
    format!("runuser -u dev -- {BOX_PTXP} hold {args} 2>/dev/null")
}
/// A program taking the alternate screen (only a fallback: [`READY`] is
/// what normally ends the hold).
pub const ALT_SCREEN_ON: &[u8] = b"\x1b[?1049h";
/// The holder's client prints `ESC _ptxp;<tty>;<offset> ESC \` once it is
/// attached: the end of the init line's echo, the tty it runs on (for
/// resizes) and where in the session's stream the bytes after it start.
pub const READY: &[u8] = b"\x1b_ptxp;";
/// Exit code of an attach whose box shell ended at once, before the user
/// typed anything (a broken box rc on the shared home): the hook stays local.
pub const EXIT_SHELL_ENDED: i32 = 3;
/// Exit code of an attach whose window was answered "not here" ([`Gate`]).
pub const EXIT_ELSEWHERE: i32 = 4;
/// A session that ends this soon after it opened, untouched, "ended at once".
pub const ENDED_AT_ONCE: Duration = Duration::from_secs(3);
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
    /// Where a new session starts on the box (`/work/…`); /work when it is not there.
    pub dir: Option<String>,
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
    attach_gated(ctx, b, opts, None).await
}

/// [`attach`], asking `gate`'s question (when it has one) once the first
/// connection is open and before the session starts: [`EXIT_ELSEWHERE`]
/// when the answer was not the question's `here` (`gate.outcome` says which).
pub async fn attach_gated(ctx: &Ctx, b: DevBox, opts: AttachOpts, gate: Option<Gate>) -> anyhow::Result<i32> {
    raw::install_panic_restore();
    let session = session_name(opts.tab.as_deref());
    let mut b = b;
    if b.state != BoxState::Running {
        // A hooked window says so too: a wake is a wait the user sees and
        // Ctrl-C ends (the local shell), never a blank window.
        let note = (!opts.quiet || opts.from_hook) && raw::is_tty(2);
        if note {
            let tail = if opts.from_hook {
                " · Ctrl-C stays local"
            } else {
                ""
            };
            eprint!(
                "{}",
                ptxp_ui::paint(
                    ptxp_ui::Tone::Dim,
                    format!("waking {}…{tail}", ptxp_api::primary::label(&b.name))
                )
            );
            ptxp_ui::guard::watchdog::disarm();
        }
        let woke = boxes::wake(ctx, b).await;
        if note {
            eprint!("\r\x1b[K");
        }
        b = woke?;
    }
    cache::remember(&b);
    if !opts.quiet {
        eprintln!("{}", ptxp_ui::paint(ptxp_ui::Tone::Dim, format!("⬡ {} · {session}", ptxp_api::primary::label(&b.name))));
    }
    let remote = ApiRemote {
        ctx,
        connect_timeout: if opts.from_hook { HOOK_CONNECT_TIMEOUT } else { CONNECT_TIMEOUT },
        via_link: Default::default(),
        size: raw::size,
    };
    let term = session::Term::stdio()?;
    let name = b.name.clone();
    let r = session::run_gated(&remote, b, &session, &opts, term, session::Tuning::default(), gate).await;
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
/// TERM; the PTY size, no echo and no signals (keys typed while the session
/// starts can neither show twice nor ^C it); then `exec su - dev -c "ptxp
/// hold <session> …"`, whose client prints [`READY`]. `PTXP_HOLD_PROTO=2`
/// asks a holder that knows it to name, in the marker, where its replay
/// ends and the terminal modes the program had set (an older one ignores it).
pub fn init_line(session: &str, cols: u16, rows: u16) -> String {
    init_line_via(session, cols, rows, false, None, None)
}

/// [`init_line`] for the platform's root shell (`su - dev`) or, over the
/// link, the agent's shell that already runs as dev. `dir`: where a new
/// session starts; `from`: the stream offset a reconnect resumes at.
pub fn init_line_via(session: &str, cols: u16, rows: u16, link: bool, dir: Option<&str>, from: Option<u64>) -> String {
    // Each connection of this window numbered: the holder keeps the latest.
    static CONN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let conn = CONN.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let mut hold = format!("env {HOLD_PROTO} {}={}.{conn} {BOX_PTXP} hold {session} --cols {cols} --rows {rows}", hold::CLIENT_ENV, window_id());
    if let Some(d) = dir.filter(|d| safe_dir(d)) {
        hold.push_str(&format!(" --dir '{d}'"));
    }
    if let Some(f) = from {
        hold.push_str(&format!(" --from {f}"));
    }
    let run = if link { format!("exec {hold}") } else { format!("exec su - dev -c \"exec {hold}\"") };
    format!("export TERM=xterm-256color; stty cols {cols} rows {rows} -echo -icanon -isig -ixon 2>/dev/null; {run}\n")
}

/// A box path that can ride in single quotes inside the double-quoted `su -c`.
fn safe_dir(d: &str) -> bool {
    d.starts_with('/') && d.len() < 512 && d.bytes().all(|c| c.is_ascii_alphanumeric() || b"/._-+@ ,=".contains(&c))
}

/// This computer's `cwd` as the box path it moved to: `~/x/y` → `/work/x/y`
/// (repos keep their path under the home, `ptxp_move::repos`). None for the
/// home itself or anything outside it.
pub fn box_dir(cwd: &std::path::Path, home: &std::path::Path) -> Option<String> {
    let rel = cwd.strip_prefix(home).ok()?;
    let rel = rel.to_str().filter(|r| !r.is_empty())?;
    let d = format!("{}/{rel}", ptxp_api::spec::WORK);
    safe_dir(&d).then_some(d)
}

/// The session's PTY sized through its holder (`ptxp hold --resize`), and
/// `stty` on the client's tty to match. Not a SIGWINCH: `su -c` puts the
/// client in a session of its own, which no terminal signal reaches. A
/// resize never injects bytes into the stream.
pub fn resize_script(session: &str, cols: u16, rows: u16, tty: Option<&str>) -> String {
    let stty = tty.filter(|t| is_pts(t)).map(|t| format!("stty -F {t} cols {cols} rows {rows} 2>/dev/null; ")).unwrap_or_default();
    format!("{stty}{}; true", as_dev_hold(&format!("--resize {session} --cols {cols} --rows {rows}")))
}

pub fn kill_script(session: &str) -> String {
    format!("{}; true", as_dev_hold(&format!("--kill {session}")))
}

/// Prints `yes` while `session` exists.
pub fn has_session_script(session: &str) -> String {
    format!("{} || echo no", as_dev_hold(&format!("--has {session}")))
}

/// `name<TAB>cwd` per session.
pub fn list_script() -> String {
    format!("{} || true", as_dev_hold("--list"))
}

/// `/dev/pts/<n>`: the only thing [`READY`] may put into a script.
fn is_pts(t: &str) -> bool {
    t.strip_prefix("/dev/pts/").is_some_and(|n| !n.is_empty() && n.len() < 8 && n.bytes().all(|c| c.is_ascii_digit()))
}

/// The `tab-*` sessions in `--list` output.
pub fn parse_tabs(stdout: &str) -> Vec<String> {
    stdout.lines().map(|l| l.split('\t').next().unwrap_or("").trim()).filter(|s| s.starts_with("tab-")).map(String::from).collect()
}

/// A `tab-*` session on the box a window can attach to.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct Tab {
    pub tab: String,
    /// Saved and its holder ended (no window for a week): attaching starts
    /// it again from there.
    pub saved: bool,
}

/// The `tab-*` sessions in `--list` output, running ones first; a name
/// both running and saved is running.
pub fn parse_tab_list(stdout: &str) -> Vec<Tab> {
    let mut out: Vec<Tab> = Vec::new();
    for l in stdout.lines() {
        let mut f = l.split('\t');
        let name = f.next().unwrap_or("").trim();
        let saved = f.nth(1).map(str::trim) == Some("saved");
        if name.starts_with("tab-") && !out.iter().any(|t| t.tab == name) {
            out.push(Tab { tab: name.to_string(), saved });
        }
    }
    out.sort_by_key(|t| t.saved);
    out
}

/// The `tab-*` sessions on the box: running, and saved.
pub async fn list_tabs(ctx: &Ctx, b: &DevBox) -> anyhow::Result<Vec<Tab>> {
    let r = exec::exec(ctx, b, &list_script(), Duration::from_secs(15)).await?;
    Ok(parse_tab_list(&r.stdout))
}

/// Ends `session` (closing the window ends its session).
pub async fn kill(ctx: &Ctx, b: &DevBox, session: &str) {
    let _ = exec::exec(ctx, b, &kill_script(session), EXEC_TIMEOUT).await;
}

/// The name `b` goes by in `cached` when that is no longer its own: the
/// cache entry with its id under another name, and none under its name.
pub(crate) fn renamed_in(cached: &[DevBox], b: &DevBox) -> Option<String> {
    if cached.iter().any(|c| c.id == b.id && c.name == b.name) {
        return None;
    }
    cached.iter().find(|c| c.id == b.id && c.name != b.name).map(|c| c.name.clone())
}

/// The platform, as a session sees it.
struct ApiRemote<'a> {
    ctx: &'a Ctx,
    connect_timeout: Duration,
    /// The last connect went over the link.
    via_link: std::sync::atomic::AtomicBool,
    size: fn() -> (u16, u16),
}

/// How long the link's terminal may take at all. The platform's joins
/// after [`HEAD_START`], so this only bounds a window whose platform path
/// failed too: then the link's own redials (hedged, every 750 ms) are the
/// way back, and cutting them short left windows waiting out a backoff
/// after the network was back.
const LINK_CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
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
    async fn peek(&self, b: &DevBox) -> anyhow::Result<DevBox> {
        Ok(boxes::get(self.ctx, &b.id).await?)
    }
    fn via_link(&self) -> bool {
        self.via_link.load(std::sync::atomic::Ordering::Relaxed)
    }
    async fn link_ready(&self, b: &DevBox) -> bool {
        std::env::var("PT_LINK_TERM").as_deref() != Ok("0") && ws::link_ready(&b.name).await
    }
    fn renamed(&self, b: &DevBox) -> Option<String> {
        renamed_in(&cache::all(), b)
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
    fn a_window_follows_its_machines_new_name() {
        let b = |name: &str, id: &str| DevBox::from_sandbox(&serde_json::json!({"id": id, "name": format!("box-{name}"), "state": "running"})).unwrap();
        let me = b("main2", "sbx_1");
        assert_eq!(renamed_in(&[b("marko", "sbx_1"), b("other", "sbx_2")], &me).as_deref(), Some("marko"));
        assert_eq!(renamed_in(&[me.clone(), b("other", "sbx_2")], &me), None, "still its name");
        assert_eq!(renamed_in(&[b("main2", "sbx_9")], &me), None, "another machine took the name: not this one's");
        assert_eq!(renamed_in(&[], &me), None, "nothing cached");
    }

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
    fn init_line_sizes_hides_and_holds() {
        let l = init_line("tab-abc", 120, 40);
        assert!(l.ends_with('\n') && l.matches('\n').count() == 1);
        assert!(l.contains("stty cols 120 rows 40 -echo -icanon -isig -ixon"));
        assert!(l.contains(&format!("exec su - dev -c \"exec env PTXP_HOLD_PROTO=2 PTXP_HOLD_CLIENT={}.", window_id())) && l.contains(" /usr/local/bin/ptxp hold tab-abc --cols 120 --rows 40\""), "{l}");
        // The echo of the line never contains the marker's bytes.
        assert!(!l.as_bytes().windows(READY.len()).any(|w| w == READY));
        assert!(!l.contains('\x1b'));
        let r = init_line_via("tab-abc", 80, 24, false, Some("/work/Projects/app"), Some(4096));
        assert!(r.contains("hold tab-abc --cols 80 --rows 24 --dir '/work/Projects/app' --from 4096\""), "{r}");
        // A directory that cannot ride in the quotes is left out (the session starts in /work).
        assert!(!init_line_via("t", 1, 1, false, Some("/work/it's"), None).contains("--dir"));
    }

    /// The line is valid bash, and runs the holder as dev with the size.
    #[test]
    fn init_line_runs_in_bash() {
        let l = init_line("tab-x", 80, 24);
        let stubbed = format!("stty() {{ :; }}; su() {{ echo \"su:$*\"; }}; {}", l.replacen("exec su", "su", 1));
        let Ok(out) = std::process::Command::new("bash").arg("--norc").arg("-c").arg(&stubbed).output() else { return };
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), format!("su:- dev -c exec env PTXP_HOLD_PROTO=2 PTXP_HOLD_CLIENT={}.{} /usr/local/bin/ptxp hold tab-x --cols 80 --rows 24", window_id(), String::from_utf8_lossy(&out.stdout).split(&format!("{}.", window_id())).nth(1).and_then(|r| r.split(' ').next()).unwrap_or("")));
    }

    /// Over the link the shell is dev's already: no su.
    #[test]
    fn the_link_init_line_runs_the_holder_directly() {
        let l = init_line_via("tab-x", 80, 24, true, None, Some(7));
        assert!(l.contains(&format!("; exec env PTXP_HOLD_PROTO=2 PTXP_HOLD_CLIENT={}.", window_id())) && l.contains(" /usr/local/bin/ptxp hold tab-x --cols 80 --rows 24 --from 7\n") && !l.contains("su -"), "{l}");
    }

    #[test]
    fn the_cwd_maps_to_its_box_path() {
        let h = std::path::Path::new("/Users/me");
        assert_eq!(box_dir(&h.join("Projects/kortix/suna"), h).as_deref(), Some("/work/Projects/kortix/suna"));
        assert_eq!(box_dir(&h.join("Projects/kortix"), h).as_deref(), Some("/work/Projects/kortix"), "ptxp in ~/Projects/kortix opens in /work/Projects/kortix");
        assert_eq!(box_dir(h, h), None);
        assert_eq!(box_dir(std::path::Path::new("/tmp/x"), h), None);
    }

    #[test]
    fn resize_targets_the_known_tty_only() {
        let s = resize_script("tab-a", 100, 30, Some("/dev/pts/3"));
        assert!(s.starts_with("stty -F /dev/pts/3 cols 100 rows 30 2>/dev/null; "), "{s}");
        assert!(s.contains("ptxp hold --resize tab-a --cols 100 --rows 30"), "{s}");
        // Anything but a pts path never reaches the script.
        for bad in ["/dev/pts/3; rm -rf /", "/etc/passwd", "/dev/pts/", "not a tty"] {
            let s = resize_script("tab-a", 100, 30, Some(bad));
            assert!(!s.contains(bad), "{s}");
        }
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
        assert_eq!(parse_tabs("tab-a\t/work\nmain\t/\n tab-b \n\n"), vec!["tab-a", "tab-b"]);
        assert!(parse_tabs("").is_empty());
    }

    /// `ptxp tabs` tells a saved session from a running one.
    #[test]
    fn saved_sessions_are_listed_as_resumable_and_marked() {
        let t = parse_tab_list("tab-a\t/work\ntab-b\t/work/x\tsaved\nmain\t/\ntab-a\t/work\tsaved\n");
        assert_eq!(t, vec![Tab { tab: "tab-a".into(), saved: false }, Tab { tab: "tab-b".into(), saved: true }]);
    }
}
