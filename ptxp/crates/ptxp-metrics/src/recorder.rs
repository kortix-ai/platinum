//! The local event log: `~/.local/state/ptxp/metrics.jsonl`, one JSON line
//! per event, appended by a background thread so recording never blocks
//! the operation it measures (a bounded channel; a full one drops the event
//! and counts it). No fsync: losing the last lines on a crash is fine, a
//! slow keystroke is not. The binary calls [`flush`] before it exits.

use crate::event::Event;
use crate::{scrub, time};
use std::fs::{File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::Duration;

/// The log rotates to `metrics.jsonl.1` past this size (checked when opened).
pub const ROTATE_BYTES: u64 = 32 << 20;
const QUEUE: usize = 4096;

/// `PTXP_TELEMETRY=0` (or `false`/`off`) records nothing, locally or shared.
pub fn enabled() -> bool {
    !matches!(std::env::var("PTXP_TELEMETRY").as_deref(), Ok("0" | "false" | "off" | "no"))
}

/// `$PTXP_STATE_DIR`, else `$XDG_STATE_HOME/ptxp`, else `~/.local/state/ptxp`.
/// Read on every call: tests and the E2E suite set a fixture HOME.
pub fn state_dir() -> PathBuf {
    let env = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty()).map(PathBuf::from);
    if let Some(d) = env("PTXP_STATE_DIR") {
        return d;
    }
    if let Some(x) = env("XDG_STATE_HOME") {
        return x.join("ptxp");
    }
    env("HOME").unwrap_or_else(|| PathBuf::from("/tmp")).join(".local/state/ptxp")
}

pub fn metrics_file() -> PathBuf {
    state_dir().join("metrics.jsonl")
}

/// What every event of this process shares; set once settings are resolved.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Context {
    pub api_url: Option<String>,
    pub region: Option<String>,
    pub lane: Option<String>,
    pub ptxp_version: Option<String>,
}

impl Context {
    /// The context for `api_url`: its lane, and this build's version.
    pub fn for_api(api_url: &str, region: Option<&str>) -> Context {
        Context {
            api_url: Some(api_url.to_string()),
            region: region.map(str::to_string),
            lane: Some(crate::lanes::of(api_url).to_string()),
            ptxp_version: Some(crate::VERSION.to_string()),
        }
    }

    fn fill(&self, ev: &mut Event) {
        let or = |slot: &mut Option<String>, v: &Option<String>| {
            if slot.is_none() {
                slot.clone_from(v);
            }
        };
        or(&mut ev.api_url, &self.api_url);
        or(&mut ev.region, &self.region);
        or(&mut ev.lane, &self.lane);
        or(&mut ev.ptxp_version, &self.ptxp_version);
        if ev.ptxp_version.is_none() {
            ev.ptxp_version = Some(crate::VERSION.to_string());
        }
    }
}

enum Msg {
    Event(Box<Event>),
    Flush(mpsc::Sender<()>),
}

/// One log file and its writer thread. Cheap to clone.
#[derive(Clone)]
pub struct Recorder {
    tx: SyncSender<Msg>,
    ctx: Arc<RwLock<Context>>,
    dropped: Arc<AtomicU64>,
}

impl Recorder {
    /// Appends to `path` (created 0600 with its directory on the first event).
    pub fn open(path: PathBuf) -> Recorder {
        Recorder::with_context(path, Arc::new(RwLock::new(Context::default())))
    }

    fn with_context(path: PathBuf, ctx: Arc<RwLock<Context>>) -> Recorder {
        let (tx, rx) = mpsc::sync_channel(QUEUE);
        let _ = std::thread::Builder::new().name("ptxp-metrics".into()).spawn(move || writer(path, rx));
        Recorder { tx, ctx, dropped: Arc::new(AtomicU64::new(0)) }
    }

    pub fn set_context(&self, c: Context) {
        if let Ok(mut g) = self.ctx.write() {
            *g = c;
        }
    }

    /// Never blocks: stamps, fills the context, queues. Scrubbing and the
    /// write happen on the writer thread.
    pub fn record(&self, mut ev: Event) {
        if ev.ts.is_empty() {
            ev.ts = time::iso(time::now_ms());
        }
        if let Ok(c) = self.ctx.read() {
            c.fill(&mut ev);
        }
        match self.tx.try_send(Msg::Event(Box::new(ev))) {
            Ok(()) => {}
            Err(TrySendError::Full(_)) | Err(TrySendError::Disconnected(_)) => {
                self.dropped.fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    /// Waits up to `timeout` for every queued event to reach the file.
    pub fn flush(&self, timeout: Duration) -> bool {
        let (tx, rx) = mpsc::channel();
        if self.tx.send(Msg::Flush(tx)).is_err() {
            return false;
        }
        rx.recv_timeout(timeout).is_ok()
    }

    /// Events lost to a full queue (or a dead writer).
    pub fn dropped(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }
}

fn writer(path: PathBuf, rx: Receiver<Msg>) {
    let mut out: Option<BufWriter<File>> = None;
    let mut broken = false;
    while let Ok(first) = rx.recv() {
        let mut waiters = Vec::new();
        let mut next = Some(first);
        // Drain what is queued, then one write(2) for the lot.
        while let Some(msg) = next.take() {
            match msg {
                Msg::Event(ev) => {
                    if out.is_none() && !broken {
                        out = open_log(&path).ok().map(|f| BufWriter::with_capacity(64 << 10, f));
                        broken = out.is_none();
                    }
                    if let Some(w) = out.as_mut() {
                        if let Ok(mut line) = serde_json::to_vec(&scrub::event(*ev)) {
                            line.push(b'\n');
                            let _ = w.write_all(&line);
                        }
                    }
                }
                Msg::Flush(done) => waiters.push(done),
            }
            next = rx.try_recv().ok();
        }
        if let Some(w) = out.as_mut() {
            if w.flush().is_err() {
                // A vanished file or a full disk: try a fresh open next time.
                out = None;
            }
        }
        for w in waiters {
            let _ = w.send(());
        }
    }
}

/// Append-only, 0600, its directory 0700; rotated once past [`ROTATE_BYTES`].
pub fn open_log(path: &Path) -> std::io::Result<File> {
    if let Some(dir) = path.parent() {
        create_private_dir(dir)?;
    }
    if std::fs::metadata(path).map(|m| m.len() > ROTATE_BYTES).unwrap_or(false) {
        let _ = std::fs::rename(path, rotated(path));
    }
    let mut o = OpenOptions::new();
    o.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    o.open(path)
}

/// `metrics.jsonl.1`.
pub fn rotated(path: &Path) -> PathBuf {
    let mut s = path.as_os_str().to_owned();
    s.push(".1");
    PathBuf::from(s)
}

pub(crate) fn create_private_dir(dir: &Path) -> std::io::Result<()> {
    let mut b = std::fs::DirBuilder::new();
    b.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        b.mode(0o700);
    }
    b.create(dir)
}

// ── the process-wide recorder ────────────────────────────────────────────────

static GLOBAL: OnceLock<Option<Recorder>> = OnceLock::new();
static CONTEXT: OnceLock<Arc<RwLock<Context>>> = OnceLock::new();

fn shared_context() -> &'static Arc<RwLock<Context>> {
    CONTEXT.get_or_init(|| Arc::new(RwLock::new(Context::default())))
}

/// The process's recorder on [`metrics_file`], started by the first event;
/// None when telemetry is off.
pub fn global() -> Option<&'static Recorder> {
    // Unit tests never write the real state dir.
    if cfg!(test) && std::env::var_os("PTXP_STATE_DIR").is_none() {
        return None;
    }
    GLOBAL.get_or_init(|| enabled().then(|| Recorder::with_context(metrics_file(), shared_context().clone()))).as_ref()
}

/// Record on the process's recorder. Never blocks, never fails.
pub fn record(ev: Event) {
    if let Some(r) = global() {
        r.record(ev);
    }
}

/// The context every later event gets (api, region, lane, version).
pub fn set_context(c: Context) {
    if let Ok(mut g) = shared_context().write() {
        *g = c;
    }
}

/// Before exit: wait up to `timeout` for queued events. Free when nothing was recorded.
pub fn flush(timeout: Duration) -> bool {
    match GLOBAL.get() {
        Some(Some(r)) => r.flush(timeout),
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(p: &Path) -> Vec<serde_json::Value> {
        std::fs::read_to_string(p).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect()
    }

    #[test]
    fn appends_scrubbed_lines_in_the_background() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state/ptxp/metrics.jsonl");
        let r = Recorder::open(path.clone());
        r.set_context(Context::for_api("https://api-staging.platinum.dev/v1", Some("eu-west")));
        let t0 = std::time::Instant::now();
        for i in 0..500 {
            r.record(Event::new("exec", i, true).attr("path", "/Users/me/secret"));
        }
        // 500 records in far less than one write each would take.
        assert!(t0.elapsed() < Duration::from_millis(50), "{:?}", t0.elapsed());
        assert!(r.flush(Duration::from_secs(5)));
        let ls = lines(&path);
        assert_eq!(ls.len(), 500);
        assert_eq!(ls[0]["lane"], "staging");
        assert_eq!(ls[0]["api_url"], "https://api-staging.platinum.dev");
        assert_eq!(ls[0]["region"], "eu-west");
        assert_eq!(ls[0]["ptxp_version"], crate::VERSION);
        assert_eq!(ls[499]["ms"], 499);
        assert_eq!(ls[7]["attrs"]["path"], scrub::REDACTED);
        assert!(crate::time::parse_iso(ls[0]["ts"].as_str().unwrap()).is_some());
        assert_eq!(r.dropped(), 0);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        // A second recorder on the same file appends, it does not truncate.
        let r2 = Recorder::open(path.clone());
        r2.record(Event::new("scan", 1, true));
        assert!(r2.flush(Duration::from_secs(5)));
        assert_eq!(lines(&path).len(), 501);
    }

    #[test]
    fn rotates_a_big_log() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("metrics.jsonl");
        let f = File::create(&path).unwrap();
        f.set_len(ROTATE_BYTES + 1).unwrap();
        drop(open_log(&path).unwrap());
        assert_eq!(std::fs::metadata(rotated(&path)).unwrap().len(), ROTATE_BYTES + 1);
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 0);
    }

    #[test]
    fn an_unwritable_log_never_fails_the_caller() {
        let dir = tempfile::tempdir().unwrap();
        let blocker = dir.path().join("file");
        std::fs::write(&blocker, b"x").unwrap();
        let r = Recorder::open(blocker.join("metrics.jsonl"));
        r.record(Event::new("exec", 1, true));
        assert!(r.flush(Duration::from_secs(5)));
    }

    #[test]
    fn context_does_not_override_the_event() {
        let mut ev = Event::new("x", 1, true);
        ev.region = Some("us-east".into());
        Context::for_api("https://api.platinum.dev", Some("eu-west")).fill(&mut ev);
        assert_eq!(ev.region.as_deref(), Some("us-east"));
        assert_eq!(ev.lane.as_deref(), Some("prod"));
    }
}
