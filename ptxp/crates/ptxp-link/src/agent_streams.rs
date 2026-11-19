//! The box's side of the link's streams (stream.rs): `ptxp local exec`
//! over the unix socket, and `ptxp local port`'s listeners.
use super::{ask_as, AskError, Hub, State, NOT_CONNECTED};
use crate::protocol::{Op, Request, Response};
use crate::stream::{self as s, msg, sock_frame, split_off, u64_of, with_off};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, Notify};
use tokio_tungstenite::tungstenite::Message;

pub(super) enum Down {
    Frame(u8, Vec<u8>),
    /// The `/link` that carried it ended.
    Lost,
}

pub(super) struct Slot {
    pub gen: u64,
    pub tx: mpsc::UnboundedSender<Down>,
}

/// After the link drops, how long before the caller is told (a blip says nothing).
const NOTE_AFTER: Duration = Duration::from_secs(2);

impl Hub {
    /// A live link from `client` for stream `id`, now carrying it.
    fn relink(&mut self, id: u64, client: &str) -> Option<(u64, mpsc::UnboundedSender<Message>)> {
        let (gen, tx) = self.links.iter().filter(|c| c.up() && c.who.client == client).max_by_key(|c| c.gen).map(|c| (c.gen, c.tx.clone()))?;
        self.streams.get_mut(&id)?.gen = gen;
        Some((gen, tx))
    }
    fn alive(&self, gen: u64) -> bool {
        self.links.iter().any(|c| c.gen == gen && c.up())
    }
    /// The streams a link carried, told it ended.
    pub(super) fn lose(&mut self, gen: u64) {
        for sl in self.streams.values().filter(|sl| sl.gen == gen) {
            let _ = sl.tx.send(Down::Lost);
        }
    }
    /// A stream the box gave up on while its link was down: stopped there
    /// when that computer links again ([`Hub::abandoned_for`]).
    fn abandon(&mut self, id: u64, client: String) {
        self.streams.remove(&id);
        if self.abandoned.len() > 256 {
            self.abandoned.remove(0);
        }
        self.abandoned.push((id, client));
    }
    pub(super) fn abandoned_for(&mut self, client: &str) -> Vec<u64> {
        let (mine, rest): (Vec<_>, Vec<_>) = std::mem::take(&mut self.abandoned).into_iter().partition(|(_, c)| c == client);
        self.abandoned = rest;
        mine.into_iter().map(|(id, _)| id).collect()
    }
    pub(super) fn route(&self, id: u64, kind: u8, p: &[u8]) {
        if let Some(sl) = self.streams.get(&id) {
            let _ = sl.tx.send(Down::Frame(kind, p.to_vec()));
        }
    }
}

struct Opened {
    id: u64,
    down: mpsc::UnboundedReceiver<Down>,
    gen: u64,
    link: mpsc::UnboundedSender<Message>,
    client: String,
    result: Value,
}

/// Start stream `op` on the computer: its frames arrive on `down` from the moment it is asked.
async fn open(st: &State, op: Op, args: Value) -> Result<Opened, String> {
    let id = s::new_id();
    let (tx, down) = mpsc::unbounded_channel();
    let mut seen: Option<(String, mpsc::UnboundedSender<Message>)> = None;
    let r = ask_as(st, id, op, args, op.timeout(), |hub: &mut Hub, g: u64| {
        let c = hub.links.iter().find(|c| c.gen == g);
        if let Some(c) = c {
            seen = Some((c.who.client.clone(), c.tx.clone()));
        }
        hub.streams.insert(id, Slot { gen: g, tx });
    })
    .await;
    let fail = |e: String| {
        st.hub.lock().unwrap().streams.remove(&id);
        Err(e)
    };
    match r {
        Ok((reply, gen)) if reply.resp.ok => {
            let Some((client, link)) = seen else { return fail("the computer went away".into()) };
            Ok(Opened { id, down, gen, link, client, result: reply.resp.result.unwrap_or(Value::Null) })
        }
        Ok((reply, _)) => fail(reply.resp.error.unwrap_or_else(|| "failed".into())),
        Err(AskError::Timeout) if op == Op::ExecStream => fail("your computer did not start the command within 40 s (a slow login shell, or a link that is not answering): try again, or check `ptxp local status`".into()),
        Err(e) => fail(e.text().into()),
    }
}

fn line(r: &Response) -> Vec<u8> {
    let mut t = serde_json::to_string(r).unwrap_or_default();
    t.push('\n');
    t.into_bytes()
}

/// Where a stream goes out now: None while its link is down.
#[derive(Default)]
struct Bind {
    gen: u64,
    tx: Option<mpsc::UnboundedSender<Message>>,
}

impl Bind {
    fn send(&self, m: Message) -> bool {
        self.tx.as_ref().is_some_and(|t| t.send(m).is_ok())
    }
}

/// `ptxp local exec` on the unix socket: the request line was `req`; from
/// here the socket carries frames both ways ([`s::sock_frame`]).
pub(super) async fn exec<R>(st: Arc<State>, mut r: R, mut w: tokio::net::unix::OwnedWriteHalf, req: Request)
where
    R: AsyncRead + Unpin + Send + 'static,
{
    let o = match open(&st, Op::ExecStream, req.args).await {
        Ok(o) => o,
        Err(e) => {
            let _ = w.write_all(&line(&Response::err(0, e))).await;
            return;
        }
    };
    if w.write_all(&line(&Response::ok(0, o.result.clone()))).await.is_err() {
        let _ = o.link.send(msg(s::CLOSE, o.id, b"abort"));
        st.hub.lock().unwrap().streams.remove(&o.id);
        return;
    }
    let Opened { id, mut down, gen, link, client, .. } = o;
    let bind = Arc::new(Mutex::new(Bind { gen, tx: Some(link) }));
    let delivered = Arc::new(AtomicU64::new(0));

    // The caller's frames (stdin, signals), read while output is written.
    let (ctl_tx, mut ctl) = mpsc::unbounded_channel::<(u8, Vec<u8>)>();
    let reader = tokio::spawn(async move {
        while let Some(f) = s::read_sock_frame(&mut r).await {
            if ctl_tx.send(f).is_err() {
                return;
            }
        }
    });
    // Output to the caller: acknowledged to the computer once written, so a
    // caller that reads slowly slows the command, never fills memory.
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<(Vec<u8>, usize)>();
    let (b2, d2) = (bind.clone(), delivered.clone());
    let writer = tokio::spawn(async move {
        while let Some((f, n)) = out_rx.recv().await {
            if w.write_all(&f).await.is_err() {
                return;
            }
            if n > 0 {
                let d = d2.fetch_add(n as u64, Ordering::Relaxed) + n as u64;
                b2.lock().unwrap().send(msg(s::ACK, id, &d.to_be_bytes()));
            }
        }
    });
    let to_caller = |kind: u8, p: &[u8], n: usize| {
        let _ = out_tx.send((sock_frame(kind, p), n));
    };
    let mut received = 0u64;
    let mut stdin: VecDeque<(u64, Vec<u8>)> = VecDeque::new();
    let mut stdin_sent = 0u64;
    let mut eof = false;
    let mut pending: Vec<(u8, Vec<u8>)> = Vec::new();
    let mut orphan: Option<Instant> = None;
    let mut noted = false;
    let mut tick = tokio::time::interval(Duration::from_millis(250));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut caller_gone = false;
    let mut down_closed = false;
    let lost = |bind: &Mutex<Bind>, orphan: &mut Option<Instant>| {
        bind.lock().unwrap().tx = None;
        orphan.get_or_insert_with(Instant::now);
    };
    loop {
        tokio::select! {
            d = down.recv(), if !down_closed => match d {
                None => {
                    down_closed = true;
                    lost(&bind, &mut orphan);
                }
                Some(Down::Lost) => lost(&bind, &mut orphan),
                Some(Down::Frame(kind, p)) => match kind {
                    s::OUT | s::ERR => {
                        let Some((off, b)) = split_off(&p) else { continue };
                        let end = off + b.len() as u64;
                        if off > received || end <= received {
                            continue;
                        }
                        let b = &b[(received - off) as usize..];
                        to_caller(kind, b, b.len());
                        received = end;
                    }
                    s::IACK => {
                        let n = u64_of(&p);
                        while stdin.front().is_some_and(|(off, b)| off + b.len() as u64 <= n) {
                            stdin.pop_front();
                        }
                        to_caller(s::IACK, &n.to_be_bytes(), 0);
                    }
                    s::EXIT => {
                        to_caller(s::EXIT, &p, 0);
                        bind.lock().unwrap().send(msg(s::CLOSE, id, b"done"));
                        break;
                    }
                    s::GONE => {
                        let e = json!({ "code": 255, "error": String::from_utf8_lossy(&p) }).to_string();
                        to_caller(s::EXIT, e.as_bytes(), 0);
                        break;
                    }
                    _ => {}
                },
            },
            c = ctl.recv(), if !caller_gone => match c {
                Some((s::IN, b)) => {
                    let off = stdin_sent;
                    stdin_sent += b.len() as u64;
                    bind.lock().unwrap().send(msg(s::IN, id, &with_off(off, &b)));
                    stdin.push_back((off, b));
                }
                Some((s::EOF, _)) => {
                    eof = true;
                    bind.lock().unwrap().send(msg(s::EOF, id, &stdin_sent.to_be_bytes()));
                }
                Some((kind @ (s::SIG | s::RESIZE), p)) => {
                    if !bind.lock().unwrap().send(msg(kind, id, &p)) {
                        pending.push((kind, p));
                    }
                }
                Some(_) => {}
                None => {
                    // The caller went away (killed, its terminal closed): the command stops.
                    caller_gone = true;
                    let mut hub = st.hub.lock().unwrap();
                    if !bind.lock().unwrap().send(msg(s::CLOSE, id, b"abort")) {
                        hub.abandon(id, client.clone());
                    }
                    break;
                }
            },
            _ = tick.tick() => {
                let g = bind.lock().unwrap().gen;
                if orphan.is_none() && !st.hub.lock().unwrap().alive(g) {
                    lost(&bind, &mut orphan);
                }
                let Some(since) = orphan else { continue };
                let back = st.hub.lock().unwrap().relink(id, &client);
                if let Some((g, tx)) = back {
                    {
                        let mut b = bind.lock().unwrap();
                        *b = Bind { gen: g, tx: Some(tx) };
                        b.send(msg(s::RESUME, id, &delivered.load(Ordering::Relaxed).to_be_bytes()));
                        for (off, d) in &stdin {
                            b.send(msg(s::IN, id, &with_off(*off, d)));
                        }
                        if eof {
                            b.send(msg(s::EOF, id, &stdin_sent.to_be_bytes()));
                        }
                        for (k, p) in pending.drain(..) {
                            b.send(msg(k, id, &p));
                        }
                    }
                    if std::mem::take(&mut noted) {
                        to_caller(s::NOTE, b"ptxp: the link to your computer is back: the command continues", 0);
                    }
                    orphan = None;
                    continue;
                }
                if since.elapsed() > NOTE_AFTER && !noted {
                    noted = true;
                    let t = format!("ptxp: the link to your computer dropped; the command keeps running there: waiting up to {} s for it to come back (Ctrl-C to stop waiting)", s::scaled(s::GRACE).as_secs());
                    to_caller(s::NOTE, t.as_bytes(), 0);
                }
                if since.elapsed() > s::scaled(s::GRACE) {
                    let e = json!({
                        "code": 255,
                        "error": format!("your computer stopped answering for {} s (asleep, offline, or its link stopped): the command is stopped there when it reconnects · `ptxp local status` says when it is back", s::scaled(s::GRACE).as_secs()),
                    });
                    to_caller(s::EXIT, e.to_string().as_bytes(), 0);
                    st.hub.lock().unwrap().abandon(id, client.clone());
                    break;
                }
            }
        }
    }
    drop(out_tx);
    if !caller_gone {
        // EXIT reaches the caller before the socket closes.
        let _ = tokio::time::timeout(Duration::from_secs(30), writer).await;
    } else {
        writer.abort();
    }
    reader.abort();
    st.hub.lock().unwrap().streams.remove(&id);
}

// ── `ptxp local port`: this computer's localhost on the box ─────────────────

/// One forward: box `127.0.0.1:box_port` → the computer's `localhost:port`.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Forward {
    pub port: u16,
    pub box_port: u16,
}

pub(super) struct Forwards {
    on: HashMap<u16, (u16, Vec<tokio::task::JoinHandle<()>>)>,
}

impl Forwards {
    pub(super) fn new() -> Mutex<Forwards> {
        Mutex::new(Forwards { on: HashMap::new() })
    }
    fn list(&self) -> Vec<Forward> {
        let mut v: Vec<Forward> = self.on.iter().map(|(p, (b, _))| Forward { port: *p, box_port: *b }).collect();
        v.sort_by_key(|f| f.port);
        v
    }
}

fn forwards_file(st: &State) -> std::path::PathBuf {
    st.opts.socket.with_extension("ports.json")
}

fn save(st: &State) {
    let v = st.rports.lock().unwrap().list();
    let f = forwards_file(st);
    let tmp = f.with_extension("json.new");
    if std::fs::write(&tmp, serde_json::to_vec(&v).unwrap_or_default()).is_ok() {
        let _ = std::fs::rename(&tmp, &f);
    }
}

/// The forwards an earlier agent of this boot had (an update restarts it).
pub(super) async fn restore(st: Arc<State>) {
    let Ok(b) = std::fs::read(forwards_file(&st)) else { return };
    let v: Vec<Forward> = serde_json::from_slice(&b).unwrap_or_default();
    for f in v {
        if let Err(e) = add(&st, f.port, Some(f.box_port)).await {
            eprintln!("{} ptxp local port {}: {e}", crate::clock(), f.port);
        }
    }
}

async fn bind_loopback(port: u16) -> Option<Vec<TcpListener>> {
    let v4 = TcpListener::bind(("127.0.0.1", port)).await.ok()?;
    let port = v4.local_addr().ok()?.port();
    let mut v = vec![v4];
    if let Ok(v6) = TcpListener::bind((std::net::Ipv6Addr::LOCALHOST, port)).await {
        v.push(v6);
    }
    Some(v)
}

async fn add(st: &Arc<State>, port: u16, box_port: Option<u16>) -> Result<Forward, String> {
    if let Some((b, _)) = st.rports.lock().unwrap().on.get(&port) {
        return Ok(Forward { port, box_port: *b });
    }
    if port == 0 {
        return Err("port=1..65535".into());
    }
    let ls = match box_port {
        Some(b) => bind_loopback(b).await.ok_or_else(|| format!("box port {b} is taken: pick another with --box-port, or leave it out"))?,
        // The same number when it is free (as box ports land on the computer), else any free one.
        None => match bind_loopback(port).await {
            Some(l) if port >= 1024 => l,
            _ => bind_loopback(0).await.ok_or("no free port on this machine")?,
        },
    };
    let b = ls[0].local_addr().map(|a| a.port()).unwrap_or(0);
    let tasks = ls
        .into_iter()
        .map(|l| {
            let st = st.clone();
            tokio::spawn(async move {
                loop {
                    let Ok((sock, _)) = l.accept().await else { return };
                    tokio::spawn(tcp(st.clone(), sock, port));
                }
            })
        })
        .collect();
    st.rports.lock().unwrap().on.insert(port, (b, tasks));
    save(st);
    eprintln!("{} ptxp local port: the computer's localhost:{port} is at 127.0.0.1:{b} here", crate::clock());
    st.kick.notify_one();
    Ok(Forward { port, box_port: b })
}

/// `local.port` from `ptxp local port`: `{port, box_port?}` adds,
/// `{port, stop: true}` removes, `{}` lists.
pub(super) async fn local_port(st: &Arc<State>, a: &Value) -> Response {
    let port = a.get("port").and_then(Value::as_u64).and_then(|p| u16::try_from(p).ok());
    let list = |st: &State| json!({ "ports": st.rports.lock().unwrap().list() });
    let Some(port) = port else { return Response::ok(0, list(st)) };
    if a.get("stop").and_then(Value::as_bool) == Some(true) {
        let gone = st.rports.lock().unwrap().on.remove(&port);
        let Some((b, tasks)) = gone else { return Response::err(0, format!("localhost:{port} of your computer is not forwarded here")) };
        tasks.iter().for_each(|t| t.abort());
        save(st);
        st.kick.notify_one();
        return Response::ok(0, json!({ "stopped": Forward { port, box_port: b } }));
    }
    let box_port = a.get("box_port").and_then(Value::as_u64).and_then(|p| u16::try_from(p).ok()).filter(|p| *p != 0);
    match add(st, port, box_port).await {
        Ok(f) => {
            let mut v = json!({ "forward": f });
            if !st.computer_up() {
                v["note"] = json!(NOT_CONNECTED);
            }
            Response::ok(0, v)
        }
        Err(e) => Response::err(0, e),
    }
}

/// The forwards, for the context file and `ptxp local status`.
pub(super) fn forwards(st: &State) -> Vec<Forward> {
    st.rports.lock().unwrap().list()
}

/// One connection to a forward: carried to the computer's localhost:`port`.
async fn tcp(st: Arc<State>, sock: TcpStream, port: u16) {
    let o = match open(&st, Op::TcpOpen, json!({ "port": port })).await {
        Ok(o) => o,
        Err(e) => {
            // A refused connection is what a client sees when nothing listens; the reason is in the agent's log.
            eprintln!("{} ptxp local port {port}: {e}", crate::clock());
            return;
        }
    };
    let Opened { id, mut down, link, .. } = o;
    let _ = sock.set_nodelay(true);
    let (mut r, mut w) = sock.into_split();
    let acked = Arc::new(AtomicU64::new(0));
    let room = Arc::new(Notify::new());
    let (a2, r2, l2) = (acked.clone(), room.clone(), link.clone());
    // Box → computer, at most WINDOW unconsumed.
    let up = async move {
        let mut buf = vec![0u8; s::CHUNK];
        let mut sent = 0u64;
        loop {
            loop {
                let n = r2.notified();
                if sent - a2.load(Ordering::Relaxed) + s::CHUNK as u64 <= s::WINDOW {
                    break;
                }
                n.await;
            }
            match r.read(&mut buf).await {
                Ok(0) | Err(_) => {
                    let _ = l2.send(msg(s::EOF, id, &sent.to_be_bytes()));
                    return;
                }
                Ok(n) => {
                    if l2.send(msg(s::IN, id, &with_off(sent, &buf[..n]))).is_err() {
                        return;
                    }
                    sent += n as u64;
                }
            }
        }
    };
    let l3 = link.clone();
    let down_side = async move {
        let mut delivered = 0u64;
        while let Some(d) = down.recv().await {
            let Down::Frame(kind, p) = d else { return false };
            match kind {
                s::OUT => {
                    let Some((_, b)) = split_off(&p) else { continue };
                    if w.write_all(b).await.is_err() {
                        return false;
                    }
                    delivered += b.len() as u64;
                    let _ = l3.send(msg(s::ACK, id, &delivered.to_be_bytes()));
                }
                s::IACK => {
                    acked.store(u64_of(&p), Ordering::Relaxed);
                    room.notify_waiters();
                }
                s::EXIT => {
                    let _ = w.shutdown().await;
                    return true;
                }
                _ => return false,
            }
        }
        false
    };
    tokio::pin!(up, down_side);
    let (mut up_done, mut down_done) = (false, false);
    while !(up_done && down_done) {
        tokio::select! {
            _ = &mut up, if !up_done => up_done = true,
            ok = &mut down_side, if !down_done => {
                down_done = true;
                if !ok {
                    break;
                }
            }
        }
    }
    let _ = link.send(msg(s::CLOSE, id, b"done"));
    st.hub.lock().unwrap().streams.remove(&id);
}
