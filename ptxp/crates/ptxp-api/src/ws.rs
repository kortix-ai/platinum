//! WebSockets on the same rustls stack: the terminal and the link.
//! TCP_NODELAY, no permessage-deflate (tungstenite never offers it), and one
//! deadline for TCP + TLS + upgrade.
use super::{ApiError, Client, Result};
use std::time::Duration;
use tokio_tungstenite::tungstenite::{self, client::IntoClientRequest, http};

pub type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;
pub use tokio_tungstenite::tungstenite::Message;

/// `wss://host/path` (no query: it can carry a preview token).
fn what(url: &str) -> String {
    format!("WS {}", url.split(['?', '#']).next().unwrap_or(url))
}

/// Connect with extra headers (`authorization`, `x-pt-preview-token`, …):
/// TCP_NODELAY, no permessage-deflate, `timeout` for TCP + TLS + upgrade.
/// A refused upgrade is [`super::ApiError::Http`] with its status.
pub async fn connect(url: &str, headers: &[(&str, &str)], timeout: Duration) -> Result<Ws> {
    let w = what(url);
    let mut req = url.into_client_request().map_err(|e| ApiError::Invalid(format!("{w}: {e}")))?;
    for (k, v) in headers {
        let name = http::HeaderName::from_bytes(k.as_bytes()).map_err(|_| ApiError::Invalid(format!("{w}: bad header name {k}")))?;
        let value = http::HeaderValue::from_str(v).map_err(|_| ApiError::Invalid(format!("{w}: bad value for header {k}")))?;
        req.headers_mut().insert(name, value);
    }
    let fut = tokio_tungstenite::connect_async_tls_with_config(req, None, true, None);
    match tokio::time::timeout(timeout, fut).await {
        Err(_) => Err(ApiError::Timeout(w)),
        Ok(Ok((ws, _))) => Ok(ws),
        Ok(Err(e)) => Err(upgrade_error(&w, e)),
    }
}

/// [`connect`] with the client's bearer, only to an origin the client may
/// send it to (its own, or one [`super::pinnable_origin`] accepts).
pub async fn connect_authed(client: &Client, url: &str, headers: &[(&str, &str)], timeout: Duration) -> Result<Ws> {
    let http_url = match url.strip_prefix("ws") {
        Some(rest) => format!("http{rest}"),
        None => url.to_string(),
    };
    let origin = url::Url::parse(&http_url).map(|u| u.origin().ascii_serialization()).map_err(|e| ApiError::Invalid(format!("{}: {e}", what(url))))?;
    if origin != client.api_url() && super::pinnable_origin(client.configured_url(), &origin).is_none() {
        return Err(ApiError::Invalid(format!("refusing to send your Platinum credential to {origin}")));
    }
    let bearer = format!("Bearer {}", client.token().expose());
    let mut all: Vec<(&str, &str)> = vec![("authorization", bearer.as_str())];
    all.extend_from_slice(headers);
    connect(url, &all, timeout).await
}

/// Where the link daemon serves terminals for one box (`paths::link_term`):
/// a port on 127.0.0.1 and the bearer it wants. The file is 0600.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct LinkTerm {
    pub port: u16,
    pub token: String,
}

impl LinkTerm {
    pub fn read(box_name: &str) -> Option<LinkTerm> {
        serde_json::from_slice(&std::fs::read(super::paths::link_term(box_name)).ok()?).ok()
    }
}

/// A terminal on `box_name` through its link, when the daemon serves one:
/// the same bytes as `/terminal`, without the API edge in between. None on
/// any failure (no daemon, an older box agent, the box asleep): the caller
/// takes the platform's terminal.
pub async fn connect_link_term(box_name: &str, cols: u16, rows: u16, timeout: Duration) -> Option<Ws> {
    let t = LinkTerm::read(box_name)?;
    let bearer = format!("Bearer {}", t.token);
    connect(&format!("ws://127.0.0.1:{}/pty?cols={cols}&rows={rows}", t.port), &[("authorization", bearer.as_str())], timeout).await.ok()
}

fn upgrade_error(w: &str, e: tungstenite::Error) -> ApiError {
    match e {
        tungstenite::Error::Http(res) => {
            let status = res.status().as_u16();
            let body: serde_json::Value = res.body().as_deref().and_then(|b| serde_json::from_slice(b).ok()).unwrap_or(serde_json::Value::Null);
            let message = ["error", "message"].iter().find_map(|k| body.get(*k).and_then(|v| v.as_str()).map(String::from)).unwrap_or_else(|| format!("HTTP {status}"));
            let ra = res.headers().get("retry-after").and_then(|v| v.to_str().ok());
            ApiError::Http {
                method: "WS".into(),
                path: w.trim_start_matches("WS ").to_string(),
                status,
                code: body.get("code").and_then(|v| v.as_str()).map(String::from),
                retry_after: super::error::retry_after(ra, &body),
                message,
                body,
            }
        }
        tungstenite::Error::Io(io) if io.kind() == std::io::ErrorKind::TimedOut => ApiError::Timeout(w.to_string()),
        other => ApiError::Connection(w.to_string(), other.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Secret;

    #[tokio::test]
    async fn refuses_foreign_origins() {
        let c = Client::new("https://api.platinum.dev", Secret::new("t")).unwrap();
        let e = connect_authed(&c, "wss://evil.dev/x", &[], Duration::from_secs(1)).await.unwrap_err();
        assert!(e.to_string().contains("refusing"), "{e}");
    }

    #[tokio::test]
    async fn a_refused_upgrade_has_its_status() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut s, _) = l.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let _ = s.read(&mut buf).await;
            let body = r#"{"error":"sandbox not running","code":"sandbox_not_running"}"#;
            let _ = s.write_all(format!("HTTP/1.1 409 Conflict\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}", body.len()).as_bytes()).await;
        });
        let c = Client::new(&format!("http://127.0.0.1:{port}"), Secret::new("t")).unwrap();
        let e = connect_authed(&c, &format!("ws://127.0.0.1:{port}/v1/sandboxes/sbx_1/terminal?x=1"), &[], Duration::from_secs(5)).await.unwrap_err();
        assert_eq!(e.status(), Some(409));
        assert_eq!(e.code(), Some("sandbox_not_running"));
        assert!(!e.to_string().contains("x=1"));
    }

    #[tokio::test]
    async fn times_out() {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (_s, _) = l.accept().await.unwrap();
            tokio::time::sleep(Duration::from_secs(5)).await;
        });
        let e = connect(&format!("ws://127.0.0.1:{port}/"), &[], Duration::from_millis(200)).await.unwrap_err();
        assert!(matches!(e, ApiError::Timeout(_)));
    }
}
