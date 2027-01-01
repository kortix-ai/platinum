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
//!
//! The file opens with the state model (what lives on which volume, what is
//! shared, what is disposable), so an agent knows it runs on one computer
//! made of volumes and many boxes, not on a single machine. Every box's load,
//! sessions and coding agents come from the reports the boxes leave for each
//! other on the shared home ([`peers`]).
//!
//! A disk that is not saving is also said on the user's computer, as a
//! desktop notification over the link ([`DiskAlarm`], [`NotifyFn`]): the
//! context file only reaches an agent that reads it, and on 2026-10-27 a
//! box's disk failed every save for four hours while its user worked on.

pub mod peers;

use std::fmt::Write as _;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

/// Box-local (tmpfs): the host mounts it at every boot, root's (host-agent
/// guest_guard.go `guestRunTmpfs`); box setup and every box start make it
/// dev's, and the agent asks for that itself when it cannot write ([`ensure_dir`]).
pub const DIR: &str = "/run/pt";
pub const FILE: &str = "/run/pt/context.md";
/// What every agent reads (a symlink to [`FILE`] on the shared home).
pub const HOME_LINK: &str = ".pt/context.md";
/// Older ptxp builds wrote here; box setup re-points a home link that still names it.
pub const OLD_FILE: &str = "/run/pt-experience/context.md";
pub const EVERY: Duration = Duration::from_secs(30);
/// How often the API facts are asked for (the rest is /proc, every tick).
pub const FLEET_EVERY: Duration = Duration::from_secs(30);
/// The most the file holds: Claude Code's SessionStart hook passes up to
/// 10,000 chars whole (more becomes a file and a 2,000-char preview);
/// opencode reads the file itself, Codex and pi read it when pointed at it.
/// About 60 lines at most; the box list is cut first.
pub const MAX_CHARS: usize = 6000;

/// The last line every agent gets. Factual, names the skill.
pub const RULE: &str = "The ptxp skill has the commands and the patterns for work across machines (one git branch per machine, claims in ~/.pt/tasks).";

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
    /// /work is a shared (FUSE) volume mount, not this box's own disk.
    pub work_shared: bool,
    /// What this box's own /work started as (`ptxp new`, `ptxp fork`):
    /// [`spec::WORK_ORIGIN_FILE`] when it names this box.
    pub work_origin: Option<String>,
    /// `/`, this box's own disk: (free, total) bytes.
    pub root: Option<(u64, u64)>,
    /// Coding agents running here ([`peers::census`]).
    pub agents: std::collections::BTreeMap<String, usize>,
    /// What the box last cleaned by itself ([`super::cleanup`]):
    /// `cleaned 12 finished worktrees, 9.6 GB, 2 h ago`.
    pub clean: Option<String>,
}

/// From the API and the box's sessions, through the `ptxp` binary.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Fleet {
    /// This box as the API sees it: region, disk size.
    pub region: Option<String>,
    pub disk_gb: Option<u32>,
    /// The other boxes on the same home, as the API lists them.
    pub others: Vec<Other>,
    /// The primary machine of the user's computer (docs/internal/ptxp-v2.md §11).
    pub primary: Option<String>,
    /// `v3 (2026-10-22)`; None when nothing is saved.
    pub reference: Option<String>,
    /// The API was asked and did not answer.
    pub unavailable: bool,
    /// Terminal sessions held on this box (`ptxp hold`).
    pub sessions: Option<usize>,
    /// Node share for the org (`/v1/volumes/limits`), when read.
    pub node_share: Option<bool>,
    /// `Running now: 3 boxes ≈ $1.29/h (list rates). Spend limit $50.00, $12.30 spent this period.`
    pub spend: Option<String>,
    /// The shared /work's details from the `ptxp` binary (work.rs): why it
    /// is local, or the worktree leases held here and elsewhere.
    pub workspace: Option<String>,
    /// The API's `root_disk.warning` for this box: its disk is not being
    /// saved (or has not finished saving). Rendered first, above everything.
    pub disk_warning: Option<DiskWarning>,
    /// The API's `root_disk.autogrow_max_gb`: the disk grows by itself, live,
    /// up to this when 90% full (0 = off); None from an older API.
    pub disk_autogrow_gb: Option<u32>,
    /// The API's `live_resize` for this box: what CPU and RAM change to live.
    pub live: Option<LiveSize>,
}

/// What this box's CPU and RAM can change to without a restart, as its host
/// reported it (`live_resize`). `supported` false: it booted without room.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct LiveSize {
    pub min_cpu: u32,
    pub max_cpu: u32,
    pub min_ram_mb: u32,
    pub max_ram_mb: u32,
    pub supported: bool,
}

fn gb_mb(mb: u32) -> String {
    if mb.is_multiple_of(1024) {
        format!("{} GB", mb / 1024)
    } else {
        format!("{:.1} GB", mb as f64 / 1024.0)
    }
}

/// The one line on resizing this box: what changes live and what restarts.
fn resize_line(s: &mut String, l: &Local, f: Option<&Fleet>) {
    let n = &l.name;
    match f.and_then(|f| f.live.as_ref()) {
        Some(v) if v.supported => {
            let _ = writeln!(
                s,
                "Resize: CPU {}–{} and RAM {}–{} change live on this machine, without a restart: running processes, terminals and agents keep running (`ptxp resize --box {n} --cpu <N> --ram <N>g`, a second or two up, longer to give memory back). RAM below {} or above {}, or CPU above {}, needs a restart (`ptxp resize` says so and asks first). A RAM decrease never takes memory in use: the machine keeps what its processes use, and says so.",
                v.min_cpu.max(1),
                v.max_cpu,
                gb_mb(v.min_ram_mb),
                gb_mb(v.max_ram_mb),
                gb_mb(v.min_ram_mb),
                gb_mb(v.max_ram_mb),
                v.max_cpu
            );
        }
        Some(_) => {
            let _ = writeln!(s, "Resize: this machine started without room to change CPU or RAM live, so `ptxp resize --box {n}` restarts it (it says so and asks first; terminal sessions come back). After that restart, CPU and RAM change live.");
        }
        None => {
            let _ = writeln!(s, "Resize: `ptxp resize --box {n} --cpu <N> --ram <N>g` changes CPU and RAM live when the platform can (nothing restarts); when it cannot, it says why and asks before restarting.");
        }
    }
}

/// This box's root disk is not being saved, as the API says (`root_disk`).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct DiskWarning {
    /// `tree_too_large`, `commit_failed`, `unflushed`, ...
    pub code: String,
    /// The server's sentence: the consequence first, then how to recover.
    pub message: String,
}

/// The section that opens the file when the disk is not being saved: facts
/// an agent needs before it writes anything else to this disk.
fn disk_warning(s: &mut String, w: &DiskWarning) {
    if w.code == "unflushed" {
        s.push_str("\n## WARNING: this machine's disk has not finished saving\n");
    } else if w.code == "save_behind" {
        s.push_str("\n## WARNING: this machine's disk is behind on saving\n");
    } else {
        s.push_str("\n## WARNING: this machine's disk is not being saved\n");
    }
    let _ = writeln!(s, "{}", w.message.trim());
    s.push_str("Until this clears, what is written to this box's own disk (`/`, and `/work` when it is not a shared mount) exists only on its host: stopping, resizing or deleting the machine loses it. The home (`~`) is a separate volume. `ptxp status` shows the same warning; it clears by itself once a save succeeds.\n");
}

/// Another box on the same home, from the API.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Other {
    pub name: String,
    pub state: String,
    /// `4 cpu · 8 GB`.
    pub size: String,
    pub running: bool,
}

impl Other {
    pub fn new(name: &str, state: &str, size: &str, running: bool) -> Other {
        Other { name: name.into(), state: state.into(), size: size.into(), running }
    }
}

/// The computer's side, from the agent's own state.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Link {
    pub connected: bool,
    pub ports: Vec<u16>,
    /// Where those ports are on the computer (its link's table), when it said.
    pub forwarded: Vec<super::table::PortRow>,
    /// `/mac` is mounted (macfs/): the computer's paths work here.
    pub mac_fs: bool,
    /// Another link client, in one sentence (a machine's own link refused,
    /// two computers linked).
    pub competing: Option<String>,
}

/// The link is the user's computer's job, never a machine's.
pub const NO_LINK_HERE: &str = "Never run `ptxp attach` or `ptxp link` on a machine: this shell is already the user's computer on Platinum, and the user's local computer runs the link.\n";

/// The line agents act on when a user pastes a path from their computer.
pub const MAC_FS: &str = "Files: paths from the user's local computer work here as-is (/Users/…, /var/folders/… screenshots); /mac is its filesystem (`ptxp local fs status`).\n";

/// What an agent here may do on the linked computer: all of it, by default.
pub const LOCAL_USE: &str = "Use it without asking (all on by default): `ptxp local exec -- <cmd>` (its docker, supabase, gh; as if here: stdin, live output, exit code; `-t` interactive), `ptxp local port <n>` (its localhost:<n> here), `ptxp local cp mac:~/x .` or `f mac:~/Desktop/`, `open <url>`, `copy`, `paste`, `notify \"done\"`. Never use it to read its logins, keys or secrets. A refusal means the user turned it off: say so, do not retry.\n";

/// `3000 → http://localhost:3000, 54321 → http://localhost:54325 (54321 is taken there)`, at most 12.
fn forwarded_list(rows: &[super::table::PortRow]) -> String {
    let mut v: Vec<String> = rows
        .iter()
        .take(12)
        .map(|r| {
            let reach = r.url.clone().unwrap_or_else(|| r.address.clone());
            if r.local_port == r.box_port { format!("{} → {reach}", r.box_port) } else { format!("{} → {reach} ({} is taken there)", r.box_port, r.box_port) }
        })
        .collect();
    if rows.len() > 12 {
        v.push(format!("and {} more", rows.len() - 12));
    }
    v.join(", ")
}

pub type FleetFn = Arc<dyn Fn() -> Pin<Box<dyn Future<Output = Fleet> + Send>> + Send + Sync>;

/// Shows `(title, body)` as a notification on the user's computer; true when
/// a computer took it. The agent's is a `notify` request over /link.
pub type NotifyFn = Arc<dyn Fn(String, String) -> Pin<Box<dyn Future<Output = bool> + Send>> + Send + Sync>;

/// API reads in a row that must carry the same warning before the computer
/// is told: one read can be a save that failed once and is retrying.
pub const ALARM_READS: u32 = 2;
/// While the same warning stands, the computer is told again this often.
pub const ALARM_REMIND: Duration = Duration::from_secs(30 * 60);

/// Whether to tell the user's computer that this box's disk is not saving.
/// Fed one fresh API read at a time ([`DiskAlarm::step`]): a warning that
/// stands for [`ALARM_READS`] reads is shown, again when its code changes
/// and every [`ALARM_REMIND`]; when it clears after being shown, the
/// computer hears that too. A notification no computer took (none linked)
/// is tried again on the next read.
#[derive(Debug, Default)]
pub struct DiskAlarm {
    seen: Option<(String, u32)>,
    shown: Option<(String, tokio::time::Instant)>,
}

/// One notification: title, body, and the warning code it is about (None:
/// the all-clear).
#[derive(Clone, Debug, PartialEq)]
pub struct DiskNotice {
    pub title: String,
    pub body: String,
    pub code: Option<String>,
}

impl DiskAlarm {
    /// The notification this read calls for, if any.
    pub fn step(&mut self, w: Option<&DiskWarning>, name: &str, now: tokio::time::Instant) -> Option<DiskNotice> {
        let Some(w) = w else {
            self.seen = None;
            self.shown.take()?;
            return Some(DiskNotice {
                title: format!("Platinum · {name}: disk saving again"),
                body: "Its changes are saved to storage again.".into(),
                code: None,
            });
        };
        let n = match &self.seen {
            Some((c, n)) if *c == w.code => n.saturating_add(1),
            _ => 1,
        };
        self.seen = Some((w.code.clone(), n));
        if n < ALARM_READS {
            return None;
        }
        let due = match &self.shown {
            Some((c, at)) => *c != w.code || now.duration_since(*at) >= ALARM_REMIND,
            None => true,
        };
        if !due {
            return None;
        }
        let what = match w.code.as_str() {
            "unflushed" => "disk has not finished saving",
            "save_behind" | "unsaved_age" => "disk is behind on saving",
            _ => "disk is not being saved",
        };
        let mut body: String = w.message.trim().chars().take(240).collect();
        if body.is_empty() {
            body = "Its changes are not saved yet: stopping the box now may lose them. `ptxp status` says more.".into();
        }
        Some(DiskNotice { title: format!("Platinum · {name}: {what}"), body, code: Some(w.code.clone()) })
    }

    /// A computer took the notification for `code`.
    pub fn shown(&mut self, code: &str, now: tokio::time::Instant) {
        self.shown = Some((code.to_string(), now));
    }
}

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
    /// The shared home's `~/.pt/boxes`: this box's report goes there and the
    /// others' are read from it ([`peers`]). None: no reports.
    pub peers_dir: Option<PathBuf>,
    /// While this file exists nothing is written to the home (onboarding's
    /// upload is on its way: see [`peers`]).
    pub hold: Option<PathBuf>,
    /// Tells the user's computer when this box's disk is not saving
    /// ([`DiskAlarm`]). None: nobody is told. The agent fills it in.
    pub notify: Option<NotifyFn>,
}

impl Default for ContextOpts {
    fn default() -> Self {
        ContextOpts { path: FILE.into(), proc_root: "/proc".into(), work: "/work".into(), every: EVERY, fleet_every: FLEET_EVERY, fleet: None, name: None, peers_dir: None, hold: None, notify: None }
    }
}

impl std::fmt::Debug for ContextOpts {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ContextOpts").field("path", &self.path).field("every", &self.every).finish_non_exhaustive()
    }
}

/// The box file setup writes (`ptxp rename` rewrites it), else `$PT_BOX`,
/// else `main`. The file first: the agent runs for days, and the
/// environment it started with keeps the name the machine had then.
pub fn box_name() -> String {
    std::fs::read_to_string(ptxp_api::spec::BOX_NAME_FILE)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| std::env::var("PT_BOX").ok().filter(|s| !s.is_empty()))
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
    let work_origin = std::fs::read_to_string(ptxp_api::spec::WORK_ORIGIN_FILE).ok().and_then(|t| work_origin(&t, &name));
    Local {
        name,
        cpus,
        mem_total_kb: kb("MemTotal:"),
        mem_avail_kb: kb("MemAvailable:"),
        load: (la.len() == 3).then(|| [la[0], la[1], la[2]]),
        cpu_psi: psi("pressure/cpu"),
        mem_psi: psi("pressure/memory"),
        work: statvfs(work),
        work_shared: work_is_shared(&read("mounts"), work),
        work_origin,
        root: statvfs(Path::new("/")),
        agents: peers::census(proc_root),
        clean: super::cleanup::Record::read(Path::new(super::cleanup::FILE)).and_then(|r| r.line(ptxp_api::root_disk::now_secs())),
    }
}

/// The sentence of a work-origin file ([`spec::WORK_ORIGIN_FILE`]) written
/// for `box_name`: a fork carries its source's file, whose `box=` line
/// names the source, and that one says nothing about this box.
pub fn work_origin(text: &str, box_name: &str) -> Option<String> {
    let mut lines = text.lines();
    let named = lines.next()?.trim().strip_prefix("box=")?;
    let rest = lines.map(str::trim).filter(|l| !l.is_empty()).collect::<Vec<_>>().join(" ");
    (named == box_name && !rest.is_empty()).then_some(rest)
}

/// `/work` (or what `work` names) is its own FUSE mount in /proc/mounts: a
/// shared volume. On this box's root disk it is not a mount at all.
fn work_is_shared(mounts: &str, work: &Path) -> bool {
    let w = work.to_string_lossy();
    mounts.lines().any(|l| {
        let mut f = l.split_whitespace();
        let (_, at, kind) = (f.next(), f.next(), f.next().unwrap_or(""));
        at == Some(&*w) && kind.starts_with("fuse")
    })
}

/// This box's report for the others ([`peers`]).
pub fn report(l: &Local, sessions: Option<usize>, at: u64) -> peers::Report {
    peers::Report { name: l.name.clone(), at, cpus: l.cpus, ram_mb: l.mem_total_kb / 1024, load1: l.load.map(|x| x[0]), busy: busy(l).is_some(), sessions, agents: l.agents.clone() }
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

/// The whole file without the other boxes' reports (`ptxp context` on a
/// box with none yet; tests).
pub fn render(now_iso: &str, l: &Local, f: Option<&Fleet>, link: &Link) -> String {
    render_full(now_iso, l, f, link, &Default::default())
}

/// Box lines past this are summed up as "and N more" (about 60 lines in all).
const MAX_BOX_LINES: usize = 24;

/// The whole file, at most [`MAX_CHARS`] (other boxes are cut first);
/// `peers` are the other boxes' fresh reports, by name.
pub fn render_full(now_iso: &str, l: &Local, f: Option<&Fleet>, link: &Link, peers: &std::collections::BTreeMap<String, peers::Report>) -> String {
    let head = render_with(now_iso, l, f, link, peers, MAX_BOX_LINES);
    if head.chars().count() <= MAX_CHARS {
        return head;
    }
    for keep in (0..MAX_BOX_LINES).rev() {
        let s = render_with(now_iso, l, f, link, peers, keep);
        if s.chars().count() <= MAX_CHARS {
            return s;
        }
    }
    let s = render_with(now_iso, l, f, link, peers, 0);
    s.chars().take(MAX_CHARS).collect()
}

/// `load 0.10, 2 sessions, claude 1` from a box's report.
fn reported(r: &peers::Report) -> String {
    let load = r.load1.map(|x| format!("load {x:.2}{}", if r.busy { " (busy)" } else { "" })).unwrap_or_else(|| "load unknown".into());
    let sessions = r.sessions.map(|n| format!(", {n} session{}", if n == 1 { "" } else { "s" })).unwrap_or_default();
    format!("{load}{sessions}, {}", peers::agents_text(&r.agents))
}

/// The state model: what lives where, shared or not, for this box.
fn state_model(s: &mut String, l: &Local, f: Option<&Fleet>) {
    s.push_str("\n## State: one computer made of volumes\n");
    s.push_str("- `~` (/home/dev): the home volume, shared live by every machine: agent sessions, logins, memory, settings, shell history, Desktop.\n");
    let saved = match f.map(|f| (f.unavailable, f.reference.as_deref())) {
        Some((false, Some(r))) if !l.work_shared => format!("Saved setup: {r}; `ptxp scale` starts from it (`ptxp new` forks this machine, so a new machine keeps its /work)"),
        Some((false, Some(r))) => format!("Saved setup: {r}; new machines and `ptxp scale` start from it"),
        Some((false, None)) => "Nothing saved yet: new machines start from the image".into(),
        _ => "The saved setup is unknown here".into(),
    };
    let _ = writeln!(s, "- `/`: this machine's own root volume, OS and installed tools; `ptxp save` keeps it as the next version of the saved setup. {saved}.");
    if l.work_shared {
        s.push_str("- `/work` (`~/code`): a shared volume mount: the same repositories on every machine that mounts it; one worktree per machine keeps git safe.\n");
    } else {
        s.push_str("- `/work` (`~/code`): repositories on this machine's disk only; other machines do not see it, a fork starts with a copy and then diverges.");
        if let Some(o) = &l.work_origin {
            let _ = write!(s, " Here it began as {o}.");
        }
        s.push('\n');
    }
    if let Some(w) = f.and_then(|f| f.workspace.as_deref()) {
        let _ = writeln!(s, "- {w}");
    }
    s.push_str("- Caches (`/work/.cache`, package stores, build output): local to each machine, rebuilt anywhere.\n");
    s.push_str("- Compute: disposable. A machine is CPU and RAM attached to these volumes; stopping, forking or deleting one keeps the home and the saved setup.\n");
    let ns = match f.and_then(|f| f.node_share) {
        Some(true) => "on: machines on the same host see home writes at once, other hosts in about 1 s",
        Some(false) => "off: home writes reach the other machines in about 1 s",
        None => "unknown here: home writes reach the other machines within about 1 s",
    };
    let _ = writeln!(s, "- Node share for this org: {ns}.");
}

/// Every box on this home: this one first, then the API's list joined with
/// the boxes' own reports; at most `keep` other boxes, the rest counted.
fn box_lines(s: &mut String, l: &Local, f: Option<&Fleet>, peers: &std::collections::BTreeMap<String, peers::Report>, keep: usize) {
    s.push_str("\n## Every machine of the user's computer\n");
    let mine_sessions = f.and_then(|f| f.sessions).map(|n| format!(", {n} session{}", if n == 1 { "" } else { "s" })).unwrap_or_default();
    let mine_load = l.load.map(|x| format!("load {:.2}{}", x[0], if busy(l).is_some() { " (busy)" } else { "" })).unwrap_or_else(|| "load unknown".into());
    let _ = writeln!(s, "- `{}` (this machine{}): running, {} cpu · {:.0} GB, {mine_load}{mine_sessions}, {}.", l.name, if f.and_then(|f| f.primary.as_deref()) == Some(l.name.as_str()) { ", primary" } else { "" }, l.cpus, l.mem_total_kb as f64 / 1_048_576.0, peers::agents_text(&l.agents));
    let mut lines: Vec<String> = Vec::new();
    let mut listed: std::collections::BTreeSet<&str> = std::collections::BTreeSet::new();
    match f {
        Some(f) if !f.unavailable => {
            for o in &f.others {
                listed.insert(o.name.as_str());
                let size = if o.size.is_empty() { String::new() } else { format!(", {}", o.size) };
                let rep = match peers.get(&o.name) {
                    Some(r) if o.running => format!(", {}", reported(r)),
                    None if o.running => ", no report yet".into(),
                    _ => String::new(),
                };
                let primary = if f.primary.as_deref() == Some(o.name.as_str()) { " (primary)" } else { "" };
                lines.push(format!("- `{}`{primary}: {}{size}{rep}.", o.name, o.state));
            }
        }
        Some(_) => s.push_str("The API did not answer just now; the machines below are the ones reporting (`ptxp status -v -o json`).\n"),
        None => s.push_str("The API is not reachable from here (no key yet); the machines below are the ones reporting (`ptxp status -v -o json`).\n"),
    }
    for (name, r) in peers {
        if !listed.contains(name.as_str()) && f.is_none_or(|f| f.unavailable) {
            lines.push(format!("- `{name}`: running (reported), {} cpu · {:.0} GB, {}.", r.cpus, r.ram_mb as f64 / 1024.0, reported(r)));
        }
    }
    if lines.is_empty() && f.is_some_and(|f| !f.unavailable) {
        s.push_str("No other machines: `ptxp fork` or `ptxp scale <n>` adds some.\n");
    }
    let more = lines.len().saturating_sub(keep);
    for line in lines.iter().take(keep) {
        s.push_str(line);
        s.push('\n');
    }
    if more > 0 {
        let _ = writeln!(s, "- and {more} more (`ptxp status -v -o json`).");
    }
    if let Some(sp) = f.and_then(|f| f.spend.as_deref()) {
        let _ = writeln!(s, "{sp}");
    }
}

/// When to use more compute, and how work moves between boxes. Conditions
/// and facts, not orders.
const WHERE_WORK_RUNS: &str = "\n## Where work runs
- Light work (edits, one test, git): this machine.
- A build, a full test suite, a big install or another agent while this machine is busy: a machine of its own (`ptxp fork -o json`, a copy of this disk with /work as it is now), then `ptxp exec --box <machine> -- 'cd /work/<repo> && <cmd>'`.
- Parallel agents or a test matrix: `ptxp scale <n>` (prints the hourly rate first, creates nothing past the spend limit), one task per machine.
- Room for N more agents of yours: `ptxp scale --for-agent N --reason '<task>'` (the user's local computer grants idle, sleeping or new machines within its autopilot budget, asks above its threshold, and says why when it refuses).
- Tools every machine should have: installed here, then `ptxp save`.
- Results between machines: one git branch per machine (pushed there, fetched here); files through `~` only for small artefacts.
- A machine with sessions or agents of its own is someone's work in progress: stopping, resizing or deleting it interrupts that work.
- Git here keeps a copy of what a destructive command destroys (a force-removed worktree's changes, `reset --hard`, `clean`, `checkout`/`restore` over changed files, unpushed branches deleted, stashes dropped) for 30 days: `ptxp recover` lists and restores it. Never force-remove a worktree with changes; the machine removes finished ones itself.
- New terminal windows of the user open on the primary machine; the user never picks or names machines.
";

fn render_with(now_iso: &str, l: &Local, f: Option<&Fleet>, link: &Link, peers: &std::collections::BTreeMap<String, peers::Report>, keep_others: usize) -> String {
    let mut s = format!("# PTXP machine context (updated {now_iso})\n");
    let region = f.and_then(|f| f.region.as_deref()).map(|r| format!(", {r}")).unwrap_or_default();
    let disk = f.and_then(|f| f.disk_gb).filter(|d| *d > 0).map(|d| format!(", {d} GiB disk")).unwrap_or_default();
    let role = match f.and_then(|f| f.primary.as_deref()) {
        Some(p) if p == l.name => ", the primary (the user's windows open here)".to_string(),
        Some(p) => format!(" (the primary is `{p}`)"),
        None => String::new(),
    };
    let _ = writeln!(s, "This session runs on machine `{}` (Platinum{region}), {} CPU, {} RAM{disk}: one machine of the user's computer on Platinum{role}. The user has one computer: state lives in volumes, machines are disposable compute under it that grows with the work.", l.name, l.cpus, gib_kb(l.mem_total_kb));
    if let Some(w) = f.and_then(|f| f.disk_warning.as_ref()) {
        disk_warning(&mut s, w);
    }
    state_model(&mut s, l, f);
    let _ = writeln!(s, "\n## This machine: `{}`", l.name);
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
    match (l.root, l.work) {
        // One filesystem: /work is a folder on this box's own disk.
        (Some((free, total)), _) if !l.work_shared => disk_line(&mut s, "`/` and `/work`, this machine's own", free, total, l, f),
        (root, work) => {
            if let Some((free, total)) = root {
                disk_line(&mut s, "`/`, this machine's own", free, total, l, f);
            }
            if let Some((free, total)) = work {
                let _ = writeln!(s, "/work: {} free of {}.", gib(free), gib(total));
            }
        }
    }
    if let Some(c) = &l.clean {
        // Quiet: one fact. The box keeps its own disk clean (finished worktrees,
        // unused package caches, dangling Docker) and never removes work.
        let _ = writeln!(s, "Housekeeping: {c} (the machine does this by itself; never anything uncommitted, unpushed, running or recent).");
    }
    match busy(l) {
        Some(why) => {
            let _ = writeln!(s, "This machine is busy ({why}).");
        }
        None => s.push_str("This machine has headroom.\n"),
    }
    resize_line(&mut s, l, f);
    if let Some(n) = f.and_then(|f| f.sessions) {
        let _ = writeln!(s, "Terminal sessions on this machine: {n}. Agents running here: {}.", peers::agents_text(&l.agents));
    } else {
        let _ = writeln!(s, "Agents running here: {}.", peers::agents_text(&l.agents));
    }
    box_lines(&mut s, l, f, peers, keep_others);
    s.push_str("\n## The user's local computer\n");
    let ports = if link.ports.is_empty() { String::new() } else { format!(", forwarding {}", link.ports.iter().map(u16::to_string).collect::<Vec<_>>().join(", ")) };
    if link.connected && !link.forwarded.is_empty() {
        let _ = writeln!(
            s,
            "Local computer: linked (`ptxp local …` reaches it). This machine's ports on its localhost: {}. `ptxp local url <port>` prints its URL for a port here.",
            forwarded_list(&link.forwarded)
        );
    } else if link.connected {
        let _ = writeln!(s, "Local computer: linked{ports} (`ptxp local …` reaches it; ports here are on its localhost).");
    } else {
        let _ = writeln!(s, "Local computer: not linked right now{ports} (it links when the user opens a window on it).");
    }
    if let Some(c) = &link.competing {
        let _ = writeln!(s, "Link: {c}.");
    }
    if link.connected {
        s.push_str(LOCAL_USE);
    }
    s.push_str(NO_LINK_HERE);
    if link.mac_fs && link.connected {
        s.push_str(MAC_FS);
    } else if link.mac_fs {
        s.push_str("Files: /mac is the local computer's filesystem (its /Users/… and /var/folders/… paths work here) once it links; until then reads there fail with EIO.\n");
    }
    s.push_str(WHERE_WORK_RUNS);
    s.push_str(RULE);
    s.push('\n');
    s
}

/// `Disk (`/` and `/work`, this box's own): 32 GiB free of 50 GiB; it grows by itself, …`.
fn disk_line(s: &mut String, what: &str, free: u64, total: u64, l: &Local, f: Option<&Fleet>) {
    let grow = match f.and_then(|f| f.disk_autogrow_gb) {
        Some(m) if m > 0 => format!(
            "; it grows by itself, live, up to {m} GB when 90% full, and `ptxp resize --box {} --disk <GB>` grows it now without a restart",
            l.name
        ),
        Some(_) => format!("; it does not grow by itself (autogrow off); `ptxp resize --box {} --disk <GB>` grows it live, without a restart", l.name),
        None => String::new(),
    };
    let _ = writeln!(s, "Disk ({what}): {} free of {}{grow}.", gib(free), gib(total));
}

/// Atomic: a temp file beside it, then rename (a reader never sees half a file).
/// [`DIR`] writable by this agent (dev), asked of root once a minute at most.
///
/// Why: since #2713 the host mounts /run/pt as a root-owned tmpfs at every
/// boot, and only box setup (at create and resize) made it dev's. After a
/// restart the agent could write nothing there: on main2 from 2026-12-01 to
/// 12-03 all 5,926 cleanup passes failed with EACCES while /work filled to
/// 99%, the box context was never written and placement's status was lost.
/// The box's dev has `sudo -n` (placement and dockerd use it too).
pub fn ensure_dir() -> bool {
    ensure_dir_at(Path::new(DIR), &["sudo", "-n"])
}

static ENSURE_ASKED: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// [`ensure_dir`] for `dir`, asking root through `sudo` (a test passes its own).
pub fn ensure_dir_at(dir: &Path, sudo: &[&str]) -> bool {
    if writable(dir) {
        return true;
    }
    // SAFETY: plain libc getters.
    let (uid, gid) = unsafe { (libc::geteuid(), libc::getegid()) };
    if uid == 0 {
        return std::fs::create_dir_all(dir).is_ok() && writable(dir);
    }
    let now = unix_now();
    let last = ENSURE_ASKED.load(std::sync::atomic::Ordering::Relaxed);
    if last != 0 && now.saturating_sub(last) < 60 {
        return false;
    }
    ENSURE_ASKED.store(now.max(1), std::sync::atomic::Ordering::Relaxed);
    let (u, g) = (uid.to_string(), gid.to_string());
    let mut argv: Vec<&str> = sudo.to_vec();
    argv.extend(["install", "-d", "-o", &u, "-g", &g, "-m", "755"]);
    let d = dir.to_string_lossy();
    argv.push(&d);
    let ok = std::process::Command::new(argv[0])
        .args(&argv[1..])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success());
    ok && writable(dir)
}

fn writable(dir: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(c) = std::ffi::CString::new(dir.as_os_str().as_bytes()) else { return false };
    // SAFETY: a valid C string.
    unsafe { libc::access(c.as_ptr(), libc::W_OK | libc::X_OK) == 0 }
}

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

fn unix_now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs())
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
    let mut alarm = DiskAlarm::default();
    loop {
        if let Some(f) = &o.fleet {
            if asked.is_none_or(|t| t.elapsed() >= o.fleet_every) {
                asked = Some(tokio::time::Instant::now());
                let got = tokio::time::timeout(Duration::from_secs(10), f()).await.unwrap_or(Fleet { unavailable: true, ..Fleet::default() });
                // Only an answer moves the alarm: an API that did not answer
                // says nothing about the disk.
                if let (Some(nf), false) = (&o.notify, got.unavailable) {
                    let now = tokio::time::Instant::now();
                    let name = o.name.clone().unwrap_or_else(box_name);
                    if let Some(n) = alarm.step(got.disk_warning.as_ref(), &name, now) {
                        let took = tokio::time::timeout(Duration::from_secs(15), nf(n.title, n.body)).await.unwrap_or(false);
                        if let (true, Some(code)) = (took, n.code) {
                            alarm.shown(&code, now);
                        }
                    }
                }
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
        let others = match o.peers_dir.clone() {
            Some(dir) => {
                let (hold, me) = (o.hold.clone(), report(&local, fleet.as_ref().and_then(|f| f.sessions), unix_now()));
                tokio::task::spawn_blocking(move || {
                    let held = hold.is_some_and(|h| h.exists());
                    if !held {
                        let _ = peers::publish(&dir, &me);
                    }
                    peers::read_all_with(&dir, &me.name, unix_now(), !held)
                })
                .await
                .unwrap_or_default()
            }
            None => Default::default(),
        };
        let text = render_full(&now_iso(), &local, fleet.as_ref(), &lk, &others);
        if let Err(e) = write(&o.path, &text) {
            if e.kind() == std::io::ErrorKind::PermissionDenied && o.path.parent() == Some(Path::new(DIR)) && ensure_dir() {
                let _ = write(&o.path, &text);
            }
        }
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

    #[test]
    fn an_unwritable_run_dir_is_made_the_agents_again_and_asked_at_most_once_a_minute() {
        use std::os::unix::fs::PermissionsExt;
        if unsafe { libc::geteuid() } == 0 {
            return; // root writes anywhere: nothing to show
        }
        let d = tempfile::tempdir().unwrap();
        let run = d.path().join("run-pt");
        std::fs::create_dir(&run).unwrap();
        // As the host leaves it after a restart: not writable by the agent.
        std::fs::set_permissions(&run, std::fs::Permissions::from_mode(0o555)).unwrap();
        assert!(std::fs::write(run.join("clean.lock"), "").is_err());
        // `env` stands in for `sudo -n`: install -d -o/-g/-m on a folder we own.
        assert!(ensure_dir_at(&run, &["env"]));
        std::fs::write(run.join("clean.lock"), "").unwrap();
        assert_eq!(std::fs::metadata(&run).unwrap().permissions().mode() & 0o777, 0o755);
        // Writable: nothing asked. Unwritable again within the minute: not asked again.
        assert!(ensure_dir_at(&run, &["false"]));
        std::fs::set_permissions(&run, std::fs::Permissions::from_mode(0o555)).unwrap();
        assert!(!ensure_dir_at(&run, &["env"]), "a second ask within a minute waits");
        std::fs::set_permissions(&run, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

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
            others: vec![Other::new("main-1", "running", "4 cpu · 8 GB", true), Other::new("exp-1", "stopped", "4 cpu · 8 GB", false)],
            primary: Some("main".into()),
            reference: Some("v3 (2026-10-22)".into()),
            unavailable: false,
            sessions: Some(2),
            node_share: Some(false),
            workspace: None,
            disk_warning: None,
            disk_autogrow_gb: Some(250),
            live: Some(LiveSize { min_cpu: 2, max_cpu: 16, min_ram_mb: 2048, max_ram_mb: 16384, supported: true }),
            spend: Some("Running now: 2 machines ≈ $0.43/h (list rates). Spend limit $50.00, $12.30 spent this period, about 87 h left at this rate.".into()),
        }
    }

    /// The fixture box for the golden file: no /proc, every number fixed.
    fn golden_local() -> Local {
        Local {
            name: "main".into(),
            cpus: 4,
            mem_total_kb: 8_388_608,
            mem_avail_kb: 2_202_009,
            load: Some([3.4, 2.9, 2.1]),
            cpu_psi: Some(18.25),
            mem_psi: Some(0.0),
            work: Some((32 << 30, 50 << 30)),
            work_shared: false,
            work_origin: None,
            root: Some((32 << 30, 50 << 30)),
            agents: std::collections::BTreeMap::from([("claude".into(), 2), ("codex".into(), 1)]),
            clean: None,
        }
    }

    fn golden_peers() -> std::collections::BTreeMap<String, peers::Report> {
        let r = peers::Report { name: "main-1".into(), at: 1, cpus: 4, ram_mb: 8192, load1: Some(0.1), busy: false, sessions: Some(0), agents: std::collections::BTreeMap::from([("opencode".into(), 1)]) };
        std::collections::BTreeMap::from([("main-1".to_string(), r)])
    }

    #[test]
    fn a_disk_that_is_not_saving_opens_the_file() {
        let msg = "This box's disk is not being saved: the folder tree is too large to save; changes since 2026-10-27 00:43 UTC (14.6 GB) are not saved — delete files (node_modules, caches, docker data) or move them to a scratch path to recover.";
        let f = Fleet { disk_warning: Some(DiskWarning { code: "tree_too_large".into(), message: msg.into() }), ..fleet() };
        let s = render("2026-10-27T05:00:00Z", &golden_local(), Some(&f), &Link::default());
        let warn = s.find("## WARNING: this machine's disk is not being saved\n").expect(&s);
        assert!(warn < s.find("## State").unwrap(), "above everything else:\n{s}");
        assert!(s.contains(msg), "{s}");
        assert!(s.contains("stopping, resizing or deleting the machine loses it"), "{s}");
        assert!(s.chars().count() <= MAX_CHARS);

        let u = Fleet { disk_warning: Some(DiskWarning { code: "unflushed".into(), message: "m".into() }), ..fleet() };
        assert!(render("t", &golden_local(), Some(&u), &Link::default()).contains("## WARNING: this machine's disk has not finished saving\n"));
        assert!(!render("t", &golden_local(), Some(&fleet()), &Link::default()).contains("WARNING"), "a saving disk says nothing");
    }

    #[test]
    fn what_the_box_cleaned_is_one_quiet_line() {
        let quiet = render("t", &golden_local(), Some(&fleet()), &Link::default());
        assert!(!quiet.contains("Housekeeping"), "nothing cleaned yet: nothing said");
        let l = Local { clean: Some("cleaned 12 finished worktrees, 9.6 GB, 2 h ago".into()), ..golden_local() };
        let s = render("t", &l, Some(&fleet()), &Link::default());
        let line = s.lines().find(|x| x.starts_with("Housekeeping: ")).expect(&s);
        assert_eq!(line, "Housekeeping: cleaned 12 finished worktrees, 9.6 GB, 2 h ago (the machine does this by itself; never anything uncommitted, unpushed, running or recent).");
        assert!(s.find(line).unwrap() > s.find("## This machine").unwrap());
        assert_eq!(s.lines().count(), quiet.lines().count() + 1);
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
        let s = render("2026-10-24T14:03:11Z", &l, Some(&fleet()), &Link { connected: true, ports: vec![3000, 5173], ..Link::default() });
        assert!(s.starts_with("# PTXP machine context (updated 2026-10-24T14:03:11Z)\n"), "{s}");
        for want in [
            "machine `main` (Platinum, eu-west), 4 CPU, 8.0 GiB RAM, 50 GiB disk: one machine of the user's computer on Platinum, the primary",
            "Load (1/5/15 min): 3.40 / 2.90 / 2.10 on 4 CPU. CPU pressure 18% (avg60). Memory: 2.1 GiB available of 8.0 GiB, pressure 0% (avg60).",
            "This machine has headroom.",
            "Terminal sessions on this machine: 2. Agents running here: no agents.",
            "- `main-1`: running, 4 cpu · 8 GB, no report yet.",
            "- `exp-1`: stopped, 4 cpu · 8 GB.",
            "Saved setup: v3 (2026-10-22); `ptxp scale` starts from it",
            "Local computer: linked, forwarding 3000, 5173",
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
    fn the_file_lists_where_box_ports_are_on_the_computer() {
        use super::super::table::{Mapping, PortRow};
        let p = fake_proc("0.10 0.10 0.10", 6_000_000, "0.00", "0.00");
        let l = read_local(p.path(), p.path(), "main".into());
        let row = |b: u16, lp: u16, http: bool| PortRow {
            box_port: b,
            local_port: lp,
            mapping: if b == lp { Mapping::Same } else { Mapping::Shifted },
            address: format!("localhost:{lp}"),
            url: http.then(|| format!("http://localhost:{lp}")),
            ..PortRow::default()
        };
        let link = Link { connected: true, ports: vec![3000, 5432, 54321], forwarded: vec![row(3000, 3000, true), row(5432, 5433, false), row(54321, 54325, true)], mac_fs: false, competing: None };
        let s = render("t", &l, None, &link);
        assert!(s.contains("This machine's ports on its localhost: 3000 → http://localhost:3000, 5432 → localhost:5433 (5432 is taken there), 54321 → http://localhost:54325 (54321 is taken there)."), "{s}");
        assert!(s.contains("`ptxp local url <port>`") && s.chars().count() <= MAX_CHARS, "{s}");
        let many = Link { connected: true, ports: vec![], forwarded: (3000..3040).map(|p| row(p, p + 1, true)).collect(), mac_fs: false, competing: None };
        let s = render("t", &l, None, &many);
        assert!(s.contains("and 28 more") && s.chars().count() <= MAX_CHARS, "{s}");
    }

    /// The whole file for a fixed box, byte for byte: what every agent on a
    /// box reads first. Change it on purpose, here and in the skill.
    #[test]
    fn golden_context() {
        let s = render_full("2026-10-24T14:03:11Z", &golden_local(), Some(&fleet()), &Link { connected: true, ports: vec![3000, 5173], mac_fs: true, ..Link::default() }, &golden_peers());
        assert_eq!(s, GOLDEN, "\n--- got ---\n{s}");
        assert!(s.chars().count() <= MAX_CHARS && s.lines().count() <= 60);
    }

    /// The writer's own reports hold no secrets: counts, numbers, a name.
    #[test]
    fn nothing_secret_reaches_the_file() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("4242");
        std::fs::create_dir_all(&p).unwrap();
        std::fs::write(p.join("cmdline"), "claude\0--api-key\0sk-ant-SECRET\0").unwrap();
        std::fs::write(p.join("stat"), "4242 (claude) S 1 1\n").unwrap();
        let l = read_local(d.path(), d.path(), "main".into());
        assert_eq!(l.agents.get("claude"), Some(&1));
        let s = render("t", &l, None, &Link::default());
        let r = serde_json::to_string(&report(&l, Some(1), 5)).unwrap();
        assert!(!s.contains("SECRET") && !r.contains("SECRET") && !s.contains("api-key"), "{s}{r}");
    }

    #[test]
    fn this_boxs_work_says_where_it_came_from() {
        let f = "box=main2-1\na copy of main2's /work as of 2026-10-27 20:40 UTC (this box was forked from main2 then); it does not follow main2 after that\n";
        assert_eq!(work_origin(f, "main2-1").as_deref(), Some("a copy of main2's /work as of 2026-10-27 20:40 UTC (this box was forked from main2 then); it does not follow main2 after that"));
        assert_eq!(work_origin(f, "main2-1-1"), None, "a fork of main2-1 carries this file: not its story");
        assert_eq!(work_origin("no box line\n", "x"), None);
        let mut l = golden_local();
        l.work_origin = work_origin(f, "main2-1");
        let s = render("t", &l, None, &Link::default());
        assert!(s.contains("a fork starts with a copy and then diverges. Here it began as a copy of main2's /work as of 2026-10-27 20:40 UTC"), "{s}");
        l.work_shared = true;
        assert!(!render("t", &l, None, &Link::default()).contains("Here it began"), "a shared /work has no per-box story");
    }

    #[test]
    fn a_shared_work_mount_is_said_to_be_shared() {
        assert!(work_is_shared("work /work fuse.ptvol rw 0 0\n", Path::new("/work")));
        assert!(!work_is_shared("/dev/vda / ext4 rw 0 0\n", Path::new("/work")));
        let mut l = golden_local();
        l.work_shared = true;
        assert!(render("t", &l, None, &Link::default()).contains("`/work` (`~/code`): a shared volume mount"));
    }

    #[test]
    fn busy_when_loaded_or_pressured_or_short_of_memory() {
        let cases = [("9.50 3.00 1.00", 4_000_000, "0.00", "0.00", "1-min load 9.50"), ("1.00 1.00 1.00", 4_000_000, "35.00", "0.00", "CPU pressure 35%"), ("1.00 1.00 1.00", 4_000_000, "0.00", "12.00", "memory pressure 12%"), ("1.00 1.00 1.00", 400_000, "0.00", "0.00", "RAM available")];
        for (load, avail, c, m, why) in cases {
            let p = fake_proc(load, avail, c, m);
            let l = read_local(p.path(), p.path(), "main".into());
            let s = render("t", &l, None, &Link::default());
            assert!(s.contains("This machine is busy (") && s.contains(why), "{why}: {s}");
        }
    }

    #[test]
    fn without_the_api_it_says_so_and_still_has_the_rest() {
        let p = fake_proc("0.10 0.10 0.10", 6_000_000, "0.00", "0.00");
        let l = read_local(p.path(), p.path(), "exp-1".into());
        let s = render("t", &l, None, &Link::default());
        assert!(s.contains("machine `exp-1` (Platinum)") && s.contains("not reachable from here") && s.contains("Local computer: not linked") && s.contains(RULE), "{s}");
        let s = render("t", &l, Some(&Fleet { unavailable: true, ..Fleet::default() }), &Link::default());
        assert!(s.contains("The API did not answer"), "{s}");
        let s = render("t", &l, Some(&Fleet { reference: None, ..Fleet::default() }), &Link::default());
        assert!(s.contains("No other machines") && s.contains("Nothing saved yet"), "{s}");
        // Without the API the reporting boxes are still listed.
        let s = render_full("t", &l, None, &Link::default(), &golden_peers());
        assert!(s.contains("- `main-1`: running (reported), 4 cpu · 8 GB, load 0.10, 0 sessions, opencode 1."), "{s}");
        // A missing /proc is not a crash.
        let l = read_local(Path::new("/nonexistent-proc"), Path::new("/nonexistent-work"), "x".into());
        assert!(render("t", &l, None, &Link::default()).contains("Load (1/5/15 min): unknown"));
    }

    #[test]
    fn thirty_boxes_still_fit_the_preview_limit() {
        let p = fake_proc("1.00 1.00 1.00", 6_000_000, "0.00", "0.00");
        let l = read_local(p.path(), p.path(), "main".into());
        let mut f = fleet();
        f.others = (1..=40).map(|i| Other::new(&format!("main-{i}"), "running", "16 cpu · 32 GB", true)).collect();
        let s = render("2026-10-24T14:03:11Z", &l, Some(&f), &Link { connected: true, ports: (3000..3010).collect(), ..Link::default() });
        assert!(s.chars().count() <= MAX_CHARS, "{}", s.len());
        assert!(s.lines().count() <= 64, "about 60 lines: {}", s.lines().count());
        assert!(s.contains("`main-1`: running") && s.contains("- and 17 more (`ptxp status -v -o json`).") && s.ends_with(&format!("{RULE}\n")), "{s}");
    }

    #[test]
    fn the_file_says_what_resizes_live_and_what_restarts() {
        let l = golden_local();
        let mut f = fleet();
        let s = render("2026-10-30T12:00:00Z", &l, Some(&f), &Link::default());
        assert!(s.contains("Resize: CPU 2–16 and RAM 2 GB–16 GB change live on this machine, without a restart"), "{s}");
        assert!(s.contains("RAM below 2 GB or above 16 GB, or CPU above 16, needs a restart"), "{s}");
        f.live = Some(LiveSize { min_cpu: 1, max_cpu: 4, min_ram_mb: 8192, max_ram_mb: 8192, supported: false });
        let s = render("2026-10-30T12:00:00Z", &l, Some(&f), &Link::default());
        assert!(s.contains("started without room to change CPU or RAM live"), "{s}");
        f.live = None;
        let s = render("2026-10-30T12:00:00Z", &l, Some(&f), &Link::default());
        assert!(s.contains("changes CPU and RAM live when the platform can"), "{s}");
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
        let o = ContextOpts { path: path.clone(), proc_root: p.path().into(), work: d.path().into(), every: Duration::from_secs(3600), fleet_every: Duration::from_secs(3600), fleet: Some(fleet), name: Some("main".into()), peers_dir: Some(d.path().join("boxes")), hold: Some(d.path().join("hold")), notify: None };
        let on = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let on2 = on.clone();
        let link: Arc<dyn Fn() -> Link + Send + Sync> = Arc::new(move || Link { connected: on2.load(std::sync::atomic::Ordering::SeqCst), ports: vec![3000], ..Link::default() });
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
        assert!(wait_for("Local computer: not linked right now, forwarding 3000").await);
        on.store(true, std::sync::atomic::Ordering::SeqCst);
        kick.notify_one();
        assert!(wait_for("Local computer: linked, forwarding 3000").await, "a kick rewrites it at once");
        assert_eq!(asks.load(std::sync::atomic::Ordering::SeqCst), 1, "the API is asked on its own clock, not per kick");
        assert!(d.path().join("boxes/main.json").exists(), "this box reports itself to the others");
        task.abort();
    }

    fn warn(code: &str) -> DiskWarning {
        DiskWarning { code: code.into(), message: format!("This box's disk is not being saved ({code}).") }
    }

    #[test]
    fn a_disk_warning_reaches_the_computer_once_it_stands() {
        let t0 = tokio::time::Instant::now();
        let mut a = DiskAlarm::default();
        assert_eq!(a.step(None, "main", t0), None, "a healthy disk: nothing");
        assert_eq!(a.step(Some(&warn("tree_too_large")), "main", t0), None, "one read can be a retry");
        let n = a.step(Some(&warn("tree_too_large")), "main", t0).unwrap();
        assert_eq!(n.title, "Platinum · main: disk is not being saved");
        assert_eq!(n.body, "This box's disk is not being saved (tree_too_large).");
        assert_eq!(n.code.as_deref(), Some("tree_too_large"));
        // No computer took it: the next read tries again.
        assert!(a.step(Some(&warn("tree_too_large")), "main", t0).is_some());
        a.shown("tree_too_large", t0);
        assert_eq!(a.step(Some(&warn("tree_too_large")), "main", t0 + Duration::from_secs(60)), None, "said once");
        assert!(a.step(Some(&warn("tree_too_large")), "main", t0 + ALARM_REMIND).is_some(), "and again every half hour");
        a.shown("tree_too_large", t0 + ALARM_REMIND);
        // It clears: the computer hears that it is saving again, once.
        let clear = a.step(None, "main", t0 + ALARM_REMIND).unwrap();
        assert_eq!((clear.title.as_str(), clear.code), ("Platinum · main: disk saving again", None));
        assert_eq!(a.step(None, "main", t0 + ALARM_REMIND), None);
    }

    #[test]
    fn a_warning_that_flickers_or_changes_is_judged_by_its_code() {
        let t0 = tokio::time::Instant::now();
        let mut a = DiskAlarm::default();
        assert_eq!(a.step(Some(&warn("save_behind")), "b", t0), None);
        assert_eq!(a.step(None, "b", t0), None, "cleared before it stood, never shown: no all-clear either");
        assert_eq!(a.step(Some(&warn("save_behind")), "b", t0), None, "the count starts over");
        let n = a.step(Some(&warn("save_behind")), "b", t0).unwrap();
        assert_eq!(n.title, "Platinum · b: disk is behind on saving");
        a.shown("save_behind", t0);
        assert_eq!(a.step(Some(&warn("unflushed")), "b", t0), None, "a new code stands on its own");
        let n = a.step(Some(&warn("unflushed")), "b", t0).unwrap();
        assert_eq!(n.title, "Platinum · b: disk has not finished saving");
    }

    #[tokio::test]
    async fn the_writer_tells_the_computer_and_an_idle_box_tells_it_nothing() {
        let d = tempfile::tempdir().unwrap();
        let p = fake_proc("0.50 0.50 0.50", 6_000_000, "0.00", "0.00");
        let failing = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let f2 = failing.clone();
        let fleet: FleetFn = Arc::new(move || {
            let w = f2.load(std::sync::atomic::Ordering::SeqCst).then(|| warn("commit_failed"));
            Box::pin(async move { Fleet { disk_warning: w, ..fleet() } })
        });
        let told: Arc<std::sync::Mutex<Vec<(String, String)>>> = Arc::default();
        let t2 = told.clone();
        let notify: NotifyFn = Arc::new(move |title, body| {
            t2.lock().unwrap().push((title, body));
            Box::pin(async { true })
        });
        let o = ContextOpts { path: d.path().join("context.md"), proc_root: p.path().into(), work: d.path().into(), every: Duration::from_millis(20), fleet_every: Duration::from_millis(1), fleet: Some(fleet), name: Some("main".into()), peers_dir: None, hold: None, notify: Some(notify) };
        let task = tokio::spawn(run(o, Arc::new(Link::default), Arc::new(tokio::sync::Notify::new())));
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(told.lock().unwrap().is_empty(), "a box whose disk is saving tells the computer nothing");
        failing.store(true, std::sync::atomic::Ordering::SeqCst);
        let mut waited = 0;
        while told.lock().unwrap().is_empty() && waited < 100 {
            tokio::time::sleep(Duration::from_millis(20)).await;
            waited += 1;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
        let got = told.lock().unwrap().clone();
        assert_eq!(got.len(), 1, "told once while it stands: {got:?}");
        assert_eq!(got[0].0, "Platinum · main: disk is not being saved");
        failing.store(false, std::sync::atomic::Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(300)).await;
        let got = told.lock().unwrap().clone();
        assert_eq!(got.len(), 2, "{got:?}");
        assert_eq!(got[1].0, "Platinum · main: disk saving again");
        task.abort();
    }

    const GOLDEN: &str = r#"# PTXP machine context (updated 2026-10-24T14:03:11Z)
This session runs on machine `main` (Platinum, eu-west), 4 CPU, 8.0 GiB RAM, 50 GiB disk: one machine of the user's computer on Platinum, the primary (the user's windows open here). The user has one computer: state lives in volumes, machines are disposable compute under it that grows with the work.

## State: one computer made of volumes
- `~` (/home/dev): the home volume, shared live by every machine: agent sessions, logins, memory, settings, shell history, Desktop.
- `/`: this machine's own root volume, OS and installed tools; `ptxp save` keeps it as the next version of the saved setup. Saved setup: v3 (2026-10-22); `ptxp scale` starts from it (`ptxp new` forks this machine, so a new machine keeps its /work).
- `/work` (`~/code`): repositories on this machine's disk only; other machines do not see it, a fork starts with a copy and then diverges.
- Caches (`/work/.cache`, package stores, build output): local to each machine, rebuilt anywhere.
- Compute: disposable. A machine is CPU and RAM attached to these volumes; stopping, forking or deleting one keeps the home and the saved setup.
- Node share for this org: off: home writes reach the other machines in about 1 s.

## This machine: `main`
Load (1/5/15 min): 3.40 / 2.90 / 2.10 on 4 CPU. CPU pressure 18% (avg60). Memory: 2.1 GiB available of 8.0 GiB, pressure 0% (avg60).
Disk (`/` and `/work`, this machine's own): 32 GiB free of 50 GiB; it grows by itself, live, up to 250 GB when 90% full, and `ptxp resize --box main --disk <GB>` grows it now without a restart.
This machine has headroom.
Resize: CPU 2–16 and RAM 2 GB–16 GB change live on this machine, without a restart: running processes, terminals and agents keep running (`ptxp resize --box main --cpu <N> --ram <N>g`, a second or two up, longer to give memory back). RAM below 2 GB or above 16 GB, or CPU above 16, needs a restart (`ptxp resize` says so and asks first). A RAM decrease never takes memory in use: the machine keeps what its processes use, and says so.
Terminal sessions on this machine: 2. Agents running here: claude 2, codex 1.

## Every machine of the user's computer
- `main` (this machine, primary): running, 4 cpu · 8 GB, load 3.40, 2 sessions, claude 2, codex 1.
- `main-1`: running, 4 cpu · 8 GB, load 0.10, 0 sessions, opencode 1.
- `exp-1`: stopped, 4 cpu · 8 GB.
Running now: 2 machines ≈ $0.43/h (list rates). Spend limit $50.00, $12.30 spent this period, about 87 h left at this rate.

## The user's local computer
Local computer: linked, forwarding 3000, 5173 (`ptxp local …` reaches it; ports here are on its localhost).
Use it without asking (all on by default): `ptxp local exec -- <cmd>` (its docker, supabase, gh; as if here: stdin, live output, exit code; `-t` interactive), `ptxp local port <n>` (its localhost:<n> here), `ptxp local cp mac:~/x .` or `f mac:~/Desktop/`, `open <url>`, `copy`, `paste`, `notify "done"`. Never use it to read its logins, keys or secrets. A refusal means the user turned it off: say so, do not retry.
Never run `ptxp attach` or `ptxp link` on a machine: this shell is already the user's computer on Platinum, and the user's local computer runs the link.
Files: paths from the user's local computer work here as-is (/Users/…, /var/folders/… screenshots); /mac is its filesystem (`ptxp local fs status`).

## Where work runs
- Light work (edits, one test, git): this machine.
- A build, a full test suite, a big install or another agent while this machine is busy: a machine of its own (`ptxp fork -o json`, a copy of this disk with /work as it is now), then `ptxp exec --box <machine> -- 'cd /work/<repo> && <cmd>'`.
- Parallel agents or a test matrix: `ptxp scale <n>` (prints the hourly rate first, creates nothing past the spend limit), one task per machine.
- Room for N more agents of yours: `ptxp scale --for-agent N --reason '<task>'` (the user's local computer grants idle, sleeping or new machines within its autopilot budget, asks above its threshold, and says why when it refuses).
- Tools every machine should have: installed here, then `ptxp save`.
- Results between machines: one git branch per machine (pushed there, fetched here); files through `~` only for small artefacts.
- A machine with sessions or agents of its own is someone's work in progress: stopping, resizing or deleting it interrupts that work.
- Git here keeps a copy of what a destructive command destroys (a force-removed worktree's changes, `reset --hard`, `clean`, `checkout`/`restore` over changed files, unpushed branches deleted, stashes dropped) for 30 days: `ptxp recover` lists and restores it. Never force-remove a worktree with changes; the machine removes finished ones itself.
- New terminal windows of the user open on the primary machine; the user never picks or names machines.
The ptxp skill has the commands and the patterns for work across machines (one git branch per machine, claims in ~/.pt/tasks).
"#;
}
