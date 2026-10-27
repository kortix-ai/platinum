//! A new terminal window: on the box, or on a new one (docs/internal/ptxp.md
//! "The shell hook", "Autopilot"). The hook's `ptxp attach --from-hook`
//! starts [`gate`] next to its connect: one exec reads the box's load, the
//! `new-window` policy in `ptxp.toml` decides, and a busy box asks
//! "open this window on a new box?" before any session starts on it. `ptxp
//! new` and the "new" answer share [`create`]: the next free `<box>-N` from
//! the saved machine, else a fork of the box, on the same home.
//!
//! ```toml
//! # ~/.config/platinum/ptxp.toml   (ptxp config set new-window ask|auto|main)
//! new-window = "auto"
//! ```

use crate::ui::Ui;
use crate::{machine, setup};
use ptxp_api::boxes::{self, BoxState, DevBox};
use ptxp_api::{exec, spec, CliError, Ctx};
use ptxp_term::newwin::{self, Decision, Load, Policy, Reason, Thresholds};
use ptxp_term::{Gate, GateOutcome, Question};
use ptxp_ui::prompt::{Pick, PickOption};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The `ptxp config` key and the `ptxp.toml` key.
pub const KEY: &str = "new-window";
/// A load reading later than this (from the start of the attach) is not
/// waited for: the window opens on the box (a calm box's window never waits
/// longer than this on its probe; measured p50 ~110 ms, under the connect).
pub const PROBE_WAIT: Duration = Duration::from_millis(700);
/// The whole question (the other boxes listed) must be ready by this.
pub const QUESTION_WAIT: Duration = Duration::from_millis(2500);
/// Unanswered this long: the default.
pub const ANSWER_TIMEOUT: Duration = Duration::from_secs(10);
/// A reading this recent stands in for a late probe (a box too busy to
/// answer in time is the one that most needs the question).
pub const RECENT: Duration = Duration::from_secs(60);
/// Other boxes offered by number, at most.
const MAX_OFFERS: usize = 3;
const LIST_WAIT: Duration = Duration::from_millis(1200);
const OFFER_PROBE_WAIT: Duration = Duration::from_millis(900);
/// The run rate's reads for one new box; slower ones price at the list rates.
const RATE_WAIT: Duration = Duration::from_millis(2500);

// ── the policy ───────────────────────────────────────────────────────────────

/// `new-window` in `ptxp.toml`; [`Policy::Auto`] when unset or unreadable.
pub fn policy() -> Policy {
    read_policy(&crate::usage_size::path())
}

pub fn read_policy(p: &Path) -> Policy {
    std::fs::read_to_string(p).map(|t| parse_policy(&t)).unwrap_or_default()
}

pub fn parse_policy(text: &str) -> Policy {
    text.parse::<toml::Table>().ok().and_then(|t| t.get(KEY).and_then(|v| v.as_str()).and_then(Policy::parse)).unwrap_or_default()
}

/// Store the policy, keeping the rest of `ptxp.toml` (`[box]`).
pub fn set_policy(p: Policy) -> anyhow::Result<PathBuf> {
    let path = crate::usage_size::path();
    set_policy_in(&path, p)?;
    Ok(path)
}

pub fn set_policy_in(path: &Path, p: Policy) -> anyhow::Result<()> {
    let mut t = match std::fs::read_to_string(path) {
        Ok(text) => text.parse::<toml::Table>().map_err(|e| CliError::new(format!("{} does not parse: {}", path.display(), e.message())).hint("fix or remove it, then run this again"))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => toml::Table::new(),
        Err(e) => return Err(e.into()),
    };
    t.insert(KEY.into(), toml::Value::String(p.as_str().into()));
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d)?;
    }
    ptxp_api::config::write_atomic(path, toml::to_string(&t)?.as_bytes(), 0o644)?;
    Ok(())
}

// ── recent readings ──────────────────────────────────────────────────────────

fn readings_path() -> PathBuf {
    ptxp_api::paths::state_dir().join("load.json")
}

fn load_json(l: &Load, at_ms: u64) -> Value {
    json!({ "at_ms": at_ms, "cpus": l.cpus, "load1": l.load1, "cpu_psi": l.cpu_psi, "mem_psi": l.mem_psi, "mem_total_kb": l.mem_total_kb, "mem_avail_kb": l.mem_avail_kb, "sessions": l.sessions })
}

fn load_of(v: &Value) -> Option<(Load, u64)> {
    let u = |k: &str| v.get(k).and_then(Value::as_u64);
    let f = |k: &str| v.get(k).and_then(Value::as_f64);
    let l = Load {
        cpus: u32::try_from(u("cpus")?).ok()?,
        load1: f("load1")?,
        cpu_psi: f("cpu_psi"),
        mem_psi: f("mem_psi"),
        mem_total_kb: u("mem_total_kb").unwrap_or(0),
        mem_avail_kb: u("mem_avail_kb").unwrap_or(0),
        sessions: u("sessions").and_then(|n| u32::try_from(n).ok()).unwrap_or(0),
    };
    Some((l, u("at_ms")?))
}

/// Keep `box_name`'s latest reading (`~/.local/state/ptxp/load.json`).
pub fn remember_in(path: &Path, box_name: &str, l: &Load, at_ms: u64) {
    let mut all: serde_json::Map<String, Value> = std::fs::read_to_string(path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
    all.insert(box_name.into(), load_json(l, at_ms));
    if let Some(d) = path.parent() {
        let _ = std::fs::create_dir_all(d);
    }
    let _ = ptxp_api::config::write_atomic(path, Value::Object(all).to_string().as_bytes(), 0o600);
}

/// `box_name`'s reading when it is at most [`RECENT`] old at `now_ms`.
pub fn recent_in(path: &Path, box_name: &str, now_ms: u64) -> Option<Load> {
    let all: Value = serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
    let (l, at) = load_of(all.get(box_name)?)?;
    (now_ms.saturating_sub(at) <= RECENT.as_millis() as u64).then_some(l)
}

// ── the question ─────────────────────────────────────────────────────────────

/// Where a window can open.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Target {
    Here,
    New,
    Box(String),
}

/// Another box offered by number: its name and `idle`, `busy`, `running` or `asleep`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Offer {
    pub name: String,
    pub state: String,
}

/// The question and what each option opens. No offers: `[Y/n]` (new / here);
/// else `1 main-2 (idle) · … · Y new · n main`.
pub fn question(box_name: &str, load: Option<&Load>, busy: bool, new_by_default: bool, offers: &[Offer]) -> (Question, Vec<Target>) {
    let q = newwin::question(box_name, load, busy, !offers.is_empty());
    let mut options = Vec::new();
    let mut targets = Vec::new();
    let labelled = !offers.is_empty();
    for (i, o) in offers.iter().take(9).enumerate() {
        options.push(PickOption::new(char::from(b'1' + i as u8), format!("{} ({})", o.name, o.state)));
        targets.push(Target::Box(o.name.clone()));
    }
    options.push(PickOption::new('y', if labelled { "new".to_string() } else { String::new() }));
    targets.push(Target::New);
    options.push(PickOption::new('n', if labelled { box_name.to_string() } else { String::new() }));
    targets.push(Target::Here);
    let here = targets.len() - 1;
    let default = if new_by_default { here - 1 } else { here };
    (Question { pick: Pick { question: q, options, default }, here }, targets)
}

/// What the gate's task found, for the window's event.
#[derive(Clone, Debug, Default)]
pub struct Found {
    pub load: Option<Load>,
    /// `probe`, `recent` (a late probe; the last reading) or `none`.
    pub source: &'static str,
    pub probe_ms: Option<u64>,
    pub busy: Vec<Reason>,
    pub decision: Option<Decision>,
    pub targets: Vec<Target>,
}

/// A new window's gate, and where its findings and its outcome land.
pub struct Gated {
    pub gate: Gate,
    pub found: Arc<Mutex<Found>>,
    pub outcome: Arc<Mutex<Option<GateOutcome>>>,
}

/// The gate for a new window on `b`. None for the policy `main` and where
/// no question can be asked (stdin not a terminal, `--no-input`): nothing
/// is probed then.
pub fn gate(c: &Ctx, b: &DevBox, policy: Policy) -> Option<Gated> {
    if policy == Policy::Main || !ptxp_ui::prompt::possible() {
        return None;
    }
    let found = Arc::new(Mutex::new(Found { source: "none", ..Found::default() }));
    let outcome = Arc::new(Mutex::new(None));
    let (c, b, f) = (c.clone(), b.clone(), found.clone());
    let ask = tokio::spawn(async move { ask(c, b, policy, f).await });
    Some(Gated { gate: Gate { ask, wait: QUESTION_WAIT, timeout: ANSWER_TIMEOUT, outcome: outcome.clone() }, found, outcome })
}

async fn probe(c: &Ctx, b: &DevBox, timeout: Duration) -> Option<Load> {
    let r = exec::exec(c, b, newwin::PROBE, timeout).await.ok().filter(|r| r.ok())?;
    newwin::parse_probe(&r.stdout)
}

async fn ask(c: Ctx, b: DevBox, policy: Policy, found: Arc<Mutex<Found>>) -> Option<Question> {
    let start = tokio::time::Instant::now();
    // Its own task: a late probe still lands in the readings for the next window.
    let probing = {
        let (c, b) = (c.clone(), b.clone());
        tokio::spawn(async move {
            let t = Instant::now();
            let l = probe(&c, &b, Duration::from_secs(5)).await;
            if let Some(l) = &l {
                remember_in(&readings_path(), &b.name, l, ptxp_metrics::time::now_ms());
            }
            (l, t.elapsed().as_millis() as u64)
        })
    };
    // Asked every time: the other boxes are listed while the probe runs.
    let listing = (policy == Policy::Ask).then(|| {
        let (c, b) = (c.clone(), b.clone());
        tokio::spawn(async move { offers(&c, &b).await })
    });
    let (load, source, probe_ms) = match tokio::time::timeout_at(start + PROBE_WAIT, probing).await {
        Ok(Ok((Some(l), ms))) => (Some(l), "probe", Some(ms)),
        _ => match recent_in(&readings_path(), &b.name, ptxp_metrics::time::now_ms()) {
            Some(l) => (Some(l), "recent", None),
            None => (None, "none", None),
        },
    };
    let busy = load.as_ref().map(|l| Thresholds::default().busy(l)).unwrap_or_default();
    let decision = newwin::decide(policy, !busy.is_empty(), load.is_some());
    if let Ok(mut f) = found.lock() {
        *f = Found { load: load.clone(), source, probe_ms, busy: busy.clone(), decision: Some(decision), targets: Vec::new() };
    }
    let Decision::Ask { new_by_default } = decision else { return None };
    let offered = match listing {
        Some(h) => h.await.unwrap_or_default(),
        None => offers(&c, &b).await,
    };
    let (q, targets) = question(&b.name, load.as_ref(), !busy.is_empty(), new_by_default, &offered);
    if let Ok(mut f) = found.lock() {
        f.targets = targets;
    }
    Some(q)
}

/// The other boxes on `b`'s home worth offering: running ones first (each
/// probed: idle or busy), then asleep ones; at most [`MAX_OFFERS`].
async fn offers(c: &Ctx, b: &DevBox) -> Vec<Offer> {
    let Ok(Ok(all)) = tokio::time::timeout(LIST_WAIT, boxes::list(c)).await else { return Vec::new() };
    let home = b.home_volume();
    let mut others: Vec<DevBox> = all
        .into_iter()
        .filter(|x| x.name != b.name && x.home_volume() == home && matches!(x.state, BoxState::Running | BoxState::Stopped | BoxState::Paused))
        .collect();
    others.sort_by(|x, y| (!x.is_running(), &x.name).cmp(&(!y.is_running(), &y.name)));
    others.truncate(MAX_OFFERS);
    let states = futures_util::future::join_all(others.iter().map(|x| async move {
        if !x.is_running() {
            return "asleep".to_string();
        }
        match probe(c, x, OFFER_PROBE_WAIT).await {
            Some(l) if Thresholds::default().busy(&l).is_empty() => "idle".into(),
            Some(_) => "busy".into(),
            None => "running".into(),
        }
    }))
    .await;
    others.into_iter().zip(states).map(|(x, state)| Offer { name: x.name, state }).collect()
}

/// `window.choice`: the reading, the policy, what was asked and taken.
pub fn record(b: &DevBox, policy: Policy, found: &Found, out: Option<&GateOutcome>, choice: &str) {
    let mut ev = ptxp_metrics::Event::new("window.choice", found.probe_ms.unwrap_or(0), true)
        .on_box(&b.name, &b.id, b.region.as_deref())
        .attr("policy", policy.as_str())
        .attr("source", found.source)
        .attr("choice", choice)
        .attr("busy", if found.busy.is_empty() { "none".to_string() } else { found.busy.iter().map(|r| r.to_string()).collect::<Vec<_>>().join("+") })
        .attr("offers", found.targets.iter().filter(|t| matches!(t, Target::Box(_))).count() as u64);
    if let Some(l) = &found.load {
        ev = ev
            .attr("cpus", l.cpus)
            .attr("load1", l.load1)
            .attr("load_per_cpu", (l.per_cpu() * 100.0).round() / 100.0)
            .attr("mem_avail_pct", l.mem_avail_pct().map(|p| p.round()).unwrap_or(-1.0))
            .attr("sessions", l.sessions);
        if let Some(p) = l.cpu_psi {
            ev = ev.attr("cpu_psi", p);
        }
        if let Some(p) = l.mem_psi {
            ev = ev.attr("mem_psi", p);
        }
    }
    if let Some(o) = out {
        ev = ev.attr("asked", o.asked).attr("late", o.late).attr("held_ms", o.held_ms);
        if let Some(ms) = o.answer_ms {
            ev = ev.attr("answer_ms", ms);
        }
        if let Some(h) = o.how {
            ev = ev.attr("how", serde_json::to_value(h).ok().and_then(|v| v.as_str().map(String::from)).unwrap_or_default());
        }
    }
    ptxp_metrics::record(ev);
}

// ── a new box ────────────────────────────────────────────────────────────────

/// How a new box came to be.
pub struct Created {
    pub b: DevBox,
    /// `reference` (the saved machine) or `fork` (a copy of the source's disk).
    pub from: &'static str,
    pub ms: u64,
}

/// `ptxp new`: the next free `<from>-N` (or `name`) on `from`'s home, from
/// the saved machine when there is one, else a fork of `from`, set up. The
/// hourly run rate is shown while it boots.
pub async fn create(c: &Ctx, ui: &Ui, from: Option<&str>, name: Option<&str>) -> anyhow::Result<Created> {
    let t0 = Instant::now();
    let mut phases: Vec<(&str, u64)> = Vec::new();
    let mut mark = Instant::now();
    let mut lap = |name: &'static str, phases: &mut Vec<(&str, u64)>| {
        phases.push((name, mark.elapsed().as_millis() as u64));
        mark = Instant::now();
    };
    let src_name = from.map(String::from).unwrap_or_else(spec::default_box);
    let all = boxes::list(c).await?;
    lap("list", &mut phases);
    let names: Vec<String> = all.iter().map(|b| b.name.clone()).collect();
    let src = all.iter().find(|b| b.name == src_name).cloned().ok_or_else(|| CliError::new(format!("no box named {src_name}")).hint("ptxp status   (lists your boxes)"))?;
    let name = match name {
        Some(n) => {
            crate::commands::check_name(n)?;
            if names.iter().any(|x| x == n) {
                return Err(CliError::new(format!("a box named {n} exists")).hint(format!("ptxp attach {n}   (or pick another name)")).into());
            }
            n.to_string()
        }
        None => newwin::next_free(&src.name, &names),
    };
    let size = spec::Size { cpu: src.cpu.max(1), ram_mb: src.ram_mb.max(1024), disk_gb: src.disk_gb.max(1) };
    let saved = machine::read(c).await.ok().flatten().filter(|m| m.versions.iter().any(|v| v.current));
    lap("machine", &mut phases);
    let tk = ui.task(name.clone());
    // The run rate is read while the box boots (a slow usage read must not
    // hold a waiting window); Platinum itself refuses a box past a spend limit.
    let rate = async {
        let g = crate::usage::guard_within(c, 1, size, RATE_WAIT).await;
        ui.note(&g.line());
        for w in g.warnings().into_iter().chain(g.refusal()) {
            ui.warn(&w);
        }
    };
    let make = async {
        let (b, how) = match saved {
            Some(m) => {
                tk.set("from your saved machine");
                (machine::boot_from(c, &m.volume, machine::REF, &name, size, &src.home_volume(), "new").await?, "reference")
            }
            None => {
                tk.set(&format!("saving {}'s disk and forking", src.name));
                let src = boxes::wake(c, src.clone()).await?;
                (machine::fork_box(c, &src, &name).await?, "fork")
            }
        };
        let booted = Instant::now();
        tk.set("setting up");
        setup::setup_box(c, &b, &tk).await?;
        anyhow::Ok((b, how, booted.elapsed().as_millis() as u64))
    };
    let (r, ()) = tokio::join!(make, rate);
    let (b, how, setup_ms) = match r {
        Ok(x) => x,
        Err(e) => {
            tk.fail(&crate::ui::short(&e));
            ptxp_metrics::record(ptxp_metrics::Event::new("box.new", t0.elapsed().as_millis() as u64, false).attr("from", "unknown"));
            return Err(e);
        }
    };
    tk.ok(Some(&format!("{} · same home · {}", b.size_label(), if how == "reference" { "from your saved machine" } else { "a copy of /work" })));
    lap("boot", &mut phases);
    let ms = t0.elapsed().as_millis() as u64;
    let mut ev = ptxp_metrics::Event::new("box.new", ms, true).on_box(&b.name, &b.id, b.region.as_deref()).attr("from", how).attr("source", src.name.as_str());
    for (n, p) in phases {
        ev = ev.phase(n, if n == "boot" { p.saturating_sub(setup_ms) } else { p });
    }
    ptxp_metrics::record(ev.phase("setup", setup_ms));
    Ok(Created { b, from: how, ms })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_policy_lives_in_ptxp_toml_next_to_the_box_size() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("platinum/ptxp.toml");
        assert_eq!(read_policy(&p), Policy::Auto, "no file: auto");
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(&p, "[box]\ncpu = 8\n").unwrap();
        set_policy_in(&p, Policy::Ask).unwrap();
        assert_eq!(read_policy(&p), Policy::Ask);
        let text = std::fs::read_to_string(&p).unwrap();
        assert_eq!(crate::usage_size::parse(&text).cpu, Some(8), "the [box] table is kept: {text}");
        set_policy_in(&p, Policy::Main).unwrap();
        assert_eq!(read_policy(&p), Policy::Main);
        assert_eq!(parse_policy("new-window = \"sometimes\""), Policy::Auto, "a bad value: auto");
        std::fs::write(&p, "not = [toml").unwrap();
        assert!(set_policy_in(&p, Policy::Ask).is_err(), "a file that does not parse is never overwritten");
    }

    fn busy_load() -> Load {
        Load { cpus: 4, load1: 3.68, cpu_psi: Some(30.0), mem_psi: Some(0.0), mem_total_kb: 100, mem_avail_kb: 19, sessions: 5 }
    }

    #[test]
    fn a_busy_box_asks_y_n_with_y_by_default() {
        let (q, t) = question("main", Some(&busy_load()), true, true, &[]);
        let line = q.pick.render(&ptxp_ui::Caps::plain().at_width(200));
        assert!(line.ends_with(" main is busy · cpu 92% · mem 81% · 5 sessions — open this window on a new box? [Y/n]"), "{line}");
        assert_eq!(t, vec![Target::New, Target::Here]);
        assert_eq!((q.here, q.pick.default), (1, 0));
        // Asked by policy on a calm box: n by default.
        let (q, _) = question("main", Some(&Load { cpus: 4, load1: 0.1, ..busy_load() }), false, false, &[]);
        assert_eq!(q.pick.keys_text(), "[y/N]");
        assert_eq!(q.pick.default, q.here);
    }

    #[test]
    fn other_boxes_come_first_by_number() {
        let offers = [Offer { name: "main-2".into(), state: "idle".into() }, Offer { name: "main-3".into(), state: "asleep".into() }];
        let (q, t) = question("main", Some(&busy_load()), true, true, &offers);
        assert_eq!(q.pick.keys_text(), "1 main-2 (idle) · 2 main-3 (asleep) · Y new · n main");
        assert!(q.pick.question.ends_with("— open this window on"));
        assert_eq!(t, vec![Target::Box("main-2".into()), Target::Box("main-3".into()), Target::New, Target::Here]);
        assert_eq!((q.here, q.pick.default), (3, 2));
        assert_eq!(q.pick.key(b"1"), ptxp_ui::prompt::PickKey::Done(0));
        assert_eq!(q.pick.key(b"\r"), ptxp_ui::prompt::PickKey::Done(2));
    }

    #[test]
    fn a_recent_reading_stands_in_for_a_late_probe() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("load.json");
        assert_eq!(recent_in(&p, "main", 1_000_000), None);
        remember_in(&p, "main", &busy_load(), 1_000_000);
        remember_in(&p, "api", &Load { cpus: 2, load1: 0.0, ..Load::default() }, 1_000_000);
        assert_eq!(recent_in(&p, "main", 1_000_000 + 59_000), Some(busy_load()));
        assert_eq!(recent_in(&p, "main", 1_000_000 + 61_000), None, "too old");
        assert_eq!(recent_in(&p, "api", 1_000_000).map(|l| l.cpus), Some(2));
        assert_eq!(recent_in(&p, "other", 1_000_000), None);
    }
}
