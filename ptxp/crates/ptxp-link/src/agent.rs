//! The box's side (`ptxp agent`, hidden): runs as dev on the box.
//!
//! One listener on :47000, reached from this computer through the box's
//! private preview, and the unix socket for processes on the box:
//!   GET /health          `ok` (no secret: prepare and probes use it)
//!   /tcp?port=N          raw TCP to the box's port N (tunnel.rs)
//!   /ports               the listening ports, pushed when they change
//!   /link                the computer's request channel; the newest wins
//!   /pty?cols=C&rows=R   a terminal: a new shell on a PTY (pty.rs)
//! Every route but /health needs the link secret, re-read per request so a
//! re-prepare rotates it without a restart, compared in constant time.
//! It also keeps this box's `/run/pt/context.md` current (agent_context.rs).
use super::protocol::{
    boot_id, heartbeat, not_forwarded, ws_config, Op, Request, Response, AGENT_PIDFILE, AGENT_PORT, HEARTBEAT_MS, PORTS_POLL_MS, SECRET_HEADER,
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
        }
    }
}

/// Serve :47000 (WebSocket routes, the secret checked in constant time)
/// and [`super::protocol::SOCKET_PATH`] (0600) until killed.
pub async fn run() -> anyhow::Result<()> {
    run_with(Some(super::agent_context::ContextOpts::default())).await
}

/// [`run`], with the context writer's options (the `ptxp` binary passes
/// the API facts; None writes no context file).
pub async fn run_with(context: Option<super::agent_context::ContextOpts>) -> anyhow::Result<()> {
    let agent = Agent::bind(Opts::default()).await?;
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

/// The computer's request channel: which connection is current, and the
/// requests waiting on it (each tagged with the connection that carried it).
#[derive(Default)]
struct Hub {
    link: Option<(u64, mpsc::UnboundedSender<Message>)>,
    pending: HashMap<u64, (u64, oneshot::Sender<Response>)>,
}

struct State {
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
}

pub type PortsFn = Arc<dyn Fn() -> Vec<u16> + Send + Sync>;

pub struct Agent {
    opts: Opts,
    tcp: TcpListener,
    unix: UnixListener,
}

impl Agent {
    /// Both listeners bound and the pidfile written: from here on the agent answers.
    pub async fn bind(opts: Opts) -> anyhow::Result<Agent> {
        // A restart races the old agent's exit (prepare kills one running a
        // replaced binary): retry the port for a few seconds.
        let mut tries = 0;
        let tcp = loop {
            match TcpListener::bind(opts.listen).await {
                Ok(l) => break l,
                Err(e) if e.kind() == std::io::ErrorKind::AddrInUse && tries < 30 => {
                    tries += 1;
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
            let tmp = p.with_extension("pid.new");
            std::fs::write(&tmp, format!("{}\n", std::process::id()))?;
            std::fs::rename(&tmp, p)?;
        }
        Ok(Agent { opts, tcp, unix })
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
            hb: heartbeat(&boot_id()),
            kick: Arc::new(tokio::sync::Notify::new()),
        });
        if let Some(o) = context {
            let s3 = st.clone();
            let link: Arc<dyn Fn() -> super::agent_context::Link + Send + Sync> = Arc::new(move || super::agent_context::Link {
                connected: s3.hub.lock().unwrap().link.is_some(),
                ports: (s3.read)().into_iter().filter(|p| !not_forwarded(*p)).collect(),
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
pub(crate) fn secret_ok(got: Option<&str>, secret_file: &Path) -> bool {
    let got = got.unwrap_or("").trim().as_bytes();
    if got.is_empty() {
        return false;
    }
    let same = |want: &[u8]| {
        let want = want.trim_ascii();
        !want.is_empty() && got.len() == want.len() && got.iter().zip(want).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
    };
    let mut ok = std::fs::read(secret_file).is_ok_and(|w| same(&w));
    if let Some(dir) = secret_file.parent().map(|d| d.join("secrets")) {
        for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            // Every file is read and compared: no early exit to time.
            ok |= std::fs::read(e.path()).is_ok_and(|w| same(&w));
        }
    }
    ok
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
    if !secret_ok(got, &st.opts.secret) {
        return reply(sock, "401 Unauthorized", "the link secret is missing or wrong\n").await;
    }
    let is_ws = head.header("upgrade").is_some_and(|u| u.eq_ignore_ascii_case("websocket"));
    let Some(key) = head.header("sec-websocket-key").filter(|_| is_ws) else {
        let known = matches!(head.path.as_str(), "/tcp" | "/ports" | "/link" | "/pty");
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
            let Some(ws) = upgrade(sock, &accept, proto.as_deref(), rest).await else { return };
            serve_ports(st, ws).await;
        }
        "/link" => {
            let Some(ws) = upgrade(sock, &accept, proto.as_deref(), rest).await else { return };
            serve_link(st, ws).await;
        }
        "/pty" => {
            let dim = |k: &str, d: u16| head.param(k).and_then(|v| v.parse::<u16>().ok()).filter(|v| (1..=1000).contains(v)).unwrap_or(d);
            let (cols, rows) = (dim("cols", 80), dim("rows", 24));
            let _ = sock.set_nodelay(true);
            let Some(ws) = upgrade(sock, &accept, proto.as_deref(), rest).await else { return };
            super::pty::serve(ws, cols, rows).await;
        }
        _ => reply(sock, "404 Not Found", "").await,
    }
}

/// Loopback first (almost every server answers there): the listener table
/// is read only when both refuse.
async fn dial(port: u16) -> Option<TcpStream> {
    let try_at = |ip: std::net::IpAddr| async move { tokio::time::timeout(Duration::from_secs(3), TcpStream::connect(SocketAddr::new(ip, port))).await.ok()?.ok() };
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

async fn serve_ports(st: Arc<State>, ws: WebSocketStream<TcpStream>) {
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
    loop {
        if last.as_ref() != Some(&now) {
            let text = serde_json::to_string(&now).unwrap_or_else(|_| "[]".into());
            if tx.send(Message::Text(text.into())).await.is_err() {
                return;
            }
            last = Some(now.clone());
        }
        tokio::select! {
            r = rx.changed() => {
                if r.is_err() {
                    return;
                }
                now = rx.borrow_and_update().clone();
            }
            _ = beat.tick() => if tx.send(Message::Text(st.hb.clone().into())).await.is_err() { return },
            m = inbound.next() => match m {
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return,
                Some(Ok(_)) => {} // pings are answered by tungstenite
            },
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

async fn serve_link(st: Arc<State>, ws: WebSocketStream<TcpStream>) {
    let id = st.gens.fetch_add(1, Ordering::Relaxed) + 1;
    let (out, mut queue) = mpsc::unbounded_channel::<Message>();
    let hb_out = out.clone();
    let old = st.hub.lock().unwrap().link.replace((id, out));
    if let Some((_, old)) = old {
        let _ = old.send(Message::Close(Some(CloseFrame { code: CloseCode::Library(4000), reason: "replaced".into() })));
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
            let text = match m {
                Message::Text(t) => t.to_string(),
                Message::Binary(b) => String::from_utf8_lossy(&b).into_owned(),
                Message::Close(_) => break,
                _ => continue,
            };
            let Ok(r) = serde_json::from_str::<Response>(&text) else { continue };
            if let Some((_, waiter)) = st.hub.lock().unwrap().pending.remove(&r.id) {
                let _ = waiter.send(r);
            }
        }
    };
    let heart = async {
        let _ = hb_out.send(Message::Text(st.hb.clone().into()));
        let mut beat = beats(st.opts.heartbeat);
        loop {
            beat.tick().await;
            if hb_out.send(Message::Text(st.hb.clone().into())).is_err() {
                break;
            }
        }
    };
    tokio::select! { _ = writer => {}, _ = reader => {}, _ = heart => {} }
    // Requests carried by this connection get no answer now: say so at once
    // (a replaced one too, not after the 120 s timeout).
    let mut hub = st.hub.lock().unwrap();
    if hub.link.as_ref().is_some_and(|(g, _)| *g == id) {
        hub.link = None;
        st.kick.notify_one();
    }
    let gone: Vec<u64> = hub.pending.iter().filter(|(_, (g, _))| *g == id).map(|(k, _)| *k).collect();
    for k in gone {
        if let Some((_, w)) = hub.pending.remove(&k) {
            let _ = w.send(Response::err(k, "the computer went away"));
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
        let res = handle_local(&st, &line).await;
        let mut text = serde_json::to_string(&res).unwrap_or_else(|_| r#"{"ok":false,"error":"unencodable answer"}"#.into());
        text.push('\n');
        if w.write_all(text.as_bytes()).await.is_err() {
            return;
        }
    }
}

async fn handle_local(st: &State, line: &str) -> Response {
    let q: Request = match serde_json::from_str(line.trim()) {
        Ok(q) => q,
        Err(e) => return Response::err(0, format!("bad request: {e}")),
    };
    if q.op == Op::Status {
        let connected = st.hub.lock().unwrap().link.is_some();
        let ports: Vec<u16> = (st.read)().into_iter().filter(|p| !not_forwarded(*p)).collect();
        return Response::ok(0, json!({ "connected": connected, "ports": ports }));
    }
    let id = st.seq.fetch_add(1, Ordering::Relaxed) + 1;
    let (tx, rx) = oneshot::channel();
    {
        let mut hub = st.hub.lock().unwrap();
        let Some((g, link)) = hub.link.clone() else { return Response::err(0, NOT_CONNECTED) };
        let msg = serde_json::to_string(&Request { id, op: q.op, args: q.args }).unwrap_or_default();
        if link.send(Message::Text(msg.into())).is_err() {
            return Response::err(0, NOT_CONNECTED);
        }
        hub.pending.insert(id, (g, tx));
    }
    match tokio::time::timeout(q.op.timeout(), rx).await {
        Ok(Ok(mut r)) => {
            r.id = 0;
            r
        }
        Ok(Err(_)) => Response::err(0, "the computer went away"),
        Err(_) => {
            st.hub.lock().unwrap().pending.remove(&id);
            Response::err(0, "the computer did not answer in time")
        }
    }
}
