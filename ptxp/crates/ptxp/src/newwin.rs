//! A new terminal window: on the box, or on a new one (docs/internal/ptxp.md
//! "The shell hook", "Autopilot"). The hook's `ptxp attach --from-hook`
//! starts [`gate`] next to its connect: one exec reads the box's load, the
//! `new-window` policy in `ptxp.toml` decides, and a busy box asks
//! "open this window on a new box?" before any session starts on it. `ptxp
//! new` and the "new" answer share [`create`]: the next free `<box>-N` on
//! the same home. While `/work` is per box (node share off) it is a fork of
//! the box, so the new window has the same repositories as the busy one;
//! with a shared `/work`, the saved machine (else a fork). Unanswered, the
//! question opens the window on the box: only a key makes a new box.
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
/// Unanswered this long: the window opens on the box (never a new box).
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
    if policy == Policy::Here || !ptxp_ui::prompt::possible() {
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
    let label = ptxp_api::primary::label(&b.name);
    if decision == Decision::Inform {
        let line = load.as_ref().map(|l| newwin::busy_line(&label, l)).unwrap_or_default();
        return Some(Question { pick: Pick { question: line, options: Vec::new(), default: 0 }, here: 0 });
    }
    let Decision::Ask { new_by_default } = decision else { return None };
    let offered = match listing {
        Some(h) => h.await.unwrap_or_default(),
        None => offers(&c, &b).await,
    };
    let (q, targets) = question(&label, load.as_ref(), !busy.is_empty(), new_by_default, &offered);
    if let Ok(mut f) = found.lock() {
        f.targets = targets;
    }
    Some(q)
}

/// The other boxes on `b`'s home worth offering: running ones first (each
/// probed: idle or busy), then asleep ones; at most [`MAX_OFFERS`]. While
/// `/work` is per box every other box has its own copy of the work, so a
/// sleeping box nothing happened on since this one was made is not offered
/// ([`superseded`]) and the others say how old their work is.
async fn offers(c: &Ctx, b: &DevBox) -> Vec<Offer> {
    let (all, work) = tokio::join!(tokio::time::timeout(LIST_WAIT, boxes::list(c)), tokio::time::timeout(LIST_WAIT, boxes::work_for_create(c)));
    let Ok(Ok(all)) = all else { return Vec::new() };
    // Unknown: per box (the careful answer: label and filter).
    let shared = matches!(work, Ok(boxes::Work::Shared { .. }));
    let here = all.iter().find(|x| x.id == b.id).cloned().unwrap_or_else(|| b.clone());
    let others = offerable(&here, all, shared);
    let now = ptxp_metrics::time::now_ms();
    let states = futures_util::future::join_all(others.iter().map(|x| async move {
        if !x.is_running() {
            return asleep_label(x, now, shared);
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

/// The boxes [`offers`] may name, in order, without I/O: same home, not
/// `here`, running or asleep, never [`superseded`] while `/work` is per box.
pub fn offerable(here: &DevBox, all: Vec<DevBox>, work_shared: bool) -> Vec<DevBox> {
    let home = here.home_volume();
    let mut others: Vec<DevBox> = all
        .into_iter()
        .filter(|x| x.id != here.id && x.name != here.name && x.home_volume() == home && matches!(x.state, BoxState::Running | BoxState::Stopped | BoxState::Paused))
        .filter(|x| work_shared || !superseded(x, here))
        .collect();
    others.sort_by(|x, y| (!x.is_running(), &x.name).cmp(&(!y.is_running(), &y.name)));
    others.truncate(MAX_OFFERS);
    others
}

/// With `/work` per box: `other` is asleep and was last used before `here`
/// was made, so its repositories are older than the ones this window is on
/// (prod 2026-10-27: `main`, idle for hours and replaced by `main2`, was
/// offered to a window on `main2`). Unknown times: not superseded.
pub fn superseded(other: &DevBox, here: &DevBox) -> bool {
    if other.is_running() {
        return false;
    }
    let t = |s: &Option<String>| s.as_deref().and_then(ptxp_metrics::time::parse_iso);
    matches!((t(&other.last_active_at), t(&here.created_at)), (Some(used), Some(made)) if used <= made)
}

/// `asleep`, or with `/work` per box `asleep, work 16h old` (its last use).
pub fn asleep_label(x: &DevBox, now_ms: u64, work_shared: bool) -> String {
    match x.last_active_at.as_deref().and_then(ptxp_metrics::time::parse_iso).filter(|_| !work_shared) {
        Some(at) => format!("asleep, work {} old", age(now_ms.saturating_sub(at))),
        None => "asleep".into(),
    }
}

/// `40s`, `12m`, `5h`, `3d`.
pub fn age(ms: u64) -> String {
    let s = ms / 1000;
    match s {
        0..=59 => format!("{s}s"),
        60..=3599 => format!("{}m", s / 60),
        3600..=172_799 => format!("{}h", s / 3600),
        _ => format!("{}d", s / 86_400),
    }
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

/// What `ptxp new` was asked for beyond the name.
#[derive(Clone, Copy, Debug, Default)]
pub struct NewOpts {
    /// `--saved`: from the saved machine even while `/work` is per box (its
    /// repositories are the save's, not the source's current work).
    pub saved: bool,
}

/// Where a new box's disk comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Origin {
    /// A fork of the source box: its tools and, with `/work` per box, its
    /// repositories as they are now.
    Fork,
    /// The saved machine (`ptxp save`).
    Saved,
}

/// The rule. With `/work` per box a new box is a fork of the box it is for:
/// a window that moved off a busy box must land on the same work, not on
/// the saved machine's copy of it (prod 2026-10-27: "new" booted the 2-day
/// old save, its repositories and its ptxp, beside the user's real work).
/// With a shared `/work` the repositories come from the volume, so the
/// saved machine (when there is one) is the clean start. `--saved` asks for
/// the saved machine either way.
pub fn origin(work_shared: bool, have_saved: bool, want_saved: bool) -> Origin {
    if have_saved && (work_shared || want_saved) {
        Origin::Saved
    } else {
        Origin::Fork
    }
}

/// `ptxp scale` and the autopilot's creates: from the saved machine only
/// where [`origin`] picks it for a box nobody named a source for (a shared
/// `/work`); else a fork of the source box as it is now. A named source
/// (`scale --from`) is always a fork of it.
pub fn extra_from_saved(named_source: bool, work_shared: bool, have_saved: bool) -> bool {
    !named_source && origin(work_shared, have_saved, false) == Origin::Saved
}

/// What `/work` on a new box is, for its context
/// ([`spec::WORK_ORIGIN_FILE`]); None when `/work` is the shared volume.
pub fn work_origin_text(origin: Origin, src: &str, at_iso: &str, saved: Option<&str>, work_shared: bool) -> Option<String> {
    if work_shared {
        return None;
    }
    let at = at_iso.get(..16).unwrap_or(at_iso).replace('T', " ");
    Some(match origin {
        Origin::Fork => format!("a copy of {src}'s /work as of {at} UTC (this box was forked from {src} then); it does not follow {src} after that"),
        Origin::Saved => format!(
            "the saved setup's /work ({}): repositories as they were at that save, not {src}'s current work; fetch or pull what you need",
            saved.unwrap_or("the saved version")
        ),
    })
}

/// The script that writes [`spec::WORK_ORIGIN_FILE`]: `box=<name>`, then
/// the sentence. The box line keeps a fork from repeating its source's.
pub fn work_origin_script(box_name: &str, text: &str) -> String {
    format!(
        "install -d -m 755 /etc/pt-experience && printf '%s\\n' {} {} > {f} && chmod 644 {f}",
        exec::sh_quote(&format!("box={box_name}")),
        exec::sh_quote(text),
        f = spec::WORK_ORIGIN_FILE,
    )
}

// ── a name nobody else takes ─────────────────────────────────────────────────

/// A name another `ptxp` on this computer claimed is skipped this long
/// (from its claim to its box existing, a create takes seconds).
pub const CLAIM_TTL: Duration = Duration::from_secs(600);
/// Names tried when the API says one is taken (another computer won it).
const NAME_TRIES: usize = 5;

fn claims_dir() -> PathBuf {
    ptxp_api::paths::state_dir().join("claims")
}

/// The next free `<base>-N`: no box has it and no other `ptxp` on this
/// computer claimed it in the last [`CLAIM_TTL`]. The claim is a file made
/// with `create_new` in `dir`, so two windows asking at once get two names
/// (prod 2026-10-27: both took `main2-2` and one create failed `name_taken`).
/// Across computers, the API's `name_taken` makes [`create`] take the next.
pub fn claim_next(dir: &Path, base: &str, taken: &[String], now: std::time::SystemTime) -> String {
    let mut taken = taken.to_vec();
    if std::fs::create_dir_all(dir).is_err() {
        return newwin::next_free(base, &taken);
    }
    for _ in 0..1000 {
        let n = newwin::next_free(base, &taken);
        let f = dir.join(&n);
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&f) {
            Ok(_) => return n,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                let stale = std::fs::metadata(&f).and_then(|m| m.modified()).ok().and_then(|m| now.duration_since(m).ok()).is_some_and(|age| age > CLAIM_TTL);
                if stale && std::fs::remove_file(&f).is_ok() {
                    continue;
                }
                taken.push(n);
            }
            Err(_) => return n,
        }
    }
    newwin::next_free(base, &taken)
}

/// Gives a claim back (its create failed): the name is free again.
pub fn unclaim(dir: &Path, name: &str) {
    let _ = std::fs::remove_file(dir.join(name));
}

/// The API refused the name: another box (made elsewhere, a moment ago) has it.
pub fn name_taken(e: &anyhow::Error) -> bool {
    e.chain().filter_map(|c| c.downcast_ref::<ptxp_api::ApiError>()).any(|a| a.code() == Some("name_taken") || (a.status() == Some(409) && a.to_string().contains("name")))
}

/// `ptxp new`: the next free `<from>-N` (or `name`) on `from`'s home, from
/// [`origin`]'s source, set up (a box whose setup fails is removed:
/// [`setup::setup_or_remove`]). The hourly run rate is shown while it boots.
pub async fn create(c: &Ctx, ui: &Ui, from: Option<&str>, name: Option<&str>, opts: NewOpts) -> anyhow::Result<Created> {
    let t0 = Instant::now();
    let mut phases: Vec<(&str, u64)> = Vec::new();
    let mut mark = Instant::now();
    let mut lap = |name: &'static str, phases: &mut Vec<(&str, u64)>| {
        phases.push((name, mark.elapsed().as_millis() as u64));
        mark = Instant::now();
    };
    let all = boxes::list(c).await?;
    lap("list", &mut phases);
    let names: Vec<String> = all.iter().map(|b| b.name.clone()).collect();
    // No source named: this machine, else your computer's primary.
    let src = match from {
        Some(n) => all.iter().find(|b| b.name == n).cloned().ok_or_else(|| CliError::new(format!("no machine named {n}")).hint("ptxp status -v   (lists your machines)"))?,
        None => boxes::pick(&all, None).cloned().ok_or_else(|| CliError::new("your computer on Platinum is not set up yet").hint("ptxp   (sets it up)"))?,
    };
    if let Some(n) = name {
        crate::commands::check_name(n)?;
        if names.iter().any(|x| x == n) {
            return Err(CliError::new(format!("a box named {n} exists")).hint(format!("ptxp attach {n}   (or pick another name)")).into());
        }
    }
    let size = spec::Size { cpu: src.cpu.max(1), ram_mb: src.ram_mb.max(1024), disk_gb: src.disk_gb.max(1) };
    let (saved, work) = tokio::join!(machine::read(c), boxes::work_for_create(c));
    let saved = saved.ok().flatten().filter(|m| m.versions.iter().any(|v| v.current));
    let shared = work.volume().is_some();
    if opts.saved && saved.is_none() {
        return Err(CliError::new("nothing is saved yet: a new box can only be a fork").hint(format!("ptxp new --from {}   (a fork), or ptxp save first", src.name)).into());
    }
    let how = origin(shared, saved.is_some(), opts.saved);
    let saved_label = saved.as_ref().and_then(|m| m.versions.iter().find(|v| v.current)).map(|v| match &v.at {
        Some(at) => format!("{}, {}", v.version, at.get(..10).unwrap_or(at)),
        None => v.version.clone(),
    });
    lap("machine", &mut phases);
    // The run rate is read while the box boots (a slow usage read must not
    // hold a waiting window); Platinum itself refuses a box past a spend limit.
    let rate = async {
        let g = crate::usage::guard_within(c, 1, size, RATE_WAIT).await;
        ui.note(&g.line());
        for w in g.warnings().into_iter().chain(g.refusal()) {
            ui.warn(&w);
        }
    };
    let claims = claims_dir();
    let make = async {
        let mut taken = names.clone();
        let mut tries = 0;
        loop {
            tries += 1;
            let n = match name {
                Some(n) => n.to_string(),
                None => claim_next(&claims, &src.name, &taken, std::time::SystemTime::now()),
            };
            let tk = ui.task(format!("a machine of its own ({n})"));
            let at = ptxp_metrics::time::iso(ptxp_metrics::time::now_ms());
            let booted = match (how, saved.as_ref()) {
                (Origin::Saved, Some(m)) => {
                    tk.set("from your saved setup");
                    machine::boot_from(c, &m.volume, machine::REF, &n, size, &src.home_volume(), "new", &boxes::Kind::Extra).await
                }
                _ => {
                    tk.set(&format!("saving {}'s disk and forking", ptxp_api::primary::label(&src.name)));
                    match boxes::wake(c, src.clone()).await {
                        Ok(src) => machine::fork_box(c, &src, &n, &boxes::Kind::Extra).await,
                        Err(e) => Err(e),
                    }
                }
            };
            let b = match booted {
                Ok(b) => b,
                // Another computer made a box with this name a moment ago: the next one.
                Err(e) if name.is_none() && tries < NAME_TRIES && name_taken(&e) => {
                    tk.warn(&format!("{n} was just taken (another window); trying the next name"));
                    taken.push(n);
                    continue;
                }
                Err(e) => {
                    if name.is_none() {
                        unclaim(&claims, &n);
                    }
                    return Err((tk, e));
                }
            };
            let set_up = Instant::now();
            tk.set("setting up");
            if let Err(e) = setup::setup_or_remove(c, &b, &tk).await {
                return Err((tk, e));
            }
            if let Some(text) = work_origin_text(how, &src.name, &at, saved_label.as_deref(), shared) {
                // The box context's line about /work; never fatal.
                let _ = exec::exec(c, &b, &work_origin_script(&b.name, &text), Duration::from_secs(20)).await;
            }
            return Ok((tk, b, set_up.elapsed().as_millis() as u64));
        }
    };
    let (r, ()) = tokio::join!(make, rate);
    let (tk, b, setup_ms) = match r {
        Ok(x) => x,
        Err((tk, e)) => {
            tk.fail(&crate::ui::short(&e));
            ptxp_metrics::record(ptxp_metrics::Event::new("box.new", t0.elapsed().as_millis() as u64, false).attr("from", if how == Origin::Saved { "reference" } else { "fork" }).attr("source", src.name.as_str()));
            return Err(e);
        }
    };
    let from_label = if how == Origin::Saved { "reference" } else { "fork" };
    let what = match (how, shared) {
        (_, true) => "the shared /work".to_string(),
        (Origin::Fork, false) => format!("a copy of {}'s /work as of now", ptxp_api::primary::label(&src.name)),
        (Origin::Saved, false) => format!("the saved setup's /work ({}), not {}'s", saved_label.as_deref().unwrap_or("saved"), ptxp_api::primary::label(&src.name)),
    };
    tk.ok(Some(&format!("{} · same home · {what}", b.size_label())));
    lap("boot", &mut phases);
    let ms = t0.elapsed().as_millis() as u64;
    let mut ev = ptxp_metrics::Event::new("box.new", ms, true).on_box(&b.name, &b.id, b.region.as_deref()).attr("from", from_label).attr("source", src.name.as_str()).attr("work", if shared { "shared" } else { "local" });
    for (n, p) in phases {
        ev = ev.phase(n, if n == "boot" { p.saturating_sub(setup_ms) } else { p });
    }
    ptxp_metrics::record(ev.phase("setup", setup_ms));
    Ok(Created { b, from: from_label, ms })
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
        set_policy_in(&p, Policy::Here).unwrap();
        assert_eq!(read_policy(&p), Policy::Here);
        assert_eq!(parse_policy("new-window = \"main\""), Policy::Here, "the old name still reads");
        assert_eq!(parse_policy("new-window = \"sometimes\""), Policy::Auto, "a bad value: auto");
        std::fs::write(&p, "not = [toml").unwrap();
        assert!(set_policy_in(&p, Policy::Ask).is_err(), "a file that does not parse is never overwritten");
    }

    fn busy_load() -> Load {
        Load { cpus: 4, load1: 3.68, cpu_psi: Some(30.0), mem_psi: Some(0.0), mem_total_kb: 100, mem_avail_kb: 19, sessions: 5 }
    }

    #[test]
    fn a_busy_box_asks_y_n_with_y_by_default() {
        let (q, t) = question("your computer", Some(&busy_load()), true, true, &[]);
        let line = q.pick.render(&ptxp_ui::Caps::plain().at_width(200));
        assert!(line.ends_with(" your computer is busy · cpu 92% · mem 81% · 5 sessions — open this window on a new machine? [Y/n]"), "{line}");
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

    fn dev(name: &str, state: &str, created: Option<&str>, active: Option<&str>) -> DevBox {
        let mut v = serde_json::json!({"id": format!("sbx_{name}"), "name": format!("box-{name}"), "state": state, "metadata": {"pt.experience": "box", "pt.box": name, "pt.home": "home"}});
        if let Some(c) = created {
            v["createdAt"] = c.into();
        }
        if let Some(a) = active {
            v["lastActivityAt"] = a.into();
        }
        DevBox::from_sandbox(&v).unwrap()
    }

    /// Prod 2026-10-27: a window on main2 was offered `main (asleep)`, a box
    /// idle for 16 h whose /work main2 had replaced that afternoon.
    #[test]
    fn a_sleeping_box_whose_work_is_older_than_this_one_is_not_offered() {
        let here = dev("main2", "running", Some("2026-10-27T14:48:25.432744Z"), Some("2026-10-27T20:50:55.365Z"));
        let main = dev("main", "stopped", Some("2026-10-25T14:09:00.507Z"), Some("2026-10-27T04:32:48.323Z"));
        let side = dev("main2-1", "stopped", Some("2026-10-27T20:40:49Z"), Some("2026-10-27T20:45:58Z"));
        let busy = dev("main2-2", "running", Some("2026-10-27T20:45:31Z"), None);
        let other_home = DevBox { home: Some("home-x".into()), ..dev("x", "running", None, None) };
        assert!(superseded(&main, &here));
        assert!(!superseded(&side, &here), "used after main2 was made: its own work");
        assert!(!superseded(&busy, &here), "a running box is someone's work in progress");
        assert!(!superseded(&dev("old", "stopped", None, None), &here), "unknown times: offered");
        let all = vec![here.clone(), main.clone(), side.clone(), busy.clone(), other_home];
        let names = |v: Vec<DevBox>| v.into_iter().map(|b| b.name).collect::<Vec<_>>();
        assert_eq!(names(offerable(&here, all.clone(), false)), ["main2-2", "main2-1"], "running first; main is gone");
        assert_eq!(names(offerable(&here, all, true)), ["main2-2", "main", "main2-1"], "a shared /work: every box has the same work");
    }

    #[test]
    fn a_sleeping_box_says_how_old_its_work_is() {
        let at = ptxp_metrics::time::parse_iso("2026-10-27T04:32:48.323Z").unwrap();
        let main = dev("main", "stopped", None, Some("2026-10-27T04:32:48.323Z"));
        assert_eq!(asleep_label(&main, at + 16 * 3_600_000 + 5, false), "asleep, work 16h old");
        assert_eq!(asleep_label(&main, at, true), "asleep", "shared /work: no per-box age");
        assert_eq!(asleep_label(&dev("x", "stopped", None, None), at, false), "asleep");
        assert_eq!((age(5_000), age(120_000), age(7_200_000), age(3 * 86_400_000)), ("5s".into(), "2m".into(), "2h".into(), "3d".into()));
        let (q, _) = question("main2", Some(&busy_load()), true, true, &[Offer { name: "main2-1".into(), state: asleep_label(&main, at + 3_600_000, false) }]);
        assert_eq!(q.pick.keys_text(), "1 main2-1 (asleep, work 1h old) · Y new · n main2");
    }

    /// Prod 2026-10-27: "new" from a busy main2 booted the 2-day-old saved
    /// machine; its /work and its ptxp were that save's, not main2's.
    #[test]
    fn a_new_box_keeps_the_work_while_work_is_per_box() {
        assert_eq!(origin(false, true, false), Origin::Fork, "per-box /work and a save: a fork, never the stale save");
        assert_eq!(origin(false, false, false), Origin::Fork);
        assert_eq!(origin(true, true, false), Origin::Saved, "shared /work: the save is a clean machine on the same work");
        // scale and the autopilot follow the same rule.
        assert!(!extra_from_saved(false, false, true), "per-box /work: scale forks the box as it is now, never the stale save");
        assert!(extra_from_saved(false, true, true), "shared /work: scale boots the saved machine");
        assert!(!extra_from_saved(false, true, false), "nothing saved: a fork");
        assert!(!extra_from_saved(true, true, true), "scale --from <box>: a fork of that box");
        assert_eq!(origin(true, false, false), Origin::Fork);
        assert_eq!(origin(false, true, true), Origin::Saved, "--saved asks for it");
        assert_eq!(origin(false, false, true), Origin::Fork, "nothing saved: create refuses --saved before this");
        let t = work_origin_text(Origin::Fork, "main2", "2026-10-27T20:40:47.576Z", None, false).unwrap();
        assert_eq!(t, "a copy of main2's /work as of 2026-10-27 20:40 UTC (this box was forked from main2 then); it does not follow main2 after that");
        let t = work_origin_text(Origin::Saved, "main2", "2026-10-27T20:40:47Z", Some("v1, 2026-10-25"), false).unwrap();
        assert!(t.starts_with("the saved setup's /work (v1, 2026-10-25): repositories as they were at that save, not main2's current work"), "{t}");
        assert_eq!(work_origin_text(Origin::Fork, "main2", "x", None, true), None, "shared: the context already says so");
    }

    #[test]
    fn the_work_origin_file_is_written_by_a_shell_script() {
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("work-origin");
        let text = "a copy of it's /work as of now";
        let script = work_origin_script("main2-1", text).replace(spec::WORK_ORIGIN_FILE, f.to_str().unwrap()).replace("install -d -m 755 /etc/pt-experience", &format!("install -d -m 755 {}", d.path().display()));
        let o = std::process::Command::new("sh").arg("-c").arg(&script).output().unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        assert_eq!(std::fs::read_to_string(&f).unwrap(), format!("box=main2-1\n{text}\n"));
        assert_eq!(ptxp_link::agent_context::work_origin(&std::fs::read_to_string(&f).unwrap(), "main2-1").as_deref(), Some(text));
    }

    /// Prod 2026-10-27: two windows answered "new" at once; both took
    /// `main2-2` and one create failed `name_taken`.
    #[test]
    fn two_windows_at_once_get_two_names() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().join("claims");
        let taken = vec!["main2".to_string(), "main2-1".to_string()];
        let now = std::time::SystemTime::now();
        let hs: Vec<_> = (0..8)
            .map(|_| {
                let (dir, taken) = (dir.clone(), taken.clone());
                std::thread::spawn(move || claim_next(&dir, "main2", &taken, now))
            })
            .collect();
        let mut got: Vec<String> = hs.into_iter().map(|h| h.join().unwrap()).collect();
        got.sort();
        let mut want: Vec<String> = (2..10).map(|n| format!("main2-{n}")).collect();
        want.sort();
        assert_eq!(got, want, "eight windows, eight names, none an existing box's");
        // A failed create gives its name back; an old claim (a crashed ptxp) expires.
        unclaim(&dir, "main2-3");
        assert_eq!(claim_next(&dir, "main2", &taken, now), "main2-3");
        let later = now + CLAIM_TTL + Duration::from_secs(1);
        assert_eq!(claim_next(&dir, "main2", &taken, later), "main2-2", "claims older than the TTL are free");
    }

    #[test]
    fn the_apis_name_taken_is_recognized() {
        let e: anyhow::Error = ptxp_api::ApiError::Http { method: "POST".into(), path: "/v1/sandboxes".into(), status: 409, code: Some("name_taken".into()), message: "a sandbox named box-main2-2 exists".into(), body: serde_json::json!({}), retry_after: None }.into();
        assert!(name_taken(&e));
        let e: anyhow::Error = ptxp_api::ApiError::Http { method: "POST".into(), path: "/v1/sandboxes".into(), status: 409, code: Some("quota".into()), message: "too many".into(), body: serde_json::json!({}), retry_after: None }.into();
        assert!(!name_taken(&e));
        assert!(!name_taken(&anyhow::anyhow!("name_taken")), "only the API's answer");
    }

}
