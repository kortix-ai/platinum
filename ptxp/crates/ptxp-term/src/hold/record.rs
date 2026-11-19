//! Session continuity: every held session's state, kept on the home volume
//! so a restart, a host loss, an idle stop or a crash never loses it.
//!
//! The sessions themselves live in `/tmp` ([`super::dir`]) and die with the
//! machine. Each session's server writes, at most every [`SAVE_EVERY`] while
//! anything happens in it (nothing while it is idle), `~/.pt/sessions/<machine>/<session>.json` (its
//! directory, the command in its foreground, a few environment essentials,
//! the coding agent running there with its session id and resume command,
//! its size and stream offset) and `<session>.tail` (the last [`TAIL`] bytes
//! of its output). A session that ends on purpose (its shell exited, its
//! window was closed) removes both; one that the machine took down keeps
//! them, and the next server under its name starts from them: in its
//! directory, with its scrollback tail, and the agent's resume command typed
//! at the prompt but never run.
//!
//! The writes happen on a thread of the server's own, dropped rather than
//! queued when one is still going: a slow or hung home volume never stalls a
//! window.

use super::agents::{self, Agent};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::Duration;

/// The output a restored session shows again.
pub const TAIL: usize = 64 << 10;
/// A session with anything new (input or output) is written at most this
/// often; one where nothing happens, never.
pub const SAVE_EVERY: Duration = Duration::from_secs(5);

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Record {
    pub v: u32,
    pub session: String,
    /// The boot it was written in.
    pub boot: String,
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cmd: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<Agent>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    /// The session's stream offset at the end of the tail.
    pub total: u64,
    pub cols: u16,
    pub rows: u16,
    /// Unix seconds.
    pub at: u64,
    /// Saved, its holder ended (no window for [`super::PARK_AFTER`]): when,
    /// in Unix seconds. The machine's restore leaves it be; a window that
    /// comes back to it starts it from here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parked: Option<u64>,
}

/// This machine's name: box setup's file (a rename rewrites it), else
/// `$PT_BOX` (a holder started before a rename keeps the old one).
pub fn machine() -> Option<String> {
    std::fs::read_to_string(ptxp_api::spec::BOX_NAME_FILE)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| std::env::var("PT_BOX").ok().filter(|s| !s.trim().is_empty()))
        .filter(|m| super::valid(m))
}

/// Where `d` (a machine's records, `…/.pt/sessions/<machine>`) is now:
/// under the machine's current name once it was renamed, so a session that
/// outlives a rename keeps its record where a restart looks for it.
pub fn current(d: &Path, machine: Option<&str>) -> PathBuf {
    let under_sessions = d.parent().is_some_and(|p| p.ends_with(".pt/sessions"));
    match (machine, d.file_name().and_then(|n| n.to_str())) {
        (Some(m), Some(n)) if under_sessions && m != n => d.with_file_name(m),
        _ => d.to_path_buf(),
    }
}

/// Where this machine's sessions are recorded: `$PTXP_SESSIONS_DIR` (tests),
/// else `~/.pt/sessions/<machine>` on a machine; None off one.
pub fn dir() -> Option<PathBuf> {
    if let Some(d) = std::env::var_os("PTXP_SESSIONS_DIR").filter(|d| !d.is_empty()) {
        return Some(PathBuf::from(d));
    }
    let home = std::env::var_os("HOME").filter(|h| !h.is_empty())?;
    Some(PathBuf::from(home).join(".pt/sessions").join(machine()?))
}

/// This kernel's boot id ("" off Linux).
pub fn boot_id() -> String {
    std::fs::read_to_string("/proc/sys/kernel/random/boot_id").map(|s| s.trim().to_string()).unwrap_or_default()
}

fn json(d: &Path, session: &str) -> PathBuf {
    d.join(format!("{session}.json"))
}

fn tail(d: &Path, session: &str) -> PathBuf {
    d.join(format!("{session}.tail"))
}

/// A session's record and its tail, when one was kept.
pub fn load(d: &Path, session: &str) -> Option<(Record, Vec<u8>)> {
    let r: Record = serde_json::from_slice(&std::fs::read(json(d, session)).ok()?).ok()?;
    (r.session == session).then(|| {
        let mut t = std::fs::read(tail(d, session)).unwrap_or_default();
        let over = t.len().saturating_sub(TAIL);
        t.drain(..over);
        (r, t)
    })
}

/// Every session recorded in `d`.
pub fn list(d: &Path) -> Vec<Record> {
    let Ok(rd) = std::fs::read_dir(d) else { return Vec::new() };
    let mut v: Vec<Record> = rd
        .flatten()
        .filter_map(|e| {
            let n = e.file_name().to_string_lossy().into_owned();
            let s = n.strip_suffix(".json")?;
            super::valid(s).then(|| load(d, s).map(|x| x.0)).flatten()
        })
        .collect();
    v.sort_by(|a, b| a.session.cmp(&b.session));
    v
}

fn write_atomic(p: &Path, b: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let tmp = p.with_extension(format!("tmp{}", std::process::id()));
    let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp)?;
    f.write_all(b)?;
    drop(f);
    std::fs::rename(&tmp, p)
}

fn mkdir(d: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(d)
}

/// Write `r` and its tail (the tail first: a record never points past it).
pub fn save(d: &Path, r: &Record, t: &[u8]) -> std::io::Result<()> {
    mkdir(d)?;
    write_atomic(&tail(d, &r.session), t)?;
    write_atomic(&json(d, &r.session), &serde_json::to_vec_pretty(r).map_err(std::io::Error::other)?)
}

/// The session ended on purpose: nothing to bring back.
pub fn remove(d: &Path, session: &str) {
    let _ = std::fs::remove_file(json(d, session));
    let _ = std::fs::remove_file(tail(d, session));
}

/// The tail of `out` worth keeping: at most [`TAIL`] bytes, from a line start.
pub fn tail_of(out: &[u8]) -> &[u8] {
    if out.len() <= TAIL {
        return out;
    }
    let t = &out[out.len() - TAIL..];
    match t.iter().position(|b| *b == b'\n') {
        Some(nl) => &t[nl + 1..],
        None => t,
    }
}

enum Job {
    /// `rec` as the server knows it; the shell `pid` to read the rest from;
    /// told whether it was written ([`Writer::park`]).
    Save(Box<Record>, Vec<u8>, u32, Option<mpsc::Sender<bool>>),
    Remove(String, mpsc::Sender<()>),
}

/// The server's writer thread.
pub struct Writer {
    tx: mpsc::SyncSender<Job>,
}

impl Writer {
    /// `proc_`: where /proc is (None: not on Linux, nothing read); `home`:
    /// where the agents keep their sessions.
    pub fn start(d: PathBuf, proc_: Option<PathBuf>, home: PathBuf) -> Writer {
        let (tx, rx) = mpsc::sync_channel::<Job>(1);
        // SAFETY: sysconf cannot fail for _SC_CLK_TCK.
        let hz = unsafe { libc::sysconf(libc::_SC_CLK_TCK) }.max(1) as u64;
        std::thread::spawn(move || {
            for job in rx {
                match job {
                    Job::Save(mut r, t, pid, done) => {
                        if let Some(p) = &proc_ {
                            let seen = agents::inspect(p, pid, &home, hz);
                            if let Some(c) = seen.cwd.filter(|c| !c.is_empty()) {
                                r.cwd = c;
                            }
                            // What the server still knows of a restored session's
                            // agent (typed, not run yet) stays unless one runs now.
                            r.cmd = seen.cmd;
                            if seen.agent.is_some() || r.agent.is_none() {
                                r.agent = seen.agent;
                            }
                            if !seen.env.is_empty() || r.env.is_empty() {
                                r.env = seen.env;
                            }
                        }
                        let ok = save(&current(&d, machine().as_deref()), &r, &t).is_ok();
                        if let Some(done) = done {
                            let _ = done.send(ok);
                        }
                    }
                    Job::Remove(s, done) => {
                        remove(&d, &s);
                        remove(&current(&d, machine().as_deref()), &s);
                        let _ = done.send(());
                    }
                }
            }
        });
        Writer { tx }
    }

    /// Queue a save; false when one is still being written (try again later).
    pub fn save(&self, r: Record, t: Vec<u8>, shell: u32) -> bool {
        self.tx.try_send(Job::Save(Box::new(r), t, shell, None)).is_ok()
    }

    /// Write `r` now, waiting up to `wait` for it to be on disk: true once
    /// it is (the session may then end, nothing of it is lost).
    pub fn park(&self, r: Record, t: Vec<u8>, shell: u32, wait: Duration) -> bool {
        let (done, rx) = mpsc::channel();
        let until = std::time::Instant::now() + wait;
        let mut job = Some(Job::Save(Box::new(r), t, shell, Some(done)));
        while let Some(j) = job.take() {
            match self.tx.try_send(j) {
                Ok(()) => break,
                Err(mpsc::TrySendError::Full(j)) if std::time::Instant::now() < until => {
                    job = Some(j);
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(_) => return false,
            }
        }
        rx.recv_timeout(until.saturating_duration_since(std::time::Instant::now())).unwrap_or(false)
    }

    /// Remove the record, waiting up to `wait` for it to be gone (a session
    /// that ended on purpose must not come back at the next start).
    pub fn remove(&self, session: &str, wait: Duration) {
        let (done, rx) = mpsc::channel();
        let job = Job::Remove(session.to_string(), done);
        let until = std::time::Instant::now() + wait;
        let mut job = Some(job);
        while let Some(j) = job.take() {
            match self.tx.try_send(j) {
                Ok(()) => break,
                Err(mpsc::TrySendError::Full(j)) if std::time::Instant::now() < until => {
                    job = Some(j);
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(_) => return,
            }
        }
        let _ = rx.recv_timeout(until.saturating_duration_since(std::time::Instant::now()));
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_record_follows_its_machines_new_name() {
        let d = std::path::Path::new("/home/dev/.pt/sessions/main2");
        assert_eq!(current(d, Some("marko")), std::path::Path::new("/home/dev/.pt/sessions/marko"));
        assert_eq!(current(d, Some("main2")), d);
        assert_eq!(current(d, None), d, "no name known: where it was");
        let fixture = std::path::Path::new("/tmp/x/records");
        assert_eq!(current(fixture, Some("marko")), fixture, "a folder named outright ($PTXP_SESSIONS_DIR) stays");
    }

    use super::*;

    #[test]
    fn a_record_round_trips_and_ends_on_purpose() {
        let d = tempfile::tempdir().unwrap();
        let r = Record { v: 1, session: "tab-a".into(), boot: "b1".into(), cwd: "/work/x".into(), total: 4096, cols: 120, rows: 40, at: 1, ..Record::default() };
        save(d.path(), &r, b"line 1\r\nline 2\r\n$ ").unwrap();
        assert_eq!(load(d.path(), "tab-a"), Some((r.clone(), b"line 1\r\nline 2\r\n$ ".to_vec())));
        assert_eq!(list(d.path()), vec![r]);
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(d.path().join("tab-a.json")).unwrap().permissions().mode() & 0o777, 0o600);
        remove(d.path(), "tab-a");
        assert_eq!(load(d.path(), "tab-a"), None);
        assert!(list(d.path()).is_empty());
    }

    #[test]
    fn the_tail_is_the_last_bytes_from_a_line_start() {
        let mut out = b"x".repeat(TAIL);
        out.extend_from_slice(b"\nkept\n$ ");
        assert_eq!(tail_of(&out), b"kept\n$ ");
        assert_eq!(tail_of(b"short"), b"short");
    }

    #[test]
    fn the_writer_reads_the_rest_and_removes_before_it_says_so() {
        let d = tempfile::tempdir().unwrap();
        let w = Writer::start(d.path().to_path_buf(), None, PathBuf::from("/nonexistent"));
        let r = Record { v: 1, session: "tab-w".into(), cwd: "/w".into(), ..Record::default() };
        assert!(w.save(r, b"out".to_vec(), 1));
        let t0 = std::time::Instant::now();
        while load(d.path(), "tab-w").is_none() && t0.elapsed() < Duration::from_secs(5) {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(load(d.path(), "tab-w").unwrap().1, b"out");
        w.remove("tab-w", Duration::from_secs(5));
        assert_eq!(load(d.path(), "tab-w"), None, "gone when remove returns");
    }
}
