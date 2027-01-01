//! What a forwarded port speaks, asked through the tunnel (the local
//! listener, so the answer is what a browser here gets), and which other
//! box ports an HTTP app's pages call (`http://127.0.0.1:54321` in its HTML
//! or first scripts): when one of those is shifted here, the browser talks
//! to this computer's own server on that number instead of the box's.
use super::table::Proto;
use std::collections::BTreeSet;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

/// Known not to speak HTTP: never sent a probe (Postgres logs one as an
/// invalid startup packet).
pub fn known_tcp(process: &str) -> bool {
    let p = process.split_whitespace().next().unwrap_or("").to_ascii_lowercase();
    ["postgres", "postmaster", "mysqld", "mariadbd", "redis-server", "valkey-server", "mongod", "memcached", "sshd", "dragonfly", "nats-server"]
        .iter()
        .any(|k| p == *k || p.starts_with(&format!("{k}:")))
}

/// `HEAD /` through `127.0.0.1:<local>`: Http when the answer starts
/// `HTTP/`, Tcp when something else (or a greeting) comes first, Unknown on
/// silence (a dev server compiling its first page; asked again later).
pub async fn http(local: u16, wait: Duration) -> Proto {
    let go = async {
        let mut c = TcpStream::connect(("127.0.0.1", local)).await.ok()?;
        let _ = c.set_nodelay(true);
        // A server that greets first (SMTP, MySQL, SSH) is not HTTP.
        let mut b = [0u8; 5];
        if let Ok(Ok(n)) = tokio::time::timeout(Duration::from_millis(150), c.read(&mut b)).await {
            return Some(if n >= 5 && &b == b"HTTP/" { Proto::Http } else if n == 0 { Proto::Unknown } else { Proto::Tcp });
        }
        let req = format!("HEAD / HTTP/1.1\r\nHost: localhost:{local}\r\nUser-Agent: ptxp-link-probe\r\nAccept: */*\r\nConnection: close\r\n\r\n");
        c.write_all(req.as_bytes()).await.ok()?;
        let mut got = Vec::new();
        while got.len() < 5 {
            let n = c.read(&mut b).await.ok()?;
            if n == 0 {
                break;
            }
            got.extend_from_slice(&b[..n]);
        }
        Some(if got.starts_with(b"HTTP/") { Proto::Http } else if got.is_empty() { Proto::Unknown } else { Proto::Tcp })
    };
    tokio::time::timeout(wait, go).await.ok().flatten().unwrap_or(Proto::Unknown)
}

/// One `GET path` through `127.0.0.1:<local>`, at most `cap` bytes of the
/// whole answer (head and body, chunked framing left in: a scan does not mind).
pub async fn get(local: u16, path: &str, cap: usize, wait: Duration) -> Option<Vec<u8>> {
    let go = async {
        let mut c = TcpStream::connect(("127.0.0.1", local)).await.ok()?;
        let req = format!(
            "GET {path} HTTP/1.1\r\nHost: localhost:{local}\r\nUser-Agent: ptxp-link-probe\r\nAccept: text/html,application/javascript,*/*\r\nAccept-Encoding: identity\r\nConnection: close\r\n\r\n"
        );
        c.write_all(req.as_bytes()).await.ok()?;
        let mut out = Vec::new();
        let mut buf = vec![0u8; 64 << 10];
        while out.len() < cap {
            match c.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => out.extend_from_slice(&buf[..n]),
            }
        }
        out.truncate(cap);
        Some(out)
    };
    tokio::time::timeout(wait, go).await.ok().flatten()
}

/// Every `localhost:N`, `127.0.0.1:N`, `0.0.0.0:N`, `[::1]:N` in `text`.
pub fn scan_refs(text: &[u8]) -> BTreeSet<u16> {
    let mut out = BTreeSet::new();
    for host in [&b"localhost:"[..], b"127.0.0.1:", b"0.0.0.0:", b"[::1]:"] {
        let mut at = 0;
        while let Some(i) = find(&text[at..], host) {
            let start = at + i + host.len();
            let digits = text[start..].iter().take_while(|c| c.is_ascii_digit()).count();
            // `localhost:3000abc` is not a port; `localhost:3000/`, `"`, `'` are.
            let after = text.get(start + digits).copied();
            if (2..=5).contains(&digits) && !after.is_some_and(|c| c.is_ascii_alphanumeric()) {
                if let Some(p) = std::str::from_utf8(&text[start..start + digits]).ok().and_then(|s| s.parse::<u16>().ok()) {
                    out.insert(p);
                }
            }
            at = start;
        }
    }
    out
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

/// Same-origin script sources in an HTML page (`<script src="/_next/…js">`), at most `n`.
pub fn script_srcs(html: &[u8], n: usize) -> Vec<String> {
    let text = String::from_utf8_lossy(html);
    let mut out = Vec::new();
    for part in text.split("<script").skip(1) {
        let tag = part.split('>').next().unwrap_or("");
        let Some(i) = tag.find("src=") else { continue };
        let rest = &tag[i + 4..];
        let q = rest.chars().next().unwrap_or(' ');
        let src: String = if q == '"' || q == '\'' { rest[1..].chars().take_while(|c| *c != q).collect() } else { rest.chars().take_while(|c| !c.is_whitespace()).collect() };
        // Same origin only: a path, not another host.
        if src.starts_with('/') && !src.starts_with("//") && !out.contains(&src) {
            out.push(src);
            if out.len() >= n {
                break;
            }
        }
    }
    out
}

/// The box ports an HTTP app on `local` calls: its first page and up to
/// four of its scripts, read once, cheaply (2 MiB each at most).
pub async fn app_refs(local: u16) -> BTreeSet<u16> {
    let Some(page) = get(local, "/", 1 << 20, Duration::from_secs(30)).await else { return BTreeSet::new() };
    let mut refs = scan_refs(&page);
    let body = page.windows(4).position(|w| w == b"\r\n\r\n").map(|i| &page[i + 4..]).unwrap_or(&page);
    for src in script_srcs(body, 4) {
        if let Some(js) = get(local, &src, 2 << 20, Duration::from_secs(15)).await {
            refs.extend(scan_refs(&js));
        }
    }
    refs
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn references_are_found_in_html_and_js() {
        let page = br#"<script>window.ENV={"SUPABASE_URL":"http://127.0.0.1:54321","API":"http://localhost:13008/v1"}</script>
            <script src="/_next/static/chunks/main.js" defer></script><script src='//cdn.example.com/x.js'></script>
            <script src=/app.js></script> localhost:3000abc [::1]:8080 localhost:1"#;
        assert_eq!(scan_refs(page).into_iter().collect::<Vec<_>>(), vec![8080, 13008, 54321]);
        assert_eq!(script_srcs(page, 4), vec!["/_next/static/chunks/main.js", "/app.js"]);
        assert_eq!(script_srcs(page, 1).len(), 1);
    }

    #[test]
    fn databases_get_no_probe() {
        assert!(known_tcp("postgres") && known_tcp("redis-server *:6379") && known_tcp("postgres: checkpointer"));
        assert!(!known_tcp("node") && !known_tcp("python3 -m http.server"));
    }

    #[tokio::test]
    async fn http_tcp_and_silence_are_told_apart() {
        use tokio::net::TcpListener;
        async fn server(kind: u8) -> u16 {
            let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let p = l.local_addr().unwrap().port();
            tokio::spawn(async move {
                loop {
                    let (mut s, _) = l.accept().await.unwrap();
                    tokio::spawn(async move {
                        match kind {
                            0 => {
                                let mut b = [0u8; 1024];
                                let _ = s.read(&mut b).await;
                                let _ = s.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n").await;
                            }
                            1 => {
                                let _ = s.write_all(b"220 smtp ready\r\n").await;
                            }
                            _ => tokio::time::sleep(Duration::from_secs(5)).await,
                        }
                    });
                }
            });
            p
        }
        assert_eq!(http(server(0).await, Duration::from_secs(2)).await, Proto::Http);
        assert_eq!(http(server(1).await, Duration::from_secs(2)).await, Proto::Tcp);
        assert_eq!(http(server(2).await, Duration::from_millis(400)).await, Proto::Unknown);
    }
}
