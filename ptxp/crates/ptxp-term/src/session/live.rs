//! The session against the live platform: new window → prompt and keystroke
//! echo, measured. Ignored unless asked for:
//!
//! ```text
//! PTXP_LIVE=1 cargo test -p ptxp-term live -- --ignored --nocapture
//! ```
//!
//! Creates one sandbox `e2e-term-<id>` from the `pt-experience` template in
//! the profile's org and deletes it at the end. The token is read in-process
//! from the credentials file and only ever goes in a header.

use super::*;
use ptxp_api::boxes::BoxState;
use serde_json::{json, Value};

const TMUX_CONF: &str = r#"set -g default-terminal "tmux-256color"
set -ga terminal-features ",*:RGB:clipboard:extkeys:focus:title:usstyle:sync"
set -g escape-time 0
set -g status off
set -g history-limit 100000
set -g set-clipboard on
set -g focus-events on
set -g extended-keys always
setw -g aggressive-resize on
set -ga terminal-overrides ",*:smcup@:rmcup@"
"#;

struct Live {
    http: reqwest::Client,
    api: String,
    auth: String,
}

impl Live {
    fn from_profile() -> Live {
        // SAFETY: getpwuid's static storage, read at once.
        let home = unsafe { std::ffi::CStr::from_ptr((*libc::getpwuid(libc::getuid())).pw_dir).to_string_lossy().into_owned() };
        let creds = std::fs::read_to_string(format!("{home}/.config/platinum/credentials")).expect("a login");
        let token = creds
            .lines()
            .filter_map(|l| l.split_once('='))
            .find(|(k, _)| k.trim() == "default")
            .map(|(_, v)| v.trim().to_string())
            .expect("a default profile");
        Live { http: reqwest::Client::new(), api: "https://api.platinum.dev".into(), auth: format!("Bearer {token}") }
    }
    async fn call(&self, m: reqwest::Method, path: &str, body: Option<Value>) -> Value {
        let mut r = self.http.request(m, format!("{}{path}", self.api)).header("authorization", &self.auth);
        if let Some(b) = body {
            r = r.json(&b);
        }
        let res = r.timeout(Duration::from_secs(200)).send().await.expect("api");
        let st = res.status();
        let v: Value = res.json().await.unwrap_or(Value::Null);
        assert!(st.is_success(), "{path}: {st} {v}");
        v
    }
    async fn sh(&self, id: &str, script: &str) -> (i64, String) {
        let v = self.call(reqwest::Method::POST, &format!("/v1/sandboxes/{id}/exec"), Some(json!({"cmd": ["sh", "-c", script], "timeout_ms": 60000}))).await;
        let r = v.get("result").cloned().unwrap_or(v);
        let code = r["exit_code"].as_i64().unwrap_or(-1);
        if code != 0 {
            eprintln!("exec exit {code}: {}", r["stderr"].as_str().unwrap_or(""));
        }
        (code, r["stdout"].as_str().unwrap_or("").to_string())
    }
}

impl Remote for Live {
    async fn connect(&self, b: &DevBox) -> Result<Ws, ApiError> {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        let url = format!("{}/v1/sandboxes/{}/terminal", self.api.replacen("https", "wss", 1), b.id);
        let mut req = url.into_client_request().unwrap();
        req.headers_mut().insert("authorization", self.auth.parse().unwrap());
        let (ws, _) = tokio_tungstenite::connect_async_with_config(req, None, true)
            .await
            .map_err(|e| ApiError::Connection("terminal".into(), e.to_string()))?;
        Ok(ws)
    }
    async fn exec(&self, b: &DevBox, script: String) -> Option<String> {
        let (code, out) = self.sh(&b.id, &script).await;
        (code == 0).then_some(out)
    }
    async fn lookup(&self, b: &DevBox) -> anyhow::Result<DevBox> {
        Ok(b.clone())
    }
    fn remember(&self, _b: &DevBox) {}
    fn forget(&self, _b: &DevBox) {}
    fn dim(&self, s: &str) -> String {
        s.to_string()
    }
}

type Chunks = Vec<(Instant, Vec<u8>)>;

#[derive(Clone, Default)]
struct Stamped(Arc<Mutex<Chunks>>);

impl Out for Stamped {
    fn write(&mut self, data: &[u8]) {
        self.0.lock().unwrap().push((Instant::now(), data.to_vec()));
    }
}

impl Stamped {
    fn len(&self) -> usize {
        self.0.lock().unwrap().len()
    }
    fn text(&self) -> String {
        self.0.lock().unwrap().iter().map(|(_, d)| String::from_utf8_lossy(d).into_owned()).collect()
    }
}

/// One attach: (timings, ms to a quiet prompt, echo samples in ms).
async fn one(live: &Live, b: &DevBox, keys: usize) -> (Timings, u64, Vec<u64>) {
    let (ktx, input) = mpsc::channel(64);
    let (etx, events) = mpsc::unbounded_channel();
    let size = Arc::new(Mutex::new((120u16, 40u16)));
    let sz = size.clone();
    let out = Stamped::default();
    let term = Term {
        input,
        events,
        out: Box::new(out.clone()),
        size: Box::new(move || *sz.lock().unwrap()),
        tty: true,
        guard: None,
        stop: Arc::new(AtomicBool::new(false)),
        wakes: Some(ptxp_api::wake::Wakes::manual()),
    };
    let t0 = Instant::now();
    let opts = AttachOpts::default();
    let session = crate::session_name(None);
    let drive = async {
        // The prompt: the image's `›`.
        let prompt_ms = loop {
            tokio::time::sleep(Duration::from_millis(2)).await;
            if let Some((at, _)) = out.0.lock().unwrap().iter().find(|(_, d)| String::from_utf8_lossy(d).contains('›')) {
                break at.duration_since(t0).as_millis() as u64;
            }
            assert!(t0.elapsed() < Duration::from_secs(30), "no prompt: {:?}", out.text());
        };
        if std::env::var("PTXP_LIVE_DUMP").is_ok() {
            for (at, d) in out.0.lock().unwrap().iter() {
                let t: String = String::from_utf8_lossy(d).chars().take(160).collect();
                eprintln!("  {:>5} ms {:>5} B {t:?}", at.duration_since(t0).as_millis(), d.len());
            }
        }
        let mut echo = Vec::new();
        for _ in 0..keys {
            let n = out.len();
            let sent = Instant::now();
            ktx.send(Input::Data(Bytes::from_static(b"x"))).await.unwrap();
            while out.len() == n {
                tokio::time::sleep(Duration::from_micros(200)).await;
                assert!(sent.elapsed() < Duration::from_secs(5), "no echo");
            }
            echo.push(out.0.lock().unwrap()[n].0.duration_since(sent).as_millis() as u64);
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
        // A resize reaches the shell's size (stty on tmux's tty + resize-window).
        *size.lock().unwrap() = (150, 45);
        etx.send(Event::Winch).unwrap();
        tokio::time::sleep(Duration::from_millis(900)).await;
        ktx.send(Input::Data(Bytes::from_static(b"\x15echo size=$(tput cols)x$(tput lines)\r"))).await.unwrap();
        let t = Instant::now();
        while !out.text().contains("size=150x45") {
            tokio::time::sleep(Duration::from_millis(10)).await;
            assert!(t.elapsed() < Duration::from_secs(5), "resize did not reach the shell: {:?}", &out.text()[out.text().len().saturating_sub(300)..]);
        }
        ktx.send(Input::Data(Bytes::from_static(b"\x15exit\r"))).await.unwrap();
        (prompt_ms, echo)
    };
    let ((r, times), (prompt_ms, echo)) = tokio::join!(run_timed(live, b.clone(), &session, &opts, term, Tuning::default()), drive);
    assert_eq!(r.unwrap(), 0, "{}", out.text());
    (times, prompt_ms, echo)
}

fn pct(v: &mut [u64], p: usize) -> u64 {
    v.sort_unstable();
    v[(v.len() - 1) * p / 100]
}

#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn live_attach() {
    if std::env::var("PTXP_LIVE").as_deref() != Ok("1") {
        return;
    }
    let live = Arc::new(Live::from_profile());
    let name = format!("e2e-term-{}", crate::new_tab_id());
    let t = Instant::now();
    let sb = live
        .call(reqwest::Method::POST, "/v1/sandboxes?wait_for_state=running&wait_timeout_ms=180000", Some(json!({"template": "pt-experience", "name": name})))
        .await;
    let id = sb["id"].as_str().unwrap().to_string();
    eprintln!("created {name} ({id}) in {} ms", t.elapsed().as_millis());
    let (l2, id2, name2) = (live.clone(), id.clone(), name.clone());
    // On its own task so a failed assertion still deletes the sandbox.
    let result = tokio::spawn(async move {
        let (live, id, name) = (l2, id2, name2);
        let setup = format!(
            "id ubuntu >/dev/null 2>&1 && userdel -r ubuntu 2>/dev/null; id dev >/dev/null 2>&1 || useradd -m -s /usr/bin/zsh -u 1000 dev; [ -f /home/dev/.zshrc ] || {{ cp /etc/pt-experience/zshrc /home/dev/.zshrc 2>/dev/null || touch /home/dev/.zshrc; chown dev /home/dev/.zshrc; }}; \
             cat > /etc/tmux.conf <<'PTTMUX'\n{TMUX_CONF}PTTMUX\nid -u dev"
        );
        let (code, uid) = live.sh(&id, &setup).await;
        assert_eq!(code, 0);
        eprintln!("dev uid {}", uid.trim());
        let b = DevBox {
            id: id.clone(),
            name: name.clone(),
            sandbox_name: name.clone(),
            state: BoxState::Running,
            cpu: 0,
            ram_mb: 0,
            disk_gb: 0,
            region: None,
            api_url: None,
            home: None,
            error: None,
            root_disk: None,
            work_disk: None,
            scratch_disk: None,
            created_at: None,
            last_active_at: None,
            role: None,
            supersedes: None,
            live: None,
            health: None,
            auto_stop_minutes: None,
        };
        // The edge answers client pings (the keepalive relies on it).
        let mut ws = live.connect(&b).await.unwrap();
        ws.send(Message::Ping(Bytes::from_static(b"k"))).await.unwrap();
        let t = Instant::now();
        let pong = loop {
            match tokio::time::timeout(Duration::from_secs(5), ws.next()).await {
                Ok(Some(Ok(Message::Pong(_)))) => break true,
                Ok(Some(Ok(_))) => continue,
                _ => break false,
            }
        };
        eprintln!("pong {pong} in {} ms", t.elapsed().as_millis());
        drop(ws);
        let (cold, cold_prompt, mut e1) = one(&live, &b, 20).await;
        eprintln!("cold: {cold:?} prompt {cold_prompt} ms");
        // A tmux server already running (another window open): the usual new window.
        live.sh(&id, "su - dev -c 'tmux new-session -d -s keeper' ; true").await;
        let mut warm = Vec::new();
        for _ in 0..3 {
            let (w, p, e) = one(&live, &b, 20).await;
            eprintln!("warm: {w:?} prompt {p} ms");
            warm.push(p);
            e1.extend(e);
        }
        // Where the box's own shell spends its startup (after tmux draws).
        let (_, prof) = live
            .sh(
                &id,
                r#"cd /tmp; t() { s=$(date +%s%N); su - dev -c "$1" >/dev/null 2>&1; echo "$(( ($(date +%s%N)-s)/1000000 ))ms"; }
echo "su $(t true) | zsh -i $(t 'zsh -i -c exit') | zsh -f $(t 'zsh -f -c exit') | compinit $(t 'zsh -f -c "autoload -Uz compinit; compinit -d /tmp/zcd"') | compinit again $(t 'zsh -f -c "autoload -Uz compinit; compinit -d /tmp/zcd"') | compinit -C $(t 'zsh -f -c "autoload -Uz compinit; compinit -C -d /tmp/zcd"') | plugins $(t 'zsh -f -c ". /usr/share/zsh-autosuggestions/zsh-autosuggestions.zsh; . /usr/share/zsh-syntax-highlighting/zsh-syntax-highlighting.zsh"') | /work $(test -d /work && echo yes || echo no)""#,
            )
            .await;
        eprintln!("box: {}", prof.trim());
        eprintln!(
            "echo p50 {} p90 {} max {} ms (n={}); warm prompt p50 {} ms",
            pct(&mut e1.clone(), 50),
            pct(&mut e1.clone(), 90),
            pct(&mut e1, 100),
            e1.len(),
            pct(&mut warm, 50)
        );
    })
    .await;
    live.call(reqwest::Method::DELETE, &format!("/v1/sandboxes/{id}"), None).await;
    eprintln!("deleted {name}");
    if let Err(e) = result {
        std::panic::resume_unwind(e.into_panic());
    }
}
