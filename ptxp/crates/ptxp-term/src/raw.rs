//! The local terminal: raw mode (crossterm), its size, and getting it back.
//!
//! The release build aborts on panic, so Drop never runs there: the panic
//! hook restores the terminal too. A session cut mid-stream can leave modes
//! the box turned on (mouse, focus events, bracketed paste, extended keys, a
//! scroll region, a hidden cursor); [`RESET`] turns each off.

use std::io;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Once;

/// Raw mode is on (set by us): what the panic hook checks.
static RAW: AtomicBool = AtomicBool::new(false);
/// The box took the alternate screen and did not leave it.
static ALT: AtomicBool = AtomicBool::new(false);

/// Modes a cut stream can leave on. DECSTBM homes the cursor, so the scroll
/// region is reset between save and restore cursor. Unknown sequences are
/// ignored by terminals that lack them.
pub const RESET: &str = concat!(
    "\x1b[0m",                                       // SGR
    "\x1b7\x1b[r\x1b8",                              // scroll region
    "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l", // mouse
    "\x1b[?1005l\x1b[?1015l\x1b[?1016l",            // mouse encodings
    "\x1b[?1004l",                                   // focus events
    "\x1b[?2031l",                                   // theme reports
    "\x1b[?2004l",                                   // bracketed paste (the local shell turns it back on)
    "\x1b[>4m",                                      // modifyOtherKeys
    "\x1b[?1l\x1b>",                                 // cursor keys, keypad
    "\x1b(B",                                        // charset
    "\x1b[?25h",                                     // cursor
);

/// Every report a terminal can send unasked: mouse (all tracking modes and
/// encodings), focus, theme.
pub const REPORTS_OFF: &str = "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1005l\x1b[?1015l\x1b[?1016l\x1b[?1004l\x1b[?2031l";

/// Raw mode until dropped: restores the saved termios, SGR reset, cursor shown.
pub struct RawGuard {
    _private: (),
}

impl RawGuard {
    pub fn enter() -> io::Result<RawGuard> {
        crossterm::terminal::enable_raw_mode()?;
        RAW.store(true, Ordering::SeqCst);
        // A window that was killed (no Drop) can leave this terminal reporting
        // the mouse: a new one starts with every report off.
        if is_tty(1) {
            write_all(1, REPORTS_OFF.as_bytes());
        }
        Ok(RawGuard { _private: () })
    }
}

impl Drop for RawGuard {
    fn drop(&mut self) {
        restore();
    }
}

/// Leave raw mode and reset what the box may have left on. Idempotent; a
/// no-op when raw mode was not ours.
pub fn restore() {
    if !RAW.swap(false, Ordering::SeqCst) {
        return;
    }
    if is_tty(1) {
        let mut seq = String::from(RESET);
        if ALT.swap(false, Ordering::SeqCst) {
            seq.push_str("\x1b[?1049l");
        }
        write_all(1, seq.as_bytes());
    }
    let _ = crossterm::terminal::disable_raw_mode();
}

/// Whether the box's output left the alternate screen on (restore leaves it).
pub(crate) fn track_alt(data: &[u8]) {
    let last = |n: &[u8]| data.windows(n.len()).rposition(|w| w == n);
    match (last(b"\x1b[?1049h"), last(b"\x1b[?1049l")) {
        (None, None) => {}
        (on, off) => ALT.store(on > off, Ordering::Relaxed),
    }
}

/// The release build aborts on panic (no Drop): this hook restores the
/// terminal first, then runs the previous hook.
pub fn install_panic_restore() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let prev = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            restore();
            prev(info);
        }));
    });
}

/// (cols, rows) of the terminal on stdout, at least 2×2 (80×24 unknown).
pub fn size() -> (u16, u16) {
    match crossterm::terminal::size() {
        Ok((c, r)) if c > 0 && r > 0 => (c.max(2), r.max(2)),
        _ => (80, 24),
    }
}

pub fn is_tty(fd: i32) -> bool {
    // SAFETY: isatty only inspects the descriptor.
    unsafe { libc::isatty(fd) == 1 }
}

/// Unbuffered write of all of `data` to `fd`: EINTR retried, EAGAIN waited
/// out with poll. False once the fd is gone (EIO: the window closed).
pub(crate) fn write_all(fd: i32, mut data: &[u8]) -> bool {
    while !data.is_empty() {
        // SAFETY: data is a valid slice for its length.
        let n = unsafe { libc::write(fd, data.as_ptr().cast(), data.len()) };
        if n > 0 {
            data = &data[n as usize..];
            continue;
        }
        let e = io::Error::last_os_error();
        match e.raw_os_error() {
            Some(libc::EINTR) => continue,
            Some(libc::EAGAIN) => {
                let mut p = libc::pollfd { fd, events: libc::POLLOUT, revents: 0 };
                // SAFETY: one valid pollfd.
                unsafe { libc::poll(&mut p, 1, 100) };
            }
            _ => return false,
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restore_without_raw_is_a_no_op() {
        // Never ours: nothing written, nothing changed.
        restore();
        restore();
        assert!(!RAW.load(Ordering::SeqCst));
    }

    #[test]
    fn size_has_a_floor() {
        let (c, r) = size();
        assert!(c >= 2 && r >= 2);
    }

    #[test]
    fn reset_never_clears_or_moves() {
        assert!(!RESET.contains("\x1b[2J") && !RESET.contains("\x1b[H"));
        for m in REPORTS_OFF.split("\x1b").filter(|m| !m.is_empty()) {
            assert!(RESET.contains(m), "RESET turns {m:?} off too");
        }
        // The only cursor-moving sequence is wrapped in save/restore.
        let i = RESET.find("\x1b[r").unwrap();
        assert_eq!(&RESET[i - 2..i], "\x1b7");
        assert_eq!(&RESET[i + 3..i + 5], "\x1b8");
    }

    #[test]
    fn alt_screen_is_tracked() {
        track_alt(b"x\x1b[?1049hy");
        assert!(ALT.load(Ordering::Relaxed));
        track_alt(b"plain");
        assert!(ALT.load(Ordering::Relaxed));
        track_alt(b"\x1b[?1049l");
        assert!(!ALT.load(Ordering::Relaxed));
        track_alt(b"\x1b[?1049l..\x1b[?1049h");
        assert!(ALT.load(Ordering::Relaxed));
        track_alt(b"\x1b[?1049h..\x1b[?1049l");
        assert!(!ALT.load(Ordering::Relaxed));
    }

    #[test]
    fn write_all_to_a_pipe() {
        let mut fds = [0; 2];
        // SAFETY: two fds out.
        assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
        assert!(write_all(fds[1], b"hello"));
        let mut buf = [0u8; 8];
        // SAFETY: valid buffer.
        let n = unsafe { libc::read(fds[0], buf.as_mut_ptr().cast(), buf.len()) };
        assert_eq!(&buf[..n as usize], b"hello");
        // The reader is gone: EPIPE (Rust ignores SIGPIPE), reported, no hang.
        unsafe {
            libc::close(fds[0]);
        }
        assert!(!write_all(fds[1], b"x"));
        unsafe {
            libc::close(fds[1]);
        }
    }
}
