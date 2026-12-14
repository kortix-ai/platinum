//! Demand-driven scaling (docs/internal/ptxp.md "Autopilot"): compute
//! follows the agents. The computer's link daemon reads every running box
//! of the home (load, PSI, memory, held sessions, attached terminals, coding
//! agents running) and, within the budget in `~/.config/platinum/ptxp.toml`
//! `[autopilot]`:
//!
//! - stops an extra box (never the primary) idle for `idle_stop_minutes`: no
//!   session, no terminal attached, no agent, no CPU;
//! - answers `ptxp scale --for-agent N` (from a box, over the link; or here):
//!   one box per agent, an idle running extra box first, then a sleeping
//!   one started, then a new one from the saved machine, up to `max_boxes`
//!   running and `max_hourly_usd` run rate; more than `ask_above_usd` per
//!   hour added asks the person on this computer first (a dialog), and no
//!   answer is a no.
//!
//! Never touched: a box with a terminal attached, a box that could not be
//! read, `main`. Every decision is an `autopilot.decision` metrics event and
//! the last tick is in `~/.local/state/ptxp/autopilot.json` (`ptxp autopilot
//! status`). Off until `ptxp autopilot on`. One daemon runs the loop (a lock
//! in the state folder); every daemon answers its box's scale requests.
//!
//! The policy ([`tick`], [`plan_scale`]) is pure; [`Driver`] does the I/O.
use ptxp_api::boxes::{self, BoxState, DevBox};
use ptxp_api::{spec, Ctx, Value};
use ptxp_term::newwin::{self, Load, Thresholds};
use serde::Serialize;
use serde_json::json;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::time::Duration;

// ── the policy's settings ────────────────────────────────────────────────────

/// `[autopilot]` in ptxp.toml.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Config {
    pub enabled: bool,
    /// Boxes running at once on this home, `main` included.
    pub max_boxes: u32,
    /// The run rate of every running box together, $/h.
    pub max_hourly_usd: f64,
    /// An extra box idle this long is stopped.
    pub idle_stop_minutes: u32,
    /// A scale that adds more than this per hour asks first.
    pub ask_above_usd: f64,
    /// Agents a box carries before it counts as full.
    pub agents_per_box: u32,
}

impl Default for Config {
    fn default() -> Config {
        Config { enabled: false, max_boxes: 4, max_hourly_usd: 3.0, idle_stop_minutes: 20, ask_above_usd: 0.5, agents_per_box: 3 }
    }
}

pub const KEYS: &str = "max-boxes | max-hourly-usd | idle-stop-minutes | ask-above-usd | agents-per-box";

/// `~/.config/platinum/ptxp.toml` (the `[ports]`, `new-window` and `[box]` file).
pub fn config_path() -> PathBuf {
    ptxp_api::paths::config_dir().join("ptxp.toml")
}

/// `[autopilot]` of ptxp.toml; a missing file, table or key is the default,
/// a bad value too (said by [`check_value`] when it is set).
pub fn parse_config(text: &str) -> Config {
    let mut c = Config::default();
    let Ok(t) = text.parse::<toml::Table>() else { return c };
    let Some(a) = t.get("autopilot").and_then(|a| a.as_table()) else { return c };
    let num = |k: &str| a.get(k).and_then(|v| v.as_float().or_else(|| v.as_integer().map(|i| i as f64))).filter(|v| v.is_finite() && *v >= 0.0);
    if let Some(v) = a.get("enabled").and_then(|v| v.as_bool()) {
        c.enabled = v;
    }
    if let Some(v) = num("max_boxes") {
        c.max_boxes = (v as u32).clamp(1, 100);
    }
    if let Some(v) = num("max_hourly_usd") {
        c.max_hourly_usd = v;
    }
    if let Some(v) = num("idle_stop_minutes") {
        c.idle_stop_minutes = (v as u32).max(1);
    }
    if let Some(v) = num("ask_above_usd") {
        c.ask_above_usd = v;
    }
    if let Some(v) = num("agents_per_box") {
        c.agents_per_box = (v as u32).max(1);
    }
    c
}

pub fn read_config_at(path: &Path) -> Config {
    std::fs::read_to_string(path).map(|t| parse_config(&t)).unwrap_or_default()
}

pub fn read_config() -> Config {
    read_config_at(&config_path())
}

/// `max-boxes` → (`max_boxes`, the TOML value), or why not.
pub fn check_value(key: &str, value: &str) -> Result<(String, toml::Value), String> {
    let k = key.replace('-', "_");
    let int = |lo: i64, hi: i64| value.trim().parse::<i64>().ok().filter(|v| (lo..=hi).contains(v)).map(toml::Value::Integer);
    let usd = || value.trim().trim_start_matches('$').parse::<f64>().ok().filter(|v| v.is_finite() && *v >= 0.0).map(toml::Value::Float);
    let v = match k.as_str() {
        "enabled" => value.trim().parse::<bool>().ok().map(toml::Value::Boolean),
        "max_boxes" => int(1, 100),
        "idle_stop_minutes" => int(1, 7 * 24 * 60),
        "agents_per_box" => int(1, 64),
        "max_hourly_usd" | "ask_above_usd" => usd(),
        _ => return Err(format!("autopilot has no setting {key}: {KEYS}")),
    };
    v.map(|v| (k, v)).ok_or_else(|| format!("{key} = {value}: not a valid value"))
}

/// Set `[autopilot] key = value`, keeping the rest of ptxp.toml. A file that
/// does not parse is never overwritten.
pub fn set_at(path: &Path, sets: &[(String, toml::Value)]) -> anyhow::Result<()> {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.into()),
    };
    let mut t: toml::Table = text.parse().map_err(|e: toml::de::Error| anyhow::anyhow!("{} does not parse ({}): fix it first", path.display(), e.message()))?;
    let a = t.entry("autopilot").or_insert_with(|| toml::Value::Table(Default::default()));
    let a = a.as_table_mut().ok_or_else(|| anyhow::anyhow!("[autopilot] in {} is not a table", path.display()))?;
    for (k, v) in sets {
        a.insert(k.clone(), v.clone());
    }
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d)?;
    }
    ptxp_api::config::write_atomic(path, toml::to_string(&t)?.as_bytes(), 0o644)?;
    Ok(())
}

// ── reading a box ────────────────────────────────────────────────────────────

/// After [`newwin::PROBE`]: the coding agents (top-level processes named
/// claude/codex/opencode/pi, or node/bun running one) and the terminals
/// attached (a `ptxp hold` client on a pts, or a tmux client).
pub const PROBE_MORE: &str = "echo '#agents'; for d in /proc/[0-9]*; do c=$(cat $d/comm 2>/dev/null) || continue; a=''; \
case \"$c\" in claude|codex|opencode|pi) a=$c;; node|bun|MainThread) l=$(tr '\\000' ' ' < $d/cmdline 2>/dev/null); \
case \"$l\" in *claude-code/*|*/bin/claude\\ *) a=claude;; *@openai/codex/*|*/bin/codex\\ *) a=codex;; *opencode*) a=opencode;; *pi-coding-agent*|*/bin/pi\\ *) a=pi;; esac;; esac; \
[ -n \"$a\" ] || continue; p=$(awk '{print $4}' $d/stat 2>/dev/null); pc=$(cat /proc/$p/comm 2>/dev/null); [ \"$pc\" = \"$c\" ] && continue; echo \"$a\"; done; \
echo '#attached'; for d in /proc/[0-9]*; do l=$(tr '\\000' ' ' < $d/cmdline 2>/dev/null); case \"$l\" in *'ptxp hold '*) case \"$l\" in *--spawn*|*--has*|*--kill*|*--resize*|*--list*) continue;; esac;; 'tmux attach'*|'tmux a '*|'tmux new'*) ;; *) continue;; esac; \
t=$(readlink $d/fd/0 2>/dev/null); case \"$t\" in /dev/pts/*) echo t;; esac; done; true";

/// The coding agents counted.
pub const AGENTS: [&str; 4] = ["claude", "codex", "opencode", "pi"];

/// One box, read.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Reading {
    #[serde(skip)]
    pub load: Load,
    /// `claude` → 2.
    pub agents: BTreeMap<String, u32>,
    /// Terminals attached right now.
    pub attached: u32,
}

impl Reading {
    pub fn agents_total(&self) -> u32 {
        self.agents.values().sum()
    }
    /// Nothing on it: no session held, none attached, no agent, no CPU.
    pub fn idle(&self) -> bool {
        self.attached == 0 && self.load.sessions == 0 && self.agents_total() == 0 && self.load.per_cpu() < 0.15 && self.load.cpu_psi.is_none_or(|p| p < 10.0)
    }
    /// No room for another agent: busy by the new-window thresholds, or
    /// carrying `agents_per_box` agents.
    pub fn full(&self, c: &Config) -> bool {
        !Thresholds::default().busy(&self.load).is_empty() || self.agents_total() >= c.agents_per_box
    }
}

pub fn probe_script() -> String {
    format!("{}; {}", newwin::PROBE, PROBE_MORE)
}

/// [`probe_script`]'s output; None without the load.
pub fn parse_reading(stdout: &str) -> Option<Reading> {
    let load = newwin::parse_probe(stdout)?;
    let mut r = Reading { load, ..Default::default() };
    let mut sec = "";
    for line in stdout.lines().map(str::trim) {
        if let Some(s) = line.strip_prefix('#') {
            sec = s;
            continue;
        }
        match sec {
            "agents" if AGENTS.contains(&line) => *r.agents.entry(line.to_string()).or_default() += 1,
            "attached" if line == "t" => r.attached += 1,
            _ => {}
        }
    }
    Some(r)
}

/// A box as the policy sees it.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct View {
    pub name: String,
    pub id: String,
    pub state: String,
    pub running: bool,
    /// Can be started (stopped, paused, failed to start).
    pub startable: bool,
    /// The primary (`main`, or the recorded one): never stopped or reused by
    /// the autopilot; it stays on until `ptxp stop`.
    pub primary: bool,
    pub cpu: u32,
    pub ram_mb: u32,
    /// None: running but not read (never touched then).
    pub reading: Option<Reading>,
}

impl View {
    pub fn of(b: &DevBox, reading: Option<Reading>) -> View {
        View {
            name: b.name.clone(),
            id: b.id.clone(),
            state: b.state.as_str().to_string(),
            running: b.state == BoxState::Running,
            startable: b.state.is_startable() || b.state == BoxState::Paused,
            primary: b.name == spec::default_box(),
            cpu: b.cpu,
            ram_mb: b.ram_mb,
            reading,
        }
    }
}

// ── the loop's decisions ─────────────────────────────────────────────────────

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum Decision {
    /// Stop an idle extra box.
    Stop { r#box: String, idle_minutes: u64 },
    /// An idle-looking box left alone, and why.
    Keep { r#box: String, why: String },
    /// A box turned busy (suggests `ptxp scale` / a new window on a fresh box).
    Busy { r#box: String, reasons: Vec<String>, agents: u32 },
}

impl Decision {
    pub fn box_name(&self) -> &str {
        match self {
            Decision::Stop { r#box, .. } | Decision::Keep { r#box, .. } | Decision::Busy { r#box, .. } => r#box,
        }
    }
}

/// What the loop remembers between ticks.
#[derive(Clone, Debug, Default)]
pub struct Memory {
    /// Since when (ms) each box has been idle.
    pub idle_since: HashMap<String, u64>,
    /// Boxes last seen busy (a Busy decision once per turn to busy).
    pub busy: HashMap<String, bool>,
}

/// One tick of the policy over the boxes of the home.
pub fn tick(c: &Config, views: &[View], now_ms: u64, mem: &mut Memory) -> Vec<Decision> {
    let mut out = Vec::new();
    mem.idle_since.retain(|n, _| views.iter().any(|v| &v.name == n && v.running));
    for v in views.iter().filter(|v| v.running) {
        let Some(r) = &v.reading else {
            mem.idle_since.remove(&v.name);
            continue;
        };
        let reasons: Vec<String> = Thresholds::default().busy(&r.load).iter().map(|x| x.to_string()).collect();
        let busy = !reasons.is_empty() || r.agents_total() >= c.agents_per_box;
        if busy && !mem.busy.get(&v.name).copied().unwrap_or(false) {
            out.push(Decision::Busy { r#box: v.name.clone(), reasons: if reasons.is_empty() { vec!["agents".into()] } else { reasons }, agents: r.agents_total() });
        }
        mem.busy.insert(v.name.clone(), busy);
        if v.primary {
            continue;
        }
        if !r.idle() {
            mem.idle_since.remove(&v.name);
            continue;
        }
        let since = *mem.idle_since.entry(v.name.clone()).or_insert(now_ms);
        let idle_min = now_ms.saturating_sub(since) / 60_000;
        if idle_min >= u64::from(c.idle_stop_minutes) {
            out.push(Decision::Stop { r#box: v.name.clone(), idle_minutes: idle_min });
            mem.idle_since.remove(&v.name);
        }
    }
    // A box that looked idle but has a terminal attached is never touched:
    // said once per tick only when it would have been stopped otherwise.
    for v in views.iter().filter(|v| v.running && !v.primary) {
        if let Some(r) = &v.reading {
            if r.attached > 0 && r.agents_total() == 0 && r.load.per_cpu() < 0.15 && r.load.sessions <= r.attached {
                out.push(Decision::Keep { r#box: v.name.clone(), why: "a terminal is attached".into() });
            }
        }
    }
    out
}

// ── a scale for agents ───────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum How {
    /// A running extra box with nothing on it.
    Idle,
    /// A sleeping extra box, started.
    Started,
    /// A new box from the saved machine.
    Created,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Take {
    pub name: String,
    pub how: How,
    /// What it adds to the run rate, $/h.
    pub usd_per_hour: f64,
}

/// What a scale for `want` agents gets.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Plan {
    pub want: u32,
    pub take: Vec<Take>,
    /// Agents left without a box, and why.
    pub refused: u32,
    pub why: Option<String>,
    pub running_usd_per_hour: f64,
    pub added_usd_per_hour: f64,
    /// Over `ask_above_usd`: the person says yes first.
    pub ask: bool,
}

/// One box per agent: idle running extra boxes, then sleeping extra boxes,
/// then new ones (`new_names`, the size `new`), within `max_boxes` running
/// and `max_hourly_usd`. `hourly` prices a size; `asker` is the box that
/// asked (never handed to itself).
pub fn plan_scale(c: &Config, views: &[View], want: u32, asker: &str, new: spec::Size, new_names: &[String], hourly: &dyn Fn(u32, u32) -> f64) -> Plan {
    let running_usd: f64 = views.iter().filter(|v| v.running).map(|v| hourly(v.cpu, v.ram_mb)).sum();
    let mut running = views.iter().filter(|v| v.running).count() as u32;
    let mut plan = Plan { want, take: Vec::new(), refused: 0, why: None, running_usd_per_hour: running_usd, added_usd_per_hour: 0.0, ask: false };
    let idle = views.iter().filter(|v| v.running && !v.primary && v.name != asker && v.reading.as_ref().is_some_and(|r| r.idle()));
    for v in idle {
        if plan.take.len() as u32 >= want {
            break;
        }
        plan.take.push(Take { name: v.name.clone(), how: How::Idle, usd_per_hour: 0.0 });
    }
    let sleeping: Vec<&View> = views.iter().filter(|v| !v.running && v.startable && !v.primary).collect();
    let mut news = new_names.iter();
    let mut sleepers = sleeping.iter();
    while (plan.take.len() as u32) < want {
        let (name, how, cost) = match sleepers.next() {
            Some(v) => (v.name.clone(), How::Started, hourly(v.cpu, v.ram_mb)),
            None => match news.next() {
                Some(n) => (n.clone(), How::Created, hourly(new.cpu, new.ram_mb)),
                None => {
                    plan.why = Some("no free name for a new box".into());
                    break;
                }
            },
        };
        if running + 1 > c.max_boxes {
            plan.why = Some(format!("max {} boxes running (ptxp autopilot set max-boxes N)", c.max_boxes));
            break;
        }
        if running_usd + plan.added_usd_per_hour + cost > c.max_hourly_usd + 1e-9 {
            plan.why = Some(format!("the run rate would pass ${:.2}/h (ptxp autopilot set max-hourly-usd N)", c.max_hourly_usd));
            break;
        }
        running += 1;
        plan.added_usd_per_hour += cost;
        plan.take.push(Take { name, how, usd_per_hour: cost });
    }
    plan.refused = want.saturating_sub(plan.take.len() as u32);
    plan.ask = plan.added_usd_per_hour > c.ask_above_usd + 1e-9;
    plan
}

/// `main-1`, `main-2`, … the boxes do not have yet (`n` of them).
pub fn free_names(base: &str, existing: &[String], n: usize) -> Vec<String> {
    let mut have = existing.to_vec();
    (0..n)
        .map(|_| {
            let x = newwin::next_free(base, &have);
            have.push(x.clone());
            x
        })
        .collect()
}

// ── the I/O ──────────────────────────────────────────────────────────────────

fn record(op: &str, ok: bool, attrs: Value) {
    let mut e = ptxp_metrics::Event::new(op, 0, ok);
    if let Value::Object(m) = attrs {
        for (k, v) in m {
            // Small facts only: numbers, booleans, short names.
            let v = match v {
                Value::String(s) => Value::String(s.chars().take(120).collect()),
                v => v,
            };
            e = e.attr(k, v);
        }
    }
    ptxp_metrics::record(e);
}

fn record_decision(d: &Decision, ok: bool) {
    let mut v = serde_json::to_value(d).unwrap_or(Value::Null);
    if let Some(m) = v.as_object_mut() {
        if let Some(b) = m.remove("box") {
            m.insert("box_name".into(), b);
        }
    }
    record("autopilot.decision", ok, v);
}

/// Every box of the home, the running ones read (in parallel, 20 s each).
pub async fn fleet(ctx: &Ctx) -> anyhow::Result<Vec<View>> {
    use futures_util::StreamExt;
    let list = boxes::list(ctx).await?;
    let script = probe_script();
    Ok(futures_util::stream::iter(list)
        .map(|b| {
            let script = script.clone();
            async move {
                let r = if b.is_running() {
                    match ptxp_api::exec::exec(ctx, &b, &script, Duration::from_secs(20)).await {
                        Ok(x) if x.ok() => parse_reading(&x.stdout),
                        _ => None,
                    }
                } else {
                    None
                };
                View::of(&b, r)
            }
        })
        .buffered(8)
        .collect()
        .await)
}

/// What the last tick saw and did (`ptxp autopilot status`).
#[derive(Clone, Debug, Default, Serialize, serde::Deserialize)]
pub struct Status {
    pub at: String,
    pub by: String,
    pub boxes: Vec<Value>,
    pub decisions: Vec<Value>,
}

pub fn status_path() -> PathBuf {
    ptxp_api::paths::state_dir().join("autopilot.json")
}

pub fn read_status() -> Option<Status> {
    std::fs::read(status_path()).ok().and_then(|b| serde_json::from_slice(&b).ok())
}

/// One tick: read, decide, act. Returns what it decided.
pub async fn run_tick(ctx: &Ctx, c: &Config, mem: &mut Memory, by: &str) -> anyhow::Result<Vec<Decision>> {
    let views = fleet(ctx).await?;
    let ds = tick(c, &views, ptxp_metrics::time::now_ms(), mem);
    let mut done = Vec::new();
    for d in &ds {
        let ok = match d {
            Decision::Stop { r#box, .. } => match views.iter().find(|v| &v.name == r#box) {
                Some(v) => match boxes::get(ctx, &v.id).await {
                    Ok(b) => boxes::stop(ctx, &b).await.is_ok(),
                    Err(_) => false,
                },
                None => false,
            },
            _ => true,
        };
        record_decision(d, ok);
        let mut v = serde_json::to_value(d).unwrap_or(Value::Null);
        v["ok"] = Value::Bool(ok);
        done.push(v);
    }
    let st = Status {
        at: ptxp_metrics::time::iso(ptxp_metrics::time::now_ms()),
        by: by.to_string(),
        boxes: views
            .iter()
            .map(|v| {
                let r = v.reading.as_ref();
                json!({
                    "name": v.name, "state": v.state, "size": spec::size_text(v.cpu, v.ram_mb),
                    "load": r.map(|r| r.load.summary()), "agents": r.map(|r| r.agents.clone()), "attached": r.map(|r| r.attached),
                    "idle_minutes": mem.idle_since.get(&v.name).map(|s| ptxp_metrics::time::now_ms().saturating_sub(*s) / 60_000),
                })
            })
            .collect(),
        decisions: done,
    };
    let _ = ptxp_api::config::write_atomic(&status_path(), serde_json::to_string_pretty(&st).unwrap_or_default().as_bytes(), 0o600);
    Ok(ds)
}

/// The loop lock: one daemon runs the autopilot. Held while the File lives.
fn try_lock(path: &Path) -> Option<std::fs::File> {
    use std::os::fd::AsRawFd;
    if let Some(d) = path.parent() {
        let _ = std::fs::create_dir_all(d);
    }
    let f = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(path).ok()?;
    // SAFETY: a valid fd; flock has no memory effects.
    (unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0).then_some(f)
}

/// How often the loop reads the boxes.
pub const EVERY: Duration = Duration::from_secs(60);

/// The loop, in a link daemon: one daemon wins the lock and ticks every
/// [`EVERY`] while `[autopilot] enabled`; the others try again each minute.
pub async fn run_loop(ctx: Ctx, label: String) {
    let lock_path = ptxp_api::paths::state_dir().join("autopilot.lock");
    let _lock = loop {
        if let Some(f) = try_lock(&lock_path) {
            break f;
        }
        tokio::time::sleep(EVERY).await;
    };
    let mut mem = Memory::default();
    loop {
        let c = read_config();
        if c.enabled {
            if let Err(e) = run_tick(&ctx, &c, &mut mem, &label).await {
                record("autopilot.tick", false, json!({ "error": crate::ui::short(&e) }));
            }
        } else {
            mem = Memory::default();
        }
        tokio::time::sleep(EVERY).await;
    }
}

/// Install the scale hook and start the loop, in a link daemon.
pub fn install(ctx: &Ctx, label: &str) {
    let c = ctx.clone();
    ptxp_link::scale::set_scaler(std::sync::Arc::new(move |asker: String, args: Value| {
        let c = c.clone();
        Box::pin(async move {
            let n = args.get("agents").and_then(|v| v.as_u64()).unwrap_or(1).clamp(1, 32) as u32;
            let why = args.get("reason").and_then(|v| v.as_str()).map(|s| s.chars().take(200).collect::<String>());
            scale_for_agents(&c, &asker, n, why.as_deref(), &dialog).await.map(|r| serde_json::to_value(r).unwrap_or(Value::Null)).map_err(|e| crate::ui::short(&e))
        })
    }));
    tokio::spawn(run_loop(ctx.clone(), label.to_string()));
}

/// What a scale for agents did.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Granted {
    pub plan: Plan,
    /// Boxes ready for the agents (`ptxp attach <name>`, or `ptxp run` there).
    pub boxes: Vec<Value>,
    /// The person said no (or did not answer).
    pub declined: bool,
}

/// The person on this computer asked (a dialog): true on yes. `PTXP_AUTOPILOT_ASK_CMD`
/// replaces the dialog (`<cmd> TITLE BODY`, exit 0 = yes) for tests.
pub async fn dialog(title: String, body: String) -> bool {
    let mut cmd = if let Some(h) = std::env::var("PTXP_AUTOPILOT_ASK_CMD").ok().filter(|s| !s.is_empty()) {
        let mut c = tokio::process::Command::new("/bin/sh");
        c.arg("-c").arg(format!("{h} \"$@\"")).arg("sh").arg(&title).arg(&body);
        c
    } else if cfg!(target_os = "macos") {
        let mut c = tokio::process::Command::new("osascript");
        c.args([
            "-e",
            "on run argv",
            "-e",
            "set r to display dialog (item 2 of argv) with title (item 1 of argv) buttons {\"No\", \"Yes\"} default button \"No\" cancel button \"No\" giving up after 60",
            "-e",
            "if gave up of r then error number -128",
            "-e",
            "end run",
            "--",
        ]);
        c.arg(&title).arg(&body);
        c
    } else {
        // No way to ask here: notified, and a no.
        ptxp_link::answer::notify(&title, &format!("{body} — run `ptxp scale` on this computer to say yes"));
        return false;
    };
    cmd.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    matches!(tokio::time::timeout(Duration::from_secs(75), cmd.status()).await, Ok(Ok(s)) if s.success())
}

/// One box per agent for `asker`'s agents, within the budget; asks above
/// the threshold (`ask`), then starts and creates in parallel.
pub async fn scale_for_agents<F, Fut>(ctx: &Ctx, asker: &str, agents: u32, why: Option<&str>, ask: &F) -> anyhow::Result<Granted>
where
    F: Fn(String, String) -> Fut + Sync,
    Fut: std::future::Future<Output = bool>,
{
    use futures_util::StreamExt;
    let c = read_config();
    let views = fleet(ctx).await?;
    let names: Vec<String> = views.iter().map(|v| v.name.clone()).collect();
    let size = views.iter().find(|v| v.primary).map(|v| spec::Size { cpu: v.cpu.max(1), ram_mb: v.ram_mb.max(1024), disk_gb: spec::DEFAULT_SIZE.disk_gb }).unwrap_or(spec::DEFAULT_SIZE);
    let guard = crate::usage::guard_within(ctx, 1, size, Duration::from_secs(4)).await;
    let base = spec::default_box();
    let new_names = free_names(&base, &names, agents as usize);
    let rates = guard.rates;
    let mut plan = plan_scale(&c, &views, agents, asker, size, &new_names, &move |cpu, ram| rates.hourly(cpu, ram));
    if let Some(r) = guard.refusal() {
        plan.refused = agents;
        plan.take.clear();
        plan.why = Some(r);
        plan.ask = false;
    }
    let mut declined = false;
    if plan.ask && !plan.take.is_empty() {
        let body = format!(
            "{asker} asks for {} for its agents{}: {} more, ≈ ${:.2}/h while running (now ${:.2}/h).",
            if agents == 1 { "a box".to_string() } else { format!("{agents} boxes") },
            why.map(|w| format!(" ({w})")).unwrap_or_default(),
            plan.take.iter().map(|t| format!("{} ({})", t.name, serde_json::to_value(t.how).ok().and_then(|v| v.as_str().map(String::from)).unwrap_or_default())).collect::<Vec<_>>().join(", "),
            plan.added_usd_per_hour,
            plan.running_usd_per_hour
        );
        if !ask("Platinum · more boxes?".into(), body).await {
            declined = true;
            plan.refused = agents;
            plan.why = Some("the person on the computer said no (or did not answer in 60 s)".into());
        }
    }
    record(
        "autopilot.decision",
        !declined,
        json!({ "action": "scale", "box_name": asker, "want": agents, "granted": if declined { 0 } else { plan.take.len() }, "refused": plan.refused, "asked": plan.ask, "declined": declined, "added_usd_per_hour": (plan.added_usd_per_hour * 100.0).round() / 100.0, "why": plan.why.clone().unwrap_or_default() }),
    );
    if declined {
        return Ok(Granted { plan, boxes: vec![], declined });
    }
    // Where created boxes come from (crate::newwin::extra_from_saved): the
    // saved machine with a shared /work, else the asking box as it is now
    // (one commit for every copy), so an agent's box has the same work.
    let source: Option<anyhow::Result<(String, String)>> = if plan.take.iter().any(|t| t.how == How::Created) {
        let (m, work) = tokio::join!(crate::machine::read(ctx), boxes::work_for_create(ctx));
        let saved = m.ok().flatten().filter(|m| m.versions.iter().any(|v| v.current));
        Some(match saved {
            Some(m) if crate::newwin::extra_from_saved(false, work.volume().is_some(), true) => Ok((m.volume, crate::machine::REF.to_string())),
            _ => async {
                let src = boxes::must(ctx, Some(asker)).await?;
                crate::machine::now_of(ctx, &src).await
            }
            .await,
        })
    } else {
        None
    };
    let source = source.map(|r| r.map_err(|e| crate::ui::short(&e)));
    let home = spec::home_volume();
    let out: Vec<Value> = futures_util::stream::iter(plan.take.clone())
        .map(|t| {
            let (source, home, views) = (source.clone(), home.clone(), &views);
            async move {
                let t0 = std::time::Instant::now();
                let r: anyhow::Result<DevBox> = async {
                    match t.how {
                        How::Idle => Ok(boxes::get(ctx, &views.iter().find(|v| v.name == t.name).map(|v| v.id.clone()).unwrap_or_default()).await?),
                        How::Started => {
                            let id = views.iter().find(|v| v.name == t.name).map(|v| v.id.clone()).unwrap_or_default();
                            let b = boxes::wake(ctx, boxes::get(ctx, &id).await?).await?;
                            // As `ptxp up` does; a box that runs is the grant even if setup stumbles.
                            let _ = crate::setup::setup_box(ctx, &b, &ptxp_ui::Quiet).await;
                            Ok(b)
                        }
                        How::Created => {
                            let (vol, at) = match source {
                                Some(Ok(s)) => s,
                                Some(Err(e)) => return Err(ptxp_api::CliError::new(format!("no source to create boxes from: {e}")).into()),
                                None => return Err(ptxp_api::CliError::new("no source to create boxes from").into()),
                            };
                            let b = crate::machine::boot_from(ctx, &vol, &at, &t.name, size, &home, "autopilot", &ptxp_api::boxes::Kind::Extra).await?;
                            crate::setup::setup_or_remove(ctx, &b, &ptxp_ui::Quiet).await?;
                            Ok(b)
                        }
                    }
                }
                .await;
                let ms = t0.elapsed().as_millis() as u64;
                let how = serde_json::to_value(t.how).unwrap_or(Value::Null);
                record("autopilot.decision", r.is_ok(), json!({ "action": "grant", "box_name": t.name, "how": how, "ms": ms, "usd_per_hour": (t.usd_per_hour * 100.0).round() / 100.0 }));
                match r {
                    Ok(b) => json!({ "name": b.name, "how": how, "ok": true, "size": b.size_label(), "ms": ms, "attach": format!("ptxp attach {}", b.name) }),
                    Err(e) => json!({ "name": t.name, "how": how, "ok": false, "error": crate::ui::short(&e), "ms": ms }),
                }
            }
        })
        .buffer_unordered(4)
        .collect()
        .await;
    Ok(Granted { plan, boxes: out, declined: false })
}

// ── the commands ─────────────────────────────────────────────────────────────

/// Running on a box (box setup wrote its name): requests go over the link.
pub fn on_box() -> bool {
    cfg!(target_os = "linux") && Path::new(spec::BOX_NAME_FILE).exists()
}

/// `ptxp scale --for-agent N`: on a box, asked of the computer over the
/// link; on the computer, decided here (a terminal question above the
/// threshold, else the dialog).
pub async fn scale_cmd(g: &crate::cli::Global, n: u32, reason: Option<String>) -> anyhow::Result<i32> {
    use crate::output::{json, out, Output};
    if !(1..=32).contains(&n) {
        return Err(ptxp_api::CliError::new("--for-agent takes 1 to 32 agents").code(2).into());
    }
    let v = if on_box() {
        ptxp_link::scale::request(n, reason.as_deref()).await?
    } else {
        let c = crate::commands::ctx(g)?;
        let interactive = !g.no_input && g.output != Output::Json && ptxp_ui::prompt::possible();
        let ask = move |title: String, body: String| async move {
            if interactive {
                crate::output::say(&body);
                tokio::task::spawn_blocking(move || ptxp_ui::prompt::confirm(&title, true).unwrap_or(false)).await.unwrap_or(false)
            } else {
                dialog(title, body).await
            }
        };
        serde_json::to_value(scale_for_agents(&c, "", n, reason.as_deref(), &ask).await?)?
    };
    if g.output == Output::Json {
        json(&v)?;
    } else {
        out(&granted_text(&v))?;
    }
    let got = v.get("boxes").and_then(|b| b.as_array()).map_or(0, |b| b.iter().filter(|x| x["ok"] == true).count());
    Ok(if got > 0 { 0 } else { 1 })
}

/// The answer, for people and for the agent that asked.
pub fn granted_text(v: &Value) -> String {
    let mut s = String::new();
    for b in v.get("boxes").and_then(|b| b.as_array()).into_iter().flatten() {
        let name = b["name"].as_str().unwrap_or("?");
        let how = b["how"].as_str().unwrap_or("");
        if b["ok"] == true {
            s.push_str(&format!("{name}\t{how}\t{}\tptxp attach {name}\n", b["size"].as_str().unwrap_or("")));
        } else {
            s.push_str(&format!("{name}\t{how}\tfailed: {}\n", b["error"].as_str().unwrap_or("")));
        }
    }
    let p = &v["plan"];
    if v["declined"] == true {
        s.push_str("no boxes: the person on the computer said no (or did not answer)\n");
    } else if p["refused"].as_u64().unwrap_or(0) > 0 {
        s.push_str(&format!("{} agent(s) without a box: {}\n", p["refused"], p["why"].as_str().unwrap_or("over the budget")));
    }
    if let Some(a) = p["added_usd_per_hour"].as_f64().filter(|a| *a > 0.0) {
        s.push_str(&format!("adds ≈ ${a:.2}/h while running\n"));
    }
    s
}

/// `ptxp autopilot on|off|status|set`.
pub async fn command(g: &crate::cli::Global, action: Option<crate::cli::AutopilotCmd>) -> anyhow::Result<i32> {
    use crate::cli::AutopilotCmd as A;
    use crate::output::{json, out, Output};
    let path = config_path();
    let action = action.unwrap_or(A::Status);
    match &action {
        A::On | A::Off => {
            let on = action == A::On;
            set_at(&path, &[("enabled".into(), toml::Value::Boolean(on))])?;
            record("autopilot.decision", true, json!({ "action": if on { "on" } else { "off" } }));
            if on && !on_box() && std::env::var("PT_LINK").as_deref() != Ok("0") {
                // The loop lives in a link daemon: make sure one runs.
                let main = ptxp_api::cache::cached(None).map(|b| b.name).unwrap_or_else(spec::default_box);
                let _ = ptxp_link::daemon::ensure(&main);
            }
        }
        A::Set { key, value } => {
            let kv = check_value(key, value).map_err(|e| ptxp_api::CliError::new(e).code(2))?;
            set_at(&path, &[kv])?;
        }
        A::Status => {}
    }
    let c = read_config();
    let mut v = json!({ "config": c, "file": path, "last": read_status() });
    if action == A::Status && !on_box() {
        if let Ok(ctx) = crate::commands::ctx(g) {
            if let Ok(views) = fleet(&ctx).await {
                let mut mem = Memory::default();
                // What a tick would decide now (idle time starts now: nothing is stopped by a look).
                let would = tick(&c, &views, ptxp_metrics::time::now_ms(), &mut mem);
                v["boxes"] = serde_json::to_value(&views)?;
                v["now"] = serde_json::to_value(&would)?;
            }
        }
    }
    if g.output == Output::Json {
        json(&v)?;
        return Ok(0);
    }
    let mut s = format!(
        "autopilot  {}\nmax        {} boxes running · ${:.2}/h\nidle stop  {} min (extra machines; the primary stays on until ptxp stop)\nask above  ${:.2}/h added · {} agents per box\n",
        if c.enabled { "on" } else { "off   (ptxp autopilot on)" },
        c.max_boxes,
        c.max_hourly_usd,
        c.idle_stop_minutes,
        c.ask_above_usd,
        c.agents_per_box
    );
    if let Some(bs) = v["boxes"].as_array() {
        for b in bs {
            let r = &b["reading"];
            let agents: Vec<String> = r["agents"].as_object().map(|m| m.iter().map(|(k, n)| format!("{k} {n}")).collect()).unwrap_or_default();
            let what = if b["running"] == true {
                if r.is_null() {
                    "not read".to_string()
                } else {
                    format!("{} agents{} · {} attached", if agents.is_empty() { "no".into() } else { agents.join(", ") }, "", r["attached"])
                }
            } else {
                String::new()
            };
            s.push_str(&format!("  {:<12} {:<9} {}\n", b["name"].as_str().unwrap_or(""), b["state"].as_str().unwrap_or(""), what));
        }
    }
    if let Some(last) = v["last"].as_object() {
        s.push_str(&format!("last tick  {} by the link to {}\n", last.get("at").and_then(|x| x.as_str()).unwrap_or("-"), last.get("by").and_then(|x| x.as_str()).unwrap_or("-")));
        for d in last.get("decisions").and_then(|d| d.as_array()).into_iter().flatten() {
            s.push_str(&format!("  {} {}\n", d["action"].as_str().unwrap_or(""), d["box"].as_str().unwrap_or("")));
        }
    } else if c.enabled {
        s.push_str("last tick  none yet (the link daemon ticks every minute)\n");
    }
    out(&s)?;
    Ok(0)
}

#[cfg(test)]
#[path = "autopilot_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "autopilot_live.rs"]
mod live;
