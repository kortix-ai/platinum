//! One attached window: the loop between this terminal and the box's PTY.
//!
//! One task selects over the socket, keystrokes, signals and timers, so a
//! keystroke is one binary frame the moment it is read and output goes
//! straight to fd 1. The platform side ([`Remote`]) and the terminal side
//! ([`Term`]) are traits and channels so the tests drive a real WebSocket.
//!
//! Lessons kept from attach.ts: close 1000 is the shell exiting; a cached box
//! that never connected is looked up once and woken; any other drop comes back
//! to the same session (300 ms × n, cap 5 s, 30 tries), waking a box that went
//! to sleep; SIGHUP ends the session unless `--keep`.

use crate::reveal::Reveal;
use crate::{has_session_script, init_line_via, kill_script, raw, resize_script, AttachOpts, MAX_RECONNECTS, RESIZE_DEBOUNCE_MS};
use futures_util::{SinkExt, StreamExt};
use ptxp_api::boxes::DevBox;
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
    /// The last [`Remote::connect`] went over the link (its shell is dev's already).
    fn via_link(&self) -> bool {
        false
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
        Ok(Term { input, events, out: Box::new(Stdout), size: Box::new(raw::size), tty, guard, stop })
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
                // SAFETY: one valid pollfd.
                let r = unsafe { libc::poll(&mut p, 1, 200) };
                if r == 0 || (r < 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR)) {
                    continue;
                }
                // SAFETY: buf is valid for its length.
                let n = unsafe { libc::read(0, buf.as_mut_ptr().cast(), buf.len()) };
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
    /// Piped stdin: after the last output, how long until the session is done.
    pub idle: Duration,
    /// SIGHUP: how long the kill-session exec may take.
    pub kill: Duration,
}

impl Default for Tuning {
    fn default() -> Tuning {
        Tuning {
            reveal: crate::REVEAL_TIMEOUT,
            backoff: Duration::from_millis(300),
            backoff_cap: Duration::from_secs(5),
            debounce: Duration::from_millis(RESIZE_DEBOUNCE_MS),
            ping: Duration::from_secs(5),
            dead: Duration::from_secs(15),
            dead_unproven: Duration::from_secs(80),
            idle: Duration::from_millis(2500),
            kill: Duration::from_secs(5),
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
    /// The marker: tmux is starting, output and keys flow.
    pub ready_ms: Option<u64>,
    /// The first output after the marker (tmux drawing).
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

pub(crate) async fn run<R: Remote>(remote: &R, b: DevBox, session: &str, opts: &AttachOpts, term: Term, tune: Tuning) -> anyhow::Result<i32> {
    let (r, times) = run_timed(remote, b, session, opts, term, tune).await;
    if let Ok(mut l) = LAST.lock() {
        *l = Some(times);
    }
    r
}

pub(crate) async fn run_timed<R: Remote>(
    remote: &R,
    b: DevBox,
    session: &str,
    opts: &AttachOpts,
    term: Term,
    tune: Tuning,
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
        stdin_ended: false,
        slow_at: Some(tokio::time::Instant::from_std(t0) + SLOW),
        slow_shown: false,
        echo_at: None,
    };
    let r = s.run().await;
    // Raw mode off before the caller prints anything (the error, the shell).
    drop(s.term.guard.take());
    (r, s.times)
}

/// A new window that is still blank after this says what it is waiting for.
const SLOW: Duration = Duration::from_secs(1);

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
    /// Piped stdin ended (Ctrl-D sent or held).
    stdin_ended: bool,
    /// When to say "connecting to <box>…", until the first connection is ready.
    slow_at: Option<tokio::time::Instant>,
    slow_shown: bool,
    /// The keystroke whose echo is awaited (one at a time: typing faster
    /// than the round trip samples every other key).
    echo_at: Option<Instant>,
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

    fn note(&mut self, s: &str) {
        let line = format!("\r\n{}\r\n", self.remote.dim(s));
        self.term.out.write(line.as_bytes());
    }

    fn slow(&mut self) {
        self.slow_note(&format!("connecting to {}…", self.b.name));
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
        CliError::new(format!("lost {}; your session is still there", self.b.name))
            .hint(format!("ptxp attach {} --tab {}", self.b.name, self.session))
            .into()
    }

    async fn run(&mut self) -> anyhow::Result<i32> {
        let remote = self.remote;
        let mut ever_open = false;
        let mut ever_ready = false;
        let mut looked_up = false;
        let mut attempt: u32 = 0;
        loop {
            if attempt > 0 {
                // Before any connection: the hook's window falls back to the local shell soon.
                let max = if ever_open { MAX_RECONNECTS } else if self.opts.from_hook { 1 } else { 3 };
                if attempt > max {
                    return Err(if ever_ready { self.lost() } else { self.unreachable() });
                }
                if ever_ready {
                    self.note(&format!("… reconnecting to {} ({attempt})", self.b.name));
                }
                let wait = (self.tune.backoff * attempt).min(self.tune.backoff_cap);
                guard!(self, tokio::time::sleep(wait), ever_ready);
                // A box that went to sleep meanwhile is woken first.
                self.times.lookups += 1;
                let b = self.b.clone();
                if let Ok(nb) = guard!(self, remote.lookup(&b), ever_ready) {
                    self.b = nb;
                }
            }
            let size = (self.term.size)();
            let b = self.b.clone();
            let ws = match guard!(self, remote.connect(&b), ever_ready) {
                Ok(ws) => ws,
                Err(e) => {
                    if let Some(fatal) = fatal(&e, &self.b) {
                        return Err(fatal);
                    }
                    // Never connected (a cached box that stopped, moved or is gone): look it up once.
                    if !ever_open && !looked_up {
                        looked_up = true;
                        if e.status() == Some(409) {
                            self.slow_note(&format!("waking {}…", self.b.name));
                        }
                        self.times.lookups += 1;
                        match guard!(self, remote.lookup(&b), ever_ready) {
                            Ok(nb) => {
                                self.b = nb;
                                remote.remember(&self.b);
                                continue;
                            }
                            Err(le) => {
                                if le.downcast_ref::<ApiError>().is_some_and(|a| a.is_not_found()) {
                                    remote.forget(&self.b);
                                    return Err(CliError::new(format!("box {} is gone", self.b.name)).hint("ptxp status").into());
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
            }
            match self.connected(ws, size, &mut ever_ready, &mut attempt).await {
                End::Done(r) => return r,
                End::Dropped => attempt += 1,
            }
        }
    }

    fn unreachable(&self) -> anyhow::Error {
        CliError::new(format!("cannot reach {}", self.b.name)).hint(format!("ptxp doctor {}", self.b.name)).into()
    }

    /// Ctrl-C before the box ever answered: give up (the hook stays local).
    /// During a reconnect: give up, the session stays.
    fn give_up(&mut self, ever_ready: bool) -> anyhow::Result<i32> {
        if ever_ready {
            Err(self.lost())
        } else {
            Ok(130)
        }
    }

    /// Keystrokes and signals while nothing is connected. Some(result) ends the session.
    fn idle_input(&mut self, i: Option<Input>, ever_ready: bool) -> Option<anyhow::Result<i32>> {
        match i {
            Some(Input::Data(d)) => {
                if self.term.tty && d.contains(&CTRL_C) {
                    return Some(self.give_up(ever_ready));
                }
                if self.held.len() + d.len() <= HOLD_INPUT_MAX {
                    self.held.extend_from_slice(&d);
                }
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
            }
        }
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
        if ws.send(Message::Text(init_line_via(self.session, size.0, size.1, link).into())).await.is_err() {
            return End::Dropped;
        }
        let mut reveal = Reveal::new();
        let reveal_at = tokio::time::sleep(tune.reveal);
        tokio::pin!(reveal_at);
        let mut drawn = false;
        let mut first = true;
        // The size the box has, and the size this window wants.
        let mut applied = size;
        let mut want = size;
        let mut resize_at: Option<tokio::time::Instant> = None;
        let mut resizing: Option<BoxFut<'_, Option<String>>> = None;
        let mut ping = tokio::time::interval_at(tokio::time::Instant::now() + tune.ping, tune.ping);
        let mut last_rx = Instant::now();
        let mut pong_seen = false;
        let mut idle_at = self.stdin_ended.then(|| tokio::time::Instant::now() + tune.idle);
        // tmux's last words: `[exited]`, `[detached (from session …)]`, `[server exited]`.
        let mut tail: Vec<u8> = Vec::new();

        macro_rules! ready {
            ($self:ident) => {{
                *ever_ready = true;
                *attempt = 0;
                $self.slow_at = None;
                $self.times.ready_ms.get_or_insert($self.ms());
                if !$self.held.is_empty() {
                    let keys = Bytes::from(std::mem::take(&mut $self.held));
                    if ws.send(Message::Binary(keys)).await.is_err() {
                        return End::Dropped;
                    }
                }
                // A resize while tmux was starting (the first one rides on the first output).
                want = ($self.term.size)();
                if want != applied {
                    resize_at = Some(tokio::time::Instant::now());
                }
            }};
        }

        loop {
            tokio::select! {
                m = ws.next() => {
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
                    if let Some(o) = shown {
                        if !o.is_empty() {
                            if !drawn {
                                drawn = true;
                                self.times.drawn_ms.get_or_insert(self.ms());
                                if std::mem::take(&mut self.slow_shown) {
                                    self.term.out.write(b"\r\x1b[K");
                                }
                            }
                            self.term.out.write(&o);
                            tail.extend_from_slice(&o);
                            if tail.len() > 512 {
                                tail.drain(..tail.len() - 256);
                            }
                        }
                    }
                }
                i = self.term.input.recv(), if !self.stdin_ended => match i {
                    Some(Input::Data(d)) => {
                        if reveal.is_open() {
                            let key = d.len() <= ECHO_KEY_MAX;
                            if ws.send(Message::Binary(d)).await.is_err() {
                                return End::Dropped;
                            }
                            if key && self.echo_at.is_none() {
                                self.echo_at = Some(Instant::now());
                            }
                        } else if self.held.len() + d.len() <= HOLD_INPUT_MAX {
                            self.held.extend_from_slice(&d);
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
                            let _ = ws.send(Message::Binary(eot)).await;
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
                _ = &mut reveal_at, if !reveal.is_open() => {
                    let o = reveal.flush();
                    ready!(self);
                    if !o.is_empty() {
                        self.term.out.write(&o);
                    }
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
                _ = ping.tick() => {
                    let dead = if pong_seen { tune.dead } else { tune.dead_unproven };
                    if last_rx.elapsed() > dead {
                        return End::Dropped;
                    }
                    if ws.send(Message::Ping(Bytes::new())).await.is_err() {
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
        match code {
            1000 => {
                if !reveal.is_open() {
                    // The shell exited before tmux started (no dev, no tmux): show why.
                    return End::Done(Err(CliError::new(format!("the shell on {} exited before tmux started", self.b.name))
                        .hint(format!("ptxp doctor {}", self.b.name))
                        .into()));
                }
                let said = |w: &[u8]| crate::reveal::find(tail, w).is_some();
                if said(b"[exited]") || said(b"[detached") || said(b"[server exited]") || said(b"[terminated]") {
                    return End::Done(Ok(0));
                }
                // 1000 without tmux's last words: the API lost the box, or the
                // shell really ended. One exec tells.
                match self.remote.exec(&self.b, has_session_script(self.session)).await {
                    Some(o) if o.trim() == "yes" => End::Dropped,
                    _ => End::Done(Ok(0)),
                }
            }
            // Policy (forbidden, no terminal for this runtime): retrying will not help.
            1008 => End::Done(Err(CliError::new(format!("{} refused the terminal: {reason}", self.b.name)).into())),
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

/// A close frame, never waiting long on a dead connection.
async fn close(ws: &mut Ws) {
    let _ = tokio::time::timeout(Duration::from_millis(300), ws.close(None)).await;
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
