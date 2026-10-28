//! Terminals over the link, this computer's side: the daemon serves
//! `ws://127.0.0.1:<port>/pty?cols=&rows=` for its box (bearer from the 0600
//! `link-<box>.term` file) and relays each one to the agent's `/pty` through
//! the private preview. `ptxp attach` tries it first
//! (`ptxp_api::ws::connect_link_term`) and takes the platform's `/terminal`
//! on any failure. The agent is dialled before the local upgrade is
//! answered, so a box that cannot serve one is a refused connect (attach
//! falls back at once), never a socket that opens and then drops.
use super::agent::{read_head, reply, upgrade};
use super::daemon::{log, DialError, Session};
use futures_util::{SinkExt, StreamExt};
use ptxp_api::ws::LinkTerm;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message;

/// How long a terminal waits for a link that is being prepared.
const TRANSPORT_WAIT: Duration = Duration::from_millis(1500);
/// The agent's shell prints its prompt at once; an upgrade with nothing
/// behind it (a proxy answering for a box that is gone) stays silent.
const FIRST_BYTE_WAIT: Duration = Duration::from_millis(2000);

/// The endpoint file, removed again when the server ends.
pub(crate) struct Endpoint {
    path: PathBuf,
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
    let accept = tokio_tungstenite::tungstenite::handshake::derive_accept_key(key.as_bytes());
    let Some(mut down) = upgrade(sock, &accept, None, rest).await else { return };
    if down.send(first).await.is_err() {
        return;
    }
    relay(down, up).await;
}

/// Frames both ways until either side closes (its close frame passed on).
/// The client's pings are answered here, so they prove only this computer is
/// there. The box side (`b`) is pinged every [`BOX_PING`] (which also keeps
/// the edge from idling a quiet terminal out) and a box side silent for
/// [`BOX_DEAD`] ends the relay: the client's own reconnect takes over. Without
/// it a box connection that died without a close left the window waiting
/// forever on answers from this computer.
async fn relay<A, B>(a: A, b: B)
where
    A: StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + SinkExt<Message> + Unpin,
    B: StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + SinkExt<Message> + Unpin,
{
    relay_with(a, b, BOX_PING, BOX_DEAD).await
}

/// How often the box side is pinged.
const BOX_PING: Duration = Duration::from_secs(5);
/// Silence from the box side that means its connection is gone.
const BOX_DEAD: Duration = Duration::from_secs(15);

async fn relay_with<A, B>(a: A, b: B, ping: Duration, dead: Duration)
where
    A: StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + SinkExt<Message> + Unpin,
    B: StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + SinkExt<Message> + Unpin,
{
    let (mut atx, mut arx) = a.split();
    let (mut btx, mut brx) = b.split();
    let heard = std::sync::Mutex::new(std::time::Instant::now());
    let ab = async {
        let mut tick = tokio::time::interval_at(tokio::time::Instant::now() + ping, ping);
        loop {
            let m = tokio::select! {
                m = arx.next() => match m { Some(Ok(m)) => m, _ => break },
                _ = tick.tick() => {
                    if heard.lock().map(|h| h.elapsed() > dead).unwrap_or(false) {
                        break;
                    }
                    if btx.send(Message::Ping(Vec::new().into())).await.is_err() {
                        break;
                    }
                    continue;
                }
            };
            let close = matches!(m, Message::Close(_));
            if matches!(m, Message::Ping(_) | Message::Pong(_) | Message::Frame(_)) {
                continue;
            }
            if btx.send(m).await.is_err() || close {
                break;
            }
        }
        let _ = btx.close().await;
    };
    let ba = async {
        while let Some(Ok(m)) = brx.next().await {
            if let Ok(mut h) = heard.lock() {
                *h = std::time::Instant::now();
            }
            let close = matches!(m, Message::Close(_));
            if matches!(m, Message::Ping(_) | Message::Pong(_) | Message::Frame(_)) {
                continue;
            }
            if atx.send(m).await.is_err() || close {
                break;
            }
        }
        let _ = atx.close().await;
    };
    tokio::select! { _ = ab => {}, _ = ba => {} }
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
        tokio::time::timeout(Duration::from_secs(5), relay_with(a_near, b_near, Duration::from_millis(50), Duration::from_millis(300)))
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
        let r = tokio::time::timeout(Duration::from_millis(800), relay_with(a_near, b_near, Duration::from_millis(50), Duration::from_millis(300))).await;
        assert!(r.is_err(), "a box that answers its pings is not dropped");
    }
}
