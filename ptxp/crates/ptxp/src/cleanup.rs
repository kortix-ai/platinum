//! A box keeps its own disk clean, by itself (docs/internal/ptxp.md "Box
//! cleanup"). Nobody runs a command for it and nobody is asked.
//!
//! Why: on 2026-10-27 a box's disk held ~4.2M files, its save fell over and a
//! stop lost 14.6 GB of work. Most of those files were rebuildable, and 49 of
//! one repo's 57 agent worktrees were finished and clean.
//!
//! `ptxp agent` (the box side of the link, always running) runs one pass
//! ([`pass`]) when:
//! - the disk passes [`PRESSURE_AT_PCT`] used (space or inodes of the fuller
//!   of `/` and `/work`): at once, then at most every 30 min, backing off to
//!   3 h when the last such pass freed under 1 GB, and every 5 min from
//!   [`URGENT_AT_PCT`]. (Live, 2026-10-27: waiting 30 min at 85% let a
//!   refill reach 97%. 2026-12-03: main2's /work reached 99% with dozens of
//!   agents' worktrees, each with its own node_modules, .next and target.)
//! - once a day otherwise, when the box is idle (it is never later than 36 h).
//!
//! The rules tighten with the disk's fill ([`Tier`]): a week for finished
//! worktrees and 3 days for the build output of worktrees kept for their
//! work; a day for both from 85%, plus caches least recently used first;
//! from 95% the build output of any checkout with no process for an hour.
//!
//! A pass is one bash script ([`SCRIPT`], `cleanup.sh`) run as dev at a low,
//! never starved CPU and IO priority, holding the one lock placement's scan
//! holds too, with every deletion paced on the disk's pressure (workscan.rs).
//! Its rules are for any user, repository, folder layout, package manager or
//! coding agent: worktrees are found through git wherever an agent made
//! them, and only what can be rebuilt or re-fetched goes. A worktree with
//! anything in it that is not on a remote, a process in it, a `keep` rule
//! (`ptxp work keep`) or a recent change is never removed, and its branch
//! always stays. Every removal is a line in `/work/.pt/clean.log` with its
//! branch and commit. What it did is one line in the box context, `ptxp
//! status` and the metrics log ([`ptxp_link::cleanup`]), and a notification
//! on this computer when a pass the disk's fill started freed space. `ptxp
//! work clean --plan` shows the next pass; `ptxp work clean` runs it now.

use crate::output::{json, out, Output};
use ptxp_api::{exec, spec, CliError};
use ptxp_link::cleanup::{Pass, Record};
use ptxp_ui::Table;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// The box side (bash).
pub const SCRIPT: &str = include_str!("cleanup.sh");

/// pnpm stores the box image and box setup have made over time, and pnpm's
/// own default for a project on a filesystem other than the home's. The one
/// pnpm is set to use stays; another goes when no `node_modules` was
/// installed from it. (The script adds pnpm's XDG default under `$HOME`.)
pub const STORES: [&str; 6] = ["/opt/pt/pnpm/store", "/var/cache/pt/pnpm-store", "/work/.cache/pnpm-store", "/work/.pnpm-store", "/.pnpm-store", "/scratch/pnpm-store"];

/// From here a pass runs at once (percent of space or inodes of the fuller
/// of `/` and `/work`), then every 30 min (3 h after one that freed under
/// 1 GB), with the short windows: worktrees and build output idle a day,
/// caches least recently used first.
pub const PRESSURE_AT_PCT: u32 = 85;
/// Nearly full: a pass every 5 min, and the build output of any checkout
/// with no process in it for an hour goes too.
pub const URGENT_AT_PCT: u32 = 95;
/// The control plane grows a root disk at this (apps/api/src/diskGrow.ts AUTOGROW_AT_PCT).
pub const AUTOGROW_AT_PCT: u32 = 90;
/// What the least-recently-used cache trim brings a disk down to.
pub const CACHE_TARGET_PCT: u32 = 75;

const TICK: Duration = Duration::from_secs(30);
const DAILY: u64 = 24 * 3600;
const OVERDUE: u64 = 36 * 3600;
/// The first daily pass after the agent starts: an hour in, when idle.
const FIRST_AFTER: u64 = 3600;
const PRESSURE_EVERY: u64 = 30 * 60;
/// A nearly full disk (from [`URGENT_AT_PCT`]) is looked at again this soon.
const URGENT_EVERY: u64 = 5 * 60;
const PRESSURE_BACKOFF: u64 = 3 * 3600;
const FREED_ENOUGH: u64 = 1 << 30;
/// A pass never runs longer.
const PASS_MAX: Duration = Duration::from_secs(3600);
const DAY_MIN: u64 = 24 * 60;

/// What started a pass.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Why {
    /// The daily pass.
    Schedule,
    /// The disk passed [`PRESSURE_AT_PCT`].
    Disk,
    /// A person or `ptxp doctor --fix`.
    Asked,
}

impl Why {
    pub fn as_str(self) -> &'static str {
        match self {
            Why::Schedule => "schedule",
            Why::Disk => "disk",
            Why::Asked => "asked",
        }
    }
}

/// How full the disk is, as the rules see it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Tier {
    Normal,
    /// From [`PRESSURE_AT_PCT`].
    Pressure,
    /// From [`URGENT_AT_PCT`].
    Urgent,
}

impl Tier {
    pub fn of(used_pct: Option<u32>) -> Tier {
        match used_pct.unwrap_or(0) {
            p if p >= URGENT_AT_PCT => Tier::Urgent,
            p if p >= PRESSURE_AT_PCT => Tier::Pressure,
            _ => Tier::Normal,
        }
    }

    /// The rules of each tier (docs/internal/storage-classes.md "Housekeeping").
    pub fn policy(self) -> Policy {
        match self {
            // The daily pass: worktrees finished a week ago; build output of
            // worktrees kept for their work, idle 3 days.
            Tier::Normal => Policy { age_min: 7 * DAY_MIN, trim_min: 3 * DAY_MIN, noproc_min: 0, trim_main: false, caches_at: 0, docker_all: false },
            Tier::Pressure => Policy { age_min: DAY_MIN, trim_min: DAY_MIN, noproc_min: 0, trim_main: false, caches_at: PRESSURE_AT_PCT, docker_all: true },
            Tier::Urgent => Policy { age_min: DAY_MIN, trim_min: DAY_MIN, noproc_min: 60, trim_main: true, caches_at: PRESSURE_AT_PCT, docker_all: true },
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Policy {
    /// A clean, pushed linked worktree goes once nothing in it changed for
    /// this long (minutes; 0 = no limit).
    pub age_min: u64,
    /// A worktree kept for its work loses its rebuildable folders once
    /// nothing in it changed for this long (minutes; 0 = never).
    pub trim_min: u64,
    /// … or once no process has been in it for this long (0 = not this way).
    pub noproc_min: u64,
    /// That also for main checkouts (only with `noproc_min`).
    pub trim_main: bool,
    /// Caches on a disk at least this full (percent) lose their least
    /// recently used files down to [`CACHE_TARGET_PCT`] (0 = never).
    pub caches_at: u32,
    /// All unused Docker build cache, not only the dangling.
    pub docker_all: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Plan,
    Apply,
}

/// Where the box keeps what a pass reads besides /work.
#[derive(Clone, Debug, Default)]
pub struct Env<'a> {
    /// workscan.rs's checkout list.
    pub checkouts: Option<&'a Path>,
    /// [`Seen`]'s file.
    pub seen: Option<&'a Path>,
    /// Unix seconds the agent (and so [`Seen`]) started.
    pub agent_started: u64,
    /// A folder for the pass's own cache (box-local).
    pub state: Option<&'a Path>,
    /// The scratch disk.
    pub scratch: Option<&'a str>,
}

/// The script for `mode`. `allow`: remove only these (a plan's items);
/// None: everything that passes its checks.
pub fn script(mode: Mode, p: &Policy, work: &str, allow: Option<&[String]>) -> String {
    script_with(mode, p, work, allow, &Env::default())
}

/// [`script`] with what the box keeps besides /work ([`Env`]).
pub fn script_with(mode: Mode, p: &Policy, work: &str, allow: Option<&[String]>, env: &Env) -> String {
    let q = exec::sh_quote;
    let path = |p: Option<&Path>| q(&p.map(|c| c.to_string_lossy().into_owned()).unwrap_or_default());
    format!(
        "MODE={mode}\nWORK={work}\nSCR={scr}\nSCR_AT={scr_at}\nSCR_URGENT={scr_urgent}\nAGE_MIN={age}\nTRIM_MIN={trim}\nNOPROC_MIN={noproc}\nTRIM_MAIN={main}\nCACHES={caches}\nCACHE_TARGET={target}\nDOCKER_ALL={docker}\n\
         STORES={stores}\"  ${{XDG_DATA_HOME:-$HOME/.local/share}}/pnpm/store\"\nALLOW={allow}\nALLOW_ALL={all}\nCHECKOUTS={list}\nSEEN={seen}\nAGENT_STARTED={started}\n{state}{pace}\n{rebuildable}\n{SCRIPT}",
        mode = if mode == Mode::Plan { "plan" } else { "apply" },
        work = q(work),
        scr = q(env.scratch.unwrap_or(spec::SCRATCH)),
        scr_at = PRESSURE_AT_PCT,
        scr_urgent = URGENT_AT_PCT,
        age = p.age_min,
        trim = p.trim_min,
        noproc = p.noproc_min,
        main = u8::from(p.trim_main),
        caches = p.caches_at,
        target = CACHE_TARGET_PCT,
        docker = u8::from(p.docker_all),
        stores = q(&STORES.join(" ")),
        allow = q(&allow.unwrap_or_default().join("\n")),
        all = u8::from(allow.is_none()),
        list = path(env.checkouts),
        seen = path(env.seen),
        started = env.agent_started,
        state = env.state.map(|s| format!("STATE={}\n", q(&s.to_string_lossy()))).unwrap_or_default(),
        pace = crate::workscan::PACE_SH,
        rebuildable = crate::workscan::REBUILDABLE_SH,
    )
}

/// Where processes have been (`ptxp agent` samples /proc every tick): the
/// last time each folder under /work was a process's working directory or
/// on its command line. The pass reads it to tell how long a checkout has
/// had no process in it (the rule from [`URGENT_AT_PCT`]). Box-local and
/// lost at a restart, so a pass counts from the agent's start.
#[derive(Clone, Debug, Default)]
pub struct Seen {
    at: std::collections::HashMap<String, u64>,
}

/// [`Seen`]'s file (box-local tmpfs).
pub const SEEN: &str = "/run/pt/seen.tsv";
/// Folders kept in [`Seen`] (the oldest go first).
const SEEN_MAX: usize = 20_000;
/// Command lines of the box's own scans name the folders they act on: never a process "in" them.
const OWN_MARKERS: [&str; 2] = ["ptxp-cleanup-pass", "placement.sh: where each byte"];

impl Seen {
    /// One look at every process under `proc_root` (this user's: others'
    /// working directories are not readable, their command lines are).
    pub fn sample(&mut self, proc_root: &Path, work: &str, now: u64) {
        let base = format!("{}/", work.trim_end_matches('/'));
        let Ok(rd) = std::fs::read_dir(proc_root) else { return };
        for e in rd.flatten() {
            if !e.file_name().to_string_lossy().bytes().all(|b| b.is_ascii_digit()) {
                continue;
            }
            let dir = e.path();
            let cmd = std::fs::read(dir.join("cmdline")).unwrap_or_default();
            let cmd = String::from_utf8_lossy(&cmd);
            if OWN_MARKERS.iter().any(|m| cmd.contains(m)) {
                continue;
            }
            if let Ok(cwd) = std::fs::read_link(dir.join("cwd")) {
                let c = cwd.to_string_lossy();
                if c.starts_with(&base) {
                    self.at.insert(c.into_owned(), now);
                }
            }
            for a in cmd.split('\0') {
                let a = a.split_once('=').map_or(a, |(_, v)| if v.starts_with('/') { v } else { a });
                if a.starts_with(&base) && !a.contains(['\t', '\n']) {
                    self.at.insert(a.trim_end_matches('/').to_string(), now);
                }
            }
        }
        if self.at.len() > SEEN_MAX {
            let mut v: Vec<(String, u64)> = self.at.drain().collect();
            v.sort_by_key(|e| std::cmp::Reverse(e.1));
            v.truncate(SEEN_MAX * 9 / 10);
            self.at = v.into_iter().collect();
        }
    }

    /// Folders not seen for 8 days are forgotten (no rule looks back further).
    pub fn prune(&mut self, now: u64) {
        self.at.retain(|_, t| now.saturating_sub(*t) < 8 * 24 * 3600);
    }

    pub fn render(&self) -> String {
        let mut v: Vec<(&String, &u64)> = self.at.iter().collect();
        v.sort();
        v.into_iter().map(|(p, t)| format!("{p}\t{t}\n")).collect()
    }

    pub fn write(&self, path: &Path) {
        let text = self.render();
        if ptxp_api::config::write_atomic(path, text.as_bytes(), 0o644).is_err() && ptxp_link::agent_context::ensure_dir() {
            let _ = ptxp_api::config::write_atomic(path, text.as_bytes(), 0o644);
        }
    }
}

/// One line of the script's answer.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize)]
pub struct Item {
    /// `wt` (a worktree), `trim` (a checkout's rebuildable folders), `store`, `cache`, `docker`.
    pub kind: String,
    /// `remove` (plan), `removed`, `failed`, `keep`.
    pub action: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    /// Files (Docker: images; trim: folders; cache: cache folders).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<u64>,
    pub reason: String,
}

/// `df` of /work: bytes used and free, inodes used.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize)]
pub struct Df {
    pub used_bytes: u64,
    pub free_bytes: u64,
    pub inodes_used: u64,
}

impl Df {
    pub fn used_pct(&self) -> Option<u32> {
        let all = self.used_bytes + self.free_bytes;
        (all > 0).then(|| (self.used_bytes * 100).div_ceil(all) as u32)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize)]
pub struct Report {
    pub items: Vec<Item>,
    pub before: Option<Df>,
    pub after: Option<Df>,
}

impl Report {
    pub fn parse(stdout: &str) -> Report {
        let mut r = Report::default();
        for l in stdout.lines() {
            let f: Vec<&str> = l.split('\t').collect();
            if f.len() < 6 {
                continue;
            }
            let num = |s: &str| s.trim().parse::<u64>().ok();
            if f[0] == "df" {
                let df = Df { used_bytes: num(f[3]).unwrap_or(0) * 1024, free_bytes: num(f[4]).unwrap_or(0) * 1024, inodes_used: num(f[5]).unwrap_or(0) };
                if f[1] == "before" {
                    r.before = Some(df);
                } else {
                    r.after = Some(df);
                }
                continue;
            }
            if !matches!(f[0], "wt" | "trim" | "store" | "cache" | "docker") {
                continue;
            }
            r.items.push(Item { kind: f[0].into(), action: f[1].into(), path: f[2].into(), bytes: num(f[3]).map(|k| k * 1024), files: num(f[4]), reason: f[5..].join("\t") });
        }
        r
    }

    pub fn with(&self, action: &str) -> impl Iterator<Item = &Item> + '_ {
        let a = action.to_string();
        self.items.iter().filter(move |i| i.action == a)
    }

    /// Bytes and files the `action` items add up to (only worktrees and stores count files).
    pub fn total(&self, action: &str) -> (u64, u64) {
        self.with(action).fold((0, 0), |(b, f), i| (b + i.bytes.unwrap_or(0), f + if matches!(i.kind.as_str(), "wt" | "store") { i.files.unwrap_or(0) } else { 0 }))
    }

    /// `8 uncommitted changes · 3 in use · 2 commits not on any remote`: why worktrees stay.
    pub fn kept_summary(&self) -> String {
        let mut by: std::collections::BTreeMap<String, usize> = Default::default();
        for i in self.with("keep").filter(|i| i.kind == "wt") {
            let why = i.reason.split(':').next().unwrap_or(&i.reason).to_string();
            *by.entry(why).or_default() += 1;
        }
        let mut v: Vec<(String, usize)> = by.into_iter().collect();
        v.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
        v.into_iter().map(|(w, n)| format!("{n} {w}")).collect::<Vec<_>>().join(" · ")
    }

    /// What a removing pass did, for the record; None when it removed nothing.
    pub fn pass(&self, why: Why, at: u64) -> Option<Pass> {
        let n = |k: &[&str]| self.with("removed").filter(|i| k.contains(&i.kind.as_str())).count() as u64;
        let (bytes, _) = self.total("removed");
        let p = Pass {
            at,
            why: why.as_str().into(),
            worktrees: n(&["wt"]),
            trimmed: n(&["trim"]),
            caches: n(&["store", "cache"]),
            docker: self.with("removed").any(|i| i.kind == "docker" && i.bytes.unwrap_or(0) > 0),
            bytes,
            used_pct_before: self.before.and_then(|d| d.used_pct()),
            used_pct_after: self.after.and_then(|d| d.used_pct()),
        };
        (p.worktrees + p.trimmed + p.caches > 0 || p.docker).then_some(p)
    }
}

/// The record after a pass at `now` (also after one that failed: the
/// schedule and the rate limit move on either way).
pub fn update(rec: &mut Record, why: Why, now: u64, rep: Option<&Report>) {
    rec.ran_at = now;
    if why == Why::Disk {
        rec.pressure_at = now;
        rec.pressure_freed = rep.map_or(0, |r| r.total("removed").0);
    }
    if let Some(p) = rep.and_then(|r| r.pass(why, now)) {
        rec.last = Some(p);
    }
}

/// Whether a pass is due: `used_pct` is the disk's fill now, `idle` whether
/// the box is quiet, `started` when this agent started (unix seconds).
pub fn decide(now: u64, rec: &Record, used_pct: Option<u32>, idle: bool, started: u64) -> Option<Why> {
    if let Some(p) = used_pct.filter(|p| *p >= PRESSURE_AT_PCT) {
        let little = rec.pressure_at > 0 && rec.pressure_freed < FREED_ENOUGH;
        let wait = if p >= URGENT_AT_PCT { URGENT_EVERY } else if little { PRESSURE_BACKOFF } else { PRESSURE_EVERY };
        if rec.pressure_at == 0 || now.saturating_sub(rec.pressure_at) >= wait {
            return Some(Why::Disk);
        }
    }
    let last = if rec.ran_at > 0 { rec.ran_at } else { started.saturating_sub(DAILY - FIRST_AFTER) };
    let since = now.saturating_sub(last);
    (since >= OVERDUE || (since >= DAILY && idle)).then_some(Why::Schedule)
}

/// Percent used of the fuller of `/` and `work` (when it is another local
/// filesystem), counting space and inodes alike, as `df` rounds it.
pub fn used_pct(work: &Path) -> Option<u32> {
    let mut best = crate::workscan::used_pct(Path::new("/"));
    if let Some(w) = crate::workscan::used_pct(work) {
        best = Some(best.map_or(w, |b| b.max(w)));
    }
    best
}

/// Percent used of the scratch disk's deps filesystem (placed dependencies
/// and build output), when the box has one.
pub fn scratch_pct() -> Option<u32> {
    let deps = Path::new(spec::SCRATCH).join("deps");
    deps.is_dir().then(|| crate::workscan::used_pct(&deps)).flatten()
}

/// The fill a pass is due on: the fuller of /work (and /) and the scratch disk.
pub fn due_fill(work: Option<u32>, scratch: Option<u32>) -> Option<u32> {
    match (work, scratch) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (a, b) => a.or(b),
    }
}

/// The box is quiet: its 1-minute load under a quarter of its CPUs.
fn idle() -> bool {
    let cpus = std::thread::available_parallelism().map_or(1, |n| n.get()) as f64;
    std::fs::read_to_string("/proc/loadavg").ok().and_then(|s| s.split_whitespace().next()?.parse::<f64>().ok()).is_some_and(|l| l < (cpus * 0.25).max(0.5))
}

/// Where the record, the lock and the pass's box-local files live.
#[derive(Clone, Debug)]
pub struct Paths {
    pub record: PathBuf,
    pub lock: PathBuf,
    /// [`Seen`]'s file.
    pub seen: PathBuf,
}

impl Default for Paths {
    fn default() -> Paths {
        // One scan of /work at a time: placement's lock (workscan.rs).
        Paths { record: ptxp_link::cleanup::FILE.into(), lock: crate::workscan::LOCK.into(), seen: SEEN.into() }
    }
}

impl Paths {
    /// Everything in one folder (tests).
    pub fn in_dir(d: &Path) -> Paths {
        Paths { record: d.join("clean.json"), lock: d.join("work.lock"), seen: d.join("seen.tsv") }
    }
}

/// The log of every removal, on /work (saved): time, what, path, branch,
/// commit, KB, why. `ptxp work clean --log` prints it.
pub fn log_path(work: &str) -> PathBuf {
    Path::new(work).join(".pt/clean.log")
}
/// The log is cut here (the older half kept as `clean.log.1`).
const LOG_MAX: u64 = 2 << 20;

/// How a pass runs the script.
#[derive(Clone, Debug, Default)]
pub struct Run<'a> {
    /// In a login shell: where the user and the box set their package
    /// managers' caches and stores (`npm_config_cache`, …), which the agent's
    /// own environment does not have. Tests run without.
    pub login: bool,
    /// Extra variables (tests' hooks).
    pub env: &'a [(&'a str, String)],
    /// Unix seconds the agent started (0: now; [`Seen`] counts from it).
    pub agent_started: u64,
}

impl Run<'static> {
    /// The box's: a login shell, no hooks.
    pub fn box_shell() -> Run<'static> {
        Run { login: true, env: &[], agent_started: 0 }
    }
}

/// Run a script here as this user, at a low CPU and IO priority that is never
/// starved (best effort, lowest level: the idle class would wait forever on a
/// busy disk; pace.sh paces the deletions), from `/` (so its own working
/// directory is in no worktree).
pub fn run_script(script: &str, how: &Run) -> anyhow::Result<Report> {
    let has = |b: &str| ["/usr/bin", "/bin", "/usr/local/bin"].iter().any(|d| Path::new(d).join(b).exists());
    let mut argv: Vec<&str> = Vec::new();
    if has("nice") {
        argv.extend(["nice", "-n", "19"]);
    }
    if cfg!(target_os = "linux") && has("ionice") {
        argv.extend(["ionice", "-c", "2", "-n", "7"]);
    }
    argv.extend(["timeout", "--kill-after=30", "3600"].iter().filter(|_| cfg!(target_os = "linux") && has("timeout")));
    argv.push("bash");
    if how.login {
        argv.push("-l");
    }
    argv.extend(["-c", script]);
    let mut cmd = std::process::Command::new(argv[0]);
    cmd.args(&argv[1..]).current_dir("/").stdin(std::process::Stdio::null());
    for (k, v) in how.env {
        cmd.env(k, v);
    }
    let o = cmd.output()?;
    let rep = Report::parse(&String::from_utf8_lossy(&o.stdout));
    if rep.before.is_none() {
        let e = String::from_utf8_lossy(&o.stderr);
        return Err(CliError::new(format!("the cleanup did not run: {}", e.trim().chars().rev().take(300).collect::<String>().chars().rev().collect::<String>())).into());
    }
    Ok(rep)
}

/// The script as a pass runs it here: its checkouts listed beside the lock
/// (on the box /run/pt; a test's own folder), the processes seen, the state.
fn box_script(mode: Mode, policy: &Policy, paths: &Paths, work: &str, allow: Option<&[String]>, how: &Run) -> String {
    let list = paths.lock.with_file_name("checkouts.tsv");
    let list = crate::workscan::write_list(Path::new(work), &list).ok().map(|_| list);
    let state = paths.lock.parent().map(Path::to_path_buf);
    let started = if how.agent_started > 0 { how.agent_started } else { ptxp_api::root_disk::now_secs() };
    let scratch = Path::new(spec::SCRATCH).is_dir().then_some(spec::SCRATCH);
    let env = Env { checkouts: list.as_deref(), seen: Some(&paths.seen), agent_started: started, state: state.as_deref(), scratch: scratch.or(Some("/nonexistent-scratch")) };
    script_with(mode, policy, work, allow, &env)
}

/// One pass now with `policy`: the lock (None when another pass holds it),
/// the script, the record (`paths.record`) and, with `metrics`, one
/// `box.clean` event.
pub fn pass(why: Why, policy: &Policy, paths: &Paths, work: &str, metrics: bool, how: &Run) -> anyhow::Result<Option<(Report, Record)>> {
    let Some(lock) = crate::workscan::try_lock(&paths.lock)? else { return Ok(None) };
    let t0 = Instant::now();
    let r = run_script(&box_script(Mode::Apply, policy, paths, work, None, how), how);
    // What the git safety net kept, after its 30 days (gitnet.rs, recover.rs).
    let rec_root = std::env::var_os("PTXP_RECOVER_DIR").map(PathBuf::from).unwrap_or_else(|| Path::new(work).join(".recovered"));
    let pruned = crate::recover::prune(&rec_root, crate::gitnet::KEEP_DAYS, ptxp_metrics::time::now_ms(), Path::new("git"));
    rotate_log(&log_path(work));
    let now = ptxp_api::root_disk::now_secs();
    let mut rec = Record::read(&paths.record).unwrap_or_default();
    update(&mut rec, why, now, r.as_ref().ok());
    let _ = ptxp_api::config::write_atomic(&paths.record, &serde_json::to_vec(&rec)?, 0o644);
    if metrics {
        let mut ev = ptxp_metrics::Event::new("box.clean", t0.elapsed().as_millis() as u64, r.is_ok()).attr("why", why.as_str()).attr("recovered_pruned", pruned.saves as u64);
        if let Ok(rep) = &r {
            let (bytes, files) = rep.total("removed");
            let n = |k: &str| rep.with("removed").filter(|i| i.kind == k).count() as u64;
            ev = ev
                .bytes(bytes)
                .attr("files", files)
                .attr("worktrees", n("wt"))
                .attr("trimmed", n("trim"))
                .attr("caches", n("cache") + n("store"))
                .attr("failed", rep.with("failed").count() as u64);
            if let Some(p) = rep.before.and_then(|d| d.used_pct()) {
                ev = ev.attr("used_pct_before", p);
            }
            if let Some(p) = rep.after.and_then(|d| d.used_pct()) {
                ev = ev.attr("used_pct_after", p);
            }
        }
        ptxp_metrics::record(ev);
    }
    drop(lock);
    Ok(Some((r?, rec)))
}

/// The removal log past [`LOG_MAX`]: the older part kept once, as `.1`.
fn rotate_log(p: &Path) {
    if std::fs::metadata(p).is_ok_and(|m| m.len() > LOG_MAX) {
        let _ = std::fs::rename(p, p.with_extension("log.1"));
    }
}

/// After a pass that could not run at all (no record was written, so
/// [`decide`] would ask again on the next tick), the agent waits this long.
const FAILED_WAIT: u64 = 10 * 60;
/// [`Seen`] is written this often (and before every pass).
const SEEN_WRITE_EVERY: u64 = 5 * 60;

/// The agent's loop: where processes are, every tick; a pass whenever
/// [`decide`] says one is due; a notification on this computer when a pass
/// under pressure freed space.
pub async fn keep_clean() {
    let started = ptxp_api::root_disk::now_secs();
    let paths = Paths::default();
    let mut tick = tokio::time::interval(TICK);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut failed_at = 0u64;
    let mut seen = Seen::default();
    let mut seen_written = 0u64;
    loop {
        tick.tick().await;
        let now = ptxp_api::root_disk::now_secs();
        seen.sample(Path::new("/proc"), spec::WORK, now);
        if now.saturating_sub(seen_written) >= SEEN_WRITE_EVERY {
            seen.prune(now);
            seen.write(&paths.seen);
            seen_written = now;
        }
        if failed_at > 0 && now.saturating_sub(failed_at) < FAILED_WAIT {
            continue;
        }
        let rec = Record::read(&paths.record).unwrap_or_default();
        let used = used_pct(Path::new(spec::WORK));
        // A filling scratch disk starts a pass too (its own tiers are the script's).
        let fill = due_fill(used, scratch_pct());
        let Some(why) = decide(now, &rec, fill, idle(), started) else { continue };
        seen.write(&paths.seen);
        seen_written = now;
        let tier = Tier::of(used);
        let p = paths.clone();
        let how = Run { agent_started: started, ..Run::box_shell() };
        let r = tokio::time::timeout(PASS_MAX + Duration::from_secs(60), tokio::task::spawn_blocking(move || pass(why, &tier.policy(), &p, spec::WORK, true, &how))).await;
        failed_at = 0;
        let msg = match r {
            Ok(Ok(Ok(Some((rep, _))))) => {
                if let Some(n) = notice(why, &rep) {
                    let _ = tokio::time::timeout(Duration::from_secs(15), ptxp_link::local::notify(&n, None)).await;
                }
                summary(&rep)
            }
            Ok(Ok(Ok(None))) => "a placement scan is running; next tick".into(),
            Ok(Ok(Err(e))) => {
                failed_at = now;
                format!("failed: {e:#} (next try in {} min)", FAILED_WAIT / 60)
            }
            Ok(Err(e)) => {
                failed_at = now;
                format!("failed: {e} (next try in {} min)", FAILED_WAIT / 60)
            }
            Err(_) => "did not finish within the hour".into(),
        };
        eprintln!("cleanup ({}, {:?}, disk {}% used): {msg}", why.as_str(), tier, used.unwrap_or(0));
    }
}

/// What this computer is told after a pass the disk's fill started that
/// freed something: one notification, nothing to do.
pub fn notice(why: Why, rep: &Report) -> Option<String> {
    if why != Why::Disk {
        return None;
    }
    let p = rep.pass(why, 0).filter(|p| p.bytes > 0)?;
    let mut l = p.line(0);
    if let Some(i) = l.rfind(", just now") {
        l.truncate(i);
    }
    let pct = match (p.used_pct_before, p.used_pct_after) {
        (Some(a), Some(b)) => format!(" (/work {a}% → {b}%)"),
        _ => String::new(),
    };
    Some(format!("Your computer's disk was filling: {l}{pct}. Nothing unsaved was touched; every removal is in /work/.pt/clean.log."))
}

/// `cleaned 3 finished worktrees, 2.1 GB (84% → 61% used)` or why nothing went.
pub fn summary(rep: &Report) -> String {
    let pct = match (rep.before.and_then(|d| d.used_pct()), rep.after.and_then(|d| d.used_pct())) {
        (Some(a), Some(b)) => format!(" ({a}% → {b}% used)"),
        _ => String::new(),
    };
    let failed = rep.with("failed").count();
    let failed = if failed > 0 { format!("; {failed} could not be removed") } else { String::new() };
    match rep.pass(Why::Asked, 0) {
        Some(p) => {
            let mut l = p.line(0);
            // The line ends with "just now" (at = now): not wanted here.
            if let Some(i) = l.rfind(", just now") {
                l.truncate(i);
            }
            format!("{l}{pct}{failed}")
        }
        None => {
            let kept = rep.kept_summary();
            format!("nothing safe to remove{pct}{}{failed}", if kept.is_empty() { String::new() } else { format!("; worktrees kept: {kept}") })
        }
    }
}

/// `ptxp cleanup` (hidden; on a box; `ptxp doctor --fix`): one pass now with
/// at least the disk-is-filling rules, or the plan with --dry-run.
pub async fn run(g: &crate::cli::Global, a: crate::cli::CleanupArgs) -> anyhow::Result<i32> {
    let tier = Tier::of(used_pct(Path::new(spec::WORK))).max(Tier::Pressure);
    clean(g, a.dry_run, tier, if a.disk { Why::Disk } else { Why::Asked }).await
}

/// `ptxp work clean [--plan]` (on a box): what the next automatic pass would
/// do, with the rules of how full the disk is now; or that pass now.
pub async fn work_clean(g: &crate::cli::Global, plan: bool, log: bool) -> anyhow::Result<i32> {
    if log {
        let p = log_path(spec::WORK);
        let text = std::fs::read_to_string(&p).unwrap_or_default();
        if text.is_empty() {
            out(&format!("nothing removed yet ({})\n", p.display()))?;
        } else {
            out(&text)?;
        }
        return Ok(0);
    }
    let tier = Tier::of(used_pct(Path::new(spec::WORK)));
    clean(g, plan, tier, Why::Asked).await
}

async fn clean(g: &crate::cli::Global, plan: bool, tier: Tier, why: Why) -> anyhow::Result<i32> {
    if !crate::autopilot::on_box() {
        return Err(CliError::new("the cleanup runs on your computer on Platinum, by itself").hint("there: ptxp work clean --plan; from here: ptxp doctor <box> --fix").code(2).into());
    }
    let policy = tier.policy();
    if plan {
        let rep = tokio::task::spawn_blocking(move || -> anyhow::Result<Report> {
            let _lock = crate::placement::wait_for_lock()?;
            let paths = Paths::default();
            run_script(&box_script(Mode::Plan, &policy, &paths, spec::WORK, Some(&[]), &Run::box_shell()), &Run::box_shell())
        })
        .await??;
        if g.output == Output::Json {
            json(&json!({ "plan": true, "tier": format!("{tier:?}").to_lowercase(), "items": rep }))?;
        } else {
            let go: Vec<&Item> = rep.with("remove").collect();
            if !go.is_empty() {
                out(&table(&go))?;
            }
            let (bytes, _) = rep.total("remove");
            let used = rep.before.and_then(|d| d.used_pct()).map(|p| format!("/work {p}% used, ")).unwrap_or_default();
            ptxp_ui::note(&format!("{used}{} rules: would free about {}; worktrees kept: {}", format!("{tier:?}").to_lowercase(), ptxp_ui::fmt_bytes(bytes), rep.kept_summary()));
        }
        return Ok(0);
    }
    let r = tokio::task::spawn_blocking(move || -> anyhow::Result<Option<(Report, Record)>> {
        // Wait for a running scan, then take the lock for the pass.
        drop(crate::placement::wait_for_lock()?);
        pass(why, &policy, &Paths::default(), spec::WORK, true, &Run::box_shell())
    })
    .await??;
    let Some((rep, _)) = r else {
        return Err(CliError::new("a scan of /work started meanwhile; try again in a minute").into());
    };
    if g.output == Output::Json {
        json(&json!({ "done": rep, "summary": summary(&rep) }))?;
    } else {
        out(&format!("{}\n", summary(&rep)))?;
    }
    Ok(if rep.with("failed").next().is_none() { 0 } else { 1 })
}

/// `~/x` and `/work/x` as short paths.
fn short_path(p: &str) -> String {
    if let Some(r) = p.strip_prefix(spec::WORK).and_then(|r| r.strip_prefix('/')) {
        return r.to_string();
    }
    let home = ptxp_api::paths::home();
    match p.strip_prefix(&*home.to_string_lossy()).and_then(|r| r.strip_prefix('/')) {
        Some(r) if home != Path::new("/") => format!("~/{r}"),
        _ => p.to_string(),
    }
}

fn table(items: &[&Item]) -> String {
    let mut t = Table::new(["what", "path", "size", "why"]);
    for i in items {
        let what = match i.kind.as_str() {
            "wt" => "worktree",
            "trim" => "build output",
            "store" => "pnpm store",
            k => k,
        };
        t.row([what.to_string(), short_path(&i.path), i.bytes.map(ptxp_ui::fmt_bytes).unwrap_or_default(), i.reason.clone()]);
    }
    let mut s = t.render(&crate::commands::out_caps());
    if !s.ends_with('\n') {
        s.push('\n');
    }
    s
}

/// The record for `box_name` as `ptxp status` reads it: this box's own on
/// the box, else what its link daemon last heard (only while it runs).
pub fn record_for(box_name: &str) -> Option<Record> {
    let here = std::env::var("PT_BOX").ok().filter(|s| !s.is_empty()).or_else(|| std::fs::read_to_string(spec::BOX_NAME_FILE).ok().map(|s| s.trim().to_string()));
    if crate::autopilot::on_box() && here.as_deref() == Some(box_name) {
        return Record::read(Path::new(ptxp_link::cleanup::FILE));
    }
    ptxp_link::daemon::running(box_name).then(|| Record::read(&ptxp_api::paths::link_clean(box_name))).flatten()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    const H: u64 = 3600;

    #[test]
    fn the_script_parses() {
        for (mode, allow) in [(Mode::Apply, Some(&["/work/a b".to_string(), "it's".to_string()][..])), (Mode::Apply, None), (Mode::Plan, Some(&[][..]))] {
            let s = script(mode, &Tier::Urgent.policy(), "/work", allow);
            let o = Command::new("bash").arg("-n").arg("-c").arg(&s).output().unwrap();
            assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        }
        assert!(script(Mode::Apply, &Tier::Normal.policy(), "/work", None).contains("\nALLOW_ALL=1\n"));
        assert!(script(Mode::Apply, &Tier::Normal.policy(), "/work", Some(&[])).contains("\nALLOW_ALL=0\n"));
        assert!(SCRIPT.lines().next().unwrap().contains("ptxp-cleanup-pass"), "the marker that keeps the pass from seeing itself as a process in a worktree");
    }

    #[test]
    fn cleaning_starts_below_where_the_disk_grows() {
        const { assert!(PRESSURE_AT_PCT < AUTOGROW_AT_PCT && AUTOGROW_AT_PCT < URGENT_AT_PCT && CACHE_TARGET_PCT < PRESSURE_AT_PCT) };
        // The control plane's number, read from its source: a change there must change this.
        let ts = std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../apps/api/src/diskGrow.ts")).unwrap();
        assert!(ts.lines().any(|l| l.trim_start().trim_start_matches("export ") == format!("const AUTOGROW_AT_PCT = {AUTOGROW_AT_PCT};")), "apps/api/src/diskGrow.ts AUTOGROW_AT_PCT moved");
    }

    #[test]
    fn a_pass_is_due_on_a_full_disk_or_once_a_day_when_idle() {
        let t0 = 1_000_000;
        let none = Record::default();
        // Fresh agent: nothing for the first hour, then the daily pass when idle.
        assert_eq!(decide(t0, &none, Some(40), true, t0), None);
        assert_eq!(decide(t0 + FIRST_AFTER, &none, Some(40), true, t0), Some(Why::Schedule));
        assert_eq!(decide(t0 + FIRST_AFTER, &none, Some(40), false, t0), None, "busy: it waits");
        assert_eq!(decide(t0 + FIRST_AFTER + 12 * H, &none, Some(40), false, t0), Some(Why::Schedule), "36 h without one: it runs anyway (niced)");
        // A pass ran: the next is a day later.
        let ran = Record { ran_at: t0, ..Default::default() };
        assert_eq!(decide(t0 + 23 * H, &ran, Some(40), true, t0), None);
        assert_eq!(decide(t0 + DAILY, &ran, Some(40), true, t0), Some(Why::Schedule));
        // The disk passes the threshold: at once, then at most every 30 min.
        assert_eq!(decide(t0 + 60, &ran, Some(PRESSURE_AT_PCT), false, t0), Some(Why::Disk));
        assert_eq!(decide(t0 + 60, &ran, Some(PRESSURE_AT_PCT - 1), false, t0), None);
        let freed = Record { ran_at: t0, pressure_at: t0, pressure_freed: 5 << 30, ..Default::default() };
        assert_eq!(decide(t0 + 29 * 60, &freed, Some(87), false, t0), None);
        assert_eq!(decide(t0 + 30 * 60, &freed, Some(87), false, t0), Some(Why::Disk));
        // One that freed little backs off to 3 h, unless the disk is nearly full.
        let little = Record { pressure_freed: 10 << 20, ..freed.clone() };
        assert_eq!(decide(t0 + 2 * H, &little, Some(90), false, t0), None);
        assert_eq!(decide(t0 + 3 * H, &little, Some(90), false, t0), Some(Why::Disk));
        assert_eq!(decide(t0 + 4 * 60, &little, Some(URGENT_AT_PCT), false, t0), None);
        assert_eq!(decide(t0 + 5 * 60, &little, Some(URGENT_AT_PCT), false, t0), Some(Why::Disk), "nearly full: 5 min, however little the last freed");
        assert_eq!(decide(t0 + 5 * 60, &freed, Some(99), false, t0), Some(Why::Disk), "filled again right after a big pass (live, 2026-10-27; main2 2026-12-03)");
        assert_eq!(decide(t0 + 5 * 60, &freed, Some(94), false, t0), None);
        assert_eq!(decide(t0 + 60, &ran, None, false, t0), None, "no disk reading: no pressure pass");
    }

    #[test]
    fn the_record_moves_on_even_when_a_pass_fails() {
        let mut r = Record::default();
        update(&mut r, Why::Disk, 50, None);
        assert_eq!((r.ran_at, r.pressure_at, r.pressure_freed, r.last.is_none()), (50, 50, 0, true));
        let rep = Report::parse("df\tbefore\t/\t800\t200\t9\nwt\tremoved\t/w/a\t2048\t10\tclean\ncache\tremoved\t/c\t1024\t\tnpm download cache\ndf\tafter\t/\t500\t500\t5\n");
        update(&mut r, Why::Schedule, 60, Some(&rep));
        assert_eq!((r.ran_at, r.pressure_at), (60, 50), "only a disk pass moves the rate limit");
        let p = r.last.clone().unwrap();
        assert_eq!((p.worktrees, p.caches, p.bytes, p.used_pct_before, p.used_pct_after), (1, 1, 3 * 1024 * 1024, Some(80), Some(50)));
        update(&mut r, Why::Schedule, 70, Some(&Report::parse("df\tbefore\t/\t1\t1\t1\n")));
        assert_eq!(r.last.unwrap().at, 60, "a pass that removed nothing keeps the last line");
    }

    #[test]
    fn a_report_reads_its_lines() {
        let r = Report::parse(
            "df\tbefore\t/\t100\t50\t7\nwt\tremove\t/w/a\t10\t3\tclean, HEAD on origin/main\nwt\tkeep\t/w/b\t\t\tuncommitted changes\n\
             wt\tkeep\t/w/c\t\t\tin use: a process runs in it\nwt\tkeep\t/w/d\t\t\tuncommitted changes\ndocker\tremove\tdangling images\t\t4\tx\n\
             docker\tremoved\tbuild cache\t2000\t\treclaimed 2.048MB\nnoise\n",
        );
        assert_eq!(r.before, Some(Df { used_bytes: 102_400, free_bytes: 51_200, inodes_used: 7 }));
        assert_eq!(r.before.unwrap().used_pct(), Some(67));
        assert_eq!(r.total("remove"), (10_240, 3), "docker's count is not files");
        assert_eq!(r.total("removed"), (2_048_000, 0), "docker's bytes count");
        assert_eq!(r.kept_summary(), "2 uncommitted changes · 1 in use");
        assert_eq!(r.items[4].files, Some(4));
        assert!(r.pass(Why::Disk, 1).unwrap().docker);
    }

    #[test]
    fn the_summary_says_what_went_or_why_nothing_did() {
        let r = Report::parse("df\tbefore\t/\t84\t16\t1\nwt\tremoved\t/w/a\t2000000\t9\tclean\nwt\tremoved\t/w/b\t100000\t9\tclean\nwt\tkeep\t/w/c\t\t\tuncommitted changes\ndf\tafter\t/\t61\t39\t1\n");
        assert_eq!(summary(&r), "cleaned 2 finished worktrees, 2.2 GB (84% → 61% used)");
        let r = Report::parse("df\tbefore\t/\t84\t16\t1\nwt\tkeep\t/w/c\t\t\tuncommitted changes\ndf\tafter\t/\t84\t16\t1\n");
        assert_eq!(summary(&r), "nothing safe to remove (84% → 84% used); worktrees kept: 1 uncommitted changes");
    }

    #[test]
    fn an_install_holds_the_caches_and_a_dev_server_does_not() {
        let f = SCRIPT.find("pm_install() {").unwrap();
        let body = &SCRIPT[f..f + SCRIPT[f..].find("\n}\n").unwrap() + 3];
        let busy = |cmd: &str| Command::new("bash").arg("-c").arg(format!("{body}\nprintf '%s\\n' \"$1\" | pm_install")).arg("-").arg(cmd).status().unwrap().success();
        for c in ["/usr/bin/node /usr/lib/node_modules/npm/bin/npm-cli.js install", "pnpm i", "yarn", "bun add zod", "/home/dev/.bun/bin/bunx vite", "python3 -m pip install x", "uv sync", "go test ./..."] {
            assert!(busy(c), "{c}");
        }
        for c in ["bun run dev", "npm start", "yarn dev", "node server.js", "gopls", "pnpm", "vim package.json"] {
            assert!(!busy(c), "{c}");
        }
    }

    #[test]
    fn short_paths_assume_no_layout() {
        assert_eq!(short_path("/work/Projects/acme/app/.claude/worktrees/x"), "Projects/acme/app/.claude/worktrees/x");
        assert_eq!(short_path("/work/app"), "app");
        assert_eq!(short_path("/opt/pt/pnpm/store"), "/opt/pt/pnpm/store");
    }

    #[test]
    fn the_lock_lets_one_pass_run() {
        let d = tempfile::tempdir().unwrap();
        let paths = Paths::in_dir(d.path());
        // Placement's scan holds it (the same lock).
        let held = crate::workscan::try_lock(&paths.lock).unwrap().unwrap();
        assert!(pass(Why::Asked, &Tier::Normal.policy(), &paths, d.path().to_str().unwrap(), false, &Run::default()).unwrap().is_none());
        assert!(!paths.record.exists(), "a pass that did not run records nothing");
        drop(held);
    }

    #[test]
    fn the_rules_tighten_as_the_disk_fills() {
        assert_eq!((Tier::of(None), Tier::of(Some(84)), Tier::of(Some(85)), Tier::of(Some(94)), Tier::of(Some(95))), (Tier::Normal, Tier::Normal, Tier::Pressure, Tier::Pressure, Tier::Urgent));
        let (n, p, u) = (Tier::Normal.policy(), Tier::Pressure.policy(), Tier::Urgent.policy());
        assert_eq!((n.age_min, n.trim_min, n.noproc_min, n.caches_at), (7 * DAY_MIN, 3 * DAY_MIN, 0, 0), "a week for finished worktrees, 3 days for build output, caches alone");
        assert_eq!((p.age_min, p.trim_min, p.noproc_min, p.caches_at), (DAY_MIN, DAY_MIN, 0, PRESSURE_AT_PCT));
        assert_eq!((u.noproc_min, u.trim_main), (60, true), "nearly full: no process for an hour is enough, main checkouts too");
        assert!(!n.trim_main && !p.trim_main);
    }

    #[test]
    fn seen_records_where_this_users_processes_are_never_its_own_scans() {
        let d = tempfile::tempdir().unwrap();
        let proc_root = d.path().join("proc");
        let mk = |pid: &str, cwd: &str, cmd: &[&str]| {
            let p = proc_root.join(pid);
            std::fs::create_dir_all(&p).unwrap();
            std::os::unix::fs::symlink(cwd, p.join("cwd")).unwrap();
            std::fs::write(p.join("cmdline"), cmd.join("\0")).unwrap();
        };
        mk("10", "/work/a/wt1/src", &["node", "/work/a/wt2/node_modules/.bin/next", "dev"]);
        mk("11", "/home/dev", &["cargo", "--manifest-path=/work/b/Cargo.toml"]);
        mk("12", "/", &["bash", "-c", "# ptxp-cleanup-pass: …", "/work/a/wt3"]);
        mk("13", "/workshop", &["vim", "/workx/y"]);
        std::fs::create_dir_all(proc_root.join("self")).unwrap();
        let mut s = Seen::default();
        s.sample(&proc_root, "/work", 1_000);
        let text = s.render();
        assert!(text.contains("/work/a/wt1/src\t1000\n") && text.contains("/work/a/wt2/node_modules/.bin/next\t1000\n") && text.contains("/work/b/Cargo.toml\t1000\n"), "{text}");
        assert!(!text.contains("wt3"), "the cleanup's own command line names what it may remove: {text}");
        assert!(!text.contains("workshop") && !text.contains("workx"), "only under /work/: {text}");
        s.sample(&proc_root, "/work", 2_000);
        s.prune(1_000 + 8 * 24 * 3600 + 1);
        assert!(s.render().contains("\t2000\n"));
        s.prune(2_000 + 8 * 24 * 3600);
        assert_eq!(s.render(), "", "forgotten after 8 days");
    }

    #[test]
    fn a_notice_only_after_a_pressure_pass_that_freed_something() {
        let rep = Report::parse("df\tbefore\t/work\t99\t1\t1\nwt\tremoved\t/w/a\t2000000\t\tclean\ntrim\tremoved\t/w/b\t3000000\t2\tnode_modules, .next: idle\ndf\tafter\t/work\t80\t20\t1\n");
        let n = notice(Why::Disk, &rep).unwrap();
        assert!(n.contains("cleaned 1 finished worktree and build output of 1 idle worktree, 5.1 GB (/work 99% → 80%).") && n.contains("/work/.pt/clean.log"), "{n}");
        assert_eq!(notice(Why::Schedule, &rep), None, "the daily pass says nothing");
        assert_eq!(notice(Why::Disk, &Report::parse("df\tbefore\t/work\t99\t1\t1\nwt\tkeep\t/w/a\t\t\tuncommitted changes\n")), None);
    }

    // ── the script against fixture repositories ──────────────────────────────

    fn git(dir: &Path, args: &[&str]) -> String {
        let o = Command::new("git")
            .args(["-c", "user.email=t@t", "-c", "user.name=t", "-c", "init.defaultBranch=main", "-c", "protocol.file.allow=always"])
            .args(args)
            .current_dir(dir)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .unwrap();
        assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).trim().to_string()
    }

    struct Fx {
        _d: tempfile::TempDir,
        root: PathBuf,
        work: PathBuf,
        repo: PathBuf,
    }

    /// A repository under /work (at no particular depth) with an origin, and
    /// worktrees in every state, made the ways different agents make them.
    fn fixture() -> Fx {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().canonicalize().unwrap();
        let work = root.join("work");
        let origin = root.join("origin.git");
        let repo = work.join("src/github.com/acme/app");
        std::fs::create_dir_all(&repo).unwrap();
        git(&root, &["init", "-q", "--bare", origin.to_str().unwrap()]);
        git(&repo, &["init", "-q"]);
        std::fs::write(repo.join(".gitignore"), "node_modules/\ntarget/\n.env*\n").unwrap();
        std::fs::write(repo.join("a.txt"), "a").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-qm", "one"]);
        git(&repo, &["remote", "add", "origin", origin.to_str().unwrap()]);
        git(&repo, &["push", "-q", "origin", "main"]);
        let wts = repo.join(".claude/worktrees");
        let add_at = |p: PathBuf, name: &str| {
            git(&repo, &["worktree", "add", "-q", "-b", name, p.to_str().unwrap(), "main"]);
            p
        };
        let add = |name: &str| add_at(wts.join(name), name);
        // done: clean, on origin, with build output.
        let done = add("done");
        std::fs::create_dir_all(done.join("node_modules/x")).unwrap();
        std::fs::write(done.join("node_modules/x/i.js"), "1").unwrap();
        std::fs::create_dir_all(done.join("target/debug")).unwrap();
        // Another agent's folder (Codex-style, detached) and a workspace
        // manager's, outside the repository: found through git.
        let codex = work.join(".codex/worktrees/1a2b/app");
        std::fs::create_dir_all(codex.parent().unwrap()).unwrap();
        git(&repo, &["worktree", "add", "-q", "--detach", codex.to_str().unwrap(), "main"]);
        add_at(work.join("conductor/workspaces/app/lima"), "lima");
        // dirty: an edit.
        std::fs::write(add("dirty").join("a.txt"), "changed").unwrap();
        // untracked: a new file.
        std::fs::write(add("untracked").join("new.txt"), "n").unwrap();
        // env: an ignored file worth keeping.
        std::fs::write(add("env").join(".env.local"), "K=v").unwrap();
        // copied: an ignored env file that is the main worktree's, byte for byte.
        std::fs::write(repo.join(".env.keys"), "K=1").unwrap();
        std::fs::write(add("copied").join(".env.keys"), "K=1").unwrap();
        // linked: an env file linked to a secrets folder: only the link goes.
        std::fs::create_dir_all(root.join("secrets")).unwrap();
        std::fs::write(root.join("secrets/linked.env"), "K=3").unwrap();
        std::os::unix::fs::symlink(root.join("secrets/linked.env"), add("linked").join(".env.keys")).unwrap();
        // drifted: the same file, changed: its own data.
        std::fs::write(add("drifted").join(".env.keys"), "K=2").unwrap();
        // ahead: a commit no remote has.
        let ahead = add("ahead");
        std::fs::write(ahead.join("b.txt"), "b").unwrap();
        git(&ahead, &["add", "."]);
        git(&ahead, &["commit", "-qm", "local only"]);
        // busy: a process runs in it (PTXP_CLEAN_CWDS).
        add("busy");
        // locked.
        let locked = add("locked");
        git(&repo, &["worktree", "lock", locked.to_str().unwrap()]);
        // A sibling worktree a person made: not in an agent's folder.
        add_at(work.join("src/github.com/acme/app-mine"), "mine");
        // A backup ptxp made of /work, with a worktree of the repository in it.
        add_at(work.join(".ptxp-old-1/app-wt"), "backup");
        // An old store nothing uses; the configured store.
        std::fs::create_dir_all(root.join("opt-store/v3/files")).unwrap();
        std::fs::write(root.join("opt-store/v3/files/f"), "f").unwrap();
        std::fs::create_dir_all(work.join(".cache/pnpm-store/v3")).unwrap();
        Fx { _d: d, root, work, repo }
    }

    /// The script on the fixture, with every hook: never this computer's
    /// sudo, Docker, package managers or home.
    fn run_in(fx: &Fx, mode: Mode, p: &Policy, allow: Option<&[String]>, extra: &[(&str, String)]) -> Report {
        run_at(fx, mode, p, allow, extra, 1)
    }

    /// [`run_in`] with the agent started at `started` (unix seconds).
    fn run_at(fx: &Fx, mode: Mode, p: &Policy, allow: Option<&[String]>, extra: &[(&str, String)], started: u64) -> Report {
        let list = fx.root.join("checkouts.tsv");
        crate::workscan::write_list(&fx.work, &list).unwrap();
        let (seen, state, scr) = (fx.root.join("seen.tsv"), fx.root.join("state"), fx.root.join("scratch"));
        std::fs::create_dir_all(&state).unwrap();
        let env = Env { checkouts: Some(&list), seen: Some(&seen), agent_started: started, state: Some(&state), scratch: scr.to_str() };
        let mut s = script_with(mode, p, fx.work.to_str().unwrap(), allow, &env);
        // The fixture's stores instead of the box's.
        let stores = s.lines().find(|l| l.starts_with("STORES=")).unwrap().to_string();
        s = s.replacen(&stores, &format!("STORES={}", exec::sh_quote(&format!("{} {}/.cache/pnpm-store", fx.root.join("opt-store").display(), fx.work.display()))), 1);
        let mut env: Vec<(&str, String)> = vec![
            ("PTXP_CLEAN_STORE", fx.work.join(".cache/pnpm-store").display().to_string()),
            ("PTXP_CLEAN_CWDS", fx.repo.join(".claude/worktrees/busy/sub").display().to_string()),
            ("PTXP_CLEAN_SHARED", "0".into()),
            ("PTXP_CLEAN_NO_SUDO", "1".into()),
            ("PTXP_CLEAN_NO_DOCKER", "1".into()),
            ("PTXP_CLEAN_LOCAL_FS", "1".into()),
            ("PTXP_CLEAN_CACHE_DIRS", String::new()),
            ("PTXP_CLEAN_PM_BUSY", "0".into()),
            ("HOME", fx.root.join("home").display().to_string()),
            ("XDG_DATA_HOME", fx.root.join("home/.local/share").display().to_string()),
            ("GIT_CONFIG_GLOBAL", "/dev/null".into()),
            ("GIT_CONFIG_NOSYSTEM", "1".into()),
        ];
        for (k, v) in extra {
            env.retain(|(e, _)| e != k);
            env.push((k, v.clone()));
        }
        run_script(&s, &Run { login: false, env: &env, agent_started: started }).unwrap()
    }

    fn why(r: &Report, name: &str) -> (String, String) {
        let i = r.items.iter().find(|i| i.kind == "wt" && i.path.ends_with(name)).unwrap_or_else(|| panic!("{name} not in {r:#?}"));
        (i.action.clone(), i.reason.clone())
    }

    fn now() -> Policy {
        Policy { age_min: 0, trim_min: 0, noproc_min: 0, trim_main: false, caches_at: 0, docker_all: false }
    }

    #[test]
    fn only_finished_worktrees_and_an_unused_store_go() {
        let fx = fixture();
        let plan = run_in(&fx, Mode::Plan, &now(), Some(&[]), &[]);
        assert_eq!(why(&plan, "/done").0, "remove", "{plan:#?}");
        assert!(why(&plan, "/done").1.starts_with("clean, HEAD on origin/"));
        assert_eq!(why(&plan, "/1a2b/app").0, "remove", "a detached worktree in another agent's folder");
        assert_eq!(why(&plan, "/workspaces/app/lima").0, "remove", "a workspace manager's");
        assert_eq!(why(&plan, "/app-mine").0, "remove", "a person's clean, pushed worktree goes too, after a longer wait");
        assert_eq!(why(&plan, "/dirty"), ("keep".into(), "uncommitted changes".into()));
        assert_eq!(why(&plan, "/untracked"), ("keep".into(), "uncommitted changes".into()));
        assert_eq!(why(&plan, "/env"), ("keep".into(), "ignored file worth keeping: .env.local".into()));
        assert_eq!(why(&plan, "/copied").0, "remove", "a copy of the main worktree's env file is no data of its own");
        assert_eq!(why(&plan, "/linked").0, "remove", "a link out of the worktree is not its data");
        assert_eq!(why(&plan, "/drifted"), ("keep".into(), "ignored file worth keeping: .env.keys".into()));
        assert_eq!(why(&plan, "/ahead"), ("keep".into(), "commits not on any remote".into()));
        assert_eq!(why(&plan, "/busy"), ("keep".into(), "in use: a process runs in it".into()));
        assert_eq!(why(&plan, "/locked"), ("keep".into(), "locked".into()));
        assert!(!plan.items.iter().any(|i| i.path.ends_with("/acme/app")), "the main worktree is never an item");
        assert_eq!(why(&plan, "/.ptxp-old-1/app-wt"), ("keep".into(), "in a backup ptxp made of /work".into()));
        let store = |r: &Report, a: &str| r.items.iter().filter(|i| i.kind == "store" && i.action == a).map(|i| i.path.clone()).collect::<Vec<_>>();
        assert!(store(&plan, "remove").iter().any(|p| p.ends_with("/opt-store")), "{plan:#?}");
        assert!(!store(&plan, "remove").iter().any(|p| p.ends_with("/.cache/pnpm-store")), "the configured store stays");
        assert!(plan.before.is_some() && plan.after.is_some());

        // The daily rules wait a week for every linked worktree, an agent's or a person's.
        let daily = run_in(&fx, Mode::Plan, &Tier::Normal.policy(), Some(&[]), &[]);
        assert_eq!(why(&daily, "/done").1, "touched in the last 7 days");
        assert_eq!(why(&daily, "/app-mine").1, "touched in the last 7 days");
        let disk = run_in(&fx, Mode::Plan, &Tier::Pressure.policy(), Some(&[]), &[]);
        assert_eq!(why(&disk, "/done").1, "touched in the last day");

        // Apply removes only what was allowed, and re-checks it: `done`
        // gained an edit after the plan, so it stays.
        let allow: Vec<String> = plan.with("remove").map(|i| i.path.clone()).collect();
        let done = fx.repo.join(".claude/worktrees/done");
        std::fs::write(done.join("a.txt"), "late edit").unwrap();
        let r = run_in(&fx, Mode::Apply, &now(), Some(&allow), &[]);
        assert!(done.join("a.txt").exists(), "an edit made after the plan is kept");
        assert_eq!(why(&r, "/done"), ("keep".into(), "uncommitted changes".into()));
        assert_eq!(why(&r, "/linked").0, "removed");
        assert_eq!(why(&r, "/1a2b/app").0, "removed");
        assert!(!fx.root.join("opt-store").exists(), "the unused store is gone");
        assert!(fx.work.join(".cache/pnpm-store").exists());
        // Revert the edit: the automatic pass (no plan) takes it, its branch stays.
        git(&done, &["checkout", "--", "a.txt"]);
        let r = run_in(&fx, Mode::Apply, &now(), None, &[]);
        assert_eq!(why(&r, "/done").0, "removed");
        assert!(!done.exists());
        assert_eq!(git(&fx.repo, &["branch", "--list", "done"]), "done", "the branch is kept");
        assert_eq!(std::fs::read_to_string(fx.root.join("secrets/linked.env")).unwrap(), "K=3", "a link's target stays");
        for keep in ["dirty", "untracked", "env", "drifted", "ahead", "busy", "locked"] {
            assert!(fx.repo.join(".claude/worktrees").join(keep).exists(), "{keep} kept");
        }
        assert!(fx.work.join(".ptxp-old-1/app-wt/a.txt").exists());
        assert!(fx.repo.join("a.txt").exists(), "the main worktree is untouched");
    }

    #[test]
    fn a_store_a_node_modules_was_installed_from_stays() {
        let fx = fixture();
        std::fs::create_dir_all(fx.repo.join("node_modules")).unwrap();
        std::fs::write(fx.repo.join("node_modules/.modules.yaml"), format!("hoistPattern: []\nstoreDir: {}/v3\n", fx.root.join("opt-store").display())).unwrap();
        let plan = run_in(&fx, Mode::Plan, &now(), Some(&[]), &[]);
        let s = plan.items.iter().find(|i| i.kind == "store" && i.path.ends_with("/opt-store")).unwrap();
        assert_eq!(s.action, "keep");
        assert!(s.reason.starts_with("used by ") && s.reason.ends_with("/acme/app/node_modules"), "{}", s.reason);
    }

    #[test]
    fn shared_filesystems_keep_every_worktree() {
        let fx = fixture();
        let r = run_in(&fx, Mode::Apply, &now(), None, &[("PTXP_CLEAN_SHARED", "1".into())]);
        let wts: Vec<&Item> = r.items.iter().filter(|i| i.kind == "wt").collect();
        assert_eq!(wts.len(), 1);
        assert!(wts[0].reason.starts_with("shared /work"));
        assert!(fx.repo.join(".claude/worktrees/done").exists());
        // The filesystem type decides, whatever the path: a FUSE mount (the
        // shared home, a node-shared /work) is never cleaned.
        let bin = fx.root.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let fake = bin.join("findmnt");
        std::fs::write(&fake, "#!/bin/sh\necho fuse.vol\n").unwrap();
        std::fs::set_permissions(&fake, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap_or_default());
        let r = run_in(&fx, Mode::Apply, &now(), None, &[("PTXP_CLEAN_LOCAL_FS", "0".into()), ("PATH", path)]);
        assert!(r.with("removed").next().is_none(), "{r:#?}");
        assert!(r.items.iter().any(|i| i.kind == "wt" && i.reason.starts_with("shared /work")));
    }

    /// A repository with a lockfile, a Next app and a Cargo workspace, and a
    /// worktree of it in each state that matters for its build output.
    #[cfg(target_os = "linux")]
    fn deps_fixture() -> Fx {
        let fx = fixture();
        let g = |args: &[&str]| git(&fx.repo, args);
        std::fs::write(fx.repo.join("pnpm-lock.yaml"), "lockfileVersion: '9.0'\n").unwrap();
        std::fs::write(fx.repo.join("package.json"), "{}").unwrap();
        std::fs::create_dir_all(fx.repo.join("web/vendor-mods/node_modules")).unwrap();
        std::fs::write(fx.repo.join("web/next.config.mjs"), "").unwrap();
        std::fs::write(fx.repo.join("web/package.json"), "{}").unwrap();
        std::fs::write(fx.repo.join("web/vendor-mods/pnpm-lock.yaml"), "").unwrap();
        std::fs::write(fx.repo.join("web/vendor-mods/node_modules/committed.js"), "1").unwrap();
        std::fs::write(fx.repo.join("Cargo.toml"), "[workspace]\n").unwrap();
        std::fs::write(fx.repo.join(".gitignore"), "node_modules/\n!web/vendor-mods/node_modules/\ntarget/\n.next/\n.env*\n").unwrap();
        g(&["add", "-A"]);
        g(&["commit", "-qm", "deps"]);
        g(&["push", "-q", "origin", "main"]);
        // Every linked worktree gets the commit's files and build output.
        for (name, p) in [("t-dirty", "t-dirty"), ("t-ahead", "t-ahead"), ("t-busy", "t-busy"), ("t-kept", "t-kept"), ("t-locked", "t-locked"), ("t-env", "t-env")] {
            let wt = fx.repo.join(".claude/worktrees").join(p);
            g(&["worktree", "add", "-q", "-b", name, wt.to_str().unwrap(), "main"]);
            for d in ["node_modules/x", "web/.next/cache", "target/debug"] {
                std::fs::create_dir_all(wt.join(d)).unwrap();
                std::fs::write(wt.join(d).join("blob"), vec![1u8; 8192]).unwrap();
            }
        }
        let wts = fx.repo.join(".claude/worktrees");
        std::fs::write(wts.join("t-dirty/a.txt"), "unsaved edit").unwrap();
        std::fs::write(wts.join("t-dirty/new-untracked.txt"), "untracked work").unwrap();
        std::fs::write(wts.join("t-ahead/b.txt"), "b").unwrap();
        git(&wts.join("t-ahead"), &["add", "."]);
        git(&wts.join("t-ahead"), &["commit", "-qm", "local only"]);
        std::fs::write(wts.join("t-env/.env.local"), "K=mine").unwrap();
        std::fs::write(wts.join("t-busy/a.txt"), "edit").unwrap();
        std::fs::write(wts.join("t-kept/a.txt"), "edit").unwrap();
        std::fs::write(wts.join("t-locked/a.txt"), "edit").unwrap();
        g(&["worktree", "lock", wts.join("t-locked").to_str().unwrap()]);
        // The main checkout has build output too.
        std::fs::create_dir_all(fx.repo.join("node_modules/y")).unwrap();
        std::fs::write(fx.repo.join("node_modules/y/blob"), vec![1u8; 8192]).unwrap();
        fx
    }

    /// The build output of worktrees kept for their work goes once they are
    /// idle; nothing else in them does, and never in a busy, locked or kept one.
    #[test]
    #[cfg(target_os = "linux")]
    fn idle_worktrees_lose_only_their_build_output_never_their_work() {
        let fx = deps_fixture();
        let wts = fx.repo.join(".claude/worktrees");
        std::fs::create_dir_all(fx.work.join(".pt")).unwrap();
        std::fs::write(fx.work.join(".pt/storage-rules"), format!("keep {}\n", wts.join("t-kept").display())).unwrap();
        let idle = Policy { trim_min: 3 * DAY_MIN, ..now() };
        let later = (ptxp_api::root_disk::now_secs() + 4 * 86_400).to_string();
        let busy = wts.join("t-busy/web").display().to_string();
        let hooks = |t: &str| vec![("PTXP_CLEAN_NOW", t.to_string()), ("PTXP_CLEAN_CWDS", busy.clone())];
        // Touched just now: nothing.
        let r = run_in(&fx, Mode::Plan, &idle, Some(&[]), &hooks(&ptxp_api::root_disk::now_secs().to_string()));
        assert!(!r.items.iter().any(|i| i.kind == "trim"), "{r:#?}");
        // Four days on: the plan names the build output of the dirty, ahead and env ones.
        let r = run_in(&fx, Mode::Plan, &idle, Some(&[]), &hooks(&later));
        let trims: Vec<&Item> = r.items.iter().filter(|i| i.kind == "trim").collect();
        let named = |n: &str| trims.iter().find(|i| i.path.ends_with(n));
        for n in ["/t-dirty", "/t-ahead", "/t-env"] {
            let i = named(n).unwrap_or_else(|| panic!("{n}: {r:#?}"));
            assert!(i.reason.starts_with("web/.next, node_modules, target: nothing changed in 3 days; kept: "), "{n}: {}", i.reason);
            assert_eq!(i.files, Some(3));
        }
        for n in ["/t-busy", "/t-kept", "/t-locked"] {
            assert!(named(n).is_none(), "{n} is never trimmed: {r:#?}");
        }
        assert!(!trims.iter().any(|i| i.path == fx.repo.to_string_lossy()), "never the main checkout at this fill");
        // Apply: exactly those folders go, every byte of work stays.
        let r = run_in(&fx, Mode::Apply, &idle, None, &hooks(&later));
        assert_eq!(r.with("removed").filter(|i| i.kind == "trim").count(), 3, "{r:#?}");
        for n in ["t-dirty", "t-ahead", "t-env"] {
            for d in ["node_modules", "target", "web/.next"] {
                assert!(!wts.join(n).join(d).exists(), "{n}/{d} trimmed");
            }
            assert!(wts.join(n).join("web/vendor-mods/node_modules/committed.js").exists(), "a node_modules git tracks is the user's");
            assert!(wts.join(n).join("web/next.config.mjs").exists() && wts.join(n).join("a.txt").exists());
        }
        assert_eq!(std::fs::read_to_string(wts.join("t-dirty/a.txt")).unwrap(), "unsaved edit");
        assert_eq!(std::fs::read_to_string(wts.join("t-dirty/new-untracked.txt")).unwrap(), "untracked work");
        assert_eq!(std::fs::read_to_string(wts.join("t-env/.env.local")).unwrap(), "K=mine");
        assert_eq!(git(&wts.join("t-ahead"), &["log", "-1", "--format=%s"]), "local only");
        for n in ["t-busy", "t-kept", "t-locked"] {
            assert!(wts.join(n).join("node_modules/x/blob").exists() && wts.join(n).join("target/debug/blob").exists(), "{n} untouched");
        }
        assert!(fx.repo.join("node_modules/y/blob").exists(), "the main checkout untouched");
        // The log names each with its branch.
        let log = std::fs::read_to_string(fx.work.join(".pt/clean.log")).unwrap();
        for n in ["t-dirty", "t-ahead", "t-env"] {
            assert!(log.lines().any(|l| l.contains("\ttrim\t") && l.contains(&format!("/{n}\t{n}\t"))), "{n} in {log}");
        }
    }

    /// From 95%: the build output of any checkout with no process for an
    /// hour, main checkouts too; one a process was in within the hour stays,
    /// and so does everything when the agent itself started under an hour ago.
    #[test]
    #[cfg(target_os = "linux")]
    fn nearly_full_takes_build_output_with_no_process_for_an_hour() {
        let fx = deps_fixture();
        let wts = fx.repo.join(".claude/worktrees");
        let urgent = Policy { trim_min: DAY_MIN, noproc_min: 60, trim_main: true, ..now() };
        let t = ptxp_api::root_disk::now_secs();
        std::fs::write(fx.root.join("seen.tsv"), format!("{}\t{}\n", wts.join("t-ahead/web").display(), t - 600)).unwrap();
        let hooks = vec![("PTXP_CLEAN_NOW", t.to_string()), ("PTXP_CLEAN_CWDS", String::new())];
        // The agent started 10 min ago: it cannot know who was there before.
        let r = run_at(&fx, Mode::Plan, &urgent, Some(&[]), &hooks, t - 600);
        assert!(!r.items.iter().any(|i| i.kind == "trim"), "{r:#?}");
        let r = run_at(&fx, Mode::Apply, &urgent, None, &hooks, t - 2 * 3600);
        let trimmed: Vec<String> = r.with("removed").filter(|i| i.kind == "trim").map(|i| i.path.clone()).collect();
        assert!(trimmed.iter().any(|p| p.ends_with("/t-dirty")), "{r:#?}");
        assert!(!trimmed.iter().any(|p| p.ends_with("/t-ahead")), "a process was in it 10 min ago: {r:#?}");
        // That process was also inside the main checkout (its agent worktrees live in it).
        assert!(!trimmed.iter().any(|p| p == &fx.repo.to_string_lossy()) && fx.repo.join("node_modules/y/blob").exists(), "{r:#?}");
        // An hour later, nobody there: the main checkout's build output goes too, never its files.
        std::fs::write(fx.root.join("seen.tsv"), format!("{}\t{}\n", wts.join("t-ahead/web").display(), t - 2 * 3600)).unwrap();
        let r = run_at(&fx, Mode::Apply, &urgent, None, &hooks, t - 3 * 3600);
        let trimmed: Vec<String> = r.with("removed").filter(|i| i.kind == "trim").map(|i| i.path.clone()).collect();
        assert!(trimmed.iter().any(|p| p == &fx.repo.to_string_lossy()) && trimmed.iter().any(|p| p.ends_with("/t-ahead")), "{r:#?}");
        assert!(!fx.repo.join("node_modules").exists() && fx.repo.join("a.txt").exists());
        assert_eq!(git(&wts.join("t-ahead"), &["log", "-1", "--format=%s"]), "local only");
        assert!(wts.join("t-locked/node_modules/x/blob").exists(), "a locked worktree is never touched");
        assert_eq!(std::fs::read_to_string(wts.join("t-dirty/a.txt")).unwrap(), "unsaved edit");
    }

    /// A keep rule, or a process naming the worktree on its command line
    /// (no cwd there), keeps a clean, pushed worktree; the pass's own command
    /// line, which names every worktree it may remove, does not.
    #[test]
    #[cfg(target_os = "linux")]
    fn a_keep_rule_or_a_command_line_keeps_a_finished_worktree() {
        let fx = fixture();
        let wts = fx.repo.join(".claude/worktrees");
        std::fs::create_dir_all(fx.work.join(".pt")).unwrap();
        std::fs::write(fx.work.join(".pt/storage-rules"), format!("keep {}/\n", wts.join("done").display())).unwrap();
        let mut child = Command::new("sh").args(["-c", "sleep 60", &fx.work.join("conductor/workspaces/app/lima").display().to_string()]).spawn().unwrap();
        let hooks = vec![("PTXP_CLEAN_CWDS", String::new())];
        let plan = run_in(&fx, Mode::Plan, &now(), Some(&[]), &hooks);
        assert_eq!(why(&plan, "/done"), ("keep".into(), "a keep rule (ptxp work keep)".into()));
        assert_eq!(why(&plan, "/workspaces/app/lima"), ("keep".into(), "in use: a process runs in it".into()));
        // Apply with the plan's list in the script's own command line.
        let allow: Vec<String> = plan.with("remove").map(|i| i.path.clone()).collect();
        assert!(allow.iter().any(|p| p.ends_with("/1a2b/app")));
        let r = run_in(&fx, Mode::Apply, &now(), Some(&allow), &hooks);
        assert_eq!(why(&r, "/1a2b/app").0, "removed", "{r:#?}");
        assert!(wts.join("done").exists() && fx.work.join("conductor/workspaces/app/lima").exists());
        let _ = child.kill();
        let _ = child.wait();
        let log = std::fs::read_to_string(fx.work.join(".pt/clean.log")).unwrap();
        let l = log.lines().find(|l| l.contains("/1a2b/app")).unwrap();
        assert!(l.contains("\tworktree\t") && l.contains("\t(detached)\t") && l.contains("git worktree add"), "{l}");
    }

    /// When the scratch disk fills, idle worktrees' placed folders there are
    /// emptied (the mounts stay), by the same rules: never with a process in
    /// it, never locked or kept, never what git tracks; placement is told not
    /// to reinstall them; nothing on /work changes.
    #[test]
    #[cfg(target_os = "linux")]
    fn a_filling_scratch_disk_empties_idle_worktrees_placed_folders() {
        let fx = deps_fixture();
        let wts = fx.repo.join(".claude/worktrees");
        let scr = fx.root.join("scratch");
        std::fs::create_dir_all(scr.join("deps")).unwrap();
        // node_modules of these worktrees are "placed" (mount points, by the hook).
        let placed: Vec<String> = ["t-dirty", "t-ahead", "t-busy", "t-locked", "t-kept"].iter().map(|n| wts.join(n).join("node_modules").display().to_string()).collect();
        std::fs::create_dir_all(fx.work.join(".pt")).unwrap();
        std::fs::write(fx.work.join(".pt/storage-rules"), format!("keep {}\n", wts.join("t-kept").display())).unwrap();
        std::fs::write(fx.work.join(".pt/placed-installed"), placed.join("\n") + "\n").unwrap();
        let later = (ptxp_api::root_disk::now_secs() + 4 * 86_400).to_string();
        let hooks = |pct: &str| {
            vec![
                ("PTXP_CLEAN_NOW", later.clone()),
                ("PTXP_CLEAN_CWDS", wts.join("t-busy").display().to_string()),
                ("PTXP_CLEAN_MOUNTS", placed.join("\n")),
                ("PTXP_CLEAN_SCR_PCT", pct.to_string()),
            ]
        };
        // /work's own rules trim nothing here (no trim window): only the scratch disk's.
        let r = run_in(&fx, Mode::Apply, &now(), None, &hooks("70"));
        assert!(!r.items.iter().any(|i| i.kind == "trim"), "scratch at 70%: nothing {r:#?}");
        let r = run_in(&fx, Mode::Apply, &now(), None, &hooks("90"));
        let t: Vec<&Item> = r.with("removed").filter(|i| i.kind == "trim").collect();
        assert_eq!(t.len(), 2, "{r:#?}");
        for n in ["t-dirty", "t-ahead"] {
            let i = t.iter().find(|i| i.path.ends_with(n)).unwrap();
            assert!(i.reason.starts_with("node_modules on the scratch disk: nothing changed in day"), "{}", i.reason);
            let nm = wts.join(n).join("node_modules");
            assert!(nm.is_dir() && std::fs::read_dir(&nm).unwrap().next().is_none(), "{n}: emptied, the mount point stays");
            assert!(wts.join(n).join("target/debug/blob").exists() && wts.join(n).join("web/.next/cache/blob").exists(), "{n}: what is on /work is not the scratch disk's to free");
        }
        assert_eq!(std::fs::read_to_string(wts.join("t-dirty/a.txt")).unwrap(), "unsaved edit");
        for n in ["t-busy", "t-locked", "t-kept"] {
            assert!(wts.join(n).join("node_modules/x/blob").exists(), "{n} untouched");
        }
        let had = std::fs::read_to_string(fx.work.join(".pt/placed-installed")).unwrap();
        assert!(!had.contains("/t-dirty/") && !had.contains("/t-ahead/") && had.contains("/t-busy/"), "placement does not reinstall what was trimmed: {had}");
        let log = std::fs::read_to_string(fx.work.join(".pt/clean.log")).unwrap();
        assert!(log.lines().any(|l| l.contains("\ttrim\t") && l.contains("/t-dirty\tt-dirty\t") && l.contains("on the scratch disk")), "{log}");
        // The scratch disk's caches go least recently used first too, though /work's rules take none.
        let npm = scr.join("cache/npm");
        std::fs::create_dir_all(&npm).unwrap();
        std::fs::write(npm.join("old"), vec![1u8; 64 * 1024]).unwrap();
        assert!(Command::new("touch").args(["-a", "-d", "30 days ago", npm.join("old").to_str().unwrap()]).status().unwrap().success());
        let mut h = hooks("90");
        h.extend([("PTXP_CLEAN_PCT", "90".to_string()), ("PTXP_CLEAN_CACHE_DIRS", String::new()), ("PTXP_CLEAN_LRU_NEED_KB", "10".to_string())]);
        let r = run_in(&fx, Mode::Apply, &now(), None, &h);
        assert!(r.with("removed").any(|i| i.kind == "cache"), "{r:#?}");
        assert!(!npm.join("old").exists());
    }

    #[test]
    fn a_filling_scratch_disk_starts_a_pass_too() {
        assert_eq!(due_fill(Some(40), Some(91)), Some(91));
        assert_eq!(due_fill(Some(90), Some(10)), Some(90));
        assert_eq!(due_fill(None, Some(88)), Some(88));
        assert_eq!(due_fill(Some(5), None), Some(5));
        let rec = Record { ran_at: 1_000, ..Default::default() };
        assert_eq!(decide(1_060, &rec, due_fill(Some(40), Some(91)), false, 1_000), Some(Why::Disk));
        // /work's rules stay /work's: the tier comes from /work alone.
        assert_eq!(Tier::of(Some(40)), Tier::Normal);
    }

    /// Caches are trimmed only when their disk is filling, least recently
    /// used first, never a file used in the last hour or linked from
    /// elsewhere, never while an install runs.
    #[test]
    #[cfg(target_os = "linux")]
    fn caches_lose_their_least_recently_used_files_only_when_the_disk_fills() {
        let fx = fixture();
        let npm = fx.root.join("cache/npm/_cacache");
        let hf = fx.work.join(".cache/huggingface");
        std::fs::create_dir_all(npm.join("content")).unwrap();
        std::fs::create_dir_all(&hf).unwrap();
        let file = |p: &Path, days: u32| {
            std::fs::write(p, vec![7u8; 64 * 1024]).unwrap();
            let st = Command::new("touch").args(["-a", "-d", &format!("{days} days ago"), p.to_str().unwrap()]).status().unwrap();
            assert!(st.success());
        };
        file(&npm.join("content/old"), 30);
        file(&hf.join("model-old"), 20);
        file(&npm.join("content/mid"), 5);
        file(&hf.join("model-new"), 0);
        std::fs::write(npm.join("content/linked"), vec![7u8; 64 * 1024]).unwrap();
        Command::new("touch").args(["-a", "-d", "40 days ago", npm.join("content/linked").to_str().unwrap()]).status().unwrap();
        std::fs::hard_link(npm.join("content/linked"), fx.root.join("install-of-it")).unwrap();
        let dirs = format!("npm\t{}", npm.display());
        let hooks = |pct: &str, busy: &str| {
            vec![("PTXP_CLEAN_CACHE_DIRS", dirs.clone()), ("PTXP_CLEAN_PCT", pct.to_string()), ("PTXP_CLEAN_PM_BUSY", busy.to_string()), ("PTXP_CLEAN_LRU_NEED_KB", "120".to_string())]
        };
        let lru = Policy { caches_at: PRESSURE_AT_PCT, ..now() };
        // Not filling: nothing.
        let r = run_in(&fx, Mode::Apply, &lru, None, &hooks("70", "0"));
        assert!(r.items.iter().filter(|i| i.kind == "cache").all(|i| i.action == "keep"), "{r:#?}");
        assert!(npm.join("content/old").exists());
        // Filling, an install running: kept.
        let r = run_in(&fx, Mode::Apply, &lru, None, &hooks("90", "1"));
        assert!(r.items.iter().filter(|i| i.kind == "cache").all(|i| i.action == "keep" && i.reason == "a package manager is running"), "{r:#?}");
        // Filling: the two oldest (about 128 KB) go, across the tools' and /work/.cache's caches.
        let r = run_in(&fx, Mode::Apply, &lru, None, &hooks("90", "0"));
        assert!(r.with("removed").any(|i| i.kind == "cache"), "{r:#?}");
        assert!(!npm.join("content/old").exists() && !hf.join("model-old").exists(), "least recently used first");
        assert!(npm.join("content/mid").exists() && hf.join("model-new").exists(), "only as much as needed; never one used in the last hour");
        assert!(npm.join("content/linked").exists(), "a hard-linked file frees nothing and is someone's install");
        assert!(npm.join("content").is_dir(), "the cache folders stay");
    }
}
