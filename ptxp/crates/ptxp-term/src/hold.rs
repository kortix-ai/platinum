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
/// Printed by the client when the shell ended: attach strips it and ends the window.
pub const END: &[u8] = b"\x1b_ptxp-end\x1b\\";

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

/// `/tmp/ptxp-hold-<uid>` (0700).
pub fn dir() -> PathBuf {
    // SAFETY: getuid cannot fail.
    PathBuf::from(format!("/tmp/ptxp-hold-{}", unsafe { libc::getuid() }))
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
}

/// The exit code. Never prints anything a window would show except the
/// shell's own bytes and the two markers.
pub fn main(a: Action) -> i32 {
    let d = dir();
    let r = match a {
        Action::Attach(o) => attach(&d, &o),
        Action::Spawn(o) => ensure(&d, &o).map(|_| 0),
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
            Ok(0)
        }
    };
    r.unwrap_or_else(|e| {
        eprintln!("ptxp hold: {e}");
        1
    })
}

/// Running sessions and the cwd of each one's shell.
/// Something in the held sessions is live: a window attached to one, or a
/// shell running a command (an agent, a dev server, a build), not idle at its
/// prompt. Read from files and /proc only (no connection: that would count).
pub fn busy(d: &Path) -> bool {
    busy_in(d, Path::new("/proc"))
}

fn busy_in(d: &Path, proc_: &Path) -> bool {
    let Ok(rd) = std::fs::read_dir(d) else { return false };
    for e in rd.flatten() {
        let n = e.file_name().to_string_lossy().into_owned();
        let Some(s) = n.strip_suffix(".pid") else { continue };
        let Some(pid) = std::fs::read_to_string(e.path()).ok().and_then(|p| p.trim().parse::<u32>().ok()) else { continue };
        if !proc_.join(pid.to_string()).exists() {
            continue; // the shell (and its server) is gone
        }
        let attached = std::fs::read_to_string(d.join(format!("{s}.clients"))).ok().and_then(|c| c.trim().parse::<usize>().ok()).unwrap_or(0) > 0;
        let running = std::fs::read_to_string(proc_.join(format!("{pid}/task/{pid}/children"))).is_ok_and(|c| !c.trim().is_empty());
        if attached || running {
            return true;
        }
    }
    false
}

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

/// The session's socket, starting its server when none answers.
#[doc(hidden)]
pub fn ensure(d: &Path, o: &HoldOpts) -> io::Result<UnixStream> {
    if !valid(&o.session) {
        return Err(io::Error::other("a session name is [A-Za-z0-9_-]"));
    }
    if let Some(c) = connect(d, &o.session) {
        return Ok(c);
    }
    mkdir(d)?;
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
                    let code = match Server::start(listener, d, o) {
                        Ok(mut s) => s.run(),
                        Err(_) => 1,
                    };
                    let _ = std::fs::remove_file(&path);
                    let _ = std::fs::remove_file(d.join(format!("{}.pid", o.session)));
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
    UnixStream::connect(&path)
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
}

impl Server {
    fn start(listener: UnixListener, d: &Path, o: &HoldOpts) -> io::Result<Server> {
        let (mut m, mut s) = (0, 0);
        // SAFETY: two fds out; null name/termios/winsize are allowed.
        if unsafe { libc::openpty(&mut m, &mut s, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut()) } != 0 {
            return Err(io::Error::last_os_error());
        }
        set_size(m, o.cols.max(1), o.rows.max(1));
        let home = std::env::var("HOME").unwrap_or_else(|_| "/".into());
        let cwd = [o.dir.clone(), Some("/work".into()), Some(home)].into_iter().flatten().find(|p| Path::new(p).is_dir()).unwrap_or_else(|| "/".into());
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
        Ok(Server { listener, master: m, pid, ring: Default::default(), total: 0, clients: Vec::new(), count_file, counted: None })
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
        set_size(self.master, cols, rows);
        let from = (p.get(4) == Some(&1) && p.len() >= 13).then(|| u64::from_be_bytes(p[5..13].try_into().unwrap_or_default()));
        let from = match from {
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
        };
        let bytes = self.since(from);
        let c = &mut self.clients[i];
        c.hello = true;
        c.out.extend(encode(START, &from.to_be_bytes()));
        if !bytes.is_empty() {
            c.out.extend(encode(DATA, &bytes));
        }
    }

    fn broadcast(&mut self, data: &[u8]) {
        self.ring.extend(data.iter().copied());
        self.total += data.len() as u64;
        let over = self.ring.len().saturating_sub(RING);
        self.ring.drain(..over);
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
            let n = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as _, if shell_done { 50 } else { 1000 }) };
            if n < 0 && io::Error::last_os_error().raw_os_error() != Some(libc::EINTR) {
                return 1;
            }
            let polled = self.clients.len();
            if fds[0].revents & libc::POLLIN != 0 {
                while let Ok((s, _)) = self.listener.accept() {
                    let _ = s.set_nonblocking(true);
                    self.clients.push(Client { s, inbuf: Vec::new(), out: Vec::new(), hello: false, at: Instant::now() });
                }
            }
            if !shell_done && fds[1].revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0 {
                loop {
                    // SAFETY: buf is valid for its length.
                    let r = unsafe { libc::read(self.master, buf.as_mut_ptr().cast(), buf.len()) };
                    if r > 0 {
                        let d = buf[..r as usize].to_vec();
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
                                match kind {
                                    HELLO => self.welcome(i, &p),
                                    DATA => write_all_fd(self.master, &p),
                                    RESIZE if p.len() >= 4 => set_size(self.master, u16::from_be_bytes([p[0], p[1]]), u16::from_be_bytes([p[2], p[3]])),
                                    // SAFETY: signalling our child's process group.
                                    KILL => unsafe {
                                        libc::kill(-self.pid, libc::SIGHUP);
                                        libc::kill(self.pid, libc::SIGHUP);
                                    },
                                    _ => {}
                                }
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
        None => hello.push(0),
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
    let code = pump(&mut s, &tty);
    if let Some(t) = saved {
        // SAFETY: restoring what we read.
        unsafe { libc::tcsetattr(0, libc::TCSANOW, &t) };
    }
    Ok(code)
}

fn pump(s: &mut UnixStream, tty: &str) -> i32 {
    let mut inbuf = Vec::new();
    let mut buf = vec![0u8; 64 << 10];
    let out = |d: &[u8]| write_all_fd(1, d);
    loop {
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
                                m.extend_from_slice(format!("{tty};{off}\x1b\\").as_bytes());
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

    #[test]
    fn busy_is_an_attached_window_or_a_running_command() {
        let d = tempfile::tempdir().unwrap();
        let p = tempfile::tempdir().unwrap();
        let (hold, proc_) = (d.path(), p.path());
        assert!(!busy_in(hold, proc_), "no sessions");
        std::fs::write(hold.join("tab-a.pid"), "41").unwrap();
        std::fs::create_dir_all(proc_.join("41/task/41")).unwrap();
        std::fs::write(proc_.join("41/task/41/children"), "").unwrap();
        assert!(!busy_in(hold, proc_), "a shell idle at its prompt, nobody attached");
        std::fs::write(hold.join("tab-a.clients"), "1").unwrap();
        assert!(busy_in(hold, proc_), "a window attached");
        std::fs::write(hold.join("tab-a.clients"), "0").unwrap();
        std::fs::write(proc_.join("41/task/41/children"), "77 ").unwrap();
        assert!(busy_in(hold, proc_), "claude running in it");
        std::fs::remove_dir_all(proc_.join("41")).unwrap();
        assert!(!busy_in(hold, proc_), "the shell is gone");
    }

    #[test]
    fn names() {
        assert!(valid("tab-abc_1"));
        assert!(!valid("") && !valid("../x") && !valid("a b") && !valid(&"x".repeat(65)));
    }
}
