//! A tiny HTTP/1.1 server for tests: keep-alive, Content-Length bodies, a
//! handler per request, and a log of what arrived. Responses can be cut off
//! mid-body to play a dropped connection.
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[derive(Clone, Debug)]
pub struct Req {
    pub method: String,
    /// Without the query.
    pub path: String,
    pub query: HashMap<String, String>,
    /// Lowercase names.
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

impl Req {
    pub fn json(&self) -> serde_json::Value {
        serde_json::from_slice(&self.body).unwrap_or(serde_json::Value::Null)
    }
    pub fn q(&self, k: &str) -> Option<&str> {
        self.query.get(k).map(String::as_str)
    }
}

#[derive(Clone, Debug)]
pub struct Resp {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    /// Send only this many body bytes, then close.
    pub cut_after: Option<usize>,
}

impl Resp {
    pub fn json(status: u16, v: serde_json::Value) -> Resp {
        Resp { status, headers: vec![("content-type".into(), "application/json".into())], body: serde_json::to_vec(&v).unwrap(), cut_after: None }
    }
    pub fn empty(status: u16) -> Resp {
        Resp { status, headers: vec![], body: vec![], cut_after: None }
    }
    pub fn bytes(status: u16, body: Vec<u8>) -> Resp {
        Resp { status, headers: vec![("content-type".into(), "application/octet-stream".into())], body, cut_after: None }
    }
    pub fn header(mut self, k: &str, v: impl ToString) -> Resp {
        self.headers.push((k.into(), v.to_string()));
        self
    }
    pub fn cut(mut self, n: usize) -> Resp {
        self.cut_after = Some(n);
        self
    }
}

type Handler = dyn Fn(&Req) -> Resp + Send + Sync;

pub struct Mock {
    pub url: String,
    pub log: Arc<Mutex<Vec<Req>>>,
}

impl Mock {
    pub async fn start(h: impl Fn(&Req) -> Resp + Send + Sync + 'static) -> Mock {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://127.0.0.1:{}", l.local_addr().unwrap().port());
        let log: Arc<Mutex<Vec<Req>>> = Default::default();
        let h: Arc<Handler> = Arc::new(h);
        let lg = log.clone();
        tokio::spawn(async move {
            loop {
                let Ok((s, _)) = l.accept().await else { return };
                let (h, lg) = (h.clone(), lg.clone());
                tokio::spawn(async move {
                    let _ = serve(s, h, lg).await;
                });
            }
        });
        Mock { url, log }
    }
    pub fn reqs(&self) -> Vec<Req> {
        self.log.lock().unwrap().clone()
    }
    pub fn count(&self, method: &str, path_has: &str) -> usize {
        self.reqs().iter().filter(|r| r.method == method && r.path.contains(path_has)).count()
    }
}

async fn serve(mut s: tokio::net::TcpStream, h: Arc<Handler>, log: Arc<Mutex<Vec<Req>>>) -> std::io::Result<()> {
    let mut buf = Vec::new();
    loop {
        let end = loop {
            if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break i;
            }
            let mut chunk = [0u8; 8192];
            let n = s.read(&mut chunk).await?;
            if n == 0 {
                return Ok(());
            }
            buf.extend_from_slice(&chunk[..n]);
        };
        let head = String::from_utf8_lossy(&buf[..end]).into_owned();
        buf.drain(..end + 4);
        let mut lines = head.split("\r\n");
        let mut first = lines.next().unwrap_or("").split_whitespace();
        let method = first.next().unwrap_or("").to_string();
        let target = first.next().unwrap_or("").to_string();
        let headers: HashMap<String, String> = lines.filter_map(|l| l.split_once(':')).map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string())).collect();
        let len: usize = headers.get("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
        while buf.len() < len {
            let mut chunk = [0u8; 65536];
            let n = s.read(&mut chunk).await?;
            if n == 0 {
                return Ok(());
            }
            buf.extend_from_slice(&chunk[..n]);
        }
        let body: Vec<u8> = buf.drain(..len).collect();
        let (path, q) = target.split_once('?').unwrap_or((&target, ""));
        let query = url::form_urlencoded::parse(q.as_bytes()).into_owned().collect();
        let req = Req { method, path: path.to_string(), query, headers, body };
        log.lock().unwrap().push(req.clone());
        let r = h(&req);
        let mut out = format!("HTTP/1.1 {} X\r\ncontent-length: {}\r\n", r.status, r.body.len());
        for (k, v) in &r.headers {
            out.push_str(&format!("{k}: {v}\r\n"));
        }
        out.push_str("\r\n");
        s.write_all(out.as_bytes()).await?;
        match r.cut_after {
            Some(n) => {
                s.write_all(&r.body[..n.min(r.body.len())]).await?;
                s.flush().await?;
                return Ok(());
            }
            None => s.write_all(&r.body).await?,
        }
    }
}
