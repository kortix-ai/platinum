//! One attached window: the loop between this terminal and the box's PTY.
//!
//! One task selects over the socket, keystrokes, signals and timers, so a
//! keystroke is one binary frame the moment it is read and output goes
//! straight to fd 1. The platform side ([`Remote`]) and the terminal side
//! ([`Term`]) are traits and channels so the tests drive a real WebSocket.
//!
//! The box side is a held shell ([`crate::hold`]): the bytes after its
//! [`crate::READY`] marker are counted, so a reconnect resumes the stream at
//! the byte it lost, and [`crate::hold::END`] says the shell ended.
//!
//! Lessons kept from attach.ts: close 1000 is the shell exiting; a cached box
//! that never connected is looked up once and woken; any other drop comes back
//! to the same session (300 ms × n, cap 5 s, 30 tries), waking a box that went
//! to sleep; SIGHUP ends the session unless `--keep`.

use ptxp_api::primary::{cmd, label};
use crate::reveal::Reveal;
use crate::{has_session_script, init_line_via, kill_script, raw, resize_script, AttachOpts, ENDED_AT_ONCE, EXIT_SHELL_ENDED, MAX_RECONNECTS, RESIZE_DEBOUNCE_MS};
use futures_util::{SinkExt, StreamExt};
use ptxp_api::boxes::{BoxState, DevBox};
use ptxp_api::ws::{Message, Ws};
use ptxp_api::{ApiError, Bytes, CliError};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

/// The platform, as one session needs it.
pub(crate) trait Remote: Sync {
    /// The `/terminal` WebSocket of `b`.
    fn connect(&self, b: &DevBox) -> impl Future<Output = Result<Ws, ApiError>> + Send;
    /// Run `script` as root; stdout when it exited 0. Best effort.
    fn exec(&self, b: &DevBox, script: String) -> impl Future<Output = Option<String>> + Send;
    /// The box as it is now, woken when it is not running.
    fn lookup(&self, b: &DevBox) -> impl Future<Output = anyhow::Result<DevBox>> + Send;
    /// The box as it is now, never woken: a window must not wake a box that
    /// went to sleep under it (that kept idle boxes up for days).
    fn peek(&self, b: &DevBox) -> impl Future<Output = anyhow::Result<DevBox>> + Send {
        let b = b.clone();
        async move { Ok(b) }
    }
    /// The last [`Remote::connect`] went over the link (its shell is dev's already).
    fn via_link(&self) -> bool {
        false
    }
    /// The link to `b` has a working transport (its daemon forwards ports):
    /// a reconnect waiting out its backoff goes at once when this turns true.
    fn link_ready(&self, _b: &DevBox) -> impl Future<Output = bool> + Send {
        std::future::ready(false)
    }
    /// The name `b` has now, when this computer saw it renamed (the box
    /// cache follows a rename): the window title and the link follow it.
    fn renamed(&self, _b: &DevBox) -> Option<String> {
        None
    }
    fn remember(&self, b: &DevBox);
    fn forget(&self, b: &DevBox);
    /// A note in the Dim tone.
    fn dim(&self, s: &str) -> String;
}

pub(crate) enum Input {
    Data(Bytes),
    Eof,
}

pub(crate) enum Event {
    /// SIGWINCH.
    Winch,
    /// SIGHUP or SIGTERM: the window closed.
    Hangup,
}

/// Output: unbuffered, in order.
pub(crate) trait Out: Send {
    fn write(&mut self, data: &[u8]);
}

/// This terminal, as a session sees it.
pub(crate) struct Term {
    pub input: mpsc::Receiver<Input>,
    pub events: mpsc::UnboundedReceiver<Event>,
    pub out: Box<dyn Out>,
    pub size: Box<dyn Fn() -> (u16, u16) + Send + Sync>,
    /// stdin is a terminal: raw while attached, Ctrl-C while connecting
    /// gives up, end of input is the window closing.
    pub tty: bool,
    /// Held so raw mode and the stdin reader end with the session.
    pub guard: Option<raw::RawGuard>,
    pub stop: Arc<AtomicBool>,
    /// This computer's sleeps ([`ptxp_api::wake`]); None: watched from the
    /// session's start.
    pub wakes: Option<ptxp_api::wake::Wakes>,
}

impl Drop for Term {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

struct Stdout;

impl Out for Stdout {
    fn write(&mut self, data: &[u8]) {
        raw::track_alt(data);
        raw::write_all(1, data);
    }
}

impl Term {
    /// The process's own terminal: raw mode (when stdin is one), a stdin
    /// reader thread, SIGWINCH/SIGHUP/SIGTERM.
    pub fn stdio() -> anyhow::Result<Term> {
        let tty = raw::is_tty(0);
        let guard = if tty { Some(raw::RawGuard::enter()?) } else { None };
        let stop = Arc::new(AtomicBool::new(false));
        let (itx, input) = mpsc::channel(64);
        spawn_stdin(itx, stop.clone());
        let (etx, events) = mpsc::unbounded_channel();
        spawn_signals(etx)?;
        Ok(Term { input, events, out: Box::new(Stdout), size: Box::new(raw::size), tty, guard, stop, wakes: None })
    }
}

/// A plain thread, not tokio's stdin: a blocked read there keeps the runtime
/// from shutting down until the next keystroke. poll() with a timeout lets it
/// end with the session; each read is sent as is (no batching).
fn spawn_stdin(tx: mpsc::Sender<Input>, stop: Arc<AtomicBool>) {
    std::thread::Builder::new()
        .name("ptxp-stdin".into())
        .spawn(move || {
            let mut buf = vec![0u8; 64 * 1024];
            while !stop.load(Ordering::SeqCst) {
                let mut p = libc::pollfd { fd: 0, events: libc::POLLIN, revents: 0 };
                let (mono, wall) = (Instant::now(), std::time::SystemTime::now());
                // SAFETY: one valid pollfd.
                let r = unsafe { libc::poll(&mut p, 1, 200) };
                // The poll came back far later than it could: this process was
                // stopped (or the machine asleep), and what is there now was
                // typed into a frozen window. It is read and dropped.
                let stale = ptxp_api::wake::jumped(mono.elapsed(), std::time::SystemTime::now().duration_since(wall).ok(), Duration::from_millis(200)).is_some();
                if r == 0 || (r < 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR)) {
                    continue;
                }
                // SAFETY: buf is valid for its length.
                let n = unsafe { libc::read(0, buf.as_mut_ptr().cast(), buf.len()) };
                if n > 0 && stale {
                    // All of it: the terminal hands a backlog over in pieces.
                    let mut q = libc::pollfd { fd: 0, events: libc::POLLIN, revents: 0 };
                    // SAFETY: one valid pollfd; buf is valid for its length.
                    while unsafe { libc::poll(&mut q, 1, 50) } > 0 && unsafe { libc::read(0, buf.as_mut_ptr().cast(), buf.len()) } > 0 {}
                    continue;
                }
                if n > 0 {
                    if tx.blocking_send(Input::Data(Bytes::copy_from_slice(&buf[..n as usize]))).is_err() {
                        return;
                    }
                    continue;
                }
                if n < 0 && matches!(std::io::Error::last_os_error().raw_os_error(), Some(libc::EINTR | libc::EAGAIN)) {
                    continue;
                }
                // EOF, or EIO: the terminal is gone.
                let _ = tx.blocking_send(Input::Eof);
                return;
            }
        })
        .expect("spawn stdin reader");
}

fn spawn_signals(tx: mpsc::UnboundedSender<Event>) -> std::io::Result<()> {
    use tokio::signal::unix::{signal, SignalKind};
    let mut winch = signal(SignalKind::window_change())?;
    let mut hup = signal(SignalKind::hangup())?;
    let mut term = signal(SignalKind::terminate())?;
    tokio::spawn(async move {
        loop {
            let ev = tokio::select! {
                Some(()) = winch.recv() => Event::Winch,
                Some(()) = hup.recv() => Event::Hangup,
                Some(()) = term.recv() => Event::Hangup,
                else => return,
            };
            if tx.send(ev).is_err() {
                return;
            }
        }
    });
    Ok(())
}

/// Timers, overridable by the tests.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Tuning {
    pub reveal: Duration,
    pub backoff: Duration,
    pub backoff_cap: Duration,
    pub debounce: Duration,
    /// Client pings: a laptop waking from sleep holds a dead TCP connection
    /// that would swallow keystrokes until the kernel gives up (minutes).
    pub ping: Duration,
    /// Silence that means the connection is dead, once the box answered a ping.
    pub dead: Duration,
    /// The same before any pong (an edge that drops client pings must not
    /// cost a reconnect every few seconds; the server pings every 25 s).
    pub dead_unproven: Duration,
    /// A connection whose holder has not answered for this long is dialled
    /// again (its bytes are never shown, see `reveal_at`).
    pub reveal_give_up: Duration,
    /// Piped stdin: after the last output, how long until the session is done.
    pub idle: Duration,
    /// SIGHUP: how long the kill-session exec may take.
    pub kill: Duration,
    /// A ready session keeps reconnecting this long (the session stays on the box after).
    pub reconnect_for: Duration,
    /// A window the hook opened falls back to the local shell when its
    /// session is not ready this long after it started connecting (a wake
    /// excluded): a hung box never holds a new terminal (2026-11-04, main2).
    pub first_ready: Duration,
    /// Keys sent with no output at all for this long: the box is asked
    /// (one exec) whether it still answers.
    pub unanswered: Duration,
    /// How long that question may take.
    pub probe: Duration,
    /// A ready window whose box runs but does not take its terminal back
    /// for this long says so, once, with the way out and the fix.
    pub stuck_note: Duration,
}

impl Default for Tuning {
    fn default() -> Tuning {
        Tuning {
            reveal: crate::REVEAL_TIMEOUT,
            backoff: Duration::from_millis(300),
            // A network that is back is found within this (a link that comes
            // back, or a wake, goes at once).
            backoff_cap: Duration::from_secs(2),
            debounce: Duration::from_millis(RESIZE_DEBOUNCE_MS),
            // Every 2 s, dead after 6 s without a frame: a window that went
            // dead says "reconnecting" (and stops sending) within seconds.
            ping: Duration::from_secs(2),
            dead: Duration::from_secs(6),
            dead_unproven: Duration::from_secs(40),
            reveal_give_up: Duration::from_secs(20),
            idle: Duration::from_millis(2500),
            kill: Duration::from_secs(5),
            reconnect_for: RECONNECT_FOR,
            first_ready: HOOK_FIRST_READY,
            unanswered: Duration::from_secs(5),
            probe: Duration::from_secs(4),
            stuck_note: Duration::from_secs(12),
        }
    }
}

/// Where the time of one attach went, from the start of [`crate::attach`].
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize)]
pub struct Timings {
    /// The WebSocket opened.
    pub connect_ms: Option<u64>,
    /// The first byte from the box.
    pub first_byte_ms: Option<u64>,
    /// The marker: the session is attached, output and keys flow.
    pub ready_ms: Option<u64>,
    /// The first output after the marker (the prompt drawing).
    pub drawn_ms: Option<u64>,
    /// Lookups (and wakes) of the box.
    pub lookups: u32,
    pub reconnects: u32,
    /// A connection went over the link rather than the platform's terminal.
    pub link: bool,
    /// Keystroke → the next output, µs, per path (`attach.echo`; and which
    /// path new windows lead with, `paths`).
    #[serde(skip)]
    pub echo_link_us: Vec<u64>,
    #[serde(skip)]
    pub echo_api_us: Vec<u64>,
}

/// Echo samples kept per session.
const ECHO_SAMPLES_MAX: usize = 100_000;
/// A keystroke is a small write; its echo a small frame soon after. Larger
/// input (a paste) or output (a program printing) is not a sample.
const ECHO_KEY_MAX: usize = 4;
const ECHO_OUT_MAX: usize = 512;
const ECHO_WAIT_MAX: Duration = Duration::from_secs(2);

static LAST: Mutex<Option<Timings>> = Mutex::new(None);

/// A question a new window asks before its session opens (same box or
/// another, [`crate::newwin`]). `ask` runs while the connection opens (a
/// task the caller spawned at once), so a box with no question opens as
/// fast as without a gate.
pub struct Gate {
    /// The question, or None: open here.
    pub ask: tokio::task::JoinHandle<Option<Question>>,
    /// From the start of the attach: a question not ready by then is
    /// dropped and the window opens here.
    pub wait: Duration,
    /// Unanswered this long: the window opens here (never the default:
    /// a window nobody answered does not make a new box).
    pub timeout: Duration,
    /// Where the session reports what the gate did (the caller keeps a clone).
    pub outcome: Arc<Mutex<Option<GateOutcome>>>,
}

impl Gate {
    fn report(&self, o: GateOutcome) {
        if let Ok(mut g) = self.outcome.lock() {
            *g = Some(o);
        }
    }
}

/// What a [`Gate`] asks.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Question {
    pub pick: ptxp_ui::prompt::Pick,
    /// The option that opens the session here.
    pub here: usize,
}

/// How a question was answered.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Answered {
    /// An option's key.
    Key,
    /// Enter: the default.
    Enter,
    /// No answer in time: here.
    Timeout,
    /// The input ended: here.
    EndOfInput,
}

/// What the gate of the last attach did.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize)]
pub struct GateOutcome {
    /// The question was shown.
    pub asked: bool,
    /// The question was not ready by `wait`: the window opened here.
    pub late: bool,
    /// The option taken (None: nothing was asked, or Ctrl-C / the window closed).
    pub choice: Option<usize>,
    pub how: Option<Answered>,
    /// How long the open connection waited for the question, ms.
    pub held_ms: u64,
    /// Shown → answered, ms.
    pub answer_ms: Option<u64>,
}

enum Gated {
    Here,
    Elsewhere,
    End(anyhow::Result<i32>),
}

pub(crate) fn last_timings() -> Option<Timings> {
    LAST.lock().ok().and_then(|t| t.clone())
}

/// Typed while nothing reads it: held for the box (a paste survives), up to this.
const HOLD_INPUT_MAX: usize = 1 << 20;
const CTRL_C: u8 = 0x03;

/// How a connection ended.
enum End {
    /// The shell exited (1000), or the window closed: the session result.
    Done(anyhow::Result<i32>),
    /// Reconnect.
    Dropped,
}

/// [`Session::guarded`]: the value, or return the session's result.
macro_rules! guard {
    ($s:ident, $fut:expr, $ready:expr) => {
        match $s.guarded($fut, $ready).await {
            Ok(v) => v,
            Err(r) => return r,
        }
    };
}

type BoxFut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[cfg(test)]
pub(crate) async fn run<R: Remote>(remote: &R, b: DevBox, session: &str, opts: &AttachOpts, term: Term, tune: Tuning) -> anyhow::Result<i32> {
    run_gated(remote, b, session, opts, term, tune, None).await
}

pub(crate) async fn run_gated<R: Remote>(remote: &R, b: DevBox, session: &str, opts: &AttachOpts, term: Term, tune: Tuning, gate: Option<Gate>) -> anyhow::Result<i32> {
    let (r, times) = run_timed_gated(remote, b, session, opts, term, tune, gate).await;
    if let Ok(mut l) = LAST.lock() {
        *l = Some(times);
    }
    r
}

#[cfg(test)]
pub(crate) async fn run_timed<R: Remote>(
    remote: &R,
    b: DevBox,
    session: &str,
    opts: &AttachOpts,
    term: Term,
    tune: Tuning,
) -> (anyhow::Result<i32>, Timings) {
    run_timed_gated(remote, b, session, opts, term, tune, None).await
}

pub(crate) async fn run_timed_gated<R: Remote>(
    remote: &R,
    b: DevBox,
    session: &str,
    opts: &AttachOpts,
    term: Term,
    tune: Tuning,
    gate: Option<Gate>,
) -> (anyhow::Result<i32>, Timings) {
    let t0 = Instant::now();
    let mut s = Session {
        remote,
        b,
        session,
        opts,
        term,
        tune,
        t0,
        times: Timings::default(),
        held: Vec::new(),
        modes: crate::modes::Modes::default(),
        filter: crate::modes::Filter::default(),
        filter_at: None,
        local_quiet: false,
        catchup: None,
        stdin_ended: false,
        slow_at: Some(tokio::time::Instant::from_std(t0) + SLOW),
        slow_shown: false,
        echo_at: None,
        stream: None,
        typed: false,
        ready_at: None,
        ended: false,
        size_seen: None,
        gate,
        titled: false,
        down_since: None,
        ctrl_c_at: None,
        went_down: false,
        wakes: None,
        title_at: None,
        discard_until: None,
        hook_deadline: None,
        opened: false,
        stuck: false,
        stuck_noted: false,
    };
    s.wakes = Some(s.term.wakes.get_or_insert_with(ptxp_api::wake::Wakes::spawn).subscribe());
    let r = s.run().await;
    s.untitle();
    // Raw mode off before the caller prints anything (the error, the shell).
    drop(s.term.guard.take());
    (r, s.times)
}

/// How long a ready session keeps reconnecting before it gives up (the
/// session itself stays on the box: `ptxp attach` comes back to it).
/// A whole day: an open window keeps coming back through any outage (a
/// train, a night's sleep on a machine whose clock runs while asleep);
/// two Ctrl-C leave it sooner.
const RECONNECT_FOR: Duration = Duration::from_secs(24 * 3600);
/// How often a waiting reconnect asks whether the link came back.
const LINK_POLL: Duration = Duration::from_millis(200);
/// How long a reconnect waits to learn whether the box went to sleep.
const PEEK_WAIT: Duration = Duration::from_millis(1500);
/// A reconnect this long shows in the window title.
const TITLE_AFTER: Duration = Duration::from_secs(1);
/// Keys typed in a blip reach the box only if it is back within this.
const HELD_FOR: Duration = Duration::from_secs(3);
/// The connected loop runs at least this often…
const STIR: Duration = Duration::from_millis(250);
/// …so a gap this long means this process did not run.
const STALLED: Duration = Duration::from_secs(2);
/// After such a gap, input still arriving is the pile-up.
const DISCARD_AFTER_STALL: Duration = Duration::from_millis(300);
/// How often a window over a sleeping box looks whether it runs again.
const ASLEEP_CHECK: Duration = Duration::from_secs(30);
/// A machine that stopped under a live shell (a restart, a resize) is
/// looked at this often for its first [`WENT_DOWN_FAST`], so the window is
/// back within seconds of it running again.
const WENT_DOWN_CHECK: Duration = Duration::from_secs(2);
const WENT_DOWN_FAST: Duration = Duration::from_secs(180);
/// How often an open window looks whether its machine was renamed (a read
/// of the box cache, which a rename on this computer updates at once).
const RENAME_CHECK: Duration = Duration::from_secs(2);
/// Two Ctrl-C this close during a reconnect leave the window.
const CTRL_C_TWICE: Duration = Duration::from_secs(2);
/// Plain terminal state: main screen, cursor shown, no mouse/focus/paste modes, attributes reset.
pub(crate) const TERMINAL_SANE: &[u8] = b"\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?2004l\x1b[?25h\x1b[0m";

/// [`Tuning::first_ready`]: a healthy box is ready in under a second; a
/// busy one's login shell took 2-3 s (prod 2026-11-01).
pub(crate) const HOOK_FIRST_READY: Duration = Duration::from_secs(6);

/// A new window that is still blank after this says what it is waiting for
/// (one faint line the first output clears).
const SLOW: Duration = Duration::from_millis(250);

struct Session<'a, R: Remote> {
    remote: &'a R,
    b: DevBox,
    session: &'a str,
    opts: &'a AttachOpts,
    term: Term,
    tune: Tuning,
    t0: Instant,
    times: Timings,
    /// Keystrokes waiting for a ready connection.
    held: Vec<u8>,
    /// The terminal modes the box's stream set (crate::modes): the reports
    /// it asked for, and what a reconnect puts this window back in.
    modes: crate::modes::Modes,
    /// This window's keystrokes, without the reports the box did not ask for.
    filter: crate::modes::Filter,
    /// When a report cut across two reads stops waiting for its end.
    filter_at: Option<tokio::time::Instant>,
    /// This terminal's reports are off for an outage (`modes.state.quiet()`).
    local_quiet: bool,
    /// A reconnect's replay: what it asked the terminal is stripped, for this
    /// many more bytes of the stream.
    catchup: Option<(crate::modes::Queries, u64)>,
    /// This computer's sleeps.
    wakes: Option<tokio::sync::watch::Receiver<u64>>,
    /// When a reconnect still going on shows in the title.
    title_at: Option<tokio::time::Instant>,
    /// Until then, what is read from the terminal piled up while this
    /// process was stopped: thrown away.
    discard_until: Option<Instant>,
    /// Piped stdin ended (Ctrl-D sent or held).
    stdin_ended: bool,
    /// When to say "connecting to <box>…", until the first connection is ready.
    slow_at: Option<tokio::time::Instant>,
    slow_shown: bool,
    /// The keystroke whose echo is awaited (one at a time: typing faster
    /// than the round trip samples every other key).
    echo_at: Option<Instant>,
    /// Where the session's stream is, once a marker named it: the offset a
    /// reconnect resumes at.
    stream: Option<u64>,
    /// The user sent something (a session that ends untouched right away is
    /// a broken box shell, not the user's exit).
    typed: bool,
    /// The first connection's marker.
    ready_at: Option<Instant>,
    /// The holder said the shell ended.
    ended: bool,
    /// The box's cpu/ram when the last connection opened.
    size_seen: Option<(u32, u32)>,
    /// The question asked before the first session opens.
    gate: Option<Gate>,
    /// The window title says "reconnecting" (pushed; popped when back).
    titled: bool,
    /// When the connection of a ready session was lost.
    down_since: Option<Instant>,
    /// A Ctrl-C held during a reconnect: a second one leaves.
    ctrl_c_at: Option<Instant>,
    /// The machine stopped under a live shell (a stop, a restart, a resize):
    /// its shell was stopped, it did not exit.
    went_down: bool,
    /// A hooked window not ready by then stays local ([`Tuning::first_ready`]).
    hook_deadline: Option<tokio::time::Instant>,
    /// A connection opened at least once (the platform answered).
    opened: bool,
    /// The box stopped answering under a connected window: keys got no
    /// output and an exec did not come back. Two Ctrl-C leave.
    stuck: bool,
    /// The one note saying the box is not answering was shown.
    stuck_noted: bool,
}

impl<R: Remote> Session<'_, R> {
    /// Output arrived: the awaited keystroke's echo, when it is one.
    fn echoed(&mut self, out_len: usize, link: bool) {
        let Some(t) = self.echo_at.take() else { return };
        let d = t.elapsed();
        let v = if link { &mut self.times.echo_link_us } else { &mut self.times.echo_api_us };
        if d < ECHO_WAIT_MAX && out_len <= ECHO_OUT_MAX && v.len() < ECHO_SAMPLES_MAX {
            v.push(d.as_micros() as u64);
        }
    }

    fn ms(&self) -> u64 {
        self.t0.elapsed().as_millis() as u64
    }

    /// One line in `$PTXP_TRACE_ATTACH` (a file), when set: how this
    /// window's connections went (diagnosis; nothing secret).
    fn trace(&self, what: &str) {
        if let Some(p) = std::env::var_os("PTXP_TRACE_ATTACH") {
            use std::io::Write;
            if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(p) {
                let wall = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64());
                // One write per line: windows share the file.
                let _ = f.write_all(format!("{wall:.3} {} {} {what}\n", std::process::id(), self.session).as_bytes());
            }
        }
    }

    /// The window title while reconnecting (the title stack keeps the user's).
    fn title(&mut self, s: &str) {
        if !self.term.tty {
            return;
        }
        if !self.titled {
            self.titled = true;
            self.term.out.write(b"\x1b[22;0t");
            if self.term.tty {
                raw::title_pushed(true);
            }
        }
        self.term.out.write(format!("\x1b]2;{s}\x07").as_bytes());
    }

    fn untitle(&mut self) {
        if std::mem::take(&mut self.titled) {
            self.term.out.write(b"\x1b[23;0t");
            raw::title_pushed(false);
        }
    }

    /// The machine was renamed under this window: it goes by the new name
    /// from now on (the title, the link's endpoint, every message).
    fn follow_rename(&mut self) {
        if let Some(to) = self.remote.renamed(&self.b) {
            self.b.sandbox_name = ptxp_api::spec::sandbox_name(&to);
            self.b.name = to;
        }
    }

    /// The box went to sleep under a ready window: say so and wait for a key
    /// (that key wakes it and is not typed), the window closing, or the box
    /// running again (another window woke it). Never wakes it by itself.
    async fn asleep(&mut self, ever_ready: bool) -> Result<(), anyhow::Result<i32>> {
        self.untitle();
        let went_down = std::mem::take(&mut self.went_down);
        if went_down {
            // Under a live shell: a restart or a resize brings it back by itself.
            self.title(&format!("⬡ {} · stopped, reconnects when it runs", label(&self.b.name)));
            self.note(&format!("{} stopped: this window reconnects when it runs again. Press a key to start it; Ctrl-C leaves.", label(&self.b.name)));
        } else {
            self.title(&format!("⬡ {} · asleep, a key wakes it", label(&self.b.name)));
            self.note(&format!("{} went to sleep: nothing happened on it for a while (it is not billed now). Press a key to wake it; Ctrl-C leaves.", label(&self.b.name)));
        }
        // Its reports off: a mouse move is not a key (it woke an idle box).
        self.quiet_local();
        let every = if went_down { WENT_DOWN_CHECK } else { ASLEEP_CHECK };
        let mut check = tokio::time::interval_at(tokio::time::Instant::now() + every, every);
        let since = Instant::now();
        let mut fast = went_down;
        loop {
            if fast && since.elapsed() > WENT_DOWN_FAST {
                fast = false;
                check = tokio::time::interval(ASLEEP_CHECK);
                check.tick().await;
            }
            tokio::select! {
                i = self.term.input.recv(), if !self.stdin_ended => match i {
                    Some(Input::Data(d)) if self.term.tty && d.contains(&CTRL_C) => return Err(self.give_up(ever_ready)),
                    Some(Input::Data(d)) => {
                        let quiet = self.modes.state.quiet();
                        if !self.filter.keys(&quiet, &d).is_empty() {
                            break;
                        }
                    }
                    Some(Input::Eof) | None if self.term.tty => return Err(self.hangup(ever_ready).await),
                    Some(Input::Eof) | None => self.stdin_ended = true,
                },
                Some(ev) = self.term.events.recv() => if let Event::Hangup = ev { return Err(self.hangup(ever_ready).await) },
                _ = check.tick() => {
                    let b = self.b.clone();
                    if let Ok(nb) = self.remote.peek(&b).await {
                        if nb.is_running() {
                            self.b = nb;
                            break;
                        }
                    }
                }
            }
        }
        if !went_down {
            self.note(&format!("waking {}…", label(&self.b.name)));
        }
        // The time it slept is not time spent reconnecting.
        self.down_since = Some(Instant::now());
        Ok(())
    }

    fn note(&mut self, s: &str) {
        let line = format!("\r\n{}\r\n", self.remote.dim(s));
        self.term.out.write(line.as_bytes());
    }

    /// The modes this terminal is in now: the box's, with its reports off
    /// during an outage.
    fn local_state(&self) -> crate::modes::State {
        if self.local_quiet {
            self.modes.state.quiet()
        } else {
            self.modes.state.clone()
        }
    }

    /// An outage: this terminal stops sending mouse, focus and theme reports
    /// nobody reads (and the mouse selects text again). The screen stays.
    fn quiet_local(&mut self) {
        if self.local_quiet || !self.term.tty {
            return;
        }
        let b = self.modes.state.to(&self.modes.state.quiet());
        if !b.is_empty() {
            self.term.out.write(&b);
        }
        self.local_quiet = true;
    }

    /// The modes the input filter lets reports through for: the program's,
    /// exactly as a local tab would, none while the terminal's reports are
    /// off for an outage. (No report reaches a shell at its prompt: the
    /// holder drops them and turns a dead program's modes off, hold.rs.
    /// #2485 also failed closed over an older holder, so Claude Code's
    /// wheel became arrow keys in its input: never again.)
    fn input_state(&self) -> crate::modes::State {
        if self.local_quiet {
            self.modes.state.quiet()
        } else {
            self.modes.state.clone()
        }
    }

    /// The window says it is reconnecting (its title) and its terminal stops
    /// sending reports.
    fn show_reconnecting(&mut self) {
        self.title_at = None;
        self.quiet_local();
        if self.ctrl_c_at.is_none() {
            self.title(&format!("⬡ {} · reconnecting…", label(&self.b.name)));
        }
    }

    /// This terminal put in `st` (the box program's modes where the stream
    /// resumes), and the stream followed from there.
    fn sync_local(&mut self, st: crate::modes::State) {
        let b = self.local_state().to(&st);
        if !b.is_empty() && self.term.tty {
            self.term.out.write(&b);
        }
        self.modes = crate::modes::Modes::new(st);
        self.local_quiet = false;
    }

    /// A reconnect's replay without what it asked the terminal (its
    /// answers would be typed into whatever runs now).
    fn uncatch(&mut self, o: Vec<u8>) -> Vec<u8> {
        let Some((q, left)) = self.catchup.as_mut() else { return o };
        let n = (*left).min(o.len() as u64) as usize;
        *left -= n as u64;
        let mut out = q.strip(&o[..n]);
        if *left == 0 {
            out.extend(q.finish());
            out.extend_from_slice(&o[n..]);
            self.catchup = None;
        }
        out
    }

    /// This process ran again after it did not for a while (stopped, the
    /// machine asleep): the connection from before is dropped, and what was
    /// typed into the frozen window meanwhile is thrown away.
    fn resumed(&mut self, ran_at: Instant) -> End {
        self.trace(&format!("resumed after {} ms: dropping the connection and what piled up", ran_at.elapsed().as_millis()));
        while self.term.input.try_recv().is_ok() {}
        self.discard_until = Some(Instant::now() + DISCARD_AFTER_STALL);
        End::Dropped
    }

    /// Keystrokes typed while nothing is attached. Reports are never kept
    /// (they answer a screen that is gone: an outage's mouse moves were typed
    /// into a shell all at once, prod 2026-10-30). Keys are kept for a new
    /// window (type-ahead) and through a blip; once the window says it is
    /// reconnecting, nothing typed reaches the box.
    fn hold_typed(&mut self, d: &[u8], ever_ready: bool) {
        if self.discard_until.is_some_and(|t| Instant::now() < t) {
            return;
        }
        let quiet = self.modes.state.quiet();
        let d = self.filter.keys(&quiet, d);
        if d.is_empty() {
            return;
        }
        let blip = !ever_ready || self.down_since.is_none_or(|t| t.elapsed() < TITLE_AFTER);
        if !blip {
            return;
        }
        self.typed = true;
        if self.held.len() + d.len() <= HOLD_INPUT_MAX {
            self.held.extend_from_slice(&d);
        }
    }

    fn slow(&mut self) {
        self.slow_note(&format!("⬡ {}…", label(&self.b.name)));
    }

    /// The shell ended: 0, or [`EXIT_SHELL_ENDED`] when it ended at once
    /// in a window the hook opened and the user never touched (the hook then
    /// stays local instead of closing every new window).
    fn shell_ended(&mut self) -> anyhow::Result<i32> {
        let at_once = self.ready_at.is_some_and(|t| t.elapsed() < ENDED_AT_ONCE);
        if self.opts.from_hook && !self.typed && at_once {
            self.note(&format!("ptxp: the shell on {} exited at once, staying local ({})", label(&self.b.name), cmd("doctor", &self.b.name)));
            return Ok(EXIT_SHELL_ENDED);
        }
        Ok(0)
    }



    /// One status line while the window is blank; the first output clears it.
    fn slow_note(&mut self, s: &str) {
        self.slow_at = None;
        if self.term.tty {
            self.slow_shown = true;
            let line = format!("\r\x1b[K{}", self.remote.dim(s));
            self.term.out.write(line.as_bytes());
        }
    }

    fn lost(&self) -> anyhow::Error {
        CliError::new(format!("lost {}; your session is still there", label(&self.b.name)))
            .hint(format!("{} --tab {}", cmd("attach", &self.b.name), self.session))
            .into()
    }

    async fn run(&mut self) -> anyhow::Result<i32> {
        let remote = self.remote;
        let mut ever_open = false;
        let mut ever_ready = false;
        let mut looked_up = false;
        let mut attempt: u32 = 0;
        if self.opts.from_hook {
            self.hook_deadline = Some(tokio::time::Instant::now() + self.tune.first_ready);
        }
        loop {
            if attempt > 0 {
                // Before any connection: the hook's window falls back to the local shell soon.
                // A session that was ready keeps coming back for RECONNECT_FOR:
                // a laptop lid, a train tunnel, a box waking. Before that, the
                // hook's window falls back to the local shell soon.
                let max = if ever_open { MAX_RECONNECTS } else if self.opts.from_hook { 1 } else { 3 };
                let gone = if ever_ready { self.down_since.is_some_and(|t| t.elapsed() > self.tune.reconnect_for) } else { attempt > max };
                if gone {
                    return Err(if ever_ready { self.lost() } else { self.unreachable() });
                }
                if ever_ready {
                    // Never a byte into the stream: whatever is on the screen (an
                    // agent's TUI) stays as it is; the window title says it.
                    let down = *self.down_since.get_or_insert_with(Instant::now);
                    // A blip shorter than this shows nowhere at all.
                    if down.elapsed() >= TITLE_AFTER {
                        self.show_reconnecting();
                    } else {
                        // Shown when the blip outlasts it, even mid-connect.
                        self.title_at = Some(tokio::time::Instant::from_std(down + TITLE_AFTER));
                    }
                }
                let wait = (self.tune.backoff * attempt).min(self.tune.backoff_cap);
                // A link that comes back (prepared again after a flap) ends the
                // wait at once: the window never sits in "reconnecting" while a
                // working transport is there.
                let b = self.b.clone();
                let mut wakes = self.wakes.clone();
                let back = async {
                    // This computer woke: the network is back or coming, go now.
                    if let Some(w) = wakes.as_mut() {
                        w.borrow_and_update();
                    }
                    let woke = async {
                        match wakes.as_mut() {
                            Some(w) => ptxp_api::wake::next(w).await,
                            None => std::future::pending().await,
                        }
                    };
                    tokio::pin!(woke);
                    let mut was = tokio::select! { r = remote.link_ready(&b) => r, _ = &mut woke => return };
                    loop {
                        tokio::select! { _ = tokio::time::sleep(LINK_POLL) => {}, _ = &mut woke => return }
                        let now = remote.link_ready(&b).await;
                        if now && !was {
                            return;
                        }
                        was = now;
                    }
                };
                guard!(self, async { tokio::select! { _ = tokio::time::sleep(wait) => {}, _ = back => {} } }, ever_ready);
                // A box that went to sleep meanwhile (its idle timer) stays
                // asleep until the user is back: a key wakes it. A ready
                // window wakes nothing otherwise: a box seen running here may
                // be stopped a moment later, and a wake then undid the idle
                // stop (prod 2026-10-28, 16:10: stopped, started 1 s later).
                let mut wake = !ever_ready;
                if ever_ready {
                    let b = self.b.clone();
                    // Advisory: a call that hangs (a pooled connection from before a
                    // sleep) never holds the reconnect.
                    let peeked = guard!(self, tokio::time::timeout(PEEK_WAIT, remote.peek(&b)), ever_ready);
                    if peeked.is_err() {
                        self.trace("peek timed out");
                    }
                    if let Ok(Ok(nb)) = peeked {
                        // Deleted, lost or failed under the window: nothing to come back to.
                        if nb.state.is_dead() {
                            return Err(self.lost());
                        }
                        let asleep = nb.state.is_falling_asleep() || matches!(nb.state, BoxState::Stopped | BoxState::Archived | BoxState::Paused);
                        // Running, the platform answers, and still no terminal.
                        if nb.is_running() && self.down_since.is_some_and(|t| t.elapsed() >= self.tune.stuck_note) {
                            self.stuck_note(true);
                        }
                        self.b = nb;
                        if asleep {
                            if let Err(r) = self.asleep(ever_ready).await {
                                return r;
                            }
                            wake = !self.b.is_running();
                        }
                    }
                }
                self.went_down = false;
                if wake {
                    self.times.lookups += 1;
                    let b = self.b.clone();
                    if let Ok(nb) = guard!(self, remote.lookup(&b), ever_ready) {
                        self.b = nb;
                    }
                }
            }
            let size = (self.term.size)();
            let b = self.b.clone();
            self.trace(&format!("connect attempt {attempt}"));
            let ws = match guard!(self, remote.connect(&b), ever_ready) {
                Ok(ws) => {
                    self.trace(&format!("connected via {}", if remote.via_link() { "link" } else { "api" }));
                    ws
                }
                Err(e) => {
                    self.trace(&format!("connect failed: {e}"));
                    if let Some(fatal) = fatal(&e, &self.b) {
                        return Err(fatal);
                    }
                    // Never connected (a cached box that stopped, moved or is gone): look it up once.
                    if !ever_open && !looked_up {
                        looked_up = true;
                        let waking = e.status() == Some(409);
                        if waking {
                            self.slow_note(&format!("waking {}…", label(&self.b.name)));
                            // A wake is a wait the user sees (and Ctrl-C ends): not a hang.
                            self.hook_deadline = None;
                            ptxp_ui::guard::watchdog::disarm();
                        }
                        self.times.lookups += 1;
                        match guard!(self, remote.lookup(&b), ever_ready) {
                            Ok(nb) => {
                                if waking && self.opts.from_hook {
                                    self.hook_deadline = Some(tokio::time::Instant::now() + self.tune.first_ready);
                                }
                                self.b = nb;
                                remote.remember(&self.b);
                                continue;
                            }
                            Err(le) => {
                                if le.downcast_ref::<ApiError>().is_some_and(|a| a.is_not_found()) {
                                    remote.forget(&self.b);
                                    return Err(CliError::new(format!("machine {} is gone", self.b.name)).hint("ptxp status -v").into());
                                }
                                return Err(le);
                            }
                        }
                    }
                    attempt += 1;
                    continue;
                }
            };
            if ever_open {
                self.times.reconnects += 1;
            } else {
                self.times.connect_ms = Some(self.ms());
                ever_open = true;
                self.opened = true;
            }
            if let Some(g) = self.gate.take() {
                let mut ws = ws;
                match self.ask(g).await {
                    Gated::Here => {}
                    Gated::Elsewhere => {
                        let _ = tokio::time::timeout(Duration::from_millis(300), ws.close(None)).await;
                        return Ok(crate::EXIT_ELSEWHERE);
                    }
                    Gated::End(r) => return r,
                }
                // A connection that died while the question was up: a reconnect.
                match self.connected(ws, size, &mut ever_ready, &mut attempt).await {
                    End::Done(r) => return r,
                    End::Dropped => attempt += 1,
                }
                continue;
            }
            match self.connected(ws, size, &mut ever_ready, &mut attempt).await {
                End::Done(r) => return r,
                End::Dropped => {
                    self.trace("dropped");
                    attempt += 1
                }
            }
        }
    }

    /// The gate's question, once the first connection is open: wait for it
    /// until `gate.wait` from the start (a question not ready by then is
    /// dropped: the window opens here), show it, take one key (Enter: the
    /// default), or open here after `gate.timeout`.
    async fn ask(&mut self, mut g: Gate) -> Gated {
        // The question's task is not stopped when the window stops waiting:
        // a late probe still lands where the caller keeps it (the next window).
        let held = Instant::now();
        let deadline = tokio::time::Instant::from_std(self.t0 + g.wait).max(tokio::time::Instant::now());
        let mut out = GateOutcome::default();
        let pick = match self.guarded(tokio::time::timeout_at(deadline, &mut g.ask), false).await {
            Ok(Ok(Ok(p))) => p,
            Ok(Ok(Err(_))) => None,
            Ok(Err(_)) => {
                out.late = true;
                None
            }
            Err(r) => return Gated::End(r),
        };
        out.held_ms = held.elapsed().as_millis() as u64;
        // No options: a line to read (a busy machine), never a question.
        if let Some(q) = pick.as_ref().filter(|q| self.term.tty && q.pick.options.is_empty() && !q.pick.question.is_empty()) {
            let line = format!("\r\x1b[K{}\r\n", self.remote.dim(&q.pick.question));
            self.term.out.write(line.as_bytes());
            self.slow_shown = false;
        }
        let Some(Question { pick, here }) = pick.filter(|q| self.term.tty && !q.pick.options.is_empty()) else {
            g.report(out);
            return Gated::Here;
        };
        out.asked = true;
        self.slow_at = None;
        self.slow_shown = false;
        let caps = *ptxp_ui::caps();
        let caps = caps.at_width((self.term.size)().0);
        self.term.out.write(format!("\r\x1b[K{}", pick.render(&caps)).as_bytes());
        let asked = Instant::now();
        // The hook's backstop waits out the question (its own timeout opens
        // here), then the box's first-ready time again.
        ptxp_ui::guard::watchdog::extend(
            g.timeout + self.tune.first_ready + Duration::from_secs(3),
        );
        let timeout = tokio::time::sleep(g.timeout);
        tokio::pin!(timeout);
        // Unanswered (the timeout, or the input ended): the window opens on
        // the box it was opened for. Only a key or Enter makes a new box: a
        // window nobody answered must never create (and bill) one.
        let unanswered = here.min(pick.options.len() - 1);
        let (choice, how) = loop {
            tokio::select! {
                i = self.term.input.recv() => match i {
                    Some(Input::Data(d)) => match pick.key(&d) {
                        ptxp_ui::prompt::PickKey::Done(i) => {
                            let enter = d.iter().any(|c| *c == b'\r' || *c == b'\n') && !d.iter().any(|c| c.is_ascii_alphanumeric());
                            break (i, if enter { Answered::Enter } else { Answered::Key });
                        }
                        ptxp_ui::prompt::PickKey::Cancel => {
                            self.term.out.write(b"\r\x1b[K");
                            out.answer_ms = Some(asked.elapsed().as_millis() as u64);
                            g.report(out);
                            return Gated::End(Ok(130));
                        }
                        ptxp_ui::prompt::PickKey::Ignore => {}
                    },
                    Some(Input::Eof) | None => break (unanswered, Answered::EndOfInput),
                },
                Some(ev) = self.term.events.recv() => if let Event::Hangup = ev {
                    g.report(out);
                    return Gated::End(Ok(0));
                },
                _ = &mut timeout => break (unanswered, Answered::Timeout),
            }
        };
        self.term.out.write(b"\r\x1b[K");
        out.choice = Some(choice);
        out.how = Some(how);
        out.answer_ms = Some(asked.elapsed().as_millis() as u64);
        g.report(out);
        if choice == here {
            // Back to a blank window waiting for its prompt.
            self.slow_at = Some(tokio::time::Instant::now() + SLOW);
            // The question's own time never counts against the box: a hooked
            // window answered late (or by its timeout) waits its full
            // first-ready time again, instead of falling back at once.
            if self.opts.from_hook && self.hook_deadline.is_some() {
                self.hook_deadline = Some(tokio::time::Instant::now() + self.tune.first_ready);
                ptxp_ui::guard::watchdog::extend(self.tune.first_ready + Duration::from_secs(3));
            }
            Gated::Here
        } else {
            Gated::Elsewhere
        }
    }

    fn unreachable(&self) -> anyhow::Error {
        CliError::new(format!("cannot reach {}", label(&self.b.name))).hint(cmd("doctor", &self.b.name)).into()
    }

    /// Ctrl-C before the box ever answered: give up (the hook stays local).
    /// During a reconnect: give up, the session stays.
    fn give_up(&mut self, ever_ready: bool) -> anyhow::Result<i32> {
        if ever_ready {
            Err(self.leave())
        } else {
            Ok(130)
        }
    }

    /// Keystrokes and signals while nothing is connected. Some(result) ends the session.
    fn idle_input(&mut self, i: Option<Input>, ever_ready: bool) -> Option<anyhow::Result<i32>> {
        match i {
            Some(Input::Data(d)) => {
                if self.term.tty && d.contains(&CTRL_C) {
                    // Before the box ever answered: leave. During a blip the key
                    // is for the box (an agent's Ctrl-C); a second one soon leaves.
                    if !ever_ready || self.ctrl_c_at.is_some_and(|t| t.elapsed() < CTRL_C_TWICE) {
                        return Some(self.give_up(ever_ready));
                    }
                    self.ctrl_c_at = Some(Instant::now());
                    self.title(&format!("⬡ {} · reconnecting… (Ctrl-C again to leave)", label(&self.b.name)));
                }
                self.hold_typed(&d, ever_ready);
                None
            }
            Some(Input::Eof) | None => {
                // Piped input ended: the shell gets Ctrl-D once it is there.
                self.stdin_ended = true;
                self.held.push(0x04);
                None
            }
        }
    }

    /// `fut`, while watching keystrokes and signals: Err(result) when Ctrl-C
    /// or the window closing ends the session first.
    async fn guarded<F: Future>(&mut self, fut: F, ever_ready: bool) -> Result<F::Output, anyhow::Result<i32>> {
        tokio::pin!(fut);
        loop {
            tokio::select! {
                r = &mut fut => return Ok(r),
                i = self.term.input.recv(), if !self.stdin_ended => match i {
                    // The terminal is gone (EOF/EIO on a tty): the window closed.
                    Some(Input::Eof) | None if self.term.tty => return Err(self.hangup(ever_ready).await),
                    i => if let Some(r) = self.idle_input(i, ever_ready) { return Err(r) },
                },
                Some(ev) = self.term.events.recv() => if let Event::Hangup = ev { return Err(self.hangup(ever_ready).await) },
                _ = sleep_until(self.slow_at) => self.slow(),
                _ = sleep_until(self.title_at) => self.show_reconnecting(),
                _ = sleep_until(self.hook_deadline), if !ever_ready => return Err(Err(self.no_answer())),
            }
        }
    }

    /// A hooked window that was not ready in time: the box did not answer
    /// (the platform did), or nothing could be reached at all.
    fn no_answer(&self) -> anyhow::Error {
        if self.opened {
            self.not_answering(false)
        } else {
            self.unreachable()
        }
    }

    /// The platform answers but the box does not (a hung guest: its shells
    /// never start, keys get no output). The fix is a restart; a session
    /// that was open stays on the box.
    fn not_answering(&self, session: bool) -> anyhow::Error {
        let kept = if session { "; your session is kept" } else { "" };
        CliError::new(format!("{} is not answering{kept}", label(&self.b.name))).hint(cmd("restart", &self.b.name)).into()
    }

    /// Leaving a window that was ready: the box hung, or the connection is lost.
    fn leave(&self) -> anyhow::Error {
        if self.stuck || self.stuck_noted {
            self.not_answering(true)
        } else {
            self.lost()
        }
    }

    /// Once: the box runs, the platform answers, and the window still has
    /// no terminal: what is wrong, the way out and the fix.
    fn stuck_note(&mut self, ready: bool) {
        if std::mem::replace(&mut self.stuck_noted, true) {
            return;
        }
        self.trace("not answering: note shown");
        let (back, leave) = if ready { ("comes back", "Ctrl-C twice leaves (your session is kept)") } else { ("opens", "Ctrl-C leaves") };
        let msg = format!(
            "{} is not answering. This window {back} by itself when it does, and Platinum restarts it if it stays like this. {leave} · {} restarts it now.",
            label(&self.b.name),
            cmd("restart", &self.b.name)
        );
        if self.slow_shown {
            // The faint status line goes: the note says it all.
            self.term.out.write(b"\r\x1b[K");
            self.slow_shown = false;
        }
        self.note(&msg);
    }

    /// The window closed: end the session with it (unless --keep), exit 0.
    async fn hangup(&mut self, session_exists: bool) -> anyhow::Result<i32> {
        if session_exists && !self.opts.keep {
            let _ = tokio::time::timeout(self.tune.kill, self.remote.exec(&self.b, kill_script(self.session))).await;
        }
        Ok(0)
    }

    async fn connected(&mut self, mut ws: Ws, size: (u16, u16), ever_ready: &mut bool, attempt: &mut u32) -> End {
        let tune = self.tune;
        let remote = self.remote;
        let b = self.b.clone();
        let session = self.session;
        let link = remote.via_link();
        if link {
            self.times.link = true;
        }
        self.echo_at = None;
        // Dropped, it resets: keystrokes still queued in a connection that
        // went dead are never delivered when the network comes back.
        ptxp_api::ws::abort_on_close(&ws);
        // A connection made now is newer than any sleep seen so far.
        if let Some(w) = self.wakes.as_mut() {
            w.borrow_and_update();
        }
        let asked = self.stream;
        let init = init_line_via(self.session, size.0, size.1, link, self.opts.dir.as_deref(), asked);
        if !send(&mut ws, Message::Text(init.into()), self.tune.dead).await {
            return End::Dropped;
        }
        let mut reveal = Reveal::new();
        let reveal_at = tokio::time::sleep(tune.reveal);
        tokio::pin!(reveal_at);
        let reveal_since = Instant::now();
        let mut drawn = false;
        let mut first = true;
        // The size the box has, and the size this window wants.
        let mut applied = size;
        let mut want = size;
        let mut resize_at: Option<tokio::time::Instant> = None;
        let mut resizing: Option<BoxFut<'_, Option<String>>> = None;
        let mut ping = tokio::time::interval_at(tokio::time::Instant::now() + tune.ping, tune.ping);
        let mut names = tokio::time::interval_at(tokio::time::Instant::now() + RENAME_CHECK, RENAME_CHECK);
        let mut last_rx = Instant::now();
        let mut pong_seen = false;
        // This loop runs at least every STIR: a longer gap before an event
        // means this process did not run (stopped, or the machine asleep).
        let mut stir = tokio::time::interval(STIR);
        stir.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut ran_at: Instant;
        let mut idle_at = self.stdin_ended.then(|| tokio::time::Instant::now() + tune.idle);
        // The last output (a box running tmux itself: `[exited]`, `[detached …]`).
        let mut tail: Vec<u8> = Vec::new();
        // Keys went out and nothing came back since: when to ask the box.
        let mut unanswered: Option<tokio::time::Instant> = None;
        // That question (an exec): None back means the box does not answer.
        let mut probing: Option<BoxFut<'_, Option<String>>> = None;

        macro_rules! ready {
            ($self:ident) => {{
                $self.trace(&format!("ready at {:?} (stream {:?}, modes {})", reveal.offset(), reveal.total(), reveal.modes().map(|m| m.encode()).unwrap_or_default()));
                // Keys kept through a blip go only if the blip stayed one: a
                // window back long after they were typed types nothing old.
                if *ever_ready && $self.down_since.is_some_and(|t| t.elapsed() > HELD_FOR) {
                    $self.held.clear();
                }
                *ever_ready = true;
                *attempt = 0;
                $self.slow_at = None;
                $self.times.ready_ms.get_or_insert($self.ms());
                $self.ready_at.get_or_insert_with(Instant::now);
                $self.stream = reveal.offset();
                $self.down_since = None;
                $self.title_at = None;
                $self.ctrl_c_at = None;
                $self.hook_deadline = None;
                // The box's shell is on screen: the hook's backstop stands down.
                ptxp_ui::guard::watchdog::disarm();
                $self.stuck = false;
                $self.stuck_noted = false;
                $self.untitle();
                let seen = $self.size_seen.replace((b.cpu, b.ram_mb));
                // Asked to resume, got a new session: the box restarted under us.
                if let (Some(a), Some(got)) = (asked, $self.stream) {
                    if got < a {
                        let why = if seen.is_some_and(|z| z != (b.cpu, b.ram_mb)) { format!(" (resized to {})", ptxp_api::spec::size_text(b.cpu, b.ram_mb)) } else { String::new() };
                        // The old screen belongs to processes that are gone: put the
                        // terminal back to plain (alt screen, mouse, paste, cursor)
                        // before the new shell draws, so nothing is left half-drawn.
                        $self.term.out.write(TERMINAL_SANE);
                        $self.modes.observe(TERMINAL_SANE);
                        $self.local_quiet = false;
                        $self.note(&format!("{} restarted{why}: running processes stopped; your files are kept", b.name));
                    }
                }
                // The terminal back in the program's modes where the stream
                // resumes (the holder says which, a gap or a sleep included);
                // from an older holder, at least its reports back on.
                $self.filter.clear();
                $self.filter_at = None;
                match reveal.modes() {
                    Some(st) => $self.sync_local(st),
                    None if $self.local_quiet => {
                        let st = $self.modes.state.clone();
                        $self.sync_local(st);
                    }
                    None => {}
                }
                $self.catchup = match (reveal.offset(), reveal.total()) {
                    (Some(from), Some(total)) if total > from => Some((crate::modes::Queries::default(), total - from)),
                    _ => None,
                };
                if !$self.held.is_empty() {
                    // Kept without reports (hold_typed): only keys.
                    let keys = Bytes::from(std::mem::take(&mut $self.held));
                    if !send(&mut ws, Message::Binary(keys), $self.tune.dead).await {
                        return End::Dropped;
                    }
                }
                // A resize while the session was starting (the first one rides on the first output).
                want = ($self.term.size)();
                if want != applied {
                    resize_at = Some(tokio::time::Instant::now());
                }
            }};
        }

        loop {
            ran_at = Instant::now();
            tokio::select! {
                m = ws.next() => {
                    // Whatever woke the loop first after a stop, it is a resume.
                    if ran_at.elapsed() > STALLED {
                        return self.resumed(ran_at);
                    }
                    last_rx = Instant::now();
                    let data: Bytes = match m {
                        Some(Ok(Message::Binary(d))) => d,
                        Some(Ok(Message::Text(t))) => Bytes::copy_from_slice(t.as_bytes()),
                        Some(Ok(Message::Pong(_))) => { pong_seen = true; continue }
                        Some(Ok(Message::Ping(_) | Message::Frame(_))) => continue,
                        Some(Ok(Message::Close(f))) => {
                            let code = f.as_ref().map(|f| u16::from(f.code)).unwrap_or(1005);
                            let reason = f.map(|f| f.reason.to_string()).unwrap_or_default();
                            return self.closed(code, &reason, &reveal, &tail).await;
                        }
                        Some(Err(_)) | None => return self.closed(1006, "", &reveal, &tail).await,
                    };
                    if first {
                        first = false;
                        self.times.first_byte_ms.get_or_insert(self.ms());
                    }
                    self.echoed(data.len(), link);
                    if reveal.is_open() {
                        // The box answers: whatever the window thought, it is back.
                        unanswered = None;
                        probing = None;
                        if std::mem::take(&mut self.stuck) {
                            self.trace("answering again");
                            self.ctrl_c_at = None;
                            self.stuck_noted = false;
                            self.untitle();
                        }
                    }
                    if idle_at.is_some() {
                        idle_at = Some(tokio::time::Instant::now() + tune.idle);
                    }
                    let shown = if reveal.is_open() { Some(data.to_vec()) } else {
                        let o = reveal.push(&data);
                        if o.is_some() {
                            ready!(self);
                        }
                        o
                    };
                    let shown = shown.map(|mut o| {
                        if let Some(i) = crate::reveal::find(&o, crate::hold::END) {
                            o.drain(i..i + crate::hold::END.len());
                            self.ended = true;
                        }
                        if let Some(st) = self.stream.as_mut() {
                            *st += o.len() as u64;
                        }
                        self.uncatch(o)
                    });
                    if let Some(o) = shown {
                        if !o.is_empty() {
                            if !drawn {
                                drawn = true;
                                self.times.drawn_ms.get_or_insert(self.ms());
                                if std::mem::take(&mut self.slow_shown) {
                                    self.term.out.write(b"\r\x1b[K");
                                }
                            }
                            self.modes.observe(&o);
                            self.term.out.write(&o);
                            tail.extend_from_slice(&o);
                            if tail.len() > 512 {
                                tail.drain(..tail.len() - 256);
                            }
                        }
                    }
                }
                _ = stir.tick() => if ran_at.elapsed() > STALLED {
                    return self.resumed(ran_at);
                },
                i = self.term.input.recv(), if !self.stdin_ended => match i {
                    // The process just ran again after a stop: what piled up
                    // meanwhile was typed into a frozen window. It goes nowhere,
                    // and the connection from before is dropped.
                    Some(Input::Data(_)) if ran_at.elapsed() > STALLED => return self.resumed(ran_at),
                    Some(Input::Data(d)) if !reveal.is_open() => {
                        // The holder has not answered (a hung box takes the socket but never
                        // starts a shell): Ctrl-C still leaves, as before any connection.
                        if self.term.tty && d.contains(&CTRL_C) {
                            if !*ever_ready || self.ctrl_c_at.is_some_and(|t| t.elapsed() < CTRL_C_TWICE) {
                                close(&mut ws).await;
                                return End::Done(self.give_up(*ever_ready));
                            }
                            self.ctrl_c_at = Some(Instant::now());
                            self.title(&format!("⬡ {} · reconnecting… (Ctrl-C again to leave)", label(&self.b.name)));
                            continue;
                        }
                        if *ever_ready {
                            self.hold_typed(&d, true);
                        } else {
                            // A new window's type-ahead, without reports.
                            let quiet = self.modes.state.quiet();
                            let d = self.filter.keys(&quiet, &d);
                            if !d.is_empty() && self.held.len() + d.len() <= HOLD_INPUT_MAX {
                                self.typed = true;
                                self.held.extend_from_slice(&d);
                            }
                        }
                    }
                    Some(Input::Data(d)) => {
                        // Mouse/focus reports the box never asked for (a local terminal left in
                        // tracking mode) would be typed into whatever reads the box's terminal.
                        let d = Bytes::from(self.filter.keys(&self.input_state(), &d));
                        self.filter_at = self.filter.waiting().then(|| tokio::time::Instant::now() + crate::modes::Filter::WAIT);
                        if d.is_empty() {
                            continue;
                        }
                        let key = d.len() <= ECHO_KEY_MAX;
                        self.typed = true;
                        // A box that stopped answering: the Ctrl-C still goes (it may
                        // come back), and a second one soon leaves the window.
                        if self.stuck && self.term.tty && d.contains(&CTRL_C) {
                            if self.ctrl_c_at.is_some_and(|t| t.elapsed() < CTRL_C_TWICE) {
                                close(&mut ws).await;
                                return End::Done(Err(self.not_answering(true)));
                            }
                            self.ctrl_c_at = Some(Instant::now());
                            self.title(&format!("⬡ {} · not answering (Ctrl-C again to leave)", label(&self.b.name)));
                        }
                        if unanswered.is_none() && probing.is_none() && !self.stuck {
                            unanswered = Some(tokio::time::Instant::now() + tune.unanswered);
                        }
                        if !send(&mut ws, Message::Binary(d.clone()), self.tune.dead).await {
                            // Not delivered: it goes with the reconnect.
                            if self.held.len() + d.len() <= HOLD_INPUT_MAX {
                                self.held.extend_from_slice(&d);
                            }
                            return End::Dropped;
                        }
                        if key && self.echo_at.is_none() {
                            self.echo_at = Some(Instant::now());
                        }
                    }
                    Some(Input::Eof) | None => {
                        if self.term.tty {
                            close(&mut ws).await;
                            return End::Done(self.hangup(true).await);
                        }
                        // Piped input ended: tell the shell (Ctrl-D), then end once output goes quiet.
                        self.stdin_ended = true;
                        let eot = Bytes::from_static(&[0x04]);
                        if reveal.is_open() {
                            let _ = send(&mut ws, Message::Binary(eot), self.tune.dead).await;
                        } else {
                            self.held.push(0x04);
                        }
                        idle_at = Some(tokio::time::Instant::now() + tune.idle);
                    }
                },
                Some(ev) = self.term.events.recv() => match ev {
                    Event::Hangup => {
                        close(&mut ws).await;
                        return End::Done(self.hangup(true).await);
                    }
                    Event::Winch => {
                        want = (self.term.size)();
                        if reveal.is_open() {
                            resize_at = Some(tokio::time::Instant::now() + tune.debounce);
                        }
                    }
                },
                _ = sleep_until(self.slow_at) => self.slow(),
                _ = sleep_until(self.filter_at) => {
                    self.filter_at = None;
                    let d = self.filter.flush(&self.input_state());
                    if !d.is_empty() && reveal.is_open() && !send(&mut ws, Message::Binary(Bytes::from(d)), self.tune.dead).await {
                        return End::Dropped;
                    }
                }
                // This computer slept: this connection is from before, and
                // its far end, the NAT or the Wi-Fi forgot it. Redial now.
                _ = woke(&mut self.wakes) => {
                    if ran_at.elapsed() > STALLED {
                        return self.resumed(ran_at);
                    }
                    self.trace("woke: dropping the connection from before");
                    return End::Dropped;
                }
                _ = names.tick() => self.follow_rename(),
                // The holder has not answered yet (a busy box: its login shell
                // took longer, prod 2026-11-01). What came before its marker is
                // that shell: the echo of the bootstrap line, typed before its
                // `stty -echo` ran. It is never shown (it was drawn over an
                // agent's screen), and the window is not ready on it: keys
                // would go to that shell, and the stream's offset would be lost
                // (the next reconnect replayed the whole ring, from the middle
                // of a sequence). It waits on, and a connection that never
                // brings the holder is dialled again.
                _ = &mut reveal_at, if !reveal.is_open() => {
                    if reveal_since.elapsed() >= tune.reveal_give_up {
                        self.trace(&format!("no holder after {} ms: dialling again", reveal_since.elapsed().as_millis()));
                        return End::Dropped;
                    }
                    self.trace("the holder has not answered yet: waiting");
                    if *ever_ready {
                        self.show_reconnecting();
                        // The socket opened (the platform answers); the box does not.
                        if self.down_since.is_some_and(|t| t.elapsed() >= tune.stuck_note) {
                            self.stuck_note(true);
                        }
                    } else if self.t0.elapsed() >= tune.stuck_note {
                        self.stuck_note(false);
                    } else if !self.slow_shown {
                        self.slow();
                    }
                    reveal_at.as_mut().reset(tokio::time::Instant::now() + tune.reveal);
                }
                // A hooked window whose box took the socket but never started its
                // shell: the local shell, now (the socket opened, so it is the box).
                _ = sleep_until(self.hook_deadline), if !*ever_ready && !reveal.is_open() => {
                    self.trace("not ready in time: staying local");
                    close(&mut ws).await;
                    return End::Done(Err(self.not_answering(false)));
                }
                _ = sleep_until(resize_at), if resizing.is_none() => {
                    resize_at = None;
                    if want != applied {
                        applied = want;
                        resizing = Some(Box::pin(remote.exec(&b, resize_script(session, want.0, want.1, reveal.tty()))));
                    }
                }
                _ = async { resizing.as_mut().unwrap().await }, if resizing.is_some() => {
                    resizing = None;
                    // A drag that went on while the exec ran.
                    if want != applied {
                        resize_at = Some(tokio::time::Instant::now());
                    }
                }
                // Keys got no output for a while: one exec asks the box whether
                // it still answers (a quiet program does; a hung guest does not).
                _ = sleep_until(unanswered), if probing.is_none() => {
                    unanswered = None;
                    self.trace("keys unanswered: asking the box");
                    probing = Some(Box::pin(async { tokio::time::timeout(tune.probe, remote.exec(&b, "true".to_string())).await.ok().flatten() }));
                }
                r = async { probing.as_mut().unwrap().await }, if probing.is_some() => {
                    probing = None;
                    if r.is_none() {
                        self.trace("the box did not answer an exec: not answering");
                        self.stuck = true;
                        self.title(&format!("⬡ {} · not answering (Ctrl-C twice leaves)", label(&self.b.name)));
                        self.stuck_note(true);
                    }
                }
                _ = ping.tick() => {
                    if ran_at.elapsed() > STALLED {
                        return self.resumed(ran_at);
                    }
                    let dead = if pong_seen { tune.dead } else { tune.dead_unproven };
                    if last_rx.elapsed() > dead {
                        self.trace(&format!("dead: nothing for {} ms", last_rx.elapsed().as_millis()));
                        return End::Dropped;
                    }
                    if !send(&mut ws, Message::Ping(Bytes::new()), self.tune.dead).await {
                        return End::Dropped;
                    }
                }
                _ = sleep_until(idle_at) => {
                    close(&mut ws).await;
                    return End::Done(Ok(0));
                }
            }
        }
    }

    async fn closed(&mut self, code: u16, reason: &str, reveal: &Reveal, tail: &[u8]) -> End {
        self.trace(&format!("closed {code} {reason}"));
        if self.ended {
            // The holder's end while the machine goes down (its idle timer, a
            // stop): its shells were stopped, the user did not exit. The window
            // waits over the sleeping box instead of closing (prod 2026-10-28:
            // an idle-stopped box closed its window with no word).
            if let Ok(nb) = self.remote.peek(&self.b).await {
                if nb.state.is_falling_asleep() || matches!(nb.state, BoxState::Stopped | BoxState::Archived | BoxState::Paused) {
                    self.ended = false;
                    self.went_down = true;
                    return End::Dropped;
                }
            }
            return End::Done(self.shell_ended());
        }
        match code {
            1000 => {
                if !reveal.is_open() {
                    // The shell exited before the session started (no dev, an old ptxp): show why.
                    return End::Done(Err(CliError::new(format!("the shell on {} exited before the session started", label(&self.b.name)))
                        .hint(format!("{}, then {}", cmd("up", &self.b.name), cmd("doctor", &self.b.name)))
                        .into()));
                }
                let said = |w: &[u8]| crate::reveal::find(tail, w).is_some();
                if said(b"[exited]") || said(b"[detached") || said(b"[server exited]") || said(b"[terminated]") {
                    return End::Done(self.shell_ended());
                }
                // 1000 without the holder's end: the API lost the box, the
                // machine is going down (a stop, a restart, a resize: its
                // shells are stopped, they did not exit), or the shell really
                // ended. One exec and the box's state tell.
                let has = self.remote.exec(&self.b, has_session_script(self.session)).await;
                if has.as_deref().map(str::trim) == Some("yes") {
                    return End::Dropped;
                }
                match self.remote.peek(&self.b).await {
                    Ok(nb) if nb.state.is_dead() => End::Done(self.shell_ended()),
                    // Running, and it says the session is gone: it ended.
                    Ok(nb) if nb.is_running() && has.is_some() => End::Done(self.shell_ended()),
                    // Running, but it could not be asked: come back and see.
                    Ok(nb) if nb.is_running() => End::Dropped,
                    // Going down or down: wait for it (never woken by this window).
                    Ok(_) => {
                        self.went_down = true;
                        End::Dropped
                    }
                    Err(_) if has.is_none() => End::Dropped,
                    Err(_) => End::Done(self.shell_ended()),
                }
            }
            // Policy (forbidden, no terminal for this runtime): retrying will not help.
            1008 => End::Done(Err(CliError::new(format!("{} refused the terminal: {reason}", label(&self.b.name))).into())),
            _ => End::Dropped,
        }
    }
}

/// Refusals a retry cannot fix.
fn fatal(e: &ApiError, b: &DevBox) -> Option<anyhow::Error> {
    match e.status()? {
        401 => Some(CliError::new("not signed in").hint("ptxp login").into()),
        403 => Some(CliError::new(format!("this key may not open a terminal on {}: {e}", b.name)).hint("ptxp login").into()),
        _ => None,
    }
}

/// Send, or give up on a connection that cannot take it (a dead TCP
/// connection holds a large write for minutes: the dead check, Ctrl-C and
/// SIGHUP must keep running).
async fn send(ws: &mut Ws, m: Message, dead: Duration) -> bool {
    matches!(tokio::time::timeout(dead, ws.send(m)).await, Ok(Ok(())))
}

/// A close frame, never waiting long on a dead connection.
async fn close(ws: &mut Ws) {
    let _ = tokio::time::timeout(Duration::from_millis(300), ws.close(None)).await;
}

/// The next wake of this computer, or never.
async fn woke(w: &mut Option<tokio::sync::watch::Receiver<u64>>) {
    match w {
        Some(w) => ptxp_api::wake::next(w).await,
        None => std::future::pending().await,
    }
}

async fn sleep_until(at: Option<tokio::time::Instant>) {
    match at {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending().await,
    }
}

#[cfg(test)]
mod live;
#[cfg(test)]
mod tests;
