//! Which input reports the box asked for, so the ones it did not ask for never
//! reach it.
//!
//! A local terminal left in mouse-tracking or focus-reporting mode (by an
//! earlier program, a dropped session, another tab) sends `ESC[<35;23;27M`
//! on every mouse move and `ESC[I`/`ESC[O` on focus changes. Forwarded as
//! they are, they land as text in whatever reads the box's terminal (the
//! author's Claude Code prompt filled with them). attach watches the output
//! stream for the modes the box turns on and off (DECSET/DECRST 1000, 1002,
//! 1003, 1005, 1006, 1015 for the mouse, 1004 for focus) and drops a report
//! whose mode is off.

/// Mouse and focus modes as the box last set them.
#[derive(Debug, Default)]
pub struct Modes {
    mouse: bool,
    focus: bool,
    /// The end of the previous output chunk: a mode change split across two.
    carry: Vec<u8>,
}

const MOUSE: &[u32] = &[9, 1000, 1001, 1002, 1003, 1005, 1006, 1015, 1016];
const FOCUS: u32 = 1004;

impl Modes {
    #[cfg(test)]
    pub fn mouse(&self) -> bool {
        self.mouse
    }
    #[cfg(test)]
    pub fn focus(&self) -> bool {
        self.focus
    }

    /// Bytes the box sent to the terminal.
    pub fn observe(&mut self, out: &[u8]) {
        let mut buf = std::mem::take(&mut self.carry);
        buf.extend_from_slice(out);
        let mut i = 0;
        let mut keep_from = buf.len();
        while i < buf.len() {
            if buf[i] == 0x1b && buf.get(i + 1) == Some(&b'[') && buf.get(i + 2) == Some(&b'?') {
                let mut j = i + 3;
                while j < buf.len() && (buf[j].is_ascii_digit() || buf[j] == b';') {
                    j += 1;
                }
                if j >= buf.len() {
                    keep_from = i; // incomplete: finish with the next chunk
                    break;
                }
                let on = match buf[j] {
                    b'h' => Some(true),
                    b'l' => Some(false),
                    _ => None,
                };
                if let Some(on) = on {
                    for p in buf[i + 3..j].split(|b| *b == b';') {
                        let Some(n) = std::str::from_utf8(p).ok().and_then(|s| s.parse::<u32>().ok()) else { continue };
                        if MOUSE.contains(&n) {
                            self.mouse = on;
                        } else if n == FOCUS {
                            self.focus = on;
                        }
                    }
                }
                i = j + 1;
                continue;
            }
            // A lone ESC (or ESC[) at the very end may start a mode change.
            if buf[i] == 0x1b && buf.len() - i < 3 {
                keep_from = i;
                break;
            }
            i += 1;
        }
        if keep_from < buf.len() && buf.len() - keep_from <= 32 {
            self.carry = buf[keep_from..].to_vec();
        }
    }

    /// Keystrokes for the box, without the reports it did not ask for.
    pub fn filter(&self, input: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(input.len());
        let mut i = 0;
        while i < input.len() {
            if input[i] == 0x1b && input.get(i + 1) == Some(&b'[') {
                if let Some(n) = report_len(&input[i..]) {
                    let focus = matches!(input.get(i + 2), Some(b'I') | Some(b'O')) && n == 3;
                    let keep = if focus { self.focus } else { self.mouse };
                    if keep {
                        out.extend_from_slice(&input[i..i + n]);
                    }
                    i += n;
                    continue;
                }
            }
            out.push(input[i]);
            i += 1;
        }
        out
    }
}

/// The length of a mouse or focus report at the start of `s`, if it is one:
/// SGR `ESC[<b;x;yM|m`, X10 `ESC[M` + 3 bytes, urxvt `ESC[b;x;yM`, focus `ESC[I`/`ESC[O`.
fn report_len(s: &[u8]) -> Option<usize> {
    match s.get(2)? {
        b'I' | b'O' => Some(3),
        b'M' if s.len() >= 6 => Some(6),
        b'<' => {
            let mut j = 3;
            let mut fields = 0;
            while j < s.len() {
                match s[j] {
                    b'0'..=b'9' => {}
                    b';' => fields += 1,
                    b'M' | b'm' if fields == 2 => return Some(j + 1),
                    _ => return None,
                }
                j += 1;
            }
            None
        }
        b'0'..=b'9' => {
            // urxvt: ESC [ b ; x ; y M (exactly three numbers). Keys such as
            // ESC[1;5A end in a letter other than M, so they are kept.
            let mut j = 2;
            let mut fields = 0;
            while j < s.len() {
                match s[j] {
                    b'0'..=b'9' => {}
                    b';' => fields += 1,
                    b'M' if fields == 2 => return Some(j + 1),
                    _ => return None,
                }
                j += 1;
            }
            None
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHOT: &[u8] = b"\x1b[O\x1b[I\x1b[<35;23;27M\x1b[<35;22;28M\x1b[<0;19;41m";

    #[test]
    fn reports_the_box_did_not_ask_for_are_dropped() {
        let m = Modes::default();
        assert_eq!(m.filter(SHOT), b"");
        assert_eq!(m.filter(b"ls\x1b[<35;1;1Mx\r"), b"lsx\r");
    }

    #[test]
    fn keys_pass_untouched() {
        let m = Modes::default();
        for k in [&b"\x1b[A"[..], b"\x1b[1;5C", b"\x1bOP", b"\x1b[200~paste\x1b[201~", b"\x1b[13;2u", b"\x1b", b"\x03"] {
            assert_eq!(m.filter(k), k, "{k:?}");
        }
    }

    #[test]
    fn reports_pass_once_the_box_turns_the_mode_on_and_stop_when_it_turns_it_off() {
        let mut m = Modes::default();
        m.observe(b"hello\x1b[?1004h\x1b[?1000;1006h");
        assert!(m.mouse() && m.focus());
        assert_eq!(m.filter(SHOT), SHOT);
        m.observe(b"\x1b[?1000l\x1b[?1006l");
        assert!(!m.mouse() && m.focus());
        assert_eq!(m.filter(SHOT), b"\x1b[O\x1b[I");
    }

    #[test]
    fn a_mode_change_split_across_chunks_counts() {
        let mut m = Modes::default();
        m.observe(b"text\x1b[?10");
        m.observe(b"03h more");
        assert!(m.mouse());
        let mut m = Modes::default();
        m.observe(b"x\x1b");
        m.observe(b"[?1004h");
        assert!(m.focus());
    }

    #[test]
    fn x10_and_urxvt_mouse_are_recognised() {
        let m = Modes::default();
        assert_eq!(m.filter(b"a\x1b[M !!b"), b"ab");
        assert_eq!(m.filter(b"a\x1b[32;10;5Mb"), b"ab");
    }
}
