//! The terminal modes the box's program set, so this window's terminal
//! matches them after a reconnect and the input reports it never asked for
//! never reach it.
//!
//! A local terminal in mouse-tracking mode sends `ESC[<35;23;27M` on every
//! mouse move. A program that is not reading the mouse (a shell after the
//! TUI that turned tracking on was gone, a prompt) eats the `ESC[<` and
//! types `35;23;27M` (prod 2026-10-30: a wall of `35;81;6M35;81;7M…` after
//! a reconnect: the reports of the whole outage, held and delivered at once).
//!
//! [`Modes::observe`] follows the output stream: mouse tracking and its
//! encoding, focus events, bracketed paste, the alternate screen, the
//! cursor, cursor keys and keypad, the kitty keyboard flags,
//! modifyOtherKeys and theme reports. [`State::to`] is the bytes that move a
//! terminal from one state to another (a reconnect puts the window back in
//! the program's modes, an outage turns its reports off), and [`Filter`]
//! drops the reports whose mode is off, a report split across two reads
//! included.

/// One terminal's input-relevant modes. Default: a terminal after reset.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct State {
    /// Mouse tracking: the last of 9, 1000, 1001, 1002, 1003 set (0: off).
    /// Any reset turns it off, as xterm and its descendants do.
    pub mouse: u32,
    /// The mouse encoding: 1005, 1006, 1015, 1016 (0: X10).
    pub encoding: u32,
    /// Focus in/out reports (1004).
    pub focus: bool,
    /// Bracketed paste (2004).
    pub paste: bool,
    /// The alternate screen the program took: 47, 1047 or 1049 (0: main).
    pub alt: u32,
    /// The cursor is shown (25).
    pub cursor: bool,
    /// Application cursor keys (DECCKM, ?1).
    pub app_cursor: bool,
    /// Application keypad (`ESC =`; `ESC >` is numeric).
    pub keypad: bool,
    /// Theme change reports (2031: `ESC[?997;1n`).
    pub theme: bool,
    /// The kitty keyboard protocol's flags now (0: off).
    pub kitty: u32,
    /// xterm modifyOtherKeys level (`CSI > 4 ; n m`).
    pub other_keys: u32,
}

impl Default for State {
    fn default() -> State {
        State { mouse: 0, encoding: 0, focus: false, paste: false, alt: 0, cursor: true, app_cursor: false, keypad: false, theme: false, kitty: 0, other_keys: 0 }
    }
}

const TRACKING: &[u32] = &[9, 1000, 1001, 1002, 1003];
const ENCODINGS: &[u32] = &[1005, 1006, 1015, 1016];
const ALT: &[u32] = &[47, 1047, 1049];

impl State {
    /// This state with every input report off (an outage: the terminal
    /// stops sending mouse, focus and theme reports nobody reads, and the
    /// mouse selects text again). The screen is not touched.
    pub fn quiet(&self) -> State {
        State { mouse: 0, encoding: 0, focus: false, theme: false, ..self.clone() }
    }

    /// A report or a key encoding the program asked for is on (mouse, focus,
    /// theme reports; kitty keys, modifyOtherKeys).
    pub fn reports(&self) -> bool {
        self.mouse != 0 || self.focus || self.theme
    }
    pub fn keys(&self) -> bool {
        self.kitty != 0 || self.other_keys != 0
    }

    /// This state with what only the program that set it can read turned
    /// off: `reports` (mouse, focus, theme) and/or `keys` (kitty,
    /// modifyOtherKeys). A shell reads neither.
    pub fn without(&self, reports: bool, keys: bool) -> State {
        let mut s = self.clone();
        if reports {
            (s.mouse, s.focus, s.theme) = (0, false, false);
        }
        if keys {
            (s.kitty, s.other_keys) = (0, 0);
        }
        s
    }

    /// The bytes that take a terminal in this state to `to`: only what
    /// differs, resets before sets. Never moves the cursor or clears the
    /// screen, except entering or leaving the alternate screen the program
    /// itself entered or left.
    pub fn to(&self, to: &State) -> Vec<u8> {
        let mut v = String::new();
        let mut dec = |n: u32, on: bool| v.push_str(&format!("\x1b[?{n}{}", if on { 'h' } else { 'l' }));
        if self.alt != to.alt {
            if self.alt != 0 {
                dec(self.alt, false);
            }
            if to.alt != 0 {
                dec(to.alt, true);
            }
        }
        if self.mouse != to.mouse {
            if to.mouse == 0 {
                dec(self.mouse, false);
            } else {
                dec(to.mouse, true);
            }
        }
        if self.encoding != to.encoding {
            if to.encoding == 0 {
                dec(self.encoding, false);
            } else {
                dec(to.encoding, true);
            }
        }
        for (a, b, n) in [(self.focus, to.focus, 1004), (self.paste, to.paste, 2004), (self.cursor, to.cursor, 25), (self.app_cursor, to.app_cursor, 1), (self.theme, to.theme, 2031)] {
            if a != b {
                dec(n, b);
            }
        }
        if self.keypad != to.keypad {
            v.push_str(if to.keypad { "\x1b=" } else { "\x1b>" });
        }
        if self.kitty != to.kitty {
            v.push_str(&format!("\x1b[={};1u", to.kitty));
        }
        if self.other_keys != to.other_keys {
            v.push_str(&if to.other_keys == 0 { "\x1b[>4m".to_string() } else { format!("\x1b[>4;{}m", to.other_keys) });
        }
        v.into_bytes()
    }

    /// The state as a short token for the session marker (only what is not
    /// the default): `m1003,e1006,f,p,a1049,h,c,k,y,u1,o2`.
    pub fn encode(&self) -> String {
        let d = State::default();
        let mut v: Vec<String> = Vec::new();
        if self.mouse != 0 {
            v.push(format!("m{}", self.mouse));
        }
        if self.encoding != 0 {
            v.push(format!("e{}", self.encoding));
        }
        if self.alt != 0 {
            v.push(format!("a{}", self.alt));
        }
        for (on, k) in [(self.focus, "f"), (self.paste, "p"), (!self.cursor, "h"), (self.app_cursor, "c"), (self.keypad, "k"), (self.theme, "y")] {
            if on {
                v.push(k.into());
            }
        }
        if self.kitty != d.kitty {
            v.push(format!("u{}", self.kitty));
        }
        if self.other_keys != d.other_keys {
            v.push(format!("o{}", self.other_keys));
        }
        if v.is_empty() {
            "-".into()
        } else {
            v.join(",")
        }
    }

    /// [`State::encode`]'s token; None when it is not one.
    pub fn decode(s: &str) -> Option<State> {
        let mut st = State::default();
        if s == "-" {
            return Some(st);
        }
        for f in s.split(',') {
            let (k, n) = f.split_at(f.chars().next()?.len_utf8());
            let num = || n.parse::<u32>().ok();
            match k {
                "m" => st.mouse = num().filter(|n| TRACKING.contains(n))?,
                "e" => st.encoding = num().filter(|n| ENCODINGS.contains(n))?,
                "a" => st.alt = num().filter(|n| ALT.contains(n))?,
                "u" => st.kitty = num().filter(|n| *n < 32)?,
                "o" => st.other_keys = num().filter(|n| *n <= 3)?,
                "f" if n.is_empty() => st.focus = true,
                "p" if n.is_empty() => st.paste = true,
                "h" if n.is_empty() => st.cursor = false,
                "c" if n.is_empty() => st.app_cursor = true,
                "k" if n.is_empty() => st.keypad = true,
                "y" if n.is_empty() => st.theme = true,
                _ => return None,
            }
        }
        Some(st)
    }
}

/// A sequence longer than this is not one we track (it is let go).
const SEQ_MAX: usize = 64;

/// Follows a terminal output stream: the [`State`] it leaves the terminal in.
#[derive(Clone, Debug, Default)]
pub struct Modes {
    pub state: State,
    /// Kitty keyboard flags pushed before the current ones.
    kitty_stack: Vec<u32>,
    /// The end of the previous chunk: a sequence split across two.
    carry: Vec<u8>,
}

impl Modes {
    pub fn new(state: State) -> Modes {
        Modes { state, ..Modes::default() }
    }

    #[cfg(test)]
    pub fn mouse(&self) -> bool {
        self.state.mouse != 0
    }
    #[cfg(test)]
    pub fn focus(&self) -> bool {
        self.state.focus
    }

    /// The bytes seen so far end inside an escape sequence.
    pub fn mid_sequence(&self) -> bool {
        !self.carry.is_empty()
    }

    /// Bytes the box sent to the terminal.
    pub fn observe(&mut self, out: &[u8]) {
        let mut buf = std::mem::take(&mut self.carry);
        buf.extend_from_slice(out);
        let mut i = 0;
        while i < buf.len() {
            if buf[i] != 0x1b {
                i += 1;
                continue;
            }
            match seq(&buf[i..]) {
                Seq::Incomplete => {
                    if buf.len() - i <= SEQ_MAX {
                        self.carry = buf[i..].to_vec();
                    }
                    return;
                }
                Seq::Csi { len, prefix, params, inter, fin } => {
                    self.csi(prefix, params, inter, fin);
                    i += len;
                }
                Seq::Esc(b) => {
                    match b {
                        b'=' => self.state.keypad = true,
                        b'>' => self.state.keypad = false,
                        // RIS: everything back to the default.
                        b'c' => {
                            self.state = State::default();
                            self.kitty_stack.clear();
                        }
                        _ => {}
                    }
                    i += 2;
                }
                Seq::Other(n) => i += n,
            }
        }
    }

    fn csi(&mut self, prefix: u8, params: &[u8], inter: &[u8], fin: u8) {
        let nums: Vec<u32> = params.split(|b| *b == b';').map(|p| std::str::from_utf8(p).ok().and_then(|s| s.parse().ok()).unwrap_or(0)).collect();
        let st = &mut self.state;
        match (prefix, inter, fin) {
            (b'?', b"", b'h' | b'l') => {
                let on = fin == b'h';
                for &n in &nums {
                    match n {
                        _ if TRACKING.contains(&n) => st.mouse = if on { n } else { 0 },
                        _ if ENCODINGS.contains(&n) => st.encoding = if on { n } else { 0 },
                        _ if ALT.contains(&n) => st.alt = if on { n } else { 0 },
                        1004 => st.focus = on,
                        2004 => st.paste = on,
                        25 => st.cursor = on,
                        1 => st.app_cursor = on,
                        2031 => st.theme = on,
                        _ => {}
                    }
                }
            }
            // Kitty keyboard: push, pop, set.
            (b'>', b"", b'u') => {
                if self.kitty_stack.len() < 16 {
                    self.kitty_stack.push(st.kitty);
                }
                st.kitty = nums.first().copied().unwrap_or(0);
            }
            (b'<', b"", b'u') => {
                for _ in 0..nums.first().copied().unwrap_or(1).max(1) {
                    st.kitty = self.kitty_stack.pop().unwrap_or(0);
                }
            }
            (b'=', b"", b'u') => {
                let f = nums.first().copied().unwrap_or(0);
                st.kitty = match nums.get(1).copied().unwrap_or(1) {
                    2 => st.kitty | f,
                    3 => st.kitty & !f,
                    _ => f,
                };
            }
            // modifyOtherKeys: `CSI > 4 ; n m`, `CSI > 4 m` (reset), `CSI > 4 n` (disable).
            (b'>', b"", b'm') if nums.first() == Some(&4) => st.other_keys = nums.get(1).copied().unwrap_or(0),
            (b'>', b"", b'n') if nums.first() == Some(&4) => st.other_keys = 0,
            // DECSTR (soft reset).
            (0, b"!", b'p') => {
                st.cursor = true;
                st.app_cursor = false;
                st.keypad = false;
            }
            _ => {}
        }
    }
}

/// The output of a box whose holder cannot vouch for the program's modes,
/// without what would make this terminal report: every mouse tracking mode
/// and encoding, focus and theme reports, turned on in a `CSI ? … h` (the
/// other modes of the same sequence stay). Nothing of PTXP's can then turn
/// reporting on for a program that may be gone.
#[derive(Debug, Default)]
pub struct ReportStrip {
    carry: Vec<u8>,
}

/// A mode that makes the terminal send reports.
fn reporting(n: u32) -> bool {
    TRACKING.contains(&n) || ENCODINGS.contains(&n) || n == 1004 || n == 2031
}

impl ReportStrip {
    pub fn strip(&mut self, out: &[u8]) -> Vec<u8> {
        let mut buf = std::mem::take(&mut self.carry);
        buf.extend_from_slice(out);
        let mut v = Vec::with_capacity(buf.len());
        let mut i = 0;
        while i < buf.len() {
            if buf[i] != 0x1b {
                v.push(buf[i]);
                i += 1;
                continue;
            }
            match seq(&buf[i..]) {
                Seq::Incomplete => {
                    if buf.len() - i <= SEQ_MAX {
                        self.carry = buf[i..].to_vec();
                    } else {
                        v.extend_from_slice(&buf[i..]);
                    }
                    return v;
                }
                Seq::Csi { len, prefix: b'?', params, inter: b"", fin: b'h' } => {
                    let keep: Vec<&[u8]> = params.split(|b| *b == b';').filter(|p| !std::str::from_utf8(p).ok().and_then(|s| s.parse::<u32>().ok()).is_some_and(reporting)).collect();
                    if !keep.is_empty() {
                        v.extend_from_slice(b"\x1b[?");
                        v.extend_from_slice(&keep.join(&b';'));
                        v.push(b'h');
                    }
                    i += len;
                }
                Seq::Csi { len, .. } | Seq::Other(len) => {
                    v.extend_from_slice(&buf[i..i + len]);
                    i += len;
                }
                Seq::Esc(_) => {
                    v.extend_from_slice(&buf[i..i + 2]);
                    i += 2;
                }
            }
        }
        v
    }
}

/// One escape sequence at the start of a buffer.
#[derive(Debug, PartialEq)]
enum Seq<'a> {
    /// The buffer ends inside it.
    Incomplete,
    Csi { len: usize, prefix: u8, params: &'a [u8], inter: &'a [u8], fin: u8 },
    /// `ESC x`, two bytes.
    Esc(u8),
    /// Something else this long (OSC, DCS, a stray ESC): skipped.
    Other(usize),
}

/// The sequence at `s[0] == ESC`. OSC/DCS/APC/PM/SOS strings are skipped
/// whole (a mode change inside one is text, not a mode change).
fn seq(s: &[u8]) -> Seq<'_> {
    let Some(&b) = s.get(1) else { return Seq::Incomplete };
    match b {
        b'[' => {
            let mut j = 2;
            let prefix = match s.get(j) {
                None => return Seq::Incomplete,
                Some(p @ (b'?' | b'>' | b'<' | b'=')) => {
                    j += 1;
                    *p
                }
                Some(_) => 0,
            };
            let ps = j;
            while j < s.len() && (s[j].is_ascii_digit() || s[j] == b';' || s[j] == b':') {
                j += 1;
            }
            let pe = j;
            while j < s.len() && (0x20..=0x2f).contains(&s[j]) {
                j += 1;
            }
            match s.get(j) {
                None => Seq::Incomplete,
                Some(&f) if (0x40..=0x7e).contains(&f) => Seq::Csi { len: j + 1, prefix, params: &s[ps..pe], inter: &s[pe..j], fin: f },
                // Not a CSI we understand: skip the introducer only.
                Some(_) => Seq::Other(2),
            }
        }
        b']' | b'P' | b'_' | b'^' | b'X' => match string_end(s) {
            Some(n) => Seq::Other(n),
            None if s.len() > 4096 => Seq::Other(2),
            None => Seq::Incomplete,
        },
        0x1b => Seq::Other(1),
        b if (0x20..=0x2f).contains(&b) => match s.get(2) {
            // ESC + intermediate + final (charset designations, `ESC ( B`).
            None => Seq::Incomplete,
            Some(_) => Seq::Other(3),
        },
        b => Seq::Esc(b),
    }
}

/// The length of an OSC/DCS-style string at `s` through its terminator (BEL or ST).
fn string_end(s: &[u8]) -> Option<usize> {
    let mut j = 2;
    while j < s.len() {
        match s[j] {
            0x07 => return Some(j + 1),
            0x1b if s.get(j + 1) == Some(&b'\\') => return Some(j + 2),
            0x1b if j + 1 == s.len() => return None,
            0x1b => return Some(j),
            _ => j += 1,
        }
    }
    None
}

/// Keystrokes from this terminal, without the reports the box did not ask
/// for. Stateful: a report cut across two reads is put back together (the
/// tail waits for the next read, or [`Filter::flush`] after [`Filter::WAIT`]).
#[derive(Debug, Default)]
pub struct Filter {
    carry: Vec<u8>,
}

impl Filter {
    /// How long the start of a possible report waits for its end (a lone
    /// Escape key waits this long, once).
    pub const WAIT: std::time::Duration = std::time::Duration::from_millis(15);

    /// The keystrokes of `input` the box may have under `st`.
    pub fn keys(&mut self, st: &State, input: &[u8]) -> Vec<u8> {
        let mut buf = std::mem::take(&mut self.carry);
        buf.extend_from_slice(input);
        let mut out = Vec::with_capacity(buf.len());
        let mut i = 0;
        while i < buf.len() {
            if buf[i] == 0x1b {
                match report(&buf[i..]) {
                    Report::Partial => {
                        self.carry = buf[i..].to_vec();
                        break;
                    }
                    Report::Is(n, kind) => {
                        if kind.asked(st) {
                            out.extend_from_slice(&buf[i..i + n]);
                        }
                        i += n;
                        continue;
                    }
                    Report::Not => {}
                }
            }
            out.push(buf[i]);
            i += 1;
        }
        out
    }

    /// Something waits for the rest of a report.
    pub fn waiting(&self) -> bool {
        !self.carry.is_empty()
    }

    /// The rest never came: what waited goes as it is (an Escape key), or
    /// nowhere when it is the start of a report the box did not ask for.
    pub fn flush(&mut self, st: &State) -> Vec<u8> {
        let c = std::mem::take(&mut self.carry);
        let looks_like_report = c.len() > 2 && matches!(c.get(2), Some(b'<' | b'M'));
        if looks_like_report && st.mouse == 0 {
            return Vec::new();
        }
        c
    }

    /// Drop whatever waits (the connection is gone).
    pub fn clear(&mut self) {
        self.carry.clear();
    }
}

#[derive(Debug, PartialEq, Clone, Copy)]
enum Kind {
    Mouse,
    Focus,
    Theme,
}

impl Kind {
    fn asked(self, st: &State) -> bool {
        match self {
            Kind::Mouse => st.mouse != 0,
            Kind::Focus => st.focus,
            Kind::Theme => st.theme,
        }
    }
}

#[derive(Debug, PartialEq)]
enum Report {
    /// A whole report this long.
    Is(usize, Kind),
    /// The buffer ends where a report could still be going on.
    Partial,
    /// Not a report.
    Not,
}

/// The report at `s[0] == ESC`: SGR `ESC[<b;x;yM|m`, X10 `ESC[M` + 3 bytes,
/// urxvt `ESC[b;x;yM`, focus `ESC[I`/`ESC[O`, theme `ESC[?997;Nn`.
fn report(s: &[u8]) -> Report {
    let Some(&b1) = s.get(1) else { return Report::Partial };
    if b1 != b'[' {
        return Report::Not;
    }
    let Some(&b2) = s.get(2) else { return Report::Partial };
    match b2 {
        b'I' | b'O' => Report::Is(3, Kind::Focus),
        b'M' => {
            if s.len() >= 6 {
                Report::Is(6, Kind::Mouse)
            } else {
                Report::Partial
            }
        }
        b'<' => numbers(s, 3, 2, b"Mm", Kind::Mouse),
        b'0'..=b'9' => numbers(s, 2, 2, b"M", Kind::Mouse),
        b'?' => {
            // `ESC[?997;1n`: only that one; other `ESC[?…` input is a key.
            const THEME: &[u8] = b"\x1b[?997;";
            let n = s.len().min(THEME.len());
            if s[..n] != THEME[..n] {
                return Report::Not;
            }
            if s.len() < THEME.len() {
                return Report::Partial;
            }
            numbers(s, THEME.len(), 0, b"n", Kind::Theme)
        }
        _ => Report::Not,
    }
}

/// Digits and `;` from `at`, exactly `fields` semicolons, then one of `fin`.
fn numbers(s: &[u8], at: usize, fields: usize, fin: &[u8], kind: Kind) -> Report {
    let mut j = at;
    let mut seen = 0;
    while j < s.len() {
        match s[j] {
            b'0'..=b'9' => {}
            b';' => seen += 1,
            f if fin.contains(&f) && seen == fields && j > at => return Report::Is(j + 1, kind),
            _ => return Report::Not,
        }
        if seen > fields || j - at > 24 {
            return Report::Not;
        }
        j += 1;
    }
    Report::Partial
}

/// Strips what a replayed stream asks the terminal (cursor position,
/// device attributes, colours, the clipboard, mode reports): the program
/// asked once, long ago, and a terminal answering the replay would type the
/// answers into whatever runs now (`ESC[12;1R`, `rgb:1e1e/…`). Streaming:
/// a sequence cut across two chunks is decided when it is whole.
#[derive(Debug, Default)]
pub struct Queries {
    carry: Vec<u8>,
}

impl Queries {
    /// `data` without its queries (a cut tail waits for the next chunk).
    pub fn strip(&mut self, data: &[u8]) -> Vec<u8> {
        let mut buf = std::mem::take(&mut self.carry);
        buf.extend_from_slice(data);
        let mut out = Vec::with_capacity(buf.len());
        let mut i = 0;
        while i < buf.len() {
            if buf[i] != 0x1b {
                out.push(buf[i]);
                i += 1;
                continue;
            }
            match seq(&buf[i..]) {
                Seq::Incomplete if buf.len() - i <= 4096 => {
                    self.carry = buf[i..].to_vec();
                    break;
                }
                Seq::Incomplete => {
                    out.extend_from_slice(&buf[i..]);
                    break;
                }
                Seq::Csi { len, prefix, params, inter, fin } => {
                    if !is_csi_query(prefix, params, inter, fin) {
                        out.extend_from_slice(&buf[i..i + len]);
                    }
                    i += len;
                }
                Seq::Other(n) => {
                    let s = &buf[i..i + n];
                    if !is_string_query(s) {
                        out.extend_from_slice(s);
                    }
                    i += n;
                }
                Seq::Esc(_) => {
                    out.extend_from_slice(&buf[i..i + 2]);
                    i += 2;
                }
            }
        }
        out
    }

    /// The end of the replay: whatever waits is passed on as it is.
    pub fn finish(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.carry)
    }
}

fn is_csi_query(prefix: u8, params: &[u8], inter: &[u8], fin: u8) -> bool {
    let first: u32 = params.split(|b| *b == b';').next().and_then(|p| std::str::from_utf8(p).ok()).and_then(|p| p.parse().ok()).unwrap_or(0);
    match (prefix, inter, fin) {
        // DSR: status, cursor position, and the `?` variants (theme 996, …).
        (0 | b'?', b"", b'n') => true,
        // Primary, secondary, tertiary device attributes.
        (0 | b'>' | b'=', b"", b'c') => first == 0,
        // DECRQM.
        (0 | b'?', b"$", b'p') => true,
        // XTVERSION.
        (b'>', b"", b'q') => first == 0,
        // The kitty keyboard flags.
        (b'?', b"", b'u') => true,
        // Window reports (size, position, title); never 22/23, the title stack.
        (0, b"", b't') => matches!(first, 11 | 13 | 14 | 15 | 16 | 18 | 19 | 20 | 21),
        // DECREQTPARM.
        (0, b"", b'x') => first <= 1,
        _ => false,
    }
}

/// OSC with a `?` argument (colours, palette, the clipboard), DCS
/// `$q`/`+q` (setting and termcap requests).
fn is_string_query(s: &[u8]) -> bool {
    match s.get(1) {
        Some(b']') => {
            let body = &s[2..];
            let end = body.iter().position(|b| *b == 0x07 || *b == 0x1b).unwrap_or(body.len());
            body[..end].split(|b| *b == b';').skip(1).any(|f| f == b"?")
        }
        Some(b'P') => s.get(2..4).is_some_and(|p| p == b"$q" || p == b"+q"),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn untrusted_output_never_turns_reporting_on() {
        let mut r = ReportStrip::default();
        assert_eq!(r.strip(b"a\x1b[?1049;1003;1006hb\x1b[?1004h\x1b[?2004hc"), b"a\x1b[?1049hb\x1b[?2004hc");
        // Cut across chunks.
        assert_eq!(r.strip(b"x\x1b[?100"), b"x");
        assert_eq!(r.strip(b"3hy\x1b[?1003l"), b"y\x1b[?1003l");
        // Everything else passes untouched.
        let plain = b"\x1b[31mred\x1b[0m \x1b]0;title\x07 \x1b[?25l\x1b[?1h\x1b=";
        assert_eq!(r.strip(plain), plain.to_vec());
    }

    const SHOT: &[u8] = b"\x1b[O\x1b[I\x1b[<35;23;27M\x1b[<35;22;28M\x1b[<0;19;41m";

    fn keys(st: &State, input: &[u8]) -> Vec<u8> {
        Filter::default().keys(st, input)
    }

    #[test]
    fn reports_the_box_did_not_ask_for_are_dropped() {
        let st = State::default();
        assert_eq!(keys(&st, SHOT), b"");
        assert_eq!(keys(&st, b"ls\x1b[<35;1;1Mx\r"), b"lsx\r");
        assert_eq!(keys(&st, b"\x1b[?997;1n"), b"", "a theme report nobody asked for");
    }

    #[test]
    fn keys_pass_untouched() {
        let st = State::default();
        for k in [&b"\x1b[A"[..], b"\x1b[1;5C", b"\x1bOP", b"\x1b[200~paste\x1b[201~", b"\x1b[13;2u", b"\x03", b"\x1b[?1;2c"] {
            assert_eq!(keys(&st, k), k, "{k:?}");
        }
    }

    #[test]
    fn reports_pass_once_the_box_turns_the_mode_on_and_stop_when_it_turns_it_off() {
        let mut m = Modes::default();
        m.observe(b"hello\x1b[?1004h\x1b[?1000;1006h");
        assert!(m.mouse() && m.focus());
        assert_eq!(keys(&m.state, SHOT), SHOT);
        m.observe(b"\x1b[?1000l\x1b[?1006l");
        assert!(!m.mouse() && m.focus());
        assert_eq!(keys(&m.state, SHOT), b"\x1b[O\x1b[I");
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
        let st = State::default();
        assert_eq!(keys(&st, b"a\x1b[M !!b"), b"ab");
        assert_eq!(keys(&st, b"a\x1b[32;10;5Mb"), b"ab");
    }

    /// The incident's text: SGR reports cut at read boundaries must never
    /// reach a shell in pieces.
    #[test]
    fn a_report_cut_across_two_reads_is_dropped_whole() {
        let st = State::default();
        let mut f = Filter::default();
        assert_eq!(f.keys(&st, b"ab\x1b[<35;81;"), b"ab");
        assert!(f.waiting());
        assert_eq!(f.keys(&st, b"6M\x1b[<35;8"), b"");
        assert_eq!(f.keys(&st, b"1;7Mc"), b"c");
        // Cut right after ESC, and right after `ESC[`.
        assert_eq!(f.keys(&st, b"\x1b"), b"");
        assert_eq!(f.keys(&st, b"[<0;1;2M"), b"");
        assert_eq!(f.keys(&st, b"\x1b["), b"");
        assert_eq!(f.keys(&st, b"<0;1;2m"), b"");
        // Asked for: passed whole, in order.
        let on = State { mouse: 1003, encoding: 1006, ..State::default() };
        assert_eq!(f.keys(&on, b"x\x1b[<35;8"), b"x");
        assert_eq!(f.keys(&on, b"1;6M"), b"\x1b[<35;81;6M");
    }

    #[test]
    fn a_lone_escape_goes_after_the_wait() {
        let st = State::default();
        let mut f = Filter::default();
        assert_eq!(f.keys(&st, b"\x1b"), b"");
        assert!(f.waiting());
        assert_eq!(f.flush(&st), b"\x1b");
        assert!(!f.waiting());
        // The start of a mouse report the box did not ask for goes nowhere.
        assert_eq!(f.keys(&st, b"\x1b[<35;1"), b"");
        assert_eq!(f.flush(&st), b"");
        // Alt-x and keys are whole in one read: never held.
        assert_eq!(f.keys(&st, b"\x1bx"), b"\x1bx");
        assert!(!f.waiting());
    }

    #[test]
    fn every_mode_is_tracked() {
        let mut m = Modes::default();
        m.observe(b"\x1b[?1049h\x1b[?1003h\x1b[?1006h\x1b[?1004h\x1b[?2004h\x1b[?25l\x1b[?1h\x1b=\x1b[>1u\x1b[>4;2m\x1b[?2031h");
        let want = State { mouse: 1003, encoding: 1006, focus: true, paste: true, alt: 1049, cursor: false, app_cursor: true, keypad: true, theme: true, kitty: 1, other_keys: 2 };
        assert_eq!(m.state, want);
        // The kitty stack: push, set, pop.
        m.observe(b"\x1b[>3u\x1b[=4;2u");
        assert_eq!(m.state.kitty, 7);
        m.observe(b"\x1b[<u");
        assert_eq!(m.state.kitty, 1);
        // Any tracking reset turns the mouse off; the last set wins.
        m.observe(b"\x1b[?1000h");
        assert_eq!(m.state.mouse, 1000);
        m.observe(b"\x1b[?1003l");
        assert_eq!(m.state.mouse, 0);
        // RIS: all default.
        m.observe(b"\x1bc");
        assert_eq!(m.state, State::default());
    }

    #[test]
    fn mode_changes_inside_strings_are_text() {
        let mut m = Modes::default();
        m.observe(b"\x1b]8;;https://x/\x1b[?1000h\x07link\x1b]8;;\x07");
        // The OSC ended at the stray ESC: the sequence after it is real.
        assert!(m.mouse());
        let mut m = Modes::default();
        m.observe(b"\x1b]0;title ?1000h\x07\x1bP+q544e\x1b\\");
        assert_eq!(m.state, State::default());
    }

    #[test]
    fn a_state_round_trips_its_token() {
        for st in [
            State::default(),
            State { mouse: 1003, encoding: 1006, focus: true, paste: true, alt: 1049, cursor: false, app_cursor: true, keypad: true, theme: true, kitty: 5, other_keys: 2 },
            State { mouse: 1000, ..State::default() },
        ] {
            let t = st.encode();
            assert!(!t.contains(';') && !t.contains('\x1b') && !t.is_empty(), "{t}");
            assert_eq!(State::decode(&t), Some(st), "{t}");
        }
        assert_eq!(State::decode("m7"), None, "not a tracking mode");
        assert_eq!(State::decode("zz"), None);
    }

    /// Applying `a.to(b)` to a terminal in `a` leaves it in `b`.
    #[test]
    fn to_moves_a_terminal_between_any_two_states() {
        let tui = State { mouse: 1003, encoding: 1006, focus: true, paste: true, alt: 1049, cursor: false, app_cursor: true, keypad: true, theme: true, kitty: 1, other_keys: 2 };
        let shell = State { paste: true, ..State::default() };
        for (a, b) in [(State::default(), tui.clone()), (tui.clone(), State::default()), (tui.clone(), tui.quiet()), (tui.quiet(), tui.clone()), (shell.clone(), tui.clone()), (tui.clone(), shell.clone())] {
            let mut m = Modes::new(a.clone());
            m.observe(&a.to(&b));
            assert_eq!(m.state, b, "{a:?} -> {b:?}");
        }
        assert!(tui.to(&tui).is_empty(), "nothing to do");
        let q = tui.to(&tui.quiet());
        assert!(!q.windows(4).any(|w| w == b"1049"), "quiet keeps the screen: {q:?}");
    }

    #[test]
    fn replayed_queries_are_stripped_and_the_rest_kept() {
        let mut q = Queries::default();
        let replay = b"a\x1b[6nb\x1b[cc\x1b[>0cd\x1b]11;?\x07e\x1b[?2026$pf\x1b[?ug\x1b[18th\x1b[22;0ti\x1bP+q544e\x1b\\j\x1b]52;c;?\x1b\\k\x1b[?996nl";
        assert_eq!(q.strip(replay), b"abcdefgh\x1b[22;0tijkl");
        // Kept: colours, cursor moves, titles, modes, hyperlinks.
        let keep = b"\x1b[31mx\x1b[2;3H\x1b]0;t\x07\x1b[?1049h\x1b]8;;u\x07l\x1b]8;;\x07\x1b[2 q";
        assert_eq!(q.strip(keep), keep);
        // Cut in the middle of a query: decided once whole.
        assert_eq!(q.strip(b"x\x1b[6"), b"x");
        assert_eq!(q.strip(b"ny"), b"y");
        assert_eq!(q.strip(b"z\x1b]11;"), b"z");
        assert_eq!(q.strip(b"?\x07w"), b"w");
        assert_eq!(q.strip(b"\x1b[3"), b"");
        assert_eq!(q.finish(), b"\x1b[3");
    }
}
