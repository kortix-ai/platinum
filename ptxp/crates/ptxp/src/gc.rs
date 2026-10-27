//! `ptxp gc`: a box's hygiene (docs/internal/ptxp-v2.md §7, P0). Finished
//! agent worktrees, a second pnpm store, dangling Docker images and build cache.
//!
//! Why: on 2026-10-27 a box's disk held ~4.2M files, its save fell over and a
//! stop lost 14.6 GB of work. Most of those files were rebuildable, and 49 of
//! one repo's 57 agent worktrees were finished and clean.
//!
//! The work runs on the box as one script ([`SCRIPT`], `gc.sh`), so a box
//! with an older ptxp still runs this build's rules. The plan lists every
//! item with what it frees; nothing is removed without a yes, and the apply
//! pass checks each listed item again before it removes it. A worktree with
//! anything in it that is not on a remote is never removed.

use crate::cli::{GcArgs, Global};
use crate::output::{json, out, Output};
use ptxp_api::{boxes, exec, spec, CliError};
use ptxp_ui::Table;
use serde_json::json;
use std::time::Duration;

/// The box side (bash).
pub const SCRIPT: &str = include_str!("gc.sh");

/// Package stores pnpm may have made on a box. The one pnpm is configured
/// to use (`npm_config_store_dir`) stays; another goes when no
/// `node_modules` was installed from it. pnpm keeps each store format in its
/// own `vN` folder inside, so a store is removed whole, never merged.
pub const STORES: [&str; 4] = ["/opt/pt/pnpm/store", "/work/.pnpm-store", "/work/.cache/pnpm-store", "/var/cache/pt/pnpm-store"];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Plan,
    Apply,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Opts {
    /// A worktree touched more recently than this stays (minutes; 0 = no limit).
    pub older_than_min: u64,
    /// Every linked worktree, not only agents' (`.claude/worktrees`, …).
    pub all_worktrees: bool,
}

impl Default for Opts {
    fn default() -> Opts {
        Opts { older_than_min: 7 * 24 * 60, all_worktrees: false }
    }
}

/// The script for `mode`; `allow` = the plan's items (apply removes only those).
pub fn script(mode: Mode, o: &Opts, work: &str, allow: &[String]) -> String {
    let q = exec::sh_quote;
    format!(
        "MODE={mode}\nWORK={work}\nAGE_MIN={age}\nAGE_TEXT={age_text}\nALL={all}\nSTORES={stores}\nALLOW={allow}\n{SCRIPT}",
        mode = if mode == Mode::Plan { "plan" } else { "apply" },
        work = q(work),
        age = o.older_than_min,
        age_text = q(&duration_text(o.older_than_min)),
        all = u8::from(o.all_worktrees),
        stores = q(&STORES.join(" ")),
        allow = q(&allow.join("\n")),
    )
}

/// `7d`, `24h`, `90m`, `0`: minutes.
pub fn parse_duration(s: &str) -> Option<u64> {
    let s = s.trim();
    if s == "0" {
        return Some(0);
    }
    let (n, unit) = s.split_at(s.find(|c: char| !c.is_ascii_digit())?);
    let n: u64 = n.parse().ok()?;
    match unit {
        "m" | "min" => Some(n),
        "h" => Some(n * 60),
        "d" => Some(n * 24 * 60),
        _ => None,
    }
}

fn duration_text(min: u64) -> String {
    match min {
        0 => "0 minutes".into(),
        1440 => "day".into(),
        60 => "hour".into(),
        m if m % (24 * 60) == 0 => format!("{} days", m / (24 * 60)),
        m if m % 60 == 0 => format!("{} hours", m / 60),
        m => format!("{m} minutes"),
    }
}

/// One line of the script's answer.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize)]
pub struct Item {
    /// `wt`, `store`, `docker`.
    pub kind: String,
    /// `remove` (plan), `removed`, `failed`, `keep`.
    pub action: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<u64>,
    pub reason: String,
}

/// `df` of the box's `/work` filesystem: KB used and free, inodes used.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize)]
pub struct Df {
    pub used_bytes: u64,
    pub free_bytes: u64,
    pub inodes_used: u64,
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
            if !matches!(f[0], "wt" | "store" | "docker") {
                continue;
            }
            // Docker's count of images rides in `files`; the rest is KB.
            let bytes = if f[0] == "docker" { None } else { num(f[3]).map(|k| k * 1024) };
            r.items.push(Item { kind: f[0].into(), action: f[1].into(), path: f[2].into(), bytes, files: num(f[4]), reason: f[5..].join("\t") });
        }
        r
    }

    pub fn with(&self, action: &str) -> impl Iterator<Item = &Item> + '_ {
        let a = action.to_string();
        self.items.iter().filter(move |i| i.action == a)
    }

    /// Bytes and files the `action` items add up to.
    pub fn total(&self, action: &str) -> (u64, u64) {
        self.with(action).filter(|i| i.kind != "docker").fold((0, 0), |(b, f), i| (b + i.bytes.unwrap_or(0), f + i.files.unwrap_or(0)))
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
}

/// `suna/.claude/worktrees/x` for a path under `/work/Projects/kortix/`.
fn short_path(p: &str) -> String {
    let p = p.strip_prefix("/work/Projects/").or_else(|| p.strip_prefix("/work/")).unwrap_or(p);
    p.to_string()
}

fn table(items: &[&Item]) -> String {
    let mut t = Table::new(["what", "path", "size", "files", "why"]);
    for i in items {
        let what = match i.kind.as_str() {
            "wt" => "worktree",
            "store" => "pnpm store",
            k => k,
        };
        let files = if i.kind == "docker" { i.files.map(|n| format!("{n} images")).unwrap_or_default() } else { i.files.map(|n| n.to_string()).unwrap_or_default() };
        t.row([what.to_string(), short_path(&i.path), i.bytes.map(ptxp_ui::fmt_bytes).unwrap_or_default(), files, i.reason.clone()]);
    }
    let mut s = t.render(&crate::commands::out_caps());
    if !s.ends_with('\n') {
        s.push('\n');
    }
    s
}

fn df_line(d: &Df) -> String {
    format!("{} used, {} free, {} inodes", ptxp_ui::fmt_bytes(d.used_bytes), ptxp_ui::fmt_bytes(d.free_bytes), d.inodes_used)
}

/// Where the script runs: this box, or another through exec.
enum Target {
    Here,
    Box(Box<boxes::DevBox>),
}

async fn run_script(c: Option<&ptxp_api::Ctx>, t: &Target, script: &str) -> anyhow::Result<Report> {
    let r = match t {
        Target::Here => {
            let script = script.to_string();
            let o = tokio::task::spawn_blocking(move || std::process::Command::new("bash").arg("-c").arg(&script).output()).await??;
            exec::ExecResult { code: o.status.code().unwrap_or(1), stdout: String::from_utf8_lossy(&o.stdout).into(), stderr: String::from_utf8_lossy(&o.stderr).into() }
        }
        Target::Box(b) => {
            let c = c.expect("a box target has a context");
            // As dev (its login shell: pnpm's configured store); Docker through sudo.
            exec::run_long(c, b, &exec::as_dev(&format!("bash -c {}", exec::sh_quote(script))), &|_| {}, Duration::from_secs(3600)).await?
        }
    };
    let rep = Report::parse(&r.stdout);
    if rep.before.is_none() {
        return Err(CliError::new(format!("gc did not run: {}", r.tail(300))).into());
    }
    Ok(rep)
}

pub async fn run(g: &Global, a: GcArgs) -> anyhow::Result<i32> {
    let older = match a.older_than.as_deref() {
        Some(s) => parse_duration(s).ok_or_else(|| CliError::new(format!("{s:?} is not a duration")).hint("7d, 24h, 90m or 0").code(2))?,
        None => Opts::default().older_than_min,
    };
    let o = Opts { older_than_min: older, all_worktrees: a.all_worktrees };
    let here = crate::autopilot::on_box().then(|| std::env::var("PT_BOX").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| std::fs::read_to_string(spec::BOX_NAME_FILE).unwrap_or_default().trim().to_string()));
    let (c, target, name) = match (&a.name, &here) {
        (None, Some(h)) => (None, Target::Here, h.clone()),
        (Some(n), Some(h)) if n == h => (None, Target::Here, h.clone()),
        _ => {
            let c = crate::commands::ctx(g)?;
            let b = boxes::must(&c, a.name.as_deref()).await?;
            if !b.is_running() {
                return Err(CliError::new(format!("box {} is {}: gc runs on a running box", b.name, b.state)).hint(format!("ptxp up {}", b.name)).into());
            }
            let n = b.name.clone();
            (Some(c), Target::Box(Box::new(b)), n)
        }
    };
    let quiet = crate::commands::silent(g) || g.output == Output::Json;
    let ui = crate::ui::Ui::new(quiet, false, None);
    let tk = ui.task(format!("Looking at {name}"));
    let plan = run_script(c.as_ref(), &target, &script(Mode::Plan, &o, spec::WORK, &[])).await;
    tk.clear();
    let plan = plan?;
    let go: Vec<&Item> = plan.with("remove").collect();
    let (bytes, files) = plan.total("remove");
    if g.output == Output::Json && (a.dry_run || go.is_empty()) {
        json(&json!({ "box": name, "dry_run": true, "plan": plan }))?;
        return Ok(0);
    }
    if g.output != Output::Json {
        if go.is_empty() {
            ptxp_ui::note(&format!("{name}: nothing to remove"));
        } else {
            out(&table(&go))?;
            ptxp_ui::note(&format!("{name}: removing these frees about {} and {files} files (files also linked from elsewhere stay)", ptxp_ui::fmt_bytes(bytes)));
        }
        let kept = plan.kept_summary();
        if !kept.is_empty() {
            ptxp_ui::note(&format!("worktrees kept: {kept}"));
        }
        if let Some(d) = plan.before {
            ptxp_ui::note(&format!("{} now: {}", spec::WORK, df_line(&d)));
        }
    }
    if a.dry_run || go.is_empty() {
        return Ok(0);
    }
    if !a.yes && !crate::commands::confirm(g, &format!("remove these {} items on {name}?", go.len()), false)? {
        return Ok(1);
    }
    let allow: Vec<String> = go.iter().map(|i| i.path.clone()).collect();
    let tk = ui.task(format!("Cleaning {name}"));
    let done = run_script(c.as_ref(), &target, &script(Mode::Apply, &o, spec::WORK, &allow)).await;
    tk.clear();
    let done = done?;
    let (freed, gone) = done.total("removed");
    let failed: Vec<&Item> = done.with("failed").collect();
    if g.output == Output::Json {
        json(&json!({ "box": name, "dry_run": false, "plan": plan, "done": done }))?;
    } else {
        let removed: Vec<&Item> = done.with("removed").collect();
        if !removed.is_empty() {
            out(&table(&removed))?;
        }
        for f in &failed {
            ptxp_ui::warn(&format!("{}: {}", short_path(&f.path), f.reason));
        }
        let skipped = go.len().saturating_sub(removed.len() + failed.len());
        if skipped > 0 {
            ptxp_ui::note(&format!("{skipped} listed items changed since and were kept"));
        }
        ptxp_ui::note(&format!("{name}: removed {} items, {} and {gone} files", removed.len(), ptxp_ui::fmt_bytes(freed)));
        if let (Some(b), Some(x)) = (done.before, done.after) {
            ptxp_ui::note(&format!("{}: before {} · after {}", spec::WORK, df_line(&b), df_line(&x)));
        }
    }
    Ok(if failed.is_empty() { 0 } else { 1 })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use std::process::Command;

    #[test]
    fn durations() {
        assert_eq!(parse_duration("7d"), Some(10_080));
        assert_eq!(parse_duration("24h"), Some(1440));
        assert_eq!(parse_duration("90m"), Some(90));
        assert_eq!(parse_duration("0"), Some(0));
        assert_eq!(parse_duration("7"), None);
        assert_eq!(parse_duration("1w"), None);
        assert_eq!(duration_text(10_080), "7 days");
        assert_eq!(duration_text(1440), "day", "touched in the last day");
    }

    #[test]
    fn the_script_parses() {
        let s = script(Mode::Apply, &Opts::default(), "/work", &["/work/a b".into(), "it's".into()]);
        let o = Command::new("bash").arg("-n").arg("-c").arg(&s).output().unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    }

    #[test]
    fn a_report_reads_its_lines() {
        let r = Report::parse(
            "df\tbefore\t/work\t100\t50\t7\nwt\tremove\t/w/a\t10\t3\tclean, HEAD on origin/main\nwt\tkeep\t/w/b\t\t\tuncommitted changes\n\
             wt\tkeep\t/w/c\t\t\tin use: a process runs in it\nwt\tkeep\t/w/d\t\t\tuncommitted changes\ndocker\tremove\tdangling images\t\t4\tx\nnoise\n",
        );
        assert_eq!(r.before, Some(Df { used_bytes: 102_400, free_bytes: 51_200, inodes_used: 7 }));
        assert_eq!(r.total("remove"), (10_240, 3), "docker's count is not files");
        assert_eq!(r.kept_summary(), "2 uncommitted changes · 1 in use");
        assert_eq!(r.items[4].files, Some(4));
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
        work: std::path::PathBuf,
        repo: std::path::PathBuf,
    }

    /// /work/Projects/app with an origin, and agent worktrees in every state.
    fn fixture() -> Fx {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().canonicalize().unwrap();
        let work = root.join("work");
        let origin = root.join("origin.git");
        let repo = work.join("Projects/app");
        std::fs::create_dir_all(&repo).unwrap();
        git(&root, &["init", "-q", "--bare", origin.to_str().unwrap()]);
        git(&repo, &["init", "-q"]);
        std::fs::write(repo.join(".gitignore"), "node_modules/\n.env*\n").unwrap();
        std::fs::write(repo.join("a.txt"), "a").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-qm", "one"]);
        git(&repo, &["remote", "add", "origin", origin.to_str().unwrap()]);
        git(&repo, &["push", "-q", "origin", "main"]);
        let wts = repo.join(".claude/worktrees");
        let add = |name: &str| {
            let p = wts.join(name);
            git(&repo, &["worktree", "add", "-q", "-b", name, p.to_str().unwrap(), "main"]);
            p
        };
        // done: clean, on origin, with build output.
        let done = add("done");
        std::fs::create_dir_all(done.join("node_modules/x")).unwrap();
        std::fs::write(done.join("node_modules/x/i.js"), "1").unwrap();
        // dirty: an edit.
        std::fs::write(add("dirty").join("a.txt"), "changed").unwrap();
        // untracked: a new file.
        std::fs::write(add("untracked").join("new.txt"), "n").unwrap();
        // env: an ignored file worth keeping.
        std::fs::write(add("env").join(".env.local"), "K=v").unwrap();
        // copied: an ignored env file that is the main worktree's, byte for byte.
        std::fs::write(repo.join(".env.keys"), "K=1").unwrap();
        std::fs::write(add("copied").join(".env.keys"), "K=1").unwrap();
        // linked: an env file linked to the home's secrets (ptxp move): only the link goes.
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
        // busy: a process runs in it (PTXP_GC_CWDS).
        add("busy");
        // locked.
        let locked = add("locked");
        git(&repo, &["worktree", "lock", locked.to_str().unwrap()]);
        // A sibling worktree a person made: not an agent's.
        git(&repo, &["worktree", "add", "-q", "-b", "mine", work.join("Projects/app-mine").to_str().unwrap(), "main"]);
        // The user's backup and an old store nothing uses; the configured store.
        std::fs::create_dir_all(work.join(".ptxp-old-1/x")).unwrap();
        std::fs::create_dir_all(root.join("opt-store/v3/files")).unwrap();
        std::fs::write(root.join("opt-store/v3/files/f"), "f").unwrap();
        std::fs::create_dir_all(work.join(".cache/pnpm-store/v3")).unwrap();
        Fx { _d: d, work, repo }
    }

    fn run_in(fx: &Fx, mode: Mode, o: &Opts, allow: &[String], store_used_by_repo: bool) -> Report {
        let root = fx.work.parent().unwrap();
        let opt = root.join("opt-store");
        if store_used_by_repo {
            std::fs::create_dir_all(fx.repo.join("node_modules")).unwrap();
            std::fs::write(fx.repo.join("node_modules/.modules.yaml"), format!("hoistPattern: []\nstoreDir: {}/v3\n", opt.display())).unwrap();
        }
        let mut s = script(mode, o, fx.work.to_str().unwrap(), allow);
        // The fixture's stores instead of the box's.
        s = s.replacen(&format!("STORES={}", exec::sh_quote(&STORES.join(" "))), &format!("STORES={}", exec::sh_quote(&format!("{} {}/.cache/pnpm-store", opt.display(), fx.work.display()))), 1);
        let o = Command::new("bash")
            .arg("-c")
            .arg(&s)
            .env("PTXP_GC_STORE", fx.work.join(".cache/pnpm-store"))
            .env("PTXP_GC_CWDS", fx.repo.join(".claude/worktrees/busy/sub"))
            .env("PTXP_GC_SHARED", "0")
            .env("PTXP_GC_NO_SUDO", "1")
            .env("PTXP_GC_NO_DOCKER", "1")
            .env("PATH", format!("{}:/usr/bin:/bin:/usr/sbin:/sbin", std::env::var("PATH").unwrap_or_default()))
            .env("HOME", root)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        Report::parse(&String::from_utf8_lossy(&o.stdout))
    }

    fn why(r: &Report, name: &str) -> (String, String) {
        let i = r.items.iter().find(|i| i.kind == "wt" && i.path.ends_with(name)).unwrap_or_else(|| panic!("{name} not in {r:#?}"));
        (i.action.clone(), i.reason.clone())
    }

    #[test]
    fn only_finished_worktrees_and_an_unused_store_go() {
        let fx = fixture();
        let now = Opts { older_than_min: 0, all_worktrees: false };
        let plan = run_in(&fx, Mode::Plan, &now, &[], false);
        assert_eq!(why(&plan, "/done").0, "remove", "{plan:#?}");
        assert!(why(&plan, "/done").1.starts_with("clean, HEAD on origin/"));
        assert_eq!(why(&plan, "/dirty"), ("keep".into(), "uncommitted changes".into()));
        assert_eq!(why(&plan, "/untracked"), ("keep".into(), "uncommitted changes".into()));
        assert_eq!(why(&plan, "/env"), ("keep".into(), "ignored file worth keeping: .env.local".into()));
        assert_eq!(why(&plan, "/copied").0, "remove", "a copy of the main worktree's env file is no data of its own");
        assert_eq!(why(&plan, "/linked").0, "remove", "a link out of the worktree is not its data");
        assert_eq!(why(&plan, "/drifted"), ("keep".into(), "ignored file worth keeping: .env.keys".into()));
        assert_eq!(why(&plan, "/ahead"), ("keep".into(), "commits not on any remote".into()));
        assert_eq!(why(&plan, "/busy"), ("keep".into(), "in use: a process runs in it".into()));
        assert_eq!(why(&plan, "/locked"), ("keep".into(), "locked".into()));
        assert_eq!(why(&plan, "/app-mine").0, "keep", "a person's worktree stays by default");
        assert!(!plan.items.iter().any(|i| i.path.ends_with("/app")), "the main worktree is never an item");
        assert!(!plan.items.iter().any(|i| i.path.contains(".ptxp-old")));
        let store = |r: &Report, a: &str| r.items.iter().filter(|i| i.kind == "store" && i.action == a).map(|i| i.path.clone()).collect::<Vec<_>>();
        assert!(store(&plan, "remove").iter().any(|p| p.ends_with("/opt-store")), "{plan:#?}");
        assert!(store(&plan, "keep").iter().any(|p| p.ends_with("/.cache/pnpm-store")), "the configured store stays");
        assert!(plan.before.is_some() && plan.after.is_some());
        // Recently touched: kept by the default age.
        let aged = run_in(&fx, Mode::Plan, &Opts::default(), &[], false);
        assert!(why(&aged, "/done").1.starts_with("touched in the last 7 days"));
        // --all-worktrees: the person's clean worktree too.
        let all = run_in(&fx, Mode::Plan, &Opts { older_than_min: 0, all_worktrees: true }, &[], false);
        assert_eq!(why(&all, "/app-mine").0, "remove");

        // Apply removes only what was allowed, and re-checks it: `done`
        // gained an edit after the plan, so it stays.
        let allow: Vec<String> = plan.with("remove").map(|i| i.path.clone()).collect();
        let done = fx.repo.join(".claude/worktrees/done");
        std::fs::write(done.join("a.txt"), "late edit").unwrap();
        let r = run_in(&fx, Mode::Apply, &now, &allow, false);
        assert!(done.join("a.txt").exists(), "an edit made after the plan is kept");
        assert_eq!(why(&r, "/done"), ("keep".into(), "uncommitted changes".into()));
        assert_eq!(why(&r, "/linked").0, "removed");
        assert!(!fx.work.parent().unwrap().join("opt-store").exists(), "the unused store is gone");
        assert!(fx.work.join(".cache/pnpm-store").exists());
        // Revert the edit: now it goes, and its branch stays.
        git(&done, &["checkout", "--", "a.txt"]);
        let r = run_in(&fx, Mode::Apply, &now, &allow, false);
        assert_eq!(why(&r, "/done").0, "removed");
        assert!(!done.exists());
        assert_eq!(git(&fx.repo, &["branch", "--list", "done"]), "done", "the branch is kept");
        assert_eq!(std::fs::read_to_string(fx.work.parent().unwrap().join("secrets/linked.env")).unwrap(), "K=3", "a link's target stays");
        for keep in ["dirty", "untracked", "env", "drifted", "ahead", "busy", "locked"] {
            assert!(fx.repo.join(".claude/worktrees").join(keep).exists(), "{keep} kept");
        }
        assert!(fx.work.join("Projects/app-mine").exists() && fx.work.join(".ptxp-old-1/x").exists());
    }

    #[test]
    fn a_store_a_node_modules_was_installed_from_stays() {
        let fx = fixture();
        let plan = run_in(&fx, Mode::Plan, &Opts { older_than_min: 0, all_worktrees: false }, &[], true);
        let s = plan.items.iter().find(|i| i.kind == "store" && i.path.ends_with("/opt-store")).unwrap();
        assert_eq!(s.action, "keep");
        assert!(s.reason.starts_with("used by ") && s.reason.ends_with("/Projects/app/node_modules"), "{}", s.reason);
    }

    #[test]
    fn a_shared_work_keeps_every_worktree() {
        let fx = fixture();
        let mut s = script(Mode::Plan, &Opts { older_than_min: 0, all_worktrees: true }, fx.work.to_str().unwrap(), &[]);
        s = format!("PTXP_GC_SHARED=1\n{s}");
        let o = Command::new("bash").arg("-c").arg(&s).env("PTXP_GC_STORE", "").env("PTXP_GC_NO_SUDO", "1").env("PTXP_GC_NO_DOCKER", "1").output().unwrap();
        let r = Report::parse(&String::from_utf8_lossy(&o.stdout));
        let wts: Vec<&Item> = r.items.iter().filter(|i| i.kind == "wt").collect();
        assert_eq!(wts.len(), 1);
        assert!(wts[0].reason.starts_with("shared /work"));
    }
}
