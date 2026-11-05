//! `ptxp hold <session>`: the box side of a window. A shell on its own PTY,
//! held by a small server (dtach/abduco style) so a dropped connection comes
//! back to the same shell, with the PTY's bytes passed through untouched.
//!
//! Why not tmux: tmux is a terminal emulator that redraws its grid, and it
//! drops intermediate frames when output outruns the client. `seq 1 3000`
//! left ~300 lines in the local scrollback; native scrollback needs every
//! byte. tmux stays on the box for people who want it, not in the byte path.
//!
//! The server keeps the last [`RING`] bytes with their absolute offset. The
//! client prints [`crate::READY`] as `ESC _ptxp;<tty>;<offset> ESC \`, and
//! attach counts the bytes it showed after it, so a reconnect asks for
//! `--from <offset>` and gets exactly what it missed: no gap, no repeat. A
//! shell that ended is announced with [`END`] (invisible, stripped by attach).
//!
//! A resize arrives as a RESIZE frame from `ptxp hold --resize` (attach runs
//! it over exec): the client sits in a session of its own (`su -c` calls
//! setsid), so no SIGWINCH from its terminal reaches it.
//!
//! Frames on the unix socket, both ways: `[kind u8][len u32 BE][payload]`.
//! No threads, no runtime: one poll loop each, so the fork is safe.

use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// The bytes a reconnect can catch up on.
pub const RING: usize = 4 << 20;
/// A fresh attach to a running session (`--tab`) replays at most this much.
const REPLAY: usize = 64 << 10;
/// The newest client this far behind pauses the shell's output (backpressure:
/// a burst is slowed, never dropped).
const PAUSE_AT: usize = 1 << 20;
/// An older client this far behind is dropped (its connection is dead; it
/// comes back with `--from`).
const DROP_AT: usize = 8 << 20;
/// How often the foreground is looked at while a program's reports are on.
const SHELL_CHECK: Duration = Duration::from_millis(200);
/// Printed by the client when the shell ended: attach strips it and ends the window.
pub const END: &[u8] = b"\x1b_ptxp-end\x1b\\";
/// `PTXP_HOLD_PROTO=2` in the client's environment (attach's init line
/// sets it): its marker also names where the replay ends and the terminal
/// modes the program had set where the stream resumes,
/// `ESC _ptxp;<tty>;<offset>;<total>;<modes> ESC \`. Without it the marker
/// is the old `<tty>;<offset>` an older attach parses.
pub const PROTO_ENV: &str = "PTXP_HOLD_PROTO";
/// The window a client is a connection of (attach's init line sets it): a
/// window that connects again supersedes its older connections, whose input
/// is no longer typed.
pub const CLIENT_ENV: &str = "PTXP_HOLD_CLIENT";

#[doc(hidden)]
pub const HELLO: u8 = 1;
#[doc(hidden)]
pub const DATA: u8 = 2;
#[doc(hidden)]
pub const RESIZE: u8 = 3;
#[doc(hidden)]
pub const KILL: u8 = 4;
#[doc(hidden)]
pub const START: u8 = 5;
#[doc(hidden)]
pub const EXIT: u8 = 6;
/// `ptxp hold --park` to a server: save the session and end its holder if
/// no window came since the payload's Unix seconds (u64 BE) and none is
/// connected. Answered with [`PARKED`] (`[1]`: saved, ending; `[0]`: not).
#[doc(hidden)]
pub const PARK: u8 = 7;
#[doc(hidden)]
pub const PARKED: u8 = 8;

/// A session no window has been attached to for this long is saved (its
/// record: directory, scrollback tail, agent and resume command) and its
/// holder ended; a window that comes back starts it again from there
/// (founder, 2026-11-05: housekeeping is automatic and nothing is lost).
pub const PARK_AFTER: Duration = Duration::from_secs(7 * 24 * 3600);

/// `/tmp/ptxp-hold-<uid>` (0700); `$PTXP_HOLD_DIR` in tests.
pub fn dir() -> PathBuf {
    if let Some(d) = std::env::var_os("PTXP_HOLD_DIR").filter(|d| !d.is_empty()) {
        return PathBuf::from(d);
    }
    // SAFETY: getuid cannot fail.
    PathBuf::from(format!("/tmp/ptxp-hold-{}", unsafe { libc::getuid() }))
}

/// Where a session's shell starts: where a restored one was, else the
/// window's folder (`--dir`, the computer's cwd on the box), else its
/// nearest existing parent (a folder not on the box yet opens in the one
/// above it, never in an unrelated one), else `/work`, the home, `/`.
pub fn start_cwd(was: Option<&str>, dir: Option<&str>, home: &str, is_dir: impl Fn(&str) -> bool) -> String {
    if let Some(w) = was.filter(|w| is_dir(w)) {
        return w.to_string();
    }
    if let Some(d) = dir.filter(|d| d.starts_with('/')) {
        let mut p = Path::new(d);
        loop {
            let s = p.to_string_lossy();
            if s == "/" || s.is_empty() {
                break;
            }
            if is_dir(&s) {
                return s.into_owned();
            }
            match p.parent() {
                Some(up) => p = up,
                None => break,
            }
        }
    }
    ["/work", home].into_iter().find(|p| is_dir(p)).unwrap_or("/").to_string()
}

fn d_pid(dir: &Path, session: &str) -> PathBuf {
    dir.join(format!("{session}.pid"))
}

fn sock(dir: &Path, session: &str) -> PathBuf {
    dir.join(format!("{session}.sock"))
}

/// `[A-Za-z0-9_-]`, as `session_name` makes them.
pub fn valid(session: &str) -> bool {
    !session.is_empty() && session.len() <= 64 && session.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

#[derive(Clone, Debug, Default)]
pub struct HoldOpts {
    pub session: String,
    pub cols: u16,
    pub rows: u16,
    /// Where a new shell starts (else /work, else home).
    pub dir: Option<String>,
    /// Resume the stream at this offset (a reconnect).
    pub from: Option<u64>,
    /// Where the session's state is kept for after a restart
    /// ([`record::dir`]; None: nowhere).
    pub records: Option<PathBuf>,
}

/// What `ptxp hold` was asked to do.
#[derive(Clone, Debug)]
pub enum Action {
    Attach(HoldOpts),
    /// Start the session detached (a restore after a restart).
    Spawn(HoldOpts),
    /// `yes` / `no`.
    Has(String),
    Kill(String),
    /// Size the session's PTY (attach's resize: no signal reaches a client
    /// that `su -c` put in a session of its own).
    Resize(String, u16, u16),
    /// `name\tcwd` per running session.
    List,
    /// Start every recorded session that is not running (the machine
    /// started: `ptxp agent` runs it).
    Restore,
    /// Save and end every session no window came to for [`PARK_AFTER`]
    /// (`ptxp agent` runs it every hour).
    Park,
}

/// The exit code. Never prints anything a window would show except the
/// shell's own bytes and the two markers.
pub fn main(a: Action) -> i32 {
    let d = dir();
    let recs = record::dir();
    let r = match a {
        Action::Attach(o) => attach(&d, &HoldOpts { records: recs, ..o }),
        Action::Spawn(o) => ensure(&d, &HoldOpts { records: recs, ..o }).map(|_| 0),
        Action::Restore => {
            // Started by `ptxp agent`, whose environment is not a login's: the
            // sessions get the user's own (their shell, home, a plain PATH).
            login_env();
            reap_orphans(&d);
            let n = recs.map(|r| restore_settling(&d, &r)).unwrap_or(0);
            println!("{n} session(s) restored");
            Ok(0)
        }
        Action::Has(s) => {
            println!("{}", if connect(&d, &s).is_some() { "yes" } else { "no" });
            Ok(0)
        }
        Action::Kill(s) => {
            if let Some(mut c) = connect(&d, &s) {
                let _ = frame(&mut c, KILL, &[]);
            }
            Ok(0)
        }
        Action::Resize(s, cols, rows) => {
            if let Some(mut c) = connect(&d, &s) {
                let mut p = cols.to_be_bytes().to_vec();
                p.extend_from_slice(&rows.to_be_bytes());
                let _ = frame(&mut c, RESIZE, &p);
            }
            Ok(0)
        }
        Action::List => {
            for (name, cwd) in list(&d) {
                println!("{name}\t{cwd}");
            }
            // Saved ones a window can come back to (an older attach reads the name).
            for (name, cwd) in recs.as_deref().map(|r| saved(&d, r)).unwrap_or_default() {
                println!("{name}\t{cwd}\tsaved");
            }
            Ok(0)
        }
        Action::Park => {
            login_env();
            let n = recs.map(|r| park_idle(&d, &r, activity::now(), PARK_AFTER).len()).unwrap_or(0);
            println!("{n} session(s) saved and ended");
            Ok(0)
        }
    };
    r.unwrap_or_else(|e| {
        eprintln!("ptxp hold: {e}");
        1
    })
}

pub mod activity;
pub mod agents;
pub mod record;

/// A machine up for less than this may still be receiving its home
/// volume's last writes from before the restart: they are merged in after
/// it starts (prod 2026-10-28: records written in the last ~10 s before a
/// stop arrived 6–9 s after the start).
pub const SETTLE: Duration = Duration::from_secs(120);
/// How long a window coming back to its session waits for the session's
/// record to arrive, on a machine that is settling.
pub const RECORD_WAIT: Duration = Duration::from_secs(30);

/// This user's login environment, as a window's `su - dev` gives it.
fn login_env() {
    // SAFETY: getpwuid returns static storage or null; read at once.
    let (home, shell, user) = unsafe {
        let p = libc::getpwuid(libc::getuid());
        if p.is_null() {
            return;
        }
        let s = |c: *const libc::c_char| if c.is_null() { String::new() } else { std::ffi::CStr::from_ptr(c).to_string_lossy().into_owned() };
        (s((*p).pw_dir), s((*p).pw_shell), s((*p).pw_name))
    };
    // No threads yet in this process (hold starts no runtime): safe to set.
    for (k, v) in [("HOME", home), ("SHELL", shell), ("USER", user.clone()), ("LOGNAME", user)] {
        if !v.is_empty() {
            std::env::set_var(k, v);
        }
    }
    std::env::set_var("PATH", "/usr/local/bin:/usr/bin:/bin");
    std::env::set_var("TERM", "xterm-256color");
}

/// One line in `<hold dir>/restore.log`: what was restored, waited for or
/// started over, and when (kept under 64 KiB).
fn trace(d: &Path, msg: &str) {
    use std::io::Write;
    let p = d.join("restore.log");
    if std::fs::metadata(&p).is_ok_and(|m| m.len() > 64 << 10) {
        let _ = std::fs::rename(&p, d.join("restore.log.1"));
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&p) {
        let up = uptime().map(|u| format!(" up {:.1}s", u.as_secs_f64())).unwrap_or_default();
        let _ = writeln!(f, "{}{up} [{}] {msg}", activity::now(), std::process::id());
    }
}

/// Seconds since this machine booted (None off Linux).
fn uptime() -> Option<Duration> {
    let s = std::fs::read_to_string("/proc/uptime").ok()?;
    Some(Duration::from_secs_f64(s.split_whitespace().next()?.parse().ok()?))
}

fn settling() -> bool {
    std::env::var_os("PTXP_HOLD_SETTLING").is_some() || uptime().is_some_and(|u| u < SETTLE)
}

/// [`restore_all`], and on a machine that is settling ([`SETTLE`]) again
/// every second until it has settled: records that arrive late come back too.
pub fn restore_settling(d: &Path, recs: &Path) -> usize {
    let mut n = restore_all(d, recs);
    let t0 = Instant::now();
    while settling() && t0.elapsed() < SETTLE {
        std::thread::sleep(Duration::from_secs(1));
        n += restore_all(d, recs);
    }
    n
}

/// Start every session recorded in `recs` that is not running (each in its
/// directory, with its tail, its agent's resume command typed): how many.
pub fn restore_all(d: &Path, recs: &Path) -> usize {
    let mut n = 0;
    for r in record::list(recs) {
        // Saved on purpose: it comes back when its window does.
        if r.parked.is_some() || connect(d, &r.session).is_some() {
            continue;
        }
        let o = HoldOpts { session: r.session.clone(), cols: r.cols.max(20), rows: r.rows.max(5), dir: None, from: None, records: Some(recs.to_path_buf()) };
        if ensure_one(d, &o).is_ok() {
            n += 1;
        }
    }
    n
}

/// `<session>.seen`: the Unix second a window was last attached (or the
/// server started), written by the server.
fn seen_path(d: &Path, session: &str) -> PathBuf {
    d.join(format!("{session}.seen"))
}

/// Sessions saved by [`park_idle`] and not running: `(name, cwd)`.
pub fn saved(d: &Path, recs: &Path) -> Vec<(String, String)> {
    record::list(recs).into_iter().filter(|r| r.parked.is_some() && connect(d, &r.session).is_none()).map(|r| (r.session, r.cwd)).collect()
}

/// Every running session no window has been attached to for `idle` by
/// `now` (Unix seconds), saved and its holder ended: the ones that were.
/// A server that does not say when it last had a window (an older one)
/// is left alone; so is one a window reaches meanwhile: the server itself
/// refuses while any connection but this one is there or came after the
/// cutoff, and nothing new can start under its name while this holds its lock.
pub fn park_idle(d: &Path, recs: &Path, now: u64, idle: Duration) -> Vec<String> {
    let cutoff = now.saturating_sub(idle.as_secs());
    let mut out = Vec::new();
    // From the files, not by connecting: a connection of its own would be
    // one more the server waits to see go.
    let mut names: Vec<String> = std::fs::read_dir(d).into_iter().flatten().flatten().filter_map(|e| e.file_name().to_str()?.strip_suffix(".seen").filter(|s| valid(s)).map(String::from)).collect();
    names.sort();
    for name in names {
        let Some(seen) = std::fs::read_to_string(seen_path(d, &name)).ok().and_then(|s| s.trim().parse::<u64>().ok()) else { continue };
        let _ = recs; // where the server writes it: its own records dir
        if seen > cutoff {
            continue;
        }
        let Ok(lock) = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(d.join(format!("{name}.lock"))) else { continue };
        // SAFETY: flock on an fd we own; released when `lock` closes.
        if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            continue; // a window is starting it right now
        }
        let Some(mut c) = connect(d, &name) else { continue };
        if frame(&mut c, PARK, &cutoff.to_be_bytes()).is_err() {
            continue;
        }
        // The answer, then the server's end (its connection closes).
        let _ = c.set_read_timeout(Some(Duration::from_millis(200)));
        let (mut inbuf, mut buf, t0) = (Vec::new(), [0u8; 4096], Instant::now());
        let mut ok = None;
        while t0.elapsed() < Duration::from_secs(20) {
            match c.read(&mut buf) {
                Ok(0) => break,
                Ok(k) => {
                    inbuf.extend_from_slice(&buf[..k]);
                    for (kind, p) in frames(&mut inbuf) {
                        if kind == PARKED {
                            ok = Some(p.first() == Some(&1));
                        }
                    }
                    if ok == Some(false) {
                        break;
                    }
                }
                Err(e) if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => {
                    if ok.is_none() && t0.elapsed() > Duration::from_secs(5) {
                        break; // an older server: it does not know PARK
                    }
                }
                Err(_) => break,
            }
        }
        if ok == Some(true) {
            trace(d, &format!("{name}: no window since {seen}: saved, its holder ended (a window brings it back)"));
            out.push(name);
        }
        drop(lock);
    }
    out
}

/// A client this old at least, reparented, is one an older ptxp left behind
/// (a server is reparented at once, while it starts).
const ORPHAN_AGE: Duration = Duration::from_secs(60);

/// The connections an older client left on their sessions when their
/// window died ([`orphaned`]: a current one leaves by itself), ended. The
/// machine's restore runs it, so they go when the box's ptxp is updated.
fn reap_orphans(d: &Path) {
    // SAFETY: sysconf and getuid cannot fail.
    let (hz, uid) = (unsafe { libc::sysconf(libc::_SC_CLK_TCK) }.max(1) as u64, unsafe { libc::getuid() });
    let pids = orphans(Path::new("/proc"), uid, hz);
    for p in &pids {
        // SAFETY: a signal to a process of this user's.
        unsafe { libc::kill(*p, libc::SIGTERM) };
    }
    if !pids.is_empty() {
        trace(d, &format!("ended {} connection(s) whose window was gone", pids.len()));
    }
}

/// `ptxp hold <session>` clients of `uid` under `proc_` whose parent is gone
/// (reparented to init) for at least [`ORPHAN_AGE`]: a terminal on stdin,
/// no PTY of their own (a server has /dev/null and its PTY's master).
pub fn orphans(proc_: &Path, uid: u32, hz: u64) -> Vec<i32> {
    let Some(up) = std::fs::read_to_string(proc_.join("uptime")).ok().and_then(|u| u.split_whitespace().next()?.parse::<f64>().ok()) else { return Vec::new() };
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(proc_) else { return out };
    for e in rd.flatten() {
        let Some(pid) = e.file_name().to_str().and_then(|n| n.parse::<i32>().ok()) else { continue };
        let p = e.path();
        let Ok(cmd) = std::fs::read(p.join("cmdline")) else { continue };
        let argv: Vec<&[u8]> = cmd.split(|b| *b == 0).collect();
        let is_client = argv.len() >= 3
            && Path::new(std::ffi::OsStr::from_bytes(argv[0])).file_name().is_some_and(|n| n == "ptxp")
            && argv[1] == b"hold"
            && std::str::from_utf8(argv[2]).is_ok_and(|a| !a.starts_with('-') && valid(a));
        if !is_client {
            continue;
        }
        let owned = std::fs::read_to_string(p.join("status")).ok().and_then(|st| st.lines().find_map(|l| l.strip_prefix("Uid:").and_then(|v| v.split_whitespace().next()?.parse::<u32>().ok())));
        if owned != Some(uid) {
            continue;
        }
        // `pid (comm) state ppid …`: the fields after the command name.
        let Some(stat) = std::fs::read_to_string(p.join("stat")).ok() else { continue };
        let f: Vec<&str> = stat.rsplit_once(')').map(|(_, r)| r.split_whitespace().collect()).unwrap_or_default();
        let (ppid, start) = (f.get(1).and_then(|v| v.parse::<i32>().ok()), f.get(19).and_then(|v| v.parse::<u64>().ok()));
        let old = start.is_some_and(|t| up - (t as f64 / hz as f64) >= ORPHAN_AGE.as_secs_f64());
        if ppid != Some(1) || !old {
            continue;
        }
        let fd = |n: &str| std::fs::read_link(p.join("fd").join(n)).ok();
        let tty_in = fd("0").is_some_and(|t| t != Path::new("/dev/null"));
        let has_pty = std::fs::read_dir(p.join("fd")).into_iter().flatten().flatten().any(|f| std::fs::read_link(f.path()).is_ok_and(|t| t.to_string_lossy().ends_with("ptmx")));
        if tty_in && !has_pty {
            out.push(pid);
        }
    }
    out.sort();
    out
}

/// Something real happened in the held sessions lately (input, output, or
/// their processes working: [`activity`]): the box is in use. An open window
/// or a program idle at its prompt is not. Read from files and /proc only
/// (no connection: that would count).
pub fn busy(d: &Path) -> activity::Verdict {
    // SAFETY: sysconf cannot fail for _SC_CLK_TCK.
    let hz = unsafe { libc::sysconf(libc::_SC_CLK_TCK) }.max(1) as u64;
    activity::assess(d, Path::new("/proc"), activity::now(), hz)
}

#[cfg(test)]
fn busy_in(d: &Path, proc_: &Path, now: u64) -> bool {
    activity::assess(d, proc_, now, 100).busy
}

/// Running sessions and the cwd of each one's shell.
pub fn list(d: &Path) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(d) else { return out };
    for e in rd.flatten() {
        let n = e.file_name().to_string_lossy().into_owned();
        let Some(s) = n.strip_suffix(".sock") else { continue };
        if !valid(s) || connect(d, s).is_none() {
            continue;
        }
        let cwd = std::fs::read_to_string(d.join(format!("{s}.pid")))
            .ok()
            .and_then(|p| std::fs::read_link(format!("/proc/{}/cwd", p.trim())).ok())
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        out.push((s.to_string(), cwd));
    }
    out.sort();
    out
}

#[doc(hidden)]
pub fn connect(d: &Path, session: &str) -> Option<UnixStream> {
    valid(session).then(|| UnixStream::connect(sock(d, session)).ok()).flatten()
}

fn mkdir(d: &Path) -> io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
    match std::fs::DirBuilder::new().mode(0o700).create(d) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e),
    }
    let m = std::fs::symlink_metadata(d)?;
    // SAFETY: getuid cannot fail.
    if !m.is_dir() || m.uid() != unsafe { libc::getuid() } {
        return Err(io::Error::other(format!("{} is not this user's", d.display())));
    }
    std::fs::set_permissions(d, std::fs::Permissions::from_mode(0o700))
}

/// The session's socket, starting its server when none answers. A session
/// with a record (its machine restarted under it, or its server crashed)
/// starts from it ([`record`]), and so do the others recorded beside it.
#[doc(hidden)]
pub fn ensure(d: &Path, o: &HoldOpts) -> io::Result<UnixStream> {
    let (c, restored) = ensure_one(d, o)?;
    if restored {
        if let Some(r) = &o.records {
            restore_all(d, r);
        }
    }
    Ok(c)
}

fn record_wait() -> Duration {
    std::env::var("PTXP_HOLD_RECORD_WAIT_MS").ok().and_then(|v| v.parse().ok()).map_or(RECORD_WAIT, Duration::from_millis)
}

fn ensure_one(d: &Path, o: &HoldOpts) -> io::Result<(UnixStream, bool)> {
    if !valid(&o.session) {
        return Err(io::Error::other("a session name is [A-Za-z0-9_-]"));
    }
    if let Some(c) = connect(d, &o.session) {
        return Ok((c, false));
    }
    mkdir(d)?;
    // One server per name: a window reconnecting and the machine's restore
    // may both start it at once.
    let lock = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(d.join(format!("{}.lock", o.session)))?;
    // SAFETY: flock on an fd we own; released when `lock` closes.
    unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX) };
    if let Some(c) = connect(d, &o.session) {
        return Ok((c, false));
    }
    let rec = o.records.as_deref().and_then(|r| record::load(r, &o.session));
    // A window coming back (`--from`) to a session that is gone, on a machine
    // that just started: its record may still be on its way (see [`SETTLE`]).
    // Waited for, unlocked, rather than starting over and writing a new
    // record over the old one's arrival.
    if rec.is_none() && o.from.is_some() && settling() {
        if let Some(r) = o.records.as_deref() {
            drop(lock);
            trace(d, &format!("{}: a window came back, no record yet: waiting for it", o.session));
            let t0 = Instant::now();
            while t0.elapsed() < record_wait() {
                if let Some(c) = connect(d, &o.session) {
                    trace(d, &format!("{}: started meanwhile, after {} ms", o.session, t0.elapsed().as_millis()));
                    return Ok((c, false));
                }
                if record::load(r, &o.session).is_some() {
                    trace(d, &format!("{}: its record arrived after {} ms", o.session, t0.elapsed().as_millis()));
                    break;
                }
                std::thread::sleep(Duration::from_millis(250));
            }
            return ensure_one(d, &HoldOpts { from: None, ..o.clone() });
        }
    }
    let restored = rec.is_some();
    match &rec {
        Some((r, _)) => trace(d, &format!("{}: restored in {}{}", o.session, r.cwd, r.agent.as_ref().map(|a| format!(", typed `{}`", a.resume)).unwrap_or_default())),
        None if o.records.is_some() && o.from.is_some() => trace(d, &format!("{}: no record: a new shell", o.session)),
        None => {}
    }
    let path = sock(d, &o.session);
    let _ = std::fs::remove_file(&path); // a dead server's socket
    let listener = UnixListener::bind(&path)?;
    // SAFETY: no threads exist in this process (no runtime is started for
    // `hold`), so fork is safe; the child only calls async-signal-safe code
    // before it runs the server loop or exits.
    match unsafe { libc::fork() } {
        -1 => return Err(io::Error::last_os_error()),
        0 => {
            unsafe { libc::setsid() };
            match unsafe { libc::fork() } {
                0 => {
                    // Nothing inherited but the listener (a client's sockets, a test's pipes).
                    let keep = listener.as_raw_fd();
                    for fd in 3..1024 {
                        if fd != keep {
                            unsafe { libc::close(fd) };
                        }
                    }
                    let gone = || {
                        let _ = std::fs::remove_file(&path);
                        let _ = std::fs::remove_file(d.join(format!("{}.pid", o.session)));
                        let _ = std::fs::remove_file(activity::act_path(d, &o.session));
                        let _ = std::fs::remove_file(seen_path(d, &o.session));
                    };
                    let code = match Server::start(listener, d, o, rec) {
                        Ok(mut s) => {
                            let code = s.run();
                            // Parked: its files went before it said so, and
                            // the name may already be a new server's.
                            if s.parked.is_none() {
                                gone();
                            }
                            code
                        }
                        Err(_) => {
                            gone();
                            1
                        }
                    };
                    unsafe { libc::_exit(code) }
                }
                _ => unsafe { libc::_exit(0) },
            }
        }
        child => {
            let mut st = 0;
            unsafe { libc::waitpid(child, &mut st, 0) };
        }
    }
    drop(listener);
    let c = UnixStream::connect(&path)?;
    drop(lock);
    Ok((c, restored))
}

#[doc(hidden)]
pub fn frame(w: &mut impl Write, kind: u8, payload: &[u8]) -> io::Result<()> {
    let mut b = Vec::with_capacity(5 + payload.len());
    b.push(kind);
    b.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    b.extend_from_slice(payload);
    w.write_all(&b)
}

fn encode(kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut b = Vec::new();
    let _ = frame(&mut b, kind, payload);
    b
}

/// Complete frames out of `buf` (the rest stays for the next read).
#[doc(hidden)]
pub fn frames(buf: &mut Vec<u8>) -> Vec<(u8, Vec<u8>)> {
    let mut out = Vec::new();
    let mut at = 0;
    while buf.len() - at >= 5 {
        let len = u32::from_be_bytes([buf[at + 1], buf[at + 2], buf[at + 3], buf[at + 4]]) as usize;
        if buf.len() - at - 5 < len {
            break;
        }
        out.push((buf[at], buf[at + 5..at + 5 + len].to_vec()));
        at += 5 + len;
    }
    buf.drain(..at);
    out
}

fn set_size(fd: RawFd, cols: u16, rows: u16) {
    if cols == 0 || rows == 0 {
        return;
    }
    let ws = libc::winsize { ws_row: rows, ws_col: cols, ws_xpixel: 0, ws_ypixel: 0 };
    // SAFETY: a valid winsize for a valid fd.
    unsafe { libc::ioctl(fd, libc::TIOCSWINSZ as _, &ws) };
}

fn nonblock(fd: RawFd) {
    // SAFETY: fcntl on an fd we own.
    unsafe { libc::fcntl(fd, libc::F_SETFL, libc::fcntl(fd, libc::F_GETFL) | libc::O_NONBLOCK) };
}

struct Client {
    s: UnixStream,
    inbuf: Vec<u8>,
    out: Vec<u8>,
    hello: bool,
    at: Instant,
    /// The window it is a connection of ([`CLIENT_ENV`]).
    window: Option<Vec<u8>>,
    /// The same window connected again since: this connection is dead, and
    /// what still arrives on it (keys typed into it before it died,
    /// delivered once the network came back) is not typed.
    superseded: bool,
    /// Which of its window's connections this is (later ones win).
    seq: u64,
}

struct Server {
    listener: UnixListener,
    master: RawFd,
    pid: libc::pid_t,
    ring: std::collections::VecDeque<u8>,
    total: u64,
    clients: Vec<Client>,
    /// `<session>.clients`: how many windows are attached, for [`busy`].
    count_file: PathBuf,
    counted: Option<usize>,
    /// Input and output as they happen, for [`busy`].
    act: activity::Recorder,
    /// Continuity ([`record`]): None when nothing is recorded.
    keep: Option<Keep>,
    /// Started from a record: where its old stream ends in this one's.
    restored: Option<Restored>,
    /// Typed at the prompt once the new shell has drawn it (never run).
    typeahead: Option<Typeahead>,
    /// The window was closed on purpose (KILL): nothing to bring back.
    killed: bool,
    /// The hold dir and the session's name (empty in unit tests).
    dir: PathBuf,
    name: String,
    /// When a window was last attached, Unix seconds (the start, before one).
    last_window: u64,
    /// Saved and ending ([`PARK`]): since when.
    parked: Option<Instant>,
    /// The terminal modes at the ring's first byte, and at its last.
    ring_modes: crate::modes::Modes,
    cur: crate::modes::Modes,
    /// The foreground process group that turned the key encodings (kitty,
    /// modifyOtherKeys) on: its own while it is in front, turned off once a
    /// shell other than it is. (Reports are off under any shell at its
    /// prompt, see `guard_shell`.)
    keys_pg: Option<libc::pid_t>,
    /// The shell's binary (a shell that `exec`ed a program is that program).
    shell_exe: Option<PathBuf>,
    /// When the foreground was last looked at.
    fg_checked: Instant,
    /// Input while a program that asked for reports is gone.
    in_filter: crate::modes::Filter,
    /// When what waits in `in_filter` goes as it is.
    in_filter_at: Option<Instant>,
    /// [`RING`] (`$PTXP_HOLD_RING` in tests).
    ring_max: usize,
    /// Tests: whether the shell is in front.
    #[cfg(test)]
    front: Option<bool>,
}

/// What the server records of its session, and when it last did.
struct Keep {
    session: String,
    writer: record::Writer,
    boot: String,
    cwd: String,
    cols: u16,
    rows: u16,
    saved: Instant,
    dirty: bool,
    /// [`record::SAVE_EVERY`] (`$PTXP_HOLD_SAVE_MS` in tests).
    every: Duration,
    /// A restored session's agent and environment, until a window types
    /// into it: what a save keeps when the shell runs no agent yet (its
    /// resume command is only typed), so parking it loses nothing.
    prior: Option<(agents::Agent, std::collections::BTreeMap<String, String>)>,
}

/// A session restored from its record. Its stream starts at `base` (a
/// higher block than the old one ever reached, so an old offset is never
/// mistaken for a new one): the old tail, the restart note, the new shell.
#[derive(Clone, Copy, Debug)]
struct Restored {
    base: u64,
    /// The old stream's offset at the end of the tail.
    old_total: u64,
    tail: u64,
}

struct Typeahead {
    line: Vec<u8>,
    since: Instant,
    /// The new shell's last output: typed once it has been quiet a moment.
    out_at: Option<Instant>,
}

/// The block a restored stream starts in: past anything the old one reached.
fn restored_base(old_total: u64) -> u64 {
    ((old_total >> 40) + 1) << 40
}

/// Process group leader `pg` has a child in its own group: something runs
/// in front under it.
fn runs_in_group(pg: libc::pid_t) -> bool {
    let in_group = |pid: &str| {
        std::fs::read_to_string(format!("/proc/{pid}/stat")).ok().and_then(|st| st.rsplit_once(')').map(|(_, r)| r.split_whitespace().nth(2).and_then(|g| g.parse::<libc::pid_t>().ok()) == Some(pg))).unwrap_or(false)
    };
    match std::fs::read_to_string(format!("/proc/{pg}/task/{pg}/children")) {
        Ok(kids) => kids.split_whitespace().any(in_group),
        Err(_) => std::fs::read_dir("/proc").into_iter().flatten().flatten().any(|e| {
            let n = e.file_name();
            let n = n.to_string_lossy();
            n.bytes().all(|b| b.is_ascii_digit()) && n != pg.to_string().as_str() && in_group(&n)
        }),
    }
}

/// An interactive shell's binary name.
fn is_shell(name: &str) -> bool {
    matches!(name, "zsh" | "bash" | "sh" | "dash" | "fish" | "ksh" | "mksh" | "tcsh" | "csh" | "nu" | "xonsh" | "elvish")
}

/// The line between the old screen and the new shell.
fn restart_note(r: &record::Record, machine: Option<&str>, same_boot: bool, cwd: &str) -> Vec<u8> {
    let who = machine.unwrap_or("this machine");
    let what = match r.parked {
        Some(_) => "saved after a week with no window".to_string(),
        None if same_boot => "this session's holder stopped".to_string(),
        None => format!("{who} restarted"),
    };
    let mut was = String::new();
    if r.agent.is_none() {
        if let Some(c) = r.cmd.as_ref().filter(|c| !c.is_empty()) {
            let mut line = c.iter().map(|a| agents::sh_word(a)).collect::<Vec<_>>().join(" ");
            if line.chars().count() > 60 {
                line = line.chars().take(59).collect::<String>() + "…";
            }
            was = format!("; it was running: {line}");
        }
    }
    let mut n = crate::session::TERMINAL_SANE.to_vec();
    n.extend_from_slice(format!("\r\n\x1b[2m── {what}: this window is back in {cwd}{was} ──\x1b[0m\r\n").as_bytes());
    if let Some(a) = &r.agent {
        n.extend_from_slice(format!("\x1b[2m── {} was running here: its resume command is typed below, Enter runs it ──\x1b[0m\r\n", a.kind.name()).as_bytes());
    }
    n
}

impl Server {
    fn new(listener: UnixListener, master: RawFd, pid: libc::pid_t, count_file: PathBuf, act: activity::Recorder) -> Server {
        Server {
            listener,
            master,
            pid,
            ring: Default::default(),
            total: 0,
            clients: Vec::new(),
            count_file,
            counted: None,
            act,
            keep: None,
            restored: None,
            typeahead: None,
            killed: false,
            dir: PathBuf::new(),
            name: String::new(),
            last_window: activity::now(),
            parked: None,
            ring_modes: Default::default(),
            cur: Default::default(),
            keys_pg: None,
            shell_exe: None,
            fg_checked: Instant::now(),
            in_filter: Default::default(),
            in_filter_at: None,
            ring_max: std::env::var("PTXP_HOLD_RING").ok().and_then(|v| v.parse().ok()).unwrap_or(RING),
            #[cfg(test)]
            front: None,
        }
    }

    /// The terminal's foreground process group (0: none).
    fn fg(&self) -> libc::pid_t {
        #[cfg(test)]
        if let Some(f) = self.front {
            // Tests: 1 is a shell, 2 a program.
            return if f { 1 } else { 2 };
        }
        // SAFETY: tcgetpgrp on our PTY master.
        unsafe { libc::tcgetpgrp(self.master) }.max(0)
    }

    /// Process group `pg` is a shell: the session's own (unless it `exec`ed
    /// a program), or one started from it (`bash`, `zsh`, a `nix develop`)
    /// at its own prompt.
    fn fg_is_shell(&self, pg: libc::pid_t) -> bool {
        #[cfg(test)]
        if self.front.is_some() {
            return pg == 1;
        }
        if pg <= 0 {
            return false;
        }
        let shell = if pg == self.pid {
            match (&self.shell_exe, std::fs::read_link(format!("/proc/{}/exe", self.pid))) {
                (Some(want), Ok(is)) => *want == is,
                _ => true,
            }
        } else {
            std::fs::read_link(format!("/proc/{pg}/exe")).ok().and_then(|e| e.file_name().map(|n| n.to_string_lossy().into_owned())).is_some_and(|n| is_shell(&n))
        };
        // At its prompt, not running something in its own group (a wrapper
        // script, a shell without job control).
        shell && !runs_in_group(pg)
    }

    /// A shell is in front.
    fn shell_in_front(&self) -> bool {
        self.fg_is_shell(self.fg())
    }

    /// A mode turned on by `pg`, with a shell other than `pg` in front now:
    /// whoever asked for it is gone.
    fn left_behind(&self, on: bool, pg: Option<libc::pid_t>) -> bool {
        let fg = self.fg();
        on && pg != Some(fg) && self.fg_is_shell(fg)
    }

    /// The program in front repaints (it was sent SIGWINCH): a window that
    /// came back after a gap in its replay sees the screen as it is now.
    fn redraw(&self) {
        // SAFETY: tcgetpgrp on our PTY master; a signal to that group.
        unsafe {
            let pg = libc::tcgetpgrp(self.master);
            if pg > 0 {
                libc::kill(-pg, libc::SIGWINCH);
            }
        }
    }

    /// A program that turned mouse (or focus, theme) reports or a key
    /// encoding on and ended without turning them off (it crashed, it was
    /// killed): the shell is in front again and would type every mouse move
    /// (`35;81;6M`). The modes are turned off in the stream, so every
    /// window's terminal stops sending them; until then they are dropped
    /// from the input.
    fn guard_shell(&mut self) {
        let st = &self.cur.state;
        if !(st.reports() || st.keys()) || self.fg_checked.elapsed() < SHELL_CHECK {
            return;
        }
        self.fg_checked = Instant::now();
        // Reports never stay on under a shell at its prompt, whoever asked
        // (a program can turn them on and die before its output is read, so
        // who asked is not always known); key encodings are the asker's (a
        // shell may use kitty keys itself).
        let (reports, keys) = (st.reports() && self.shell_in_front(), self.left_behind(st.keys(), self.keys_pg));
        if !(reports || keys) {
            return;
        }
        let st = self.cur.state.clone();
        let off = st.to(&st.without(reports, keys));
        self.broadcast(&off);
    }

    /// One frame from client `i`.
    fn on_frame(&mut self, i: usize, kind: u8, p: Vec<u8>) {
        match kind {
            HELLO => {
                // A window opened on it is someone there; a reconnect (`--from`) is not.
                if p.get(4) != Some(&1) {
                    self.act.input(activity::now());
                }
                // `<window>.<connection>`: the window's later connection wins,
                // whichever says hello first (a slow, abandoned one can start
                // after its replacement and must not take the window over).
                let id = p.get(13).map(|n| *n as usize).and_then(|n| p.get(14..14 + n)).filter(|w| !w.is_empty()).map(<[u8]>::to_vec);
                let (window, seq) = match &id {
                    Some(w) => match w.iter().rposition(|b| *b == b'.') {
                        Some(k) => (Some(w[..k].to_vec()), std::str::from_utf8(&w[k + 1..]).ok().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0)),
                        None => (Some(w.clone()), 0),
                    },
                    None => (None, 0),
                };
                if window.is_some() {
                    let mut newer_exists = false;
                    for (j, c) in self.clients.iter_mut().enumerate() {
                        if j != i && c.window == window {
                            if c.seq <= seq {
                                c.superseded = true;
                            } else {
                                newer_exists = true;
                            }
                        }
                    }
                    self.clients[i].superseded = newer_exists;
                }
                self.clients[i].window = window;
                self.clients[i].seq = seq;
                self.saw_window();
                self.welcome(i, &p)
            }
            DATA if self.clients[i].superseded => {}
            DATA => {
                self.act.input(activity::now());
                if let Some(k) = &mut self.keep {
                    k.dirty = true;
                    k.prior = None;
                }
                let p = self.typed(p);
                write_all_fd(self.master, &p)
            }
            RESIZE if p.len() >= 4 => self.sized(u16::from_be_bytes([p[0], p[1]]), u16::from_be_bytes([p[2], p[3]])),
            // SAFETY: signalling our child's process group.
            PARK if p.len() >= 8 => self.park(i, u64::from_be_bytes(p[..8].try_into().unwrap_or_default())),
            KILL => unsafe {
                self.killed = true;
                libc::kill(-self.pid, libc::SIGHUP);
                libc::kill(self.pid, libc::SIGHUP);
            },
            _ => {}
        }
    }

    /// What goes to the PTY of what a window typed. A shell at its prompt
    /// never reads a mouse, focus or theme report (a terminal still in a
    /// dead program's mode, an older attach): dropped, a report cut across
    /// two frames included.
    fn typed(&mut self, p: Vec<u8>) -> Vec<u8> {
        if (p.contains(&0x1b) || self.in_filter.waiting()) && self.shell_in_front() {
            let keys = self.in_filter.keys(&crate::modes::State::default(), &p);
            self.in_filter_at = self.in_filter.waiting().then(|| Instant::now() + crate::modes::Filter::WAIT);
            return keys;
        }
        if self.in_filter.waiting() {
            let mut v = self.in_filter.flush(&crate::modes::State::default());
            self.in_filter_at = None;
            v.extend_from_slice(&p);
            return v;
        }
        p
    }

    /// A key that waited for the rest of a report that never came (an Escape).
    fn typed_late(&mut self) {
        if self.in_filter_at.is_some_and(|t| Instant::now() >= t) {
            self.in_filter_at = None;
            let v = self.in_filter.flush(&crate::modes::State::default());
            if !v.is_empty() {
                write_all_fd(self.master, &v);
            }
        }
    }

    /// The ring's first byte is where a terminal can start reading.
    #[cfg(test)]
    fn ring_starts_clean(&self) -> bool {
        !self.ring_modes.mid_sequence() && self.ring.front().is_none_or(|b| !(0x80..0xc0).contains(b))
    }

    /// The terminal modes at stream offset `at` (within the ring).
    fn modes_at(&self, at: u64) -> crate::modes::State {
        let mut m = self.ring_modes.clone();
        let n = at.saturating_sub(self.oldest()).min(self.ring.len() as u64) as usize;
        let (a, b) = self.ring.as_slices();
        let a_n = n.min(a.len());
        m.observe(&a[..a_n]);
        m.observe(&b[..n - a_n]);
        m.state
    }

    fn start(listener: UnixListener, d: &Path, o: &HoldOpts, rec: Option<(record::Record, Vec<u8>)>) -> io::Result<Server> {
        let (mut m, mut s) = (0, 0);
        // SAFETY: two fds out; null name/termios/winsize are allowed.
        if unsafe { libc::openpty(&mut m, &mut s, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut()) } != 0 {
            return Err(io::Error::last_os_error());
        }
        set_size(m, o.cols.max(1), o.rows.max(1));
        let home = std::env::var("HOME").unwrap_or_else(|_| "/".into());
        // A restored session goes back where its shell was.
        let was = rec.as_ref().map(|r| r.0.cwd.clone()).filter(|c| !c.is_empty());
        let cwd = start_cwd(was.as_deref(), o.dir.as_deref(), &home, |p| Path::new(p).is_dir());
        // Its environment essentials (a listed few: agents::ENV_KEEP), and a
        // terminal type for a server the machine's restore started.
        let mut envs: Vec<std::ffi::CString> = Vec::new();
        if let Some((r, _)) = &rec {
            for (k, v) in r.env.iter().filter(|(k, _)| agents::ENV_KEEP.contains(&k.as_str())) {
                envs.push(std::ffi::CString::new(format!("{k}={v}")).unwrap_or_default());
                if k == "VIRTUAL_ENV" && Path::new(v).join("bin").is_dir() {
                    let path = std::env::var("PATH").unwrap_or_default();
                    envs.push(std::ffi::CString::new(format!("PATH={v}/bin:{path}")).unwrap_or_default());
                }
            }
        }
        if std::env::var("TERM").map_or(true, |t| t.is_empty() || t == "dumb") {
            envs.push(std::ffi::CString::new("TERM=xterm-256color").unwrap_or_default());
        }
        let shell = std::env::var("SHELL").ok().filter(|s| s.starts_with('/')).unwrap_or_else(|| "/bin/bash".into());
        let c = |s: &str| std::ffi::CString::new(s).unwrap_or_default();
        let (cshell, ccwd) = (c(&shell), c(&cwd));
        let argv0 = c(&format!("-{}", Path::new(&shell).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()));
        let tab = c(&format!("PT_TAB={}", o.session));
        // SAFETY: the child only calls async-signal-safe functions, then execs.
        let pid = unsafe { libc::fork() };
        if pid < 0 {
            return Err(io::Error::last_os_error());
        }
        if pid == 0 {
            unsafe {
                libc::setsid();
                libc::ioctl(s, libc::TIOCSCTTY as _, 0);
                libc::dup2(s, 0);
                libc::dup2(s, 1);
                libc::dup2(s, 2);
                if s > 2 {
                    libc::close(s);
                }
                libc::close(m);
                libc::chdir(ccwd.as_ptr());
                libc::putenv(tab.as_ptr() as *mut _);
                for e in &envs {
                    libc::putenv(e.as_ptr() as *mut _);
                }
                let argv = [argv0.as_ptr(), std::ptr::null()];
                libc::execv(cshell.as_ptr(), argv.as_ptr());
                libc::_exit(127);
            }
        }
        // SAFETY: closing our copy of the slave.
        unsafe { libc::close(s) };
        let _ = std::fs::write(d.join(format!("{}.pid", o.session)), pid.to_string());
        nonblock(m);
        listener.set_nonblocking(true)?;
        // Nothing of ours on the terminal the client came from.
        if let Ok(null) = std::fs::OpenOptions::new().read(true).write(true).open("/dev/null") {
            for fd in 0..3 {
                unsafe { libc::dup2(null.as_raw_fd(), fd) };
            }
        }
        let count_file = d.join(format!("{}.clients", o.session));
        let act = activity::Recorder::new(activity::act_path(d, &o.session), activity::now());
        let mut sv = Server::new(listener, m, pid, count_file, act);
        sv.shell_exe = std::fs::canonicalize(&shell).ok();
        (sv.dir, sv.name) = (d.to_path_buf(), o.session.clone());
        sv.saw_window();
        let boot = record::boot_id();
        // Back from being saved: written again at once, as a live session's.
        let was_parked = rec.as_ref().is_some_and(|(r, _)| r.parked.is_some());
        let prior = rec.as_ref().and_then(|(r, _)| r.agent.clone().map(|a| (a, r.env.clone())));
        if let Some((r, tail)) = rec {
            // The old screen's tail, the note, then the new shell: from a new block.
            let base = restored_base(r.total);
            let note = restart_note(&r, record::machine().as_deref(), !boot.is_empty() && r.boot == boot, &cwd);
            sv.total = base;
            sv.ring.extend(tail.iter().copied());
            sv.ring.extend(note.iter().copied());
            sv.cur.observe(&tail);
            sv.cur.observe(&note);
            sv.total += sv.ring.len() as u64;
            sv.restored = Some(Restored { base, old_total: r.total, tail: tail.len() as u64 });
            sv.typeahead = r.agent.as_ref().and_then(|a| agents::typed(a, &cwd)).map(|l| Typeahead { line: l.into_bytes(), since: Instant::now(), out_at: None });
        }
        if let Some(rd) = &o.records {
            let proc_ = Path::new("/proc/self/stat").exists().then(|| PathBuf::from("/proc"));
            sv.keep = Some(Keep {
                session: o.session.clone(),
                writer: record::Writer::start(rd.clone(), proc_, PathBuf::from(&home)),
                boot,
                cwd,
                cols: o.cols,
                rows: o.rows,
                // The first output is written at once; nothing before it.
                saved: Instant::now().checked_sub(record::SAVE_EVERY).unwrap_or_else(Instant::now),
                dirty: was_parked,
                every: std::env::var("PTXP_HOLD_SAVE_MS").ok().and_then(|v| v.parse().ok()).map_or(record::SAVE_EVERY, Duration::from_millis),
                prior,
            });
        }
        Ok(sv)
    }

    /// A window is (or was just) here: `<session>.seen` says when.
    fn saw_window(&mut self) {
        self.last_window = activity::now();
        if !self.name.is_empty() {
            let _ = std::fs::write(seen_path(&self.dir, &self.name), self.last_window.to_string());
        }
    }

    /// [`PARK`] from client `i`: saved and ending, or refused (answered).
    fn park(&mut self, i: usize, cutoff: u64) {
        let ok = self.try_park(i, cutoff);
        self.clients[i].out.extend(encode(PARKED, &[ok as u8]));
        if ok {
            self.parked = Some(Instant::now());
            // SAFETY: signalling our child's process group.
            unsafe {
                libc::kill(-self.pid, libc::SIGHUP);
                libc::kill(self.pid, libc::SIGHUP);
            }
        }
    }

    fn try_park(&mut self, i: usize, cutoff: u64) -> bool {
        // A connection already closed (a `--has` that came and went) is no one.
        let closed = |c: &Client| {
            let mut b = 0u8;
            // SAFETY: a one-byte peek into a valid buffer on our socket.
            unsafe { libc::recv(c.s.as_raw_fd(), (&mut b as *mut u8).cast(), 1, libc::MSG_PEEK | libc::MSG_DONTWAIT) == 0 }
        };
        let others = self.clients.iter().enumerate().any(|(j, c)| j != i && !closed(c));
        // Nothing to save to, already going, a window came after the cutoff,
        // or anyone but the asker connected (a window on its way in).
        if self.keep.is_none() || self.parked.is_some() || self.name.is_empty() || self.last_window > cutoff || others {
            return false;
        }
        // No one can reach it from here on; one that connected before is
        // still waiting to be accepted, and keeps it.
        let path = sock(&self.dir, &self.name);
        let _ = std::fs::remove_file(&path);
        let mut late = false;
        while let Ok((s, _)) = self.listener.accept() {
            let _ = s.set_nonblocking(true);
            self.clients.push(Client { s, inbuf: Vec::new(), out: Vec::new(), hello: false, at: Instant::now(), window: None, superseded: false, seq: 0 });
            late = true;
        }
        if late || !self.save_parked() {
            // Reachable again (the asker holds the name's lock: no one else binds it).
            if let Ok(l) = UnixListener::bind(&path) {
                let _ = l.set_nonblocking(true);
                self.listener = l;
            }
            return false;
        }
        for f in [d_pid(&self.dir, &self.name), activity::act_path(&self.dir, &self.name), seen_path(&self.dir, &self.name)] {
            let _ = std::fs::remove_file(f);
        }
        // Ended on purpose, but never forgotten: the record stays.
        self.keep = None;
        true
    }

    /// The session as it is now, written with `parked` set, on disk before
    /// this returns true.
    fn save_parked(&mut self) -> bool {
        let Some(k) = &self.keep else { return false };
        let n = self.ring.len().min(record::TAIL + 4096);
        let out: Vec<u8> = self.ring.iter().skip(self.ring.len() - n).copied().collect();
        let tail = record::tail_of(&out).to_vec();
        let now = activity::now();
        let (agent, env) = k.prior.clone().map(|(a, e)| (Some(a), e)).unwrap_or_default();
        let r = record::Record { v: 1, session: k.session.clone(), boot: k.boot.clone(), cwd: k.cwd.clone(), agent, env, total: self.total, cols: k.cols, rows: k.rows, at: now, parked: Some(now), ..Default::default() };
        k.writer.park(r, tail, self.pid as u32, Duration::from_secs(10))
    }

    /// Hand the session's state to the writer when it is due.
    fn save(&mut self) {
        let Some(k) = &mut self.keep else { return };
        // Only what changed is written: an idle session costs the home volume nothing.
        let due = k.dirty && k.saved.elapsed() >= k.every;
        if !due {
            return;
        }
        let n = self.ring.len().min(record::TAIL + 4096);
        let out: Vec<u8> = self.ring.iter().skip(self.ring.len() - n).copied().collect();
        let tail = record::tail_of(&out).to_vec();
        let r = record::Record {
            v: 1,
            session: k.session.clone(),
            boot: k.boot.clone(),
            cwd: k.cwd.clone(),
            total: self.total,
            cols: k.cols,
            rows: k.rows,
            at: activity::now(),
            ..Default::default()
        };
        if k.writer.save(r, tail, self.pid as u32) {
            k.saved = Instant::now();
            k.dirty = false;
        }
    }

    fn oldest(&self) -> u64 {
        self.total - self.ring.len() as u64
    }

    /// The ring from `from` (clamped to what it holds).
    fn since(&self, from: u64) -> Vec<u8> {
        let from = from.clamp(self.oldest(), self.total);
        let skip = (from - self.oldest()) as usize;
        self.ring.iter().skip(skip).copied().collect()
    }

    fn welcome(&mut self, i: usize, p: &[u8]) {
        let cols = u16::from_be_bytes([p.first().copied().unwrap_or(0), p.get(1).copied().unwrap_or(0)]);
        let rows = u16::from_be_bytes([p.get(2).copied().unwrap_or(0), p.get(3).copied().unwrap_or(0)]);
        self.sized(cols, rows);
        let from = (p.get(4) == Some(&1) && p.len() >= 13).then(|| u64::from_be_bytes(p[5..13].try_into().unwrap_or_default()));
        let asked = from.filter(|f| *f <= self.total && self.restored.is_none_or(|r| *f >= r.base));
        let from = match (from, self.restored) {
            // A window of the session before the restart (its offsets are below
            // this one's block): the old bytes it missed, if the tail has them,
            // then the note and the new shell. It already shows the rest.
            (Some(f), Some(r)) if f < r.base => {
                let after_tail = r.base + r.tail;
                after_tail.saturating_sub(r.old_total.saturating_sub(f)).max(r.base).max(self.oldest())
            }
            (from, _) => self.resume_at(from),
        };
        let bytes = self.since(from);
        // START: the offset, where the stream is now, and the modes at the
        // offset (an older client reads the offset only).
        let mut start = from.to_be_bytes().to_vec();
        start.extend_from_slice(&self.total.to_be_bytes());
        start.extend_from_slice(self.modes_at(from).encode().as_bytes());
        // The replay does not start where the window stopped (more was
        // written meanwhile than the ring holds), or a fresh window gets a
        // part: a program on its own screen repaints it whole.
        let gap = match asked {
            Some(f) => f < from,
            None => from > 0,
        };
        let c = &mut self.clients[i];
        c.hello = true;
        c.out.extend(encode(START, &start));
        if !bytes.is_empty() {
            c.out.extend(encode(DATA, &bytes));
        }
        if gap && (self.cur.state.alt != 0 || !self.shell_in_front()) {
            self.redraw();
        }
    }

    /// Where a client asking for `from` resumes (no restore involved).
    fn resume_at(&self, from: Option<u64>) -> u64 {
        match from {
            // Further than this session ever got: a new one under the old name
            // (the box restarted). All of it, from its start: the client sees
            // an offset below the one it asked for, says the machine
            // restarted, and the new shell's prompt is there.
            Some(f) if f > self.total => self.oldest(),
            Some(f) => f.max(self.oldest()),
            None => {
                // A fresh attach: the recent screenful or so, from a line start.
                let start = self.total.saturating_sub(REPLAY as u64).max(self.oldest());
                let tail = self.since(start);
                match (start > self.oldest(), tail.iter().position(|&b| b == b'\n')) {
                    (true, Some(nl)) => start + nl as u64 + 1,
                    _ => start,
                }
            }
        }
    }

    /// The PTY sized (and remembered for a restore).
    fn sized(&mut self, cols: u16, rows: u16) {
        set_size(self.master, cols, rows);
        if let Some(k) = self.keep.as_mut().filter(|_| cols > 0 && rows > 0) {
            (k.cols, k.rows) = (cols, rows);
        }
    }

    /// The agent's resume command, typed (no newline) once the new shell's
    /// prompt has been quiet a moment, or after a few seconds at most.
    fn type_ahead(&mut self) {
        let Some(t) = &self.typeahead else { return };
        let ready = t.out_at.is_some_and(|o| o.elapsed() >= Duration::from_millis(500)) || t.since.elapsed() >= Duration::from_secs(8);
        if ready {
            let line = std::mem::take(&mut self.typeahead).map(|t| t.line).unwrap_or_default();
            if !line.iter().any(|b| *b < 0x20 || *b == 0x7f) {
                write_all_fd(self.master, &line);
            }
        }
    }

    fn broadcast(&mut self, data: &[u8]) {
        let (had_reports, had_keys) = (self.cur.state.reports(), self.cur.state.keys());
        self.cur.observe(data);
        let _ = had_reports;
        if !had_keys && self.cur.state.keys() {
            self.keys_pg = Some(self.fg());
        }
        self.ring.extend(data.iter().copied());
        self.total += data.len() as u64;
        let over = self.ring.len().saturating_sub(self.ring_max);
        if over > 0 {
            let gone: Vec<u8> = self.ring.drain(..over).collect();
            self.ring_modes.observe(&gone);
            // The ring starts where a replay can: never inside an escape
            // sequence or a UTF-8 character. A replay from the middle of one
            // printed its tail as text (`53;153;153m`, prod 2026-11-01).
            while let Some(&b) = self.ring.front() {
                if !self.ring_modes.mid_sequence() && !(0x80..0xc0).contains(&b) {
                    break;
                }
                self.ring.pop_front();
                self.ring_modes.observe(&[b]);
            }
        }
        let f = encode(DATA, data);
        for c in self.clients.iter_mut().filter(|c| c.hello) {
            c.out.extend_from_slice(&f);
        }
    }

    fn run(&mut self) -> i32 {
        let mut buf = vec![0u8; 64 << 10];
        let mut shell_done = false;
        loop {
            let newest = self.clients.iter().filter(|c| c.hello).max_by_key(|c| c.at).map(|c| c.out.len()).unwrap_or(0);
            let read_pty = !shell_done && newest < PAUSE_AT;
            let mut fds = vec![
                libc::pollfd { fd: self.listener.as_raw_fd(), events: libc::POLLIN, revents: 0 },
                libc::pollfd { fd: self.master, events: if read_pty { libc::POLLIN } else { 0 }, revents: 0 },
            ];
            for c in &self.clients {
                let ev = libc::POLLIN | if c.out.is_empty() { 0 } else { libc::POLLOUT };
                fds.push(libc::pollfd { fd: c.s.as_raw_fd(), events: ev, revents: 0 });
            }
            // SAFETY: fds is a valid array of pollfd.
            let guarding = self.cur.state.reports() || self.cur.state.keys();
            let wait = if self.in_filter_at.is_some() {
                crate::modes::Filter::WAIT.as_millis() as i32
            } else if shell_done {
                50
            } else if self.typeahead.is_some() {
                100
            } else if guarding {
                SHELL_CHECK.as_millis() as i32
            } else {
                1000
            };
            let n = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as _, wait) };
            if n < 0 && io::Error::last_os_error().raw_os_error() != Some(libc::EINTR) {
                return 1;
            }
            let polled = self.clients.len();
            if fds[0].revents & libc::POLLIN != 0 {
                while let Ok((s, _)) = self.listener.accept() {
                    let _ = s.set_nonblocking(true);
                    self.clients.push(Client { s, inbuf: Vec::new(), out: Vec::new(), hello: false, at: Instant::now(), window: None, superseded: false, seq: 0 });
                }
            }
            if !shell_done && fds[1].revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0 {
                loop {
                    // SAFETY: buf is valid for its length.
                    let r = unsafe { libc::read(self.master, buf.as_mut_ptr().cast(), buf.len()) };
                    if r > 0 {
                        let d = buf[..r as usize].to_vec();
                        self.act.output(d.len(), activity::now());
                        if let Some(k) = &mut self.keep {
                            k.dirty = true;
                        }
                        if let Some(t) = &mut self.typeahead {
                            t.out_at = Some(Instant::now());
                        }
                        self.broadcast(&d);
                        if self.clients.iter().any(|c| c.out.len() >= PAUSE_AT) {
                            break;
                        }
                        continue;
                    }
                    let e = io::Error::last_os_error().raw_os_error();
                    if r < 0 && matches!(e, Some(libc::EAGAIN) | Some(libc::EINTR)) {
                        break;
                    }
                    // EIO: the shell and everything on its terminal are gone.
                    shell_done = true;
                    let mut st = 0;
                    // SAFETY: our child.
                    unsafe { libc::waitpid(self.pid, &mut st, 0) };
                    let code = if libc::WIFEXITED(st) { libc::WEXITSTATUS(st) } else { 128 + libc::WTERMSIG(st) };
                    // Ended on purpose (exited, or its window was closed):
                    // never brought back. Killed by anything else (the
                    // machine stopping, out of memory): its record stays.
                    if self.killed || libc::WIFEXITED(st) {
                        if let Some(k) = &self.keep {
                            k.writer.remove(&k.session, Duration::from_secs(2));
                        }
                        self.keep = None;
                    }
                    let f = encode(EXIT, &code.to_be_bytes());
                    for c in self.clients.iter_mut() {
                        c.out.extend_from_slice(&f);
                    }
                    break;
                }
            }
            let mut gone = vec![false; self.clients.len()];
            for i in 0..self.clients.len() {
                // A client accepted in this round is polled from the next one.
                let rev = if i < polled { fds[2 + i].revents } else { 0 };
                if rev & libc::POLLIN != 0 {
                    let mut chunk = [0u8; 16 << 10];
                    match self.clients[i].s.read(&mut chunk) {
                        Ok(0) => gone[i] = true,
                        Ok(k) => {
                            self.clients[i].inbuf.extend_from_slice(&chunk[..k]);
                            let fs = frames(&mut self.clients[i].inbuf);
                            for (kind, p) in fs {
                                self.on_frame(i, kind, p);
                            }
                        }
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                        Err(_) => gone[i] = true,
                    }
                } else if rev & (libc::POLLHUP | libc::POLLERR) != 0 {
                    gone[i] = true;
                }
                let c = &mut self.clients[i];
                if !c.out.is_empty() && !gone[i] {
                    match c.s.write(&c.out) {
                        Ok(k) => {
                            c.out.drain(..k);
                        }
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                        Err(_) => gone[i] = true,
                    }
                }
            }
            for (i, c) in self.clients.iter().enumerate() {
                gone[i] |= c.superseded;
            }
            if self.clients.iter().zip(&gone).any(|(c, g)| *g && c.hello) {
                self.saw_window();
            }
            // Parked: a program that outlives the hangup is ended.
            if self.parked.is_some_and(|t| t.elapsed() > Duration::from_secs(10)) && !shell_done {
                // SAFETY: signalling our child's process group.
                unsafe { libc::kill(-self.pid, libc::SIGKILL) };
            }
            let newest_at = self.clients.iter().map(|c| c.at).max();
            for (i, c) in self.clients.iter().enumerate() {
                if c.out.len() > DROP_AT && Some(c.at) != newest_at {
                    gone[i] = true;
                }
            }
            let mut k = 0;
            self.clients.retain(|_| {
                k += 1;
                !gone[k - 1]
            });
            if self.counted != Some(self.clients.len()) {
                self.counted = Some(self.clients.len());
                let _ = std::fs::write(&self.count_file, self.clients.len().to_string());
            }
            if shell_done && self.clients.iter().all(|c| c.out.is_empty()) {
                return 0;
            }
            if !shell_done {
                self.typed_late();
                self.type_ahead();
                self.save();
                self.guard_shell();
            }
        }
    }
}

fn write_all_fd(fd: RawFd, mut d: &[u8]) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !d.is_empty() && Instant::now() < deadline {
        // SAFETY: d is valid for its length.
        let r = unsafe { libc::write(fd, d.as_ptr().cast(), d.len()) };
        if r > 0 {
            d = &d[r as usize..];
        } else if r < 0 && !matches!(io::Error::last_os_error().raw_os_error(), Some(libc::EAGAIN) | Some(libc::EINTR)) {
            return;
        } else {
            let mut p = libc::pollfd { fd, events: libc::POLLOUT, revents: 0 };
            // SAFETY: one valid pollfd.
            unsafe { libc::poll(&mut p, 1, 50) };
        }
    }
}

static WINCH: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
extern "C" fn on_winch(_: libc::c_int) {
    WINCH.store(true, std::sync::atomic::Ordering::SeqCst);
}

fn tty_size(fd: RawFd) -> Option<(u16, u16)> {
    let mut ws = libc::winsize { ws_row: 0, ws_col: 0, ws_xpixel: 0, ws_ypixel: 0 };
    // SAFETY: ws is a valid out pointer.
    (unsafe { libc::ioctl(fd, libc::TIOCGWINSZ as _, &mut ws) } == 0 && ws.ws_col > 0).then_some((ws.ws_col, ws.ws_row))
}

/// The client: this terminal raw, its bytes to the session, the session's to it.
fn attach(d: &Path, o: &HoldOpts) -> io::Result<i32> {
    // What started this client (the window's `su`, the terminal service):
    // once it is gone, so is the window, even when its terminal stays open.
    // SAFETY: getppid cannot fail.
    let parent = unsafe { libc::getppid() };
    let mut s = ensure(d, o)?;
    // SAFETY: termios calls on fd 0; a failure leaves it as it was.
    let saved = unsafe {
        let mut t: libc::termios = std::mem::zeroed();
        (libc::tcgetattr(0, &mut t) == 0).then(|| {
            let orig = t;
            libc::cfmakeraw(&mut t);
            libc::tcsetattr(0, libc::TCSANOW, &t);
            orig
        })
    };
    // SAFETY: a plain flag-setting handler.
    unsafe { libc::signal(libc::SIGWINCH, on_winch as *const () as libc::sighandler_t) };
    let (cols, rows) = tty_size(0).unwrap_or((o.cols, o.rows));
    let mut hello = Vec::with_capacity(13);
    hello.extend_from_slice(&cols.to_be_bytes());
    hello.extend_from_slice(&rows.to_be_bytes());
    match o.from {
        Some(f) => {
            hello.push(1);
            hello.extend_from_slice(&f.to_be_bytes());
        }
        None => {
            hello.push(0);
            hello.extend_from_slice(&[0; 8]);
        }
    }
    // The window this is a connection of (an older server reads 13 bytes).
    if let Some(w) = std::env::var(CLIENT_ENV).ok().filter(|w| !w.is_empty() && w.len() < 64) {
        hello.push(w.len() as u8);
        hello.extend_from_slice(w.as_bytes());
    }
    frame(&mut s, HELLO, &hello)?;
    let tty = {
        // SAFETY: ttyname returns static storage or null.
        let p = unsafe { libc::ttyname(0) };
        if p.is_null() {
            String::new()
        } else {
            unsafe { std::ffi::CStr::from_ptr(p) }.to_string_lossy().into_owned()
        }
    };
    let code = pump(&mut s, &tty, parent);
    if let Some(t) = saved {
        // SAFETY: restoring what we read.
        unsafe { libc::tcsetattr(0, libc::TCSANOW, &t) };
    }
    Ok(code)
}

/// `;<total>;<modes>` from a START frame of a server that sent them (an
/// older server sends the offset only).
fn start_extra(p: &[u8]) -> Option<String> {
    let total = u64::from_be_bytes(p.get(8..16)?.try_into().ok()?);
    let modes = std::str::from_utf8(p.get(16..)?).ok().filter(|m| crate::modes::State::decode(m).is_some())?;
    Some(format!(";{total};{modes}"))
}

/// The process that started a client is gone: it was reparented (main2,
/// 2026-11-05: the terminal service killed a window's `su` and kept its
/// PTY open, so no EOF ever came, and each reconnect left one more dead
/// connection on its session, 6 on one tab).
fn orphaned(parent: libc::pid_t) -> bool {
    // SAFETY: getppid cannot fail.
    unsafe { libc::getppid() != parent }
}

fn pump(s: &mut UnixStream, tty: &str, parent: libc::pid_t) -> i32 {
    let proto2 = std::env::var(PROTO_ENV).as_deref() == Ok("2");
    let mut inbuf = Vec::new();
    let mut buf = vec![0u8; 64 << 10];
    let out = |d: &[u8]| write_all_fd(1, d);
    loop {
        if orphaned(parent) {
            // Its window is gone: the session stays for the next connection.
            return 0;
        }
        if WINCH.swap(false, std::sync::atomic::Ordering::SeqCst) {
            if let Some((c, r)) = tty_size(0) {
                let mut p = c.to_be_bytes().to_vec();
                p.extend_from_slice(&r.to_be_bytes());
                if frame(s, RESIZE, &p).is_err() {
                    return 1;
                }
            }
        }
        let mut fds = [libc::pollfd { fd: 0, events: libc::POLLIN, revents: 0 }, libc::pollfd { fd: s.as_raw_fd(), events: libc::POLLIN, revents: 0 }];
        // SAFETY: a valid pollfd array.
        let n = unsafe { libc::poll(fds.as_mut_ptr(), 2, 1000) };
        if n < 0 {
            if io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            return 1;
        }
        if fds[0].revents & (libc::POLLIN | libc::POLLHUP) != 0 {
            // SAFETY: buf is valid for its length.
            let r = unsafe { libc::read(0, buf.as_mut_ptr().cast(), buf.len()) };
            if r <= 0 {
                // The window went away: the session stays (attach kills it when the user closed it).
                return 0;
            }
            if frame(s, DATA, &buf[..r as usize]).is_err() {
                return 1;
            }
        }
        if fds[1].revents & (libc::POLLIN | libc::POLLHUP) != 0 {
            match s.read(&mut buf) {
                Ok(0) | Err(_) => return 1,
                Ok(k) => {
                    inbuf.extend_from_slice(&buf[..k]);
                    for (kind, p) in frames(&mut inbuf) {
                        match kind {
                            START => {
                                let off = u64::from_be_bytes(p.get(..8).and_then(|b| b.try_into().ok()).unwrap_or_default());
                                let mut m = crate::READY.to_vec();
                                m.extend_from_slice(format!("{tty};{off}").as_bytes());
                                if let Some(more) = proto2.then(|| start_extra(&p)).flatten() {
                                    m.extend_from_slice(more.as_bytes());
                                }
                                m.extend_from_slice(b"\x1b\\");
                                out(&m);
                            }
                            DATA => out(&p),
                            EXIT => {
                                out(END);
                                return 0;
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {

    /// `ptxp` in ~/Projects/kortix opens in /work/Projects/kortix; a folder
    /// not on the box yet opens in its nearest existing parent.
    #[test]
    fn a_window_starts_in_its_folder_or_the_nearest_parent() {
        let have = ["/work", "/work/Projects", "/work/Projects/kortix", "/home/dev", "/tmp/old"];
        let is_dir = |p: &str| have.contains(&p);
        assert_eq!(start_cwd(None, Some("/work/Projects/kortix"), "/home/dev", is_dir), "/work/Projects/kortix");
        assert_eq!(start_cwd(None, Some("/work/Projects/kortix/apps/new"), "/home/dev", is_dir), "/work/Projects/kortix");
        assert_eq!(start_cwd(None, Some("/work/Elsewhere/x"), "/home/dev", is_dir), "/work");
        assert_eq!(start_cwd(None, None, "/home/dev", is_dir), "/work");
        assert_eq!(start_cwd(Some("/tmp/old"), Some("/work/Projects"), "/home/dev", is_dir), "/tmp/old", "a restored shell goes back");
        assert_eq!(start_cwd(Some("/gone"), Some("/work/Projects"), "/home/dev", is_dir), "/work/Projects");
        assert_eq!(start_cwd(None, None, "/home/dev", |p| p == "/home/dev"), "/home/dev");
        assert_eq!(start_cwd(None, Some("relative"), "/h", |_| false), "/");
    }

    use super::*;

    #[test]
    fn frames_split_and_join() {
        let mut b = encode(DATA, b"hello");
        b.extend(encode(RESIZE, &[0, 80, 0, 24]));
        let tail = encode(DATA, b"partial");
        b.extend_from_slice(&tail[..4]);
        let f = frames(&mut b);
        assert_eq!(f, vec![(DATA, b"hello".to_vec()), (RESIZE, vec![0, 80, 0, 24])]);
        assert_eq!(b, tail[..4]);
        b.extend_from_slice(&tail[4..]);
        assert_eq!(frames(&mut b), vec![(DATA, b"partial".to_vec())]);
        assert!(b.is_empty());
    }

    /// A fake /proc: the shell `41` with `claude` (77) under it, each with
    /// its CPU ticks and I/O bytes.
    fn fake_proc(proc_: &Path, shell_ticks: u64, child: Option<(u64, u64)>) {
        let stat = |t: u64| format!("41 (zsh) S 1 41 41 0 -1 4194560 100 0 0 0 {t} 0 0 0 20 0 1 0 100 0 0\n");
        std::fs::create_dir_all(proc_.join("41/task/41")).unwrap();
        std::fs::write(proc_.join("41/stat"), stat(shell_ticks)).unwrap();
        match child {
            Some((t, io)) => {
                std::fs::write(proc_.join("41/task/41/children"), "77 ").unwrap();
                std::fs::create_dir_all(proc_.join("77/task/77")).unwrap();
                std::fs::write(proc_.join("77/task/77/children"), "").unwrap();
                // A command name with spaces and parens must not shift the fields.
                std::fs::write(proc_.join("77/stat"), format!("77 (claude (node) x) S 41 77 41 0 -1 0 0 0 0 0 {t} 0 0 0 20 0 1 0 100 0 0\n")).unwrap();
                std::fs::write(proc_.join("77/io"), format!("rchar: {io}\nwchar: 0\nsyscr: 1\n")).unwrap();
            }
            None => std::fs::write(proc_.join("41/task/41/children"), "").unwrap(),
        }
    }

    const T0: u64 = 1_800_000_000;

    /// main2, 2026-11-05: what an older client left on the box. Only its
    /// connections whose window died are ended; the servers (the window's,
    /// the restore's), a live connection, one just reparented and another
    /// user's are left alone.
    #[test]
    fn only_the_connections_an_older_client_left_behind_are_reaped() {
        let p = tempfile::tempdir().unwrap();
        let proc_ = p.path();
        // Up 1000 s; 100 ticks a second.
        std::fs::write(proc_.join("uptime"), "1000.00 5000.00\n").unwrap();
        let ps = |pid: i32, argv: &[&str], uid: u32, ppid: i32, started_s: u64, fds: &[&str]| {
            let d = proc_.join(pid.to_string());
            std::fs::create_dir_all(d.join("fd")).unwrap();
            std::fs::write(d.join("cmdline"), argv.iter().map(|a| format!("{a}\0")).collect::<String>()).unwrap();
            std::fs::write(d.join("status"), format!("Name:\tptxp\nUid:\t{uid}\t{uid}\t{uid}\t{uid}\n")).unwrap();
            std::fs::write(d.join("stat"), format!("{pid} (ptxp) S {ppid} {pid} {pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 {} 0 0\n", started_s * 100)).unwrap();
            for (i, t) in fds.iter().enumerate() {
                std::os::unix::fs::symlink(t, d.join("fd").join(i.to_string())).unwrap();
            }
        };
        let client = ["/usr/local/bin/ptxp", "hold", "tab-300a18", "--cols", "143", "--from", "3298534885058"];
        let tty = ["/dev/pts/57", "/dev/pts/57", "/dev/pts/57", "socket:[377353]"];
        ps(111590, &client, 1000, 1, 100, &tty); // its su was killed hours ago: reaped
        ps(3516218, &client, 1000, 1, 900, &tty); // a later one: reaped
        ps(23142, &client, 1000, 23126, 100, &tty); // its su is alive: a window
        ps(4000, &client, 1000, 1, 990, &tty); // reparented 10 s ago: may be a server starting
        ps(4001, &client, 0, 1, 100, &tty); // root's
        let server = ["/dev/null", "/dev/null", "/dev/null", "/dev/pts/ptmx", "socket:[1]"];
        ps(72139, &["/usr/local/bin/ptxp", "hold", "tab-6f91b1", "--cols", "33"], 1000, 1, 100, &server);
        ps(715, &["/usr/local/lib/ptxp/2c025d66153fb2c7/ptxp", "hold", "--restore"], 1000, 1, 2, &server);
        ps(560013, &["/usr/local/bin/ptxp", "agent"], 1000, 1, 100, &["/dev/null"]);
        ps(9000, &["/usr/bin/hold", "tab-x"], 1000, 1, 100, &tty);
        assert_eq!(orphans(proc_, 1000, 100), vec![111590, 3516218]);
    }

    #[test]
    fn an_idle_agent_at_its_prompt_does_not_keep_the_box_awake() {
        let (d, p) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let (hold, proc_) = (d.path(), p.path());
        assert!(!busy_in(hold, proc_, T0), "no sessions");
        std::fs::write(hold.join("tab-a.pid"), "41").unwrap();
        // Typed into an hour ago, last real output 50 min ago, a window still attached.
        std::fs::write(hold.join("tab-a.act"), format!("{} {}", T0 - 3600, T0 - 3000)).unwrap();
        std::fs::write(hold.join("tab-a.clients"), "1").unwrap();
        fake_proc(proc_, 5, Some((1000, 4096)));
        assert!(!busy_in(hold, proc_, T0), "first sample: nothing to compare with yet");
        // Four minutes later: claude used 0.2 s of CPU (0.08% of a core) and read 2 KB.
        fake_proc(proc_, 5, Some((1002, 6144)));
        assert!(!busy_in(hold, proc_, T0 + 240), "an idle child with no CPU and stale output, a window open");
        std::fs::remove_dir_all(proc_.join("41")).unwrap();
        assert!(!busy_in(hold, proc_, T0 + 480), "the shell is gone");
    }

    #[test]
    fn a_running_build_keeps_the_box_awake_until_it_ends() {
        let (d, p) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let (hold, proc_) = (d.path(), p.path());
        std::fs::write(hold.join("tab-b.pid"), "41").unwrap();
        // Started an hour ago, no keystroke since, its log quiet (output buffered).
        std::fs::write(hold.join("tab-b.act"), format!("{} 0", T0 - 3600)).unwrap();
        fake_proc(proc_, 5, Some((10_000, 0)));
        assert!(!busy_in(hold, proc_, T0));
        // 4 min later: 3.5 cores' worth of CPU (cc's reaped into make's cutime count too).
        fake_proc(proc_, 5, Some((10_000 + 84_000, 0)));
        assert!(busy_in(hold, proc_, T0 + 240), "an active build");
        // The build finished: no more CPU. It stays awake for the window, then sleeps.
        fake_proc(proc_, 5, Some((94_000, 0)));
        assert!(busy_in(hold, proc_, T0 + 480), "worked 4 min ago");
        assert!(busy_in(hold, proc_, T0 + 240 + activity::WINDOW_SECS), "inside the window");
        assert!(!busy_in(hold, proc_, T0 + 240 + activity::WINDOW_SECS + 240), "quiet past the window");
    }

    #[test]
    fn an_agent_streaming_from_its_model_counts_by_its_network_reads() {
        let (d, p) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let (hold, proc_) = (d.path(), p.path());
        std::fs::write(hold.join("tab-c.pid"), "41").unwrap();
        std::fs::write(hold.join("tab-c.act"), format!("{} 0", T0 - 3600)).unwrap();
        fake_proc(proc_, 5, Some((500, 1 << 20)));
        busy_in(hold, proc_, T0);
        // 1% CPU, but 10 MB read in 4 min (~43 KB/s).
        fake_proc(proc_, 5, Some((500 + 240, (1 << 20) + 10_000_000)));
        assert!(busy_in(hold, proc_, T0 + 240));
    }

    #[test]
    fn input_and_output_count_for_the_window() {
        let (d, p) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let (hold, proc_) = (d.path(), p.path());
        std::fs::write(hold.join("tab-d.pid"), "41").unwrap();
        fake_proc(proc_, 5, None);
        std::fs::write(hold.join("tab-d.act"), format!("{} 0", T0 - 60)).unwrap();
        assert!(busy_in(hold, proc_, T0), "typed a minute ago");
        std::fs::write(hold.join("tab-d.act"), format!("{} {}", T0 - 7200, T0 - 120)).unwrap();
        assert!(busy_in(hold, proc_, T0), "a log scrolling two minutes ago");
        std::fs::write(hold.join("tab-d.act"), format!("{} {}", T0 - 7200, T0 - activity::WINDOW_SECS - 1)).unwrap();
        assert!(!busy_in(hold, proc_, T0));
    }

    #[test]
    fn eight_hours_without_input_lets_the_box_stop_whatever_runs() {
        let (d, p) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let (hold, proc_) = (d.path(), p.path());
        std::fs::write(hold.join("tab-e.pid"), "41").unwrap();
        std::fs::write(hold.join("tab-e.act"), format!("{} {}", T0 - activity::BACKSTOP_SECS - 60, T0 - 10)).unwrap();
        fake_proc(proc_, 5, Some((0, 0)));
        busy_in(hold, proc_, T0 - 240);
        fake_proc(proc_, 5, Some((96_000, 0)));
        let v = activity::assess(hold, proc_, T0, 100);
        assert!(!v.busy && v.why.contains("no input"), "{v:?}");
        // A keystroke in any session lifts it.
        std::fs::write(hold.join("tab-e.act"), format!("{} {}", T0 - 5, T0 - 10)).unwrap();
        assert!(busy_in(hold, proc_, T0));
    }

    #[test]
    fn output_counts_above_its_floor_only() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("tab-f.act");
        let mut r = activity::Recorder::new(p.clone(), T0);
        assert_eq!(activity::read_act(&p), Some((0, 0)), "a session nobody opened has no input");
        r.input(T0);
        // A status line redrawn: 200 bytes a minute.
        for i in 0..5 {
            r.output(200, T0 + 60 * i + 30);
        }
        assert_eq!(activity::read_act(&p), Some((T0, 0)), "a redraw is not activity");
        r.output(800, T0 + 300);
        r.output(800, T0 + 310);
        assert_eq!(activity::read_act(&p), Some((T0, T0 + 310)), "1.6 KB within a minute is");
        r.input(T0 + 320);
        assert_eq!(activity::read_act(&p).map(|a| a.0), Some(T0 + 320));
    }

    /// What a client asking to resume at `from` is told: (START offset, bytes).
    fn resumed(total_out: &[u8], from: Option<u64>) -> (u64, Vec<u8>) {
        let d = tempfile::tempdir().unwrap();
        let listener = UnixListener::bind(d.path().join("s")).unwrap();
        let (c, _) = UnixStream::pair().unwrap();
        let mut sv = Server::new(listener, -1, 0, d.path().join("c"), activity::Recorder::new(d.path().join("a"), activity::now()));
        sv.broadcast(total_out);
        sv.clients.push(Client { s: c, inbuf: Vec::new(), out: Vec::new(), hello: false, at: Instant::now(), window: None, superseded: false, seq: 0 });
        let mut hello = vec![0, 80, 0, 24];
        match from {
            Some(f) => {
                hello.push(1);
                hello.extend_from_slice(&f.to_be_bytes());
            }
            None => hello.push(0),
        }
        sv.welcome(0, &hello);
        let mut out = std::mem::take(&mut sv.clients[0].out);
        let f = frames(&mut out);
        let start = u64::from_be_bytes(f[0].1[..8].try_into().unwrap());
        (start, f.get(1).map(|x| x.1.clone()).unwrap_or_default())
    }

    /// A server restored from a record whose stream had reached `old_total`,
    /// with `tail` kept, then `new` from the new shell; what `from` is told.
    fn restored(old_total: u64, tail: &[u8], new: &[u8], from: Option<u64>) -> (u64, Vec<u8>) {
        let d = tempfile::tempdir().unwrap();
        let listener = UnixListener::bind(d.path().join("s")).unwrap();
        let (c, _) = UnixStream::pair().unwrap();
        let mut sv = Server::new(listener, -1, 0, d.path().join("c"), activity::Recorder::new(d.path().join("a"), activity::now()));
        let base = restored_base(old_total);
        sv.total = base;
        sv.broadcast(tail);
        sv.broadcast(b"|note|");
        sv.restored = Some(Restored { base, old_total, tail: tail.len() as u64 });
        sv.broadcast(new);
        sv.clients.push(Client { s: c, inbuf: Vec::new(), out: Vec::new(), hello: false, at: Instant::now(), window: None, superseded: false, seq: 0 });
        let mut hello = vec![0, 80, 0, 24];
        match from {
            Some(f) => {
                hello.push(1);
                hello.extend_from_slice(&f.to_be_bytes());
            }
            None => hello.push(0),
        }
        sv.welcome(0, &hello);
        let mut out = std::mem::take(&mut sv.clients[0].out);
        let f = frames(&mut out);
        let start = u64::from_be_bytes(f[0].1[..8].try_into().unwrap());
        (start, f.get(1).map(|x| x.1.clone()).unwrap_or_default())
    }

    #[test]
    fn a_restored_session_gives_each_window_what_it_has_not_seen() {
        let base = restored_base(1000);
        assert_eq!(base, 1 << 40, "a block of its own: no old offset is ever a new one");
        assert_eq!(restored_base((1 << 40) + 5), 2 << 40);
        // A window that saw everything recorded: the note and the new shell only.
        assert_eq!(restored(1000, b"old-tail", b"$ ", Some(1000)), (base + 8, b"|note|$ ".to_vec()));
        // It saw more than was recorded (written at most every 5 s): the same.
        assert_eq!(restored(1000, b"old-tail", b"$ ", Some(1003)), (base + 8, b"|note|$ ".to_vec()));
        // It missed the last 4 bytes of the old stream: those first.
        assert_eq!(restored(1000, b"old-tail", b"$ ", Some(996)), (base + 4, b"tail|note|$ ".to_vec()));
        // It missed more than the tail holds: the whole tail.
        assert_eq!(restored(1000, b"old-tail", b"$ ", Some(10)), (base, b"old-tail|note|$ ".to_vec()));
        // A window of the new session resumes at its byte.
        assert_eq!(restored(1000, b"old-tail", b"$ ", Some(base + 10)), (base + 10, b"ote|$ ".to_vec()));
        // A fresh window: the old tail, the note, the prompt.
        assert_eq!(restored(1000, b"old-tail", b"$ ", None), (base, b"old-tail|note|$ ".to_vec()));
    }

    #[test]
    fn the_note_says_where_the_window_is_and_what_it_was_running() {
        let mut r = record::Record { cmd: Some(vec!["pnpm".into(), "dev".into()]), ..Default::default() };
        let n = String::from_utf8(restart_note(&r, Some("main2"), false, "/work/app")).unwrap();
        assert!(n.starts_with(std::str::from_utf8(crate::session::TERMINAL_SANE).unwrap()), "the old screen's modes reset first");
        assert!(n.contains("main2 restarted: this window is back in /work/app; it was running: pnpm dev"), "{n}");
        r.agent = Some(agents::Agent { kind: agents::Kind::Codex, id: None, cwd: "/work/app".into(), resume: "codex resume --last".into() });
        let n = String::from_utf8(restart_note(&r, None, true, "/work/app")).unwrap();
        assert!(n.contains("this session's holder stopped") && n.contains("Codex was running here: its resume command is typed below, Enter runs it"), "{n}");
    }

    #[test]
    fn a_reconnect_resumes_at_its_byte_and_a_new_session_under_the_old_name_starts_over() {
        // The session the window had: it resumes where it stopped.
        assert_eq!(resumed(b"0123456789", Some(4)), (4, b"456789".to_vec()));
        assert_eq!(resumed(b"0123456789", Some(10)), (10, Vec::new()));
        // The box restarted: a new shell under the same name that never got
        // to 2000. Its whole output from 0, so the window sees 0 < 2000 (the
        // machine restarted) and the new prompt (live, 2026-10-28: it was
        // told 2000, said nothing and showed a blank line).
        assert_eq!(resumed(b"new prompt $ ", Some(2000)), (0, b"new prompt $ ".to_vec()));
    }

    /// With the shell in front, reports it never asked for are dropped
    /// (whole, when cut across frames), keys pass, and a lone Escape goes on
    /// by itself after the wait instead of with the next key.
    #[test]
    fn the_shell_in_front_gets_keys_not_reports_and_escape_at_once() {
        let d = tempfile::tempdir().unwrap();
        let listener = UnixListener::bind(d.path().join("s")).unwrap();
        let mut fds = [0; 2];
        // SAFETY: two fds out.
        assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
        let mut sv = Server::new(listener, fds[1], 0, d.path().join("c"), activity::Recorder::new(d.path().join("a"), activity::now()));
        sv.front = Some(true);
        assert_eq!(sv.typed(b"ab\x1b[<35;1;1Mc".to_vec()), b"abc");
        assert_eq!(sv.typed(b"x\x1b[<35;".to_vec()), b"x");
        assert_eq!(sv.typed(b"2;1My".to_vec()), b"y");
        assert_eq!(sv.typed(b"\x1b".to_vec()), b"");
        std::thread::sleep(crate::modes::Filter::WAIT + Duration::from_millis(5));
        sv.typed_late();
        let mut buf = [0u8; 8];
        // SAFETY: a valid buffer.
        let n = unsafe { libc::read(fds[0], buf.as_mut_ptr().cast(), buf.len()) };
        assert_eq!(&buf[..n as usize], b"\x1b", "the Escape went by itself");
        // A program in front gets everything as typed.
        sv.front = Some(false);
        assert_eq!(sv.typed(b"\x1b[<35;1;1M".to_vec()), b"\x1b[<35;1;1M");
        // Not closed here: the fds are left to the process (closing them while
        // other tests run in parallel can close one of theirs).
    }

    /// A ring trimmed past its limit starts at the next sequence (or
    /// character) boundary: a replay from its start never begins with the
    /// tail of a color sequence printed as text.
    #[test]
    fn the_ring_never_starts_inside_a_sequence_or_a_character() {
        let d = tempfile::tempdir().unwrap();
        let listener = UnixListener::bind(d.path().join("s")).unwrap();
        let mut sv = Server::new(listener, -1, 0, d.path().join("c"), activity::Recorder::new(d.path().join("a"), activity::now()));
        sv.front = Some(false);
        sv.ring_max = 16;
        // Claude Code's dim grey: `ESC[38;2;153;153;153m`, then text, again and again.
        for _ in 0..50 {
            sv.broadcast("\x1b[38;2;153;153;153m·é·".as_bytes());
            assert!(sv.ring_starts_clean(), "{:?}", String::from_utf8_lossy(&sv.ring.iter().copied().collect::<Vec<_>>()));
            assert_eq!(sv.oldest() + sv.ring.len() as u64, sv.total);
        }
        let ring: Vec<u8> = sv.ring.iter().copied().collect();
        assert!(ring.first().is_none_or(|b| !(0x80..0xc0).contains(b)), "{ring:?}");
        assert!(!String::from_utf8_lossy(&ring).contains("53;153"), "{:?}", String::from_utf8_lossy(&ring));
    }

    /// A window that connects again supersedes its older connection: what
    /// still arrives on that one (keys typed before it died, delivered once
    /// the network came back) is never typed, and the connection is dropped.
    #[test]
    fn a_windows_older_connection_types_nothing_once_it_reconnected() {
        let d = tempfile::tempdir().unwrap();
        let listener = UnixListener::bind(d.path().join("s")).unwrap();
        let mut fds = [0; 2];
        // SAFETY: two fds out.
        assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
        let mut sv = Server::new(listener, fds[1], 0, d.path().join("c"), activity::Recorder::new(d.path().join("a"), activity::now()));
        sv.front = Some(false);
        let hello = |from: Option<u64>, w: &str| {
            let mut h = vec![0, 80, 0, 24, u8::from(from.is_some())];
            h.extend_from_slice(&from.unwrap_or(0).to_be_bytes());
            h.push(w.len() as u8);
            h.extend_from_slice(w.as_bytes());
            h
        };
        for _ in 0..3 {
            let (c, _) = UnixStream::pair().unwrap();
            sv.clients.push(Client { s: c, inbuf: Vec::new(), out: Vec::new(), hello: false, at: Instant::now(), window: None, superseded: false, seq: 0 });
        }
        sv.on_frame(0, HELLO, hello(None, "w1"));
        sv.on_frame(2, HELLO, hello(None, "w2"));
        sv.on_frame(0, DATA, b"a".to_vec());
        sv.on_frame(1, HELLO, hello(Some(0), "w1"));
        assert!(sv.clients[0].superseded && !sv.clients[2].superseded, "only the same window's");
        // An abandoned earlier connection that only now says hello (its shell
        // was slow) never takes the window over from its replacement.
        let (c, _) = UnixStream::pair().unwrap();
        sv.clients.push(Client { s: c, inbuf: Vec::new(), out: Vec::new(), hello: false, at: Instant::now(), window: None, superseded: false, seq: 0 });
        sv.on_frame(1, HELLO, hello(Some(0), "w1.7"));
        sv.on_frame(3, HELLO, hello(Some(0), "w1.6"));
        assert!(sv.clients[3].superseded && !sv.clients[1].superseded, "the later connection keeps the window");
        sv.on_frame(3, DATA, b"stale".to_vec());
        sv.on_frame(0, DATA, b"late".to_vec());
        sv.on_frame(1, DATA, b"b".to_vec());
        sv.on_frame(2, DATA, b"c".to_vec());
        let mut buf = [0u8; 16];
        // SAFETY: a valid buffer.
        let n = unsafe { libc::read(fds[0], buf.as_mut_ptr().cast(), buf.len()) };
        assert_eq!(&buf[..n as usize], b"abc");
        // Not closed here: the fds are left to the process (closing them while
        // other tests run in parallel can close one of theirs).
    }

    /// START names the stream's end and the modes where the window resumes.
    #[test]
    fn start_names_the_modes_at_the_offset_it_resumes_from() {
        let d = tempfile::tempdir().unwrap();
        let listener = UnixListener::bind(d.path().join("s")).unwrap();
        let (c, _) = UnixStream::pair().unwrap();
        let mut sv = Server::new(listener, -1, 0, d.path().join("c"), activity::Recorder::new(d.path().join("a"), activity::now()));
        sv.broadcast(b"$ claude\r\n");
        let on = sv.total;
        sv.broadcast(b"\x1b[?1049h\x1b[?1003h\x1b[?1006hTUI");
        sv.broadcast(b"\x1b[?1003l\x1b[?1049l$ ");
        let start = |sv: &mut Server, from: u64| {
            sv.clients.clear();
            sv.clients.push(Client { s: c.try_clone().unwrap(), inbuf: Vec::new(), out: Vec::new(), hello: false, at: Instant::now(), window: None, superseded: false, seq: 0 });
            let mut hello = vec![0, 80, 0, 24, 1];
            hello.extend_from_slice(&from.to_be_bytes());
            sv.welcome(0, &hello);
            let mut out = std::mem::take(&mut sv.clients[0].out);
            frames(&mut out)[0].1.clone()
        };
        let p = start(&mut sv, on);
        assert_eq!(u64::from_be_bytes(p[8..16].try_into().unwrap()), sv.total);
        assert_eq!(std::str::from_utf8(&p[16..]).unwrap(), "-", "before the TUI: defaults");
        let p = start(&mut sv, on + 24);
        assert_eq!(std::str::from_utf8(&p[16..]).unwrap(), "m1003,e1006,a1049", "inside it");
        let end = sv.total;
        let p = start(&mut sv, end);
        assert_eq!(std::str::from_utf8(&p[16..]).unwrap(), "e1006", "after it");
    }

    #[test]
    fn names() {
        assert!(valid("tab-abc_1"));
        assert!(!valid("") && !valid("../x") && !valid("a b") && !valid(&"x".repeat(65)));
    }
}
