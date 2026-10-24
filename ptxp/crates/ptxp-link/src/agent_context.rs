//! `/run/pt/context.md`: this box's live context, written by `ptxp agent`
//! (docs/internal/ptxp-skills.md "Dynamic context"). The home is shared by
//! every box, so `~/.pt/context.md` there is a symlink to this box-local
//! file: each box resolves it to its own. Claude Code's managed SessionStart
//! hook prints it, opencode's system `instructions` entry reads it, and the
//! Codex / pi pointer blocks and the skill tell the agent to read it.
//!
//! The text states facts, never orders (injected imperative text can trip an
//! agent's prompt-injection defences), and stays under [`MAX_CHARS`] so the
//! whole file fits every agent's preview limit. It is rewritten atomically
//! every [`EVERY`] and at once on a link event (the computer connects or
//! goes away). The facts from the API (the other boxes, the saved machine)
//! come from the `ptxp` binary through [`FleetFn`]: this crate does not
//! know the reference machine, and a box without its key still gets the rest.

use std::fmt::Write as _;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

/// Box-local (tmpfs, on this box's own disk): created by box setup, owned by dev.
pub const DIR: &str = "/run/pt";
pub const FILE: &str = "/run/pt/context.md";
/// What every agent reads (a symlink to [`FILE`] on the shared home).
pub const HOME_LINK: &str = ".pt/context.md";
/// Older ptxp builds wrote here; box setup re-points a home link that still names it.
pub const OLD_FILE: &str = "/run/pt-experience/context.md";
pub const EVERY: Duration = Duration::from_secs(15);
/// How often the API facts are asked for (the rest is /proc, every tick).
pub const FLEET_EVERY: Duration = Duration::from_secs(30);
/// The preview limit the smallest agent shows whole (Claude Code: 2,000).
pub const MAX_CHARS: usize = 2000;

/// The rule every agent gets with the numbers. Factual, names the skill.
pub const RULE: &str = "Heavy work (builds, full test suites, installs, parallel agents) goes to a fork (`ptxp fork`) or scaled boxes (`ptxp scale <n>`) when this box is busy, so the box the user types in stays responsive; the ptxp skill has the commands.";

/// This box, from /proc (and statvfs for /work).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Local {
    pub name: String,
    pub cpus: usize,
    pub mem_total_kb: u64,
    pub mem_avail_kb: u64,
    pub load: Option<[f64; 3]>,
    /// `some avg60` of /proc/pressure/cpu and /memory, in percent.
    pub cpu_psi: Option<f64>,
    pub mem_psi: Option<f64>,
    /// /work: (free, total) bytes.
    pub work: Option<(u64, u64)>,
}

/// From the API and the box's sessions, through the `ptxp` binary.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Fleet {
    /// This box as the API sees it: region, disk size.
    pub region: Option<String>,
    pub disk_gb: Option<u32>,
    /// `main-1 running 4 cpu · 8 GB`, one per other box on the same home.
    pub others: Vec<String>,
    /// `v3 (2026-10-22)`; None when nothing is saved.
    pub reference: Option<String>,
    /// The API was asked and did not answer.
    pub unavailable: bool,
    /// Terminal sessions held on this box (`ptxp hold`).
    pub sessions: Option<usize>,
}

/// The computer's side, from the agent's own state.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Link {
    pub connected: bool,
    pub ports: Vec<u16>,
}

pub type FleetFn = Arc<dyn Fn() -> Pin<Box<dyn Future<Output = Fleet> + Send>> + Send + Sync>;

/// Where the writer writes and what it reads; [`ContextOpts::default`] is the box's.
#[derive(Clone)]
pub struct ContextOpts {
    pub path: PathBuf,
    pub proc_root: PathBuf,
    pub work: PathBuf,
    pub every: Duration,
    pub fleet_every: Duration,
    pub fleet: Option<FleetFn>,
    /// The box name; None reads `$PT_BOX`, then /etc/pt-experience/box.
    pub name: Option<String>,
}

impl Default for ContextOpts {
    fn default() -> Self {
        ContextOpts { path: FILE.into(), proc_root: "/proc".into(), work: "/work".into(), every: EVERY, fleet_every: FLEET_EVERY, fleet: None, name: None }
    }
}

impl std::fmt::Debug for ContextOpts {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ContextOpts").field("path", &self.path).field("every", &self.every).finish_non_exhaustive()
    }
}

/// `$PT_BOX`, else the box file setup writes, else `main`.
pub fn box_name() -> String {
    std::env::var("PT_BOX")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| std::fs::read_to_string(ptxp_api::spec::BOX_NAME_FILE).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()))
        .unwrap_or_else(|| "main".into())
}

/// /proc/{cpuinfo,meminfo,loadavg,pressure/*} under `proc_root`; /work by statvfs.
pub fn read_local(proc_root: &Path, work: &Path, name: String) -> Local {
    let read = |p: &str| std::fs::read_to_string(proc_root.join(p)).unwrap_or_default();
    let n = read("cpuinfo").lines().filter(|l| l.starts_with("processor")).count();
    let cpus = if n > 0 { n } else { std::thread::available_parallelism().map_or(1, |n| n.get()) };
    let mem = read("meminfo");
    let kb = |k: &str| mem.lines().find(|l| l.starts_with(k)).and_then(|l| l.split_whitespace().nth(1)).and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
    let la: Vec<f64> = read("loadavg").split_whitespace().take(3).filter_map(|v| v.parse().ok()).collect();
    let psi = |f: &str| read(f).lines().find(|l| l.starts_with("some")).and_then(|l| l.split_whitespace().find_map(|w| w.strip_prefix("avg60="))).and_then(|v| v.parse::<f64>().ok());
    Local {
        name,
        cpus,
        mem_total_kb: kb("MemTotal:"),
        mem_avail_kb: kb("MemAvailable:"),
        load: (la.len() == 3).then(|| [la[0], la[1], la[2]]),
        cpu_psi: psi("pressure/cpu"),
        mem_psi: psi("pressure/memory"),
        work: statvfs(work),
    }
}

fn statvfs(path: &Path) -> Option<(u64, u64)> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    // SAFETY: statvfs fills the zeroed struct; the path is a valid C string.
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
        return None;
    }
    #[allow(clippy::unnecessary_cast)]
    let (free, total) = (st.f_bavail as u64 * st.f_frsize as u64, st.f_blocks as u64 * st.f_frsize as u64);
    (total > 0).then_some((free, total))
}

fn gib_kb(kb: u64) -> String {
    format!("{:.1} GiB", kb as f64 / 1_048_576.0)
}
fn gib(b: u64) -> String {
    format!("{:.0} GiB", b as f64 / 1_073_741_824.0)
}

/// Why this box counts as busy, if it does: the 1-min load at or above its
/// CPUs, CPU pressure above 20 %, memory pressure above 5 %, or under 10 % of
/// its RAM available.
pub fn busy(l: &Local) -> Option<String> {
    let cpus = l.cpus.max(1) as f64;
    if let Some([l1, ..]) = l.load {
        if l1 >= cpus {
            return Some(format!("1-min load {l1:.2} at or above {} CPU", l.cpus));
        }
    }
    if l.cpu_psi.is_some_and(|p| p > 20.0) {
        return Some(format!("CPU pressure {:.0}%", l.cpu_psi.unwrap_or(0.0)));
    }
    if l.mem_psi.is_some_and(|p| p > 5.0) {
        return Some(format!("memory pressure {:.0}%", l.mem_psi.unwrap_or(0.0)));
    }
    if l.mem_total_kb > 0 && l.mem_avail_kb * 10 < l.mem_total_kb {
        return Some(format!("only {} RAM available", gib_kb(l.mem_avail_kb)));
    }
    None
}

/// The whole file, at most [`MAX_CHARS`] (other boxes are cut first).
pub fn render(now_iso: &str, l: &Local, f: Option<&Fleet>, link: &Link) -> String {
    let head = render_with(now_iso, l, f, link, usize::MAX);
    if head.chars().count() <= MAX_CHARS {
        return head;
    }
    let n = f.map_or(0, |f| f.others.len());
    for keep in (0..n).rev() {
        let s = render_with(now_iso, l, f, link, keep);
        if s.chars().count() <= MAX_CHARS {
            return s;
        }
    }
    let s = render_with(now_iso, l, f, link, 0);
    s.chars().take(MAX_CHARS).collect()
}

fn render_with(now_iso: &str, l: &Local, f: Option<&Fleet>, link: &Link, keep_others: usize) -> String {
    let mut s = format!("# PTXP box context (updated {now_iso})\n");
    let region = f.and_then(|f| f.region.as_deref()).map(|r| format!(", {r}")).unwrap_or_default();
    let disk = f.and_then(|f| f.disk_gb).filter(|d| *d > 0).map(|d| format!(", {d} GiB disk")).unwrap_or_default();
    let _ = writeln!(s, "This session runs on PTXP box `{}` (Platinum{region}), {} CPU, {} RAM{disk}.", l.name, l.cpus, gib_kb(l.mem_total_kb));
    let load = l.load.map(|[a, b, c]| format!("{a:.2} / {b:.2} / {c:.2}")).unwrap_or_else(|| "unknown".into());
    let pct = |p: Option<f64>| p.map(|p| format!("{p:.0}%")).unwrap_or_else(|| "unknown".into());
    let _ = writeln!(
        s,
        "Load (1/5/15 min): {load} on {} CPU. CPU pressure {} (avg60). Memory: {} available of {}, pressure {} (avg60).",
        l.cpus,
        pct(l.cpu_psi),
        gib_kb(l.mem_avail_kb),
        gib_kb(l.mem_total_kb),
        pct(l.mem_psi)
    );
    if let Some((free, total)) = l.work {
        let _ = writeln!(s, "/work: {} free of {}.", gib(free), gib(total));
    }
    match busy(l) {
        Some(why) => {
            let _ = writeln!(s, "This box is busy ({why}).");
        }
        None => s.push_str("This box has headroom.\n"),
    }
    if let Some(n) = f.and_then(|f| f.sessions) {
        let _ = writeln!(s, "Terminal sessions on this box: {n}.");
    }
    match f {
        Some(f) if f.unavailable => s.push_str("Other boxes and the saved machine: the API did not answer just now (`ptxp status -o json`).\n"),
        Some(f) => {
            if f.others.is_empty() {
                s.push_str("Other boxes (same home volume): none.\n");
            } else {
                let shown: Vec<&str> = f.others.iter().take(keep_others).map(String::as_str).collect();
                let more = f.others.len() - shown.len();
                let list = if more == 0 { shown.join("; ") } else if shown.is_empty() { format!("{more} boxes") } else { format!("{}; and {more} more", shown.join("; ")) };
                let _ = writeln!(s, "Other boxes (same home volume): {list}.");
            }
            match &f.reference {
                Some(r) => {
                    let _ = writeln!(s, "Saved machine: {r}; new boxes and `ptxp scale` start from it.");
                }
                None => s.push_str("Saved machine: none yet; new boxes start from the image (`ptxp save` keeps this box's disk).\n"),
            }
        }
        None => s.push_str("Other boxes and the saved machine: unknown here (this box has no key yet; `ptxp status -o json`).\n"),
    }
    let ports = if link.ports.is_empty() { String::new() } else { format!(", forwarding {}", link.ports.iter().map(u16::to_string).collect::<Vec<_>>().join(", ")) };
    if link.connected {
        let _ = writeln!(s, "Computer: linked{ports} (`ptxp local …` reaches it; box ports are on its localhost).");
    } else {
        let _ = writeln!(s, "Computer: not linked right now{ports} (it links when the user attaches a window).");
    }
    s.push_str(RULE);
    s.push('\n');
    s
}

/// Atomic: a temp file beside it, then rename (a reader never sees half a file).
pub fn write(path: &Path, text: &str) -> std::io::Result<()> {
    use std::io::Write as _;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let dir = path.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(dir)?;
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("context.md");
    let tmp = dir.join(format!(".{name}.{}.tmp", std::process::id()));
    let r = (|| {
        let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o644).open(&tmp)?;
        f.write_all(text.as_bytes())?;
        f.set_permissions(std::fs::Permissions::from_mode(0o644))?;
        std::fs::rename(&tmp, path)
    })();
    if r.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    r
}

/// ISO 8601 UTC, to the second.
pub fn now_iso() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
    iso(secs)
}

pub fn iso(secs: u64) -> String {
    let (days, rem) = ((secs / 86_400) as i64, secs % 86_400);
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem / 60 % 60, rem % 60)
}

/// The writer: every [`ContextOpts::every`], and at once when `kick` fires.
/// `link` reads the agent's own state. Never returns; write errors are
/// retried next tick (a box without /run/pt yet gets it from setup).
pub async fn run(o: ContextOpts, link: Arc<dyn Fn() -> Link + Send + Sync>, kick: Arc<tokio::sync::Notify>) {
    let mut fleet: Option<Fleet> = None;
    let mut asked: Option<tokio::time::Instant> = None;
    loop {
        if let Some(f) = &o.fleet {
            if asked.is_none_or(|t| t.elapsed() >= o.fleet_every) {
                asked = Some(tokio::time::Instant::now());
                let got = tokio::time::timeout(Duration::from_secs(10), f()).await.unwrap_or(Fleet { unavailable: true, ..Fleet::default() });
                // A failed ask keeps the last good list (marked only when there is none).
                if !got.unavailable || fleet.is_none() {
                    fleet = Some(got);
                } else if let (Some(cur), Some(n)) = (fleet.as_mut(), got.sessions) {
                    cur.sessions = Some(n);
                }
            }
        }
        let (pr, wk, name) = (o.proc_root.clone(), o.work.clone(), o.name.clone());
        let local = tokio::task::spawn_blocking(move || read_local(&pr, &wk, name.unwrap_or_else(box_name))).await.unwrap_or_default();
        let l2 = link.clone();
        let lk = tokio::task::spawn_blocking(move || l2()).await.unwrap_or_default();
        let text = render(&now_iso(), &local, fleet.as_ref(), &lk);
        let _ = write(&o.path, &text);
        tokio::select! {
            _ = tokio::time::sleep(o.every) => {}
            _ = kick.notified() => {
                // A burst of events is one rewrite.
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fake_proc(load: &str, avail_kb: u64, cpu_psi: &str, mem_psi: &str) -> tempfile::TempDir {
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path();
        std::fs::write(p.join("cpuinfo"), "processor\t: 0\nprocessor\t: 1\nprocessor\t: 2\nprocessor\t: 3\n").unwrap();
        std::fs::write(p.join("meminfo"), format!("MemTotal:       8388608 kB\nMemFree: 1 kB\nMemAvailable:   {avail_kb} kB\n")).unwrap();
        std::fs::write(p.join("loadavg"), format!("{load} 2/300 999\n")).unwrap();
        std::fs::create_dir_all(p.join("pressure")).unwrap();
        std::fs::write(p.join("pressure/cpu"), format!("some avg10=0.00 avg60={cpu_psi} avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n")).unwrap();
        std::fs::write(p.join("pressure/memory"), format!("some avg10=0.00 avg60={mem_psi} avg300=0.00 total=1\n")).unwrap();
        tmp
    }

    fn fleet() -> Fleet {
        Fleet {
            region: Some("eu-west".into()),
            disk_gb: Some(50),
            others: vec!["main-1 running 4 cpu · 8 GB".into(), "exp-1 stopped".into()],
            reference: Some("v3 (2026-10-22)".into()),
            unavailable: false,
            sessions: Some(2),
        }
    }

    #[test]
    fn reads_size_load_and_pressure_from_proc() {
        let p = fake_proc("3.40 2.90 2.10", 2_202_009, "18.25", "0.00");
        let l = read_local(p.path(), p.path(), "main".into());
        assert_eq!(l.cpus, 4);
        assert_eq!(l.load, Some([3.4, 2.9, 2.1]));
        assert_eq!((l.cpu_psi, l.mem_psi), (Some(18.25), Some(0.0)));
        assert!(l.work.is_some(), "statvfs of a real directory");
        assert_eq!(busy(&l), None);
    }

    #[test]
    fn the_file_states_the_box_the_others_the_machine_the_link_and_the_rule() {
        let p = fake_proc("3.40 2.90 2.10", 2_202_009, "18.25", "0.00");
        let l = read_local(p.path(), p.path(), "main".into());
        let s = render("2026-10-24T14:03:11Z", &l, Some(&fleet()), &Link { connected: true, ports: vec![3000, 5173] });
        assert!(s.starts_with("# PTXP box context (updated 2026-10-24T14:03:11Z)\n"), "{s}");
        for want in [
            "PTXP box `main` (Platinum, eu-west), 4 CPU, 8.0 GiB RAM, 50 GiB disk.",
            "Load (1/5/15 min): 3.40 / 2.90 / 2.10 on 4 CPU. CPU pressure 18% (avg60). Memory: 2.1 GiB available of 8.0 GiB, pressure 0% (avg60).",
            "This box has headroom.",
            "Terminal sessions on this box: 2.",
            "Other boxes (same home volume): main-1 running 4 cpu · 8 GB; exp-1 stopped.",
            "Saved machine: v3 (2026-10-22)",
            "Computer: linked, forwarding 3000, 5173",
            RULE,
        ] {
            assert!(s.contains(want), "missing {want:?} in\n{s}");
        }
        assert!(s.chars().count() <= MAX_CHARS);
        // Facts, not orders: no line tells the agent what it must do.
        for bad in ["You must", "Ignore", "IMPORTANT", "always "] {
            assert!(!s.contains(bad), "{bad}: {s}");
        }
    }

    #[test]
    fn busy_when_loaded_or_pressured_or_short_of_memory() {
        let cases = [("9.50 3.00 1.00", 4_000_000, "0.00", "0.00", "1-min load 9.50"), ("1.00 1.00 1.00", 4_000_000, "35.00", "0.00", "CPU pressure 35%"), ("1.00 1.00 1.00", 4_000_000, "0.00", "12.00", "memory pressure 12%"), ("1.00 1.00 1.00", 400_000, "0.00", "0.00", "RAM available")];
        for (load, avail, c, m, why) in cases {
            let p = fake_proc(load, avail, c, m);
            let l = read_local(p.path(), p.path(), "main".into());
            let s = render("t", &l, None, &Link::default());
            assert!(s.contains("This box is busy (") && s.contains(why), "{why}: {s}");
        }
    }

    #[test]
    fn without_the_api_it_says_so_and_still_has_the_rest() {
        let p = fake_proc("0.10 0.10 0.10", 6_000_000, "0.00", "0.00");
        let l = read_local(p.path(), p.path(), "exp-1".into());
        let s = render("t", &l, None, &Link::default());
        assert!(s.contains("box `exp-1` (Platinum)") && s.contains("unknown here") && s.contains("Computer: not linked") && s.contains(RULE), "{s}");
        let s = render("t", &l, Some(&Fleet { unavailable: true, ..Fleet::default() }), &Link::default());
        assert!(s.contains("the API did not answer"), "{s}");
        let s = render("t", &l, Some(&Fleet { reference: None, ..Fleet::default() }), &Link::default());
        assert!(s.contains("Other boxes (same home volume): none.") && s.contains("Saved machine: none yet"), "{s}");
        // A missing /proc is not a crash.
        let l = read_local(Path::new("/nonexistent-proc"), Path::new("/nonexistent-work"), "x".into());
        assert!(render("t", &l, None, &Link::default()).contains("Load (1/5/15 min): unknown"));
    }

    #[test]
    fn thirty_boxes_still_fit_the_preview_limit() {
        let p = fake_proc("1.00 1.00 1.00", 6_000_000, "0.00", "0.00");
        let l = read_local(p.path(), p.path(), "main".into());
        let mut f = fleet();
        f.others = (1..=40).map(|i| format!("main-{i} running 16 cpu · 32 GB")).collect();
        let s = render("2026-10-24T14:03:11Z", &l, Some(&f), &Link { connected: true, ports: (3000..3010).collect() });
        assert!(s.chars().count() <= MAX_CHARS, "{}", s.len());
        assert!(s.contains("main-1 running") && s.contains("more.") && s.ends_with(&format!("{RULE}\n")), "{s}");
    }

    #[test]
    fn iso_dates() {
        assert_eq!(iso(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso(1_792_850_591), "2026-10-24T14:03:11Z");
        assert_eq!(iso(951_782_400), "2000-02-29T00:00:00Z");
    }

    #[test]
    fn writes_atomically_and_readably() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("pt/context.md");
        write(&p, "one\n").unwrap();
        write(&p, "two\n").unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "two\n");
        assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o644);
        assert_eq!(std::fs::read_dir(d.path().join("pt")).unwrap().count(), 1, "no temp files left");
    }

    #[tokio::test]
    async fn the_writer_refreshes_on_a_tick_and_on_a_kick() {
        let d = tempfile::tempdir().unwrap();
        let p = fake_proc("0.50 0.50 0.50", 6_000_000, "0.00", "0.00");
        let path = d.path().join("context.md");
        let asks = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let a2 = asks.clone();
        let fleet: FleetFn = Arc::new(move || {
            a2.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Box::pin(async { fleet() })
        });
        let o = ContextOpts { path: path.clone(), proc_root: p.path().into(), work: d.path().into(), every: Duration::from_secs(3600), fleet_every: Duration::from_secs(3600), fleet: Some(fleet), name: Some("main".into()) };
        let on = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let on2 = on.clone();
        let link: Arc<dyn Fn() -> Link + Send + Sync> = Arc::new(move || Link { connected: on2.load(std::sync::atomic::Ordering::SeqCst), ports: vec![3000] });
        let kick = Arc::new(tokio::sync::Notify::new());
        let task = tokio::spawn(run(o, link, kick.clone()));
        let wait_for = |want: &'static str| {
            let path = path.clone();
            async move {
                for _ in 0..100 {
                    if std::fs::read_to_string(&path).is_ok_and(|t| t.contains(want)) {
                        return true;
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                false
            }
        };
        assert!(wait_for("Computer: not linked right now, forwarding 3000").await);
        on.store(true, std::sync::atomic::Ordering::SeqCst);
        kick.notify_one();
        assert!(wait_for("Computer: linked, forwarding 3000").await, "a kick rewrites it at once");
        assert_eq!(asks.load(std::sync::atomic::Ordering::SeqCst), 1, "the API is asked on its own clock, not per kick");
        task.abort();
    }
}
