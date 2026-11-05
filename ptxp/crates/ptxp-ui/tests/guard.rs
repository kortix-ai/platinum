//! The terminal guard on a real terminal: a child process with a pty as its
//! controlling terminal enters raw mode through `ptxp_ui::guard`, and every
//! way it can be ended (SIGTERM, SIGHUP, SIGQUIT, an outside SIGINT, a
//! graceful handler that never finishes, the hook's watchdog) leaves the
//! terminal cooked, with the exit sequence written and the right status.
//! SIGCONT after a stop puts raw mode back.
//!
//! The child is this test binary run again (`GUARD_CHILD=<mode>`), so it is
//! the real guard code, not a copy.
use std::io::Read;
use std::os::fd::{FromRawFd, RawFd};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const MARK: &[u8] = b"<exit-seq>";

/// The child's side: raw mode through the guard, then wait to be ended.
#[test]
fn child() {
    let Ok(mode) = std::env::var("GUARD_CHILD") else {
        return;
    };
    ptxp_ui::guard::enter_raw().unwrap();
    ptxp_ui::guard::set_exit_bytes(MARK);
    match mode.as_str() {
        // A handler registered after ours that keeps the process alive (as
        // tokio's does, then calls ours): the backstop ends it.
        "front" => unsafe { front() },
        "watchdog" => ptxp_ui::guard::watchdog::arm(Duration::from_millis(400), "WATCHDOG-LINE"),
        _ => {}
    }
    print_ready();
    std::thread::sleep(Duration::from_secs(30));
    std::process::exit(9);
}

static mut PREV: std::mem::MaybeUninit<libc::sigaction> = std::mem::MaybeUninit::uninit();

extern "C" fn front_handler(sig: libc::c_int, info: *mut libc::siginfo_t, ctx: *mut libc::c_void) {
    // SAFETY: PREV was filled before this handler was installed.
    unsafe {
        let p = &*(&raw const PREV).cast::<libc::sigaction>();
        let f: extern "C" fn(libc::c_int, *mut libc::siginfo_t, *mut libc::c_void) =
            std::mem::transmute(p.sa_sigaction);
        f(sig, info, ctx);
    }
}

unsafe fn front() {
    let mut act: libc::sigaction = std::mem::zeroed();
    act.sa_sigaction = front_handler
        as extern "C" fn(libc::c_int, *mut libc::siginfo_t, *mut libc::c_void)
        as libc::sighandler_t;
    act.sa_flags = libc::SA_SIGINFO;
    libc::sigaction(libc::SIGTERM, &act, (&raw mut PREV).cast());
}

fn print_ready() {
    let b = format!("READY {}\n", std::process::id());
    // SAFETY: a valid buffer.
    unsafe { libc::write(1, b.as_ptr().cast(), b.len()) };
}

struct Pty {
    master: RawFd,
    slave: RawFd,
}

fn pty() -> Pty {
    // SAFETY: posix_openpt and friends on fds we own.
    unsafe {
        let m = libc::posix_openpt(libc::O_RDWR | libc::O_NOCTTY);
        assert!(m >= 0);
        assert_eq!(libc::grantpt(m), 0);
        assert_eq!(libc::unlockpt(m), 0);
        let name = std::ffi::CStr::from_ptr(libc::ptsname(m)).to_owned();
        let s = libc::open(name.as_ptr(), libc::O_RDWR | libc::O_NOCTTY);
        assert!(s >= 0);
        Pty {
            master: m,
            slave: s,
        }
    }
}

fn termios(fd: RawFd) -> libc::termios {
    // SAFETY: tcgetattr fills a termios we own.
    unsafe {
        let mut t: libc::termios = std::mem::zeroed();
        assert_eq!(libc::tcgetattr(fd, &mut t), 0);
        t
    }
}

fn cooked(fd: RawFd) -> bool {
    let t = termios(fd);
    t.c_lflag & libc::ICANON != 0 && t.c_lflag & libc::ECHO != 0
}

/// The child in `mode` on a fresh pty, under a `sh` that leads the session
/// (macOS revokes a terminal when its session leader exits, so the leader
/// outlives the child), says how the child ended (`STATUS=<n>`), and stays
/// a moment so the terminal can be read after it.
struct Run {
    sh: std::process::Child,
    p: Pty,
    rx: std::sync::mpsc::Receiver<Vec<u8>>,
    seen: Vec<u8>,
    pid: i32,
}

fn spawn(mode: &str) -> Run {
    use std::os::unix::process::CommandExt;
    let p = pty();
    assert!(cooked(p.slave), "a new pty starts cooked");
    let slave = p.slave;
    let mut c = Command::new("/bin/sh");
    c.args(["-c", "\"$0\" \"$@\"; echo \"STATUS=$?\"; sleep 10"])
        .arg(std::env::current_exe().unwrap())
        .args(["--exact", "child", "--nocapture", "--test-threads=1"])
        .env("GUARD_CHILD", mode);
    // SAFETY: dup'ed fds for the child's stdio; Stdio owns and closes them.
    unsafe {
        c.stdin(Stdio::from_raw_fd(libc::dup(slave)))
            .stdout(Stdio::from_raw_fd(libc::dup(slave)))
            .stderr(Stdio::from_raw_fd(libc::dup(slave)));
        // Its own session with the pty as its controlling terminal (crossterm
        // opens /dev/tty: never the terminal running these tests); no core.
        c.pre_exec(|| {
            libc::setsid();
            libc::ioctl(0, libc::TIOCSCTTY as _, 0);
            let r = libc::rlimit {
                rlim_cur: 0,
                rlim_max: 0,
            };
            libc::setrlimit(libc::RLIMIT_CORE, &r);
            Ok(())
        });
    }
    let sh = c.spawn().unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    // SAFETY: a dup of the master for the reader thread.
    let mut f = unsafe { std::fs::File::from_raw_fd(libc::dup(p.master)) };
    std::thread::spawn(move || {
        let mut b = [0u8; 4096];
        while let Ok(n) = f.read(&mut b) {
            if n == 0 || tx.send(b[..n].to_vec()).is_err() {
                break;
            }
        }
    });
    let mut seen = Vec::new();
    assert!(
        until(&rx, &mut seen, b"READY ", Duration::from_secs(20))
            && until(&rx, &mut seen, b"\n", Duration::from_secs(2)),
        "the child came up: {:?}",
        String::from_utf8_lossy(&seen)
    );
    let text = String::from_utf8_lossy(&seen).to_string();
    let pid = text
        .split("READY ")
        .nth(1)
        .and_then(|r| r.split_whitespace().next())
        .and_then(|n| n.parse().ok())
        .expect("its pid");
    assert!(!cooked(p.slave), "the child holds raw mode");
    Run {
        sh,
        p,
        rx,
        seen,
        pid,
    }
}

impl Run {
    /// How the child ended: its shell status (128 + n for signal n).
    fn status(&mut self, limit: Duration) -> i32 {
        assert!(
            until(&self.rx, &mut self.seen, b"STATUS=", limit),
            "the child was not ended within {limit:?}: {:?}",
            String::from_utf8_lossy(&self.seen)
        );
        until(&self.rx, &mut self.seen, b"\n", Duration::from_secs(1));
        let t = String::from_utf8_lossy(&self.seen).to_string();
        t.split("STATUS=")
            .nth(1)
            .and_then(|r| r.split_whitespace().next())
            .and_then(|n| n.trim().parse().ok())
            .expect("a status")
    }
    fn saw(&mut self, what: &[u8]) -> bool {
        until(&self.rx, &mut self.seen, what, Duration::from_secs(1))
    }
}

impl Drop for Run {
    fn drop(&mut self) {
        // SAFETY: a signal to our own child (it may be gone already).
        unsafe { libc::kill(self.pid, libc::SIGKILL) };
        let _ = self.sh.kill();
        let _ = self.sh.wait();
    }
}

fn until(
    rx: &std::sync::mpsc::Receiver<Vec<u8>>,
    seen: &mut Vec<u8>,
    what: &[u8],
    limit: Duration,
) -> bool {
    let t0 = Instant::now();
    while t0.elapsed() < limit {
        if seen.windows(what.len()).any(|w| w == what) {
            return true;
        }
        if let Ok(b) = rx.recv_timeout(Duration::from_millis(50)) {
            seen.extend(b);
        }
    }
    seen.windows(what.len()).any(|w| w == what)
}

#[test]
fn every_terminating_signal_leaves_the_terminal_cooked() {
    for sig in [libc::SIGTERM, libc::SIGHUP, libc::SIGQUIT, libc::SIGINT] {
        let mut r = spawn("plain");
        // SAFETY: a signal to our own child.
        unsafe { libc::kill(r.pid, sig) };
        assert_eq!(
            r.status(Duration::from_secs(5)),
            128 + sig,
            "ended by the signal itself (the default action)"
        );
        assert!(
            cooked(r.p.slave),
            "signal {sig}: the terminal is cooked again"
        );
        assert!(r.saw(MARK), "signal {sig}: the exit sequence was written");
    }
}

#[test]
fn a_graceful_handler_that_never_finishes_is_ended_by_the_backstop() {
    let mut r = spawn("front");
    let t0 = Instant::now();
    // SAFETY: as above.
    unsafe { libc::kill(r.pid, libc::SIGTERM) };
    // The terminal comes back at once, not after the grace.
    while !cooked(r.p.slave) && t0.elapsed() < Duration::from_secs(1) {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(cooked(r.p.slave), "cooked at once");
    assert_eq!(r.status(Duration::from_secs(8)), 128 + libc::SIGTERM);
    let took = t0.elapsed();
    assert!(
        took >= ptxp_ui::guard::GRACE - Duration::from_millis(200)
            && took < ptxp_ui::guard::GRACE + Duration::from_secs(2),
        "{took:?}"
    );
    assert!(r.saw(MARK));
}

#[test]
fn the_watchdog_gives_the_terminal_back_on_time() {
    let mut r = spawn("watchdog");
    assert_eq!(
        r.status(Duration::from_secs(5)),
        ptxp_ui::guard::watchdog::EXIT
    );
    assert!(cooked(r.p.slave));
    assert!(
        r.saw(b"WATCHDOG-LINE"),
        "{:?}",
        String::from_utf8_lossy(&r.seen)
    );
}

#[test]
fn sigcont_puts_raw_mode_back_after_a_stop() {
    let r = spawn("plain");
    // SAFETY: signals to our own child; tcsetattr on our own fd.
    unsafe {
        libc::kill(r.pid, libc::SIGSTOP);
        std::thread::sleep(Duration::from_millis(100));
        // What a shell does while the job is stopped: its own (cooked) modes.
        let mut t = termios(r.p.slave);
        t.c_lflag |= libc::ICANON | libc::ECHO;
        libc::tcsetattr(r.p.slave, libc::TCSANOW, &t);
        assert!(cooked(r.p.slave));
        libc::kill(r.pid, libc::SIGCONT);
    }
    let t0 = Instant::now();
    while cooked(r.p.slave) && t0.elapsed() < Duration::from_secs(2) {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(!cooked(r.p.slave), "raw again after SIGCONT");
}
