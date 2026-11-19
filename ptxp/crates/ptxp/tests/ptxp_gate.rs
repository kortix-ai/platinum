//! PTXP is only for an org that has it (ptxp-api auth::require_ptxp, GET
//! /v1/auth/me features.ptxpEnabled). The real binary against a stand-in
//! control plane, with HOME and the XDG dirs in a temporary directory: for an
//! org without PTXP a command stops before any other request, `ptxp login`
//! stores nothing, and both exit 1; for an org with it nothing changes, and
//! the yes is remembered so the next command does not ask again.
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex};

const KEY: &str = "pt_live_ptxpgatetest";

struct Api {
    url: String,
    /// 0: no PTXP, 1: PTXP, 2: the field missing (an older control plane).
    mode: Arc<AtomicU8>,
    seen: Arc<Mutex<Vec<String>>>,
}

fn api() -> Api {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    let mode = Arc::new(AtomicU8::new(0));
    let seen = Arc::new(Mutex::new(Vec::new()));
    let (m, s) = (mode.clone(), seen.clone());
    std::thread::spawn(move || {
        for conn in l.incoming() {
            let Ok(mut c) = conn else { continue };
            let mut buf = Vec::new();
            let mut b = [0u8; 4096];
            while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                match c.read(&mut b) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => buf.extend_from_slice(&b[..n]),
                }
            }
            let head = String::from_utf8_lossy(&buf).to_string();
            let line = head.lines().next().unwrap_or("").to_string();
            let mut parts = line.split_whitespace();
            let (method, path) = (parts.next().unwrap_or("").to_string(), parts.next().unwrap_or("").split('?').next().unwrap_or("").to_string());
            s.lock().unwrap().push(format!("{method} {path}"));
            let authed = head.lines().any(|h| h.to_ascii_lowercase() == format!("authorization: bearer {KEY}"));
            let (status, body) = if !authed {
                (401, r#"{"error":"unauthorized"}"#.to_string())
            } else if path == "/v1/auth/me" {
                let features = match m.load(Ordering::SeqCst) {
                    0 => r#"{"ptxpEnabled":false}"#,
                    1 => r#"{"ptxpEnabled":true}"#,
                    _ => "{}",
                };
                (200, format!(r#"{{"orgId":"org_test","activeOrg":{{"id":"org_test","name":"Acme"}},"user":{{"email":"a@b.c"}},"orgRole":"owner","features":{features}}}"#))
            } else if path == "/v1/sandboxes" || path == "/v1/volumes" {
                (200, r#"{"data":[],"items":[],"has_more":false}"#.to_string())
            } else {
                (404, r#"{"error":"no such route","code":"not_found"}"#.to_string())
            };
            let _ = write!(c, "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
        }
    });
    Api { url, mode, seen }
}

fn ptxp(dir: &Path, api: &Api, args: &[&str], key: bool) -> (i32, String) {
    let mut c = Command::new(env!("CARGO_BIN_EXE_ptxp"));
    c.args(args)
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("HOME", dir)
        .env("XDG_CONFIG_HOME", dir.join("config"))
        .env("XDG_STATE_HOME", dir.join("state"))
        .env("XDG_CACHE_HOME", dir.join("cache"))
        .env("PLATINUM_API_URL", &api.url)
        .env("PTXP_TELEMETRY", "0")
        .env("NO_COLOR", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if key {
        c.env("PLATINUM_API_KEY", KEY);
    }
    let mut child = c.spawn().unwrap();
    if !key {
        child.stdin.take().unwrap().write_all(KEY.as_bytes()).unwrap();
    }
    let o = child.wait_with_output().unwrap();
    (o.status.code().unwrap_or(-1), String::from_utf8_lossy(&o.stderr).to_string())
}

fn seen(api: &Api) -> Vec<String> {
    std::mem::take(&mut *api.seen.lock().unwrap())
}

fn stored_key(dir: &Path) -> bool {
    std::fs::read_to_string(dir.join("config/platinum/credentials")).is_ok_and(|s| s.contains(KEY))
}

#[test]
fn an_org_without_ptxp_is_refused_before_anything_else() {
    for mode in [0u8, 2] {
        let api = api();
        api.mode.store(mode, Ordering::SeqCst);
        let dir = tempfile::tempdir().unwrap();
        let (code, err) = ptxp(dir.path(), &api, &["status", "--plain"], true);
        assert_eq!(code, 1, "{err}");
        assert!(err.contains("PTXP isn't available for Acme (org_test); nothing was created"), "{err}");
        assert_eq!(seen(&api), vec!["GET /v1/auth/me"]);
        // A no is never remembered: the next command asks again.
        let (code, _) = ptxp(dir.path(), &api, &["status", "--plain"], true);
        assert_eq!(code, 1);
        assert_eq!(seen(&api), vec!["GET /v1/auth/me"]);
    }
}

#[test]
fn ptxp_login_for_an_org_without_ptxp_stores_nothing() {
    let api = api();
    let dir = tempfile::tempdir().unwrap();
    let (code, err) = ptxp(dir.path(), &api, &["login", "--token", "-", "--plain"], false);
    assert_eq!(code, 1, "{err}");
    assert!(err.contains("PTXP isn't available for Acme (org_test); nothing was saved"), "{err}");
    assert!(!stored_key(dir.path()));
}

#[test]
fn an_org_with_ptxp_sees_no_change_and_is_asked_once() {
    let api = api();
    api.mode.store(1, Ordering::SeqCst);
    let dir = tempfile::tempdir().unwrap();
    let (code, err) = ptxp(dir.path(), &api, &["login", "--token", "-", "--plain"], false);
    assert_eq!(code, 0, "{err}");
    assert!(stored_key(dir.path()));
    seen(&api);
    let (_, err) = ptxp(dir.path(), &api, &["status", "--plain"], true);
    assert!(!err.contains("PTXP isn't available"), "{err}");
    let first = seen(&api);
    assert_eq!(first.first().map(String::as_str), Some("GET /v1/auth/me"));
    assert!(first.iter().any(|r| r == "GET /v1/sandboxes"), "{first:?}");
    // Remembered: the next command goes straight to work.
    let (_, _) = ptxp(dir.path(), &api, &["status", "--plain"], true);
    assert!(!seen(&api).iter().any(|r| r == "GET /v1/auth/me"));
    // The remembered yes holds no key.
    let access = std::fs::read_to_string(dir.path().join("state/ptxp/ptxp-access")).unwrap();
    assert!(!access.contains(KEY));
}
