//! The one terminal-safety guard: whatever ptxp did to this terminal (raw
//! mode, modes a box program left on, a pushed title), it is put back on
//! every way out of the process: return, `?`, panic (`panic = "abort"`),
//! SIGTERM, SIGHUP (the window closed), SIGQUIT, an outside SIGINT, a
//! crash (SIGSEGV, SIGBUS, SIGILL, SIGFPE, SIGABRT). SIGCONT puts raw mode
//! back when a stop let the shell reset the terminal.
//!
//! Everything a signal handler does here is async-signal-safe: `write`,
//! `tcsetattr`, `sigaction`, `raise`, `_exit`. The cooked termios is copied
//! before raw mode is entered (never through crossterm's lock), and the
//! bytes to write are fixed `'static` slices.
//!
//! A graceful handler in front of ours (tokio's, which runs first and then
//! calls ours) still gets to finish: the terminal is put back at once, and a
//! backstop ends the process [`GRACE`] later if nothing else did. So a
//! SIGHUP or SIGTERM can never be swallowed by a handler that stopped
//! listening (an attach whose session ended kept ignoring both).
//!
//! The same thread is the hook's watchdog ([`watchdog`]): a new terminal
//! window the shell hook opens is never held past its deadline, whatever
//! the async code is doing.

use std::sync::atomic::{AtomicBool, AtomicI32, AtomicI64, AtomicPtr, AtomicUsize, Ordering};
use std::sync::Once;
use std::time::Duration;

/// How long a graceful handler may take after a terminating signal.
pub const GRACE: Duration = Duration::from_secs(3);

/// Raw mode entries held (nested prompts, attach).
static DEPTH: AtomicUsize = AtomicUsize::new(0);
/// The cooked termios of fd 0 (copied before the first raw entry).
static mut COOKED: std::mem::MaybeUninit<libc::termios> = std::mem::MaybeUninit::uninit();
static HAVE_COOKED: AtomicBool = AtomicBool::new(false);
/// The raw termios, for SIGCONT.
static mut RAWT: std::mem::MaybeUninit<libc::termios> = std::mem::MaybeUninit::uninit();
static HAVE_RAW: AtomicBool = AtomicBool::new(false);
/// What restoring writes to fd 1 (the box program's modes off), registered
/// by the attach (`ptxp-term::raw::RESET`); and what goes after it.
static EXIT_PTR: AtomicPtr<u8> = AtomicPtr::new(std::ptr::null_mut());
static EXIT_LEN: AtomicUsize = AtomicUsize::new(0);
/// The box program left the alternate screen on.
pub static ALT_SCREEN: AtomicBool = AtomicBool::new(false);
/// A window title is pushed on the title stack (reconnecting, asleep).
pub static TITLE_PUSHED: AtomicBool = AtomicBool::new(false);
/// Something was changed that a restore must put back (raw, or bytes).
static DIRTY: AtomicBool = AtomicBool::new(false);
/// The backstop/watchdog thread's pipe (write end), -1 before it runs.
static PIPE_W: AtomicI32 = AtomicI32::new(-1);
/// The hook watchdog: deadline in ms since [`epoch_ms`]'s base; 0 = off.
static DEADLINE_MS: AtomicI64 = AtomicI64::new(0);
/// The watchdog's line (fixed when armed).
static WD_PTR: AtomicPtr<u8> = AtomicPtr::new(std::ptr::null_mut());
static WD_LEN: AtomicUsize = AtomicUsize::new(0);

const LEAVE_ALT: &[u8] = b"\x1b[?1049l";
const POP_TITLE: &[u8] = b"\x1b[23;0t";
/// ptxp-ui's own: cursor shown, autowrap on, colors reset (fd 2).
const UI_RESTORE: &[u8] = b"\x1b[0m\x1b[?7h\x1b[?25h";

const TERMINATING: [libc::c_int; 4] = [libc::SIGTERM, libc::SIGHUP, libc::SIGQUIT, libc::SIGINT];
const FATAL: [libc::c_int; 5] = [
    libc::SIGSEGV,
    libc::SIGBUS,
    libc::SIGILL,
    libc::SIGFPE,
    libc::SIGABRT,
];
const N: usize = 10;
const ALL: [libc::c_int; N] = [
    libc::SIGTERM,
    libc::SIGHUP,
    libc::SIGQUIT,
    libc::SIGINT,
    libc::SIGCONT,
    libc::SIGSEGV,
    libc::SIGBUS,
    libc::SIGILL,
    libc::SIGFPE,
    libc::SIGABRT,
];
static mut PREV: [std::mem::MaybeUninit<libc::sigaction>; N] =
    [const { std::mem::MaybeUninit::uninit() }; N];

fn prev_at(i: usize) -> *mut libc::sigaction {
    // SAFETY: i < N; MaybeUninit<T> has T's layout.
    unsafe { (&raw mut PREV).cast::<libc::sigaction>().add(i) }
}

fn handler() -> libc::sighandler_t {
    on_signal as extern "C" fn(libc::c_int, *mut libc::siginfo_t, *mut libc::c_void)
        as libc::sighandler_t
}

/// The handlers, once per process; only processes that touch the terminal
/// install them (a daemon or `ptxp local exec` keeps its own).
pub fn install() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        start_thread();
        // SAFETY: sigaction on structs we own; PREV is filled before the
        // handler can run (each slot right before its own install).
        unsafe {
            for (i, sig) in ALL.iter().enumerate() {
                let mut act: libc::sigaction = std::mem::zeroed();
                act.sa_sigaction = handler();
                act.sa_flags = libc::SA_SIGINFO | libc::SA_RESTART;
                if FATAL.contains(sig) {
                    act.sa_flags |= libc::SA_RESETHAND;
                }
                libc::sigemptyset(&mut act.sa_mask);
                libc::sigaction(*sig, &act, prev_at(i));
            }
        }
    });
}

/// Enter raw mode on this terminal: the cooked termios is copied first, so
/// any way out can put it back. Nested entries are counted.
pub fn enter_raw() -> std::io::Result<()> {
    install();
    if DEPTH.load(Ordering::SeqCst) == 0 && is_tty(0) {
        // SAFETY: tcgetattr fills a termios we own; COOKED is only read
        // once HAVE_COOKED is set.
        unsafe {
            let mut t: libc::termios = std::mem::zeroed();
            if libc::tcgetattr(0, &mut t) == 0 {
                (&raw mut COOKED).write(std::mem::MaybeUninit::new(t));
                HAVE_COOKED.store(true, Ordering::SeqCst);
            }
        }
    }
    crossterm::terminal::enable_raw_mode()?;
    DEPTH.fetch_add(1, Ordering::SeqCst);
    DIRTY.store(true, Ordering::SeqCst);
    // SAFETY: as above.
    unsafe {
        let mut t: libc::termios = std::mem::zeroed();
        if libc::tcgetattr(0, &mut t) == 0 {
            (&raw mut RAWT).write(std::mem::MaybeUninit::new(t));
            HAVE_RAW.store(true, Ordering::SeqCst);
        }
    }
    Ok(())
}

/// Leave one raw entry; the last one gives the terminal its cooked mode
/// back (the termios copied at the first entry, then crossterm's own).
pub fn leave_raw() {
    let was = DEPTH.load(Ordering::SeqCst);
    if was == 0 {
        return;
    }
    if DEPTH.fetch_sub(1, Ordering::SeqCst) == 1 {
        HAVE_RAW.store(false, Ordering::SeqCst);
        cooked_now();
        let _ = crossterm::terminal::disable_raw_mode();
    }
}

/// Raw mode is held.
pub fn in_raw() -> bool {
    DEPTH.load(Ordering::SeqCst) > 0
}

/// The bytes a restore writes to fd 1 (a `'static` constant: a handler
/// reads it with no lock). Set by whoever lets a program's modes through.
pub fn set_exit_bytes(seq: &'static [u8]) {
    install();
    EXIT_LEN.store(0, Ordering::SeqCst);
    EXIT_PTR.store(seq.as_ptr().cast_mut(), Ordering::SeqCst);
    EXIT_LEN.store(seq.len(), Ordering::SeqCst);
    DIRTY.store(true, Ordering::SeqCst);
}

fn is_tty(fd: i32) -> bool {
    // SAFETY: isatty only inspects the descriptor.
    unsafe { libc::isatty(fd) == 1 }
}

fn put(fd: i32, b: &[u8]) {
    let mut d = b;
    while !d.is_empty() {
        // SAFETY: a valid slice for its length.
        let n = unsafe { libc::write(fd, d.as_ptr().cast(), d.len()) };
        if n > 0 {
            d = &d[n as usize..];
            continue;
        }
        if n < 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
            continue;
        }
        return;
    }
}

fn cooked_now() {
    if HAVE_COOKED.load(Ordering::SeqCst) {
        // SAFETY: COOKED was written before HAVE_COOKED was set.
        unsafe {
            let t = (&raw const COOKED).cast::<libc::termios>();
            libc::tcsetattr(0, libc::TCSANOW, t);
        }
    }
}

/// Put everything back now (async-signal-safe; idempotent). Raw mode, the
/// program's modes, the alternate screen, a pushed title, the UI's cursor.
pub fn restore_now() {
    if !DIRTY.swap(false, Ordering::SeqCst) {
        return;
    }
    if is_tty(1) {
        let len = EXIT_LEN.load(Ordering::SeqCst);
        let ptr = EXIT_PTR.load(Ordering::SeqCst);
        if len > 0 && !ptr.is_null() {
            // SAFETY: a 'static slice registered by set_exit_bytes.
            put(1, unsafe { std::slice::from_raw_parts(ptr, len) });
        }
        if ALT_SCREEN.swap(false, Ordering::SeqCst) {
            put(1, LEAVE_ALT);
        }
        if TITLE_PUSHED.swap(false, Ordering::SeqCst) {
            put(1, POP_TITLE);
        }
    }
    if is_tty(2) {
        put(2, UI_RESTORE);
    }
    if DEPTH.swap(0, Ordering::SeqCst) > 0 {
        HAVE_RAW.store(false, Ordering::SeqCst);
    }
    cooked_now();
}

/// Mark that a restore has something to do again (after a reconnect wrote
/// the program's modes back).
pub fn touch() {
    DIRTY.store(true, Ordering::SeqCst);
}

extern "C" fn on_signal(sig: libc::c_int, info: *mut libc::siginfo_t, ctx: *mut libc::c_void) {
    let i = ALL.iter().position(|s| *s == sig).unwrap_or(0);
    if sig == libc::SIGCONT {
        // Stopped and continued: the shell may have reset the terminal.
        if DEPTH.load(Ordering::SeqCst) > 0 && HAVE_RAW.load(Ordering::SeqCst) {
            // SAFETY: RAWT written before HAVE_RAW.
            unsafe { libc::tcsetattr(0, libc::TCSANOW, (&raw const RAWT).cast::<libc::termios>()) };
        }
        chain(i, sig, info, ctx);
        return;
    }
    let held = DEPTH.load(Ordering::SeqCst) > 0 || DIRTY.load(Ordering::SeqCst);
    restore_now();
    if FATAL.contains(&sig) {
        // SA_RESETHAND: returning re-runs the fault (or abort) on the default.
        if !chain(i, sig, info, ctx) {
            // SAFETY: raise is async-signal-safe.
            unsafe { libc::raise(sig) };
        }
        return;
    }
    // Someone registered after us and calls us (tokio): let them finish,
    // and end the process GRACE later if they do not.
    // SAFETY: a query only.
    let in_front = unsafe {
        let mut cur: libc::sigaction = std::mem::zeroed();
        libc::sigaction(sig, std::ptr::null(), &mut cur);
        cur.sa_sigaction != handler()
    };
    if in_front {
        if TERMINATING.contains(&sig) && (held || sig != libc::SIGINT) {
            backstop(sig);
        }
        return;
    }
    if chain(i, sig, info, ctx) {
        return;
    }
    // The default action, as if we were never here.
    // SAFETY: sigaction/sigprocmask/raise are async-signal-safe.
    unsafe {
        let mut dfl: libc::sigaction = std::mem::zeroed();
        dfl.sa_sigaction = libc::SIG_DFL;
        libc::sigaction(sig, &dfl, std::ptr::null_mut());
        let mut set: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        libc::sigaddset(&mut set, sig);
        libc::pthread_sigmask(libc::SIG_UNBLOCK, &set, std::ptr::null_mut());
        libc::raise(sig);
    }
}

/// Call the handler that was there before ours; true if there was one.
fn chain(i: usize, sig: libc::c_int, info: *mut libc::siginfo_t, ctx: *mut libc::c_void) -> bool {
    // SAFETY: PREV[i] was written by sigaction before our handler was installed.
    unsafe {
        let p = &*prev_at(i);
        let h = p.sa_sigaction;
        if h == libc::SIG_DFL || h == libc::SIG_IGN || h == handler() {
            return false;
        }
        if p.sa_flags & libc::SA_SIGINFO != 0 {
            let f: extern "C" fn(libc::c_int, *mut libc::siginfo_t, *mut libc::c_void) =
                std::mem::transmute(h);
            f(sig, info, ctx);
        } else {
            let f: extern "C" fn(libc::c_int) = std::mem::transmute(h);
            f(sig);
        }
        true
    }
}

fn backstop(sig: libc::c_int) {
    let fd = PIPE_W.load(Ordering::SeqCst);
    if fd >= 0 {
        let b = [sig as u8];
        // SAFETY: write on our own pipe.
        unsafe { libc::write(fd, b.as_ptr().cast(), 1) };
    }
}

fn now_ms() -> i64 {
    // CLOCK_MONOTONIC: a laptop sleep does not count against a deadline
    // (it is wall time the window did not use).
    // SAFETY: clock_gettime fills a timespec we own.
    unsafe {
        let mut t: libc::timespec = std::mem::zeroed();
        libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut t);
        t.tv_sec as i64 * 1000 + t.tv_nsec as i64 / 1_000_000
    }
}

fn start_thread() {
    let mut fds = [0; 2];
    // SAFETY: two fds out.
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return;
    }
    let (r, w) = (fds[0], fds[1]);
    // SAFETY: fcntl on our own fds: never inherited by a child.
    unsafe {
        libc::fcntl(r, libc::F_SETFD, libc::FD_CLOEXEC);
        libc::fcntl(w, libc::F_SETFD, libc::FD_CLOEXEC);
        libc::fcntl(w, libc::F_SETFL, libc::O_NONBLOCK);
    }
    PIPE_W.store(w, Ordering::SeqCst);
    let spawned = std::thread::Builder::new()
        .name("ptxp-guard".into())
        .spawn(move || {
            let mut dying: Option<(i64, libc::c_int)> = None;
            loop {
                let now = now_ms();
                let dl = DEADLINE_MS.load(Ordering::SeqCst);
                let mut wait = 1000i64;
                if dl > 0 {
                    wait = wait.min((dl - now).max(0));
                }
                if let Some((at, _)) = dying {
                    wait = wait.min((at - now).max(0));
                }
                let mut p = libc::pollfd {
                    fd: r,
                    events: libc::POLLIN,
                    revents: 0,
                };
                // SAFETY: one valid pollfd.
                let n = unsafe { libc::poll(&mut p, 1, wait as libc::c_int) };
                if n > 0 {
                    let mut b = [0u8; 16];
                    // SAFETY: our own pipe, a buffer we own.
                    let got = unsafe { libc::read(r, b.as_mut_ptr().cast(), b.len()) };
                    if got > 0 && dying.is_none() {
                        dying = Some((now_ms() + GRACE.as_millis() as i64, b[0] as libc::c_int));
                    }
                }
                let now = now_ms();
                if let Some((at, sig)) = dying {
                    if now >= at {
                        restore_now();
                        // SAFETY: _exit ends the process without running anything else.
                        unsafe { libc::_exit(128 + sig) };
                    }
                }
                let dl = DEADLINE_MS.load(Ordering::SeqCst);
                if dl > 0 && now >= dl {
                    restore_now();
                    let len = WD_LEN.load(Ordering::SeqCst);
                    let ptr = WD_PTR.load(Ordering::SeqCst);
                    if len > 0 && !ptr.is_null() {
                        // SAFETY: a leaked 'static line set by watchdog::arm.
                        put(2, unsafe { std::slice::from_raw_parts(ptr, len) });
                    }
                    // SAFETY: as above.
                    unsafe { libc::_exit(watchdog::EXIT) };
                }
            }
        });
    if spawned.is_err() {
        PIPE_W.store(-1, Ordering::SeqCst);
    }
}

/// The shell hook's backstop: a new terminal window is given back to the
/// local shell by this deadline unless the window was disarmed (the box's
/// shell is on screen, or the user sees a wait they can end with Ctrl-C).
/// It needs nothing from the async runtime: a wedged task, a lock, a DNS
/// call stuck in the OS still end on time.
pub mod watchdog {
    use super::*;

    /// The exit code a fired watchdog leaves (the hook prints "staying local").
    pub const EXIT: i32 = 75;

    /// Fire in `after` unless disarmed; `line` (one line, written to
    /// stderr as is) says why and what to do.
    pub fn arm(after: Duration, line: &str) {
        install();
        let text: &'static str = Box::leak(format!("{line}\n").into_boxed_str());
        WD_LEN.store(0, Ordering::SeqCst);
        WD_PTR.store(text.as_ptr().cast_mut(), Ordering::SeqCst);
        WD_LEN.store(text.len(), Ordering::SeqCst);
        DEADLINE_MS.store(now_ms() + after.as_millis() as i64, Ordering::SeqCst);
    }

    /// Push the deadline out to `after` from now (a wait the user is
    /// shown, such as a question with its own timeout).
    pub fn extend(after: Duration) {
        if armed() {
            DEADLINE_MS.store(now_ms() + after.as_millis() as i64, Ordering::SeqCst);
        }
    }

    /// Never fire (the window reached the box, or a visible, cancellable wait).
    pub fn disarm() {
        DEADLINE_MS.store(0, Ordering::SeqCst);
    }

    pub fn armed() -> bool {
        DEADLINE_MS.load(Ordering::SeqCst) > 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restore_without_anything_held_writes_nothing() {
        // Not dirty: nothing written, no termios touched.
        DIRTY.store(false, Ordering::SeqCst);
        restore_now();
        assert!(!DIRTY.load(Ordering::SeqCst));
        leave_raw();
        assert!(!in_raw());
    }

    #[test]
    fn the_watchdog_arms_extends_and_disarms() {
        watchdog::arm(Duration::from_secs(60), "x");
        assert!(watchdog::armed());
        let a = DEADLINE_MS.load(Ordering::SeqCst);
        watchdog::extend(Duration::from_secs(120));
        assert!(DEADLINE_MS.load(Ordering::SeqCst) > a);
        watchdog::disarm();
        assert!(!watchdog::armed());
        watchdog::extend(Duration::from_secs(1));
        assert!(!watchdog::armed(), "extend never arms a disarmed watchdog");
    }
}
