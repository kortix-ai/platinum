//! What keeps a box awake: real activity in a held session, never an open
//! window alone.
//!
//! A box is billed every second it runs (a 16 vCPU / 64 GB box is about
//! $29 a day), and Platinum's idle timer only sees API calls, so `ptxp agent`
//! tells it the box is in use ([`crate::hold::busy`]). Before, a session
//! counted as in use whenever a window was attached or its shell had any
//! child: an idle `claude`, `vim` or `pnpm dev` at its prompt kept a box up
//! for days. Now a session counts only for what happened in it within
//! [`WINDOW_SECS`]:
//!
//! - input: a keystroke, a paste, a fresh window opened on it;
//! - output: at least [`OUT_FLOOR`] bytes in one minute (a build's log, an
//!   agent's stream and spinner; a status line redrawn now and then is less);
//! - work: its processes used [`CPU_FLOOR`] of a core, or moved [`IO_FLOOR`]
//!   bytes a second (an agent streaming from its model, a test suite), between
//!   two samples. The children a process already reaped count too
//!   (`cutime`), so `make` running short `cc`s is seen.
//!
//! And whatever else is going on, no input in any session for
//! [`BACKSTOP_SECS`] lets the box stop: nobody has touched it since.
//!
//! The session's server records input and output in `<session>.act`
//! (`<input unix> <output unix>`, rewritten at most every [`ACT_EVERY`] s);
//! the samples of each session's process tree live in `activity.state` beside
//! it, written by [`assess`] (the only reader, `ptxp agent`, every 4 minutes).
//! Reading files and /proc only: connecting to a session would count.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Activity this recent keeps the box awake. With the idle timer (30 min
/// for an extra box; the primary has none and runs until `ptxp stop`) a box
/// with nothing going on sleeps at most WINDOW + timer + one 4-minute tick
/// after the last real activity.
pub const WINDOW_SECS: u64 = 25 * 60;
/// No input in any session for this long: a box with an idle timer (an
/// extra; the primary has none) may stop, busy or not.
pub const BACKSTOP_SECS: u64 = 8 * 3600;
/// Output bytes within one minute that count as activity.
pub const OUT_FLOOR: usize = 1024;
/// Share of one core, averaged between two samples, that counts as activity.
pub const CPU_FLOOR: f64 = 0.03;
/// Bytes read and written per second (all of the session's processes,
/// sockets included) that count as activity.
pub const IO_FLOOR: f64 = 16.0 * 1024.0;
/// `<session>.act` is rewritten at most this often (seconds).
pub const ACT_EVERY: u64 = 15;
const STATE: &str = "activity.state";

pub fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

pub(crate) fn act_path(d: &Path, session: &str) -> PathBuf {
    d.join(format!("{session}.act"))
}

/// The server's side: input and output as they happen, on disk at most every
/// [`ACT_EVERY`] s (an atomic rename, so a reader never sees half a line).
pub(crate) struct Recorder {
    path: PathBuf,
    input: u64,
    output: u64,
    written: (u64, u64),
    minute: u64,
    bytes: usize,
}

impl Recorder {
    /// A new session: no input yet. A window opened on it is (its HELLO);
    /// a session the box restored after a restart, with nobody there, is not
    /// (it kept a restarted box awake for the whole window).
    pub(crate) fn new(path: PathBuf, now: u64) -> Recorder {
        let mut r = Recorder { path, input: 0, output: 0, written: (0, 0), minute: now, bytes: 0 };
        r.write();
        r
    }

    pub(crate) fn input(&mut self, now: u64) {
        self.input = now;
        if now >= self.written.0 + ACT_EVERY {
            self.write();
        }
    }

    pub(crate) fn output(&mut self, n: usize, now: u64) {
        if now >= self.minute + 60 {
            self.minute = now;
            self.bytes = 0;
        }
        self.bytes = self.bytes.saturating_add(n);
        if self.bytes >= OUT_FLOOR {
            self.output = now;
            if now >= self.written.1 + ACT_EVERY {
                self.write();
            }
        }
    }

    fn write(&mut self) {
        let tmp = self.path.with_extension("act.new");
        if std::fs::write(&tmp, format!("{} {}\n", self.input, self.output)).is_ok() && std::fs::rename(&tmp, &self.path).is_ok() {
            self.written = (self.input, self.output);
        }
    }
}

/// `(input, output)` from `<session>.act`.
pub(crate) fn read_act(p: &Path) -> Option<(u64, u64)> {
    let s = std::fs::read_to_string(p).ok()?;
    let mut it = s.split_whitespace().map(|x| x.parse::<u64>().ok());
    Some((it.next()??, it.next()??))
}

/// The shell and everything under it (each task's `children`), at most 4096.
fn tree(proc_: &Path, root: u32) -> Vec<u32> {
    let mut out = vec![root];
    let mut i = 0;
    while i < out.len() && out.len() < 4096 {
        let pid = out[i];
        i += 1;
        let Ok(tasks) = std::fs::read_dir(proc_.join(format!("{pid}/task"))) else { continue };
        for t in tasks.flatten() {
            let Ok(c) = std::fs::read_to_string(t.path().join("children")) else { continue };
            for k in c.split_whitespace().filter_map(|k| k.parse::<u32>().ok()) {
                if !out.contains(&k) {
                    out.push(k);
                }
            }
        }
    }
    out
}

/// utime + stime + cutime + cstime of `/proc/<pid>/stat` (clock ticks).
fn ticks(proc_: &Path, pid: u32) -> u64 {
    let Ok(s) = std::fs::read_to_string(proc_.join(format!("{pid}/stat"))) else { return 0 };
    // The command name can hold spaces and parens: fields start after the last ')'.
    let Some(rest) = s.rfind(')').map(|i| &s[i + 1..]) else { return 0 };
    let f: Vec<&str> = rest.split_whitespace().collect();
    // rest[0] is field 3 (state): utime..cstime are fields 14..17.
    (11..15).filter_map(|i| f.get(i)?.parse::<u64>().ok()).sum()
}

/// rchar + wchar of `/proc/<pid>/io` (bytes through read/write, sockets included).
fn io(proc_: &Path, pid: u32) -> u64 {
    let Ok(s) = std::fs::read_to_string(proc_.join(format!("{pid}/io"))) else { return 0 };
    s.lines().filter_map(|l| l.strip_prefix("rchar:").or_else(|| l.strip_prefix("wchar:"))).filter_map(|v| v.trim().parse::<u64>().ok()).sum()
}

/// One session's last sample.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Sample {
    pid: u32,
    ticks: u64,
    io: u64,
    at: u64,
    /// When its processes last worked (0: never seen working).
    busy_at: u64,
}

fn read_state(p: &Path) -> BTreeMap<String, Sample> {
    let mut m = BTreeMap::new();
    for l in std::fs::read_to_string(p).unwrap_or_default().lines() {
        let f: Vec<&str> = l.split_whitespace().collect();
        let n = |i: usize| f.get(i).and_then(|x| x.parse::<u64>().ok());
        if let (Some(s), Some(pid), Some(ticks), Some(io), Some(at), Some(busy_at)) = (f.first(), n(1), n(2), n(3), n(4), n(5)) {
            m.insert(s.to_string(), Sample { pid: pid as u32, ticks, io, at, busy_at });
        }
    }
    m
}

fn write_state(p: &Path, m: &BTreeMap<String, Sample>) {
    let body: String = m.iter().map(|(s, x)| format!("{s} {} {} {} {} {}\n", x.pid, x.ticks, x.io, x.at, x.busy_at)).collect();
    let tmp = p.with_extension("state.new");
    if std::fs::write(&tmp, body).is_ok() {
        let _ = std::fs::rename(&tmp, p);
    }
}

/// Whether the box is in use, and the sentence why (for the agent's log).
#[derive(Clone, Debug, PartialEq)]
pub struct Verdict {
    pub busy: bool,
    pub why: String,
}

fn ago(now: u64, t: u64) -> String {
    let s = now.saturating_sub(t);
    if s < 120 {
        format!("{s} s ago")
    } else {
        format!("{} min ago", s / 60)
    }
}

/// The sessions in `d` against `proc_` at `now` (unix seconds), `hz` clock
/// ticks a second. Samples each session's processes and keeps the sample.
pub fn assess(d: &Path, proc_: &Path, now: u64, hz: u64) -> Verdict {
    let state_path = d.join(STATE);
    let prev = read_state(&state_path);
    let mut next = BTreeMap::new();
    let mut newest_input = 0u64;
    let mut best: Option<(u64, String)> = None;
    let Ok(rd) = std::fs::read_dir(d) else { return Verdict { busy: false, why: "no sessions".into() } };
    for e in rd.flatten() {
        let n = e.file_name().to_string_lossy().into_owned();
        let Some(s) = n.strip_suffix(".pid") else { continue };
        let Some(pid) = std::fs::read_to_string(e.path()).ok().and_then(|p| p.trim().parse::<u32>().ok()) else { continue };
        if !proc_.join(pid.to_string()).exists() {
            continue; // the shell (and its server) is gone
        }
        // A server from before `.act` existed: its start is the last input known.
        let started = e.metadata().ok().and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_secs());
        let (input, output) = read_act(&act_path(d, s)).unwrap_or((started, 0));
        newest_input = newest_input.max(input);
        let pids = tree(proc_, pid);
        let (t, b) = pids.iter().fold((0u64, 0u64), |(t, b), p| (t + ticks(proc_, *p), b + io(proc_, *p)));
        let mut cpu_note = String::new();
        let busy_at = match prev.get(s).filter(|p| p.pid == pid && p.at < now) {
            Some(p) => {
                let dt = (now - p.at) as f64;
                let cpu = t.saturating_sub(p.ticks) as f64 / (dt * hz.max(1) as f64);
                let rate = b.saturating_sub(p.io) as f64 / dt;
                if cpu >= CPU_FLOOR || rate >= IO_FLOOR {
                    cpu_note = format!("{:.0}% of a core, {:.0} KB/s", cpu * 100.0, rate / 1024.0);
                    now
                } else {
                    p.busy_at
                }
            }
            None => 0,
        };
        next.insert(s.to_string(), Sample { pid, ticks: t, io: b, at: now, busy_at });
        for (at, what) in [(input, "input"), (output, "output"), (busy_at, "work")] {
            if at > 0 && now.saturating_sub(at) <= WINDOW_SECS && best.as_ref().is_none_or(|(b, _)| at > *b) {
                let detail = if what == "work" && !cpu_note.is_empty() { format!(" ({cpu_note})") } else { String::new() };
                best = Some((at, format!("{s}: {what} {}{detail}", ago(now, at))));
            }
        }
    }
    write_state(&state_path, &next);
    if next.is_empty() {
        return Verdict { busy: false, why: "no sessions".into() };
    }
    if now.saturating_sub(newest_input) > BACKSTOP_SECS {
        return Verdict { busy: false, why: format!("no input in any session for {} h: a box with an idle timer may sleep", now.saturating_sub(newest_input) / 3600) };
    }
    match best {
        Some((_, why)) => Verdict { busy: true, why },
        None => Verdict { busy: false, why: format!("{} session(s), nothing in the last {} min", next.len(), WINDOW_SECS / 60) },
    }
}
