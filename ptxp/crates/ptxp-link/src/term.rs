//! Terminals over the link, this computer's side: the daemon serves
//! `ws://127.0.0.1:<port>/pty?cols=&rows=` for its box (bearer from the 0600
//! `link-<box>.term` file) and relays each one to the agent's `/pty` through
//! the private preview. `ptxp attach` tries it first
//! (`ptxp_api::ws::connect_link_term`) and takes the platform's `/terminal`
//! on any failure. The agent is dialled before the local upgrade is
//! answered, so a box that cannot serve one is a refused connect (attach
//! falls back at once), never a socket that opens and then drops.
//!
//! A relayed terminal never outlives the box behind it: WebSocket pings
//! prove only the next hop (the API's preview proxy answers them itself, and
//! kept answering for minutes after main2 restarted, prod 2026-10-28), so
//! each stream also ends, closed 1012 with the reason, when the link's
//! transport is replaced, the box's boot id changes, the agent's heartbeat
//! goes quiet ([`Lifeline`]), or this daemon stops or re-execs. `ptxp attach`
//! then reconnects on its own: to its held session, or to a fresh one with
//! a note that the machine restarted.
use super::agent::{read_head, reply, upgrade};
use super::daemon::{log, DialError, Session, Transport};
use futures_util::{SinkExt, StreamExt};
use ptxp_api::ws::LinkTerm;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message;

/// How long a terminal waits for a link that is being prepared.
const TRANSPORT_WAIT: Duration = Duration::from_millis(1500);
/// The agent's shell prints its prompt at once; an upgrade with nothing
/// behind it (a proxy answering for a box that is gone) stays silent.
const FIRST_BYTE_WAIT: Duration = Duration::from_millis(2000);

/// The quietest the agent's heartbeat may go before the box counts as gone
/// for terminals: three beats at the cadence seen, within these bounds (an
/// agent beating every 15 s: 18 s; every 5 s: 15 s).
#[cfg(not(test))]
const QUIET_MIN: Duration = Duration::from_secs(6);
#[cfg(test)]
const QUIET_MIN: Duration = Duration::from_millis(300);
const QUIET_MAX: Duration = Duration::from_secs(18);
/// How often an open terminal looks at the heartbeat.
#[cfg(not(test))]
const QUIET_CHECK: Duration = Duration::from_secs(1);
#[cfg(test)]
const QUIET_CHECK: Duration = Duration::from_millis(50);
/// A close or a last frame to a side that may be gone: never longer.
const CLOSE_WAIT: Duration = Duration::from_secs(1);

/// What the link knows of the box, as its open terminals need it: the boot
/// id, the last heartbeat and its cadence, and whether this daemon is
/// stopping. Fed by `/ports` and `/link` (daemon.rs).
pub(crate) struct Lifeline {
    boot: watch::Sender<Option<String>>,
    beat_at: Mutex<Option<Instant>>,
    every_ms: AtomicU64,
    closing: watch::Sender<Option<String>>,
    open: AtomicUsize,
}

impl Default for Lifeline {
    fn default() -> Lifeline {
        Lifeline { boot: watch::channel(None).0, beat_at: Mutex::new(None), every_ms: AtomicU64::new(0), closing: watch::channel(None).0, open: AtomicUsize::new(0) }
    }
}

impl Lifeline {
    /// A heartbeat with the box's boot id; `gap` since the last one on the
    /// same connection (a burst of queued beats says nothing of the cadence).
    pub fn beat(&self, boot: &str, gap: Option<Duration>) {
        *self.beat_at.lock().unwrap() = Some(Instant::now());
        if let Some(g) = gap.filter(|g| *g >= QUIET_MIN / 3) {
            self.every_ms.store(g.as_millis() as u64, Ordering::Relaxed);
        }
        if !boot.is_empty() {
            self.boot.send_if_modified(|b| {
                let changed = b.as_deref() != Some(boot);
                if changed {
                    *b = Some(boot.to_string());
                }
                changed
            });
        }
    }

    /// The agent's cadence of beats, once two arrived on one connection.
    pub fn every(&self) -> Option<Duration> {
        Some(self.every_ms.load(Ordering::Relaxed)).filter(|ms| *ms > 0).map(Duration::from_millis)
    }

    /// The box's boot id as the link hears it (each connection ends when it
    /// changes under it).
    pub fn boot_rx(&self) -> watch::Receiver<Option<String>> {
        self.boot.subscribe()
    }

    /// Since the box's agent last beat (None: never on this run).
    pub fn quiet_for(&self) -> Option<Duration> {
        self.beat_at.lock().unwrap().map(|t| t.elapsed())
    }

    /// No heartbeat for this long: the box is gone.
    pub(crate) fn quiet_limit(&self) -> Duration {
        let every = match self.every_ms.load(Ordering::Relaxed) {
            // Not seen yet: an agent of any build.
            0 => super::protocol::HEARTBEAT_OLD_MS,
            ms => ms,
        };
        (Duration::from_millis(every) * 3).clamp(QUIET_MIN, QUIET_MAX)
    }

    /// Terminals open now.
    pub fn open(&self) -> usize {
        self.open.load(Ordering::Relaxed)
    }

    /// End every open terminal with `why` (the daemon stops or re-execs),
    /// waiting up to `wait` for their close frames to go out.
    pub async fn close_all(&self, why: &str, wait: Duration) {
        self.closing.send_replace(Some(why.to_string()));
        let until = tokio::time::Instant::now() + wait;
        while self.open() > 0 && tokio::time::Instant::now() < until {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

/// One open terminal, counted while it lives.
struct Open<'a>(&'a Lifeline);

impl Drop for Open<'_> {
    fn drop(&mut self) {
        self.0.open.fetch_sub(1, Ordering::Relaxed);
    }
}

/// Resolves, with the reason, once a terminal dialled on `t` must end: the
/// transport replaced or dropped, the box restarted (a new boot id), its
/// heartbeat quiet past [`Lifeline::quiet_limit`] (counted from the start of
/// this terminal at the earliest), or the daemon stopping.
pub(crate) async fn gone(s: &Session, t: &Transport) -> String {
    let label = s.label();
    let life = &s.terms;
    let mut tr = s.transport_rx();
    let mut boot = life.boot.subscribe();
    let mut closing = life.closing.subscribe();
    let mut wakes = s.wakes.subscribe();
    let mut born = boot.borrow_and_update().clone();
    let since = Instant::now();
    let mut tick = tokio::time::interval(QUIET_CHECK);
    loop {
        if !tr.borrow_and_update().as_ref().is_some_and(|c| c.secret == t.secret) {
            return format!("the link to {label} was lost (prepared again)");
        }
        if let Some(w) = closing.borrow_and_update().clone() {
            return w;
        }
        let now = boot.borrow_and_update().clone();
        match (&born, &now) {
            (Some(a), Some(b)) if a != b => return format!("{label} restarted"),
            (None, Some(_)) => born = now,
            _ => {}
        }
        tokio::select! {
            r = tr.changed() => if r.is_err() { return "the link stopped".into() },
            r = boot.changed() => if r.is_err() { return "the link stopped".into() },
            r = closing.changed() => if r.is_err() { return "the link stopped".into() },
            // The window reconnects at once over a fresh connection.
            _ = ptxp_api::wake::next(&mut wakes) => return super::protocol::WOKE.to_string(),
            _ = tick.tick() => {
                let at = *life.beat_at.lock().unwrap();
                if let Some(at) = at {
                    let quiet = at.max(since).elapsed();
                    if quiet > life.quiet_limit() {
                        return format!("{label} stopped answering (no heartbeat for {} s)", quiet.as_secs());
                    }
                }
            }
        }
    }
}

/// The endpoint file, removed again when the server ends.
pub(crate) struct Endpoint {
    path: PathBuf,
}

impl Endpoint {
    /// The file moved to `to` (the machine was renamed): the listener, its
    /// token and every open terminal stay; new windows find it there.
    /// The same file, now named `to` (its spelling changed in place).
    pub(crate) fn set_path(&mut self, to: PathBuf) {
        self.path = to;
    }

    pub(crate) fn move_to(&mut self, to: PathBuf) -> std::io::Result<()> {
        if to != self.path {
            std::fs::rename(&self.path, &to)?;
            self.path = to;
        }
        Ok(())
    }
}

impl Drop for Endpoint {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// `t` at `path`, 0600 from the start (written beside it, then renamed).
fn write_endpoint(path: &Path, t: &LinkTerm) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = path.with_extension("term.new");
    let _ = std::fs::remove_file(&tmp);
    let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp)?;
    f.write_all(&serde_json::to_vec(t).map_err(std::io::Error::other)?)?;
    std::fs::rename(&tmp, path)
}

/// Bound on 127.0.0.1 with a fresh token, the endpoint file written.
pub(crate) async fn bind(path: &Path) -> std::io::Result<(TcpListener, String, Endpoint)> {
    let l = TcpListener::bind(("127.0.0.1", 0)).await?;
    let token = ptxp_api::util::rand_token(24);
    write_endpoint(path, &LinkTerm { port: l.local_addr()?.port(), token: token.clone() })?;
    Ok((l, token, Endpoint { path: path.to_path_buf() }))
}

/// Serve terminals until the task is dropped.
pub(crate) async fn serve(s: Arc<Session>, l: TcpListener, token: String) {
    let token = Arc::new(token);
    loop {
        let Ok((sock, _)) = l.accept().await else {
            tokio::time::sleep(Duration::from_millis(100)).await;
            continue;
        };
        let _ = sock.set_nodelay(true);
        tokio::spawn(one(s.clone(), sock, token.clone()));
    }
}

fn bearer_ok(got: Option<&str>, want: &str) -> bool {
    let got = got.and_then(|v| v.strip_prefix("Bearer ")).unwrap_or("").trim().as_bytes();
    let want = want.as_bytes();
    !want.is_empty() && got.len() == want.len() && got.iter().zip(want).fold(0u8, |a, (x, y)| a | (x ^ y)) == 0
}

async fn one(s: Arc<Session>, mut sock: TcpStream, token: Arc<String>) {
    let Some((head, rest)) = read_head(&mut sock).await else { return };
    if !bearer_ok(head.header("authorization"), &token) {
        return reply(sock, "401 Unauthorized", "").await;
    }
    // `GET /ready`: 200 once the box's ports forward here (the link is
    // prepared and `/ports` delivered its list), else 503.
    // `GET /recheck`: look at the shifted ports now (`ptxp ports --take`).
    if head.path == "/recheck" {
        s.recheck.notify_one();
        return reply(sock, "200 OK", "").await;
    }
    if head.path == "/ready" {
        let live = s.ports_live.load(std::sync::atomic::Ordering::Relaxed);
        return reply(sock, if live { "200 OK" } else { "503 Service Unavailable" }, "").await;
    }
    // `GET /status`: the link end to end ([`Session::health`]), JSON.
    if head.path == "/status" {
        return reply(sock, "200 OK", &s.health().to_string()).await;
    }
    let is_ws = head.header("upgrade").is_some_and(|u| u.eq_ignore_ascii_case("websocket"));
    let Some(key) = head.header("sec-websocket-key").filter(|_| is_ws && head.path == "/pty") else {
        return reply(sock, "404 Not Found", "").await;
    };
    let dim = |k: &str, d: u16| head.param(k).and_then(|v| v.parse::<u16>().ok()).filter(|v| (1..=1000).contains(v)).unwrap_or(d);
    let (cols, rows) = (dim("cols", 80), dim("rows", 24));
    // Being prepared again (after a wake or a restart): say so at once, so
    // attach starts `/terminal` now instead of after its head start.
    if !s.has_transport() {
        return reply(sock, "503 Service Unavailable", "the link is being prepared\n").await;
    }
    let Ok(t) = tokio::time::timeout(TRANSPORT_WAIT, s.current()).await else {
        return reply(sock, "503 Service Unavailable", "the link is not up\n").await;
    };
    let mut up = match s.dial(&t, &format!("/pty?cols={cols}&rows={rows}")).await {
        Ok(ws) => ws,
        Err(DialError::Refused(code)) => {
            // 404 is an agent from before /pty: not a stale link.
            if code != 404 {
                s.invalidate(&t);
            }
            return reply(sock, "502 Bad Gateway", "").await;
        }
        Err(DialError::Unreachable(e)) => {
            // No network to the box: the window takes the platform's terminal
            // or tries again; the link is kept.
            log(&format!("terminal: {e} (the link is kept)"));
            return reply(sock, "502 Bad Gateway", "").await;
        }
        Err(DialError::Other(e)) => {
            // The agent is not answering (a box that restarted): prepare again,
            // unless `/ports` proves this transport reaches it.
            let keep = s.ports_live.load(std::sync::atomic::Ordering::Relaxed);
            log(&format!("terminal: {e}{}", if keep { " (the link is up: kept)" } else { ", preparing the link again" }));
            if !keep {
                s.invalidate(&t);
            }
            return reply(sock, "502 Bad Gateway", "").await;
        }
    };
    // Data, not a close: after a box restart the preview edge answers the
    // upgrade itself, then closes with 1011 "upstream error".
    let first = match tokio::time::timeout(FIRST_BYTE_WAIT, up.next()).await {
        Ok(Some(Ok(m @ (Message::Binary(_) | Message::Text(_))))) => m,
        _ => {
            // A link `/ports` proves up is not prepared again for one slow
            // shell: a prepare makes a new secret, and the window takes the
            // platform's terminal meanwhile anyway.
            if s.ports_live.load(std::sync::atomic::Ordering::Relaxed) {
                log("terminal: the box's shell did not answer (the link is up: kept)");
            } else {
                log("terminal: the box's shell did not answer, preparing the link again");
                s.invalidate(&t);
            }
            return reply(sock, "502 Bad Gateway", "").await;
        }
    };
    // Dropped, it resets: keystrokes queued toward a box that went quiet are
    // never delivered when the network comes back (the window has redialled).
    ptxp_api::ws::abort_on_close(&up);
    let accept = tokio_tungstenite::tungstenite::handshake::derive_accept_key(key.as_bytes());
    let Some(mut down) = upgrade(sock, &accept, None, rest).await else { return };
    if down.send(first).await.is_err() {
        return;
    }
    s.terms.open.fetch_add(1, Ordering::Relaxed);
    let _open = Open(&s.terms);
    if let Some(why) = relay(down, up, gone(&s, &t)).await {
        log(&format!("terminal ended: {why}"));
    }
}

/// Frames both ways until either side closes (its close frame passed on).
/// The client's pings are answered here, so they prove only this computer is
/// there. The box side (`b`) is pinged every [`BOX_PING`] (which also keeps
/// the edge from idling a quiet terminal out) and a box side silent for
/// [`BOX_DEAD`] ends the relay: the client's own reconnect takes over. Those
/// pings may be answered by the preview proxy alone, so `gone` (the box
/// itself is gone, see [`gone`]) ends it too. Whatever ends it, the client
/// gets a close frame with the reason (1012: reconnect), and nothing here
/// waits on a dead side for longer than [`BOX_DEAD`] (a send) or
/// [`CLOSE_WAIT`] (a close). Some(reason) when the box side was lost.
async fn relay<A, B, G>(a: A, b: B, gone: G) -> Option<String>
where
    A: StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + SinkExt<Message> + Unpin,
    B: StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + SinkExt<Message> + Unpin,
    G: std::future::Future<Output = String>,
{
    relay_with(a, b, BOX_PING, BOX_DEAD, gone).await
}

/// How often the box side is pinged.
const BOX_PING: Duration = Duration::from_secs(2);
/// Silence from the box side that means its connection is gone.
const BOX_DEAD: Duration = Duration::from_secs(6);

async fn relay_with<A, B, G>(a: A, b: B, ping: Duration, dead: Duration, gone: G) -> Option<String>
where
    A: StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + SinkExt<Message> + Unpin,
    B: StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + SinkExt<Message> + Unpin,
    G: std::future::Future<Output = String>,
{
    let (mut atx, mut arx) = a.split();
    let (mut btx, mut brx) = b.split();
    let heard = Mutex::new(Instant::now());
    let lost: Option<String> = {
        let ab = async {
            let mut tick = tokio::time::interval_at(tokio::time::Instant::now() + ping, ping);
            loop {
                let m = tokio::select! {
                    m = arx.next() => match m { Some(Ok(m)) => m, _ => return None },
                    _ = tick.tick() => {
                        if heard.lock().map(|h| h.elapsed() > dead).unwrap_or(false) {
                            return Some(format!("the box side did not answer for {} s", dead.as_secs()));
                        }
                        // A ping that cannot even be written: the connection is gone.
                        if !matches!(tokio::time::timeout(dead, btx.send(Message::Ping(Vec::new().into()))).await, Ok(Ok(()))) {
                            return Some("the box side stopped taking frames".to_string());
                        }
                        continue;
                    }
                };
                let close = matches!(m, Message::Close(_));
                if matches!(m, Message::Ping(_) | Message::Pong(_) | Message::Frame(_)) {
                    continue;
                }
                if !matches!(tokio::time::timeout(dead, btx.send(m)).await, Ok(Ok(()))) {
                    return (!close).then(|| "the box side stopped taking keystrokes".to_string());
                }
                if close {
                    return None;
                }
            }
        };
        let ba = async {
            while let Some(Ok(m)) = brx.next().await {
                if let Ok(mut h) = heard.lock() {
                    *h = Instant::now();
                }
                let close = matches!(m, Message::Close(_));
                if matches!(m, Message::Ping(_) | Message::Pong(_) | Message::Frame(_)) {
                    continue;
                }
                if atx.send(m).await.is_err() || close {
                    break;
                }
            }
            None
        };
        tokio::select! {
            r = ab => r,
            r = ba => r,
            why = gone => Some(why),
        }
    };
    if let Some(why) = &lost {
        // At most 123 bytes of reason fit a close frame.
        let mut reason = why.clone();
        while reason.len() > 123 {
            reason.pop();
        }
        let f = CloseFrame { code: CloseCode::Restart, reason: reason.into() };
        let _ = tokio::time::timeout(CLOSE_WAIT, atx.send(Message::Close(Some(f)))).await;
    }
    let _ = tokio::time::timeout(CLOSE_WAIT, btx.close()).await;
    let _ = tokio::time::timeout(CLOSE_WAIT, atx.close()).await;
    lost
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::tungstenite::protocol::Role;
    use tokio_tungstenite::WebSocketStream;

    async fn pair() -> (WebSocketStream<tokio::io::DuplexStream>, WebSocketStream<tokio::io::DuplexStream>) {
        let (x, y) = tokio::io::duplex(1 << 16);
        (WebSocketStream::from_raw_socket(x, Role::Client, None).await, WebSocketStream::from_raw_socket(y, Role::Server, None).await)
    }

    #[tokio::test]
    async fn a_box_side_that_goes_silent_ends_the_relay() {
        let (a_near, _a_far) = pair().await; // the window's side
        let (b_near, b_far) = pair().await; // the box's side
        // The box side never reads (so never answers a ping) and never closes.
        let silent = tokio::spawn(async move {
            let _keep = b_far;
            tokio::time::sleep(Duration::from_secs(30)).await;
        });
        let t = std::time::Instant::now();
        tokio::time::timeout(Duration::from_secs(5), relay_with(a_near, b_near, Duration::from_millis(50), Duration::from_millis(300), std::future::pending()))
            .await
            .expect("the relay ended once the box side went silent");
        assert!(t.elapsed() >= Duration::from_millis(300));
        silent.abort();
    }

    #[tokio::test]
    async fn a_box_side_that_answers_keeps_the_relay() {
        let (a_near, _a_far) = pair().await;
        let (b_near, mut b_far) = pair().await;
        // A live box side: reading answers pings (tungstenite pongs on read).
        tokio::spawn(async move { while let Some(Ok(_)) = b_far.next().await {} });
        let r = tokio::time::timeout(Duration::from_millis(800), relay_with(a_near, b_near, Duration::from_millis(50), Duration::from_millis(300), std::future::pending())).await;
        assert!(r.is_err(), "a box that answers its pings is not dropped");
    }
}
