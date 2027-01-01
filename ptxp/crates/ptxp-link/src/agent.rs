//! The box's side (`ptxp agent`, hidden): runs as dev on the box.
//!
//! One listener on :47000, reached from this computer through the box's
//! private preview, and the unix socket for processes on the box:
//!   GET /health          `ok` (no secret: prepare and probes use it)
//!   /tcp?port=N          raw TCP to the box's port N (tunnel.rs)
//!   /ports               the listening ports, pushed when they change
//!   /link                the computer's request channel; the newest wins
//!   /pty?cols=C&rows=R   a terminal: a new shell on a PTY (pty.rs)
//!   /mux                 many forwarded connections on one WebSocket (mux.rs)
//! Every route but /health needs the link secret, re-read per request so a
//! re-prepare rotates it without a restart, compared in constant time.
//! It also keeps this box's `/run/pt/context.md` current (agent_context.rs).
use super::protocol::{
    boot_id, not_forwarded, ws_config, Op, Request, Response, AGENT_PIDFILE, AGENT_PORT, HEARTBEAT_MS, PORTS_POLL_MS, SECRET_HEADER,
    SECRET_PATH, SECRET_PROTOCOL, SOCKET_PATH,
};
use super::{ports, tunnel};
use anyhow::Context as _;
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream, UnixListener, UnixStream};
use tokio::sync::{mpsc, oneshot, watch};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, Role};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

#[path = "agent_streams.rs"]
mod streams;
pub use streams::Forward;

const HEAD_MAX: usize = 16 * 1024;
const HEAD_TIMEOUT: Duration = Duration::from_secs(10);
/// A `ptxp local` line may carry a 100 MB file as base64.
const LINE_MAX: u64 = super::protocol::MAX_MESSAGE as u64;

/// Where the agent listens and what it reads; [`Opts::default`] is the box's.
#[derive(Clone)]
pub struct Opts {
    pub listen: SocketAddr,
    pub socket: PathBuf,
    pub secret: PathBuf,
    pub pidfile: Option<PathBuf>,
    /// The ports `/ports` pushes; tests pass a fixed list.
    pub ports: Option<PortsFn>,
    /// How often /ports and /link carry a heartbeat.
    pub heartbeat: Duration,
    /// Serve the computer's files at `/mac` (macfs/): on a box, unless
    /// `PT_MACFS=0`; never in tests that do not ask.
    pub macfs: Option<super::macfs::Opts>,
    /// The box's cleanup record ([`super::cleanup::FILE`]), pushed on
    /// `/ports?v=2` whenever it changes; None (tests that do not ask) sends none.
    pub clean: Option<PathBuf>,
    /// Where to look for a link daemon on the machine itself (`/proc` on a
    /// box; None in tests that do not ask).
    pub procfs: Option<PathBuf>,
    /// The port taken: judge its holder ([`super::takeover`]); None (tests
    /// that do not ask) only waits for it, as before.
    pub takeover: Option<super::takeover::Takeover>,
    /// How often the pidfile is put back when it is gone or names another
    /// pid: prepare and box setup find the agent by it.
    pub pidfile_check: Duration,
}

impl std::fmt::Debug for Opts {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Opts")
            .field("listen", &self.listen)
            .field("socket", &self.socket)
            .field("secret", &self.secret)
            .finish_non_exhaustive()
    }
}

impl Default for Opts {
    fn default() -> Opts {
        Opts {
            listen: SocketAddr::from(([0, 0, 0, 0], AGENT_PORT)),
            socket: SOCKET_PATH.into(),
            secret: SECRET_PATH.into(),
            pidfile: Some(AGENT_PIDFILE.into()),
            ports: None,
            heartbeat: Duration::from_millis(HEARTBEAT_MS),
            macfs: (Path::new(ptxp_api::spec::BOX_NAME_FILE).exists() && std::env::var("PT_MACFS").as_deref() != Ok("0")).then(super::macfs::Opts::default),
            clean: Some(super::cleanup::FILE.into()),
            procfs: cfg!(target_os = "linux").then(|| PathBuf::from("/proc")),
            takeover: cfg!(target_os = "linux").then(super::takeover::Takeover::on_box),
            pidfile_check: PIDFILE_CHECK,
        }
    }
}

/// [`Opts::pidfile_check`] on a box.
const PIDFILE_CHECK: Duration = Duration::from_secs(15);

/// A new agent found a live link agent holding its port: that one stays.
#[derive(Debug)]
pub struct AlreadyServed(pub u32);

impl std::fmt::Display for AlreadyServed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "a link agent already serves :{AGENT_PORT} (pid {})", self.0)
    }
}

impl std::error::Error for AlreadyServed {}

/// Serve :47000 (WebSocket routes, the secret checked in constant time)
/// and [`super::protocol::SOCKET_PATH`] (0600) until killed.
pub async fn run() -> anyhow::Result<()> {
    run_with(Some(super::agent_context::ContextOpts::default())).await
}

/// [`run`], with the context writer's options (the `ptxp` binary passes
/// the API facts; None writes no context file).
pub async fn run_with(context: Option<super::agent_context::ContextOpts>) -> anyhow::Result<()> {
    run_full(context, None).await
}

/// [`run_with`], and where /mac's events go (the binary's metrics log).
pub async fn run_full(context: Option<super::agent_context::ContextOpts>, recorder: Option<super::macfs::Recorder>) -> anyhow::Result<()> {
    // Every forwarded connection is two descriptors here too.
    super::daemon::raise_fd_limit();
    let opts = Opts::default();
    let pidfile = opts.pidfile.clone();
    let mut agent = match Agent::bind(opts).await {
        Ok(a) => a,
        // Its pidfile was lost: written back, so prepare and box setup find
        // it, and this one leaves (exit 0: the agent runs).
        Err(e) if e.downcast_ref::<AlreadyServed>().is_some() => {
            let pid = e.downcast_ref::<AlreadyServed>().map(|a| a.0).unwrap_or(0);
            if let Some(p) = &pidfile {
                if super::takeover::read_pidfile(p) != Some(pid) {
                    super::takeover::write_pidfile(p, pid)?;
                }
            }
            eprintln!("{} {e} and answers: it stays, its pid in {}", super::clock(), pidfile.as_deref().map(|p| p.display().to_string()).unwrap_or_default());
            return Ok(());
        }
        Err(e) => return Err(e),
    };
    agent.recorder = recorder;
    eprintln!("{} link agent on :{AGENT_PORT} and {SOCKET_PATH}", super::clock());
    let pidfile = agent.opts.pidfile.clone();
    let socket = agent.opts.socket.clone();
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    tokio::select! {
        r = agent.serve_with(context) => r?,
        _ = term.recv() => {}
        _ = tokio::signal::ctrl_c() => {}
    }
    if let Some(p) = pidfile {
        let _ = std::fs::remove_file(p);
    }
    let _ = std::fs::remove_file(socket);
    Ok(())
}

/// One computer's `/link`.
struct Conn {
    gen: u64,
    tx: mpsc::UnboundedSender<Message>,
    who: super::protocol::LinkClient,
    /// When it last said anything.
    seen: std::time::Instant,
    /// It sends heartbeats (a newer daemon): its silence then means it is gone.
    beating: bool,
}

impl Conn {
    fn up(&self) -> bool {
        !(self.beating && self.seen.elapsed() > super::protocol::COMPUTER_QUIET)
    }
    /// Its place among several: the daemon started last first (a reconnect
    /// keeps its place: no two computers trade the box back and forth). A
    /// named client ranks above an older daemon that names nothing.
    fn rank(&self) -> (bool, u64, u64) {
        (!self.who.client.is_empty(), self.who.since, self.gen)
    }
}

/// The computers' request channels and the requests waiting on them (each
/// tagged with the connection that carried it). Every client (one per
/// computer and config) keeps its own `/link` side by side; a newer one from
/// the same client replaces its older (dead) one; the client started last
/// answers the box's requests, the others stand by.
#[derive(Default)]
struct Hub {
    links: Vec<Conn>,
    pending: HashMap<u64, (u64, oneshot::Sender<Reply>)>,
    /// The primary each standby was last told of (gen of the primary, per gen).
    told: HashMap<u64, u64>,
    /// The last link refused (a machine linking a machine): who, when.
    refused: Option<(String, std::time::Instant)>,
    /// Streams to the computer (`ptxp local exec`, `ptxp local port`), by id.
    streams: HashMap<u64, streams::Slot>,
    /// Streams given up while their link was down: (id, client).
    abandoned: Vec<(u64, String)>,
}

impl Hub {
    /// The link that answers: the best-ranked of those alive.
    fn primary(&self) -> Option<&Conn> {
        self.links.iter().filter(|c| c.up()).max_by_key(|c| c.rank())
    }
    fn conn(&mut self, gen: u64) -> Option<&mut Conn> {
        self.links.iter_mut().find(|c| c.gen == gen)
    }
    /// How a link is named to people: its host, and its client id's start
    /// when another link has the same host (two configs on one computer).
    fn label(&self, c: &Conn) -> String {
        let n = c.who.name();
        if self.links.iter().any(|o| o.gen != c.gen && o.who.name() == n) && !c.who.client.is_empty() {
            format!("{n} ({})", &c.who.client[..c.who.client.len().min(6)])
        } else {
            n
        }
    }
    /// Tell every named client whether it answers now (only on a change).
    fn announce(&mut self) {
        let Some((pgen, pname)) = self.primary().map(|c| (c.gen, self.label(c))) else { return };
        for c in &self.links {
            if c.who.client.is_empty() || self.told.get(&c.gen) == Some(&pgen) {
                continue;
            }
            let role = if c.gen == pgen {
                super::protocol::LinkRole { link_role: "primary".into(), by: None }
            } else {
                super::protocol::LinkRole { link_role: "standby".into(), by: Some(pname.clone()) }
            };
            if let Ok(t) = serde_json::to_string(&role) {
                let _ = c.tx.send(Message::Text(t.into()));
            }
            self.told.insert(c.gen, pgen);
        }
    }
    /// Another link client, in one sentence (status, the context, doctor).
    fn competing(&self) -> Option<String> {
        if let Some((who, at)) = &self.refused {
            if at.elapsed() < Duration::from_secs(3600) {
                return Some(format!(
                    "a link from {who} was refused {} min ago: {}; stop it there (`ptxp link --stop`)",
                    at.elapsed().as_secs() / 60,
                    super::protocol::MACHINE_REFUSED
                ));
            }
        }
        let up: Vec<&Conn> = self.links.iter().filter(|c| c.up()).collect();
        if up.len() < 2 {
            return None;
        }
        let p = self.primary()?;
        let others: Vec<String> = up.iter().filter(|c| c.gen != p.gen).map(|c| self.label(c)).collect();
        Some(format!("{} computers are linked: {} answers, {} on standby", up.len(), self.label(p), others.join(", ")))
    }
}

/// The computer's answer, and the bytes of a binary one (`fs.pread`).
#[derive(Debug)]
pub struct Reply {
    pub resp: Response,
    pub data: Vec<u8>,
}

/// Why a request to the computer got no answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AskError {
    /// No /link right now.
    NotConnected,
    /// The /link that carried it closed.
    Gone,
    Timeout,
    /// It sent heartbeats, then stopped (a computer killed or asleep behind
    /// an edge that keeps the socket open).
    Quiet,
}

impl AskError {
    pub fn text(self) -> &'static str {
        match self {
            AskError::NotConnected => NOT_CONNECTED,
            AskError::Gone => "the computer went away",
            AskError::Timeout => "the computer did not answer in time",
            AskError::Quiet => "your computer stopped answering (no heartbeat): open a terminal with `ptxp attach` (or run `ptxp link`) on it",
        }
    }
}

/// One request to the computer over /link, waiting at most `wait`.
pub(crate) async fn ask(st: &State, op: Op, args: serde_json::Value, wait: Duration) -> Result<Reply, AskError> {
    let id = st.seq.fetch_add(1, Ordering::Relaxed) + 1;
    ask_as(st, id, op, args, wait, |_: &mut Hub, _: u64| {}).await.map(|(r, _)| r)
}

/// [`ask`] with the request id `id`; `on_send` runs under the hub's lock
/// as it goes out, with the link that carries it (a stream registers there).
async fn ask_as(st: &State, id: u64, op: Op, args: serde_json::Value, wait: Duration, on_send: impl FnOnce(&mut Hub, u64)) -> Result<(Reply, u64), AskError> {
    let (tx, mut rx) = oneshot::channel();
    // The link that carried it went quiet (and no other answers instead).
    let quiet = |hub: &Hub, g: u64| hub.links.iter().find(|c| c.gen == g).is_some_and(|c| !c.up());
    let g = {
        let mut hub = st.hub.lock().unwrap();
        if hub.links.is_empty() {
            return Err(AskError::NotConnected);
        }
        let Some((g, link)) = hub.primary().map(|c| (c.gen, c.tx.clone())) else { return Err(AskError::Quiet) };
        // A primary gone quiet hands over: the one answering now is told.
        hub.announce();
        let msg = serde_json::to_string(&Request { id, op, args }).unwrap_or_default();
        if link.send(Message::Text(msg.into())).is_err() {
            return Err(AskError::NotConnected);
        }
        hub.pending.insert(id, (g, tx));
        on_send(&mut hub, g);
        g
    };
    let deadline = tokio::time::Instant::now() + wait;
    let r = loop {
        tokio::select! {
            r = &mut rx => break r.map_err(|_| AskError::Gone),
            _ = tokio::time::sleep_until(deadline.min(tokio::time::Instant::now() + Duration::from_millis(250))) => {
                if tokio::time::Instant::now() >= deadline {
                    break Err(AskError::Timeout);
                }
                if quiet(&st.hub.lock().unwrap(), g) {
                    break Err(AskError::Quiet);
                }
            }
        }
    };
    if r.is_err() {
        st.hub.lock().unwrap().pending.remove(&id);
    }
    r.map(|r| (r, g))
}

/// The agent's request path as /mac uses it (macfs.rs).
pub(crate) struct LinkRemote(pub Arc<State>);

impl super::macfs::Remote for LinkRemote {
    fn call(&self, op: Op, args: serde_json::Value, wait: Duration) -> super::macfs::Pending {
        let st = self.0.clone();
        Box::pin(async move {
            match ask(&st, op, args, wait).await {
                Ok(r) if r.resp.ok => Ok((r.resp.result.unwrap_or(serde_json::Value::Null), r.data)),
                Ok(r) => Err(super::macfs::RemoteError::Answer(r.resp.error.unwrap_or_else(|| "failed".into()))),
                Err(e) => Err(super::macfs::RemoteError::Link(e)),
            }
        })
    }
    fn connected(&self) -> bool {
        self.0.computer_up()
    }
    fn quiet_for(&self) -> Option<Duration> {
        let hub = self.0.hub.lock().unwrap();
        // The link that answers, else the freshest of the quiet ones.
        match hub.primary() {
            Some(c) => c.beating.then(|| c.seen.elapsed()),
            None => hub.links.iter().filter(|c| c.beating).map(|c| c.seen.elapsed()).min(),
        }
    }
    fn link_gen(&self) -> u64 {
        self.0.hub.lock().unwrap().primary().map(|c| c.gen).unwrap_or(0)
    }
}

pub(crate) struct State {
    opts: Opts,
    hub: Mutex<Hub>,
    seq: AtomicU64,
    gens: AtomicU64,
    ports: watch::Receiver<Vec<u16>>,
    read: PortsFn,
    /// The heartbeat, with this boot's id.
    hb: String,
    /// A link event: the context file is rewritten at once.
    kick: Arc<tokio::sync::Notify>,
    /// What each connected computer forwards (its daemon pushes its table
    /// on `/ports`), by connection.
    tables: Mutex<HashMap<u64, super::table::Table>>,
    /// Shared ports (`ptxp share`) each computer asked to relay, by connection.
    relay_want: Mutex<HashMap<u64, Vec<u16>>>,
    /// The relays up: port → their accept tasks.
    relays: Mutex<HashMap<u16, Vec<tokio::task::JoinHandle<()>>>>,
    relay_kick: tokio::sync::Notify,
    /// `/mac`, when this agent serves it.
    macfs: std::sync::OnceLock<Arc<super::macfs::Core>>,
    /// `ptxp local port`: the computer's localhost ports on this box.
    rports: Mutex<streams::Forwards>,
    /// Terminals open on `/pty` now (an agent catching up waits for none).
    ptys: std::sync::atomic::AtomicUsize,
}

impl State {
    /// A computer is linked and alive: a /link, and no silence past
    /// [`super::protocol::COMPUTER_QUIET`] once it sent heartbeats (an edge
    /// may keep a killed computer's socket open).
    pub(crate) fn computer_up(&self) -> bool {
        self.hub.lock().unwrap().primary().is_some()
    }

    /// Another link client, in one sentence ([`Hub::competing`]).
    pub(crate) fn competing(&self) -> Option<String> {
        if let Some(p) = &self.opts.procfs {
            if let Some((pid, b)) = super::daemon::daemons_here(p).into_iter().next() {
                return Some(format!("a link daemon runs on this machine itself (pid {pid}, `ptxp link {b} --daemon`): stop it with `ptxp link --stop`; the user's computer runs the link"));
            }
        }
        self.hub.lock().unwrap().competing()
    }

    /// The tables computers pushed, newest connection first.
    fn tables(&self) -> Vec<super::table::Table> {
        let t = self.tables.lock().unwrap();
        let mut v: Vec<(u64, super::table::Table)> = t.iter().map(|(k, v)| (*k, v.clone())).collect();
        v.sort_by_key(|x| std::cmp::Reverse(x.0));
        v.into_iter().map(|(_, t)| t).collect()
    }
}

pub type PortsFn = Arc<dyn Fn() -> Vec<u16> + Send + Sync>;

pub struct Agent {
    opts: Opts,
    tcp: TcpListener,
    unix: UnixListener,
    recorder: Option<super::macfs::Recorder>,
}

impl Agent {
    /// Both listeners bound and the pidfile written: from here on the agent answers.
    pub async fn bind(opts: Opts) -> anyhow::Result<Agent> {
        // A restart races the old agent's exit (prepare kills one running a
        // replaced binary): retry the port for a few seconds. Still taken
        // after a second: its holder is judged once ([`super::takeover`]).
        let mut tries = 0;
        let mut judged = false;
        let tcp = loop {
            match TcpListener::bind(opts.listen).await {
                Ok(l) => break l,
                Err(e) if e.kind() == std::io::ErrorKind::AddrInUse && tries < 30 => {
                    tries += 1;
                    if tries >= 10 && !judged {
                        if let Some(t) = &opts.takeover {
                            judged = true;
                            match super::takeover::judge(t, opts.listen).await {
                                super::takeover::Holder::Live(pid) => return Err(AlreadyServed(pid).into()),
                                super::takeover::Holder::Stopped(_) => {
                                    tries = 0;
                                    continue;
                                }
                                super::takeover::Holder::Other(pid) => {
                                    if let Some(pid) = pid {
                                        eprintln!("{} :{} is held by pid {pid}, which is not this user's link agent: left alone", super::clock(), opts.listen.port());
                                    }
                                }
                            }
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                Err(e) => return Err(e).with_context(|| format!("listen on {}", opts.listen)),
            }
        };
        // Only now, holding the port, is a socket left at the path stale.
        let _ = std::fs::remove_file(&opts.socket);
        let unix = UnixListener::bind(&opts.socket).with_context(|| format!("listen on {}", opts.socket.display()))?;
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&opts.socket, std::fs::Permissions::from_mode(0o600))?;
        }
        if let Some(p) = &opts.pidfile {
            super::takeover::write_pidfile(p, std::process::id())?;
        }
        Ok(Agent { opts, tcp, unix, recorder: None })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.tcp.local_addr().expect("bound")
    }

    pub async fn serve(self) -> anyhow::Result<()> {
        self.serve_with(None).await
    }

    /// [`Agent::serve`], and the context file kept current while it runs.
    pub async fn serve_with(self, context: Option<super::agent_context::ContextOpts>) -> anyhow::Result<()> {
        let read: PortsFn = self.opts.ports.clone().unwrap_or_else(|| Arc::new(ports::read_ports));
        let (ptx, prx) = watch::channel(read());
        // One poller for every /ports subscriber; idle while none is connected
        // (State holds one receiver itself, and `status` reads afresh).
        let r2 = read.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_millis(PORTS_POLL_MS));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tick.tick().await;
                if ptx.receiver_count() <= 1 {
                    continue;
                }
                // Off the runtime's workers: a slow read never stalls a tunnel.
                let r3 = r2.clone();
                let Ok(now) = tokio::task::spawn_blocking(move || r3()).await else { continue };
                ptx.send_if_modified(|cur| {
                    if *cur != now {
                        *cur = now;
                        true
                    } else {
                        false
                    }
                });
            }
        });
        let st =
            Arc::new(State {
            opts: self.opts,
            hub: Mutex::default(),
            seq: AtomicU64::new(0),
            gens: AtomicU64::new(0),
            ports: prx,
            read,
            hb: super::protocol::heartbeat_with_build(&boot_id(), &ptxp_api::build::Build::this().label()),
            kick: Arc::new(tokio::sync::Notify::new()),
            tables: Mutex::default(),
            relay_want: Mutex::default(),
            relays: Mutex::default(),
            relay_kick: tokio::sync::Notify::new(),
            macfs: std::sync::OnceLock::new(),
            rports: streams::Forwards::new(),
            ptys: Default::default(),
        });
        tokio::spawn(catch_up(st.clone()));
        // Part of serving, not a task of its own: once this agent stops
        // serving it never writes its pid again.
        let pidfile = st.opts.pidfile.clone();
        let check = st.opts.pidfile_check;
        let keeper = async move {
            match pidfile {
                Some(p) => keep_pidfile(p, check).await,
                None => std::future::pending::<()>().await,
            }
        };
        tokio::spawn(relayer(st.clone()));
        tokio::spawn(streams::restore(st.clone()));
        if let Some(o) = st.opts.macfs.clone() {
            let core = super::macfs::Core::new(Arc::new(LinkRemote(st.clone())), o);
            core.set_recorder(self.recorder.clone());
            let _ = st.macfs.set(core.clone());
            tokio::spawn(super::macfs::run(core));
        }
        if let Some(mut o) = context {
            // A disk that is not saving is shown on the computer too
            // (agent_context::DiskAlarm): a `notify` over /link, as
            // `ptxp local notify` sends it.
            if o.notify.is_none() {
                let s4 = st.clone();
                o.notify = Some(Arc::new(move |title: String, body: String| {
                    let s4 = s4.clone();
                    Box::pin(async move {
                        matches!(ask(&s4, Op::Notify, serde_json::json!({ "title": title, "body": body }), Duration::from_secs(10)).await, Ok(r) if r.resp.ok)
                    })
                }));
            }
            let s3 = st.clone();
            let link: Arc<dyn Fn() -> super::agent_context::Link + Send + Sync> = Arc::new(move || super::agent_context::Link {
                connected: s3.computer_up(),
                ports: (s3.read)().into_iter().filter(|p| !not_forwarded(*p)).collect(),
                forwarded: s3.tables().into_iter().next().map(|t| t.ports).unwrap_or_default(),
                mac_fs: s3.macfs.get().is_some_and(|m| m.is_mounted()),
                competing: s3.competing(),
            });
            tokio::spawn(super::agent_context::run(o, link, st.kick.clone()));
        }
        let (tcp, unix) = (self.tcp, self.unix);
        let s2 = st.clone();
        let local = async move {
            loop {
                let (sock, _) = unix.accept().await?;
                tokio::spawn(serve_local(s2.clone(), sock));
            }
        };
        let remote = async move {
            loop {
                let (sock, _) = tcp.accept().await?;
                let _ = sock.set_nodelay(true);
                tokio::spawn(serve_http(st.clone(), sock));
            }
        };
        tokio::select! {
            r = local => r,
            r = remote => r,
            () = keeper => Ok(()),
        }
    }
}

// ── catching up with the box's ptxp ──────────────────────────────────────────

/// Where box builds live (`/usr/local/lib/ptxp/<sha>/ptxp`): an agent
/// running from there is the box's link agent.
const BOX_BUILDS: &str = "/usr/local/lib/ptxp/";

/// The box's ptxp became newer than this agent (the link brought it
/// current): the link's new features (`ptxp local exec` streaming, `ptxp
/// local port`) reach this box only once its agent runs that build. This
/// agent becomes it in place (same pid, its listeners bound again within a
/// moment; every connection redials) as soon as nothing would notice: no
/// terminal on `/pty` and no stream open, twice in a row 30 s apart. A box
/// with a window always open catches up at its next link prepare instead.
async fn catch_up(st: Arc<State>) {
    let Ok(me) = std::env::current_exe().and_then(|p| p.canonicalize()) else { return };
    if !me.starts_with(BOX_BUILDS) {
        return;
    }
    let mine = ptxp_api::build::Build::this();
    let mut idle_once = false;
    loop {
        tokio::time::sleep(Duration::from_secs(30)).await;
        let Ok(now) = std::fs::canonicalize(ptxp_api::spec::BOX_BIN) else { continue };
        if now == me {
            idle_once = false;
            continue;
        }
        let out = tokio::process::Command::new(&now).arg("--version").stdin(std::process::Stdio::null()).output();
        let theirs = match tokio::time::timeout(Duration::from_secs(10), out).await {
            Ok(Ok(o)) => ptxp_api::build::Build::parse_version_line(&String::from_utf8_lossy(&o.stdout)),
            _ => None,
        };
        if !theirs.as_ref().is_some_and(|t| t.newer_than(&mine)) {
            continue;
        }
        let idle = st.ptys.load(Ordering::Relaxed) == 0 && st.hub.lock().unwrap().streams.is_empty();
        if !idle {
            idle_once = false;
            continue;
        }
        if !std::mem::replace(&mut idle_once, true) {
            continue;
        }
        let to = theirs.map(|t| t.label()).unwrap_or_default();
        eprintln!("{} this agent runs ptxp {}, the box's is {to}: becoming it (no window or stream is open)", super::clock(), mine.label());
        use std::os::unix::process::CommandExt as _;
        let err = std::process::Command::new(&now).args(std::env::args_os().skip(1)).exec();
        eprintln!("{} becoming ptxp {to} failed: {err}", super::clock());
    }
}

/// The pidfile names this agent while it holds the port: put back when it
/// is gone or names another pid (a cleanup of /tmp; prepare removes it
/// whenever it finds no agent there, and then never found this one again).
async fn keep_pidfile(path: PathBuf, every: Duration) {
    let me = std::process::id();
    loop {
        tokio::time::sleep(every).await;
        if super::takeover::read_pidfile(&path) != Some(me) {
            match super::takeover::write_pidfile(&path, me) {
                Ok(()) => eprintln!("{} {} was gone or named another pid: this agent's again", super::clock(), path.display()),
                Err(e) => eprintln!("{} {}: {e}", super::clock(), path.display()),
            }
        }
    }
}

// ── :47000 ───────────────────────────────────────────────────────────────────

pub(crate) struct Head {
    pub method: String,
    pub path: String,
    pub query: String,
    pub headers: Vec<(String, String)>,
}

impl Head {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
    pub fn param(&self, name: &str) -> Option<&str> {
        self.query.split('&').find_map(|kv| kv.strip_prefix(name)?.strip_prefix('='))
    }
}

/// The request head up to the blank line, and whatever followed it in the same read.
pub(crate) fn parse_head(buf: &[u8]) -> Option<(Head, usize)> {
    let end = buf.windows(4).position(|w| w == b"\r\n\r\n")? + 4;
    let text = std::str::from_utf8(&buf[..end]).ok()?;
    let mut lines = text.split("\r\n");
    let mut first = lines.next()?.split(' ');
    let (method, target) = (first.next()?.to_string(), first.next()?);
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let headers = lines.filter_map(|l| l.split_once(':')).map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string())).collect();
    Some((Head { method, path: path.to_string(), query: query.to_string(), headers }, end))
}

/// Constant time in the secret's length; whitespace around either is ignored.
/// `got` is the secret in `secret_file`, or any in the `secrets/` folder
/// beside it (one per linked computer). Each compared in constant time.
/// The file that held it, None when none did (a `secrets/` one is kept
/// fresh while its computer is linked).
pub(crate) fn secret_match(got: Option<&str>, secret_file: &Path) -> Option<PathBuf> {
    let got = got.unwrap_or("").trim().as_bytes();
    if got.is_empty() {
        return None;
    }
    let same = |want: &[u8]| {
        let want = want.trim_ascii();
        !want.is_empty() && got.len() == want.len() && got.iter().zip(want).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
    };
    let mut hit = std::fs::read(secret_file).is_ok_and(|w| same(&w)).then(|| secret_file.to_path_buf());
    if let Some(dir) = secret_file.parent().map(|d| d.join("secrets")) {
        for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            // Every file is read and compared: no early exit to time.
            if std::fs::read(e.path()).is_ok_and(|w| same(&w)) {
                hit = Some(e.path());
            }
        }
    }
    hit
}

pub(crate) async fn reply(mut sock: TcpStream, status: &str, body: &str) {
    let msg = format!("HTTP/1.1 {status}\r\ncontent-type: text/plain\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
    let _ = sock.write_all(msg.as_bytes()).await;
    let _ = sock.shutdown().await;
}

/// The request head (and what followed it in the same read), within
/// [`HEAD_MAX`] and [`HEAD_TIMEOUT`].
pub(crate) async fn read_head(sock: &mut TcpStream) -> Option<(Head, Vec<u8>)> {
    let mut buf = Vec::with_capacity(2048);
    let head = tokio::time::timeout(HEAD_TIMEOUT, async {
        let mut chunk = [0u8; 2048];
        loop {
            let n = sock.read(&mut chunk).await.ok()?;
            if n == 0 {
                return None;
            }
            buf.extend_from_slice(&chunk[..n]);
            if let Some(h) = parse_head(&buf) {
                return Some(h);
            }
            if buf.len() > HEAD_MAX {
                return None;
            }
        }
    })
    .await;
    let Ok(Some((head, used))) = head else { return None };
    Some((head, buf[used..].to_vec()))
}

async fn serve_http(st: Arc<State>, mut sock: TcpStream) {
    let Some((head, rest)) = read_head(&mut sock).await else { return };

    if head.method == "GET" && head.path == "/health" {
        return reply(sock, "200 OK", "ok\n").await;
    }
    // The subprotocol carrier is echoed in the 101, as the protocol requires.
    let proto = head.header("sec-websocket-protocol").and_then(|v| v.split(',').map(str::trim).find(|p| p.starts_with(SECRET_PROTOCOL))).map(String::from);
    let got = head.header(SECRET_HEADER).or_else(|| proto.as_deref().and_then(|p| p.strip_prefix(SECRET_PROTOCOL)));
    let Some(matched) = secret_match(got, &st.opts.secret) else {
        return reply(sock, "401 Unauthorized", "the link secret is missing or wrong\n").await;
    };
    let is_ws = head.header("upgrade").is_some_and(|u| u.eq_ignore_ascii_case("websocket"));
    let Some(key) = head.header("sec-websocket-key").filter(|_| is_ws) else {
        let known = matches!(head.path.as_str(), "/tcp" | "/ports" | "/link" | "/pty" | "/mux");
        return reply(sock, if known { "426 Upgrade Required" } else { "404 Not Found" }, "").await;
    };
    let accept = tokio_tungstenite::tungstenite::handshake::derive_accept_key(key.as_bytes());

    match head.path.as_str() {
        "/tcp" => {
            let port = head.param("port").and_then(|p| p.parse::<u16>().ok()).filter(|p| *p != 0 && *p != AGENT_PORT);
            let Some(port) = port else { return reply(sock, "400 Bad Request", "port=1..65535, not the agent's\n").await };
            // Connect before the upgrade: a port with nothing on it is a 502
            // the computer can tell apart from a broken link.
            let Some(up) = dial(port).await else { return reply(sock, "502 Bad Gateway", "nothing listens on that port\n").await };
            let Some(ws) = upgrade(sock, &accept, proto.as_deref(), rest).await else { return };
            tunnel::pump(ws, up).await;
        }
        "/ports" => {
            let v2 = head.param("v") == Some("2");
            let Some(ws) = upgrade(sock, &accept, proto.as_deref(), rest).await else { return };
            serve_ports(st, ws, v2).await;
        }
        "/mux" => {
            let _ = sock.set_nodelay(true);
            let Some(ws) = upgrade(sock, &accept, proto.as_deref(), rest).await else { return };
            let dial: super::mux::Dial = Arc::new(|p| Box::pin(async move { if p == 0 || p == AGENT_PORT { None } else { dial(p).await } }));
            super::mux::serve(ws, dial, st.hb.clone(), st.opts.heartbeat).await;
        }
        "/link" => {
            let Some(ws) = upgrade(sock, &accept, proto.as_deref(), rest).await else { return };
            let who = super::protocol::LinkClient::parse(&head.query);
            // The shared file is every computer's; only its own is kept fresh.
            let mine = (matched != st.opts.secret).then_some(matched);
            serve_link(st, ws, who, mine).await;
        }
        "/pty" => {
            let dim = |k: &str, d: u16| head.param(k).and_then(|v| v.parse::<u16>().ok()).filter(|v| (1..=1000).contains(v)).unwrap_or(d);
            let (cols, rows) = (dim("cols", 80), dim("rows", 24));
            let _ = sock.set_nodelay(true);
            let Some(ws) = upgrade(sock, &accept, proto.as_deref(), rest).await else { return };
            st.ptys.fetch_add(1, Ordering::Relaxed);
            super::pty::serve(ws, cols, rows).await;
            st.ptys.fetch_sub(1, Ordering::Relaxed);
        }
        _ => reply(sock, "404 Not Found", "").await,
    }
}

/// Connects in progress per box port at most: a burst of new connections
/// (a page load through the mux arrives all at once) never floods a
/// server's listen backlog (Python's http.server has 5), whose dropped SYNs
/// the kernel retries only after 1 s, then 3 s.
const DIALS_PER_PORT: usize = 8;

fn dial_permits(port: u16) -> Arc<tokio::sync::Semaphore> {
    static M: std::sync::OnceLock<Mutex<HashMap<u16, Arc<tokio::sync::Semaphore>>>> = std::sync::OnceLock::new();
    let mut m = M.get_or_init(Mutex::default).lock().unwrap();
    m.retain(|_, s| Arc::strong_count(s) > 1 || s.available_permits() < DIALS_PER_PORT);
    m.entry(port).or_insert_with(|| Arc::new(tokio::sync::Semaphore::new(DIALS_PER_PORT))).clone()
}

/// Loopback first (almost every server answers there): the listener table
/// is read only when both refuse. A refused port fails at once; a full
/// backlog gets the kernel's SYN retries (10 s).
async fn dial(port: u16) -> Option<TcpStream> {
    let permits = dial_permits(port);
    let _p = permits.acquire().await.ok()?;
    // Paced by the server's accept queue: a full one drops the SYN, and the
    // kernel retries it only after a second (2 s of waiting at most).
    for _ in 0..400 {
        // The other connects to this port now in flight take room too.
        let others = (DIALS_PER_PORT - permits.available_permits()).saturating_sub(1) as u32;
        if ports::accept_room(port).is_none_or(|room| room > others) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let try_at = |ip: std::net::IpAddr| async move { tokio::time::timeout(Duration::from_secs(10), TcpStream::connect(SocketAddr::new(ip, port))).await.ok()?.ok() };
    for ip in ports::LOOPBACK {
        if let Some(s) = try_at(ip).await {
            return Some(s);
        }
    }
    let more = tokio::task::spawn_blocking(move || ports::bound_addrs(port)).await.unwrap_or_default();
    for ip in more {
        if let Some(s) = try_at(ip).await {
            return Some(s);
        }
    }
    None
}

pub(crate) async fn upgrade(mut sock: TcpStream, accept: &str, proto: Option<&str>, rest: Vec<u8>) -> Option<WebSocketStream<TcpStream>> {
    let proto = proto.map(|p| format!("sec-websocket-protocol: {p}\r\n")).unwrap_or_default();
    let res = format!(
        "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: {accept}\r\n{proto}\r\n"
    );
    sock.write_all(res.as_bytes()).await.ok()?;
    Some(WebSocketStream::from_partially_read(sock, rest, Role::Server, Some(ws_config())).await)
}

/// The `/ports?v=2` message for `ports`: who listens (asked of /proc only
/// for sockets not seen before) and the box's ephemeral range.
async fn ports_msg(ports: &[u16], known: &mut HashMap<u16, (u64, super::protocol::Listener)>) -> String {
    let (p2, k2) = (ports.to_vec(), known.clone());
    let described = tokio::task::spawn_blocking(move || ports::describe(&p2, &k2)).await.unwrap_or_default();
    known.clear();
    for (ino, l) in &described {
        known.insert(l.port, (*ino, l.clone()));
    }
    let msg = super::protocol::PortsMsg { ports: described.into_iter().map(|(_, l)| l).collect(), eph: ports::ephemeral_range() };
    serde_json::to_string(&msg).unwrap_or_else(|_| "[]".into())
}

async fn serve_ports(st: Arc<State>, ws: WebSocketStream<TcpStream>, v2: bool) {
    let conn = st.gens.fetch_add(1, Ordering::Relaxed) + 1;
    let mut known = HashMap::new();
    let mut rx = st.ports.clone();
    // The poller skips ticks while nobody listens, so the channel's value can
    // be from long ago: start from a fresh read, and take the channel's
    // value only once the poller changes it. (Reading it right after the
    // fresh list sent the stale one: a port that had just opened was
    // forwarded, dropped and forwarded again, notification twice.)
    rx.borrow_and_update();
    let mut now = (st.read)();
    let (mut tx, mut inbound) = ws.split();
    let mut last: Option<Vec<u16>> = None;
    // The first beat right after the first list: a connection made just as
    // the box stops must not go 15 s without proving anything.
    let mut beat = tokio::time::interval(st.opts.heartbeat);
    beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // The cleanup record: read on every heartbeat, sent when it changed (v2 only).
    let clean_file = st.opts.clean.clone().filter(|_| v2);
    let mut clean_sent: Option<super::cleanup::Record> = None;
    loop {
        if last.as_ref() != Some(&now) {
            let text = if v2 { ports_msg(&now, &mut known).await } else { serde_json::to_string(&now).unwrap_or_else(|_| "[]".into()) };
            if tx.send(Message::Text(text.into())).await.is_err() {
                break;
            }
            last = Some(now.clone());
        }
        if let Some(rec) = clean_file.as_deref().and_then(super::cleanup::Record::read).filter(|r| clean_sent.as_ref() != Some(r)) {
            let text = serde_json::to_string(&super::cleanup::CleanMsg { clean: rec.clone() }).unwrap_or_default();
            if tx.send(Message::Text(text.into())).await.is_err() {
                break;
            }
            clean_sent = Some(rec);
        }
        tokio::select! {
            r = rx.changed() => {
                if r.is_err() {
                    break;
                }
                now = rx.borrow_and_update().clone();
            }
            _ = beat.tick() => if tx.send(Message::Text(st.hb.clone().into())).await.is_err() { break },
            m = inbound.next() => match m {
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                // The computer's table: where this box's ports are on it.
                Some(Ok(Message::Text(t))) => {
                    if let Ok(f) = serde_json::from_str::<super::protocol::Forwarded>(&t) {
                        st.tables.lock().unwrap().insert(conn, f.forwarded);
                        st.kick.notify_one();
                    } else if let Ok(r) = serde_json::from_str::<super::protocol::Relay>(&t) {
                        st.relay_want.lock().unwrap().insert(conn, r.relay);
                        st.relay_kick.notify_one();
                    }
                }
                Some(Ok(_)) => {} // pings are answered by tungstenite
            },
        }
    }
    if st.tables.lock().unwrap().remove(&conn).is_some() {
        st.kick.notify_one();
    }
    if st.relay_want.lock().unwrap().remove(&conn).is_some() {
        st.relay_kick.notify_one();
    }
}

/// Keep a relay on the box's own addresses for every shared port whose
/// server listens on loopback only (the preview proxy connects to the box's
/// address, so `ptxp share` of a dev server on 127.0.0.1 would answer 502).
/// Checked every 2 s and whenever a computer changes its list.
async fn relayer(st: Arc<State>) {
    loop {
        let want: std::collections::BTreeSet<u16> = st.relay_want.lock().unwrap().values().flatten().copied().filter(|p| *p != AGENT_PORT && *p != 0).collect();
        let need: Vec<(u16, bool)> = {
            let w = want.clone();
            tokio::task::spawn_blocking(move || w.into_iter().map(|p| (p, ports::loopback_only(p))).collect()).await.unwrap_or_default()
        };
        {
            let mut r = st.relays.lock().unwrap();
            r.retain(|p, tasks| {
                let keep = need.iter().any(|(q, lo)| q == p && *lo);
                if !keep {
                    tasks.iter().for_each(|t| t.abort());
                }
                keep
            });
        }
        for (p, lo) in need {
            if !lo || st.relays.lock().unwrap().contains_key(&p) {
                continue;
            }
            let mut tasks = Vec::new();
            for ip in ports::local_v4() {
                let Ok(l) = TcpListener::bind((ip, p)).await else { continue };
                tasks.push(tokio::spawn(async move {
                    while let Ok((mut c, _)) = l.accept().await {
                        tokio::spawn(async move {
                            if let Some(mut up) = dial(p).await {
                                let _ = tokio::io::copy_bidirectional(&mut c, &mut up).await;
                            }
                        });
                    }
                }));
            }
            if !tasks.is_empty() {
                eprintln!("{} relaying shared port {p} from the box's address to its loopback server", super::clock());
                st.relays.lock().unwrap().insert(p, tasks);
            }
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(2)) => {}
            _ = st.relay_kick.notified() => {}
        }
    }
}

/// Ticks every `every`, the first one after a full period (the connection
/// just carried its first message).
fn beats(every: Duration) -> tokio::time::Interval {
    let mut i = tokio::time::interval_at(tokio::time::Instant::now() + every, every);
    i.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    i
}

/// A link refused: the client says it runs on a machine (a machine never
/// links a machine, nor itself; this build's daemon will not start on one).
fn refused_link(who: &super::protocol::LinkClient) -> bool {
    who.machine
}

/// While a link is up, its secret file stays fresh: prepare prunes only the
/// secrets of computers gone a week, never a live one's.
const SECRET_TOUCH: Duration = Duration::from_secs(3600);

fn touch(path: &Path) {
    if let Ok(f) = std::fs::OpenOptions::new().append(true).open(path) {
        let _ = f.set_modified(std::time::SystemTime::now());
    }
}

async fn serve_link(st: Arc<State>, ws: WebSocketStream<TcpStream>, who: super::protocol::LinkClient, secret: Option<PathBuf>) {
    let id = st.gens.fetch_add(1, Ordering::Relaxed) + 1;
    if refused_link(&who) {
        eprintln!("{} refused a link from {}: {}", super::clock(), who.name(), super::protocol::MACHINE_REFUSED);
        st.hub.lock().unwrap().refused = Some((who.name(), std::time::Instant::now()));
        st.kick.notify_one();
        let mut ws = ws;
        let _ = ws.close(Some(CloseFrame { code: CloseCode::Library(super::protocol::CLOSE_REFUSED), reason: super::protocol::MACHINE_REFUSED.into() })).await;
        return;
    }
    let (out, mut queue) = mpsc::unbounded_channel::<Message>();
    let hb_out = out.clone();
    let name = who.name();
    let replaced: Vec<Conn> = {
        let mut hub = st.hub.lock().unwrap();
        // Only the same client's older link goes: the same computer and
        // config, whose pidfile lock allows one daemon, so that one is dead.
        // Older daemons name nothing: those replace each other, as before.
        let (gone, keep): (Vec<Conn>, Vec<Conn>) = std::mem::take(&mut hub.links).into_iter().partition(|c| c.who.client == who.client);
        hub.links = keep;
        hub.links.push(Conn { gen: id, tx: out, who: who.clone(), seen: std::time::Instant::now(), beating: false });
        for c in &gone {
            hub.told.remove(&c.gen);
        }
        hub.announce();
        gone
    };
    for old in replaced {
        let why = if who.client.is_empty() { "replaced".to_string() } else { format!("replaced by a newer link from {name}") };
        let _ = old.tx.send(Message::Close(Some(CloseFrame { code: CloseCode::Library(super::protocol::CLOSE_REPLACED), reason: why.into() })));
    }
    if let Some(p) = &secret {
        touch(p);
    }
    // Commands the box gave up on while this computer was away stop there now.
    let stale = st.hub.lock().unwrap().abandoned_for(&who.client);
    for sid in stale {
        let _ = hb_out.send(super::stream::msg(super::stream::CLOSE, sid, b"abort"));
    }
    st.kick.notify_one();
    let (mut tx, mut rx) = ws.split();
    let writer = async {
        while let Some(m) = queue.recv().await {
            let close = matches!(m, Message::Close(_));
            if tx.send(m).await.is_err() || close {
                break;
            }
        }
    };
    let reader = async {
        while let Some(Ok(m)) = rx.next().await {
            if let Some(c) = st.hub.lock().unwrap().conn(id) {
                c.seen = std::time::Instant::now();
            }
            let reply = match m {
                Message::Text(t) if super::protocol::parse_heartbeat(&t).is_some() => {
                    if let Some(c) = st.hub.lock().unwrap().conn(id) {
                        c.beating = true;
                    }
                    continue;
                }
                Message::Text(t) => serde_json::from_str::<Response>(&t).ok().map(|resp| Reply { resp, data: Vec::new() }),
                Message::Binary(b) if super::stream::parse(&b).is_some() => {
                    if let Some((kind, sid, p)) = super::stream::parse(&b) {
                        st.hub.lock().unwrap().route(sid, kind, p);
                    }
                    continue;
                }
                Message::Binary(b) => match super::protocol::parse_bin_frame(&b) {
                    Some((resp, data)) => Some(Reply { resp, data: data.to_vec() }),
                    None => serde_json::from_slice::<Response>(&b).ok().map(|resp| Reply { resp, data: Vec::new() }),
                },
                Message::Close(_) => break,
                _ => continue,
            };
            let Some(r) = reply else { continue };
            if let Some((_, waiter)) = st.hub.lock().unwrap().pending.remove(&r.resp.id) {
                let _ = waiter.send(r);
            }
        }
    };
    let heart = async {
        let _ = hb_out.send(Message::Text(st.hb.clone().into()));
        let mut beat = beats(st.opts.heartbeat);
        let mut touched = std::time::Instant::now();
        loop {
            beat.tick().await;
            if hb_out.send(Message::Text(st.hb.clone().into())).is_err() {
                break;
            }
            // A computer silent this long is gone (killed, asleep behind an
            // edge that keeps its socket open): its link goes, so it is not
            // listed (or counted as competing) for ever.
            if st.hub.lock().unwrap().conn(id).is_some_and(|c| c.beating && c.seen.elapsed() > 3 * super::protocol::COMPUTER_QUIET) {
                break;
            }
            if touched.elapsed() > SECRET_TOUCH {
                touched = std::time::Instant::now();
                if let Some(p) = &secret {
                    touch(p);
                }
            }
        }
    };
    tokio::select! { _ = writer => {}, _ = reader => {}, _ = heart => {} }
    // Requests carried by this connection get no answer now: say so at once
    // (a replaced one too, not after the 120 s timeout).
    let mut hub = st.hub.lock().unwrap();
    hub.lose(id);
    let before = hub.links.len();
    hub.links.retain(|c| c.gen != id);
    hub.told.remove(&id);
    if hub.links.len() != before {
        // A standby answers now: it is told so.
        hub.announce();
        st.kick.notify_one();
    }
    let gone: Vec<u64> = hub.pending.iter().filter(|(_, (g, _))| *g == id).map(|(k, _)| *k).collect();
    for k in gone {
        if let Some((_, w)) = hub.pending.remove(&k) {
            let _ = w.send(Reply { resp: Response::err(k, "the computer went away"), data: Vec::new() });
        }
    }
}

// ── the unix socket ──────────────────────────────────────────────────────────

pub(crate) const NOT_CONNECTED: &str = "your computer is not connected: open a terminal with `ptxp attach` (or run `ptxp link`) on it";

async fn serve_local(st: Arc<State>, sock: UnixStream) {
    let (r, mut w) = sock.into_split();
    let mut r = BufReader::new(r).take(LINE_MAX);
    let mut line = String::new();
    loop {
        line.clear();
        match r.read_line(&mut line).await {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
        r.set_limit(LINE_MAX);
        // A stream: the socket is the command's from here on.
        if let Ok(q) = serde_json::from_str::<Request>(line.trim()) {
            if q.op == Op::ExecStream {
                r.set_limit(u64::MAX);
                return streams::exec(st, r, w, q).await;
            }
        }
        let res = handle_local(&st, &line).await;
        let mut text = serde_json::to_string(&res).unwrap_or_else(|_| r#"{"ok":false,"error":"unencodable answer"}"#.into());
        text.push('\n');
        if w.write_all(text.as_bytes()).await.is_err() {
            return;
        }
    }
}

async fn handle_local(st: &Arc<State>, line: &str) -> Response {
    let q: Request = match serde_json::from_str(line.trim()) {
        Ok(q) => q,
        Err(e) => return Response::err(0, format!("bad request: {e}")),
    };
    if q.op == Op::Status {
        let connected = st.computer_up();
        let ports: Vec<u16> = (st.read)().into_iter().filter(|p| !not_forwarded(*p)).collect();
        let tables = st.tables();
        // Box port → this computer's port, from the newest computer's table.
        let forwarded: serde_json::Map<String, serde_json::Value> = tables.first().map(|t| t.ports.iter().map(|r| (r.box_port.to_string(), json!(r.local_port))).collect()).unwrap_or_default();
        let mac_fs = st.macfs.get().is_some_and(|m| m.is_mounted());
        let computers: Vec<serde_json::Value> = {
            let hub = st.hub.lock().unwrap();
            let p = hub.primary().map(|c| c.gen);
            hub.links.iter().map(|c| json!({ "name": hub.label(c), "answers": Some(c.gen) == p, "up": c.up() })).collect()
        };
        let mut v = json!({ "connected": connected, "ports": ports, "tables": tables, "mac_fs": mac_fs, "computers": computers, "local_ports": streams::forwards(st) });
        if let Some(c) = st.competing() {
            v["competing"] = json!(c);
        }
        if !tables.is_empty() {
            v["forwarded"] = serde_json::Value::Object(forwarded);
        }
        return Response::ok(0, v);
    }
    if q.op == Op::LocalPort {
        return streams::local_port(st, &q.args).await;
    }
    if q.op == Op::TcpOpen {
        return Response::err(0, "tcp.open is the agent's own (ptxp local port)");
    }
    if q.op == Op::MacfsStatus {
        let v = match st.macfs.get() {
            Some(m) => m.status_fresh().await,
            None => json!({ "mounted": false, "why": "/mac is not served by this agent" }),
        };
        return Response::ok(0, v);
    }
    match ask(st, q.op, q.args, q.op.timeout()).await {
        Ok(Reply { mut resp, data }) => {
            resp.id = 0;
            // A binary answer over the line protocol: its bytes as base64.
            if !data.is_empty() || (resp.ok && matches!(q.op, Op::FsPread | Op::ClipboardRead)) {
                use base64::Engine as _;
                let mut v = resp.result.take().unwrap_or_else(|| json!({}));
                v["b64"] = json!(base64::engine::general_purpose::STANDARD.encode(&data));
                resp.result = Some(v);
            }
            resp
        }
        Err(e) => Response::err(0, e.text()),
    }
}
