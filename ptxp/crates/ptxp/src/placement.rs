//! Where each byte lives on a box, by itself (docs/internal/storage-classes.md).
//!
//! Why: on 2026-11-04 the founder's box froze three times, each time under a
//! burst of small-file writes (installs, a worktree's build output, cargo),
//! while its saved, versioned `/work` was 92% full and its 100 GB scratch
//! disk was empty. Every rebuildable byte on a saved disk costs commit
//! bandwidth, RPO and space, and makes a freeze likelier.
//!
//! The rules are one bash script ([`SCRIPT`], `placement.sh`), run as root:
//! - **ensure** ([`ensure_now`]): at box start, before dockerd, the agent's
//!   session restore and any window ([`crate::image::ensure_box_services`]),
//!   the deps filesystem and every recorded bind mount, so a worktree "just
//!   works" after a restart. Seconds.
//! - **scan** ([`keep_placed`], every [`SCAN_EVERY`] in `ptxp agent`, and
//!   [`after_git`] right after `git worktree add` / `git clone`): new
//!   rebuildable folders mounted from the deps filesystem before anything
//!   installs into them, existing ones moved there (copy, check, swap),
//!   placements of removed worktrees freed, and after a start on an empty
//!   scratch disk one dependency install at a time in the background.
//!
//! Nothing is placed that git tracks or does not ignore, or that a `keep`
//! rule names (`ptxp work keep <path>`, `/work/.pt/storage-rules`).

use crate::output::{json, out, Output};
use ptxp_api::{spec, CliError};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// The box side (bash, root).
pub const SCRIPT: &str = include_str!("placement.sh");

/// Rules a user or agent sets, one per line: `keep <path>`, `scratch <path>`, `off`, `on`.
pub const RULES: &str = "/work/.pt/storage-rules";
/// The placements, `link<TAB>target<TAB>kind` (written by the script; saved with /work).
pub const PLACED: &str = "/work/.pt/placed";
/// Written by the image (setup.sh) on boxes made with these rules: placement
/// is on from the start. A box set up before it runs placement only once
/// [`EXISTING_BOXES`] is on, or its rules say `on`.
pub const MARKER: &str = "/etc/pt-experience/placement";
/// Existing boxes move their rebuildable data by themselves. Off until the
/// founder approves the rules for boxes already running (main2 among them).
pub const EXISTING_BOXES: bool = false;
/// The last scan's lines, for `ptxp work placement` and the box context.
pub const LAST: &str = "/run/pt/placement.txt";
/// How often the agent scans while there is work (folders moving or waiting).
pub const SCAN_EVERY: Duration = Duration::from_secs(60);
/// How often otherwise: a scan walks every worktree's source tree (main2: 57
/// of them), and new checkouts are placed by the git wrapper at once.
pub const SCAN_IDLE: Duration = Duration::from_secs(600);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Ensure,
    Scan,
    Plan,
}

impl Mode {
    fn as_str(self) -> &'static str {
        match self {
            Mode::Ensure => "ensure",
            Mode::Scan => "scan",
            Mode::Plan => "plan",
        }
    }
}

/// One decision the script printed.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct Line {
    pub action: String,
    pub path: String,
    pub detail: String,
}

/// The script's `place<TAB>action<TAB>path<TAB>detail` lines.
pub fn parse(stdout: &str) -> Vec<Line> {
    stdout
        .lines()
        .filter_map(|l| {
            let mut f = l.splitn(4, '\t');
            (f.next()? == "place").then_some(())?;
            Some(Line { action: f.next()?.to_string(), path: f.next()?.to_string(), detail: f.next().unwrap_or("").to_string() })
        })
        .collect()
}

/// Folders moved off /work per scan: more while /work is filling (a move
/// frees the saved disk; each is a copy to the scratch disk).
pub fn max_migrate(work_used_pct: Option<u32>) -> u32 {
    match work_used_pct.unwrap_or(0) {
        p if p >= 95 => 8,
        p if p >= 85 => 4,
        _ => 2,
    }
}

/// The script with its header. `only`: scan only the worktree(s) under it.
/// `checkouts`: the list [`crate::workscan::write_list`] wrote.
pub fn script(mode: Mode, only: Option<&str>, migrate: bool, checkouts: Option<&Path>, max_migrate: u32) -> String {
    let q = |s: &str| format!("'{}'", s.replace('\'', r"'\''"));
    format!(
        "MODE={} WORK={} SCR={} PT_USER=dev ONLY={} MIGRATE={} CHECKOUTS={} MAX_MIGRATE={}\n{}\n{}\n{}",
        mode.as_str(),
        spec::WORK,
        spec::SCRATCH,
        q(only.unwrap_or("")),
        u8::from(migrate),
        q(&checkouts.map(|p| p.to_string_lossy().into_owned()).unwrap_or_default()),
        max_migrate,
        crate::workscan::PACE_SH,
        crate::workscan::REBUILDABLE_SH,
        SCRIPT
    )
}

/// Placement runs on this box: it has a scratch disk, /work is its own,
/// and the box is new (the marker) or the rules or [`EXISTING_BOXES`] say so.
/// A rules line `off` wins over everything (the script reads it too).
pub fn enabled() -> bool {
    enabled_with(Path::new(MARKER).exists(), &std::fs::read_to_string(RULES).unwrap_or_default(), EXISTING_BOXES)
}

pub fn enabled_with(marker: bool, rules: &str, existing: bool) -> bool {
    let has = |w: &str| rules.lines().any(|l| l.trim() == w);
    if has("off") {
        return false;
    }
    marker || existing || has("on")
}

/// Run the script here (root through `sudo -n` for the dev user), at the
/// lowest priority for a scan, bounded in time. Scans and plans read the
/// checkouts from a list found without walking /work (workscan.rs); the
/// caller holds [`crate::workscan::LOCK`] for a full scan.
pub fn run(mode: Mode, only: Option<&str>) -> anyhow::Result<Vec<Line>> {
    let list = (mode != Mode::Ensure).then(|| checkout_list(only)).flatten();
    let max = max_migrate(crate::workscan::used_pct(Path::new(spec::WORK)));
    let s = script(mode, only, true, list.as_deref(), max);
    let r = run_script(mode, s);
    if let Some(l) = list.filter(|_| only.is_some()) {
        let _ = std::fs::remove_file(l);
    }
    r
}

/// The checkout list for a run: every checkout (the shared file), or for
/// `only` the repository of that one checkout (a file of its own: a scan
/// may be reading the shared one).
fn checkout_list(only: Option<&str>) -> Option<PathBuf> {
    let work = Path::new(spec::WORK);
    match only {
        None => crate::workscan::write_list(work, Path::new(crate::workscan::LIST)).ok().map(|_| PathBuf::from(crate::workscan::LIST)),
        Some(o) => {
            let list = crate::workscan::checkouts_of(Path::new(o));
            let p = Path::new(ptxp_link::agent_context::DIR).join(format!("checkouts.{}.tsv", std::process::id()));
            std::fs::write(&p, crate::workscan::render(&list)).ok().map(|_| p)
        }
    }
}

fn run_script(mode: Mode, s: String) -> anyhow::Result<Vec<Line>> {
    let root = unsafe { libc::geteuid() } == 0;
    let has = |b: &str| ["/usr/bin", "/bin", "/usr/local/bin"].iter().any(|d| Path::new(d).join(b).exists());
    let mut argv: Vec<String> = Vec::new();
    if !root {
        argv.extend(["sudo", "-n"].map(String::from));
    }
    if mode == Mode::Scan {
        if has("nice") {
            argv.extend(["nice", "-n", "10"].map(String::from));
        }
        if has("ionice") {
            argv.extend(["ionice", "-c", "2", "-n", "7"].map(String::from));
        }
    }
    let secs = if mode == Mode::Ensure { "120" } else { "3600" };
    if has("timeout") {
        argv.extend(["timeout", "--kill-after=10", secs].map(String::from));
    }
    argv.extend(["bash".into(), "-c".into(), s]);
    let o = std::process::Command::new(&argv[0]).args(&argv[1..]).current_dir("/").stdin(std::process::Stdio::null()).output()?;
    let lines = parse(&String::from_utf8_lossy(&o.stdout));
    if !o.status.success() && lines.is_empty() {
        let e = String::from_utf8_lossy(&o.stderr);
        return Err(CliError::new(format!("placement did not run: {}", e.trim().chars().take(300).collect::<String>())).into());
    }
    Ok(lines)
}

/// At box start, before anything that could write a placed folder: every
/// recorded mount back. Best-effort, silent, a few seconds.
pub fn ensure_now() {
    if !Path::new(spec::SCRATCH).is_dir() || !Path::new(PLACED).exists() || !enabled() {
        return;
    }
    let _ = run(Mode::Ensure, None);
}

/// The scan lock for a command a person runs: waits (saying so) for a
/// running placement scan or cleanup pass, up to an hour.
pub fn wait_for_lock() -> anyhow::Result<crate::workscan::Held> {
    let p = Path::new(crate::workscan::LOCK);
    if let Some(l) = crate::workscan::try_lock(p)? {
        return Ok(l);
    }
    ptxp_ui::note("waiting for the running scan of /work (placement or cleanup; one at a time)");
    crate::workscan::lock_within(p, Duration::from_secs(3600))?.ok_or_else(|| CliError::new("a scan of /work has run for over an hour; try again later").into())
}

/// One line for the box context and status: what the last scan did.
pub fn summary(lines: &[Line]) -> Option<String> {
    let n = |a: &str| lines.iter().filter(|l| l.action == a).count();
    let (placed, moved, back, freed, pending) = (n("placed") + n("mounted"), n("moved"), n("rehydrated"), n("freed"), n("pending"));
    if placed + moved + back + freed + pending == 0 {
        return None;
    }
    let mut parts = Vec::new();
    if moved > 0 {
        parts.push(format!("moved {moved} rebuildable folder{} off the saved disk", if moved == 1 { "" } else { "s" }));
    }
    if placed > 0 {
        parts.push(format!("{placed} on the scratch disk"));
    }
    if back > 0 {
        parts.push(format!("reinstalled {back}"));
    }
    if freed > 0 {
        parts.push(format!("freed {freed} of removed worktrees"));
    }
    if pending > 0 {
        parts.push(format!("{pending} waiting for a later scan"));
    }
    Some(parts.join(", "))
}

/// Whether the next scan comes soon: something moved, waits or came back.
pub fn busy_scan(lines: &[Line]) -> bool {
    lines.iter().any(|l| matches!(l.action.as_str(), "moved" | "pending" | "placed" | "rehydrated" | "failed" | "remade" | "made"))
}

/// The agent's loop: a scan at start, then every [`SCAN_EVERY`] while there
/// is work and every [`SCAN_IDLE`] when there is none.
pub async fn keep_placed() {
    let mut wait = Duration::ZERO;
    loop {
        tokio::time::sleep(wait).await;
        wait = SCAN_EVERY;
        if !Path::new(spec::SCRATCH).is_dir() || !enabled() {
            continue;
        }
        // One scan of /work at a time: the cleanup's pass holds it now.
        let lock = match crate::workscan::try_lock(Path::new(crate::workscan::LOCK)) {
            Ok(Some(l)) => l,
            Ok(None) => continue,
            Err(e) => {
                eprintln!("placement: the scan lock: {e}");
                continue;
            }
        };
        let t0 = std::time::Instant::now();
        let r = tokio::time::timeout(Duration::from_secs(3700), tokio::task::spawn_blocking(|| run(Mode::Scan, None))).await;
        drop(lock);
        let took = t0.elapsed();
        match r {
            Ok(Ok(Ok(lines))) => {
                if !busy_scan(&lines) {
                    wait = SCAN_IDLE;
                }
                let text: String = lines.iter().map(|l| format!("{}\t{}\t{}\n", l.action, l.path, l.detail)).collect();
                if std::fs::write(LAST, &text).is_err() && ptxp_link::agent_context::ensure_dir() {
                    let _ = std::fs::write(LAST, &text);
                }
                match summary(&lines) {
                    Some(s) => eprintln!("placement: {s} (scan {:.1} s)", took.as_secs_f64()),
                    // A quiet scan that still took long is worth a line: something walks.
                    None if took >= Duration::from_secs(30) => eprintln!("placement: nothing to do (scan {:.1} s)", took.as_secs_f64()),
                    None => {}
                }
            }
            Ok(Ok(Err(e))) => eprintln!("placement: {e:#}"),
            Ok(Err(e)) => eprintln!("placement: {e}"),
            Err(_) => eprintln!("placement: a scan ran past an hour"),
        }
    }
}

/// `ptxp git-placed <git args>` (the git wrapper, after a `git clone` or a
/// `git worktree add` that succeeded): the new checkout's rebuildable
/// folders placed before anything installs into them. Always exits 0.
pub fn after_git(argv: &[String]) -> i32 {
    let Ok(cwd) = std::env::current_dir() else { return 0 };
    let Some(p) = new_checkout(argv, &cwd) else { return 0 };
    if !p.starts_with(spec::WORK) || !enabled() {
        return 0;
    }
    let _ = run(Mode::Scan, Some(&p.to_string_lossy()));
    0
}

/// The folder a `git clone` or `git worktree add` made, from its arguments.
pub fn new_checkout(argv: &[String], cwd: &Path) -> Option<PathBuf> {
    let inv = crate::gitnet::parse(argv, cwd)?;
    // Options that take a value, so their value is no path.
    let valued = |a: &str| {
        matches!(
            a,
            "-b" | "-B" | "--reason" | "--template" | "-o" | "--origin" | "--branch" | "-u" | "--upload-pack" | "--reference" | "--reference-if-able" | "--separate-git-dir" | "--depth" | "--shallow-since" | "--shallow-exclude" | "-c" | "--config" | "--server-option" | "-j" | "--jobs" | "--filter" | "--bundle-uri" | "--ref-format"
        )
    };
    let positional = |args: &[String]| -> Vec<String> {
        let mut v = Vec::new();
        let mut skip = false;
        let mut dashdash = false;
        for a in args {
            if skip {
                skip = false;
                continue;
            }
            if !dashdash && a == "--" {
                dashdash = true;
                continue;
            }
            if !dashdash && a.starts_with('-') {
                skip = valued(a);
                continue;
            }
            v.push(a.clone());
        }
        v
    };
    let rel = match inv.sub.as_str() {
        "worktree" if inv.args.first().map(String::as_str) == Some("add") => positional(&inv.args[1..]).into_iter().next()?,
        "clone" => {
            let pos = positional(&inv.args);
            match pos.len() {
                0 => return None,
                1 => {
                    let u = pos[0].trim_end_matches('/');
                    let base = u.rsplit(['/', ':']).next()?;
                    base.strip_suffix(".git").unwrap_or(base).to_string()
                }
                _ => pos[1].clone(),
            }
        }
        _ => return None,
    };
    let p = Path::new(&rel);
    Some(if p.is_absolute() { p.to_path_buf() } else { inv.cwd.join(p) })
}

/// Before `git worktree remove <path>`: its placed folders unmounted (lazily)
/// so git can delete the worktree; their targets are freed by the next scan.
pub fn release_under(path: &Path) {
    let Ok(mi) = std::fs::read_to_string("/proc/self/mountinfo") else { return };
    let base = path.to_string_lossy().trim_end_matches('/').to_string();
    let mut under: Vec<String> = mi.lines().filter_map(|l| l.split(' ').nth(4)).filter(|m| m.starts_with(&format!("{base}/"))).map(String::from).collect();
    if under.is_empty() {
        return;
    }
    under.sort_by_key(|m| std::cmp::Reverse(m.len()));
    let root = unsafe { libc::geteuid() } == 0;
    for m in under {
        let mut c = if root { std::process::Command::new("umount") } else {
            let mut c = std::process::Command::new("sudo");
            c.args(["-n", "umount"]);
            c
        };
        let _ = c.args(["-l", &m]).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status();
    }
}

// ── `ptxp work keep|scratch|placement` ───────────────────────────────────────

/// Add a rule line (`keep <path>` / `scratch <path>`), once.
pub fn add_rule(rules: &Path, kind: &str, path: &Path) -> std::io::Result<bool> {
    let line = format!("{kind} {}", path.display());
    let cur = std::fs::read_to_string(rules).unwrap_or_default();
    if cur.lines().any(|l| l.trim() == line) {
        return Ok(false);
    }
    // keep and scratch for one path exclude each other: the new one wins.
    let other = if kind == "keep" { "scratch" } else { "keep" };
    let drop = format!("{other} {}", path.display());
    let mut s: String = cur.lines().filter(|l| l.trim() != drop).map(|l| format!("{l}\n")).collect();
    s.push_str(&line);
    s.push('\n');
    if let Some(d) = rules.parent() {
        std::fs::create_dir_all(d)?;
    }
    std::fs::write(rules, s)?;
    Ok(true)
}

/// `ptxp work keep <path>`: on the saved disk from now on (a placed folder
/// is put back by copying it there, at once). `ptxp work scratch <path>`:
/// one more ignored, untracked folder on the scratch disk.
pub async fn rule_cmd(g: &crate::cli::Global, kind: &str, path: Option<String>) -> anyhow::Result<i32> {
    let p = match path {
        Some(p) => std::fs::canonicalize(&p).unwrap_or_else(|_| PathBuf::from(&p)),
        None => std::env::current_dir()?,
    };
    if !p.starts_with(spec::WORK) {
        return Err(CliError::new(format!("{} is not under {}: only /work is placed", p.display(), spec::WORK)).code(2).into());
    }
    let added = add_rule(Path::new(RULES), kind, &p)?;
    if kind == "keep" {
        unplace(&p)?;
    }
    let lines = tokio::task::spawn_blocking(|| -> anyhow::Result<Vec<Line>> {
        let _lock = wait_for_lock()?;
        run(Mode::Scan, None)
    })
    .await??;
    if g.output == Output::Json {
        json(&serde_json::json!({ "rule": kind, "path": p, "added": added, "scan": lines }))?;
    } else {
        let what = if kind == "keep" { "stays as it is: on the saved disk (/work), never cleaned up" } else { "goes on the scratch disk (rebuilt after a move)" };
        out(&format!("{} {what}{}\n", p.display(), if added { "" } else { " (already)" }))?;
    }
    Ok(0)
}

/// A placed folder under `p` back on the saved disk: copied into a real
/// folder, then the mount dropped. Only for a keep rule (the user asked).
fn unplace(p: &Path) -> anyhow::Result<()> {
    let placed = std::fs::read_to_string(PLACED).unwrap_or_default();
    let base = p.to_string_lossy().trim_end_matches('/').to_string();
    for l in placed.lines() {
        let mut f = l.split('\t');
        let (Some(link), Some(_)) = (f.next(), f.next()) else { continue };
        if !(link == base || link.starts_with(&format!("{base}/"))) {
            continue;
        }
        let q = |s: &str| format!("'{}'", s.replace('\'', r"'\''"));
        let sh = format!(
            "set -e; l={l}; t=$(mktemp -d \"$(dirname \"$l\")/.ptxp-keep.XXXXXX\"); cp -a \"$l/.\" \"$t/\"; umount -l \"$l\"; rmdir \"$l\"; mv \"$t\" \"$l\"; chown dev:dev \"$l\"; \
             awk -F '\\t' -v p=\"$l\" '$1 != p' {m} > {m}.new && mv {m}.new {m}",
            l = q(link),
            m = PLACED
        );
        let root = unsafe { libc::geteuid() } == 0;
        let st = if root { std::process::Command::new("sh").args(["-c", &sh]).status()? } else { std::process::Command::new("sudo").args(["-n", "sh", "-c", &sh]).status()? };
        if !st.success() {
            return Err(CliError::new(format!("could not bring {link} back to the saved disk")).into());
        }
    }
    Ok(())
}

/// `ptxp work placement [--plan]`: what is where on this box.
pub async fn show(g: &crate::cli::Global, plan: bool) -> anyhow::Result<i32> {
    if !Path::new(spec::SCRATCH).is_dir() {
        out("this box has no scratch disk: everything is on the saved disks\n")?;
        return Ok(0);
    }
    let lines = if plan {
        tokio::task::spawn_blocking(|| -> anyhow::Result<Vec<Line>> {
            let _lock = wait_for_lock()?;
            run(Mode::Plan, None)
        })
        .await??
    } else {
        std::fs::read_to_string(LAST).unwrap_or_default().lines().filter_map(|l| {
            let mut f = l.splitn(3, '\t');
            Some(Line { action: f.next()?.into(), path: f.next()?.into(), detail: f.next().unwrap_or("").into() })
        }).collect()
    };
    let placed = std::fs::read_to_string(PLACED).unwrap_or_default();
    if g.output == Output::Json {
        json(&serde_json::json!({ "enabled": enabled(), "placed": placed.lines().collect::<Vec<_>>(), "last": lines }))?;
        return Ok(0);
    }
    let mut s = format!("placement {} · rules {RULES}\n", if enabled() { "on" } else { "off" });
    for l in placed.lines() {
        let mut f = l.split('\t');
        if let (Some(link), Some(_), Some(kind)) = (f.next(), f.next(), f.next()) {
            s.push_str(&format!("  scratch  {link}  ({kind})\n"));
        }
    }
    for l in &lines {
        if l.action != "placed" && l.action != "mounted" {
            s.push_str(&format!("  {:<8} {}  {}\n", l.action, l.path, l.detail));
        }
    }
    out(&s)?;
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lines_parse_and_summarize() {
        let l = parse("noise\nplace\tmoved\t/work/a/node_modules\tnode_modules, 10 KB\nplace\tplaced\t/work/a/.next\tnext\nplace\tpending\t/work/b/node_modules\ta build\n");
        assert_eq!(l.len(), 3);
        assert_eq!(l[0], Line { action: "moved".into(), path: "/work/a/node_modules".into(), detail: "node_modules, 10 KB".into() });
        assert_eq!(summary(&l).unwrap(), "moved 1 rebuildable folder off the saved disk, 1 on the scratch disk, 1 waiting for a later scan");
        assert_eq!(summary(&parse("place\tkeep\t/work/x\tnot ignored\n")), None);
    }

    #[test]
    fn the_script_parses_and_moves_more_while_work_fills() {
        for m in [Mode::Ensure, Mode::Scan, Mode::Plan] {
            let s = script(m, Some("/work/it's"), true, Some(Path::new("/run/pt/checkouts.tsv")), 2);
            let o = std::process::Command::new("bash").arg("-n").arg("-c").arg(&s).output().unwrap();
            assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        }
        assert_eq!((max_migrate(None), max_migrate(Some(84)), max_migrate(Some(85)), max_migrate(Some(97))), (2, 2, 4, 8));
    }

    /// A build or install holds back moves in its own checkout only.
    #[test]
    #[cfg(target_os = "linux")]
    fn a_build_holds_back_only_its_own_checkout() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join(".pt")).unwrap();
        let procs = d.path().join("procs");
        let f = SCRIPT.find("busy() {").unwrap();
        let body = &SCRIPT[f..SCRIPT.find("\n# ── the deps filesystem").unwrap()];
        let busy = |list: &str, root: &str| {
            std::fs::write(&procs, list).unwrap();
            let _ = std::fs::remove_file(d.path().join(".pt").join("busy.x"));
            let sh = format!("SCR={}; {}\nbusy {root}", d.path().display(), body.replace("busy.$$", "busy.x"));
            std::process::Command::new("bash").arg("-c").arg(sh).env("PTXP_PLACE_PROCS", &procs).status().unwrap().success()
        };
        let list = "/work/app-a/web\tpnpm install \n/home/dev\tcargo build --manifest-path /work/app-b/Cargo.toml\n/work/app-c\tnext dev \n/work/app-d\tvim notes \n";
        assert!(busy(list, "/work/app-a"), "an install with its cwd in it");
        assert!(busy(list, "/work/app-b"), "a build naming it on its command line");
        assert!(!busy(list, "/work/app-c"), "a dev server is no build");
        assert!(!busy(list, "/work/app-d") && !busy(list, "/work/app"), "nothing runs in it (and app is not app-a)");
        assert!(busy(list, ""), "anywhere: yes");
        assert!(!busy("/work/x\tvim y \n", ""), "nothing anywhere");
    }

    /// A pnpm node_modules is installed again, never copied, and only with
    /// no process in its worktree (cwd, open file or command line).
    #[test]
    #[cfg(target_os = "linux")]
    fn a_pnpm_node_modules_is_reinstalled_never_copied_and_only_with_nobody_in_it() {
        let place = &SCRIPT[SCRIPT.find("\nplace() {").unwrap()..];
        let (pnpm, copy) = (place.find("reinstall \"$r\" \"$p\" \"$tgt\" \"$bo\"; return").unwrap(), place.find("cp -a --reflink").unwrap());
        assert!(pnpm < copy, "the pnpm branch returns before any copy");
        let re = &SCRIPT[SCRIPT.find("\nreinstall() {").unwrap()..];
        let re = &re[..re.find("\n}\n").unwrap()];
        assert!(!re.contains("cp "), "reinstall never copies");
        assert!(re.find("procs_in \"$r\"").unwrap() < re.find("mv \"$p\" \"$t\"").unwrap(), "nobody in it, checked before anything moves");
        assert!(re.contains("--store-dir '$DEPS/store'"), "from the store on the deps filesystem");
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join(".pt")).unwrap();
        let list = d.path().join("paths");
        let f = SCRIPT.find("procs_in() {").unwrap();
        let body = &SCRIPT[f..f + SCRIPT[f..].find("\n}\n").unwrap() + 3];
        let inside = |paths: &str, root: &str| {
            std::fs::write(&list, paths).unwrap();
            let _ = std::fs::remove_file(d.path().join(".pt/procs.x"));
            let sh = format!("SCR={}; {}\nprocs_in {root}", d.path().display(), body.replace("procs.$$", "procs.x"));
            std::process::Command::new("bash").arg("-c").arg(sh).env("PTXP_PLACE_PROCPATHS", &list).status().unwrap().success()
        };
        let paths = "/work/app-a/web\n/work/app-b/node_modules/.bin/next\n/work/app-c2\n";
        assert!(inside(paths, "/work/app-a") && inside(paths, "/work/app-b"));
        assert!(!inside(paths, "/work/app-c") && !inside(paths, "/work/app-d"));
    }

    #[test]
    fn scans_come_soon_only_while_there_is_work() {
        assert!(busy_scan(&parse("place\tpending\t/work/a/node_modules\ta build\n")));
        assert!(!busy_scan(&parse("place\tkeep\t/work/a/dist\tnot ignored\nplace\tmounted\t/work/a/node_modules\tnode_modules\n")));
    }

    #[test]
    fn enabled_needs_a_new_box_or_a_yes_and_off_always_wins() {
        assert!(enabled_with(true, "", false));
        assert!(!enabled_with(false, "", false), "an existing box waits for the founder's go");
        assert!(enabled_with(false, "keep /work/x\non\n", false));
        assert!(enabled_with(false, "", true));
        assert!(!enabled_with(true, "off\n", true));
    }

    #[test]
    fn the_new_checkout_of_clone_and_worktree_add() {
        let cwd = Path::new("/work/suna");
        let a = |s: &str| s.split(' ').map(String::from).collect::<Vec<_>>();
        assert_eq!(new_checkout(&a("worktree add ../suna-x"), cwd), Some(PathBuf::from("/work/suna/../suna-x")));
        assert_eq!(new_checkout(&a("worktree add -b feat /work/wt dev"), cwd), Some(PathBuf::from("/work/wt")));
        assert_eq!(new_checkout(&a("-C /work clone https://github.com/kortix-ai/suna.git"), cwd), Some(PathBuf::from("/work/suna")));
        assert_eq!(new_checkout(&a("clone --depth 1 git@github.com:o/r.git dest"), cwd), Some(PathBuf::from("/work/suna/dest")));
        assert_eq!(new_checkout(&a("worktree list"), cwd), None);
        assert_eq!(new_checkout(&a("status"), cwd), None);
    }

    #[test]
    fn rules_are_added_once_and_keep_replaces_scratch() {
        let d = tempfile::tempdir().unwrap();
        let r = d.path().join("rules");
        assert!(add_rule(&r, "scratch", Path::new("/work/a/out")).unwrap());
        assert!(!add_rule(&r, "scratch", Path::new("/work/a/out")).unwrap());
        assert!(add_rule(&r, "keep", Path::new("/work/a/out")).unwrap());
        assert_eq!(std::fs::read_to_string(&r).unwrap(), "keep /work/a/out\n");
    }

    /// The script's plan on a real git repository (no root, no mounts): what
    /// it would place, and what it never touches.
    #[test]
    #[cfg(target_os = "linux")]
    fn the_plan_places_only_ignored_untracked_rebuildable_folders() {
        if std::process::Command::new("git").arg("--version").output().is_err() {
            return;
        }
        let d = tempfile::tempdir().unwrap();
        let work = d.path().join("work");
        let r = work.join("app");
        std::fs::create_dir_all(r.join("web")).unwrap();
        std::fs::create_dir_all(r.join("dist")).unwrap();
        std::fs::create_dir_all(r.join("vendored/node_modules")).unwrap();
        for (f, s) in [
            ("package.json", "{}"),
            ("pnpm-lock.yaml", "lockfileVersion: '6.0'\n"),
            ("web/next.config.mjs", ""),
            ("web/package.json", "{}"),
            ("Cargo.toml", "[workspace]\n"),
            ("vendored/pnpm-lock.yaml", ""),
            ("vendored/node_modules/keep.js", "1"),
            (".gitignore", "node_modules/\n.next/\ntarget/\n!vendored/node_modules/\n"),
        ] {
            std::fs::write(r.join(f), s).unwrap();
        }
        let git = |args: &[&str]| assert!(std::process::Command::new("git").args(args).current_dir(&r).output().unwrap().status.success());
        git(&["init", "-q"]);
        git(&["add", "-A"]);
        git(&["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "x"]);
        // A mountinfo that has the scratch disk, so the script runs.
        let mi = d.path().join("mountinfo");
        let scr = d.path().join("scratch");
        std::fs::create_dir_all(&scr).unwrap();
        std::fs::write(&mi, format!("1 0 0:1 / {} rw - ext4 x rw\n", scr.display())).unwrap();
        let s = &format!("{}\n{}\n{SCRIPT}", crate::workscan::PACE_SH, crate::workscan::REBUILDABLE_SH);
        // The checkouts as the agent lists them (git's registry, no walk).
        let list = d.path().join("checkouts.tsv");
        crate::workscan::write_list(&work, &list).unwrap();
        assert!(std::fs::read_to_string(&list).unwrap().contains(&format!("main\t{}/.git\t{}\t", r.display(), r.display())));
        let o = std::process::Command::new("bash")
            .args(["-c", s])
            .env("CHECKOUTS", &list)
            .env("MODE", "plan")
            .env("WORK", &work)
            .env("SCR", &scr)
            .env("PT_USER", whoami())
            .env("PT_MOUNTINFO", &mi)
            .env("PTXP_PLACE_NO_XFS", "1")
            .output()
            .unwrap();
        let lines = parse(&String::from_utf8_lossy(&o.stdout));
        let would: Vec<&str> = lines.iter().filter(|l| l.action.starts_with("would-")).map(|l| l.path.as_str()).collect();
        let p = |x: &str| r.join(x).to_string_lossy().into_owned();
        assert!(would.contains(&p("node_modules").as_str()), "{lines:?}");
        assert!(would.contains(&p("web/.next").as_str()), "{lines:?}");
        assert!(would.contains(&p("target").as_str()), "{lines:?}");
        assert!(!would.iter().any(|w| w.contains("vendored")), "a tracked node_modules is the user's: {lines:?}");
        assert!(!would.iter().any(|w| w.ends_with("/dist")), "dist is not on the list: {lines:?}");
        assert!(lines.iter().any(|l| l.action == "keep" && l.path.ends_with("vendored/node_modules")), "{lines:?}");
        // A keep rule.
        std::fs::create_dir_all(work.join(".pt")).unwrap();
        std::fs::write(work.join(".pt/storage-rules"), format!("keep {}\n", p("target"))).unwrap();
        let o = std::process::Command::new("bash").args(["-c", s]).env("MODE", "plan").env("WORK", &work).env("SCR", &scr).env("PT_USER", whoami()).env("PT_MOUNTINFO", &mi).output().unwrap();
        let lines = parse(&String::from_utf8_lossy(&o.stdout));
        assert!(lines.iter().any(|l| l.action == "keep" && l.path == p("target") && l.detail == "a keep rule"), "{lines:?}");
        // off.
        std::fs::write(work.join(".pt/storage-rules"), "off\n").unwrap();
        let o = std::process::Command::new("bash").args(["-c", s]).env("MODE", "plan").env("WORK", &work).env("SCR", &scr).env("PT_USER", whoami()).env("PT_MOUNTINFO", &mi).output().unwrap();
        assert!(parse(&String::from_utf8_lossy(&o.stdout)).iter().all(|l| l.action == "skip"));
    }

    #[cfg(target_os = "linux")]
    fn whoami() -> String {
        String::from_utf8_lossy(&std::process::Command::new("id").arg("-un").output().unwrap().stdout).trim().to_string()
    }
}
