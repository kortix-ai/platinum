//! Same box or a new one: what a new window decides before its session opens
//! (docs/internal/ptxp.md "Autopilot", "The shell hook").
//!
//! One exec reads the box's load ([`PROBE`]) while the window's WebSocket
//! connects; the policy (`new-window` in `ptxp.toml`) and the thresholds
//! below say whether to ask; the question is a [`ptxp_ui::prompt::Pick`]
//! the session shows in the raw terminal ([`crate::Gate`]). Pure functions
//! here; the IO is the binary's (the exec, the boxes, a new box) and the
//! session's (the prompt).

use std::fmt;

/// `new-window` in `~/.config/platinum/ptxp.toml`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Policy {
    /// Always show the choice.
    Ask,
    /// Never ask; a busy machine gets one line in the window ([`busy_line`]).
    #[default]
    Auto,
    /// Never ask, never a line: every window opens on your computer.
    Here,
}

impl Policy {
    pub const NAMES: &'static str = "auto | ask | here";

    pub fn parse(s: &str) -> Option<Policy> {
        match s.trim().to_ascii_lowercase().as_str() {
            "ask" => Some(Policy::Ask),
            "auto" => Some(Policy::Auto),
            // `main`: what this was called before compute was implicit.
            "here" | "main" | "never" | "off" | "quiet" => Some(Policy::Here),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Policy::Ask => "ask",
            Policy::Auto => "auto",
            Policy::Here => "here",
        }
    }
}

/// What one probe of a box read.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Load {
    pub cpus: u32,
    /// The 1-minute load average.
    pub load1: f64,
    /// `some avg10` of /proc/pressure/cpu and /memory, percent.
    pub cpu_psi: Option<f64>,
    pub mem_psi: Option<f64>,
    pub mem_total_kb: u64,
    pub mem_avail_kb: u64,
    /// Held terminal sessions (`tab-*`).
    pub sessions: u32,
}

impl Load {
    /// Load per CPU (1.0 = every CPU busy for the last minute).
    pub fn per_cpu(&self) -> f64 {
        self.load1 / f64::from(self.cpus.max(1))
    }

    /// MemAvailable as a percentage of MemTotal (None when unknown).
    pub fn mem_avail_pct(&self) -> Option<f64> {
        (self.mem_total_kb > 0).then(|| self.mem_avail_kb as f64 * 100.0 / self.mem_total_kb as f64)
    }

    /// `cpu 92%`: load per CPU, capped at 100.
    pub fn cpu_pct(&self) -> u32 {
        (self.per_cpu() * 100.0).round().clamp(0.0, 100.0) as u32
    }

    /// `mem 81%`: memory in use (not available).
    pub fn mem_pct(&self) -> Option<u32> {
        self.mem_avail_pct().map(|a| (100.0 - a).round().clamp(0.0, 100.0) as u32)
    }

    /// `cpu 92% · mem 81% · 5 sessions`.
    pub fn summary(&self) -> String {
        let mut s = format!("cpu {}%", self.cpu_pct());
        if let Some(m) = self.mem_pct() {
            s.push_str(&format!(" · mem {m}%"));
        }
        s.push_str(&format!(" · {} session{}", self.sessions, if self.sessions == 1 { "" } else { "s" }));
        s
    }
}

/// Why a box counts as busy.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reason {
    /// Load per CPU over the line, or CPU pressure.
    Cpu,
    /// Memory pressure, or little memory available.
    Memory,
    /// Many windows open on it already.
    Sessions,
}

impl fmt::Display for Reason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Reason::Cpu => "cpu",
            Reason::Memory => "memory",
            Reason::Sessions => "sessions",
        })
    }
}

/// When a box is busy. Sustained, not a spike: the load average is over a
/// minute and PSI's avg10 over ten seconds, so a single `cargo check`
/// flicker does not move a window; a build or test suite that saturates
/// the box does. Tuned live (docs/internal/ptxp.md "Autopilot"): 2 vCPU
/// with one `yes` per CPU reaches load/cpu 0.85 in ~2 min and stays there;
/// two per CPU put CPU PSI over 40 within 10 s.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Thresholds {
    /// Busy above this load average (1 min) per CPU.
    pub load_per_cpu: f64,
    /// Busy above this CPU `some avg10`, percent.
    pub cpu_psi: f64,
    /// Busy above this memory `some avg10`, percent.
    pub mem_psi: f64,
    /// Busy below this much memory available, percent.
    pub mem_avail_pct: f64,
    /// Busy with this many sessions open (or more).
    pub sessions: u32,
}

impl Default for Thresholds {
    fn default() -> Thresholds {
        Thresholds { load_per_cpu: 0.85, cpu_psi: 25.0, mem_psi: 10.0, mem_avail_pct: 15.0, sessions: 6 }
    }
}

impl Thresholds {
    /// The reasons `l` is busy; empty when it is calm.
    pub fn busy(&self, l: &Load) -> Vec<Reason> {
        let mut r = Vec::new();
        if l.per_cpu() > self.load_per_cpu || l.cpu_psi.is_some_and(|p| p > self.cpu_psi) {
            r.push(Reason::Cpu);
        }
        if l.mem_psi.is_some_and(|p| p > self.mem_psi) || l.mem_avail_pct().is_some_and(|a| a < self.mem_avail_pct) {
            r.push(Reason::Memory);
        }
        if l.sessions >= self.sessions {
            r.push(Reason::Sessions);
        }
        r
    }
}

/// What a new window does before its session opens.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Decision {
    /// Open on the box, no question.
    Open,
    /// Open on the box, and say it is busy in one line ([`busy_line`]).
    Inform,
    /// Ask; `new_by_default`: Enter opens a new box. No answer (the
    /// timeout) never does: the window opens on the box.
    Ask { new_by_default: bool },
}

/// The policy applied to a probe (None: the probe failed or came late).
/// A box that could not be read is never called busy.
pub fn decide(policy: Policy, busy: bool, probed: bool) -> Decision {
    match policy {
        Policy::Here => Decision::Open,
        Policy::Ask => Decision::Ask { new_by_default: busy && probed },
        // A window never waits on a question (docs/internal/ptxp-v2.md §4, §11).
        Policy::Auto if busy && probed => Decision::Inform,
        Policy::Auto => Decision::Open,
    }
}

/// The one line a busy machine's new window gets: `your computer is busy ·
/// cpu 92% · mem 81% · 5 sessions — this window opens here; ptxp new gives a
/// task its own machine`.
pub fn busy_line(label: &str, load: &Load) -> String {
    format!("{label} is busy · {} — this window opens here; ptxp new gives a task its own machine", load.summary())
}

/// The question: `main is busy · cpu 92% · mem 81% · 5 sessions — open
/// this window on a new box?` (`… — open this window on` when other boxes
/// are offered as numbered choices).
pub fn question(box_name: &str, load: Option<&Load>, busy: bool, offers_boxes: bool) -> String {
    let head = match load {
        Some(l) if busy => format!("{box_name} is busy · {}", l.summary()),
        Some(l) => format!("{box_name} · {}", l.summary()),
        None => box_name.to_string(),
    };
    let tail = if offers_boxes { "open this window on" } else { "open this window on a new machine?" };
    format!("{head} — {tail}")
}

/// One exec as root: the load, PSI, memory and the held sessions, each
/// section under a `#name` line ([`parse_probe`]). /proc reads and shell
/// builtins only (a session is a holder pid file whose process is alive,
/// [`crate::hold::dir`] for dev): it runs while the window's own session
/// starts on the same CPUs, so it spawns as little as it can.
pub const PROBE: &str = "echo '#cpus'; nproc 2>/dev/null; echo '#loadavg'; cat /proc/loadavg; \
echo '#psi_cpu'; cat /proc/pressure/cpu 2>/dev/null; echo '#psi_mem'; cat /proc/pressure/memory 2>/dev/null; \
echo '#meminfo'; grep -E '^Mem(Total|Available):' /proc/meminfo; \
echo '#tabs'; for p in /tmp/ptxp-hold-1000/tab-*.pid; do [ -f \"$p\" ] && kill -0 \"$(cat \"$p\")\" 2>/dev/null && echo \"${p##*/}\"; done; true";

/// [`PROBE`]'s output; None without the CPU count or the load average.
pub fn parse_probe(stdout: &str) -> Option<Load> {
    let mut sec = "";
    let mut l = Load::default();
    let (mut have_cpus, mut have_load) = (false, false);
    let avg10 = |line: &str| line.split_whitespace().find_map(|w| w.strip_prefix("avg10=")).and_then(|v| v.parse::<f64>().ok());
    for line in stdout.lines() {
        let line = line.trim();
        if let Some(s) = line.strip_prefix('#') {
            sec = match s {
                "cpus" | "loadavg" | "psi_cpu" | "psi_mem" | "meminfo" | "tabs" => s,
                _ => "",
            };
            continue;
        }
        if line.is_empty() {
            continue;
        }
        match sec {
            "cpus" => {
                if let Ok(n) = line.parse::<u32>() {
                    l.cpus = n.max(1);
                    have_cpus = true;
                }
            }
            "loadavg" => {
                if let Some(v) = line.split_whitespace().next().and_then(|v| v.parse::<f64>().ok()) {
                    l.load1 = v;
                    have_load = true;
                }
            }
            "psi_cpu" if line.starts_with("some") => l.cpu_psi = avg10(line),
            "psi_mem" if line.starts_with("some") => l.mem_psi = avg10(line),
            "meminfo" => {
                let kb = line.split_whitespace().nth(1).and_then(|v| v.parse::<u64>().ok());
                if line.starts_with("MemTotal:") {
                    l.mem_total_kb = kb.unwrap_or(0);
                } else if line.starts_with("MemAvailable:") {
                    l.mem_avail_kb = kb.unwrap_or(0);
                }
            }
            "tabs" if line.split('\t').next().is_some_and(|n| n.starts_with("tab-")) => l.sessions += 1,
            _ => {}
        }
    }
    (have_cpus && have_load).then_some(l)
}

/// `<base>-N` for the lowest N ≥ 1 no box has: `main` → `main-1`, then
/// `main-2` once that exists (`ptxp new`, `ptxp fork` with no name).
pub fn next_free(base: &str, existing: &[String]) -> String {
    (1u32..)
        .map(|n| format!("{base}-{n}"))
        .find(|n| !existing.iter().any(|e| e == n))
        .unwrap_or_else(|| format!("{base}-x"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const CALM: &str = "#cpus\n2\n#loadavg\n0.02 0.01 0.00 1/111 1836\n#psi_cpu\nsome avg10=0.24 avg60=0.08 avg300=0.03 total=2485889\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n#psi_mem\nsome avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n#meminfo\nMemTotal:        4012345 kB\nMemAvailable:    3500000 kB\n#tabs\ntab-abc123\t/work\ntab-def456\t/work/app\n";

    fn load(cpus: u32, load1: f64, cpu_psi: f64, mem_psi: f64, avail_pct: u64, sessions: u32) -> Load {
        Load { cpus, load1, cpu_psi: Some(cpu_psi), mem_psi: Some(mem_psi), mem_total_kb: 100_000, mem_avail_kb: avail_pct * 1000, sessions }
    }

    #[test]
    fn the_probe_parses() {
        let l = parse_probe(CALM).unwrap();
        assert_eq!(l.cpus, 2);
        assert_eq!(l.load1, 0.02);
        assert_eq!(l.cpu_psi, Some(0.24));
        assert_eq!(l.mem_psi, Some(0.0), "the some line, not full");
        assert_eq!((l.mem_total_kb, l.mem_avail_kb), (4_012_345, 3_500_000));
        assert_eq!(l.sessions, 2);
        assert_eq!(l.summary(), "cpu 1% · mem 13% · 2 sessions");
    }

    #[test]
    fn a_probe_without_psi_or_tabs_still_reads() {
        let l = parse_probe("#cpus\n16\n#loadavg\n14.5 9 3 2/300 99\n#psi_cpu\n#psi_mem\n#meminfo\nMemTotal: 100 kB\nMemAvailable: 10 kB\n#tabs\n").unwrap();
        assert_eq!((l.cpus, l.cpu_psi, l.mem_psi, l.sessions), (16, None, None, 0));
        assert_eq!(l.cpu_pct(), 91);
        assert_eq!(l.mem_pct(), Some(90));
        assert_eq!(l.summary(), "cpu 91% · mem 90% · 0 sessions");
    }

    #[test]
    fn a_broken_probe_is_none() {
        assert_eq!(parse_probe(""), None);
        assert_eq!(parse_probe("#cpus\n4\n"), None, "no load average");
        assert_eq!(parse_probe("#loadavg\n1 1 1\n"), None, "no cpu count");
        assert_eq!(parse_probe("#cpus\nfour\n#loadavg\n1 1 1\n"), None);
        // Section names it does not know never count lines as tabs.
        let l = parse_probe("#cpus\n1\n#loadavg\n0 0 0\n#other\ntab-x\n").unwrap();
        assert_eq!(l.sessions, 0);
    }

    #[test]
    fn thresholds() {
        let t = Thresholds::default();
        assert!(t.busy(&load(4, 1.0, 1.0, 0.0, 60, 1)).is_empty(), "a calm box");
        assert_eq!(t.busy(&load(4, 3.5, 0.0, 0.0, 60, 1)), vec![Reason::Cpu], "load 0.875 per cpu");
        assert!(t.busy(&load(4, 3.4, 0.0, 0.0, 60, 1)).is_empty(), "load 0.85 per cpu is not over the line");
        assert_eq!(t.busy(&load(4, 0.5, 25.5, 0.0, 60, 1)), vec![Reason::Cpu], "cpu pressure");
        assert!(t.busy(&load(4, 0.5, 25.0, 0.0, 60, 1)).is_empty());
        assert_eq!(t.busy(&load(4, 0.5, 0.0, 10.5, 60, 1)), vec![Reason::Memory], "memory pressure");
        assert_eq!(t.busy(&load(4, 0.5, 0.0, 0.0, 14, 1)), vec![Reason::Memory], "under 15% available");
        assert!(t.busy(&load(4, 0.5, 0.0, 0.0, 15, 1)).is_empty());
        assert_eq!(t.busy(&load(4, 0.5, 0.0, 0.0, 60, 6)), vec![Reason::Sessions]);
        assert!(t.busy(&load(4, 0.5, 0.0, 0.0, 60, 5)).is_empty());
        assert_eq!(t.busy(&load(2, 4.0, 60.0, 20.0, 5, 9)), vec![Reason::Cpu, Reason::Memory, Reason::Sessions]);
        // Unknown PSI and memory never make a box busy.
        let bare = Load { cpus: 2, load1: 0.1, ..Load::default() };
        assert!(t.busy(&bare).is_empty());
    }

    #[test]
    fn the_policy_decides() {
        use Decision::*;
        for (busy, probed) in [(true, true), (false, true), (false, false)] {
            assert_eq!(decide(Policy::Here, busy, probed), Open, "here never asks");
        }
        assert_eq!(decide(Policy::Auto, false, true), Open);
        assert_eq!(decide(Policy::Auto, true, true), Inform, "busy: one line, never a question");
        assert_eq!(decide(Policy::Auto, false, false), Open, "a probe that failed is calm");
        assert_eq!(decide(Policy::Ask, true, true), Ask { new_by_default: true });
        assert_eq!(decide(Policy::Ask, false, true), Ask { new_by_default: false }, "asked on a calm box: n by default");
        assert_eq!(decide(Policy::Ask, false, false), Ask { new_by_default: false });
    }

    #[test]
    fn policies_parse() {
        assert_eq!(Policy::parse("ASK"), Some(Policy::Ask));
        assert_eq!(Policy::parse(" auto "), Some(Policy::Auto));
        assert_eq!(Policy::parse("main"), Some(Policy::Here), "the old name still parses");
        assert_eq!(Policy::parse("here"), Some(Policy::Here));
        assert_eq!(Policy::parse("sometimes"), None);
        assert_eq!(Policy::default(), Policy::Auto);
        for p in [Policy::Ask, Policy::Auto, Policy::Here] {
            assert_eq!(Policy::parse(p.as_str()), Some(p));
        }
    }

    #[test]
    fn the_question_reads() {
        let l = load(4, 3.68, 30.0, 0.0, 19, 5);
        assert_eq!(question("your computer", Some(&l), true, false), "your computer is busy · cpu 92% · mem 81% · 5 sessions — open this window on a new machine?");
        assert_eq!(question("your computer", Some(&l), true, true), "your computer is busy · cpu 92% · mem 81% · 5 sessions — open this window on");
        assert_eq!(question("main-2", None, false, false), "main-2 — open this window on a new machine?");
        assert_eq!(busy_line("your computer", &l), "your computer is busy · cpu 92% · mem 81% · 5 sessions — this window opens here; ptxp new gives a task its own machine");
    }

    #[test]
    fn next_free_names() {
        let have = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(next_free("main", &have(&["main"])), "main-1");
        assert_eq!(next_free("main", &have(&["main", "main-1", "main-2", "main-4"])), "main-3");
        assert_eq!(next_free("api", &have(&["main-1"])), "api-1");
        assert_eq!(next_free("main-2", &have(&["main-2"])), "main-2-1");
    }

    /// The probe's sessions: live holders only (a stale pid file is no session).
    #[test]
    fn the_probe_counts_live_holders() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("tab-live.pid"), std::process::id().to_string()).unwrap();
        std::fs::write(d.path().join("tab-gone.pid"), "999999999").unwrap();
        std::fs::write(d.path().join("other.pid"), std::process::id().to_string()).unwrap();
        let tabs = PROBE.split("echo '#tabs';").nth(1).unwrap().replace("/tmp/ptxp-hold-1000", &d.path().to_string_lossy());
        let Ok(out) = std::process::Command::new("sh").arg("-c").arg(format!("echo '#cpus'; echo 2; echo '#loadavg'; echo '0 0 0'; echo '#tabs'; {tabs}")).output() else { return };
        let l = parse_probe(&String::from_utf8_lossy(&out.stdout)).unwrap();
        assert_eq!(l.sessions, 1, "{}", String::from_utf8_lossy(&out.stdout));
    }

    #[test]
    fn the_probe_is_valid_sh() {
        let Ok(out) = std::process::Command::new("sh").arg("-n").arg("-c").arg(PROBE).output() else { return };
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    }
}
