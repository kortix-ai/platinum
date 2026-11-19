//! `ptxp bench`: the standard suite, measured from the client, so Platinum
//! is tuned against what a developer feels (R16). Port of
//! verify/experience/bench.ts layer C, with every number split into phases
//! (a box spawn = api accept → provisioning → running → first exec → setup)
//! so a regression points at its layer.
//!
//! Each finished measurement is a [`Row`], recorded at once as an event
//! (`bench.<op>`) and reported to the [`Sink`]; the [`Report`] renders the
//! markdown kept in `reports/experience/` and feeds [`crate::trend`].
//! Everything the suite creates (boxes `bench-<run>-*`, the volume
//! `home-perf-<run>`) is deleted at the end, also when a step failed.
//!
//! What needs another crate (box setup, the link daemon, the scan) comes in
//! through [`Hooks`]; a missing hook skips its step.

mod report;
mod steps;

pub use report::{markdown, write_report, reports_dir};

use crate::event::Event;
use ptxp_api::boxes::DevBox;
use ptxp_api::spec::Size;
use ptxp_api::{CliError, Ctx};
use ptxp_ui::{Sink, Step};
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub type BoxFut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Suite {
    /// A few minutes: spawn, attach + echo, port, home, fork, stop/start, upload, scan.
    #[default]
    Quick,
    /// Quick plus scale N, resize and a bigger upload.
    Full,
    /// This computer and the volume protocol only, no boxes: scan and the uploads.
    Home,
}

impl Suite {
    pub fn parse(s: &str) -> Option<Suite> {
        match s {
            "quick" => Some(Suite::Quick),
            "full" => Some(Suite::Full),
            "home" => Some(Suite::Home),
            _ => None,
        }
    }
    pub fn as_str(&self) -> &'static str {
        match self {
            Suite::Quick => "quick",
            Suite::Full => "full",
            Suite::Home => "home",
        }
    }
    fn default_boxes(&self) -> usize {
        match self {
            Suite::Quick => 2,
            Suite::Full => 3,
            Suite::Home => 0,
        }
    }
    fn upload_mib(&self) -> usize {
        match self {
            Suite::Quick => 16,
            Suite::Full | Suite::Home => 64,
        }
    }
}

#[derive(Clone, Debug)]
pub struct BenchOpts {
    pub suite: Suite,
    /// Parallel spawns (and the scale count in `full`); 0 = the suite's default.
    pub boxes: usize,
    /// Box names are `<prefix>-<run>-…`; must start with bench, perf or e2e.
    pub prefix: String,
    /// The home volume the boxes mount; must be a test home (`home-bench`,
    /// `home-e2e-*`, `home-perf-*`), never the user's.
    pub home: String,
    pub size: Size,
    /// Keystrokes timed through the terminal.
    pub keys: usize,
    /// Leave the boxes running (to look at them); they still need `ptxp rm`.
    pub keep: bool,
    /// Upload size override, MiB.
    pub upload_mib: Option<usize>,
    /// `scale N` in `full` (0 = the box count).
    pub scale: usize,
    /// Also upload this computer's home (what onboarding moves) to a scratch
    /// volume, cold then unchanged; refused on the real home (a fixture only).
    pub upload_home: bool,
    /// New windows timed per way (cached over the link, cached platform
    /// only, uncached).
    pub windows: usize,
}

impl Default for BenchOpts {
    fn default() -> BenchOpts {
        BenchOpts {
            suite: Suite::Quick,
            boxes: 0,
            prefix: "bench".into(),
            home: "home-bench".into(),
            size: Size::default(),
            keys: 200,
            keep: false,
            upload_mib: None,
            scale: 0,
            upload_home: false,
            windows: 3,
        }
    }
}

impl BenchOpts {
    pub fn box_count(&self) -> usize {
        if self.boxes == 0 { self.suite.default_boxes() } else { self.boxes.min(100) }
    }
    pub fn scale_count(&self) -> usize {
        if self.scale == 0 { self.box_count() } else { self.scale.min(100) }
    }

    /// The suite never touches anything that is not a test resource.
    pub fn check(&self) -> anyhow::Result<()> {
        let prefix_ok = ["bench", "perf", "e2e"].iter().any(|p| self.prefix.starts_with(p))
            && self.prefix.len() <= 24
            && self.prefix.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        if !prefix_ok {
            return Err(CliError::new(format!("bench box prefix {:?} is not a test name", self.prefix))
                .hint("box names must start with bench, perf or e2e")
                .code(2)
                .into());
        }
        let home_ok = self.home == "home-bench" || self.home.starts_with("home-e2e-") || self.home.starts_with("home-perf-");
        if !home_ok {
            return Err(CliError::new(format!("bench home {:?} is not a test volume", self.home))
                .hint("use home-bench, home-e2e-* or home-perf-*: the bench never mounts your real home")
                .code(2)
                .into());
        }
        anyhow::ensure!(self.keys <= 2000, "at most 2000 keystrokes");
        Ok(())
    }
}

/// What the scan hook reports.
#[derive(Clone, Debug, Default, Serialize)]
pub struct ScanStat {
    pub files: u64,
    pub kinds: u64,
}

/// How a timed new window reaches its box.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WindowWay {
    /// The box is in the cache; the link's terminal races the platform's.
    Cached,
    /// Cached, the platform's `/terminal` only (`PT_LINK_TERM=0`).
    CachedApi,
    /// Nothing cached: one box lookup first.
    Uncached,
}

impl WindowWay {
    pub fn op(&self) -> &'static str {
        match self {
            WindowWay::Cached => "window",
            WindowWay::CachedApi => "window_api",
            WindowWay::Uncached => "window_uncached",
        }
    }
}

/// One new window: spawn → first byte → prompt, then keystroke echoes (µs).
#[derive(Clone, Debug, Default)]
pub struct WindowStat {
    pub first_byte_ms: Option<u64>,
    pub prompt_ms: u64,
    pub echo_us: Vec<u64>,
    pub lost: u64,
    /// The path the window's terminal took (`link`, `api`), from its `attach.prompt` event.
    pub via: Option<String>,
}

/// Where a home upload's time went (`ptxp_api::volumes::UploadResult`).
#[derive(Clone, Debug, Default)]
pub struct HomeUpload {
    pub files: u64,
    pub bytes: u64,
    pub sent_bytes: u64,
    pub wire_bytes: u64,
    /// Files left out as unchanged (the volume had them).
    pub skipped: u64,
    pub phases: BTreeMap<String, u64>,
}

/// The pieces of the suite another crate owns. Each `None` skips its step.
pub trait Hooks: Send + Sync {
    /// Box setup (`ptxp::setup::setup_box`) after a spawn or fork.
    fn setup<'a>(&'a self, ctx: &'a Ctx, b: &'a DevBox) -> Option<BoxFut<'a, anyhow::Result<()>>> {
        let _ = (ctx, b);
        None
    }
    /// The link daemon for `b` is running (`ptxp_link::daemon::ensure`).
    fn link<'a>(&'a self, ctx: &'a Ctx, b: &'a DevBox) -> Option<BoxFut<'a, anyhow::Result<()>>> {
        let _ = (ctx, b);
        None
    }
    /// Stop that daemon again.
    fn unlink<'a>(&'a self, ctx: &'a Ctx, b: &'a DevBox) -> Option<BoxFut<'a, anyhow::Result<()>>> {
        let _ = (ctx, b);
        None
    }
    /// `ptxp scan` of this computer (`ptxp_move::scan::scan`, off the runtime's workers).
    fn scan<'a>(&'a self) -> Option<BoxFut<'a, anyhow::Result<ScanStat>>> {
        None
    }
    /// A new terminal window on `b` through the ptxp binary, `keys` timed.
    fn window<'a>(&'a self, b: &'a DevBox, way: WindowWay, keys: usize) -> Option<BoxFut<'a, anyhow::Result<WindowStat>>> {
        let _ = (b, way, keys);
        None
    }
    /// `ptxp fork` (`ptxp::machine::fork_box`): the product's fork, not the API's.
    fn fork<'a>(&'a self, ctx: &'a Ctx, from: &'a DevBox, name: &'a str) -> Option<BoxFut<'a, anyhow::Result<DevBox>>> {
        let _ = (ctx, from, name);
        None
    }
    /// `ptxp save` of `b` onto the machine volume `machine`; the box it runs on after.
    fn save<'a>(&'a self, ctx: &'a Ctx, b: &'a DevBox, machine: &'a str) -> Option<BoxFut<'a, anyhow::Result<DevBox>>> {
        let _ = (ctx, b, machine);
        None
    }
    /// A new box from the machine's saved reference.
    fn boot_reference<'a>(&'a self, ctx: &'a Ctx, machine: &'a str, name: &'a str, home: &'a str, size: Size) -> Option<BoxFut<'a, anyhow::Result<DevBox>>> {
        let _ = (ctx, machine, name, home, size);
        None
    }
    /// This computer's home, as onboarding uploads it, to `volume` (cold
    /// when `cold`: no hash cache; else the second, unchanged run).
    fn upload_home<'a>(&'a self, ctx: &'a Ctx, volume: &'a str, cold: bool) -> Option<BoxFut<'a, anyhow::Result<HomeUpload>>> {
        let _ = (ctx, volume, cold);
        None
    }
}

/// No hooks: setup, port and scan are skipped.
pub struct NoHooks;
impl Hooks for NoHooks {}

/// One measurement.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Row {
    /// Without the `bench.` prefix: `spawn`, `echo`, …
    pub op: String,
    pub ok: bool,
    /// Not run (a hook is missing, or what it needs failed).
    pub skipped: bool,
    pub ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    /// The failure for the person running the bench (not recorded as an event).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub box_name: Option<String>,
    #[serde(skip)]
    pub sandbox_id: Option<String>,
    #[serde(skip)]
    pub host_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub phases: BTreeMap<String, u64>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub attrs: BTreeMap<String, Value>,
    /// Individual samples (keystrokes): the trend's percentiles use them.
    #[serde(skip)]
    pub samples: Vec<u64>,
}

impl Row {
    pub fn new(op: &str) -> Row {
        Row { op: op.into(), ..Row::default() }
    }
    pub fn skipped(op: &str, why: &str) -> Row {
        Row { op: op.into(), skipped: true, error_code: Some(why.into()), ..Row::default() }
    }
    pub fn failed(op: &str, ms: u64, e: &anyhow::Error) -> Row {
        Row { op: op.into(), ms, error_code: Some(crate::event::error_code(e)), error: Some(one_line(e)), ..Row::default() }
    }
    pub fn attr(mut self, k: &str, v: impl Into<Value>) -> Row {
        self.attrs.insert(k.into(), v.into());
        self
    }
    pub fn on(mut self, b: &DevBox) -> Row {
        self.box_name = Some(b.name.clone());
        self.sandbox_id = Some(b.id.clone());
        self
    }

    /// The event: op `bench.<op>`, plus the run and suite.
    pub fn event(&self, run: &str, suite: Suite) -> Event {
        let mut e = Event::new(format!("bench.{}", self.op), self.ms, self.ok);
        e.error_code = if self.ok { None } else { self.error_code.clone() };
        e.box_name = self.box_name.clone();
        e.sandbox_id = self.sandbox_id.clone();
        e.host_id = self.host_id.clone();
        e.bytes = self.bytes;
        e.phases = self.phases.clone();
        e.attrs = self.attrs.clone();
        e.attrs.insert("run".into(), run.into());
        e.attrs.insert("suite".into(), suite.as_str().into());
        e
    }
}

/// An error as one line for the person: the outermost context and the cause.
fn one_line(e: &anyhow::Error) -> String {
    let s = format!("{e:#}").replace('\n', " ");
    if s.chars().count() > 300 { s.chars().take(300).collect::<String>() + "…" } else { s }
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct Report {
    pub run: String,
    pub suite: Suite,
    pub lane: String,
    pub api_url: String,
    /// The API's deployed commit (the public manifest's `sourceVersion`).
    pub api_sha: Option<String>,
    pub region: Option<String>,
    pub boxes: usize,
    pub started: String,
    pub wall_ms: u64,
    pub rows: Vec<Row>,
}

/// Per op of one run: what the trend keeps.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct OpSummary {
    pub op: String,
    pub n: usize,
    pub failed: usize,
    pub p50: u64,
    pub p90: u64,
}

impl Report {
    /// One line per op that ran: n, failures, p50/p90 over the ok rows (or
    /// their samples, for the keystrokes).
    pub fn summary(&self) -> Vec<OpSummary> {
        let mut by: BTreeMap<&str, Vec<&Row>> = BTreeMap::new();
        let mut order: Vec<&str> = Vec::new();
        for r in self.rows.iter().filter(|r| !r.skipped) {
            if !by.contains_key(r.op.as_str()) {
                order.push(&r.op);
            }
            by.entry(&r.op).or_default().push(r);
        }
        order
            .into_iter()
            .map(|op| {
                let rows = &by[op];
                let mut xs: Vec<u64> = rows.iter().filter(|r| r.ok).flat_map(|r| if r.samples.is_empty() { vec![r.ms] } else { r.samples.clone() }).collect();
                xs.sort_unstable();
                OpSummary {
                    op: op.to_string(),
                    n: xs.len(),
                    failed: rows.iter().filter(|r| !r.ok).count(),
                    p50: crate::query::percentile(&xs, 50.0),
                    p90: crate::query::percentile(&xs, 90.0),
                }
            })
            .collect()
    }

    pub fn failed(&self) -> usize {
        self.rows.iter().filter(|r| !r.ok && !r.skipped).count()
    }
}

/// `n` random bytes as lowercase hex.
pub(crate) fn rand_hex(n: usize) -> String {
    let mut b = vec![0u8; n];
    let _ = getrandom::fill(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// The API's deployed commit from its public manifest (`GET /` →
/// `sourceVersion: "git:cd911ea52c73"`), or None.
pub async fn api_sha(ctx: &Ctx) -> Option<String> {
    let v: Value = ctx.client.get("/").timeout(Duration::from_secs(10)).send().await.ok()?;
    parse_source_version(&v)
}

pub fn parse_source_version(v: &Value) -> Option<String> {
    let s = v.get("sourceVersion")?.as_str()?;
    let sha = s.strip_prefix("git:").unwrap_or(s);
    (sha.len() >= 7 && sha.len() <= 40 && sha.bytes().all(|b| b.is_ascii_hexdigit())).then(|| sha.to_ascii_lowercase())
}

/// The suite against `ctx`'s API. Fails only when it cannot start (names,
/// the home volume); a failed step is a failed row and the suite goes on.
pub async fn run(ctx: &Ctx, opts: &BenchOpts, hooks: &dyn Hooks, sink: &dyn Sink) -> anyhow::Result<Report> {
    opts.check()?;
    let run = rand_hex(2);
    let started = crate::time::iso(crate::time::now_ms());
    let t0 = Instant::now();
    let api_url = ctx.client.api_url().to_string();
    let mut report = Report {
        run: run.clone(),
        suite: opts.suite,
        lane: crate::lanes::of(&api_url).to_string(),
        api_url,
        region: ctx.region().map(str::to_string),
        boxes: opts.box_count(),
        started,
        ..Report::default()
    };
    sink.status("reading the API's version");
    report.api_sha = api_sha(ctx).await;

    let b = steps::Bench { ctx, opts, hooks, sink, run: run.clone(), rows: Mutex::new(Vec::new()), created: Mutex::new(Vec::new()), volumes: Mutex::new(Vec::new()) };
    let res = b.suite().await;
    sink.status(if opts.keep { "leaving the boxes running" } else { "cleaning up" });
    b.cleanup().await;
    report.rows = b.rows.into_inner().unwrap_or_default();
    report.wall_ms = t0.elapsed().as_millis() as u64;
    res?;
    Ok(report)
}

/// `ptxp bench -o json`: `{report, summary, regressions}` (what loop.sh reads).
pub fn json(r: &Report, regressions: &[crate::trend::Regression]) -> Value {
    serde_json::json!({ "report": r, "summary": r.summary(), "regressions": regressions })
}

/// Draws a finished row as a step and records its event.
fn finish_row(sink: &dyn Sink, run: &str, suite: Suite, r: &Row) {
    if !r.skipped {
        crate::record(r.event(run, suite));
    }
    let label = match &r.box_name {
        Some(b) => format!("{} {b}", r.op),
        None => r.op.clone(),
    };
    let step = if r.skipped {
        Step::new(ptxp_ui::Status::Skip, label).detail(r.error_code.clone().unwrap_or_default())
    } else if r.ok {
        let phases: Vec<String> = r.phases.iter().map(|(k, v)| format!("{k} {}", crate::query::fmt_ms(*v))).collect();
        Step::ok(label).detail(phases.join(" · ")).took(Duration::from_millis(r.ms))
    } else {
        Step::fail(label).detail(r.error.clone().or_else(|| r.error_code.clone()).unwrap_or_default())
    };
    sink.step(step);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_test_resources() {
        let ok = BenchOpts::default();
        assert!(ok.check().is_ok());
        for (prefix, home) in [("main", "home-bench"), ("bench", "home"), ("bench", "home-marko"), ("Bench", "home-bench"), ("bench/../x", "home-bench")] {
            let o = BenchOpts { prefix: prefix.into(), home: home.into(), ..BenchOpts::default() };
            let e = o.check().unwrap_err();
            assert!(e.downcast_ref::<CliError>().is_some_and(|c| c.code == 2), "{prefix} {home}");
        }
        for (prefix, home) in [("perf", "home-perf-1"), ("e2e", "home-e2e-x"), ("bench2", "home-bench")] {
            assert!(BenchOpts { prefix: prefix.into(), home: home.into(), ..BenchOpts::default() }.check().is_ok());
        }
    }

    #[test]
    fn suite_defaults() {
        assert_eq!(Suite::parse("quick"), Some(Suite::Quick));
        assert_eq!(Suite::parse("full"), Some(Suite::Full));
        assert_eq!(Suite::parse("all"), None);
        assert_eq!(BenchOpts::default().box_count(), 2);
        assert_eq!(BenchOpts { suite: Suite::Full, ..BenchOpts::default() }.box_count(), 3);
        assert_eq!(BenchOpts { boxes: 500, ..BenchOpts::default() }.box_count(), 100);
    }

    #[test]
    fn manifest_sha() {
        let v = serde_json::json!({"name": "Platinum", "sourceVersion": "git:cd911ea52c73"});
        assert_eq!(parse_source_version(&v).as_deref(), Some("cd911ea52c73"));
        assert_eq!(parse_source_version(&serde_json::json!({"sourceVersion": "dev"})), None);
        assert_eq!(parse_source_version(&serde_json::json!({})), None);
    }

    fn row(op: &str, ms: u64, ok: bool) -> Row {
        Row { op: op.into(), ms, ok, ..Row::default() }
    }

    #[test]
    fn summaries_use_samples_and_skip_skips() {
        let mut echo = row("echo", 80, true);
        echo.samples = (1..=200).collect();
        let r = Report {
            rows: vec![row("spawn", 3000, true), row("spawn", 5000, true), row("spawn", 1, false), echo, Row::skipped("port", "no_link")],
            ..Report::default()
        };
        let s = r.summary();
        assert_eq!(s.len(), 2);
        assert_eq!(s[0], OpSummary { op: "spawn".into(), n: 2, failed: 1, p50: 3000, p90: 5000 });
        assert_eq!((s[1].n, s[1].p50, s[1].p90), (200, 100, 180));
        assert_eq!(r.failed(), 1);
    }

    #[test]
    fn rows_become_bench_events() {
        let mut r = row("spawn", 4200, true).attr("n", 3);
        r.box_name = Some("bench-ab12-1".into());
        r.phases.insert("accept".into(), 300);
        let e = r.event("ab12", Suite::Quick);
        assert_eq!(e.op, "bench.spawn");
        assert_eq!(e.attrs["run"], "ab12");
        assert_eq!(e.attrs["suite"], "quick");
        assert_eq!(e.phases["accept"], 300);
        let mut f = row("fork", 10, false);
        f.error_code = Some("http_503".into());
        f.error = Some("POST /v1/sandboxes/x/fork: 503 at capacity".into());
        let e = f.event("ab12", Suite::Full);
        assert_eq!(e.error_code.as_deref(), Some("http_503"));
        assert!(serde_json::to_string(&e).unwrap().find("capacity").is_none());
    }
}
