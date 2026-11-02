//! Hiding the init line's echo. The box's root shell echoes the line we type
//! (and prints its prompt) before the session is attached; none of that is
//! the user's. Output is held until the init line's marker ([`crate::READY`]) or
//! a program taking the alternate screen, then passed through untouched.
//!
//! The prototype waited for `ESC[?1049h` alone, which tmux never sends under
//! `smcup@`: every attach sat out the full 2 s timeout.

use crate::{ALT_SCREEN_ON, READY};

/// Past this much held output without a marker, show it: something else is talking.
const HOLD_MAX: usize = 1 << 20;
const ST: &[u8] = b"\x1b\\";

/// Hides the init line's echo: holds output until [`READY`] (shown from the
/// byte after it) or [`ALT_SCREEN_ON`] (shown from the sequence on), or until
/// [`Reveal::flush`]; then passes everything.
#[derive(Debug, Default)]
pub struct Reveal {
    held: Vec<u8>,
    open: bool,
    tty: Option<String>,
    offset: Option<u64>,
    /// The stream's end when the holder answered: the bytes up to it are a replay.
    total: Option<u64>,
    /// The program's terminal modes where the stream resumes.
    modes: Option<crate::modes::State>,
}

impl Reveal {
    pub fn new() -> Reveal {
        Reveal::default()
    }

    /// Bytes to write now: `data` once open; the tail after the marker when
    /// this chunk completes it; None while still holding.
    pub fn push(&mut self, data: &[u8]) -> Option<Vec<u8>> {
        if self.open {
            return Some(data.to_vec());
        }
        self.held.extend_from_slice(data);
        if let Some(i) = find(&self.held, READY) {
            let start = i + READY.len();
            // The tty path ends at ST; wait for it (it is a few bytes away).
            let end = find(&self.held[start..], ST)?;
            let said = String::from_utf8_lossy(&self.held[start..start + end]).trim().to_string();
            // `<tty>;<offset>`, and from a holder that knows them (asked
            // with PTXP_HOLD_PROTO=2) `;<total>;<modes>`.
            let mut f = said.split(';');
            let tty = f.next().unwrap_or("");
            self.tty = (!tty.is_empty()).then(|| tty.to_string());
            self.offset = f.next().and_then(|o| o.parse().ok());
            self.total = f.next().and_then(|t| t.parse().ok());
            self.modes = f.next().and_then(crate::modes::State::decode);
            self.open = true;
            let rest = self.held.split_off(start + end + ST.len());
            self.held = Vec::new();
            return Some(rest);
        }
        if let Some(i) = find(&self.held, ALT_SCREEN_ON) {
            self.open = true;
            let rest = self.held.split_off(i);
            self.held = Vec::new();
            return Some(rest);
        }
        if self.held.len() > HOLD_MAX {
            return Some(self.flush());
        }
        None
    }

    /// The timeout passed: everything held, and pass-through from now on.
    pub fn flush(&mut self) -> Vec<u8> {
        self.open = true;
        std::mem::take(&mut self.held)
    }

    pub fn is_open(&self) -> bool {
        self.open
    }

    /// The tty the marker named (`/dev/pts/N`): the holder's client runs on it.
    pub fn tty(&self) -> Option<&str> {
        self.tty.as_deref()
    }

    /// The session stream offset the bytes after the marker start at.
    pub fn offset(&self) -> Option<u64> {
        self.offset
    }

    /// Where the stream was when the holder answered (the replay ends there).
    pub fn total(&self) -> Option<u64> {
        self.total
    }

    /// The terminal modes the program had set at [`Reveal::offset`].
    pub fn modes(&self) -> Option<crate::modes::State> {
        self.modes.clone()
    }
}

pub(crate) fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() {
        return None;
    }
    hay.windows(needle.len()).position(|w| w == needle)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::init_line;

    /// What the box's root shell sends: prompt, the echoed init line, the marker, tmux.
    fn wire(tty: &str) -> Vec<u8> {
        let mut v = b"root@box:~# ".to_vec();
        v.extend_from_slice(init_line("tab-a", 80, 24).replace('\n', "\r\n").as_bytes());
        v.extend_from_slice(b"\x1b[?2004l\r");
        v.extend_from_slice(READY);
        v.extend_from_slice(tty.as_bytes());
        v.extend_from_slice(b"\x1b\\\x1b[?1h\x1b=\x1b[H\x1b[2Jdev@box $ ");
        v
    }

    #[test]
    fn hides_the_echo_and_shows_tmux() {
        let mut r = Reveal::new();
        let out = r.push(&wire("/dev/pts/3")).unwrap();
        assert_eq!(out, b"\x1b[?1h\x1b=\x1b[H\x1b[2Jdev@box $ ");
        assert!(r.is_open());
        assert_eq!(r.tty(), Some("/dev/pts/3"));
        assert_eq!(r.push(b"ls\r\n").unwrap(), b"ls\r\n");
    }

    #[test]
    fn the_marker_may_arrive_one_byte_at_a_time() {
        let w = wire("/dev/pts/12");
        let mut r = Reveal::new();
        let mut shown = Vec::new();
        for b in &w {
            if let Some(o) = r.push(std::slice::from_ref(b)) {
                shown.extend(o);
            }
        }
        assert_eq!(shown, b"\x1b[?1h\x1b=\x1b[H\x1b[2Jdev@box $ ");
        assert_eq!(r.tty(), Some("/dev/pts/12"));
    }

    #[test]
    fn holds_until_the_terminator() {
        let mut r = Reveal::new();
        assert!(r.push(b"echo...\x1b_ptxp;/dev/pts/").is_none());
        assert!(!r.is_open());
        assert_eq!(r.push(b"4\x1b\\hi").unwrap(), b"hi");
        assert_eq!(r.tty(), Some("/dev/pts/4"));
        assert_eq!(r.offset(), None);
    }

    #[test]
    fn the_holder_names_its_stream_offset() {
        let mut r = Reveal::new();
        assert_eq!(r.push(&wire("/dev/pts/3;12345")).unwrap(), b"\x1b[?1h\x1b=\x1b[H\x1b[2Jdev@box $ ");
        assert_eq!((r.tty(), r.offset()), (Some("/dev/pts/3"), Some(12345)));
    }

    #[test]
    fn a_new_holder_names_the_replays_end_and_the_modes() {
        let mut r = Reveal::new();
        assert_eq!(r.push(&wire("/dev/pts/3;100;250;m1003,e1006,a1049")).unwrap(), b"\x1b[?1h\x1b=\x1b[H\x1b[2Jdev@box $ ");
        assert_eq!((r.offset(), r.total()), (Some(100), Some(250)));
        let st = r.modes().unwrap();
        assert_eq!((st.mouse, st.encoding, st.alt), (1003, 1006, 1049));
        // An older holder: offset only.
        let mut r = Reveal::new();
        r.push(&wire("/dev/pts/3;100")).unwrap();
        assert_eq!((r.offset(), r.total(), r.modes()), (Some(100), None, None));
    }

    #[test]
    fn alternate_screen_also_opens_it() {
        let mut r = Reveal::new();
        assert!(r.push(b"noise ").is_none());
        assert_eq!(r.push(b"more\x1b[?1049h\x1b[Hscreen").unwrap(), b"\x1b[?1049h\x1b[Hscreen");
        assert_eq!(r.tty(), None);
    }

    #[test]
    fn flush_shows_everything_held() {
        let mut r = Reveal::new();
        assert!(r.push(b"a").is_none());
        assert!(r.push(b"b").is_none());
        assert_eq!(r.flush(), b"ab");
        assert!(r.is_open());
        assert_eq!(r.push(b"c").unwrap(), b"c");
        assert!(r.flush().is_empty());
    }

    #[test]
    fn a_runaway_hold_is_shown() {
        let mut r = Reveal::new();
        let chunk = vec![b'x'; 64 * 1024];
        let mut shown = 0;
        for _ in 0..20 {
            if let Some(o) = r.push(&chunk) {
                shown += o.len();
            }
        }
        assert!(r.is_open());
        assert_eq!(shown, 20 * chunk.len());
    }

    #[test]
    fn an_empty_tty_is_none() {
        let mut r = Reveal::new();
        assert_eq!(r.push(b"\x1b_ptxp;\x1b\\x").unwrap(), b"x");
        assert_eq!(r.tty(), None);
    }
}
