//! Many forwarded TCP connections over one WebSocket (`/mux`), both ends.
//!
//! A new connection over `/tcp` is a fresh WebSocket each time (TCP, TLS,
//! the upgrade through the preview edge, then the box-side dial: 4–5 round
//! trips, ~230 ms from the author's Mac, and a browser opens dozens). Over
//! `/mux` the WebSocket is already open: a connection is an OPEN frame and
//! its first bytes right behind it, so its first answer arrives in about
//! one round trip.
//!
//! Frames are binary WebSocket messages: `kind u8 · stream u32 (BE) · payload`.
//!   OPEN  port u16              daemon → agent; DATA may follow at once
//!   DATA  bytes (≤ 64 KiB)
//!   FIN   –                     the sender's side read EOF (half-close)
//!   RST   reason (utf-8)        the stream is gone (a refused dial, an error)
//!   WIN   credit u32            the receiver wrote this many bytes on
//!   BEAT  boot id               agent → daemon, every heartbeat (stream 0)
//! Flow control: each direction of a stream may have [`WINDOW`] bytes in
//! flight; the receiver grants them back as it writes them to its socket,
//! so one slow reader never fills the shared connection. Control frames
//! (OPEN, WIN, RST) go ahead of queued data; a stream's own DATA and FIN
//! keep their order. The daemon keeps [`POOL`] of these per box and puts a
//! new connection on the one with the least data queued.
use futures_util::{SinkExt, StreamExt};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, Semaphore};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

pub const OPEN: u8 = 1;
pub const DATA: u8 = 2;
pub const FIN: u8 = 3;
pub const RST: u8 = 4;
pub const WIN: u8 = 5;
pub const BEAT: u8 = 6;

/// Bytes in flight per stream and direction: 8 MiB covers 160 MB/s at 50 ms.
pub const WINDOW: u32 = 8 << 20;
const CHUNK: usize = 64 << 10;
/// Connections per box.
pub const POOL: usize = 2;

pub fn frame(kind: u8, id: u32, payload: &[u8]) -> Message {
    let mut b = Vec::with_capacity(5 + payload.len());
    b.push(kind);
    b.extend_from_slice(&id.to_be_bytes());
    b.extend_from_slice(payload);
    Message::Binary(b.into())
}

pub fn parse(b: &[u8]) -> Option<(u8, u32, &[u8])> {
    if b.len() < 5 {
        return None;
    }
    Some((b[0], u32::from_be_bytes([b[1], b[2], b[3], b[4]]), &b[5..]))
}

enum In {
    Data(Vec<u8>),
    Fin,
    Rst,
}

struct Slot {
    tx: mpsc::UnboundedSender<In>,
    credit: Arc<Semaphore>,
}

/// One `/mux` connection's shared state: the outgoing queues and the streams.
pub struct Conn {
    hi: mpsc::UnboundedSender<Message>,
    lo: mpsc::UnboundedSender<Message>,
    streams: Mutex<HashMap<u32, Slot>>,
    next: AtomicU32,
    /// DATA bytes queued and not yet written to the WebSocket.
    queued: Arc<AtomicUsize>,
    closed: AtomicBool,
    last_rx: Mutex<Instant>,
    pub opened: AtomicUsize,
}

struct Queues {
    hi: mpsc::UnboundedReceiver<Message>,
    lo: mpsc::UnboundedReceiver<Message>,
}

impl Conn {
    fn new() -> (Arc<Conn>, Queues) {
        let (hi, hrx) = mpsc::unbounded_channel();
        let (lo, lrx) = mpsc::unbounded_channel();
        let c = Arc::new(Conn {
            hi,
            lo,
            streams: Mutex::default(),
            next: AtomicU32::new(1),
            queued: Arc::default(),
            closed: AtomicBool::new(false),
            last_rx: Mutex::new(Instant::now()),
            opened: AtomicUsize::new(0),
        });
        (c, Queues { hi: hrx, lo: lrx })
    }

    pub fn is_open(&self) -> bool {
        !self.closed.load(Ordering::Relaxed)
    }

    pub fn queued(&self) -> usize {
        self.queued.load(Ordering::Relaxed)
    }

    pub fn streams(&self) -> usize {
        self.streams.lock().unwrap().len()
    }

    fn slot(&self, id: u32) -> (mpsc::UnboundedReceiver<In>, Arc<Semaphore>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let credit = Arc::new(Semaphore::new(WINDOW as usize));
        self.streams.lock().unwrap().insert(id, Slot { tx, credit: credit.clone() });
        (rx, credit)
    }

    /// The daemon's side: a stream to the box's `port`, carrying `tcp`, until both sides end.
    pub async fn carry(self: &Arc<Conn>, port: u16, tcp: TcpStream) {
        let id = self.next.fetch_add(2, Ordering::Relaxed);
        let (rx, credit) = self.slot(id);
        self.opened.fetch_add(1, Ordering::Relaxed);
        let _ = self.hi.send(frame(OPEN, id, &port.to_be_bytes()));
        pump(self.clone(), id, tcp, rx, credit).await;
    }

    fn end_all(&self) {
        self.closed.store(true, Ordering::Relaxed);
        for (_, s) in self.streams.lock().unwrap().drain() {
            let _ = s.tx.send(In::Rst);
            s.credit.close();
        }
    }

    fn dispatch(&self, kind: u8, id: u32, p: &[u8]) {
        let streams = self.streams.lock().unwrap();
        let Some(s) = streams.get(&id) else { return };
        match kind {
            DATA => {
                let _ = s.tx.send(In::Data(p.to_vec()));
            }
            FIN => {
                let _ = s.tx.send(In::Fin);
            }
            RST => {
                let _ = s.tx.send(In::Rst);
                s.credit.close();
            }
            WIN if p.len() >= 4 => s.credit.add_permits(u32::from_be_bytes([p[0], p[1], p[2], p[3]]) as usize),
            _ => {}
        }
    }
}

/// One stream between `tcp` and the connection, as tunnel::pump does for /tcp.
async fn pump(c: Arc<Conn>, id: u32, tcp: TcpStream, mut rx: mpsc::UnboundedReceiver<In>, credit: Arc<Semaphore>) {
    let _ = tcp.set_nodelay(true);
    let (mut tr, mut tw) = tcp.into_split();
    let up = async {
        let mut buf = vec![0u8; CHUNK];
        loop {
            let n = tr.read(&mut buf).await.map_err(drop)?;
            if n == 0 {
                c.lo.send(frame(FIN, id, &[])).map_err(drop)?;
                return Ok::<_, ()>(());
            }
            credit.acquire_many(n as u32).await.map_err(drop)?.forget();
            c.queued.fetch_add(n, Ordering::Relaxed);
            c.lo.send(frame(DATA, id, &buf[..n])).map_err(drop)?;
        }
    };
    let down = async {
        while let Some(m) = rx.recv().await {
            match m {
                In::Data(b) => {
                    tw.write_all(&b).await.map_err(drop)?;
                    let _ = c.hi.send(frame(WIN, id, &(b.len() as u32).to_be_bytes()));
                }
                In::Fin => {
                    let _ = tw.shutdown().await;
                    return Ok::<_, ()>(());
                }
                In::Rst => return Err(()),
            }
        }
        Err(())
    };
    tokio::pin!(up, down);
    let (mut up_done, mut down_done) = (false, false);
    let mut failed = false;
    while !(up_done && down_done) {
        tokio::select! {
            r = &mut up, if !up_done => match r { Ok(()) => up_done = true, Err(()) => { failed = true; break } },
            r = &mut down, if !down_done => match r { Ok(()) => down_done = true, Err(()) => { failed = true; break } },
        }
    }
    let gone = c.streams.lock().unwrap().remove(&id).is_some();
    if failed && gone {
        // Behind this stream's queued data, not ahead of it.
        let _ = c.lo.send(frame(RST, id, b""));
    }
}

/// The writer: control frames first, data in order, flushed in batches.
async fn write<S>(mut tx: futures_util::stream::SplitSink<WebSocketStream<S>, Message>, mut q: Queues, queued: Arc<AtomicUsize>)
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let data_len = |m: &Message| match m {
        Message::Binary(b) if b.first() == Some(&DATA) => b.len() - 5,
        _ => 0,
    };
    loop {
        let m = tokio::select! {
            biased;
            m = q.hi.recv() => m,
            m = q.lo.recv() => m,
        };
        let Some(m) = m else { return };
        let mut n = data_len(&m);
        if tx.feed(m).await.is_err() {
            return;
        }
        // Whatever else is ready goes in the same flush.
        for _ in 0..64 {
            let m = match q.hi.try_recv() {
                Ok(m) => m,
                Err(_) => match q.lo.try_recv() {
                    Ok(m) => m,
                    Err(_) => break,
                },
            };
            n += data_len(&m);
            if tx.feed(m).await.is_err() {
                return;
            }
        }
        if tx.flush().await.is_err() {
            return;
        }
        queued.fetch_sub(n, Ordering::Relaxed);
    }
}

// ── the agent's side ─────────────────────────────────────────────────────────

pub type Dial = Arc<dyn Fn(u16) -> futures_util::future::BoxFuture<'static, Option<TcpStream>> + Send + Sync>;

/// Serve one `/mux` connection on the box: every OPEN dials its port.
/// `beat` is the heartbeat (boot id), sent every `every`.
pub async fn serve<S>(ws: WebSocketStream<S>, dial: Dial, beat: String, every: Duration)
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let (c, q) = Conn::new();
    let (tx, mut rx) = ws.split();
    let writer = tokio::spawn(write(tx, q, c.queued.clone()));
    let hb = c.clone();
    let heart = tokio::spawn(async move {
        loop {
            if hb.hi.send(frame(BEAT, 0, beat.as_bytes())).is_err() {
                return;
            }
            tokio::time::sleep(every).await;
        }
    });
    while let Some(Ok(m)) = rx.next().await {
        let b = match m {
            Message::Binary(b) => b,
            Message::Close(_) => break,
            _ => continue,
        };
        let Some((kind, id, p)) = parse(&b) else { continue };
        if kind == OPEN && p.len() >= 2 {
            let port = u16::from_be_bytes([p[0], p[1]]);
            // The slot first: DATA right behind the OPEN waits in it during the dial.
            let (srx, credit) = c.slot(id);
            let (c2, dial) = (c.clone(), dial.clone());
            tokio::spawn(async move {
                match dial(port).await {
                    Some(tcp) => pump(c2, id, tcp, srx, credit).await,
                    None => {
                        c2.streams.lock().unwrap().remove(&id);
                        let _ = c2.hi.send(frame(RST, id, b"nothing listens on that port"));
                    }
                }
            });
        } else {
            c.dispatch(kind, id, p);
        }
    }
    c.end_all();
    heart.abort();
    writer.abort();
}

// ── the daemon's side ────────────────────────────────────────────────────────

/// What ends a `/mux` connection besides its own socket: the agent's
/// heartbeat going quiet ([`crate::pulse`]) or a new boot id heard on
/// another connection of the link.
pub(crate) struct Watch<'a> {
    pub live: super::daemon::Liveness,
    /// The link's cadence of beats, as its other connections saw it.
    pub known: &'a (dyn Fn() -> Option<Duration> + Sync),
    pub boots: tokio::sync::watch::Receiver<Option<String>>,
    /// This computer's sleeps and network changes ([`ptxp_api::wake`]).
    pub wakes: tokio::sync::watch::Receiver<u64>,
}

/// Run one dialled `/mux` connection until it drops or stalls; `slot`
/// holds it for new streams meanwhile. Pings every `ping`; dead when nothing
/// (pongs included) arrived for `idle`, or, once the agent beats, no beat
/// for three of its beats, or the box restarted (`w`: the edge answers
/// pings for a box that restarted).
pub(crate) async fn drive<S>(ws: WebSocketStream<S>, slot: &Mutex<Option<Arc<Conn>>>, ping: Duration, idle: Duration, w: Watch<'_>) -> String
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let (c, q) = Conn::new();
    let (tx, mut rx) = ws.split();
    let writer = tokio::spawn(write(tx, q, c.queued.clone()));
    *slot.lock().unwrap() = Some(c.clone());
    let mut tick = tokio::time::interval(ping);
    tick.tick().await;
    let Watch { live, known, mut boots, mut wakes } = w;
    let mut pulse = super::pulse::Pulse::new(false, live.burst());
    let mut check = tokio::time::interval(live.check());
    check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    check.tick().await;
    let why = loop {
        tokio::select! {
            m = rx.next() => {
                let m = match m {
                    None => break "closed".to_string(),
                    Some(Err(e)) => break e.to_string(),
                    Some(Ok(m)) => m,
                };
                *c.last_rx.lock().unwrap() = Instant::now();
                match m {
                    Message::Binary(b) => {
                        let Some((kind, id, p)) = parse(&b) else { continue };
                        if kind == BEAT {
                            pulse.beat(&String::from_utf8_lossy(p));
                        } else {
                            c.dispatch(kind, id, p);
                        }
                    }
                    Message::Close(f) => break f.map(|f| format!("{} {}", f.code, f.reason)).unwrap_or_else(|| "closed".into()),
                    _ => {}
                }
            }
            r = boots.changed() => {
                if r.is_ok() && pulse.outlived(boots.borrow_and_update().as_deref()) {
                    break "the box restarted (a new boot id on another connection)".into();
                }
            }
            _ = ptxp_api::wake::next(&mut wakes) => break super::protocol::WOKE.to_string(),
            _ = check.tick() => {
                if let Some(super::pulse::Gone::Quiet(q)) = pulse.check(known(), live.heartbeat_min, live.heartbeat, live.check()) {
                    break format!("{} for {} s", super::pulse::QUIET, q.as_secs());
                }
            }
            _ = tick.tick() => {
                if c.last_rx.lock().unwrap().elapsed() > idle {
                    break "no answer to pings".into();
                }
                if c.hi.send(Message::Ping(Vec::new().into())).is_err() {
                    break "the writer stopped".into();
                }
            }
        }
    };
    {
        let mut s = slot.lock().unwrap();
        if s.as_ref().is_some_and(|x| Arc::ptr_eq(x, &c)) {
            *s = None;
        }
    }
    c.end_all();
    writer.abort();
    why
}

/// The open connection with the least data queued, if any.
pub fn pick(slots: &[Mutex<Option<Arc<Conn>>>]) -> Option<Arc<Conn>> {
    slots
        .iter()
        .filter_map(|s| s.lock().unwrap().clone())
        .filter(|c| c.is_open())
        .min_by_key(|c| (c.queued(), c.streams()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_round_trip() {
        let Message::Binary(b) = frame(OPEN, 7, &3000u16.to_be_bytes()) else { panic!() };
        assert_eq!(parse(&b), Some((OPEN, 7, &[0x0b, 0xb8][..])));
        assert_eq!(parse(&[1, 0, 0]), None);
    }
}
