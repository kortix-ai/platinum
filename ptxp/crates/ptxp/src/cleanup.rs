//! A box keeps its own disk clean, by itself (docs/internal/ptxp.md "Box
//! cleanup"). Nobody runs a command for it and nobody is asked.
//!
//! Why: on 2026-10-27 a box's disk held ~4.2M files, its save fell over and a
//! stop lost 14.6 GB of work. Most of those files were rebuildable, and 49 of
//! one repo's 57 agent worktrees were finished and clean.
//!
//! `ptxp agent` (the box side of the link, always running) runs one pass
//! ([`pass`]) when:
//! - the disk passes [`CLEAN_AT_PCT`] used (space or inodes), at most every
//!   30 min, backing off to 3 h when the last such pass freed under 1 GB,
//!   and every 5 min from [`URGENT_PCT`], 5 points below the control plane's
//!   auto-grow ([`AUTOGROW_AT_PCT`], apps/api/src/diskGrow.ts). So a disk
//!   filling at any ordinary pace is cleaned first and grows only if it still
//!   needs to. (Live, 2026-10-27: waiting the 30 min at 85% let a refill reach
//!   97%, and the disk grew in the same 30 s it was cleaned.) A burst past
//!   90% within seconds gets both; growing costs nothing until it is written;
//! - once a day otherwise, when the box is idle (it is never later than 36 h).
//!
//! A pass is one bash script ([`SCRIPT`], `cleanup.sh`) run as dev at the
//! lowest CPU and IO priority (`nice -n 19`, `ionice -c 3`). Its rules are
//! for any user, repository, folder layout, package manager or coding
//! agent: worktrees are found through git wherever an agent made them, and
//! only what can be rebuilt or re-fetched goes. A worktree with anything in
//! it that is not on a remote, a process in it or a recent change is never
//! removed, and its branch always stays. What it did is one line in the box
//! context, `ptxp status` and the metrics log ([`ptxp_link::cleanup`]).
//! `ptxp doctor --fix` runs a pass at once when the disk is nearly full.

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

/// A pass starts when the disk is this full (percent of space or inodes).
pub const CLEAN_AT_PCT: u32 = 80;
/// From here the next pass waits only 5 min, however much the last one freed:
/// the disk is about to grow.
pub const URGENT_PCT: u32 = AUTOGROW_AT_PCT - 5;
/// The control plane grows a root disk at this (apps/api/src/diskGrow.ts AUTOGROW_AT_PCT).
pub const AUTOGROW_AT_PCT: u32 = 90;

const TICK: Duration = Duration::from_secs(30);
const DAILY: u64 = 24 * 3600;
const OVERDUE: u64 = 36 * 3600;
/// The first daily pass after the agent starts: an hour in, when idle.
const FIRST_AFTER: u64 = 3600;
const PRESSURE_EVERY: u64 = 30 * 60;
/// A disk about to grow (from [`URGENT_PCT`]) is looked at again this soon.
const URGENT_EVERY: u64 = 5 * 60;
const PRESSURE_BACKOFF: u64 = 3 * 3600;
const FREED_ENOUGH: u64 = 1 << 30;
/// A pass never runs longer.
const PASS_MAX: Duration = Duration::from_secs(3600);

/// What started a pass.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Why {
    /// The daily pass.
    Schedule,
    /// The disk passed [`CLEAN_AT_PCT`].
    Disk,
    /// `ptxp doctor --fix`.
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

    /// The daily pass takes only what has sat finished for a week; a filling
    /// disk (or a person asking) also takes what is a day old, the download
    /// caches and all unused Docker build cache.
    pub fn policy(self) -> Policy {
        match self {
            Why::Schedule => Policy { age_min: 7 * 24 * 60, other_age_min: 30 * 24 * 60, caches: false, docker_all: false },
            Why::Disk | Why::Asked => Policy { age_min: 24 * 60, other_age_min: 7 * 24 * 60, caches: true, docker_all: true },
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Policy {
    /// A worktree in a folder coding agents make worktrees in stays when
    /// touched more recently (minutes; 0 = no limit).
    pub age_min: u64,
    /// Any other linked worktree (one a person made, say): a longer wait.
    pub other_age_min: u64,
    /// Package-manager download caches and the pnpm store's unused packages.
    pub caches: bool,
    /// All unused Docker build cache, not only the dangling.
    pub docker_all: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Plan,
    Apply,
}

/// The script for `mode`. `allow`: remove only these (a plan's items);
/// None: everything that passes its checks.
pub fn script(mode: Mode, p: &Policy, work: &str, allow: Option<&[String]>) -> String {
    script_with(mode, p, work, allow, None)
}

/// [`script`] reading the checkouts from `checkouts` (workscan.rs's list).
pub fn script_with(mode: Mode, p: &Policy, work: &str, allow: Option<&[String]>, checkouts: Option<&Path>) -> String {
    let q = exec::sh_quote;
    format!(
        "MODE={mode}\nWORK={work}\nAGE_MIN={age}\nAGE_OTHER_MIN={other}\nCACHES={caches}\nDOCKER_ALL={docker}\nSTORES={stores}\"  ${{XDG_DATA_HOME:-$HOME/.local/share}}/pnpm/store\"\nALLOW={allow}\nALLOW_ALL={all}\nCHECKOUTS={list}\n{pace}\n{SCRIPT}",
        list = q(&checkouts.map(|c| c.to_string_lossy().into_owned()).unwrap_or_default()),
        pace = crate::workscan::PACE_SH,
        mode = if mode == Mode::Plan { "plan" } else { "apply" },
        work = q(work),
        age = p.age_min,
        other = p.other_age_min,
        caches = u8::from(p.caches),
        docker = u8::from(p.docker_all),
        stores = q(&STORES.join(" ")),
        allow = q(&allow.unwrap_or_default().join("\n")),
        all = u8::from(allow.is_none()),
    )
}

/// One line of the script's answer.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize)]
pub struct Item {
    /// `wt`, `store`, `cache`, `docker`.
    pub kind: String,
    /// `remove` (plan), `removed`, `failed`, `keep`.
    pub action: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    /// Files (Docker: images).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<u64>,
    pub reason: String,
}

/// `df` of `/`: bytes used and free, inodes used.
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
            if !matches!(f[0], "wt" | "store" | "cache" | "docker") {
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

    /// Bytes and files the `action` items add up to (Docker counts images, not files).
    pub fn total(&self, action: &str) -> (u64, u64) {
        self.with(action).fold((0, 0), |(b, f), i| (b + i.bytes.unwrap_or(0), f + if i.kind == "docker" { 0 } else { i.files.unwrap_or(0) }))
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
            caches: n(&["store", "cache"]),
            docker: self.with("removed").any(|i| i.kind == "docker" && i.bytes.unwrap_or(0) > 0),
            bytes,
            used_pct_before: self.before.and_then(|d| d.used_pct()),
            used_pct_after: self.after.and_then(|d| d.used_pct()),
        };
        (p.worktrees + p.caches > 0 || p.docker).then_some(p)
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
    if let Some(p) = used_pct.filter(|p| *p >= CLEAN_AT_PCT) {
        let little = rec.pressure_at > 0 && rec.pressure_freed < FREED_ENOUGH;
        let wait = if p >= URGENT_PCT { URGENT_EVERY } else if little { PRESSURE_BACKOFF } else { PRESSURE_EVERY };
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
    let mut best = statvfs_pct(Path::new("/"));
    if let Some(w) = statvfs_pct(work) {
        best = Some(best.map_or(w, |b| b.max(w)));
    }
    best
}

fn statvfs_pct(path: &Path) -> Option<u32> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    // SAFETY: statvfs fills the zeroed struct; the path is a valid C string.
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
        return None;
    }
    #[allow(clippy::unnecessary_cast)]
    let (blocks, bfree, bavail, files, ffree) = (st.f_blocks as u64, st.f_bfree as u64, st.f_bavail as u64, st.f_files as u64, st.f_ffree as u64);
    let pct = |used: u64, avail: u64| (used + avail > 0).then(|| (used * 100).div_ceil(used + avail) as u32);
    let space = pct(blocks.saturating_sub(bfree), bavail)?;
    // A shared or network mount may report no inodes at all.
    Some(pct(files.saturating_sub(ffree), ffree).map_or(space, |i| space.max(i)))
}

/// The box is quiet: its 1-minute load under a quarter of its CPUs.
fn idle() -> bool {
    let cpus = std::thread::available_parallelism().map_or(1, |n| n.get()) as f64;
    std::fs::read_to_string("/proc/loadavg").ok().and_then(|s| s.split_whitespace().next()?.parse::<f64>().ok()).is_some_and(|l| l < (cpus * 0.25).max(0.5))
}

/// Where the record and the lock live.
#[derive(Clone, Debug)]
pub struct Paths {
    pub record: PathBuf,
    pub lock: PathBuf,
}

impl Default for Paths {
    fn default() -> Paths {
        // One scan of /work at a time: placement's lock (workscan.rs).
        Paths { record: ptxp_link::cleanup::FILE.into(), lock: crate::workscan::LOCK.into() }
    }
}

/// How a pass runs the script.
#[derive(Clone, Debug, Default)]
pub struct Run<'a> {
    /// In a login shell: where the user and the box set their package
    /// managers' caches and stores (`npm_config_cache`, …), which the agent's
    /// own environment does not have. Tests run without.
    pub login: bool,
    /// Extra variables (tests' hooks).
    pub env: &'a [(&'a str, String)],
}

impl Run<'static> {
    /// The box's: a login shell, no hooks.
    pub fn box_shell() -> Run<'static> {
        Run { login: true, env: &[] }
    }
}

/// Run a script here as this user, at the lowest CPU and IO priority, from
/// `/` (so its own working directory is in no worktree).
pub fn run_script(script: &str, how: &Run) -> anyhow::Result<Report> {
    let has = |b: &str| ["/usr/bin", "/bin", "/usr/local/bin"].iter().any(|d| Path::new(d).join(b).exists());
    let mut argv: Vec<&str> = Vec::new();
    if has("nice") {
        argv.extend(["nice", "-n", "19"]);
    }
    if cfg!(target_os = "linux") && has("ionice") {
        argv.extend(["ionice", "-c", "3"]);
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

/// One pass now: the lock (None when another pass holds it), the script,
/// the record (`paths.record`) and, with `metrics`, one `box.clean` event.
pub fn pass(why: Why, paths: &Paths, work: &str, metrics: bool, how: &Run) -> anyhow::Result<Option<(Report, Record)>> {
    let Some(lock) = crate::workscan::try_lock(&paths.lock)? else { return Ok(None) };
    let t0 = Instant::now();
    // The checkouts, listed beside the lock (on the box /run/pt; a test's own folder).
    let list = paths.lock.with_file_name("checkouts.tsv");
    let list = crate::workscan::write_list(Path::new(work), &list).ok().map(|_| list);
    let r = run_script(&script_with(Mode::Apply, &why.policy(), work, None, list.as_deref()), how);
    // What the git safety net kept, after its 30 days (gitnet.rs, recover.rs).
    let rec_root = std::env::var_os("PTXP_RECOVER_DIR").map(PathBuf::from).unwrap_or_else(|| Path::new(work).join(".recovered"));
    let pruned = crate::recover::prune(&rec_root, crate::gitnet::KEEP_DAYS, ptxp_metrics::time::now_ms(), Path::new("git"));
    let now = ptxp_api::root_disk::now_secs();
    let mut rec = Record::read(&paths.record).unwrap_or_default();
    update(&mut rec, why, now, r.as_ref().ok());
    let _ = ptxp_api::config::write_atomic(&paths.record, &serde_json::to_vec(&rec)?, 0o644);
    if metrics {
        let mut ev = ptxp_metrics::Event::new("box.clean", t0.elapsed().as_millis() as u64, r.is_ok()).attr("why", why.as_str()).attr("recovered_pruned", pruned.saves as u64);
        if let Ok(rep) = &r {
            let (bytes, files) = rep.total("removed");
            let n = |k: &str| rep.with("removed").filter(|i| i.kind == k).count() as u64;
            ev = ev.bytes(bytes).attr("files", files).attr("worktrees", n("wt")).attr("caches", n("cache") + n("store")).attr("failed", rep.with("failed").count() as u64);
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

/// After a pass that could not run at all (no record was written, so
/// [`decide`] would ask again on the next tick), the agent waits this long.
const FAILED_WAIT: u64 = 10 * 60;

/// The agent's loop: a pass whenever [`decide`] says one is due.
pub async fn keep_clean() {
    let started = ptxp_api::root_disk::now_secs();
    let paths = Paths::default();
    let mut tick = tokio::time::interval(TICK);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut failed_at = 0u64;
    loop {
        tick.tick().await;
        let now = ptxp_api::root_disk::now_secs();
        if failed_at > 0 && now.saturating_sub(failed_at) < FAILED_WAIT {
            continue;
        }
        let rec = Record::read(&paths.record).unwrap_or_default();
        let used = used_pct(Path::new(spec::WORK));
        let Some(why) = decide(now, &rec, used, idle(), started) else { continue };
        let p = paths.clone();
        let r = tokio::time::timeout(PASS_MAX + Duration::from_secs(60), tokio::task::spawn_blocking(move || pass(why, &p, spec::WORK, true, &Run::box_shell()))).await;
        failed_at = 0;
        let msg = match r {
            Ok(Ok(Ok(Some((rep, _))))) => summary(&rep),
            Ok(Ok(Ok(None))) => "another pass is running".into(),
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
        eprintln!("cleanup ({}, disk {}% used): {msg}", why.as_str(), used.unwrap_or(0));
    }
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

/// `ptxp cleanup` (hidden; on a box): one pass now, or the plan with --dry-run.
pub async fn run(g: &crate::cli::Global, a: crate::cli::CleanupArgs) -> anyhow::Result<i32> {
    if !crate::autopilot::on_box() {
        return Err(CliError::new("the cleanup runs on a box, by itself").hint("on your computer: ptxp doctor <box> --fix").code(2).into());
    }
    let why = if a.disk { Why::Disk } else { Why::Asked };
    if a.dry_run {
        let rep = tokio::task::spawn_blocking(move || -> anyhow::Result<Report> {
            let _lock = crate::placement::wait_for_lock()?;
            let list = crate::workscan::write_list(Path::new(spec::WORK), Path::new(crate::workscan::LIST)).ok().map(|_| PathBuf::from(crate::workscan::LIST));
            run_script(&script_with(Mode::Plan, &why.policy(), spec::WORK, Some(&[]), list.as_deref()), &Run::box_shell())
        })
        .await??;
        if g.output == Output::Json {
            json(&json!({ "dry_run": true, "plan": rep }))?;
        } else {
            let go: Vec<&Item> = rep.with("remove").collect();
            if !go.is_empty() {
                out(&table(&go))?;
            }
            let (bytes, _) = rep.total("remove");
            ptxp_ui::note(&format!("would free about {}; worktrees kept: {}", ptxp_ui::fmt_bytes(bytes), rep.kept_summary()));
        }
        return Ok(0);
    }
    let r = tokio::task::spawn_blocking(move || -> anyhow::Result<Option<(Report, Record)>> {
        // Wait for a running scan, then take the lock for the pass.
        drop(crate::placement::wait_for_lock()?);
        pass(why, &Paths::default(), spec::WORK, true, &Run::box_shell())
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
            let s = script(mode, &Why::Disk.policy(), "/work", allow);
            let o = Command::new("bash").arg("-n").arg("-c").arg(&s).output().unwrap();
            assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        }
        assert!(script(Mode::Apply, &Why::Schedule.policy(), "/work", None).contains("\nALLOW_ALL=1\n"));
        assert!(script(Mode::Apply, &Why::Schedule.policy(), "/work", Some(&[])).contains("\nALLOW_ALL=0\n"));
    }

    #[test]
    fn cleaning_starts_below_where_the_disk_grows() {
        const { assert!(CLEAN_AT_PCT < URGENT_PCT && URGENT_PCT < AUTOGROW_AT_PCT) };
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
        assert_eq!(decide(t0 + 60, &ran, Some(CLEAN_AT_PCT), false, t0), Some(Why::Disk));
        assert_eq!(decide(t0 + 60, &ran, Some(CLEAN_AT_PCT - 1), false, t0), None);
        let freed = Record { ran_at: t0, pressure_at: t0, pressure_freed: 5 << 30, ..Default::default() };
        assert_eq!(decide(t0 + 29 * 60, &freed, Some(82), false, t0), None);
        assert_eq!(decide(t0 + 30 * 60, &freed, Some(82), false, t0), Some(Why::Disk));
        // One that freed little backs off to 3 h, unless the disk is about to grow.
        let little = Record { pressure_freed: 10 << 20, ..freed.clone() };
        assert_eq!(decide(t0 + 2 * H, &little, Some(84), false, t0), None);
        assert_eq!(decide(t0 + 3 * H, &little, Some(84), false, t0), Some(Why::Disk));
        assert_eq!(decide(t0 + 4 * 60, &little, Some(URGENT_PCT), false, t0), None);
        assert_eq!(decide(t0 + 5 * 60, &little, Some(URGENT_PCT), false, t0), Some(Why::Disk), "about to grow: 5 min, however little the last freed");
        assert_eq!(decide(t0 + 5 * 60, &freed, Some(85), false, t0), Some(Why::Disk), "filled again right after a big pass (live, 2026-10-27)");
        assert_eq!(decide(t0 + 5 * 60, &freed, Some(84), false, t0), None);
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
        let paths = Paths { record: d.path().join("clean.json"), lock: d.path().join("clean.lock") };
        let held = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(&paths.lock).unwrap();
        held.try_lock().unwrap();
        assert!(pass(Why::Asked, &paths, d.path().to_str().unwrap(), false, &Run::default()).unwrap().is_none());
        assert!(!paths.record.exists(), "a pass that did not run records nothing");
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
        let list = fx.root.join("checkouts.tsv");
        crate::workscan::write_list(&fx.work, &list).unwrap();
        let mut s = script_with(mode, p, fx.work.to_str().unwrap(), allow, Some(&list));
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
        run_script(&s, &Run { login: false, env: &env }).unwrap()
    }

    fn why(r: &Report, name: &str) -> (String, String) {
        let i = r.items.iter().find(|i| i.kind == "wt" && i.path.ends_with(name)).unwrap_or_else(|| panic!("{name} not in {r:#?}"));
        (i.action.clone(), i.reason.clone())
    }

    fn now() -> Policy {
        Policy { age_min: 0, other_age_min: 0, caches: false, docker_all: false }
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

        // The daily policy's ages: an agent's folder waits a week, anything else a month.
        let daily = run_in(&fx, Mode::Plan, &Why::Schedule.policy(), Some(&[]), &[]);
        assert_eq!(why(&daily, "/done").1, "touched in the last 7 days");
        assert_eq!(why(&daily, "/app-mine").1, "touched in the last 30 days");
        let disk = run_in(&fx, Mode::Plan, &Why::Disk.policy(), Some(&[]), &[]);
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

    #[test]
    fn download_caches_go_only_when_the_disk_fills_and_no_install_runs() {
        let fx = fixture();
        let npm = fx.root.join("cache/npm/_cacache");
        let bun = fx.root.join("cache/bun");
        for d in [&npm, &bun] {
            std::fs::create_dir_all(d.join("content")).unwrap();
            std::fs::write(d.join("content/blob"), vec![7u8; 64 * 1024]).unwrap();
        }
        let dirs = format!("npm\t{}\nbun\t{}\nbun\t{}", npm.display(), bun.display(), bun.display());
        let hooks = |busy: &str| vec![("PTXP_CLEAN_CACHE_DIRS", dirs.clone()), ("PTXP_CLEAN_CACHE_MIN_KB", "8".to_string()), ("PTXP_CLEAN_PM_BUSY", busy.to_string())];
        // The daily policy leaves caches alone.
        let r = run_in(&fx, Mode::Apply, &Policy { caches: false, ..now() }, None, &hooks("0"));
        assert!(!r.items.iter().any(|i| i.kind == "cache") && npm.join("content/blob").exists());
        // An install running: kept.
        let r = run_in(&fx, Mode::Apply, &Policy { caches: true, ..now() }, None, &hooks("1"));
        assert!(r.items.iter().filter(|i| i.kind == "cache").all(|i| i.action == "keep" && i.reason == "a package manager is running"), "{r:#?}");
        assert!(npm.join("content/blob").exists());
        // The disk filling: emptied (the folders stay), each once.
        let r = run_in(&fx, Mode::Apply, &Policy { caches: true, ..now() }, None, &hooks("0"));
        let gone: Vec<&Item> = r.items.iter().filter(|i| i.kind == "cache" && i.action == "removed").collect();
        assert_eq!(gone.len(), 2, "{r:#?}");
        assert!(gone.iter().all(|i| i.bytes.unwrap_or(0) >= 64 * 1024));
        assert!(npm.exists() && !npm.join("content").exists() && bun.exists() && !bun.join("content").exists());
        assert_eq!(r.pass(Why::Disk, 1).unwrap().caches, 2);
    }
}
