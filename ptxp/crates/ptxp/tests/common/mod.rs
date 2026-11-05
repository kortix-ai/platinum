//! What the chaos tests share: a stand-in control plane that fails on
//! purpose, and the real ptxp binary run against it with HOME and every XDG
//! directory in a temporary folder (never the developer's own config).
#![allow(dead_code)]
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub const KEY: &str = "pt_live_chaostest";

/// How the stand-in answers.
#[derive(Clone, Copy, Debug)]
pub enum Mode {
    /// A healthy API for an org with PTXP and no machines.
    Ok,
    /// Takes the connection and never answers (a blackholed API).
    Blackhole,
    /// Every request answers this status with a JSON error.
    Status(u16),
    /// 200 with an HTML page (a Wi-Fi login page on plain HTTP).
    Html,
    /// 302 to a login page (a captive portal).
    Redirect,
    /// Bytes that are not TLS on an https URL (a proxy, a portal on 443).
    NotTls,
    /// Answers after this many ms (a slow API).
    Slow(u64),
}

pub struct Api {
    pub url: String,
}

/// A stand-in on 127.0.0.1 answering every connection per `mode`.
pub fn api(mode: Mode) -> Api {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = l.local_addr().unwrap();
    let url = match mode {
        Mode::NotTls => format!("https://{addr}"),
        _ => format!("http://{addr}"),
    };
    std::thread::spawn(move || {
        for c in l.incoming() {
            let Ok(c) = c else { continue };
            std::thread::spawn(move || serve(c, mode));
        }
    });
    Api { url }
}

/// An API URL whose port refuses connections.
pub fn refused_url() -> String {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = l.local_addr().unwrap();
    drop(l);
    format!("http://{addr}")
}

fn serve(mut c: TcpStream, mode: Mode) {
    let _ = c.set_read_timeout(Some(Duration::from_secs(60)));
    if let Mode::NotTls = mode {
        let _ = c.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 5\r\n\r\nhello");
        return;
    }
    loop {
        let mut buf = Vec::new();
        let mut b = [0u8; 4096];
        while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
            match c.read(&mut b) {
                Ok(0) | Err(_) => return,
                Ok(n) => buf.extend_from_slice(&b[..n]),
            }
        }
        let head = String::from_utf8_lossy(&buf).to_string();
        let path = head
            .lines()
            .next()
            .unwrap_or("")
            .split_whitespace()
            .nth(1)
            .unwrap_or("")
            .split('?')
            .next()
            .unwrap_or("")
            .to_string();
        let (status, ctype, body, extra) = match mode {
            Mode::Blackhole => {
                std::thread::sleep(Duration::from_secs(600));
                return;
            }
            Mode::Status(s) => (
                s,
                "application/json",
                format!(r#"{{"error":"chaos {s}","code":"chaos"}}"#),
                String::new(),
            ),
            Mode::Html => (
                200,
                "text/html",
                "<html><body>Sign in to the Wi-Fi</body></html>".to_string(),
                String::new(),
            ),
            Mode::Redirect => (
                302,
                "text/html",
                String::new(),
                "location: http://login.wifi.example/\r\n".to_string(),
            ),
            Mode::Slow(ms) => {
                std::thread::sleep(Duration::from_millis(ms));
                ok(&path)
            }
            Mode::Ok => ok(&path),
            Mode::NotTls => unreachable!(),
        };
        let reason = if status < 400 { "OK" } else { "ERR" };
        let r = format!("HTTP/1.1 {status} {reason}\r\ncontent-type: {ctype}\r\ncontent-length: {}\r\n{extra}\r\n{body}", body.len());
        if c.write_all(r.as_bytes()).is_err() {
            return;
        }
    }
}

fn ok(path: &str) -> (u16, &'static str, String, String) {
    if path == "/v1/auth/me" {
        let me = r#"{"orgId":"org_chaos","activeOrg":{"id":"org_chaos","name":"Chaos"},"user":{"email":"c@h.os"},"orgRole":"owner","features":{"ptxpEnabled":true}}"#;
        return (200, "application/json", me.to_string(), String::new());
    }
    if path.starts_with("/v1/sandboxes") || path.starts_with("/v1/volumes") {
        return (
            200,
            "application/json",
            r#"{"data":[],"items":[],"has_more":false}"#.to_string(),
            String::new(),
        );
    }
    (
        404,
        "application/json",
        r#"{"error":"no such route","code":"not_found"}"#.to_string(),
        String::new(),
    )
}

/// A temporary HOME with the XDG folders inside it.
pub struct Home {
    pub dir: tempfile::TempDir,
}

impl Home {
    pub fn new() -> Home {
        let dir = tempfile::tempdir().unwrap();
        for d in ["config/platinum", "state", "cache", "Projects/app"] {
            std::fs::create_dir_all(dir.path().join(d)).unwrap();
        }
        Home { dir }
    }
    pub fn path(&self) -> &Path {
        self.dir.path()
    }
    pub fn config(&self) -> PathBuf {
        self.path().join("config/platinum")
    }
    /// A folder the shell hook opens on the box ([hook] paths).
    pub fn hook_folder(&self) -> PathBuf {
        self.path().join("Projects/app")
    }
    /// The hook configured for [`Home::hook_folder`].
    pub fn with_hook_folder(&self) -> &Home {
        let f = self.hook_folder().canonicalize().unwrap();
        std::fs::write(
            self.config().join("ptxp.toml"),
            format!("[hook]\npaths = [{:?}]\n", f.display().to_string()),
        )
        .unwrap();
        self
    }
    pub fn env(&self, c: &mut Command, api_url: &str) {
        c.env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .env("HOME", self.path())
            .env("XDG_CONFIG_HOME", self.path().join("config"))
            .env("XDG_STATE_HOME", self.path().join("state"))
            .env("XDG_CACHE_HOME", self.path().join("cache"))
            .env("PLATINUM_API_URL", api_url)
            .env("PLATINUM_API_KEY", KEY)
            .env("PTXP_TELEMETRY", "0")
            .env("PTXP_NO_UPDATE", "1")
            .env("PT_LINK", "0")
            .env("NO_COLOR", "1")
            .env("SHELL", "/bin/zsh");
    }
}

/// What a run of ptxp did.
#[derive(Debug)]
pub struct Ran {
    pub code: Option<i32>,
    pub stderr: String,
    pub stdout: String,
    pub took: Duration,
}

/// `bin args` in `home` against `api_url`, killed (and failed) past `limit`:
/// a chaos test can never hang CI, it reports the hang.
pub fn run_bin(
    bin: &Path,
    home: &Home,
    api_url: &str,
    args: &[&str],
    extra: &[(&str, &str)],
    limit: Duration,
) -> Ran {
    let mut c = Command::new(bin);
    home.env(&mut c, api_url);
    for (k, v) in extra {
        c.env(k, v);
    }
    c.args(args)
        .current_dir(home.path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let t0 = Instant::now();
    let mut child = c.spawn().unwrap();
    let (mut out, mut err) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
    let o = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = out.read_to_string(&mut s);
        s
    });
    let e = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = err.read_to_string(&mut s);
        s
    });
    let code = loop {
        if let Some(s) = child.try_wait().unwrap() {
            break s.code();
        }
        if t0.elapsed() > limit {
            let _ = child.kill();
            let _ = child.wait();
            panic!("ptxp {args:?} still running after {limit:?}: a hang");
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    let took = t0.elapsed();
    Ran {
        code,
        stderr: e.join().unwrap(),
        stdout: o.join().unwrap(),
        took,
    }
}

pub fn run(home: &Home, api_url: &str, args: &[&str], limit: Duration) -> Ran {
    run_bin(
        Path::new(env!("CARGO_BIN_EXE_ptxp")),
        home,
        api_url,
        args,
        &[],
        limit,
    )
}

/// The last non-empty stderr lines (the error is always the last).
pub fn tail(s: &str, n: usize) -> String {
    let v: Vec<&str> = s.lines().filter(|l| !l.trim().is_empty()).collect();
    v[v.len().saturating_sub(n)..].join("\n")
}
