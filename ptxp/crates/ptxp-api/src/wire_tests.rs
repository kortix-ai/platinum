//! The client, the upload protocol, ranged reads and process streams against
//! a mock server that keeps state and injects the platform's failures.
use crate::boxes::DevBox;
use crate::config::Settings;
use crate::metrics::{Event, Recorder};
use crate::mock::{Mock, Req, Resp};
use crate::volumes::{Source, UploadOpts, Uploader, Volume, BLOCK_SIZE};
use crate::{exec, sandbox, util, Bytes, Client, Ctx, Secret};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const VOL: &str = "vol_01JXABCDEFGHJKMNPQRSTVWXYZ";

#[derive(Default)]
struct Store {
    blocks: HashMap<String, Vec<u8>>,
    plans: HashMap<String, Value>,
    files: HashMap<String, Vec<u8>>,
    dirs: Vec<String>,
    next: u32,
    // Faults, each fired once.
    fail_block: HashSet<String>,
    /// A block answered 404 volume_not_found (the volume is there).
    vanish_block: HashSet<String>,
    refuse_plan: u32,
    lose_plan: bool,
    gc_block: Option<String>,
    cancelled: Vec<String>,
    /// Plans name the deflate-raw codec (a current gateway).
    codecs: bool,
    /// A control plane that predates the codec: a tagged block is a 400.
    refuse_codec: bool,
    /// Blocks that arrived deflated.
    deflated: u32,
    mtimes: HashMap<String, u64>,
}

fn sha(b: &[u8]) -> String {
    util::hex(&Sha256::digest(b))
}

fn volume_server(st: Arc<Mutex<Store>>) -> impl Fn(&Req) -> Resp + Send + Sync + 'static {
    move |r: &Req| {
        let mut s = st.lock().unwrap();
        let parts: Vec<&str> = r.path.trim_start_matches('/').split('/').collect();
        match (r.method.as_str(), parts.as_slice()) {
            ("PUT", ["v1", "volumes", name]) => Resp::json(200, json!({"id": VOL, "name": name, "head_commit_id": "c0"})),
            ("GET", ["v1", "volumes", "limits"]) => Resp::json(200, json!({"node_share": false, "max_mounts_per_sandbox": 4})),
            ("POST", ["v1", "volumes", VOL, "files", "upload"]) => {
                if s.refuse_plan > 0 {
                    s.refuse_plan -= 1;
                    return Resp::json(429, json!({"error": "all upload slots are taken", "code": "upload_slots_full", "retryAfterSeconds": 0.05}));
                }
                let plan = r.json();
                let mut missing = Vec::new();
                let mut seen = HashSet::new();
                for f in plan["files"].as_array().unwrap() {
                    for b in f["blocks"].as_array().unwrap() {
                        let b = b.as_str().unwrap().to_string();
                        if !s.blocks.contains_key(&b) && seen.insert(b.clone()) {
                            missing.push(b);
                        }
                    }
                }
                s.next += 1;
                let id = format!("upl_{}", s.next);
                s.plans.insert(id.clone(), plan);
                let codecs: Vec<&str> = if s.codecs { vec!["deflate-raw"] } else { vec![] };
                Resp::json(200, json!({"upload_id": id, "missing": missing, "codecs": codecs}))
            }
            ("PUT", ["v1", "volumes", VOL, "files", "upload", id, "blocks", h]) => {
                if !s.plans.contains_key(*id) {
                    return Resp::json(404, json!({"error": "no such upload", "code": "not_found"}));
                }
                if s.vanish_block.remove(*h) {
                    return Resp::json(404, json!({"error": "volume not found", "code": "volume_not_found"}));
                }
                if s.fail_block.remove(*h) {
                    return Resp::json(503, json!({"error": "gateway restarting", "code": "unavailable"})).header("retry-after", "0");
                }
                let body = match r.headers.get("x-pt-block-codec").map(String::as_str) {
                    None => r.body.clone(),
                    Some(_) if s.refuse_codec => return Resp::json(400, json!({"error": "block name must be a lowercase sha256", "code": "bad_request"})),
                    Some("deflate-raw") => {
                        s.deflated += 1;
                        miniz_oxide::inflate::decompress_to_vec(&r.body).expect("a raw deflate stream")
                    }
                    Some(c) => panic!("codec {c}"),
                };
                assert_eq!(sha(&body), *h, "block body matches its name");
                assert!(r.body.len() <= BLOCK_SIZE);
                s.blocks.insert(h.to_string(), body);
                Resp::empty(204)
            }
            ("POST", ["v1", "volumes", VOL, "files", "upload", id, "commit"]) => {
                if s.lose_plan {
                    s.lose_plan = false;
                    s.plans.remove(*id);
                }
                let Some(plan) = s.plans.get(*id).cloned() else {
                    return Resp::json(404, json!({"error": "no such upload", "code": "not_found"}));
                };
                if let Some(g) = s.gc_block.take() {
                    s.blocks.remove(&g);
                    return Resp::json(400, json!({"error": "blocks missing", "code": "blocks_missing", "missing": [g]}));
                }
                let mut missing = Vec::new();
                let mut out = Vec::new();
                for f in plan["files"].as_array().unwrap() {
                    let mut data = Vec::new();
                    for b in f["blocks"].as_array().unwrap() {
                        match s.blocks.get(b.as_str().unwrap()) {
                            Some(d) => data.extend_from_slice(d),
                            None => missing.push(b.clone()),
                        }
                    }
                    assert_eq!(data.len() as u64, f["size"].as_u64().unwrap());
                    out.push((f["path"].as_str().unwrap().to_string(), data, f["mtime"].as_u64().unwrap_or(0)));
                }
                if !missing.is_empty() {
                    return Resp::json(400, json!({"error": "blocks missing", "code": "blocks_missing", "missing": missing}));
                }
                for (p, d, mt) in out {
                    s.mtimes.insert(p.clone(), mt);
                    s.files.insert(p, d);
                }
                for d in plan["dirs"].as_array().unwrap() {
                    s.dirs.push(d.as_str().unwrap().into());
                }
                s.plans.remove(*id);
                s.next += 1;
                let c = format!("c{}", s.next);
                Resp::json(200, json!({"commit_id": c, "outcome": "fast", "head_commit_id": c, "files": plan["files"].as_array().unwrap().len()}))
            }
            ("DELETE", ["v1", "volumes", VOL, "files", "upload", id]) => {
                s.cancelled.push(id.to_string());
                s.plans.remove(*id);
                Resp::json(200, json!({"upload_id": id}))
            }
            ("GET", ["v1", "volumes", VOL, "files"]) => {
                // The store keeps whole seconds.
                let entries: Vec<Value> = s.files.iter().map(|(p, d)| json!({"path": p, "type": "file", "size": d.len(), "mtime": s.mtimes.get(p).copied().unwrap_or(0) / 1000 * 1000})).collect();
                Resp::json(200, json!({"entries": entries, "next_cursor": null, "commit_id": "c9"}))
            }
            ("GET", ["v1", "volumes", VOL]) => Resp::json(200, json!({"id": VOL, "name": "home-e2e-mock", "head_commit_id": "c9"})),
            ("PUT", ["v1", "volumes", VOL, "files", "content"]) => {
                let p = r.q("path").unwrap().to_string();
                s.files.insert(p.clone(), r.body.clone());
                Resp::json(201, json!({"commit_id": "cw", "outcome": "fast", "head_commit_id": "cw", "path": p, "size": r.body.len()}))
            }
            ("GET", ["v1", "volumes", VOL, "files", "content"]) => {
                let p = r.q("path").unwrap();
                let Some(d) = s.files.get(p).cloned() else {
                    return Resp::json(404, json!({"error": "no such file", "code": "file_not_found"}));
                };
                match r.headers.get("range") {
                    None => Resp::bytes(200, d.clone()).header("x-pt-content-length", d.len()).header("x-pt-commit", "c9").cut(BLOCK_SIZE + 7),
                    Some(rg) => {
                        assert_eq!(r.q("at"), Some("c9"), "a resume reads the same commit");
                        let (a, b) = rg.trim_start_matches("bytes=").split_once('-').unwrap();
                        let (a, b): (usize, usize) = (a.parse().unwrap(), b.parse().unwrap());
                        let part = d[a..=b].to_vec();
                        Resp::bytes(206, part.clone()).header("x-pt-content-length", part.len()).header("x-pt-commit", "c9")
                    }
                }
            }
            _ => Resp::json(404, json!({"error": format!("no route {} {}", r.method, r.path), "code": "not_found"})),
        }
    }
}

fn client(m: &Mock) -> Client {
    Client::new(&m.url, Secret::new("pt_live_test_secret")).unwrap()
}

/// Bytes no two blocks of which repeat (xorshift).
fn data(n: usize, seed: u8) -> Vec<u8> {
    let mut x = 0x9E37_79B9_7F4A_7C15u64 ^ u64::from(seed);
    (0..n)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            x as u8
        })
        .collect()
}

#[tokio::test]
async fn upload_sends_only_missing_blocks_and_survives_faults() {
    let st = Arc::new(Mutex::new(Store::default()));
    let m = Mock::start(volume_server(st.clone())).await;
    let c = client(&m);
    let vol = Volume::open(&c, "home-e2e-mock").await.unwrap();
    assert_eq!(vol.id(), VOL);

    let d = tempfile::tempdir().unwrap();
    let big = data(2 * BLOCK_SIZE + 12_345, 1);
    let p_big = d.path().join("big.bin");
    std::fs::write(&p_big, &big).unwrap();
    let p_same = d.path().join("same.bin");
    std::fs::write(&p_same, &big).unwrap();
    let cache = d.path().join("cache/hashes.json");

    let mk = || {
        let mut up = Uploader::new();
        up.file(p_big.clone(), "/data/big.bin", None).unwrap();
        let meta = std::fs::metadata(&p_same).unwrap();
        up.walked(p_same.clone(), "/data/same.bin", meta.len(), 0o600, 1);
        up.bytes(Bytes::from_static(b"[user]\n\tname = dev\n"), "/.gitconfig", 0o644);
        up.bytes(Bytes::new(), "/.hushlogin", 0o644);
        up.mkdir("/Desktop");
        up
    };
    {
        let mut s = st.lock().unwrap();
        // A block refused once, the org's slots full once, the plan lost once
        // (a gateway restart), and a block collected between plan and commit.
        s.fail_block.insert(sha(&big[BLOCK_SIZE..2 * BLOCK_SIZE]));
        s.refuse_plan = 1;
        s.lose_plan = true;
        s.gc_block = Some(sha(&big[..BLOCK_SIZE]));
        s.vanish_block.insert(sha(&big[2 * BLOCK_SIZE..]));
    }
    let opts = UploadOpts { hash_cache: Some(cache.clone()), ..Default::default() };
    let r = vol.upload(mk(), opts.clone(), &ptxp_ui::Quiet).await.unwrap();
    assert_eq!(r.files, 4);
    // Three distinct blocks of the big file (its twin shares them), the gitconfig,
    // and the first block again after the collection.
    assert_eq!(r.uploaded_blocks, 5);
    assert_eq!(r.commits.len(), 1);
    assert!(!r.head_commit_id.is_empty());
    {
        let s = st.lock().unwrap();
        assert_eq!(s.files["/data/big.bin"], big);
        assert_eq!(s.files["/data/same.bin"], big);
        assert_eq!(s.files["/.gitconfig"], b"[user]\n\tname = dev\n");
        assert_eq!(s.files["/.hushlogin"], b"");
        assert_eq!(s.dirs, ["/Desktop"]);
        // The lost plan was closed before planning again.
        assert_eq!(s.cancelled.len(), 1);
        assert!(s.plans.is_empty(), "no plan is left open");
    }
    assert!(cache.exists());

    // A re-upload sends nothing: every block is already there.
    let r2 = vol.upload(mk(), opts, &ptxp_ui::Quiet).await.unwrap();
    assert_eq!((r2.uploaded_blocks, r2.uploaded_bytes), (0, 0));
    assert_eq!(m.count("PUT", "/blocks/"), 5 + 2, "a refused PUT and a vanished volume once, no PUT on the second run");

    // The same path twice in one upload is refused before anything is sent.
    let mut dup = Uploader::new();
    dup.bytes(Bytes::from_static(b"a"), "/x", 0o644).bytes(Bytes::from_static(b"b"), "/x", 0o644);
    let e = vol.upload(dup, UploadOpts::default(), &ptxp_ui::Quiet).await.unwrap_err();
    assert!(e.to_string().contains("twice"), "{e}");

    // No request carried the token anywhere but the header.
    for r in m.reqs() {
        assert_eq!(r.headers.get("authorization").map(String::as_str), Some("Bearer pt_live_test_secret"));
        assert!(!r.path.contains("pt_live") && !r.query.values().any(|v| v.contains("pt_live")));
    }
}

/// Text goes deflated when the plan's gateway names the codec, noise raw;
/// a control plane that refuses the codec gets the rest of the upload raw.
#[tokio::test]
async fn blocks_go_deflated_when_the_gateway_takes_it() {
    let line = b"{\"type\":\"assistant\",\"message\":\"w0042 w1337 w0007\"}\n";
    let text: Vec<u8> = (0..2 * BLOCK_SIZE + 999).map(|i| line[i % line.len()]).collect();
    let text2: Vec<u8> = text.iter().map(|b| b.wrapping_add(1)).collect();
    let noise = data(BLOCK_SIZE, 9);
    for refuse in [false, true] {
        let st = Arc::new(Mutex::new(Store { codecs: true, refuse_codec: refuse, ..Store::default() }));
        let m = Mock::start(volume_server(st.clone())).await;
        let vol = Volume::open(&client(&m), "home-e2e-mock").await.unwrap();
        let mut up = Uploader::new();
        up.bytes(Bytes::from(if refuse { text2.clone() } else { text.clone() }), "/s.jsonl", 0o644).bytes(Bytes::from(noise.clone()), "/n.bin", 0o644);
        let r = vol.upload(up, UploadOpts::default(), &ptxp_ui::Quiet).await.unwrap();
        let s = st.lock().unwrap();
        assert_eq!(s.files["/n.bin"], noise);
        assert_eq!(r.uploaded_bytes as usize, text.len() + noise.len());
        if refuse {
            assert_eq!((s.deflated, r.deflated_blocks), (0, 0));
            assert_eq!(r.wire_bytes, r.uploaded_bytes);
            // Four blocks raw, after one to three refused deflated (those in flight at once).
            let puts = m.count("PUT", "/blocks/");
            assert!((5..=7).contains(&puts), "{puts} block PUTs");
        } else {
            assert_eq!(s.files["/s.jsonl"], text);
            // Its three text blocks deflated (two distinct shas + the tail), the noise raw.
            assert_eq!(s.deflated as u64, r.deflated_blocks);
            assert!(r.deflated_blocks >= 2);
            assert!(r.wire_bytes < (noise.len() + text.len() / 5) as u64, "{} on the wire", r.wire_bytes);
        }
    }
}

/// An unchanged file (same size, same mtime to the second) is left out, so
/// an unchanged home makes no plan and no commit at all.
#[tokio::test]
async fn unchanged_files_are_left_out() {
    let st = Arc::new(Mutex::new(Store::default()));
    let m = Mock::start(volume_server(st.clone())).await;
    let vol = Volume::open(&client(&m), "home-e2e-mock").await.unwrap();
    let d = tempfile::tempdir().unwrap();
    let f = d.path().join("s.jsonl");
    std::fs::write(&f, b"one session").unwrap();
    let mk = |mtime: u64| {
        let mut up = Uploader::new();
        up.walked(f.clone(), "/.claude/s.jsonl", 11, 0o644, mtime);
        up
    };
    let opts = UploadOpts { skip_unchanged: true, ..UploadOpts::default() };
    let r = vol.upload(mk(1_761_300_000_123), opts.clone(), &ptxp_ui::Quiet).await.unwrap();
    assert_eq!((r.files, r.skipped), (1, 0));
    let plans = m.count("POST", "/files/upload");
    let r = vol.upload(mk(1_761_300_000_123), opts.clone(), &ptxp_ui::Quiet).await.unwrap();
    assert_eq!((r.files, r.skipped, r.uploaded_bytes), (1, 1, 0));
    assert_eq!(r.head_commit_id, "c9");
    assert_eq!(m.count("POST", "/files/upload"), plans, "no plan, no commit");
    // Touched since: planned again.
    let r = vol.upload(mk(1_761_300_005_000), opts, &ptxp_ui::Quiet).await.unwrap();
    assert_eq!(r.skipped, 0);
    assert!(m.count("POST", "/files/upload") > plans);
    assert!(crate::volumes::unchanged(Some(&(5, 1_761_300_000_000)), 5, 1_761_300_000_999));
    assert!(!crate::volumes::unchanged(Some(&(5, 1_761_300_000_000)), 6, 1_761_300_000_000));
    assert!(!crate::volumes::unchanged(Some(&(5, 1_761_300_000_001)), 5, 1_761_300_000_002));
    assert!(!crate::volumes::unchanged(None, 5, 1));
}

#[tokio::test]
async fn a_failed_upload_cancels_its_plan() {
    let st = Arc::new(Mutex::new(Store::default()));
    let m = Mock::start({
        let inner = volume_server(st.clone());
        move |r: &Req| {
            if r.path.contains("/blocks/") {
                return Resp::json(400, json!({"error": "bad block", "code": "bad_request"}));
            }
            inner(r)
        }
    })
    .await;
    let vol = Volume::open(&client(&m), "home-e2e-mock").await.unwrap();
    let mut up = Uploader::new();
    up.bytes(Bytes::from(data(100, 3)), "/f", 0o644);
    let e = vol.upload(up, UploadOpts::default(), &ptxp_ui::Quiet).await.unwrap_err();
    assert!(e.to_string().contains("400"), "{e}");
    assert_eq!(st.lock().unwrap().cancelled.len(), 1);
    // A 400 is not retried.
    assert_eq!(m.count("PUT", "/blocks/"), 1);
}

#[tokio::test]
async fn writes_and_resumed_reads() {
    let st = Arc::new(Mutex::new(Store::default()));
    let m = Mock::start(volume_server(st.clone())).await;
    let vol = Volume::open(&client(&m), "home-e2e-mock").await.unwrap();
    let small = Bytes::from_static(b"{\"version\":1}");
    let r = vol.write("/.pt/manifest.json", small.clone(), Some(0o600)).await.unwrap();
    assert_eq!(r.commit_id, "cw");
    let put = m.reqs().into_iter().find(|r| r.method == "PUT" && r.path.ends_with("/files/content")).unwrap();
    assert_eq!((put.q("mode"), put.q("overwrite")), (Some("0600"), Some("true")));
    // Over 8 MiB goes through the upload protocol.
    let big = Bytes::from(data(8 * BLOCK_SIZE + 1, 9));
    vol.write("/big", big.clone(), None).await.unwrap();
    assert_eq!(st.lock().unwrap().files["/big"], big);
    assert_eq!(m.count("POST", "/files/upload"), 2, "plan + commit");

    // The server cuts the first read after 1 MiB + 7: the rest comes by range.
    let got = vol.read("/big").await.unwrap();
    assert_eq!(got, big);
    assert_eq!(vol.read_opt("/nope").await.unwrap(), None);
    assert_eq!(vol.read_opt("/.pt/manifest.json").await.unwrap().unwrap(), small);
}

#[tokio::test]
async fn refused_calls_are_sent_again_and_others_are_not() {
    let hits = Arc::new(Mutex::new(0u32));
    let h = hits.clone();
    let m = Mock::start(move |r: &Req| {
        let mut n = h.lock().unwrap();
        *n += 1;
        match r.path.as_str() {
            "/v1/refused" if *n < 3 => Resp::json(503, json!({"error": "no capacity", "code": "capacity", "retry_after": 0.01})),
            "/v1/refused" => Resp::json(200, json!({"ok": true})),
            "/v1/commit" => Resp::json(503, json!({"error": "commit failed", "code": "commit_failed"})),
            "/v1/broken" => Resp::json(500, json!({"error": "boom"})),
            "/v1/html" => Resp { status: 502, headers: vec![("content-type".into(), "text/html".into())], body: b"<html>bad gateway</html>".to_vec(), cut_after: None },
            "/v1/empty" => Resp::empty(204),
            _ => Resp::json(404, json!({"error": "nope", "code": "not_found"})),
        }
    })
    .await;
    let c = client(&m);
    let v: Value = c.post("/v1/refused").json(&json!({})).send().await.unwrap();
    assert_eq!(v["ok"], true);
    assert_eq!(*hits.lock().unwrap(), 3);

    let e = c.post("/v1/commit").send_unit().await.unwrap_err();
    assert!(e.is_commit_failed() && !e.is_refused());
    let e = c.post("/v1/broken").send_unit().await.unwrap_err();
    assert_eq!((e.status(), e.to_string().as_str()), (Some(500), "POST /v1/broken: 500 boom"));
    let e = c.get("/v1/html").send_unit().await.unwrap_err();
    assert_eq!(e.to_string(), "GET /v1/html: 502 HTTP 502");
    let e = c.get("/v1/nope").query("path", "/Users/me/.ssh/id_rsa").send_unit().await.unwrap_err();
    assert!(e.is_not_found() && !e.to_string().contains("ssh"), "{e}");
    let unit: Value = c.delete("/v1/empty").send().await.unwrap();
    assert!(unit.is_null());
    assert_eq!(m.count("POST", "/v1/commit"), 1);
    assert_eq!(m.count("POST", "/v1/broken"), 1);
}

#[tokio::test]
async fn a_refused_port_is_a_connection_error() {
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://127.0.0.1:{}", l.local_addr().unwrap().port());
    drop(l);
    let c = Client::new(&url, Secret::new("t")).unwrap();
    let e = c.get("/v1/x").query("path", "/secret").send_unit().await.unwrap_err();
    assert!(matches!(e, crate::ApiError::Connection(..)), "{e:?}");
    assert!(e.is_transient());
    assert!(!e.to_string().contains("secret"), "{e}");
}

#[tokio::test]
async fn timeouts() {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://127.0.0.1:{}", l.local_addr().unwrap().port());
    tokio::spawn(async move {
        let mut keep = Vec::new();
        while let Ok((s, _)) = l.accept().await {
            keep.push(s);
        }
    });
    let c = Client::new(&url, Secret::new("t")).unwrap();
    let t0 = std::time::Instant::now();
    let e = c.get("/v1/slow").timeout(Duration::from_millis(150)).no_retry().send_unit().await.unwrap_err();
    assert!(matches!(e, crate::ApiError::Timeout(_)), "{e:?}");
    assert!(t0.elapsed() < Duration::from_secs(2));
}

struct Spy(Mutex<Vec<Event>>);
impl Recorder for Spy {
    fn record(&self, e: &Event) {
        self.0.lock().unwrap().push(e.clone());
    }
}

fn ctx_for(m: &Mock) -> (Ctx, Arc<Spy>) {
    let spy = Arc::new(Spy(Mutex::new(Vec::new())));
    let ctx = Ctx::new(Settings { profile: "default".into(), api_url: m.url.clone(), web_url: m.url.clone(), region: None }, Secret::new("t")).unwrap().with_recorder(spy.clone());
    (ctx, spy)
}

fn the_box(m: &Mock) -> DevBox {
    DevBox::from_sandbox(&json!({"id": "sbx_01JXABCDEFGH", "name": "box-main", "state": "running", "api_url": m.url})).unwrap()
}

#[tokio::test]
async fn long_commands_stream_and_resume() {
    let streams = Arc::new(Mutex::new(0u32));
    let s2 = streams.clone();
    let m = Mock::start(move |r: &Req| match (r.method.as_str(), r.path.as_str()) {
        ("POST", "/v1/sandboxes/sbx_01JXABCDEFGH/processes") => {
            assert_eq!(r.json()["cmd"], json!(["sh", "-c", "make all"]));
            Resp::json(201, json!({"handle": "p-1", "pid": 7}))
        }
        ("GET", "/v1/sandboxes/sbx_01JXABCDEFGH/processes/p-1/stream") => {
            let mut n = s2.lock().unwrap();
            *n += 1;
            let sse = if *n == 1 {
                assert_eq!(r.q("stdout_offset"), Some("0"));
                // A line split across events, a keepalive, then the 30 min cap.
                ": keepalive\n\nevent: stdout\nid: 1\ndata: {\"type\":\"stdout\",\"data\":\"build\",\"offset\":5}\n\nevent: stdout\ndata: {\"type\":\"stdout\",\"data\":\"ing\\n\",\"offset\":9}\n\nevent: end\ndata: {\"type\":\"end\",\"reason\":\"max_duration\",\"stdout_offset\":9,\"stderr_offset\":0}\n\n"
            } else {
                assert_eq!(r.q("stdout_offset"), Some("9"), "resumed where it stopped");
                "event: stderr\ndata: {\"type\":\"stderr\",\"data\":\"warn: x\\n\",\"offset\":8}\n\nevent: stdout\ndata: {\"type\":\"stdout\",\"data\":\"done\",\"offset\":13}\n\nevent: exit\ndata: {\"type\":\"exit\",\"exit_code\":3}\n\n"
            };
            Resp { status: 200, headers: vec![("content-type".into(), "text/event-stream".into())], body: sse.as_bytes().to_vec(), cut_after: None }
        }
        _ => Resp::json(404, json!({"code": "not_found"})),
    })
    .await;
    let (ctx, spy) = ctx_for(&m);
    let lines = Mutex::new(Vec::<String>::new());
    let r = exec::run_long(&ctx, &the_box(&m), "make all", &|l: &str| lines.lock().unwrap().push(l.to_string()), Duration::from_secs(30)).await.unwrap();
    assert_eq!(r.code, 3);
    assert_eq!(r.stdout, "building\ndone");
    assert_eq!(r.stderr, "warn: x\n");
    assert_eq!(*lines.lock().unwrap(), ["building", "warn: x", "done"]);
    assert_eq!(*streams.lock().unwrap(), 2);
    let ev = spy.0.lock().unwrap();
    let long = ev.iter().find(|e| e.op == "exec.long").unwrap();
    assert!(long.ok && long.phase_ms("start").is_some());
    assert_eq!(long.attrs["exit"], 3);
}

#[tokio::test]
async fn calls_are_timed_without_their_query() {
    let m = Mock::start(|r: &Req| match r.path.as_str() {
        "/v1/sandboxes/sbx_01JXABCDEFGH/exec" => Resp::json(200, json!({"result": {"exit_code": 0, "stdout": "aarch64\n", "stderr": ""}})),
        "/v1/sandboxes/sbx_01JXABCDEFGH/files/atomic" => {
            assert_eq!((r.q("path"), r.q("mode")), (Some("/usr/local/bin/ptxp"), Some("755")));
            Resp::json(200, json!({"ok": true}))
        }
        "/v1/sandboxes/sbx_01JXABCDEFGH/expose" => Resp::json(200, json!({"url": "https://9000-x.sbx.platinum.dev/?t=1", "token": "tok"})),
        _ => Resp::json(404, json!({"code": "not_found"})),
    })
    .await;
    let (ctx, spy) = ctx_for(&m);
    let b = the_box(&m);
    let r = exec::exec(&ctx, &b, "uname -m", Duration::from_secs(10)).await.unwrap();
    assert_eq!((r.code, r.stdout.as_str()), (0, "aarch64\n"));
    sandbox::put_file(&ctx, &b, "/usr/local/bin/ptxp", Bytes::from_static(b"\x7fELF"), 0o755, true).await.unwrap();
    assert!(sandbox::put_file(&ctx, &b, "rel/path", Bytes::new(), 0o644, false).await.is_err());
    let p = sandbox::expose(&ctx, &b, 9000, Duration::from_secs(3600)).await.unwrap();
    assert_eq!((p.url.as_str(), p.token.expose()), ("https://9000-x.sbx.platinum.dev", "tok"));
    let ev = spy.0.lock().unwrap();
    let api: Vec<&Event> = ev.iter().filter(|e| e.op == "api").collect();
    assert_eq!(api.len(), 3);
    assert_eq!(api[0].attrs["route"], "/v1/sandboxes/:id/exec");
    assert_eq!(api[1].attrs["route"], "/v1/sandboxes/:id/files/atomic");
    assert_eq!(api[1].attrs["bytes_up"], 4);
    assert!(api.iter().all(|e| e.ok && e.phase_ms("headers").is_some()));
    let text = serde_json::to_string(&*ev).unwrap();
    assert!(!text.contains("/usr/local/bin") && !text.contains("tok\""), "{text}");
    assert!(ev.iter().any(|e| e.op == "exec" && e.box_name.as_deref() == Some("main")));
}

#[tokio::test]
async fn a_source_gone_since_the_walk_is_left_out() {
    let st = Arc::new(Mutex::new(Store::default()));
    let m = Mock::start(volume_server(st)).await;
    let vol = Volume::open(&client(&m), "home-e2e-mock").await.unwrap();
    let mut up = Uploader::new();
    up.files.push(crate::volumes::Planned { dst: "/gone".into(), size: 3, mode: 0o644, mtime_ms: 0, source: Source::Path { path: "/nonexistent/ptxp-test".into(), nofollow: true } });
    let r = vol.upload(up, UploadOpts::default(), &ptxp_ui::Quiet).await.unwrap();
    assert_eq!(r.vanished, ["/gone"]);
    assert_eq!(m.count("POST", "/files/upload"), 0, "nothing planned");
}

/// A file rewritten between its hashing and its upload (a live session log,
/// a config saved again) is hashed again and goes up as it is now: the upload
/// does not die on it (2026-11-11: every onboarding with a live Claude or
/// Codex session failed with "hash mismatch").
#[tokio::test]
async fn a_file_rewritten_after_hashing_goes_up_as_it_is_now() {
    let d = tempfile::tempdir().unwrap();
    let live = d.path().join("live.jsonl");
    std::fs::write(&live, b"first").unwrap();
    let st = Arc::new(Mutex::new(Store::default()));
    let inner = volume_server(st.clone());
    let (path, plans) = (live.clone(), Arc::new(std::sync::atomic::AtomicU32::new(0)));
    let seen = plans.clone();
    let m = Mock::start(move |r: &Req| {
        if r.method == "POST" && r.path.ends_with("/files/upload") && seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
            std::fs::write(&path, b"second, and longer").unwrap();
        }
        inner(r)
    })
    .await;
    let vol = Volume::open(&client(&m), "home-e2e-mock").await.unwrap();
    let mut up = Uploader::new();
    up.files.push(crate::volumes::Planned { dst: "/live.jsonl".into(), size: 5, mode: 0o644, mtime_ms: 0, source: Source::Path { path: live, nofollow: true } });
    let r = vol.upload(up, UploadOpts::default(), &ptxp_ui::Quiet).await.unwrap();
    assert!(r.vanished.is_empty(), "{:?}", r.vanished);
    assert_eq!(st.lock().unwrap().files.get("/live.jsonl").map(Vec::as_slice), Some(&b"second, and longer"[..]));
    assert_eq!(plans.load(std::sync::atomic::Ordering::SeqCst), 2, "planned again once, with the new hashes");
}

/// A file that changes every time it is read is left out after a few
/// tries, like a vanished one, and the rest of the upload goes through.
#[tokio::test]
async fn a_file_that_never_holds_still_is_left_out_and_the_rest_goes_up() {
    let d = tempfile::tempdir().unwrap();
    let (live, calm) = (d.path().join("live.log"), d.path().join("calm.txt"));
    std::fs::write(&live, b"0").unwrap();
    std::fs::write(&calm, b"steady").unwrap();
    let st = Arc::new(Mutex::new(Store::default()));
    let inner = volume_server(st.clone());
    let (path, n) = (live.clone(), Arc::new(std::sync::atomic::AtomicU32::new(0)));
    let m = Mock::start(move |r: &Req| {
        if r.method == "POST" && r.path.ends_with("/files/upload") {
            let k = n.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
            std::fs::write(&path, format!("write {k}")).unwrap();
        }
        inner(r)
    })
    .await;
    let vol = Volume::open(&client(&m), "home-e2e-mock").await.unwrap();
    let mut up = Uploader::new();
    let planned = |dst: &str, path: &std::path::Path, size: u64| crate::volumes::Planned { dst: dst.into(), size, mode: 0o644, mtime_ms: 0, source: Source::Path { path: path.into(), nofollow: true } };
    up.files.push(planned("/live.log", &live, 1));
    up.files.push(planned("/calm.txt", &calm, 6));
    let r = vol.upload(up, UploadOpts::default(), &ptxp_ui::Quiet).await.unwrap();
    assert_eq!(r.vanished, ["/live.log"]);
    let s = st.lock().unwrap();
    assert_eq!(s.files.get("/calm.txt").map(Vec::as_slice), Some(&b"steady"[..]));
    assert!(!s.files.contains_key("/live.log"));
}

/// A window looking for a running box reads the mounts and the running
/// boxes only; a full listing reads the cache's other ids too, and names the
/// gone ones (forgotten by the caller).
#[tokio::test]
async fn a_running_box_is_found_without_the_cache() {
    let m = Mock::start(|r: &Req| match (r.method.as_str(), r.path.as_str()) {
        ("GET", "/v1/volumes/home/mounts") => Resp::json(200, json!({"mounts": [{"sandbox_id": "sbx_main", "mount_path": "/home/dev"}]})),
        ("GET", "/v1/sandboxes") => Resp::json(200, json!([{"id": "sbx_main", "name": "box-main", "state": "running", "metadata": {"pt.experience": "box", "pt.box": "main", "pt.home": "home"}}])),
        ("GET", "/v1/sandboxes/sbx_stopped") => Resp::json(200, json!({"id": "sbx_stopped", "name": "box-old", "state": "stopped", "metadata": {"pt.experience": "box", "pt.box": "old", "pt.home": "home"}})),
        _ => Resp::json(404, json!({"error": "sandbox not found", "code": "not_found"})),
    })
    .await;
    let (ctx, _) = ctx_for(&m);
    let cache = [
        DevBox::from_sandbox(&json!({"id": "sbx_gone", "name": "box-gone", "state": "running"})).unwrap(),
        DevBox::from_sandbox(&json!({"id": "sbx_stopped", "name": "box-old", "state": "running"})).unwrap(),
    ];
    let (boxes, gone) = crate::boxes::list_from(&ctx, Some("main"), &cache).await.unwrap();
    assert_eq!(boxes.iter().map(|b| b.name.as_str()).collect::<Vec<_>>(), ["main"]);
    assert!(gone.is_empty());
    assert_eq!(m.count("GET", "/v1/sandboxes/sbx_"), 0, "no cached id was read");
    let (boxes, gone) = crate::boxes::list_from(&ctx, None, &cache).await.unwrap();
    assert_eq!(boxes.iter().map(|b| b.name.as_str()).collect::<Vec<_>>(), ["main", "old"]);
    assert_eq!(gone, ["gone"]);
}

/// R28: a member's key may not read the tier (403); the plan caps every
/// member reads stand in, and a slow or broken answer is no cap, never an error.
#[tokio::test]
async fn the_box_cap_falls_back_to_the_quota() {
    let m = Mock::start(|r: &Req| match r.path.as_str() {
        "/v1/billing/tier" => Resp::json(403, json!({"error": "owner/admin only", "code": "forbidden"})),
        "/v1/auth/orgs/quota" => Resp::json(200, json!({"tier": "t2", "perSandbox": {"maxCpu": 8, "maxRamMb": 16384, "maxDiskGb": 50}})),
        _ => Resp::json(404, json!({"error": "no such route", "code": "not_found"})),
    })
    .await;
    let (ctx, _) = ctx_for(&m);
    assert_eq!(crate::boxes::box_cap(&ctx).await, Some(crate::spec::Size { cpu: 8, ram_mb: 16384, disk_gb: 50 }));
    let down = Mock::start(|_: &Req| Resp::json(503, json!({"error": "database unavailable, retry", "code": "unavailable"}))).await;
    let (ctx, _) = ctx_for(&down);
    let t = std::time::Instant::now();
    assert_eq!(crate::boxes::box_cap(&ctx).await, None);
    assert!(t.elapsed() < Duration::from_secs(5), "never waits out a refusal: {:?}", t.elapsed());
}

fn stopped_box(m: &Mock) -> DevBox {
    DevBox::from_sandbox(&json!({"id": "sbx_01JXABCDEFGH", "name": "box-main", "state": "stopped", "api_url": m.url})).unwrap()
}

#[tokio::test]
async fn a_start_refused_for_unsaved_changes_says_so_and_how_to_keep_working() {
    let msg = "box-main's last session could not be saved: its changes since 00:43 are kept on host h1; the box cannot start from an older disk";
    let m = Mock::start(move |r: &Req| match (r.method.as_str(), r.path.as_str()) {
        ("POST", "/v1/sandboxes/sbx_01JXABCDEFGH/start") => {
            Resp::json(409, json!({"error": msg, "code": "root_volume_unsaved", "dirty_bytes": 14_600_000_000u64, "last_commit_at": "2026-10-27T00:43:00Z", "host_id": "h1"}))
        }
        ("GET", "/v1/sandboxes/sbx_01JXABCDEFGH") => Resp::json(200, json!({"id": "sbx_01JXABCDEFGH", "name": "box-main", "state": "stopped"})),
        _ => Resp::json(404, json!({"code": "not_found"})),
    })
    .await;
    let (ctx, _) = ctx_for(&m);
    let e = crate::boxes::wake(&ctx, stopped_box(&m)).await.unwrap_err();
    let c = e.downcast_ref::<crate::CliError>().expect("a CliError");
    assert_eq!(c.message, msg, "the server's message, verbatim");
    let hint = c.hint.as_deref().unwrap();
    assert!(hint.contains("kept on its host") && hint.contains("ptxp status") && hint.contains("ptxp fork main <new>"), "{hint}");
    assert_eq!(m.count("POST", "/start"), 1, "not retried: it cannot succeed by waiting");
}

#[tokio::test]
async fn a_start_refused_while_the_disk_is_still_saving_is_asked_again() {
    let n = Arc::new(Mutex::new(0u32));
    let n2 = n.clone();
    let m = Mock::start(move |r: &Req| match (r.method.as_str(), r.path.as_str()) {
        ("POST", "/v1/sandboxes/sbx_01JXABCDEFGH/start") => {
            let mut k = n2.lock().unwrap();
            *k += 1;
            if *k == 1 {
                Resp::json(409, json!({"error": "the last session's disk is still being saved", "code": "root_volume_flushing"}))
            } else {
                Resp::json(200, json!({"id": "sbx_01JXABCDEFGH", "state": "running"}))
            }
        }
        ("GET", "/v1/sandboxes/sbx_01JXABCDEFGH") => Resp::json(200, json!({"id": "sbx_01JXABCDEFGH", "name": "box-main", "state": "running"})),
        _ => Resp::json(404, json!({"code": "not_found"})),
    })
    .await;
    let (ctx, _) = ctx_for(&m);
    let b = crate::boxes::wake(&ctx, stopped_box(&m)).await.unwrap();
    assert!(b.is_running());
    assert_eq!(*n.lock().unwrap(), 2);
}

/// A box being archived is refused a start (`in_progress`) until its archive
/// settles; the wake waits it out, then starts it, instead of polling an
/// archiving box for BOOT_TIMEOUT and failing.
#[tokio::test]
async fn waking_an_archiving_box_waits_for_the_archive_then_starts_it() {
    let gets = Arc::new(Mutex::new(0u32));
    let started = Arc::new(Mutex::new(false));
    let (g2, s2) = (gets.clone(), started.clone());
    let m = Mock::start(move |r: &Req| match (r.method.as_str(), r.path.as_str()) {
        ("POST", "/v1/sandboxes/sbx_01JXABCDEFGH/start") => {
            if *g2.lock().unwrap() < 3 {
                Resp::json(409, json!({"error": "sandbox is archiving; retry once it settles", "code": "in_progress", "state": "archiving"}))
            } else {
                *s2.lock().unwrap() = true;
                Resp::json(200, json!({"id": "sbx_01JXABCDEFGH", "state": "running"}))
            }
        }
        ("GET", "/v1/sandboxes/sbx_01JXABCDEFGH") => {
            let mut k = g2.lock().unwrap();
            *k += 1;
            let state = if *s2.lock().unwrap() { "running" } else if *k < 3 { "archiving" } else { "archived" };
            Resp::json(200, json!({"id": "sbx_01JXABCDEFGH", "name": "box-main", "state": state}))
        }
        _ => Resp::json(404, json!({"code": "not_found"})),
    })
    .await;
    let (ctx, _) = ctx_for(&m);
    let archiving = DevBox::from_sandbox(&json!({"id": "sbx_01JXABCDEFGH", "name": "box-main", "state": "archiving", "api_url": m.url})).unwrap();
    let t = std::time::Instant::now();
    let b = crate::boxes::wake(&ctx, archiving).await.unwrap();
    assert!(b.is_running());
    assert_eq!(m.count("POST", "/start"), 2, "asked, waited out, asked again");
    assert!(t.elapsed() < Duration::from_secs(30), "{:?}", t.elapsed());
}

/// A lost box is not waited on: the wake says so at once.
#[tokio::test]
async fn waking_a_lost_box_fails_at_once() {
    let m = Mock::start(move |r: &Req| match (r.method.as_str(), r.path.as_str()) {
        ("GET", "/v1/sandboxes/sbx_01JXABCDEFGH") => Resp::json(200, json!({"id": "sbx_01JXABCDEFGH", "name": "box-main", "state": "lost"})),
        _ => Resp::json(404, json!({"code": "not_found"})),
    })
    .await;
    let (ctx, _) = ctx_for(&m);
    let lost = DevBox::from_sandbox(&json!({"id": "sbx_01JXABCDEFGH", "name": "box-main", "state": "lost", "api_url": m.url})).unwrap();
    let t = std::time::Instant::now();
    let e = crate::boxes::wake(&ctx, lost).await.unwrap_err();
    assert!(format!("{e:#}").contains("is lost"), "{e:#}");
    assert_eq!(m.count("POST", "/start"), 0);
    assert!(t.elapsed() < Duration::from_secs(5), "{:?}", t.elapsed());
}

#[test]
fn start_refusals_by_code() {
    let e = |code: &str| crate::ApiError::Http { method: "POST".into(), path: "/x".into(), status: 409, code: Some(code.into()), message: "busy now".into(), body: json!({}), retry_after: None };
    let busy = crate::boxes::start_refusal(&e("root_volume_busy"), "main").unwrap();
    assert_eq!(busy.message, "busy now");
    assert!(busy.hint.unwrap().contains("try again in a minute: `ptxp up main`"));
    assert!(crate::boxes::start_refusal(&e("root_volume_flushing"), "main").is_some());
    assert!(crate::boxes::start_refusal(&e("invalid_state"), "main").is_none());
}

#[test]
fn a_box_reads_its_root_disk_and_an_older_api_without_it() {
    let warn = DevBox::from_sandbox(&json!({
        "id": "sbx_1", "name": "box-main", "state": "running",
        "root_disk": {"volume_id": "vol_1", "mount_id": "vm_1", "state": "mounted", "saved_at": "2020-01-01T00:43:00.000Z", "unsaved_bytes": 14_600_000_000u64,
                      "warning": {"code": "tree_too_large", "message": "This box's disk is not being saved: ...", "detail": "tree_too_large: degraded: ..."}}
    }))
    .unwrap();
    assert_eq!(
        warn.disk_warning().unwrap(),
        "disk not saving since 2020-01-01 00:43 UTC (14.6 GB unsaved): the folder tree is too large to save — delete files (node_modules, caches, docker data) to recover; stopping the box now loses these changes"
    );
    let old = DevBox::from_sandbox(&json!({"id": "sbx_2", "name": "box-old", "state": "running"})).unwrap();
    assert_eq!((old.root_disk.as_ref(), old.disk_warning()), (None, None));
    // The cache keeps it (attach reads the cache), and an entry without it still reads.
    let back: DevBox = serde_json::from_value(serde_json::to_value(&warn).unwrap()).unwrap();
    assert_eq!(back.root_disk, warn.root_disk);
    let pre: DevBox = serde_json::from_value(json!({"id": "s", "name": "n", "sandbox_name": "box-n", "state": "running", "cpu": 1, "ram_mb": 1, "disk_gb": 1, "region": null, "api_url": null, "home": null})).unwrap();
    assert_eq!(pre.root_disk, None);
}

// ── a file onto a box when the files API refuses it ──────────────────────────

/// `/exec` run for real with `sh` on this machine (the box's tools: printf,
/// base64 -d, sha256sum or shasum, mv), so the parts' bytes are checked end to end.
fn run_here(r: &Req) -> Resp {
    let cmd = r.json()["cmd"].clone();
    let script = cmd[2].as_str().unwrap_or("").to_string();
    let o = std::process::Command::new("sh").arg("-c").arg(&script).output().unwrap();
    Resp::json(200, json!({"result": {"exit_code": o.status.code().unwrap_or(1), "stdout": String::from_utf8_lossy(&o.stdout), "stderr": String::from_utf8_lossy(&o.stderr)}}))
}

fn overloaded() -> Resp {
    Resp::json(503, json!({"error": "file upload spool is busy (disk-short), retry shortly", "code": "overloaded", "retry_after_s": 1})).header("retry-after", 1)
}

#[tokio::test]
async fn a_file_the_upload_spool_refuses_goes_through_exec_whole() {
    let have = |c: &str| std::process::Command::new("sh").arg("-c").arg(format!("command -v {c}")).output().is_ok_and(|o| o.status.success());
    if !have("base64") {
        return;
    }
    let puts = Arc::new(Mutex::new(0u32));
    let p2 = puts.clone();
    let m = Mock::start(move |r: &Req| match (r.method.as_str(), r.path.as_str()) {
        ("PUT", "/v1/sandboxes/sbx_01JXABCDEFGH/files/atomic") => {
            *p2.lock().unwrap() += 1;
            overloaded()
        }
        ("POST", "/v1/sandboxes/sbx_01JXABCDEFGH/exec") => run_here(r),
        _ => Resp::json(404, json!({})),
    })
    .await;
    let (ctx, spy) = ctx_for(&m);
    let b = the_box(&m);
    let d = tempfile::tempdir().unwrap();
    let dest = d.path().join("bin/ptxp");
    std::fs::create_dir_all(dest.parent().unwrap()).unwrap();
    std::fs::write(&dest, b"old build").unwrap();
    // Bigger than a few parts, with every byte value (no base64 alphabet luck).
    let data: Vec<u8> = (0..(sandbox::EXEC_PART * 3 + 4321)).map(|i| (i * 7 % 256) as u8).collect();
    let t0 = std::time::Instant::now();
    let how = sandbox::put_file_robust(&ctx, &b, dest.to_str().unwrap(), Bytes::from(data.clone()), 0o755).await.unwrap();
    assert_eq!(how, sandbox::Sent::Exec);
    assert_eq!(std::fs::read(&dest).unwrap(), data, "the bytes arrived whole, in order");
    use std::os::unix::fs::PermissionsExt;
    assert_eq!(std::fs::metadata(&dest).unwrap().permissions().mode() & 0o777, 0o755);
    assert!(t0.elapsed() < Duration::from_secs(20), "the exec path is taken within seconds, not after a minute of refusals");
    let n = *puts.lock().unwrap();
    assert!((1..=8).contains(&n), "a few PUTs before the other path: {n}");
    let ev = spy.0.lock().unwrap().clone();
    assert!(ev.iter().any(|e| e.op == "box.put_file" && e.attrs.get("reason") == Some(&json!("disk-short"))), "the spool's reason is recorded");
    assert!(ev.iter().any(|e| e.op == "box.put_file_exec" && e.ok));
}

#[tokio::test]
async fn parts_that_do_not_join_are_never_renamed_into_place() {
    let d = tempfile::tempdir().unwrap();
    let dest = d.path().join("ptxp");
    std::fs::write(&dest, b"old").unwrap();
    let parts = d.path().join("parts");
    let data = b"\x7fELF a build".repeat(500);
    use base64::Engine as _;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&data);
    for s in sandbox::exec_parts(parts.to_str().unwrap(), &b64) {
        assert!(s.len() < 128 * 1024, "one sh -c argument stays under MAX_ARG_STRLEN");
        assert!(std::process::Command::new("sh").arg("-c").arg(&s).status().unwrap().success());
    }
    // A wrong sha: the old file stays, the parts are gone.
    let o = std::process::Command::new("sh").arg("-c").arg(sandbox::join_script(parts.to_str().unwrap(), dest.to_str().unwrap(), data.len(), &"0".repeat(64), 0o755)).output().unwrap();
    assert!(!o.status.success());
    assert_eq!(std::fs::read(&dest).unwrap(), b"old");
    assert!(!parts.exists(), "the parts are removed whatever happens");
    assert_eq!(std::fs::read_dir(d.path()).unwrap().count(), 1, "no temp file is left beside the destination");
}

#[tokio::test]
async fn a_box_that_stopped_ends_the_transfer_at_once() {
    let m = Mock::start(move |r: &Req| match (r.method.as_str(), r.path.as_str()) {
        ("PUT", _) => Resp::json(409, json!({"error": "sandbox not running", "code": "sandbox_not_running"})),
        _ => Resp::json(500, json!({})),
    })
    .await;
    let (ctx, _) = ctx_for(&m);
    let b = the_box(&m);
    let e = sandbox::put_file_robust(&ctx, &b, "/usr/local/bin/ptxp", Bytes::from_static(b"x"), 0o755).await.unwrap_err();
    assert!(exec::not_running(&e), "{e:?}");
    assert_eq!(m.count("POST", "/exec"), 0, "no exec path for a box that is not running");
}

#[tokio::test]
async fn a_healthy_files_api_takes_one_put() {
    let m = Mock::start(move |r: &Req| match (r.method.as_str(), r.path.as_str()) {
        ("PUT", "/v1/sandboxes/sbx_01JXABCDEFGH/files/atomic") => Resp::json(200, json!({"ok": true})),
        _ => Resp::json(500, json!({})),
    })
    .await;
    let (ctx, _) = ctx_for(&m);
    let b = the_box(&m);
    assert_eq!(sandbox::put_file_robust(&ctx, &b, "/usr/local/bin/ptxp", Bytes::from_static(b"\x7fELF"), 0o755).await.unwrap(), sandbox::Sent::Files);
    assert_eq!(m.count("PUT", "/files/atomic"), 1);
    assert_eq!(m.count("POST", "/exec"), 0);
}

#[test]
fn the_spool_says_why_it_refused() {
    let e = |code: &str, msg: &str| crate::ApiError::Http { method: "PUT".into(), path: "/x".into(), status: 503, code: Some(code.into()), message: msg.into(), body: json!({}), retry_after: None };
    assert_eq!(sandbox::spool_refusal(&e("overloaded", "file upload spool is busy (disk-short), retry shortly")).as_deref(), Some("disk-short"));
    assert_eq!(sandbox::spool_refusal(&e("overloaded", "file upload spool is busy (org-cap), retry shortly")).as_deref(), Some("org-cap"));
    assert_eq!(sandbox::spool_refusal(&e("overloaded", "busy")), None);
    assert_eq!(sandbox::spool_refusal(&e("rate_limited", "x (y)")), None);
}
