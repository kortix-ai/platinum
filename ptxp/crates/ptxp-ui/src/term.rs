//! The few raw terminal facts and the restore path: `isatty`, the window
//! size, and putting the cursor, autowrap and cooked mode back on Ctrl-C,
//! SIGTERM and panic. Release builds are `panic = "abort"`, so Drop never
//! runs on a panic: the hook below is what restores the terminal.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Once;

/// The renderer hid the cursor and turned autowrap off.
pub(crate) static LIVE: AtomicBool = AtomicBool::new(false);
/// A prompt or the splash holds raw mode.
pub(crate) static RAW: AtomicBool = AtomicBool::new(false);

/// Cursor visible, autowrap on, colors reset.
pub(crate) const RESTORE: &str = "\x1b[0m\x1b[?7h\x1b[?25h";
pub(crate) const HIDE: &str = "\x1b[?25l\x1b[?7l";

pub(crate) fn isatty(fd: i32) -> bool {
    // SAFETY: isatty only inspects the descriptor.
    unsafe { libc::isatty(fd) == 1 }
}

/// (columns, rows) of the terminal on `fd`.
pub(crate) fn size(fd: i32) -> Option<(u16, u16)> {
    // SAFETY: TIOCGWINSZ fills a winsize we own.
    unsafe {
        let mut ws: libc::winsize = std::mem::zeroed();
        if libc::ioctl(fd, libc::TIOCGWINSZ as _, &mut ws) == 0 && ws.ws_col > 0 {
            Some((ws.ws_col, ws.ws_row))
        } else {
            None
        }
    }
}

pub(crate) fn restore() {
    if RAW.swap(false, Ordering::SeqCst) {
        let _ = crossterm::terminal::disable_raw_mode();
    }
    if LIVE.swap(false, Ordering::SeqCst) {
        let _ = crate::write_err(RESTORE);
    }
}

/// Raw mode for one prompt or the splash; dropped (or a panic) restores it.
pub(crate) struct Raw;

impl Raw {
    pub(crate) fn on() -> std::io::Result<Raw> {
        install_panic_hook();
        crossterm::terminal::enable_raw_mode()?;
        RAW.store(true, Ordering::SeqCst);
        Ok(Raw)
    }
}

impl Drop for Raw {
    fn drop(&mut self) {
        if RAW.swap(false, Ordering::SeqCst) {
            let _ = crossterm::terminal::disable_raw_mode();
        }
    }
}

/// Chains a hook in front of whatever is installed (ptxp-term's included),
/// once per process.
pub(crate) fn install_panic_hook() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let prev = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            restore();
            prev(info);
        }));
    });
}

/// `std::process::exit` skips Drop: restore from an atexit handler too.
pub(crate) fn install_at_exit() {
    static ONCE: Once = Once::new();
    extern "C" fn at_exit() {
        restore();
    }
    ONCE.call_once(|| {
        // SAFETY: registers a plain extern "C" fn.
        unsafe {
            libc::atexit(at_exit);
        }
    });
}

// ── signals ──────────────────────────────────────────────────────────────────
//
// While a live Screen draws, SIGINT/SIGTERM first write RESTORE (write(2) is
// async-signal-safe), then hand the signal to whoever had it before: the
// default action ends the process with the cursor back; a tokio handler gets
// it as usual. We only uninstall when the handler is still ours, so a handler
// registered after us (tokio::signal::ctrl_c) is never clobbered.

#[cfg(unix)]
mod signals {
    use std::sync::atomic::{AtomicBool, Ordering};

    const SIGS: [libc::c_int; 2] = [libc::SIGINT, libc::SIGTERM];
    static mut OLD: [std::mem::MaybeUninit<libc::sigaction>; 2] = [std::mem::MaybeUninit::uninit(); 2];
    static ON: AtomicBool = AtomicBool::new(false);

    /// The saved action for `SIGS[i]`, by raw pointer (no reference to the static mut).
    fn old_at(i: usize) -> *const libc::sigaction {
        // SAFETY: i < 2; MaybeUninit<T> has T's layout.
        unsafe { (&raw const OLD).cast::<libc::sigaction>().add(i) }
    }

    extern "C" fn on_signal(sig: libc::c_int) {
        let seq = super::RESTORE.as_bytes();
        // SAFETY: write, sigaction and raise are async-signal-safe; OLD was
        // filled before this handler was installed.
        unsafe {
            libc::write(2, seq.as_ptr().cast(), seq.len());
            super::LIVE.store(false, Ordering::SeqCst);
            let i = if sig == libc::SIGINT { 0 } else { 1 };
            let old = old_at(i);
            libc::sigaction(sig, old, std::ptr::null_mut());
            libc::raise(sig);
        }
        ON.store(false, Ordering::SeqCst);
    }

    fn handler() -> libc::sighandler_t {
        on_signal as extern "C" fn(libc::c_int) as libc::sighandler_t
    }

    pub(crate) fn hook() {
        if ON.swap(true, Ordering::SeqCst) {
            return;
        }
        // SAFETY: plain sigaction calls on structs we own.
        unsafe {
            for (i, sig) in SIGS.iter().enumerate() {
                let mut act: libc::sigaction = std::mem::zeroed();
                act.sa_sigaction = handler();
                libc::sigemptyset(&mut act.sa_mask);
                let old = old_at(i).cast_mut();
                libc::sigaction(*sig, &act, old);
            }
        }
    }

    pub(crate) fn unhook() {
        if !ON.swap(false, Ordering::SeqCst) {
            return;
        }
        // SAFETY: as above.
        unsafe {
            for (i, sig) in SIGS.iter().enumerate() {
                let mut cur: libc::sigaction = std::mem::zeroed();
                libc::sigaction(*sig, std::ptr::null(), &mut cur);
                if cur.sa_sigaction == handler() {
                    libc::sigaction(*sig, old_at(i), std::ptr::null_mut());
                }
            }
        }
    }
}

#[cfg(not(unix))]
mod signals {
    pub(crate) fn hook() {}
    pub(crate) fn unhook() {}
}

pub(crate) use signals::{hook as hook_signals, unhook as unhook_signals};
