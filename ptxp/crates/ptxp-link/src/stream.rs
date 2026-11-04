//! Streams a box opens to this computer over `/link`: `ptxp local exec`
//! (stdin in, stdout and stderr out as they come, signals, a terminal with
//! `-t`) and `ptxp local port` (a TCP connection to this computer's
//! localhost).
//!
//! A stream starts as a request (`exec.stream`, `tcp.open`) whose id is the
//! stream's; its bytes then go as binary `/link` messages:
//! `MAGIC · kind u8 · stream u64 (BE) · payload`.
//!   box → computer   IN off·bytes   EOF off   SIG name   RESIZE cols·rows
//!                    ACK delivered  RESUME delivered       CLOSE reason
//!   computer → box   OUT off·bytes  ERR off·bytes  EXIT json  IACK consumed
//!                    GONE text
//! Offsets count each direction's bytes (stdout and stderr share one count).
//! Flow control: at most [`WINDOW`] bytes of a direction are unacknowledged;
//! the reader stops reading (the command's pipe fills, it blocks) until the
//! far side says it delivered them, so a huge output or a slow link never
//! grows memory. What is unacknowledged is kept, so a `/link` that drops
//! and comes back within [`GRACE`] resumes the stream where it stopped (the
//! box sends RESUME with what it delivered; each side sends again what the
//! other did not acknowledge, and drops what it already had).
//!
//! Who ends what: the command's exit is EXIT (after all its output); a box
//! client that goes away (killed, its terminal closed) is CLOSE, which hangs
//! up the command's process group (SIGHUP, then SIGKILL); a link gone for
//! longer than [`GRACE`] fails the box's caller with one line, and the
//! computer stops a command no box resumed ([`ORPHAN_MAX`], or
//! [`RESUME_WAIT`] after a new link came up without asking for it).
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{mpsc, Notify};
use tokio_tungstenite::tungstenite::Message;

pub const MAGIC: &[u8; 4] = b"\0pts";

pub const IN: u8 = 1;
pub const EOF: u8 = 2;
pub const SIG: u8 = 3;
pub const RESIZE: u8 = 4;
pub const ACK: u8 = 5;
pub const RESUME: u8 = 6;
pub const CLOSE: u8 = 7;
pub const OUT: u8 = 16;
pub const ERR: u8 = 17;
pub const EXIT: u8 = 18;
pub const IACK: u8 = 19;
pub const GONE: u8 = 20;

/// Unacknowledged bytes per stream and direction: 1 MiB covers 20 MB/s at
/// 50 ms, and a slow link's heartbeats never wait behind more than this.
pub const WINDOW: u64 = 1 << 20;
/// The largest data frame.
pub const CHUNK: usize = 64 << 10;
/// How long the box waits for a dropped link to come back before the
/// caller fails (the command keeps running here meanwhile).
pub const GRACE: Duration = Duration::from_secs(60);
/// A command whose link is gone this long (wall clock: a sleep counts) is stopped here.
pub const ORPHAN_MAX: Duration = Duration::from_secs(120);
/// A new link that has not resumed a command within this is not going to.
pub const RESUME_WAIT: Duration = Duration::from_secs(20);

/// `d`, or a test's shorter `PT_LINK_STREAM_GRACE_MS` scaled the same way
/// ([`GRACE`] is the unit).
pub fn scaled(d: Duration) -> Duration {
    static MS: std::sync::OnceLock<Option<u64>> = std::sync::OnceLock::new();
    match MS.get_or_init(|| std::env::var("PT_LINK_STREAM_GRACE_MS").ok().and_then(|v| v.parse().ok())) {
        Some(ms) => d.mul_f64(*ms as f64 / GRACE.as_millis() as f64),
        None => d,
    }
}
/// How long a hung-up command may take before SIGKILL.
const HANGUP_GRACE: Duration = Duration::from_secs(3);

pub fn frame(kind: u8, id: u64, payload: &[u8]) -> Vec<u8> {
    let mut b = Vec::with_capacity(13 + payload.len());
    b.extend_from_slice(MAGIC);
    b.push(kind);
    b.extend_from_slice(&id.to_be_bytes());
    b.extend_from_slice(payload);
    b
}

pub fn msg(kind: u8, id: u64, payload: &[u8]) -> Message {
    Message::Binary(frame(kind, id, payload).into())
}

pub fn parse(b: &[u8]) -> Option<(u8, u64, &[u8])> {
    if b.len() < 13 || &b[..4] != MAGIC {
        return None;
    }
    Some((b[4], u64::from_be_bytes(b[5..13].try_into().ok()?), &b[13..]))
}

pub fn with_off(off: u64, bytes: &[u8]) -> Vec<u8> {
    let mut v = Vec::with_capacity(8 + bytes.len());
    v.extend_from_slice(&off.to_be_bytes());
    v.extend_from_slice(bytes);
    v
}

pub fn split_off(p: &[u8]) -> Option<(u64, &[u8])> {
    (p.len() >= 8).then(|| (u64::from_be_bytes(p[..8].try_into().unwrap()), &p[8..]))
}

pub fn u64_of(p: &[u8]) -> u64 {
    split_off(p).map_or(0, |x| x.0)
}

/// A stream id from the box: random, top bit set, so it never meets a
/// request id (a counter) nor a stream of an agent that restarted.
pub fn new_id() -> u64 {
    let h = ptxp_api::util::rand_hex(8);
    u64::from_str_radix(&h, 16).unwrap_or(1) | (1 << 63)
}

/// A signal by the name the box sends, as this computer numbers it.
pub fn signal(name: &str) -> Option<i32> {
    Some(match name.trim_start_matches("SIG") {
        "INT" => libc::SIGINT,
        "TERM" => libc::SIGTERM,
        "HUP" => libc::SIGHUP,
        "QUIT" => libc::SIGQUIT,
        "KILL" => libc::SIGKILL,
        "USR1" => libc::SIGUSR1,
        "USR2" => libc::SIGUSR2,
        "WINCH" => libc::SIGWINCH,
        "TSTP" => libc::SIGTSTP,
        "CONT" => libc::SIGCONT,
        "ALRM" => libc::SIGALRM,
        _ => return None,
    })
}

/// The name of signal `n` (what an exit by signal says).
pub fn signal_name(n: i32) -> String {
    for name in ["INT", "TERM", "HUP", "QUIT", "KILL", "USR1", "USR2", "WINCH", "TSTP", "CONT", "ALRM"] {
        if signal(name) == Some(n) {
            return format!("SIG{name}");
        }
    }
    match n {
        libc::SIGSEGV => "SIGSEGV".into(),
        libc::SIGABRT => "SIGABRT".into(),
        libc::SIGPIPE => "SIGPIPE".into(),
        _ => format!("signal {n}"),
    }
}

// ── this computer's side ─────────────────────────────────────────────────────

enum Input {
    Data(u64, Vec<u8>),
    Eof,
}

#[derive(Default)]
struct PState {
    /// The `/link` it goes out on; None while the link is down.
    link: Option<mpsc::UnboundedSender<Message>>,
    sent: u64,
    acked: u64,
    unacked: VecDeque<(u8, u64, Vec<u8>)>,
    /// The EXIT payload once the command ended (sent again on a resume).
    exit: Option<Vec<u8>>,
    stdin_got: u64,
    orphaned: Option<SystemTime>,
}

/// One running command (or TCP connection) a box opened here.
struct Proc {
    id: u64,
    tcp: bool,
    st: Mutex<PState>,
    room: Notify,
    input: mpsc::UnboundedSender<Input>,
    /// The process group to signal (a command), the PTY to resize.
    pgid: Option<i32>,
    pty: Option<Arc<Pty>>,
    alive: Arc<AtomicBool>,
    tasks: Mutex<Vec<tokio::task::AbortHandle>>,
}

impl Proc {
    fn send(&self, st: &PState, m: Message) {
        if let Some(l) = &st.link {
            let _ = l.send(m);
        }
    }

    fn emit(&self, kind: u8, bytes: &[u8]) {
        let mut st = self.st.lock().unwrap();
        // After the exit, a background process's output is read and dropped.
        if st.exit.is_some() {
            return;
        }
        let off = st.sent;
        st.sent += bytes.len() as u64;
        st.unacked.push_back((kind, off, bytes.to_vec()));
        self.send(&st, msg(kind, self.id, &with_off(off, bytes)));
    }

    async fn room(&self) {
        loop {
            let n = self.room.notified();
            {
                let st = self.st.lock().unwrap();
                // A full read still fits: never over WINDOW unacknowledged.
                if st.sent - st.acked + CHUNK as u64 <= WINDOW || st.exit.is_some() {
                    return;
                }
            }
            n.await;
        }
    }

    fn ack(&self, delivered: u64) {
        let mut st = self.st.lock().unwrap();
        st.acked = delivered.min(st.sent).max(st.acked);
        let acked = st.acked;
        while st.unacked.front().is_some_and(|(_, off, b)| off + b.len() as u64 <= acked) {
            st.unacked.pop_front();
        }
        drop(st);
        self.room.notify_waiters();
    }

    fn exit(&self, v: Value) {
        let p = v.to_string().into_bytes();
        let mut st = self.st.lock().unwrap();
        st.exit = Some(p.clone());
        self.send(&st, msg(EXIT, self.id, &p));
        drop(st);
        self.room.notify_waiters();
    }

    /// The box is back on `link` having delivered `delivered`: what it
    /// lacks goes again, then what this side consumed of its input.
    fn resume(&self, delivered: u64, link: mpsc::UnboundedSender<Message>) {
        self.ack(delivered);
        let mut st = self.st.lock().unwrap();
        st.link = Some(link);
        st.orphaned = None;
        for (kind, off, b) in &st.unacked {
            let skip = delivered.saturating_sub(*off).min(b.len() as u64) as usize;
            if skip < b.len() {
                self.send(&st, msg(*kind, self.id, &with_off(off + skip as u64, &b[skip..])));
            }
        }
        if let Some(e) = &st.exit {
            self.send(&st, msg(EXIT, self.id, e));
        }
        self.send(&st, msg(IACK, self.id, &st.stdin_got.to_be_bytes()));
    }

    fn signal(&self, sig: i32) {
        if let Some(g) = self.pgid {
            // SAFETY: a signal to the process group this computer started for the box.
            unsafe { libc::killpg(g, sig) };
        }
    }

    /// Stop it: a TCP connection closes; a command still running is hung
    /// up (its whole process group, as closing a terminal does), then
    /// killed if it outlives [`HANGUP_GRACE`].
    fn stop(&self) {
        if self.pgid.is_some() && self.alive.load(Ordering::Relaxed) {
            self.signal(libc::SIGHUP);
            self.signal(libc::SIGCONT);
            let (g, alive) = (self.pgid, self.alive.clone());
            tokio::spawn(async move {
                tokio::time::sleep(HANGUP_GRACE).await;
                if alive.load(Ordering::Relaxed) {
                    if let Some(g) = g {
                        // SAFETY: as in Proc::signal.
                        unsafe { libc::killpg(g, libc::SIGKILL) };
                    }
                }
            });
        }
        for t in self.tasks.lock().unwrap().drain(..) {
            t.abort();
        }
    }
}

/// Every stream boxes opened on this computer's link to one box.
#[derive(Default)]
pub struct Procs {
    map: Mutex<HashMap<u64, Arc<Proc>>>,
    link_up_at: Mutex<Option<SystemTime>>,
    reaper: std::sync::OnceLock<()>,
}

/// What a box may ask for, decided by the daemon (policy, ports).
pub struct StartCtx<'a> {
    pub policy: &'a super::LinkPolicy,
    pub home: &'a std::path::Path,
    /// This computer's ports that are the box's own (forwarded here): never dialled back.
    pub own_ports: Vec<(u16, u16)>,
    pub label: &'a str,
    pub notify: bool,
}

impl Procs {
    pub fn len(&self) -> usize {
        self.map.lock().unwrap().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// The most output any stream has unacknowledged (tests: never over [`WINDOW`]).
    pub fn unacked_max(&self) -> usize {
        self.map.lock().unwrap().values().map(|p| {
            let st = p.st.lock().unwrap();
            (st.sent - st.acked) as usize
        }).max().unwrap_or(0)
    }

    fn get(&self, id: u64) -> Option<Arc<Proc>> {
        self.map.lock().unwrap().get(&id).cloned()
    }

    fn remove(&self, id: u64) -> Option<Arc<Proc>> {
        self.map.lock().unwrap().remove(&id)
    }

    /// The `/link` came up: commands not resumed within [`RESUME_WAIT`] stop.
    pub fn link_up(&self) {
        *self.link_up_at.lock().unwrap() = Some(SystemTime::now());
    }

    /// The `/link` dropped: TCP connections close, commands wait for a resume.
    pub fn link_down(&self) {
        let now = SystemTime::now();
        let all: Vec<Arc<Proc>> = self.map.lock().unwrap().values().cloned().collect();
        for p in all {
            if p.tcp {
                self.remove(p.id);
                p.stop();
                continue;
            }
            let mut st = p.st.lock().unwrap();
            st.link = None;
            st.orphaned.get_or_insert(now);
        }
    }

    /// This link stops (or re-execs as a new build): every command a box
    /// runs here is hung up, as closing its terminal would (the box's caller
    /// is told the command was lost when it asks to resume).
    pub fn stop_all(&self, why: &str) {
        let all: Vec<Arc<Proc>> = self.map.lock().unwrap().drain().map(|(_, p)| p).collect();
        if !all.is_empty() {
            super::daemon::log(&format!("hanging up {} command(s) boxes ran here: {why}", all.iter().filter(|p| !p.tcp).count()));
        }
        for p in all {
            // The box's caller hears it now, not after its wait for the link.
            {
                let st = p.st.lock().unwrap();
                if !p.tcp && st.exit.is_none() {
                    p.send(&st, msg(GONE, p.id, format!("{why}: the command was stopped there · run it again once `ptxp local status` says connected").as_bytes()));
                }
            }
            p.stop();
        }
    }

    fn reap(&self) {
        let now = SystemTime::now();
        let up = *self.link_up_at.lock().unwrap();
        let since = |t: SystemTime| now.duration_since(t).unwrap_or_default();
        let dead: Vec<Arc<Proc>> = {
            let map = self.map.lock().unwrap();
            map.values()
                .filter(|p| {
                    let st = p.st.lock().unwrap();
                    let Some(o) = st.orphaned else { return false };
                    since(o) > scaled(ORPHAN_MAX) || up.is_some_and(|u| u > o && since(u) > scaled(RESUME_WAIT))
                })
                .cloned()
                .collect()
        };
        for p in dead {
            super::daemon::log(&format!("stopped a box's command here: its box did not come back for it ({})", if p.st.lock().unwrap().exit.is_some() { "it had ended" } else { "it was still running" }));
            self.remove(p.id);
            p.stop();
        }
    }

    fn ensure_reaper(self: &Arc<Self>) {
        self.reaper.get_or_init(|| {
            let me = Arc::downgrade(self);
            tokio::spawn(async move {
                loop {
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    let Some(p) = me.upgrade() else { return };
                    p.reap();
                }
            });
        });
    }

    /// A stream frame from the box on `link`.
    pub fn on_frame(&self, b: &[u8], link: &mpsc::UnboundedSender<Message>) {
        let Some((kind, id, p)) = parse(b) else { return };
        if kind == RESUME {
            match self.get(id) {
                Some(pr) => pr.resume(u64_of(p), link.clone()),
                None => {
                    let _ = link.send(msg(GONE, id, b"your computer no longer had the command (its link restarted, or it waited too long for the box): it was stopped there"));
                }
            }
            return;
        }
        let Some(pr) = self.get(id) else { return };
        match kind {
            IN => {
                if let Some((off, bytes)) = split_off(p) {
                    let _ = pr.input.send(Input::Data(off, bytes.to_vec()));
                }
            }
            EOF => {
                let _ = pr.input.send(Input::Eof);
            }
            SIG => {
                if let Some(s) = signal(&String::from_utf8_lossy(p)) {
                    pr.signal(s);
                }
            }
            RESIZE if p.len() >= 4 => {
                if let Some(t) = &pr.pty {
                    t.resize(u16::from_be_bytes([p[0], p[1]]), u16::from_be_bytes([p[2], p[3]]));
                }
            }
            ACK => pr.ack(u64_of(p)),
            CLOSE => {
                self.remove(id);
                // After EXIT a close only frees it; before, the box's caller went away.
                if pr.st.lock().unwrap().exit.is_none() {
                    pr.stop();
                } else {
                    for t in pr.tasks.lock().unwrap().drain(..) {
                        t.abort();
                    }
                }
            }
            _ => {}
        }
    }

    /// `exec.stream` or `tcp.open` with stream id `id`: started, its frames on `link`.
    pub async fn start(self: &Arc<Self>, op: super::Op, id: u64, args: &Value, cx: StartCtx<'_>, link: mpsc::UnboundedSender<Message>) -> Result<Value, String> {
        self.ensure_reaper();
        if self.get(id).is_some() {
            return Err("that stream is already open".into());
        }
        match op {
            super::Op::TcpOpen => self.start_tcp(id, args, cx, link).await,
            _ => self.start_exec(id, args, cx, link).await,
        }
    }

    fn register(&self, p: Arc<Proc>) {
        self.map.lock().unwrap().insert(p.id, p);
    }

    async fn start_tcp(self: &Arc<Self>, id: u64, args: &Value, cx: StartCtx<'_>, link: mpsc::UnboundedSender<Message>) -> Result<Value, String> {
        if !cx.policy.localhost {
            return Err("reaching this computer's localhost is not allowed: the user turned it off (ptxp link --allow-localhost there turns it back on)".into());
        }
        let port = args.get("port").and_then(Value::as_u64).and_then(|p| u16::try_from(p).ok()).filter(|p| *p != 0).ok_or("port=1..65535")?;
        if let Some((b, _)) = cx.own_ports.iter().find(|(_, l)| *l == port) {
            return Err(format!("localhost:{port} on your computer is this machine's own port {b} (ptxp forwards it there): use localhost:{b} here"));
        }
        let tcp = connect_local(port).await.ok_or_else(|| format!("nothing listens on localhost:{port} on your computer"))?;
        localhost_seen(cx.label, port, cx.notify);
        let _ = tcp.set_nodelay(true);
        let (mut r, mut w) = tcp.into_split();
        let (itx, mut irx) = mpsc::unbounded_channel();
        let p = Arc::new(Proc {
            id,
            tcp: true,
            st: Mutex::new(PState { link: Some(link), ..PState::default() }),
            room: Notify::new(),
            input: itx,
            pgid: None,
            pty: None,
            alive: Arc::new(AtomicBool::new(false)),
            tasks: Mutex::default(),
        });
        self.register(p.clone());
        let p1 = p.clone();
        let reader = tokio::spawn(async move {
            let mut buf = vec![0u8; CHUNK];
            loop {
                p1.room().await;
                match r.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => p1.emit(OUT, &buf[..n]),
                }
            }
            p1.exit(json!({ "code": 0 }));
        });
        let p2 = p.clone();
        let writer = tokio::spawn(async move {
            while let Some(i) = irx.recv().await {
                match i {
                    Input::Data(off, b) => {
                        let Some(b) = p2.take_input(off, &b) else { continue };
                        if w.write_all(b).await.is_err() {
                            break;
                        }
                        p2.consumed(b.len());
                    }
                    Input::Eof => {
                        let _ = w.shutdown().await;
                    }
                }
            }
        });
        p.tasks.lock().unwrap().extend([reader.abort_handle(), writer.abort_handle()]);
        Ok(json!({ "stream": id }))
    }

    async fn start_exec(self: &Arc<Self>, id: u64, a: &Value, cx: StartCtx<'_>, link: mpsc::UnboundedSender<Message>) -> Result<Value, String> {
        let cwd = super::answer::exec_cwd(cx.policy, a, cx.home)?;
        let cmd_s = a.get("cmd").and_then(Value::as_str).unwrap_or("");
        let shell = super::answer::login_shell();
        let path = super::shell::interactive_path(&shell, cx.home).await;
        let mut cmd = super::shell::command(&shell, cmd_s, path.as_deref());
        cmd.current_dir(&cwd);
        let tty = a.get("tty").and_then(Value::as_bool).unwrap_or(false);
        let (itx, irx) = mpsc::unbounded_channel();
        let alive = Arc::new(AtomicBool::new(true));
        let dim = |k: &str, d: u16| a.get(k).and_then(Value::as_u64).and_then(|v| u16::try_from(v).ok()).filter(|v| (1..=1000).contains(v)).unwrap_or(d);
        if tty {
            if let Some(t) = a.get("term").and_then(Value::as_str).filter(|t| !t.is_empty() && t.len() < 64) {
                cmd.env("TERM", t);
            } else {
                cmd.env("TERM", "xterm-256color");
            }
            let (pty, child) = Pty::spawn(cmd, dim("cols", 80), dim("rows", 24)).map_err(|e| format!("exec: {e}"))?;
            let pty = Arc::new(pty);
            let pid = child.id().map(|p| p as i32);
            let p = Arc::new(Proc {
                id,
                tcp: false,
                st: Mutex::new(PState { link: Some(link), ..PState::default() }),
                room: Notify::new(),
                input: itx,
                pgid: pid,
                pty: Some(pty.clone()),
                alive: alive.clone(),
                tasks: Mutex::default(),
            });
            self.register(p.clone());
            self.run_tty(p, pty, child, irx, alive);
        } else {
            cmd.stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
            {
                use std::os::unix::process::CommandExt as _;
                cmd.process_group(0);
            }
            let mut child = tokio::process::Command::from(cmd).spawn().map_err(|e| format!("exec: {e}"))?;
            let pid = child.id().map(|p| p as i32);
            let (stdin, stdout, stderr) = (child.stdin.take(), child.stdout.take(), child.stderr.take());
            let p = Arc::new(Proc {
                id,
                tcp: false,
                st: Mutex::new(PState { link: Some(link), ..PState::default() }),
                room: Notify::new(),
                input: itx,
                pgid: pid,
                pty: None,
                alive: alive.clone(),
                tasks: Mutex::default(),
            });
            self.register(p.clone());
            self.run_pipes(p, child, stdin, stdout, stderr, irx, alive);
        }
        Ok(json!({ "stream": id, "tty": tty, "path": path.is_some() }))
    }

    #[allow(clippy::too_many_arguments)]
    fn run_pipes(
        &self,
        p: Arc<Proc>,
        mut child: tokio::process::Child,
        stdin: Option<tokio::process::ChildStdin>,
        stdout: Option<tokio::process::ChildStdout>,
        stderr: Option<tokio::process::ChildStderr>,
        mut irx: mpsc::UnboundedReceiver<Input>,
        alive: Arc<AtomicBool>,
    ) {
        let p2 = p.clone();
        let writer = tokio::spawn(async move {
            let mut stdin = stdin;
            while let Some(i) = irx.recv().await {
                match i {
                    Input::Data(off, b) => {
                        let Some(b) = p2.take_input(off, &b) else { continue };
                        let n = b.len();
                        if let Some(w) = stdin.as_mut() {
                            if w.write_all(b).await.is_err() || w.flush().await.is_err() {
                                // The command closed its stdin: what follows is dropped, as a pipe drops it.
                                stdin = None;
                            }
                        }
                        p2.consumed(n);
                    }
                    Input::Eof => stdin = None,
                }
            }
        });
        let p3 = p.clone();
        let main = tokio::spawn(async move {
            let quiet = Arc::new(Notify::new());
            let pump = |kind: u8, r: Option<Box<dyn tokio::io::AsyncRead + Send + Unpin>>| {
                let (p, quiet) = (p3.clone(), quiet.clone());
                tokio::spawn(async move {
                    let Some(mut r) = r else { return };
                    let mut buf = vec![0u8; CHUNK];
                    loop {
                        p.room().await;
                        match r.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                p.emit(kind, &buf[..n]);
                                quiet.notify_waiters();
                            }
                        }
                    }
                })
            };
            let o = pump(OUT, stdout.map(|s| Box::new(s) as _));
            let e = pump(ERR, stderr.map(|s| Box::new(s) as _));
            let status = child.wait().await;
            alive.store(false, Ordering::Relaxed);
            // Everything the command wrote comes first. A process it left in
            // the background may hold the pipes open: once nothing more
            // arrives for a moment the exit goes out, and the pipes keep
            // being read (and dropped) so that process never blocks or
            // dies of SIGPIPE, as it would not in a terminal.
            let both = async move {
                let _ = o.await;
                let _ = e.await;
            };
            tokio::pin!(both);
            let cap = tokio::time::Instant::now() + Duration::from_secs(2);
            loop {
                let n = quiet.notified();
                tokio::select! {
                    _ = &mut both => break,
                    _ = n => {}
                    _ = tokio::time::sleep(Duration::from_millis(300)) => break,
                    _ = tokio::time::sleep_until(cap) => break,
                }
            }
            p3.exit(exit_json(status));
        });
        p.tasks.lock().unwrap().extend([writer.abort_handle(), main.abort_handle()]);
    }

    fn run_tty(&self, p: Arc<Proc>, pty: Arc<Pty>, mut child: tokio::process::Child, mut irx: mpsc::UnboundedReceiver<Input>, alive: Arc<AtomicBool>) {
        let (p2, t2) = (p.clone(), pty.clone());
        let writer = tokio::spawn(async move {
            while let Some(i) = irx.recv().await {
                match i {
                    Input::Data(off, b) => {
                        let Some(b) = p2.take_input(off, &b) else { continue };
                        if t2.write_all(b).await.is_err() {
                            break;
                        }
                        p2.consumed(b.len());
                    }
                    // A pipe into `-t` ended: the terminal's end-of-file character.
                    Input::Eof => {
                        let _ = t2.write_all(&[4]).await;
                    }
                }
            }
        });
        let p3 = p.clone();
        let main = tokio::spawn(async move {
            let reader = {
                let (p, t) = (p3.clone(), pty.clone());
                tokio::spawn(async move {
                    let mut buf = vec![0u8; CHUNK];
                    loop {
                        p.room().await;
                        match t.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => p.emit(OUT, &buf[..n]),
                        }
                    }
                })
            };
            let status = child.wait().await;
            alive.store(false, Ordering::Relaxed);
            // What it printed last is still in the PTY: read until the PTY
            // reports no slave (EIO) or a moment passes.
            let _ = tokio::time::timeout(Duration::from_millis(300), reader).await;
            p3.exit(exit_json(status));
        });
        p.tasks.lock().unwrap().extend([writer.abort_handle(), main.abort_handle()]);
    }
}

impl Proc {
    /// The new part of an input frame (a resend after a resume repeats bytes).
    fn take_input<'a>(&self, off: u64, b: &'a [u8]) -> Option<&'a [u8]> {
        let got = self.st.lock().unwrap().stdin_got;
        if off > got || off + b.len() as u64 <= got {
            return None;
        }
        Some(&b[(got - off) as usize..])
    }

    fn consumed(&self, n: usize) {
        let mut st = self.st.lock().unwrap();
        st.stdin_got += n as u64;
        let m = msg(IACK, self.id, &st.stdin_got.to_be_bytes());
        self.send(&st, m);
    }
}

fn exit_json(s: std::io::Result<std::process::ExitStatus>) -> Value {
    use std::os::unix::process::ExitStatusExt;
    match s {
        Ok(s) => match (s.code(), s.signal()) {
            (Some(c), _) => json!({ "code": c }),
            (None, Some(n)) => json!({ "code": 128 + n, "signal": signal_name(n) }),
            _ => json!({ "code": 1 }),
        },
        Err(e) => json!({ "code": 255, "error": format!("exec: {e}") }),
    }
}

/// localhost:`port` here: IPv4 loopback, then IPv6.
async fn connect_local(port: u16) -> Option<tokio::net::TcpStream> {
    for ip in [std::net::IpAddr::from([127, 0, 0, 1]), std::net::IpAddr::from(std::net::Ipv6Addr::LOCALHOST)] {
        if let Ok(Ok(s)) = tokio::time::timeout(Duration::from_secs(5), tokio::net::TcpStream::connect((ip, port))).await {
            return Some(s);
        }
    }
    None
}

/// A box reached this computer's localhost:`port`: one line in the link's
/// log per port at most every ten minutes, and the first time on this
/// computer a notification that says where and how to turn it off.
fn localhost_seen(label: &str, port: u16, notify: bool) {
    static SEEN: std::sync::OnceLock<Mutex<HashMap<u16, std::time::Instant>>> = std::sync::OnceLock::new();
    {
        let mut seen = SEEN.get_or_init(Mutex::default).lock().unwrap();
        if seen.get(&port).is_some_and(|t| t.elapsed() < Duration::from_secs(600)) {
            return;
        }
        seen.insert(port, std::time::Instant::now());
    }
    super::daemon::log(&format!("{label}: connected to localhost:{port} on this computer (ptxp local port)"));
    let marker = ptxp_api::paths::config_dir().join("link-localhost-noticed");
    if notify && !marker.exists() && std::fs::write(&marker, b"").is_ok() {
        super::answer::notify(&format!("Platinum · {label}"), &format!("a box connected to localhost:{port} on this computer. Every port is listed in the link log; ptxp link --deny-localhost turns it off."));
    }
}

// ── a PTY on this computer ───────────────────────────────────────────────────

/// A PTY master (the command runs on its slave, its own session).
pub struct Pty {
    master: tokio::io::unix::AsyncFd<std::os::fd::OwnedFd>,
}

impl Pty {
    pub fn spawn(mut cmd: std::process::Command, cols: u16, rows: u16) -> std::io::Result<(Pty, tokio::process::Child)> {
        use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
        use std::os::unix::process::CommandExt as _;
        let (mut m, mut s) = (-1, -1);
        // SAFETY: out-pointers to two ints; no name, termios or size.
        if unsafe { libc::openpty(&mut m, &mut s, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut()) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
        // SAFETY: fcntl on the two fds openpty just returned.
        unsafe {
            libc::fcntl(m, libc::F_SETFD, libc::FD_CLOEXEC);
            libc::fcntl(s, libc::F_SETFD, libc::FD_CLOEXEC);
        }
        // SAFETY: openpty just returned both fds, owned by nobody else.
        let (master, slave) = unsafe { (OwnedFd::from_raw_fd(m), OwnedFd::from_raw_fd(s)) };
        let ws = libc::winsize { ws_row: rows.max(1), ws_col: cols.max(1), ws_xpixel: 0, ws_ypixel: 0 };
        // SAFETY: a valid fd and winsize.
        unsafe { libc::ioctl(master.as_raw_fd(), libc::TIOCSWINSZ, &ws) };
        cmd.stdin(slave.try_clone()?).stdout(slave.try_clone()?).stderr(slave);
        // SAFETY: async-signal-safe calls only; stdio is the slave by now.
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() < 0 || libc::ioctl(0, libc::TIOCSCTTY as _, 0) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let child = tokio::process::Command::from(cmd).spawn()?;
        // SAFETY: fcntl on our own fd.
        unsafe {
            let fl = libc::fcntl(master.as_raw_fd(), libc::F_GETFL);
            libc::fcntl(master.as_raw_fd(), libc::F_SETFL, fl | libc::O_NONBLOCK);
        }
        // SAFETY: the OwnedFd lives inside the AsyncFd and is never swapped.
        let master = unsafe { tokio::io::unix::AsyncFd::register(master) }?;
        Ok((Pty { master }, child))
    }

    pub fn resize(&self, cols: u16, rows: u16) {
        use std::os::fd::AsRawFd;
        let ws = libc::winsize { ws_row: rows.max(1), ws_col: cols.max(1), ws_xpixel: 0, ws_ypixel: 0 };
        // SAFETY: a valid fd and winsize; the kernel tells the foreground group (SIGWINCH).
        unsafe { libc::ioctl(self.master.get_ref().as_raw_fd(), libc::TIOCSWINSZ, &ws) };
    }

    pub async fn read(&self, buf: &mut [u8]) -> std::io::Result<usize> {
        use std::os::fd::AsRawFd;
        loop {
            let mut g = self.master.readable().await?;
            // SAFETY: buf is valid for its length.
            match g.try_io(|fd| match unsafe { libc::read(fd.get_ref().as_raw_fd(), buf.as_mut_ptr().cast(), buf.len()) } {
                n if n >= 0 => Ok(n as usize),
                _ => Err(std::io::Error::last_os_error()),
            }) {
                Ok(r) => return r,
                Err(_would_block) => continue,
            }
        }
    }

    pub async fn write_all(&self, mut b: &[u8]) -> std::io::Result<()> {
        use std::os::fd::AsRawFd;
        while !b.is_empty() {
            let mut g = self.master.writable().await?;
            // SAFETY: b is valid for its length.
            match g.try_io(|fd| match unsafe { libc::write(fd.get_ref().as_raw_fd(), b.as_ptr().cast(), b.len()) } {
                n if n >= 0 => Ok(n as usize),
                _ => Err(std::io::Error::last_os_error()),
            }) {
                Ok(Ok(n)) => b = &b[n..],
                Ok(Err(e)) => return Err(e),
                Err(_would_block) => continue,
            }
        }
        Ok(())
    }
}

// ── the box's unix socket: `ptxp local exec` ⇄ the agent ─────────────────────
//
// After the first JSON line (the request) and its answer line, both ways
// are frames `kind u8 · len u32 (BE) · payload`, the kinds above:
//   client → agent  IN bytes · EOF · SIG name · RESIZE cols·rows
//   agent → client  OUT bytes · ERR bytes · EXIT json · IACK consumed · NOTE text
// The client sends IN only while less than [`WINDOW`] is unconsumed, so the
// agent never holds more. Closing the socket before EXIT stops the command.

pub const NOTE: u8 = 32;

pub fn sock_frame(kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut b = Vec::with_capacity(5 + payload.len());
    b.push(kind);
    b.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    b.extend_from_slice(payload);
    b
}

/// One socket frame; None at EOF or on a frame over 1 MiB.
pub async fn read_sock_frame<R: tokio::io::AsyncRead + Unpin>(r: &mut R) -> Option<(u8, Vec<u8>)> {
    let mut h = [0u8; 5];
    r.read_exact(&mut h).await.ok()?;
    let n = u32::from_be_bytes([h[1], h[2], h[3], h[4]]) as usize;
    if n > (1 << 20) {
        return None;
    }
    let mut p = vec![0u8; n];
    r.read_exact(&mut p).await.ok()?;
    Some((h[0], p))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_round_trip_and_never_read_as_a_binary_answer() {
        let f = frame(OUT, 7 | (1 << 63), &with_off(5, b"abc"));
        let (k, id, p) = parse(&f).unwrap();
        assert_eq!((k, id), (OUT, 7 | (1 << 63)));
        assert_eq!(split_off(p), Some((5, &b"abc"[..])));
        assert!(super::super::protocol::parse_bin_frame(&f).is_none());
        assert!(parse(&super::super::protocol::bin_frame(&super::super::Response::ok(1, json!({})), b"x")).is_none());
        assert!(new_id() >> 63 == 1);
    }

    #[test]
    fn signals_by_name() {
        assert_eq!(signal("INT"), Some(libc::SIGINT));
        assert_eq!(signal("SIGTERM"), Some(libc::SIGTERM));
        assert_eq!(signal("BOGUS"), None);
        assert_eq!(signal_name(libc::SIGKILL), "SIGKILL");
    }
}
