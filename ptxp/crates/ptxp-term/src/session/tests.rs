//! The session loop against a real WebSocket: a local stand-in for
//! `/terminal` that echoes the init line like the box's root shell, prints the
//! marker, and does what each test tells it.

use super::*;
use crate::{init_line, READY};
use ptxp_api::boxes::BoxState;
use std::collections::VecDeque;
use std::sync::atomic::AtomicU32;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    /// Echo, marker (`/dev/pts/<9+n>`), `drawn<n>`.
    Ready,
    /// Echo and `plain<n>`, no marker.
    Silent,
    /// Echo, then the marker (offset) only after this many ms: a busy box
    /// whose login shell is slow to run the bootstrap.
    Slow(u64, u64),
    /// Close 1000 right after the init line.
    Exit,
    /// Like Ready, the marker naming this stream offset (the holder's).
    Held(u64),
    /// A holder that knows the protocol of PTXP_HOLD_PROTO=2: offset,
    /// total, the modes token, then the replay (no `drawn<n>`).
    Proto(u64, u64, &'static str, &'static [u8]),
    /// A holder over [`Server::stream`] (the program's whole output): it
    /// resumes at the init line's `--from`, names the modes there when it
    /// vouches for them (`PTXP_HOLD_PROTO=2`), then replays the rest.
    Holder(bool),
}

enum Ctl {
    Send(&'static [u8]),
    Close(u16),
    /// Drop the TCP connection, no close frame.
    Cut,
    /// Stop reading (and so stop answering pings).
    Freeze,
    /// The program's output (already in [`Server::stream`]).
    Prog(Vec<u8>),
}

#[derive(Debug, PartialEq)]
enum Ev {
    Init(usize, String),
    Key(usize, Vec<u8>),
}

#[derive(Default)]
struct Server {
    conns: AtomicU32,
    modes: Mutex<VecDeque<Mode>>,
    ctls: Mutex<Vec<mpsc::UnboundedSender<Ctl>>>,
    /// Everything the box program wrote, as a holder keeps it.
    stream: Mutex<Vec<u8>>,
}

async fn serve(listener: TcpListener, st: Arc<Server>, log: mpsc::UnboundedSender<Ev>) {
    loop {
        let Ok((tcp, _)) = listener.accept().await else { return };
        let (st, log) = (st.clone(), log.clone());
        tokio::spawn(async move {
            let Ok(mut ws) = tokio_tungstenite::accept_async(tcp).await else { return };
            let n = st.conns.fetch_add(1, Ordering::SeqCst) as usize;
            let (ctx, mut ctl) = mpsc::unbounded_channel();
            st.ctls.lock().unwrap().push(ctx);
            let Some(Ok(first)) = ws.next().await else { return };
            let init = first.into_text().unwrap().to_string();
            let _ = log.send(Ev::Init(n, init.clone()));
            let mode = st.modes.lock().unwrap().pop_front().unwrap_or(Mode::Ready);
            let echo = format!("root@box:~# {}", init.replace('\n', "\r\n"));
            ws.send(Message::Binary(echo.into_bytes().into())).await.unwrap();
            match mode {
                Mode::Ready => {
                    let mut m = READY.to_vec();
                    m.extend_from_slice(format!("/dev/pts/{}\x1b\\drawn{n}", 9 + n).as_bytes());
                    ws.send(Message::Binary(m.into())).await.unwrap();
                }
                Mode::Held(off) => {
                    let mut m = READY.to_vec();
                    m.extend_from_slice(format!("/dev/pts/{};{off}\x1b\\drawn{n}", 9 + n).as_bytes());
                    ws.send(Message::Binary(m.into())).await.unwrap();
                }
                Mode::Proto(off, total, modes, replay) => {
                    let mut m = READY.to_vec();
                    m.extend_from_slice(format!("/dev/pts/{};{off};{total};{modes}\x1b\\", 9 + n).as_bytes());
                    m.extend_from_slice(replay);
                    ws.send(Message::Binary(m.into())).await.unwrap();
                }
                Mode::Slow(ms, off) => {
                    tokio::time::sleep(Duration::from_millis(ms)).await;
                    let mut m = READY.to_vec();
                    m.extend_from_slice(format!("/dev/pts/{};{off}\x1b\\drawn{n}", 9 + n).as_bytes());
                    ws.send(Message::Binary(m.into())).await.unwrap();
                }
                Mode::Holder(vouch) => {
                    let all = st.stream.lock().unwrap().clone();
                    let from = init.split("--from ").nth(1).and_then(|r| r.split(|c: char| !c.is_ascii_digit()).next()).and_then(|n| n.parse::<usize>().ok()).unwrap_or(0).min(all.len());
                    let mut at = crate::modes::Modes::default();
                    at.observe(&all[..from]);
                    let token = at.state.encode();
                    let token = if token.is_empty() { "-".to_string() } else { token };
                    let mut m = READY.to_vec();
                    if vouch {
                        m.extend_from_slice(format!("/dev/pts/{};{from};{};{token}\x1b\\", 9 + n, all.len()).as_bytes());
                    } else {
                        m.extend_from_slice(format!("/dev/pts/{};{from}\x1b\\", 9 + n).as_bytes());
                    }
                    m.extend_from_slice(&all[from..]);
                    ws.send(Message::Binary(m.into())).await.unwrap();
                }
                Mode::Silent => ws.send(Message::Binary(format!("plain{n}").into_bytes().into())).await.unwrap(),
                Mode::Exit => {
                    let _ = ws.close(Some(CloseFrame { code: CloseCode::Normal, reason: "remote closed".into() })).await;
                    return;
                }
            }
            let mut frozen = false;
            loop {
                tokio::select! {
                    m = ws.next(), if !frozen => match m {
                        Some(Ok(Message::Binary(b))) => { let _ = log.send(Ev::Key(n, b.to_vec())); }
                        Some(Ok(_)) => {}
                        _ => return,
                    },
                    c = ctl.recv() => match c {
                        Some(Ctl::Send(b)) => { let _ = ws.send(Message::Binary(Bytes::from_static(b))).await; }
                        Some(Ctl::Close(code)) => {
                            let _ = ws.close(Some(CloseFrame { code: CloseCode::from(code), reason: "bye".into() })).await;
                            // Let the client read it.
                            while let Some(Ok(_)) = ws.next().await {}
                            return;
                        }
                        Some(Ctl::Cut) | None => return,
                        Some(Ctl::Freeze) => frozen = true,
                        Some(Ctl::Prog(b)) => { let _ = ws.send(Message::Binary(Bytes::from(b))).await; }
                    },
                }
            }
        });
    }
}

struct Fake {
    port: u16,
    fail: Mutex<VecDeque<ApiError>>,
    connect_delay: Mutex<Duration>,
    lookup_fail: Mutex<Option<ApiError>>,
    lookups: AtomicU32,
    execs: Mutex<Vec<String>>,
    has_session: AtomicBool,
    remembered: AtomicU32,
    forgot: AtomicU32,
    /// What the link daemon's `/ready` says.
    link_ready: AtomicBool,
    /// The box is stopped (its idle timer): `peek` says so.
    asleep: AtomicBool,
    /// The state `peek` reports while asleep (default stopped).
    asleep_as: Mutex<Option<BoxState>>,
    peeks: AtomicU32,
    /// A hung guest: an exec never comes back.
    exec_hangs: AtomicBool,
}

impl Remote for Fake {
    async fn connect(&self, _b: &DevBox) -> Result<Ws, ApiError> {
        let d = *self.connect_delay.lock().unwrap();
        tokio::time::sleep(d).await;
        if let Some(e) = self.fail.lock().unwrap().pop_front() {
            return Err(e);
        }
        let (ws, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{}/", self.port))
            .await
            .map_err(|e| ApiError::Connection("ws".into(), e.to_string()))?;
        Ok(ws)
    }
    async fn exec(&self, _b: &DevBox, script: String) -> Option<String> {
        if self.exec_hangs.load(Ordering::SeqCst) {
            self.execs.lock().unwrap().push(script);
            return std::future::pending().await;
        }
        let has = script.contains("--has ");
        self.execs.lock().unwrap().push(script);
        has.then(|| if self.has_session.load(Ordering::SeqCst) { "yes\n" } else { "no\n" }.to_string())
            .or(Some(String::new()))
    }
    async fn lookup(&self, b: &DevBox) -> anyhow::Result<DevBox> {
        self.lookups.fetch_add(1, Ordering::SeqCst);
        if let Some(e) = self.lookup_fail.lock().unwrap().take() {
            return Err(e.into());
        }
        Ok(b.clone())
    }
    async fn link_ready(&self, _b: &DevBox) -> bool {
        self.link_ready.load(Ordering::SeqCst)
    }
    async fn peek(&self, b: &DevBox) -> anyhow::Result<DevBox> {
        self.peeks.fetch_add(1, Ordering::SeqCst);
        let mut b = b.clone();
        b.state = if self.asleep.load(Ordering::SeqCst) {
            self.asleep_as.lock().unwrap().clone().unwrap_or(BoxState::Stopped)
        } else {
            BoxState::Running
        };
        Ok(b)
    }
    fn remember(&self, _b: &DevBox) {
        self.remembered.fetch_add(1, Ordering::SeqCst);
    }
    fn forget(&self, _b: &DevBox) {
        self.forgot.fetch_add(1, Ordering::SeqCst);
    }
    fn dim(&self, s: &str) -> String {
        s.to_string()
    }
}

#[derive(Clone, Default)]
struct Captured(Arc<Mutex<Vec<u8>>>);

impl Out for Captured {
    fn write(&mut self, data: &[u8]) {
        self.0.lock().unwrap().extend_from_slice(data);
    }
}

impl Captured {
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.0.lock().unwrap()).into_owned()
    }
    fn bytes(&self) -> Vec<u8> {
        self.0.lock().unwrap().clone()
    }
}

struct Rig {
    fake: Arc<Fake>,
    st: Arc<Server>,
    log: mpsc::UnboundedReceiver<Ev>,
    keys: mpsc::Sender<Input>,
    events: mpsc::UnboundedSender<Event>,
    out: Captured,
    size: Arc<Mutex<(u16, u16)>>,
    term: Option<Term>,
    /// This computer's sleeps, as the session sees them.
    wakes: ptxp_api::wake::Wakes,
}

fn dev_box() -> DevBox {
    DevBox {
        id: "sbx_1".into(),
        name: "main".into(),
        sandbox_name: "box-main".into(),
        state: BoxState::Running,
        cpu: 4,
        ram_mb: 8192,
        disk_gb: 40,
        region: None,
        api_url: None,
        home: Some("home".into()),
        error: None,
        root_disk: None,
        work_disk: None,
        scratch_disk: None,
            created_at: None,
            last_active_at: None,
            role: None,
            supersedes: None,
            live: None,
            health: None,
            auto_stop_minutes: None,
    }
}

fn tune() -> Tuning {
    Tuning {
        reveal: Duration::from_millis(150),
        backoff: Duration::from_millis(5),
        backoff_cap: Duration::from_millis(20),
        debounce: Duration::from_millis(40),
        ping: Duration::from_millis(50),
        dead: Duration::from_millis(300),
        dead_unproven: Duration::from_millis(300),
        reveal_give_up: Duration::from_millis(1500),
        idle: Duration::from_millis(100),
        kill: Duration::from_secs(1),
        reconnect_for: Duration::from_millis(400),
        first_ready: Duration::from_millis(600),
        // Off unless a test is about them (their exec and note would show elsewhere).
        unanswered: Duration::from_secs(600),
        probe: Duration::from_millis(200),
        stuck_note: Duration::from_secs(600),
    }
}

async fn rig(tty: bool) -> Rig {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let st = Arc::new(Server::default());
    let (ltx, log) = mpsc::unbounded_channel();
    tokio::spawn(serve(listener, st.clone(), ltx));
    let fake = Arc::new(Fake {
        port,
        fail: Mutex::default(),
        connect_delay: Mutex::new(Duration::ZERO),
        lookup_fail: Mutex::default(),
        lookups: AtomicU32::new(0),
        execs: Mutex::default(),
        has_session: AtomicBool::new(false),
        remembered: AtomicU32::new(0),
        forgot: AtomicU32::new(0),
        link_ready: AtomicBool::new(false),
        asleep: AtomicBool::new(false),
        asleep_as: Mutex::default(),
        peeks: AtomicU32::new(0),
        exec_hangs: AtomicBool::new(false),
    });
    let (keys, input) = mpsc::channel(64);
    let (events, erx) = mpsc::unbounded_channel();
    let out = Captured::default();
    let size = Arc::new(Mutex::new((80u16, 24u16)));
    let sz = size.clone();
    let wakes = ptxp_api::wake::Wakes::manual();
    let term = Term {
        input,
        events: erx,
        out: Box::new(out.clone()),
        size: Box::new(move || *sz.lock().unwrap()),
        tty,
        guard: None,
        stop: Arc::new(AtomicBool::new(false)),
        wakes: Some(wakes.clone()),
    };
    Rig { fake, st, log, keys, events, out, size, term: Some(term), wakes }
}

impl Rig {
    /// The session, running on its own task.
    fn start(&mut self, opts: AttachOpts) -> tokio::task::JoinHandle<anyhow::Result<i32>> {
        self.start_tuned(opts, tune())
    }
    fn start_tuned(&mut self, opts: AttachOpts, tune: Tuning) -> tokio::task::JoinHandle<anyhow::Result<i32>> {
        let (fake, term) = (self.fake.clone(), self.term.take().unwrap());
        tokio::spawn(async move { run(&*fake, dev_box(), "tab-t", &opts, term, tune).await })
    }
    async fn next(&mut self) -> Ev {
        tokio::time::timeout(Duration::from_secs(5), self.log.recv()).await.expect("server event").unwrap()
    }
    async fn ctl(&self, n: usize, c: Ctl) {
        for _ in 0..500 {
            if let Some(tx) = self.st.ctls.lock().unwrap().get(n) {
                let _ = tx.send(c);
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("no connection {n}");
    }
    async fn until_out(&self, s: &str) {
        for _ in 0..500 {
            if self.out.text().contains(s) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("never printed {s:?}: {:?}", self.out.text());
    }
    fn execs(&self) -> Vec<String> {
        self.fake.execs.lock().unwrap().clone()
    }
    /// The box program writes `b`: kept like a holder keeps it, and sent on
    /// the newest connection (lost on one that is down: replayed later).
    fn prog(&self, b: &[u8]) {
        self.st.stream.lock().unwrap().extend_from_slice(b);
        if let Some(tx) = self.st.ctls.lock().unwrap().last() {
            let _ = tx.send(Ctl::Prog(b.to_vec()));
        }
    }
    async fn key(&self, b: &'static [u8]) {
        self.keys.send(Input::Data(Bytes::from_static(b))).await.unwrap();
    }
}

async fn done(h: tokio::task::JoinHandle<anyhow::Result<i32>>) -> anyhow::Result<i32> {
    tokio::time::timeout(Duration::from_secs(10), h).await.expect("session ended").unwrap()
}

fn cli(e: &anyhow::Error) -> &CliError {
    e.downcast_ref::<CliError>().unwrap_or_else(|| panic!("not a CliError: {e:#}"))
}

#[tokio::test]
async fn hides_the_echo_and_types_after_the_init_line() {
    let mut r = rig(true).await;
    // Typed before anything answered: held, sent after the init line.
    r.key(b"early").await;
    let h = r.start(AttachOpts::default());
    let Ev::Init(0, init) = r.next().await else { panic!() };
    // The connection number aside (`PTXP_HOLD_CLIENT=<window>.<n>`).
    let strip = |l: &str| l.split(' ').map(|w| w.split_once('.').filter(|_| w.starts_with("PTXP_HOLD_CLIENT=")).map_or(w, |(a, _)| a).to_string()).collect::<Vec<_>>().join(" ");
    assert_eq!(strip(&init), strip(&init_line("tab-t", 80, 24)));
    assert_eq!(r.next().await, Ev::Key(0, b"early".to_vec()));
    r.until_out("drawn0").await;
    assert_eq!(r.out.text(), "drawn0", "the echo and prompt never show");
    r.key(b"l").await;
    r.key(b"s").await;
    assert_eq!(r.next().await, Ev::Key(0, b"l".to_vec()), "one frame per read, no batching");
    assert_eq!(r.next().await, Ev::Key(0, b"s".to_vec()));
    // Ctrl-C once attached is the box's.
    r.key(b"\x03").await;
    assert_eq!(r.next().await, Ev::Key(0, vec![3]));
    r.ctl(0, Ctl::Send(b"\r\n[exited]\r\n")).await;
    r.ctl(0, Ctl::Close(1000)).await;
    assert_eq!(done(h).await.unwrap(), 0);
    assert!(r.execs().is_empty(), "a session that ended is not killed: {:?}", r.execs());
    let t = last_timings().unwrap();
    assert!(t.connect_ms.is_some() && t.ready_ms.is_some() && t.drawn_ms.is_some());
}

#[tokio::test]
async fn a_detach_ends_the_window_and_keeps_the_session() {
    let mut r = rig(true).await;
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("drawn0").await;
    r.ctl(0, Ctl::Send(b"[detached (from session tab-t)]\r\n")).await;
    r.ctl(0, Ctl::Close(1000)).await;
    assert_eq!(done(h).await.unwrap(), 0);
    assert!(r.execs().is_empty());
}

#[tokio::test]
async fn a_drop_reconnects_to_the_same_session() {
    let mut r = rig(true).await;
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("drawn0").await;
    r.ctl(0, Ctl::Close(1011)).await;
    let Ev::Init(1, init) = r.next().await else { panic!() };
    assert!(init.contains("hold tab-t"));
    r.until_out("drawn1").await;
    // Not a byte of its own in the stream: the reconnect shows in the title only.
    let t = r.out.text();
    assert!(!t.contains("reconnecting"), "{t:?}");
    assert_eq!(t.replace("drawn0", "").replace("drawn1", ""), "", "nothing between the two sessions' bytes");
    assert_eq!(r.fake.lookups.load(Ordering::SeqCst), 0, "a reconnect to a running box wakes nothing");
    assert!(r.fake.peeks.load(Ordering::SeqCst) >= 1, "it looks, it does not wake");
    // A cut (no close frame) too.
    r.ctl(1, Ctl::Cut).await;
    let Ev::Init(2, _) = r.next().await else { panic!() };
    r.until_out("drawn2").await;
    // Keys after a reconnect go to the new connection.
    r.key(b"x").await;
    assert_eq!(r.next().await, Ev::Key(2, b"x".to_vec()));
    r.ctl(2, Ctl::Send(b"[exited]")).await;
    r.ctl(2, Ctl::Close(1000)).await;
    assert_eq!(done(h).await.unwrap(), 0);
    assert_eq!(last_timings().unwrap().reconnects, 2);
}

/// The box went to sleep (its idle timer stopped it) under an open window:
/// the window says so and waits; it never wakes the box by itself (that kept
/// idle boxes up for days). A key wakes it and is not typed into the shell.
#[tokio::test]
async fn a_window_never_wakes_a_box_that_went_to_sleep_until_a_key() {
    let mut r = rig(true).await;
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("drawn0").await;
    let woken_before = r.fake.lookups.load(Ordering::SeqCst);
    r.fake.asleep.store(true, Ordering::SeqCst);
    r.ctl(0, Ctl::Cut).await;
    r.until_out("went to sleep").await;
    // Well past reconnect_for (400 ms): still waiting, never woken, never gave up.
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert_eq!(r.fake.lookups.load(Ordering::SeqCst), woken_before, "not woken without a key");
    assert_eq!(r.st.conns.load(Ordering::SeqCst), 1, "no connection to a sleeping box");
    assert!(!h.is_finished());
    assert!(r.out.text().contains("asleep, a key wakes it"), "{:?}", r.out.text());
    r.fake.asleep.store(false, Ordering::SeqCst);
    r.key(b"z").await;
    let Ev::Init(1, init) = r.next().await else { panic!() };
    assert!(init.contains("hold tab-t"));
    assert!(r.fake.lookups.load(Ordering::SeqCst) > woken_before, "the key woke it");
    r.until_out("drawn1").await;
    r.key(b"y").await;
    assert_eq!(r.next().await, Ev::Key(1, b"y".to_vec()), "the waking key was not typed");
    r.ctl(1, Ctl::Send(b"[exited]")).await;
    r.ctl(1, Ctl::Close(1000)).await;
    assert_eq!(done(h).await.unwrap(), 0);
}

/// A box being archived under the window (its root disk going to object
/// storage) is falling asleep, like a stop: the window says so and waits for
/// a key, never "reconnecting" into a wake that cannot run it yet.
#[tokio::test]
async fn a_box_archiving_under_the_window_is_asleep_not_reconnecting() {
    let mut r = rig(true).await;
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("drawn0").await;
    let woken_before = r.fake.lookups.load(Ordering::SeqCst);
    *r.fake.asleep_as.lock().unwrap() = Some(BoxState::Archiving);
    r.fake.asleep.store(true, Ordering::SeqCst);
    r.ctl(0, Ctl::Cut).await;
    r.until_out("went to sleep").await;
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert_eq!(r.fake.lookups.load(Ordering::SeqCst), woken_before, "not woken without a key");
    assert!(!h.is_finished(), "not given up as lost after reconnect_for");
    h.abort();
}

/// A box lost under the window is reported at once, not after reconnect_for.
#[tokio::test]
async fn a_box_lost_under_the_window_ends_it_at_once() {
    let mut r = rig(true).await;
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("drawn0").await;
    *r.fake.asleep_as.lock().unwrap() = Some(BoxState::Lost);
    r.fake.asleep.store(true, Ordering::SeqCst);
    r.ctl(0, Ctl::Cut).await;
    assert!(done(h).await.is_err(), "a lost box ends the window");
    assert_eq!(r.st.conns.load(Ordering::SeqCst), 1, "no reconnect to a lost box");
}

#[tokio::test]
async fn ctrl_c_over_a_sleeping_box_leaves_and_keeps_it_asleep() {
    let mut r = rig(true).await;
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("drawn0").await;
    let woken_before = r.fake.lookups.load(Ordering::SeqCst);
    r.fake.asleep.store(true, Ordering::SeqCst);
    r.ctl(0, Ctl::Cut).await;
    r.until_out("went to sleep").await;
    r.key(b"\x03").await;
    assert!(done(h).await.is_err(), "left, the session kept");
    assert_eq!(r.fake.lookups.load(Ordering::SeqCst), woken_before);
}


/// The window title is the program's (Claude Code names its session there):
/// a connected window never writes one of its own. What the computer costs
/// is `ptxp usage` and `ptxp status`.
#[tokio::test]
async fn a_connected_window_never_sets_the_title() {
    let mut r = rig(true).await;
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.ctl(0, Ctl::Send(b"\x1b]0;my session\x07drawn")).await;
    r.until_out("drawn").await;
    r.ctl(0, Ctl::Send(b"[exited]")).await;
    r.ctl(0, Ctl::Close(1000)).await;
    assert_eq!(done(h).await.unwrap(), 0);
    let t = r.out.text();
    assert!(t.contains("\x1b]0;my session\x07"), "the program's title passes through: {t:?}");
    assert!(!t.contains("\x1b]2;") && !t.contains("\x1b[22;0t"), "no title of ptxp's own: {t:?}");
}

/// A link that flapped and came back (prepared again) ends a reconnect's
/// wait at once: the window never sits in "reconnecting" while a working
/// transport is there (prod 2026-10-27: two link daemons kicked each other).
#[tokio::test]
async fn a_link_that_comes_back_reconnects_at_once() {
    let mut r = rig(true).await;
    let slow = Tuning { backoff: Duration::from_secs(4), backoff_cap: Duration::from_secs(4), reconnect_for: Duration::from_secs(20), ..tune() };
    let h = r.start_tuned(AttachOpts::default(), slow);
    r.next().await;
    r.until_out("drawn0").await;
    r.ctl(0, Ctl::Cut).await;
    // The link is being prepared again; it is back 300 ms later.
    let t = Instant::now();
    tokio::time::sleep(Duration::from_millis(300)).await;
    r.fake.link_ready.store(true, Ordering::SeqCst);
    let Ev::Init(1, _) = r.next().await else { panic!() };
    assert!(t.elapsed() < Duration::from_millis(1500), "waited out the backoff: {:?}", t.elapsed());
    r.until_out("drawn1").await;
    // A link that stays up does not cut a backoff short.
    r.ctl(1, Ctl::Cut).await;
    let t = Instant::now();
    let Ev::Init(2, _) = r.next().await else { panic!() };
    assert!(t.elapsed() >= Duration::from_secs(3), "{:?}", t.elapsed());
    r.until_out("drawn2").await;
    r.ctl(2, Ctl::Send(b"[exited]")).await;
    r.ctl(2, Ctl::Close(1000)).await;
    assert_eq!(done(h).await.unwrap(), 0);
}

#[tokio::test]
async fn closing_the_window_ends_the_session() {
    let mut r = rig(true).await;
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("drawn0").await;
    r.events.send(Event::Hangup).unwrap();
    assert_eq!(done(h).await.unwrap(), 0);
    assert_eq!(r.execs(), vec![kill_script("tab-t")]);
}

#[tokio::test]
async fn keep_leaves_it_running() {
    let mut r = rig(true).await;
    let h = r.start(AttachOpts { keep: true, ..Default::default() });
    r.next().await;
    r.until_out("drawn0").await;
    r.events.send(Event::Hangup).unwrap();
    assert_eq!(done(h).await.unwrap(), 0);
    assert!(r.execs().is_empty());
}

#[tokio::test]
async fn the_terminal_going_away_is_a_hangup() {
    let mut r = rig(true).await;
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("drawn0").await;
    r.keys.send(Input::Eof).await.unwrap();
    assert_eq!(done(h).await.unwrap(), 0);
    assert_eq!(r.execs(), vec![kill_script("tab-t")]);
}

#[tokio::test]
async fn ctrl_c_while_connecting_stays_local() {
    let mut r = rig(true).await;
    *r.fake.connect_delay.lock().unwrap() = Duration::from_secs(30);
    let h = r.start(AttachOpts { from_hook: true, ..Default::default() });
    tokio::time::sleep(Duration::from_millis(20)).await;
    r.key(b"\x03").await;
    assert_eq!(done(h).await.unwrap(), 130);
}

#[tokio::test]
async fn a_cached_box_that_never_connected_is_looked_up_once() {
    let mut r = rig(true).await;
    r.fake.fail.lock().unwrap().push_back(ApiError::Connection("ws".into(), "refused".into()));
    let h = r.start(AttachOpts::default());
    let Ev::Init(0, _) = r.next().await else { panic!() };
    assert_eq!(r.fake.lookups.load(Ordering::SeqCst), 1);
    assert_eq!(r.fake.remembered.load(Ordering::SeqCst), 1);
    r.until_out("drawn0").await;
    assert!(!r.out.text().contains("reconnecting"));
    r.ctl(0, Ctl::Send(b"[exited]")).await;
    r.ctl(0, Ctl::Close(1000)).await;
    assert_eq!(done(h).await.unwrap(), 0);
}

fn http(status: u16) -> ApiError {
    ApiError::Http {
        method: "GET".into(),
        path: "/v1/sandboxes/sbx_1/terminal".into(),
        status,
        code: None,
        message: "no".into(),
        body: ptxp_api::Value::Null,
        retry_after: None,
    }
}

#[tokio::test]
async fn a_gone_box_is_forgotten() {
    let mut r = rig(true).await;
    r.fake.fail.lock().unwrap().push_back(http(404));
    *r.fake.lookup_fail.lock().unwrap() = Some(http(404));
    let e = done(r.start(AttachOpts::default())).await.unwrap_err();
    assert_eq!(cli(&e).message, "machine main is gone");
    assert_eq!(r.fake.forgot.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn a_bad_token_is_not_retried() {
    let mut r = rig(true).await;
    r.fake.fail.lock().unwrap().push_back(http(401));
    let e = done(r.start(AttachOpts::default())).await.unwrap_err();
    assert_eq!(cli(&e).hint.as_deref(), Some("ptxp login"));
    assert_eq!(r.fake.lookups.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn an_unreachable_box_gives_up_quickly() {
    // Connects used: the first, the one after the lookup, then the retries.
    for (from_hook, used) in [(true, 3), (false, 5)] {
        let mut r = rig(true).await;
        for _ in 0..10 {
            r.fake.fail.lock().unwrap().push_back(ApiError::Timeout("ws".into()));
        }
        let e = done(r.start(AttachOpts { from_hook, ..Default::default() })).await.unwrap_err();
        assert_eq!(cli(&e).message, format!("cannot reach {}", ptxp_api::primary::label("main")));
        assert_eq!(10 - r.fake.fail.lock().unwrap().len(), used, "from_hook {from_hook}");
    }
}

#[tokio::test]
async fn a_lost_box_names_the_session_to_come_back_to() {
    let mut r = rig(true).await;
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("drawn0").await;
    for _ in 0..(MAX_RECONNECTS + 5) {
        r.fake.fail.lock().unwrap().push_back(ApiError::Connection("ws".into(), "reset".into()));
    }
    r.ctl(0, Ctl::Cut).await;
    let e = done(h).await.unwrap_err();
    // The primary reads "your computer" (its hint needs no name); another machine keeps its name.
    assert_eq!(cli(&e).message, format!("lost {}; your session is still there", ptxp_api::primary::label("main")));
    assert_eq!(cli(&e).hint.as_deref(), Some(format!("{} --tab tab-t", ptxp_api::primary::cmd("attach", "main")).as_str()));
}

#[tokio::test]
async fn ctrl_c_while_reconnecting_gives_up_and_keeps_the_session() {
    let mut r = rig(true).await;
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("drawn0").await;
    *r.fake.connect_delay.lock().unwrap() = Duration::from_secs(30);
    r.ctl(0, Ctl::Cut).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    // The first Ctrl-C is held for the box (an agent's); the second leaves.
    r.key(b"\x03").await;
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert!(!h.is_finished(), "one Ctrl-C does not leave");
    r.key(b"\x03").await;
    let e = done(h).await.unwrap_err();
    assert!(cli(&e).message.starts_with(&format!("lost {}", ptxp_api::primary::label("main"))));
    assert!(r.execs().is_empty());
}

#[tokio::test]
async fn resizes_are_debounced_and_reach_tmux_s_tty() {
    let mut r = rig(true).await;
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("drawn0").await;
    for s in [(90, 30), (100, 30), (120, 40)] {
        *r.size.lock().unwrap() = s;
        r.events.send(Event::Winch).unwrap();
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(r.execs(), vec![resize_script("tab-t", 120, 40, Some("/dev/pts/9"))]);
    // The same size again: nothing to do.
    r.events.send(Event::Winch).unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(r.execs().len(), 1);
    r.ctl(0, Ctl::Send(b"[exited]")).await;
    r.ctl(0, Ctl::Close(1000)).await;
    done(h).await.unwrap();
}

/// A connection whose shell never brings the holder (no marker) is never
/// shown: its bytes are a raw shell's, the echo of the bootstrap line among
/// them. Keys never go to it; the window dials again and gets the session.
#[tokio::test]
async fn a_shell_that_never_brings_the_holder_is_never_shown_and_is_dialled_again() {
    let mut r = rig(true).await;
    r.st.modes.lock().unwrap().extend([Mode::Silent, Mode::Ready]);
    let h = r.start(AttachOpts::default());
    let Ev::Init(0, _) = r.next().await else { panic!() };
    r.key(b"k").await;
    let Ev::Init(1, _) = r.next().await else { panic!("dialled again") };
    r.until_out("drawn1").await;
    let out = r.out.text();
    assert!(!out.contains("plain0") && !out.contains("root@box") && !out.contains("ptxp hold"), "a raw shell was shown: {out:?}");
    r.ctl(1, Ctl::Send(b"[exited]")).await;
    r.ctl(1, Ctl::Close(1000)).await;
    done(h).await.unwrap();
}

/// Prod 2026-11-01 (main2, a reconnect storm on a busy box): the login shell
/// of a reconnect ran the bootstrap after the 2 s reveal timeout. The window
/// then showed that shell, so the echo of `export TERM=…; stty …; exec su -
/// dev -c "… ptxp hold tab-… "` was drawn into Claude Code's input box, keys
/// typed meanwhile went to that shell's line, and the stream's offset was
/// lost: the next reconnect asked for no `--from` and replayed the whole
/// ring onto the screen, from the middle of a color sequence (`53;153;153m`).
#[tokio::test]
async fn a_reconnect_whose_holder_is_slow_shows_nothing_of_its_shell_and_keeps_the_offset() {
    let mut r = rig(true).await;
    r.st.modes.lock().unwrap().extend([Mode::Held(100), Mode::Slow(260, 100), Mode::Held(100)]);
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("drawn0").await;
    r.ctl(0, Ctl::Cut).await;
    let Ev::Init(1, init) = r.next().await else { panic!() };
    assert!(init.contains("--from 106"), "{init}");
    let shown = r.out.text().len();
    // Past the reveal timeout (150 ms here), before the holder answers.
    tokio::time::sleep(Duration::from_millis(200)).await;
    r.key(b"k").await;
    // Not to the shell that is still starting: held for the holder.
    r.no_key_within(Duration::from_millis(30)).await;
    r.until_out("drawn1").await;
    let after = r.out.text()[shown..].to_string();
    assert!(!after.contains("root@box") && !after.contains("export TERM") && !after.contains("ptxp hold"), "the bootstrap's echo was drawn: {after:?}");
    assert_eq!(r.next().await, Ev::Key(1, b"k".to_vec()), "the blip's key goes to the holder");
    // The offset kept: the next reconnect resumes where this one did.
    r.ctl(1, Ctl::Cut).await;
    let Ev::Init(2, init) = r.next().await else { panic!() };
    assert!(init.contains("--from 106"), "the stream's offset was lost: {init}");
    r.ctl(2, Ctl::Close(1000)).await;
    let _ = done(h).await;
}

#[tokio::test]
async fn a_1000_without_tmux_s_last_words_is_checked() {
    let mut r = rig(true).await;
    r.fake.has_session.store(true, Ordering::SeqCst);
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("drawn0").await;
    r.ctl(0, Ctl::Close(1000)).await;
    // The session is still there: the API lost the box, not the shell.
    let Ev::Init(1, _) = r.next().await else { panic!() };
    r.until_out("drawn1").await;
    r.fake.has_session.store(false, Ordering::SeqCst);
    r.ctl(1, Ctl::Close(1000)).await;
    assert_eq!(done(h).await.unwrap(), 0);
    assert_eq!(r.execs().iter().filter(|s| s.contains("--has ")).count(), 2);
}

#[tokio::test]
async fn a_shell_that_exits_before_tmux_is_an_error() {
    let mut r = rig(true).await;
    r.st.modes.lock().unwrap().push_back(Mode::Exit);
    let e = done(r.start(AttachOpts::default())).await.unwrap_err();
    assert!(cli(&e).message.contains("exited before the session started"));
}

#[tokio::test]
async fn a_policy_close_is_not_retried() {
    let mut r = rig(true).await;
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("drawn0").await;
    r.ctl(0, Ctl::Close(1008)).await;
    let e = done(h).await.unwrap_err();
    assert!(cli(&e).message.contains("refused the terminal"));
    assert_eq!(r.st.conns.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn piped_input_ends_with_ctrl_d_and_quiet() {
    let mut r = rig(false).await;
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("drawn0").await;
    r.key(b"echo hi\n").await;
    r.keys.send(Input::Eof).await.unwrap();
    assert_eq!(r.next().await, Ev::Key(0, b"echo hi\n".to_vec()));
    assert_eq!(r.next().await, Ev::Key(0, vec![4]));
    assert_eq!(done(h).await.unwrap(), 0);
    assert!(r.execs().is_empty());
}

#[tokio::test]
async fn piped_ctrl_c_is_just_a_byte() {
    let mut r = rig(false).await;
    r.key(b"\x03").await;
    let h = r.start(AttachOpts::default());
    r.next().await;
    assert_eq!(r.next().await, Ev::Key(0, vec![3]));
    r.ctl(0, Ctl::Send(b"[exited]")).await;
    r.ctl(0, Ctl::Close(1000)).await;
    done(h).await.unwrap();
}

#[tokio::test]
async fn a_dead_connection_is_noticed() {
    let mut r = rig(true).await;
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("drawn0").await;
    // The box stops answering anything, pings included (a laptop's sleep).
    r.ctl(0, Ctl::Freeze).await;
    let Ev::Init(1, _) = r.next().await else { panic!() };
    r.until_out("drawn1").await;
    r.ctl(1, Ctl::Send(b"[exited]")).await;
    r.ctl(1, Ctl::Close(1000)).await;
    assert_eq!(done(h).await.unwrap(), 0);
}

/// Keystrokes timed to the next output (`attach.echo`): one at a time, a
/// paste is not a keystroke, and the path is the connection's.
#[tokio::test]
async fn keystroke_echoes_are_timed() {
    let mut r = rig(true).await;
    let (fake, term) = (r.fake.clone(), r.term.take().unwrap());
    let h = tokio::spawn(async move { run_timed(&*fake, dev_box(), "tab-t", &AttachOpts::default(), term, tune()).await });
    r.next().await;
    r.until_out("drawn0").await;
    for _ in 0..3 {
        r.key(b"x").await;
        assert_eq!(r.next().await, Ev::Key(0, b"x".to_vec()));
        tokio::time::sleep(Duration::from_millis(15)).await;
        r.ctl(0, Ctl::Send(b"x")).await;
        r.until_out("x").await;
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    r.key(b"a long paste").await;
    assert_eq!(r.next().await, Ev::Key(0, b"a long paste".to_vec()));
    r.ctl(0, Ctl::Send(b"a long paste")).await;
    r.ctl(0, Ctl::Send(b"\r\n[exited]\r\n")).await;
    r.ctl(0, Ctl::Close(1000)).await;
    let (res, t) = tokio::time::timeout(Duration::from_secs(10), h).await.unwrap().unwrap();
    assert_eq!(res.unwrap(), 0);
    assert_eq!(t.echo_api_us.len(), 3, "{:?}", t.echo_api_us);
    assert!(t.echo_api_us.iter().all(|us| (15_000..1_000_000).contains(us)), "{:?}", t.echo_api_us);
    assert!(t.echo_link_us.is_empty());
}

#[tokio::test]
async fn the_holder_s_end_closes_the_window() {
    let mut r = rig(true).await;
    r.st.modes.lock().unwrap().push_back(Mode::Held(0));
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("drawn0").await;
    r.ctl(0, Ctl::Send(b"bye\x1b_ptxp-end\x1b\\")).await;
    r.ctl(0, Ctl::Close(1000)).await;
    assert_eq!(done(h).await.unwrap(), 0);
    assert!(r.execs().is_empty(), "the end is known, no exec: {:?}", r.execs());
    assert!(r.out.text().ends_with("drawn0bye"), "the marker never shows: {:?}", r.out.text());
}

/// The box's idle timer stops it: its shells are killed, so the holder sends
/// its end. That is the machine going down, not the user's exit: the window
/// waits over the sleeping box (prod 2026-10-28: it closed with no word).
#[tokio::test]
async fn the_holder_s_end_while_the_machine_stops_waits_instead_of_closing() {
    let mut r = rig(true).await;
    r.st.modes.lock().unwrap().extend([Mode::Held(0), Mode::Held(0)]);
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("drawn0").await;
    r.fake.asleep.store(true, Ordering::SeqCst);
    r.ctl(0, Ctl::Send(b"\x1b_ptxp-end\x1b\\")).await;
    r.ctl(0, Ctl::Close(1000)).await;
    // `your computer`, or the handle where this computer's primary is another machine.
    r.until_out(&format!("{} stopped", ptxp_api::primary::label("main"))).await;
    assert!(!h.is_finished(), "the window stays");
    let fake = r.fake.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        fake.asleep.store(false, Ordering::SeqCst);
    });
    let Ev::Init(1, _) = r.next().await else { panic!() };
    r.until_out("drawn1").await;
    r.ctl(1, Ctl::Send(b"\x1b_ptxp-end\x1b\\")).await;
    r.ctl(1, Ctl::Close(1000)).await;
    assert_eq!(done(h).await.unwrap(), 0, "a running box's end is the user's exit");
}

#[tokio::test]
async fn a_hooked_window_whose_shell_ends_at_once_stays_local() {
    let mut r = rig(true).await;
    r.st.modes.lock().unwrap().push_back(Mode::Held(0));
    let h = r.start(AttachOpts { from_hook: true, ..AttachOpts::default() });
    r.next().await;
    r.until_out("drawn0").await;
    r.ctl(0, Ctl::Send(b"\x1b_ptxp-end\x1b\\")).await;
    r.ctl(0, Ctl::Close(1000)).await;
    assert_eq!(done(h).await.unwrap(), crate::EXIT_SHELL_ENDED, "a broken box rc must not close every new window");
    assert!(r.out.text().contains("exited at once, staying local"));
    // Once the user typed, an exit is theirs: the window closes.
    let mut r = rig(true).await;
    r.st.modes.lock().unwrap().push_back(Mode::Held(0));
    let h = r.start(AttachOpts { from_hook: true, ..AttachOpts::default() });
    r.next().await;
    r.until_out("drawn0").await;
    r.key(b"exit\r").await;
    r.next().await;
    r.ctl(0, Ctl::Send(b"\x1b_ptxp-end\x1b\\")).await;
    r.ctl(0, Ctl::Close(1000)).await;
    assert_eq!(done(h).await.unwrap(), 0);
}

#[tokio::test]
async fn a_reconnect_resumes_at_the_byte_and_says_when_the_box_restarted() {
    let mut r = rig(true).await;
    r.st.modes.lock().unwrap().extend([Mode::Held(100), Mode::Held(109), Mode::Held(0)]);
    let h = r.start(AttachOpts { dir: Some("/work/Projects/app".into()), ..AttachOpts::default() });
    let Ev::Init(0, init) = r.next().await else { panic!() };
    assert!(init.contains("--dir '/work/Projects/app'") && !init.contains("--from"), "{init}");
    r.until_out("drawn0").await;
    r.ctl(0, Ctl::Send(b"abc")).await;
    r.until_out("abc").await;
    r.ctl(0, Ctl::Cut).await;
    // 100 + "drawn0" + "abc": exactly where it stopped.
    let Ev::Init(1, init) = r.next().await else { panic!() };
    assert!(init.contains("--from 109"), "{init}");
    r.until_out("drawn1").await;
    assert!(!r.out.text().contains("restarted"));
    r.ctl(1, Ctl::Cut).await;
    let Ev::Init(2, init) = r.next().await else { panic!() };
    assert!(init.contains("--from 115"), "{init}");
    r.until_out("drawn2").await;
    assert!(r.out.text().contains("main restarted: running processes stopped"), "{:?}", r.out.text());
    // The dead session's screen is put back to plain before the new shell draws.
    assert!(r.out.text().contains("\x1b[?1049l\x1b[?1000l"), "{:?}", r.out.text());
    r.ctl(2, Ctl::Send(b"\x1b_ptxp-end\x1b\\")).await;
    r.ctl(2, Ctl::Close(1000)).await;
    assert_eq!(done(h).await.unwrap(), 0);
}

/// The link daemon ends a window's stream when the machine restarts or the
/// link is prepared again (close 1012): the window reconnects on its own,
/// to its held session when it survived, else to a fresh one with a note.
#[tokio::test]
async fn a_stream_the_link_ends_1012_reconnects_to_the_held_session_or_a_fresh_one() {
    let mut r = rig(true).await;
    r.st.modes.lock().unwrap().extend([Mode::Held(100), Mode::Held(106), Mode::Held(0)]);
    let h = r.start(AttachOpts::default());
    let Ev::Init(0, _) = r.next().await else { panic!() };
    r.until_out("drawn0").await;
    // The link was prepared again; the session survived.
    r.ctl(0, Ctl::Close(1012)).await;
    let Ev::Init(1, init) = r.next().await else { panic!() };
    assert!(init.contains("--from 106"), "{init}");
    r.until_out("drawn1").await;
    assert!(!r.out.text().contains("restarted"));
    // The machine restarted: its session is gone.
    r.ctl(1, Ctl::Close(1012)).await;
    let Ev::Init(2, _) = r.next().await else { panic!() };
    r.until_out("drawn2").await;
    assert!(r.out.text().contains("main restarted: running processes stopped; your files are kept"), "{:?}", r.out.text());
    r.ctl(2, Ctl::Send(b"\x1b_ptxp-end\x1b\\")).await;
    r.ctl(2, Ctl::Close(1000)).await;
    assert_eq!(done(h).await.unwrap(), 0);
}

/// The machine stopped under the window (a restart's stop: its shells are
/// stopped, close 1000 without the holder's end): the window is kept, waits
/// for the machine to run again without waking it, then reconnects to a
/// fresh session with the note. A box that is running and says the session
/// is gone still ends the window.
#[tokio::test]
async fn a_machine_that_stops_under_the_window_is_waited_for_not_exited() {
    let mut r = rig(true).await;
    r.st.modes.lock().unwrap().extend([Mode::Held(100), Mode::Held(0)]);
    let h = r.start(AttachOpts::default());
    let Ev::Init(0, _) = r.next().await else { panic!() };
    r.until_out("drawn0").await;
    r.fake.asleep.store(true, Ordering::SeqCst);
    r.ctl(0, Ctl::Close(1000)).await;
    // It runs again by itself (a restart): nobody typed anything.
    let fake = r.fake.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(500)).await;
        fake.asleep.store(false, Ordering::SeqCst);
    });
    let Ev::Init(1, _) = r.next().await else { panic!() };
    r.until_out("drawn1").await;
    let text = r.out.text();
    let stopped = format!("{} stopped: this window reconnects when it runs again", ptxp_api::primary::label("main"));
    assert!(text.contains(&stopped) && !text.contains("waking"), "{text:?}");
    assert!(text.contains("main restarted: running processes stopped; your files are kept"), "{text:?}");
    // Running, and the session is gone: the shell ended, the window closes.
    r.ctl(1, Ctl::Close(1000)).await;
    assert_eq!(done(h).await.unwrap(), 0);
}

// ── the new-window gate ──────────────────────────────────────────────────────

mod gate {
    use super::*;
    use ptxp_ui::prompt::{Pick, PickOption};

    fn pick(new_by_default: bool) -> Pick {
        Pick { question: "main is busy · cpu 92% — open this window on a new box?".into(), options: vec![PickOption::new('y', ""), PickOption::new('n', "")], default: if new_by_default { 0 } else { 1 } }
    }

    /// A gate whose question is ready after `delay`; option 1 (`n`) opens here.
    fn gate(q: Option<Pick>, delay: Duration, wait: Duration, timeout: Duration) -> (Gate, Arc<Mutex<Option<GateOutcome>>>) {
        let outcome = Arc::new(Mutex::new(None));
        let ask = tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            q.map(|pick| Question { pick, here: 1 })
        });
        (Gate { ask, wait, timeout, outcome: outcome.clone() }, outcome)
    }

    impl Rig {
        fn start_gated(&mut self, g: Gate) -> tokio::task::JoinHandle<anyhow::Result<i32>> {
            let (fake, term) = (self.fake.clone(), self.term.take().unwrap());
            tokio::spawn(async move { run_gated(&*fake, dev_box(), "tab-t", &AttachOpts { from_hook: true, ..Default::default() }, term, tune(), Some(g)).await })
        }
    }

    fn got(o: &Arc<Mutex<Option<GateOutcome>>>) -> GateOutcome {
        o.lock().unwrap().clone().expect("the gate reported")
    }

    #[tokio::test]
    async fn no_question_opens_the_session_at_once() {
        let mut r = rig(true).await;
        let (g, o) = gate(None, Duration::ZERO, Duration::from_secs(2), Duration::from_secs(10));
        let h = r.start_gated(g);
        assert!(matches!(r.next().await, Ev::Init(0, _)));
        r.until_out("drawn0").await;
        assert_eq!(r.out.text(), "drawn0", "nothing was shown");
        let out = got(&o);
        assert!(!out.asked && !out.late && out.choice.is_none());
        r.ctl(0, Ctl::Close(1000)).await;
        done(h).await.unwrap();
    }

    #[tokio::test]
    async fn a_busy_box_asks_and_y_goes_elsewhere_without_a_session() {
        let mut r = rig(true).await;
        let (g, o) = gate(Some(pick(true)), Duration::from_millis(30), Duration::from_secs(2), Duration::from_secs(10));
        let h = r.start_gated(g);
        r.until_out("[Y/n]").await;
        assert!(r.out.text().contains("main is busy · cpu 92%"), "{}", r.out.text());
        r.key(b"y").await;
        assert_eq!(done(h).await.unwrap(), crate::EXIT_ELSEWHERE);
        assert!(r.log.try_recv().is_err(), "no init line: no session was started on the busy box");
        let out = got(&o);
        assert_eq!((out.asked, out.choice, out.how), (true, Some(0), Some(Answered::Key)));
    }

    #[tokio::test]
    async fn n_opens_here_and_keys_typed_before_the_question_reach_the_box() {
        let mut r = rig(true).await;
        let (g, o) = gate(Some(pick(true)), Duration::from_millis(80), Duration::from_secs(2), Duration::from_secs(10));
        r.key(b"ls").await;
        let h = r.start_gated(g);
        r.until_out("[Y/n]").await;
        r.key(b"n").await;
        assert!(matches!(r.next().await, Ev::Init(0, _)));
        assert_eq!(r.next().await, Ev::Key(0, b"ls".to_vec()), "typed before the question: the shell's, not an answer");
        r.until_out("drawn0").await;
        assert_eq!((got(&o).choice, got(&o).how), (Some(1), Some(Answered::Key)));
        r.ctl(0, Ctl::Close(1000)).await;
        done(h).await.unwrap();
    }

    #[tokio::test]
    async fn enter_takes_the_default_and_the_timeout_opens_here() {
        let mut r = rig(true).await;
        let (g, o) = gate(Some(pick(false)), Duration::ZERO, Duration::from_secs(2), Duration::from_secs(10));
        let h = r.start_gated(g);
        r.until_out("[y/N]").await;
        r.key(b"\r").await;
        assert!(matches!(r.next().await, Ev::Init(0, _)), "n by default: here");
        assert_eq!((got(&o).choice, got(&o).how), (Some(1), Some(Answered::Enter)));
        r.ctl(0, Ctl::Close(1000)).await;
        done(h).await.unwrap();

        // Y by default, but nobody answered: the window opens on the box,
        // never on a new one (prod 2026-10-27: a timeout made a whole box).
        let mut r = rig(true).await;
        let (g, o) = gate(Some(pick(true)), Duration::ZERO, Duration::from_secs(2), Duration::from_millis(150));
        let h = r.start_gated(g);
        assert!(matches!(r.next().await, Ev::Init(0, _)), "unanswered: here, not elsewhere");
        assert_eq!((got(&o).choice, got(&o).how), (Some(1), Some(Answered::Timeout)));
        r.ctl(0, Ctl::Close(1000)).await;
        done(h).await.unwrap();

        // Enter on Y: a new box (the default is still what Enter takes).
        let mut r = rig(true).await;
        let (g, o) = gate(Some(pick(true)), Duration::ZERO, Duration::from_secs(2), Duration::from_secs(10));
        let h = r.start_gated(g);
        r.until_out("[Y/n]").await;
        r.key(b"\r").await;
        assert_eq!(done(h).await.unwrap(), crate::EXIT_ELSEWHERE);
        assert_eq!((got(&o).choice, got(&o).how), (Some(0), Some(Answered::Enter)));
    }

    #[tokio::test]
    async fn a_hooked_window_answered_late_still_opens_here() {
        // The question took longer than the hook's first-ready time: the
        // answer "here" must open the window, never fall back at once
        // (the deadline was armed before the question and kept running).
        let mut r = rig(true).await;
        let (g, o) = gate(
            Some(pick(true)),
            Duration::ZERO,
            Duration::from_secs(2),
            Duration::from_secs(10),
        );
        let h = r.start_gated(g);
        r.until_out("[Y/n]").await;
        tokio::time::sleep(tune().first_ready + Duration::from_millis(300)).await;
        r.key(b"n").await;
        assert!(
            matches!(r.next().await, Ev::Init(0, _)),
            "answered here, late: the session starts"
        );
        r.until_out("drawn0").await;
        assert_eq!(got(&o).choice, Some(1));
        r.ctl(0, Ctl::Close(1000)).await;
        done(h).await.unwrap();
    }

    #[tokio::test]
    async fn input_that_ends_while_asked_opens_here() {
        let mut r = rig(true).await;
        let (g, o) = gate(Some(pick(true)), Duration::ZERO, Duration::from_secs(2), Duration::from_secs(10));
        let h = r.start_gated(g);
        r.until_out("[Y/n]").await;
        r.keys.send(Input::Eof).await.unwrap();
        assert!(matches!(r.next().await, Ev::Init(0, _)), "here: the session starts on the box, no new box");
        assert_eq!((got(&o).choice, got(&o).how), (Some(1), Some(Answered::EndOfInput)));
        r.ctl(0, Ctl::Close(1000)).await;
        assert_ne!(done(h).await.ok(), Some(crate::EXIT_ELSEWHERE));
    }

    #[tokio::test]
    async fn a_late_question_is_dropped_and_ctrl_c_stays_local() {
        let mut r = rig(true).await;
        let (g, o) = gate(Some(pick(true)), Duration::from_secs(5), Duration::from_millis(100), Duration::from_secs(10));
        let h = r.start_gated(g);
        assert!(matches!(r.next().await, Ev::Init(0, _)), "the window opened here");
        assert!(got(&o).late && !got(&o).asked);
        r.ctl(0, Ctl::Close(1000)).await;
        done(h).await.unwrap();

        let mut r = rig(true).await;
        let (g, _o) = gate(Some(pick(true)), Duration::ZERO, Duration::from_secs(2), Duration::from_secs(10));
        let h = r.start_gated(g);
        r.until_out("[Y/n]").await;
        r.key(b"\x03").await;
        assert_eq!(done(h).await.unwrap(), 130, "Ctrl-C: the hook stays local");
    }

    #[tokio::test]
    async fn no_terminal_never_asks() {
        let mut r = rig(false).await;
        let (g, o) = gate(Some(pick(true)), Duration::ZERO, Duration::from_secs(2), Duration::from_secs(10));
        let h = r.start_gated(g);
        assert!(matches!(r.next().await, Ev::Init(0, _)));
        assert!(!got(&o).asked);
        r.ctl(0, Ctl::Close(1000)).await;
        let _ = done(h).await;
    }
}


// ── sleep, outages and the terminal's modes ─────────────────────────────────

/// What a Claude Code-like TUI turns on: the alternate screen, any-motion
/// mouse in SGR, focus events, bracketed paste.
const TUI_ON: &[u8] = b"\x1b[?1049h\x1b[?1003h\x1b[?1006h\x1b[?1004h\x1b[?2004h";
const MOVE: &[u8] = b"\x1b[<35;81;6M";

impl Rig {
    async fn no_key_within(&mut self, d: Duration) {
        let t = tokio::time::Instant::now() + d;
        while let Ok(Some(ev)) = tokio::time::timeout_at(t, self.log.recv()).await {
            assert!(!matches!(ev, Ev::Key(..)), "a byte reached the box: {ev:?}");
        }
    }
}

/// The incident (prod 2026-10-30): mouse moves and keys during an outage
/// were held and typed into the box at once on reconnect, where a shell
/// printed `35;81;6M35;81;7M…`. Now nothing typed after the window says it
/// is reconnecting reaches the box, no report ever does, the terminal stops
/// sending reports for the outage and gets the program's modes back after.
#[tokio::test]
async fn an_outage_types_nothing_into_the_box_and_the_modes_come_back() {
    let mut r = rig(true).await;
    r.st.modes.lock().unwrap().extend([Mode::Proto(0, 0, "-", b"drawn0"), Mode::Proto(100, 100, "m1003,e1006,f,p,a1049", b"")]);
    let h = r.start(AttachOpts::default());
    let Ev::Init(0, init) = r.next().await else { panic!() };
    assert!(init.contains("PTXP_HOLD_PROTO=2"), "{init}");
    r.until_out("drawn0").await;
    r.ctl(0, Ctl::Send(TUI_ON)).await;
    r.until_out("?2004h").await;
    // Live, the program asked for the mouse: a move reaches it.
    r.key(MOVE).await;
    assert_eq!(r.next().await, Ev::Key(0, MOVE.to_vec()));
    // The outage: the box is unreachable for 1.6 s.
    *r.fake.connect_delay.lock().unwrap() = Duration::from_millis(1600);
    r.ctl(0, Ctl::Cut).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    r.key(MOVE).await;
    r.key(b"\x1b[<35;81;7M\x1b[<35;81;").await;
    tokio::time::sleep(Duration::from_millis(1100)).await;
    // The window says it is reconnecting: its reports are off, what is typed goes nowhere.
    assert!(r.out.text().contains("reconnecting"), "{:?}", r.out.text());
    let quiet_at = r.out.text().rfind("\x1b[?1003l").expect("the terminal stopped sending moves");
    r.key(b"8M\x1b[<64;108;44Mtyped blind\r").await;
    let Ev::Init(1, _) = r.next().await else { panic!() };
    for _ in 0..500 {
        if r.out.text().rfind("\x1b[?1003h").is_some_and(|i| i > quiet_at) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let t = r.out.text();
    assert!(t.rfind("\x1b[?1003h").unwrap() > quiet_at, "the program's mouse mode back after the outage: {t:?}");
    assert!(!t.contains("35;81") && !t.contains("typed blind"), "nothing echoed here: {t:?}");
    // Nothing of the outage reached the box; the first byte after it is the next key.
    r.no_key_within(Duration::from_millis(150)).await;
    r.key(b"z").await;
    assert_eq!(r.next().await, Ev::Key(1, b"z".to_vec()));
    r.key(MOVE).await;
    assert_eq!(r.next().await, Ev::Key(1, MOVE.to_vec()), "the mouse works again");
    r.ctl(1, Ctl::Send(b"[exited]")).await;
    r.ctl(1, Ctl::Close(1000)).await;
    assert_eq!(done(h).await.unwrap(), 0);
}

/// A blip shorter than a second loses nothing typed (only reports).
#[tokio::test]
async fn keys_typed_in_a_blip_still_arrive_without_reports() {
    let mut r = rig(true).await;
    r.st.modes.lock().unwrap().extend([Mode::Held(0), Mode::Held(0)]);
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("drawn0").await;
    r.ctl(0, Ctl::Send(TUI_ON)).await;
    r.until_out("?2004h").await;
    *r.fake.connect_delay.lock().unwrap() = Duration::from_millis(300);
    r.ctl(0, Ctl::Cut).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    r.key(b"ab\x1b[<35;1;1Mc").await;
    let Ev::Init(1, _) = r.next().await else { panic!() };
    assert_eq!(r.next().await, Ev::Key(1, b"abc".to_vec()));
    r.ctl(1, Ctl::Close(1000)).await;
    let _ = done(h).await;
}

/// A key typed in the first moment of an outage that turned out long is
/// never delivered when the window is back (the user typed into a frozen
/// window, a while ago).
#[tokio::test]
async fn keys_typed_at_the_start_of_a_long_outage_never_arrive() {
    let mut r = rig(true).await;
    r.st.modes.lock().unwrap().extend([Mode::Held(0), Mode::Held(0)]);
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("drawn0").await;
    *r.fake.connect_delay.lock().unwrap() = Duration::from_millis(3500);
    r.ctl(0, Ctl::Cut).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    r.key(b"old").await;
    let Ev::Init(1, _) = r.next().await else { panic!() };
    r.no_key_within(Duration::from_millis(200)).await;
    r.key(b"new").await;
    assert_eq!(r.next().await, Ev::Key(1, b"new".to_vec()));
    r.ctl(1, Ctl::Close(1000)).await;
    let _ = done(h).await;
}

/// This process was stopped (SIGSTOP, a debugger) while the terminal took
/// keys: what piled up was typed into a frozen window. On resume the
/// connection from before is dropped and the pile-up thrown away.
#[tokio::test]
async fn what_piled_up_while_this_process_was_stopped_is_never_typed() {
    let mut r = rig(true).await;
    r.st.modes.lock().unwrap().extend([Mode::Held(0), Mode::Held(0)]);
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("drawn0").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let keys = r.keys.clone();
    let typer = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(200));
        keys.blocking_send(Input::Data(Bytes::from_static(b"piled up"))).unwrap();
    });
    // The runtime (this test's only thread) does not run: the session is stopped.
    std::thread::sleep(Duration::from_millis(2600));
    typer.join().unwrap();
    let Ev::Init(1, _) = r.next().await else { panic!("the connection from before was kept") };
    r.no_key_within(Duration::from_millis(300)).await;
    r.key(b"k").await;
    assert_eq!(r.next().await, Ev::Key(1, b"k".to_vec()));
    r.ctl(1, Ctl::Close(1000)).await;
    let _ = done(h).await;
}

/// The holder names the program's modes where the stream resumes: the
/// terminal is put in them (a TUI that started while the window was away
/// gets its mouse and alternate screen), and the mouse reaches it.
#[tokio::test]
async fn the_window_takes_the_modes_the_holder_names() {
    let mut r = rig(true).await;
    r.st.modes.lock().unwrap().push_back(Mode::Proto(0, 0, "m1003,e1006,p,a1049,h", b"tui"));
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("tui").await;
    assert!(r.out.text().starts_with("\x1b[?1049h\x1b[?1003h\x1b[?1006h\x1b[?2004h\x1b[?25ltui"), "{:?}", r.out.text());
    r.key(MOVE).await;
    assert_eq!(r.next().await, Ev::Key(0, MOVE.to_vec()));
    r.ctl(0, Ctl::Close(1000)).await;
    let _ = done(h).await;
}

/// A reconnect's replay re-runs what the program asked the terminal
/// (cursor position, colours): answered again, the answers would be typed
/// into whatever runs now. Stripped from the replay; live queries pass.
#[tokio::test]
async fn a_replay_never_asks_the_terminal_again() {
    let mut r = rig(true).await;
    r.st.modes.lock().unwrap().push_back(Mode::Proto(10, 27, "-", b"x\x1b[6ny\x1b]11;?\x07zLIVE"));
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("LIVE").await;
    assert_eq!(r.out.text(), "xyzLIVE");
    r.ctl(0, Ctl::Send(b"\x1b[6n")).await;
    r.until_out("\x1b[6n").await;
    r.ctl(0, Ctl::Close(1000)).await;
    let _ = done(h).await;
}

/// This computer slept: the connection from before is dropped at once (its
/// own dead-connection timer did not run while asleep) and the window
/// reconnects.
#[tokio::test]
async fn a_wake_redials_at_once() {
    let mut r = rig(true).await;
    let h = r.start_tuned(AttachOpts::default(), Tuning { dead: Duration::from_secs(30), dead_unproven: Duration::from_secs(30), ..tune() });
    r.next().await;
    r.until_out("drawn0").await;
    // The far end forgot the connection: no frame, no close, ever.
    r.ctl(0, Ctl::Freeze).await;
    let t = std::time::Instant::now();
    r.wakes.bump();
    let Ev::Init(1, _) = r.next().await else { panic!() };
    assert!(t.elapsed() < Duration::from_millis(500), "redialled in {:?}", t.elapsed());
    r.until_out("drawn1").await;
    r.ctl(1, Ctl::Close(1000)).await;
    let _ = done(h).await;
}

/// A report cut across two reads is put back together: whole to a program
/// that asked for the mouse, nothing of it to one that did not.
#[tokio::test]
async fn a_report_cut_across_reads_is_whole_or_nothing() {
    let mut r = rig(true).await;
    r.st.modes.lock().unwrap().push_back(Mode::Proto(0, 0, "-", b"drawn0"));
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("drawn0").await;
    r.key(b"\x1b[<35;8").await;
    r.key(b"1;6Ma").await;
    assert_eq!(r.next().await, Ev::Key(0, b"a".to_vec()), "no mouse asked for: not a byte of it");
    r.ctl(0, Ctl::Send(b"\x1b[?1000h\x1b[?1006h")).await;
    r.until_out("1006h").await;
    r.key(b"\x1b[<0;8").await;
    r.key(b"1;6M").await;
    assert_eq!(r.next().await, Ev::Key(0, b"\x1b[<0;81;6M".to_vec()));
    // A lone Escape goes after a moment.
    r.key(b"\x1b").await;
    assert_eq!(r.next().await, Ev::Key(0, b"\x1b".to_vec()));
    r.ctl(0, Ctl::Close(1000)).await;
    let _ = done(h).await;
}


/// A holder that vouches for the modes (`PTXP_HOLD_PROTO=2`): the program's
/// mouse works, and when the holder turns it off (the program is gone and
/// the shell in front) the terminal stops and nothing more is passed.
#[tokio::test]
async fn with_a_vouching_holder_the_mouse_works_until_the_holder_turns_it_off() {
    let mut r = rig(true).await;
    r.st.modes.lock().unwrap().push_back(Mode::Proto(0, 0, "-", b"drawn0"));
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("drawn0").await;
    r.ctl(0, Ctl::Send(b"\x1b[?1003h\x1b[?1006h")).await;
    r.until_out("1006h").await;
    r.key(b"\x1b[<35;43;22M").await;
    assert_eq!(r.next().await, Ev::Key(0, b"\x1b[<35;43;22M".to_vec()), "the program asked for the mouse");
    // The holder: the program is gone, the shell in front.
    r.ctl(0, Ctl::Send(b"\x1b[?1003l\x1b[?1006l> ")).await;
    r.until_out("> ").await;
    r.key(b"\x1b[<35;43;21M").await;
    r.key(b"k").await;
    assert_eq!(r.next().await, Ev::Key(0, b"k".to_vec()));
    r.ctl(0, Ctl::Close(1000)).await;
    let _ = done(h).await;
}

/// Over a sleeping box, a mouse move is not the key that wakes it.
#[tokio::test]
async fn a_mouse_move_never_wakes_a_sleeping_box() {
    let mut r = rig(true).await;
    let h = r.start(AttachOpts::default());
    r.next().await;
    r.until_out("drawn0").await;
    r.ctl(0, Ctl::Send(TUI_ON)).await;
    r.until_out("?2004h").await;
    r.fake.asleep.store(true, Ordering::SeqCst);
    r.ctl(0, Ctl::Close(1011)).await;
    r.until_out("went to sleep").await;
    r.key(MOVE).await;
    r.key(b"\x1b[I\x1b[O").await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(r.fake.lookups.load(Ordering::SeqCst), 0, "a mouse move woke the box");
    r.fake.asleep.store(false, Ordering::SeqCst);
    r.key(b"k").await;
    let Ev::Init(1, _) = r.next().await else { panic!() };
    r.ctl(1, Ctl::Close(1000)).await;
    let _ = done(h).await;
}

// ── a window is indistinguishable from a local tab ──────────────────────────
//
// The oracle (ptxp/CONTEXT.md): the same program output, once as a local tab
// sees it (straight into a terminal) and once through a window (holder,
// reconnects, sleeps, ptxp's own writes). The screens, the cursor and every
// terminal mode must match after each step; the one difference allowed is
// that a window never keeps a dead program's reporting modes (a local tab
// does, and types the mouse into its shell). And the mouse: the terminal
// reports only what its modes say, and a report reaches the box only while
// the program in front asked for it.

/// A terminal fed `bytes`: its screen, cursor and modes.
fn terminal(bytes: &[u8]) -> (String, (u16, u16), crate::modes::State) {
    let n = |v: u16| std::num::NonZeroU16::new(v).unwrap();
    let mut p = vt100::Parser::new(n(24), n(80), 0);
    p.process(bytes);
    let mut m = crate::modes::Modes::default();
    m.observe(bytes);
    let s = p.screen();
    let rows: Vec<String> = s.contents().lines().map(|l| l.trim_end().to_string()).collect();
    (rows.join("\n").trim_end().to_string(), s.cursor_position(), m.state)
}

impl Rig {
    /// The window's terminal against a local tab fed `local`.
    #[track_caller]
    fn same_as_local(&self, step: &str, local: &[u8], dead_reports: bool) {
        let (ls, lc, lm) = terminal(local);
        let (ws, wc, wm) = terminal(&self.out.bytes());
        assert_eq!(ws, ls, "{step}: the window's screen is not the local tab's");
        assert_eq!(wc, lc, "{step}: the cursor");
        if dead_reports {
            assert!(lm.reports() && !wm.reports(), "{step}: a dead program's reports: on locally, never in a window");
            assert_eq!(wm, lm.quiet(), "{step}: the modes");
        } else {
            assert_eq!(wm, lm, "{step}: the modes");
        }
    }

    /// The mouse moves, scrolls and clicks: the window's terminal sends what
    /// its modes ask for; a report reaches the box only if `wanted`.
    async fn mouse(&mut self, step: &str, wanted: bool) {
        let (_, _, wm) = terminal(&self.out.bytes());
        assert_eq!(wm.mouse != 0, wanted, "{step}: the window's terminal reports the mouse: {}", wm.mouse != 0);
        // Sent even when the terminal would not (one left reporting by
        // something else): it must still never reach a shell.
        self.key(MOVE).await;
        self.key(b"\x1b[<64;43;17M").await;
        if wanted {
            let Ev::Key(_, k) = self.next().await else { panic!("{step}") };
            let more = if k.len() < MOVE.len() + 12 { let Ev::Key(_, k2) = self.next().await else { panic!() }; [k, k2].concat() } else { k };
            assert_eq!(more, [MOVE, b"\x1b[<64;43;17M"].concat(), "{step}");
        } else {
            self.no_key_within(Duration::from_millis(120)).await;
        }
    }
}

async fn wait_for_out(r: &Rig, bytes: &[u8]) {
    for _ in 0..1000 {
        if r.out.bytes().windows(bytes.len()).any(|w| w == bytes) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("never shown: {:?}", String::from_utf8_lossy(bytes));
}

const PROMPT: &[u8] = b"\r\ndev@box ~ $ ";
const TUI_OFF: &[u8] = b"\x1b[?2004l\x1b[?1004l\x1b[?1006l\x1b[?1003l\x1b[?1049l";

/// The whole life of a window over a holder that vouches for the modes.
#[tokio::test]
async fn a_window_is_a_local_tab_through_outages_sleeps_and_dead_programs() {
    let mut r = rig(true).await;
    r.st.modes.lock().unwrap().extend((0..8).map(|_| Mode::Holder(true)));
    let mut local: Vec<u8> = Vec::new();
    macro_rules! prog {
        ($b:expr) => {{
            let b: &[u8] = $b;
            local.extend_from_slice(b);
            r.prog(b);
        }};
    }
    prog!(b"dev@box ~ $ ");
    let h = r.start(AttachOpts::default());
    r.next().await;
    wait_for_out(&r, b"dev@box ~ $ ").await;
    r.same_as_local("a plain shell", &local, false);
    r.mouse("a plain shell", false).await;

    // A TUI with the mouse, a title, colours, its own screen.
    prog!(&[TUI_ON, b"\x1b]0;tui\x07\x1b[H\x1b[2J\x1b[31mTUI one\x1b[0m\x1b[3;5H"].concat());
    wait_for_out(&r, b"TUI one").await;
    r.same_as_local("a mouse TUI", &local, false);
    r.mouse("a mouse TUI", true).await;

    // A long outage while it draws.
    *r.fake.connect_delay.lock().unwrap() = Duration::from_millis(1600);
    r.ctl(0, Ctl::Cut).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    prog!(b"\x1b[5;1Hdrawn in the outage\x1b[3;5H");
    let Ev::Init(1, _) = r.next().await else { panic!() };
    wait_for_out(&r, b"drawn in the outage").await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    r.same_as_local("after a long outage", &local, false);
    r.mouse("after a long outage", true).await;

    // This computer sleeps.
    *r.fake.connect_delay.lock().unwrap() = Duration::ZERO;
    r.wakes.bump();
    let Ev::Init(2, _) = r.next().await else { panic!() };
    prog!(b"\x1b[6;1Hafter the sleep\x1b[3;5H");
    wait_for_out(&r, b"after the sleep").await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    r.same_as_local("after a sleep", &local, false);
    r.mouse("after a sleep", true).await;

    // It exits normally: back to the shell.
    prog!(&[TUI_OFF, PROMPT].concat());
    wait_for_out(&r, TUI_OFF).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    r.same_as_local("a TUI that exited", &local, false);
    r.mouse("a TUI that exited", false).await;

    // Another, killed with everything on: its shell comes back. The holder
    // turns its reports off in the stream (a local tab gets no such thing).
    prog!(&[TUI_ON, b"\x1b[H\x1b[2JTUI two"].concat());
    wait_for_out(&r, b"TUI two").await;
    prog!(PROMPT);
    r.prog(b"\x1b[?1003l\x1b[?1006l\x1b[?1004l");
    tokio::time::sleep(Duration::from_millis(100)).await;
    r.same_as_local("a TUI that was killed", &local, true);
    r.mouse("a TUI that was killed", false).await;

    // And across another outage and a sleep: still the shell, still quiet.
    *r.fake.connect_delay.lock().unwrap() = Duration::from_millis(1600);
    r.ctl(2, Ctl::Cut).await;
    let Ev::Init(3, _) = r.next().await else { panic!() };
    prog!(b"ls\r\nREADME.md\r\n");
    prog!(&PROMPT[2..]);
    wait_for_out(&r, b"README.md").await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    r.same_as_local("the shell after an outage", &local, true);
    r.mouse("the shell after an outage", false).await;
    *r.fake.connect_delay.lock().unwrap() = Duration::ZERO;
    r.wakes.bump();
    let Ev::Init(4, _) = r.next().await else { panic!() };
    tokio::time::sleep(Duration::from_millis(300)).await;
    r.same_as_local("the shell after a sleep", &local, true);
    r.mouse("the shell after a sleep", false).await;
    r.ctl(4, Ctl::Close(1000)).await;
    let _ = done(h).await;
}

/// Claude Code over a holder of any version: it takes the alternate screen,
/// turns the mouse on (button and drag tracking, SGR) and alternate scroll.
/// A local tab hands it every wheel turn as a mouse report, and so must a
/// window (#2485 stripped its mouse over an older holder: the terminal then
/// turned the wheel into arrow keys, and Claude Code moved through its input
/// history instead of scrolling, 2026-11-02).
async fn claude_like_tui_scrolls_with_the_wheel(vouch: bool) {
    let mut r = rig(true).await;
    r.st.modes.lock().unwrap().extend((0..4).map(|_| Mode::Holder(vouch)));
    let mut local: Vec<u8> = Vec::new();
    macro_rules! prog {
        ($b:expr) => {{
            let b: &[u8] = $b;
            local.extend_from_slice(b);
            r.prog(b);
        }};
    }
    prog!(b"dev@box ~ $ claude\r\n");
    let h = r.start(AttachOpts::default());
    r.next().await;
    wait_for_out(&r, b"claude").await;
    const CLAUDE_ON: &[u8] = b"\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1006h\x1b[?1007h\x1b[?2004h\x1b[?25l";
    prog!(&[CLAUDE_ON, b"\x1b[H\x1b[2J> the session\x1b[24;1H> input"].concat());
    wait_for_out(&r, b"> input").await;
    r.same_as_local("Claude Code", &local, false);
    assert!(r.out.text().contains("\x1b[?1007h"), "alternate scroll passed on as asked");
    r.mouse("Claude Code: the wheel", true).await;
    // And after a long outage, the same.
    *r.fake.connect_delay.lock().unwrap() = Duration::from_millis(1600);
    r.ctl(0, Ctl::Cut).await;
    prog!(b"\x1b[2;1Hmore of the session");
    let Ev::Init(1, _) = r.next().await else { panic!() };
    wait_for_out(&r, b"more of the session").await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    r.same_as_local("Claude Code after an outage", &local, false);
    r.mouse("Claude Code after an outage: the wheel", true).await;
    r.ctl(1, Ctl::Close(1000)).await;
    let _ = done(h).await;
}

#[tokio::test]
async fn a_claude_like_tui_scrolls_with_the_wheel_over_a_vouching_holder() {
    claude_like_tui_scrolls_with_the_wheel(true).await;
}

#[tokio::test]
async fn a_claude_like_tui_scrolls_with_the_wheel_over_an_older_holder() {
    claude_like_tui_scrolls_with_the_wheel(false).await;
}

// ── a hung box (2026-11-04, main2: the guest agent stopped answering vsock;
// the platform took every terminal socket and no shell ever started, so
// each new window sat blank and Ctrl-C did nothing) ─────────────────────────

/// What a hung guest looks like from here: the socket opens (the platform
/// answers), the box's shell never runs the holder, an exec never returns.
fn hang(r: &Rig) {
    r.st.modes.lock().unwrap().extend([Mode::Silent; 20]);
    r.fake.exec_hangs.store(true, Ordering::SeqCst);
}

#[tokio::test]
async fn a_hooked_window_over_a_hung_box_stays_local_within_seconds() {
    let mut r = rig(true).await;
    hang(&r);
    let t = Instant::now();
    let e = done(r.start(AttachOpts { from_hook: true, ..Default::default() })).await.unwrap_err();
    let took = t.elapsed();
    assert!(took >= tune().first_ready && took < tune().first_ready + Duration::from_millis(500), "{took:?}");
    assert_eq!(cli(&e).message, format!("{} is not answering", ptxp_api::primary::label("main")));
    assert_eq!(cli(&e).hint.as_deref(), Some(ptxp_api::primary::cmd("restart", "main").as_str()));
    assert!(!r.out.text().contains("root@box") && !r.out.text().contains("plain"), "the raw shell never shows: {:?}", r.out.text());
}

#[tokio::test]
async fn a_hooked_window_with_no_network_stays_local_within_seconds() {
    let mut r = rig(true).await;
    *r.fake.connect_delay.lock().unwrap() = Duration::from_secs(60);
    let t = Instant::now();
    let e = done(r.start(AttachOpts { from_hook: true, ..Default::default() })).await.unwrap_err();
    assert!(t.elapsed() < tune().first_ready + Duration::from_millis(500), "{:?}", t.elapsed());
    assert_eq!(cli(&e).message, format!("cannot reach {}", ptxp_api::primary::label("main")));
}

#[tokio::test]
async fn ctrl_c_leaves_a_window_whose_box_took_the_socket_but_never_answered() {
    let mut r = rig(true).await;
    hang(&r);
    // Not the hook: no deadline, only the user's Ctrl-C.
    let h = r.start(AttachOpts::default());
    let Ev::Init(0, _) = r.next().await else { panic!() };
    tokio::time::sleep(Duration::from_millis(50)).await;
    let t = Instant::now();
    r.key(b"\x03").await;
    assert_eq!(done(h).await.unwrap(), 130);
    assert!(t.elapsed() < Duration::from_millis(500), "{:?}", t.elapsed());
    assert!(!r.st.ctls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_new_window_over_a_hung_box_says_what_to_do() {
    let mut r = rig(true).await;
    hang(&r);
    let h = r.start_tuned(AttachOpts::default(), Tuning { stuck_note: Duration::from_millis(200), ..tune() });
    r.until_out("is not answering").await;
    let out = r.out.text();
    assert!(out.contains("Ctrl-C leaves") && out.contains(&ptxp_api::primary::cmd("restart", "main")), "{out:?}");
    assert_eq!(out.matches("is not answering").count(), 1, "said once: {out:?}");
    r.key(b"\x03").await;
    assert_eq!(done(h).await.unwrap(), 130);
}

/// Mid-session: the box stops answering under a connected window (the
/// socket stays up, keys get nothing back). The window says so once, with
/// the fix; two Ctrl-C leave within a second, the session kept and the
/// terminal given back as it was.
#[tokio::test]
async fn a_box_that_hangs_under_a_window_says_so_and_two_ctrl_c_leave() {
    let mut r = rig(true).await;
    let h = r.start_tuned(AttachOpts::default(), Tuning { unanswered: Duration::from_millis(100), ..tune() });
    r.next().await;
    r.until_out("drawn0").await;
    r.prog(b"\x1b[?1049h\x1b[?1000h");
    r.until_out("\x1b[?1000h").await;
    r.fake.exec_hangs.store(true, Ordering::SeqCst);
    r.key(b"x").await;
    r.until_out("is not answering").await;
    assert!(r.out.text().contains("Ctrl-C twice leaves (your session is kept)"), "{:?}", r.out.text());
    assert!(r.execs().iter().any(|e| e == "true"), "asked the box once: {:?}", r.execs());
    // The first Ctrl-C still goes to the box (it may come back)…
    r.key(b"\x03").await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!h.is_finished(), "one Ctrl-C does not leave");
    let t = Instant::now();
    r.key(b"\x03").await;
    let e = done(h).await.unwrap_err();
    assert!(t.elapsed() < Duration::from_secs(1), "{:?}", t.elapsed());
    assert_eq!(cli(&e).message, format!("{} is not answering; your session is kept", ptxp_api::primary::label("main")));
    assert_eq!(cli(&e).hint.as_deref(), Some(ptxp_api::primary::cmd("restart", "main").as_str()));
    assert!(!r.execs().iter().any(|e| e.contains("--kill")), "the session is kept: {:?}", r.execs());
    // The title it pushed is popped (raw mode and the box's modes are the RawGuard's).
    assert!(r.out.text().ends_with("\x1b[23;0t"), "{:?}", r.out.text());
}

#[tokio::test]
async fn a_quiet_program_is_not_a_hung_box() {
    let mut r = rig(true).await;
    let h = r.start_tuned(AttachOpts::default(), Tuning { unanswered: Duration::from_millis(50), ..tune() });
    r.next().await;
    r.until_out("drawn0").await;
    // A password prompt: keys, no output, but the box answers an exec.
    r.key(b"s").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(r.execs().iter().any(|e| e == "true"));
    assert!(!r.out.text().contains("not answering"), "{:?}", r.out.text());
    // Ctrl-C is the box's, every time.
    r.key(b"\x03").await;
    r.key(b"\x03").await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!h.is_finished());
    r.ctl(0, Ctl::Send(b"[exited]")).await;
    r.ctl(0, Ctl::Close(1000)).await;
    assert_eq!(done(h).await.unwrap(), 0);
}

#[tokio::test]
async fn a_box_that_answers_again_is_a_window_again() {
    let mut r = rig(true).await;
    let h = r.start_tuned(AttachOpts::default(), Tuning { unanswered: Duration::from_millis(100), ..tune() });
    r.next().await;
    r.until_out("drawn0").await;
    r.fake.exec_hangs.store(true, Ordering::SeqCst);
    r.key(b"x").await;
    r.until_out("is not answering").await;
    r.key(b"\x03").await;
    // It came back (the hang cleared by itself, 03:58:55 on main2).
    r.ctl(0, Ctl::Send(b"back")).await;
    r.until_out("back").await;
    r.until_out("\x1b[23;0t").await;
    tokio::time::sleep(Duration::from_millis(2100)).await;
    // Ctrl-C is the box's again: one, then another, and the window stays.
    r.key(b"\x03").await;
    r.key(b"\x03").await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!h.is_finished(), "the window stays once the box answers");
    r.ctl(0, Ctl::Send(b"[exited]")).await;
    r.ctl(0, Ctl::Close(1000)).await;
    assert_eq!(done(h).await.unwrap(), 0);
}

/// Mid-session, the other way it shows: the connection drops, and every
/// redial reaches the platform but never the box's shell. Before
/// 2026-11-04 Ctrl-C was only held for the box there, so nothing let the
/// user out for 24 h.
#[tokio::test]
async fn a_window_that_reconnects_to_a_hung_box_says_so_and_lets_you_out() {
    let mut r = rig(true).await;
    let h = r.start_tuned(AttachOpts::default(), Tuning { stuck_note: Duration::from_millis(300), reveal_give_up: Duration::from_secs(30), reconnect_for: Duration::from_secs(60), ..tune() });
    r.next().await;
    r.until_out("drawn0").await;
    hang(&r);
    r.ctl(0, Ctl::Cut).await;
    r.until_out("is not answering").await;
    r.key(b"\x03").await;
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(!h.is_finished(), "one Ctrl-C does not leave");
    let t = Instant::now();
    r.key(b"\x03").await;
    let e = done(h).await.unwrap_err();
    assert!(t.elapsed() < Duration::from_secs(1), "{:?}", t.elapsed());
    assert_eq!(cli(&e).message, format!("{} is not answering; your session is kept", ptxp_api::primary::label("main")));
}
