//! One TCP connection carried over one WebSocket, both ends of `/tcp`.
//!
//! Binary frames are the bytes, each socket read sent at once (no batching:
//! keystrokes and HMR pings are small). An empty binary frame is a half-close
//! (the sender's side read EOF), so `curl` with a request body, `nc -N` and
//! HTTP/1.0 clients that shut down their write side still get the answer.
//! The tunnel ends when both directions finished, or at once on any error.
use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

const READ_BUF: usize = 64 * 1024;
/// A ping this often keeps a quiet tunnel (a dev server's idle WebSocket)
/// from being idled out by the preview edge, as `/ports` and `/link` do.
pub(crate) const KEEPALIVE: std::time::Duration = std::time::Duration::from_secs(20);

pub(crate) async fn pump<S>(ws: WebSocketStream<S>, tcp: TcpStream)
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let _ = tcp.set_nodelay(true);
    let (mut wtx, mut wrx) = ws.split();
    let (mut tr, mut tw) = tcp.into_split();

    let clean = {
        // TCP → WebSocket. Ok(()) once EOF was passed on.
        let up = async {
            let mut buf = vec![0u8; READ_BUF];
            let mut tick = tokio::time::interval_at(tokio::time::Instant::now() + KEEPALIVE, KEEPALIVE);
            loop {
                let n = tokio::select! {
                    n = tr.read(&mut buf) => n.map_err(drop)?,
                    _ = tick.tick() => {
                        wtx.send(Message::Ping(Vec::new().into())).await.map_err(drop)?;
                        continue;
                    }
                };
                if n == 0 {
                    wtx.send(Message::Binary(Vec::new().into())).await.map_err(drop)?;
                    return Ok::<_, ()>(());
                }
                wtx.send(Message::Binary(buf[..n].to_vec().into())).await.map_err(drop)?;
            }
        };
        // WebSocket → TCP. Ok(()) once the peer's EOF was passed on.
        let down = async {
            while let Some(m) = wrx.next().await {
                match m.map_err(drop)? {
                    Message::Binary(b) if b.is_empty() => {
                        let _ = tw.shutdown().await;
                        return Ok::<_, ()>(());
                    }
                    Message::Binary(b) => tw.write_all(&b).await.map_err(drop)?,
                    Message::Text(t) => tw.write_all(t.as_bytes()).await.map_err(drop)?,
                    Message::Close(_) => return Err(()),
                    _ => {}
                }
            }
            Err(())
        };
        tokio::pin!(up, down);
        let (mut up_done, mut down_done) = (false, false);
        while !(up_done && down_done) {
            tokio::select! {
                r = &mut up, if !up_done => match r { Ok(()) => up_done = true, Err(()) => break },
                r = &mut down, if !down_done => match r { Ok(()) => down_done = true, Err(()) => break },
            }
        }
        up_done && down_done
    };
    // A clean end gets a close frame; an error just drops both sides.
    if clean {
        if let Ok(mut ws) = wtx.reunite(wrx) {
            let _ = ws.close(None).await;
        }
    }
}
