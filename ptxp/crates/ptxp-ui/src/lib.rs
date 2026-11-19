//! The visual language of ptxp. DESIGN.md "UI design system" is the spec.
//!
//! Everything a person reads goes to stderr; stdout carries data (tables of
//! results, `-o json`). One renderer owns the terminal while it runs
//! ([`Screen`]): the animated brand field, a title, finished steps and the
//! active tasks, redrawing only the rows that changed. Off a terminal, under
//! `NO_COLOR` or `TERM=dumb`, the same calls print plain lines: no color, no
//! animation, no carriage returns, ASCII glyphs.
//!
//! No heavy init: nothing here runs before the first call, and [`caps`] is a
//! few `isatty`/env reads.

use std::fmt;
use std::io;
use std::sync::OnceLock;
use std::time::Duration;

pub mod brand;
mod demo;
pub mod guard;
pub mod prompt;
mod screen;
mod step;
mod table;
mod term;

pub use demo::{demo, gallery};
pub use screen::{eprintln_above, eprintln_whole, spinner, Screen, ScreenOpts, Task};
pub use step::{bar, error, error_line, header, note, note_line, warn, warn_line, Lines, Quiet, Sink, Status, Step};
pub use table::{Align, Table};

// ── capabilities ─────────────────────────────────────────────────────────────

/// What stderr can show, detected once per process.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Caps {
    /// stderr is a terminal.
    pub tty: bool,
    /// stdin is a terminal (prompts are possible).
    pub stdin_tty: bool,
    /// `tty`, no `NO_COLOR`, `TERM` is not `dumb`.
    pub color: bool,
    /// `COLORTERM` is `truecolor` or `24bit`; otherwise the 256-color fallback.
    pub truecolor: bool,
    /// Box-drawing and braille glyphs (a UTF-8 locale, or macOS).
    pub unicode: bool,
    /// `color`, not `CI`, no `PTXP_NO_ANIM`: spinners spin and the field moves.
    pub animate: bool,
    /// Columns of the terminal on stderr (80 when unknown).
    pub width: u16,
}

impl Caps {
    /// Reads the environment and the terminal. Pure apart from `isatty` and `ioctl(TIOCGWINSZ)`.
    pub fn detect() -> Caps {
        Caps::from_env(&|k| std::env::var(k).ok(), term::isatty(2), term::isatty(0), term::size(2).map(|s| s.0))
    }

    /// [`Caps::detect`] over an explicit environment (tests).
    pub fn from_env(get: &dyn Fn(&str) -> Option<String>, tty: bool, stdin_tty: bool, cols: Option<u16>) -> Caps {
        let set = |k: &str| get(k).is_some_and(|v| !v.is_empty());
        let on = |k: &str| get(k).is_some_and(|v| !v.is_empty() && v != "0" && !v.eq_ignore_ascii_case("false"));
        let term = get("TERM").unwrap_or_default();
        let dumb = term == "dumb";
        // no-color.org: present and not empty. FORCE_COLOR lets a recorder
        // (vhs, asciinema over a pipe) keep color without a terminal.
        let color = !dumb && !set("NO_COLOR") && (tty || on("FORCE_COLOR"));
        let unicode = (tty || color) && !dumb && unicode_locale(get, &term);
        let program = get("TERM_PROGRAM").unwrap_or_default();
        let colorterm = get("COLORTERM").unwrap_or_default().to_ascii_lowercase();
        let truecolor = color
            && (colorterm == "truecolor"
                || colorterm == "24bit"
                || term.contains("direct")
                || term.contains("truecolor")
                || term == "xterm-kitty"
                || term == "xterm-ghostty"
                || set("KITTY_WINDOW_ID")
                || matches!(program.as_str(), "iTerm.app" | "WezTerm" | "ghostty" | "vscode" | "Hyper" | "zed"));
        let animate = tty && color && !on("CI") && !set("PTXP_NO_ANIM");
        let width = cols
            .filter(|w| *w > 0)
            .or_else(|| get("COLUMNS").and_then(|c| c.trim().parse().ok()).filter(|w: &u16| *w > 0))
            .unwrap_or(80);
        Caps { tty, stdin_tty, color, truecolor, unicode, animate, width }
    }

    /// Pipes, `NO_COLOR`, `TERM=dumb`: lines only.
    pub const fn plain() -> Caps {
        Caps { tty: false, stdin_tty: false, color: false, truecolor: false, unicode: false, animate: false, width: 80 }
    }

    /// A full-featured terminal of `width` columns (tests, screenshots).
    pub const fn rich(width: u16) -> Caps {
        Caps { tty: true, stdin_tty: true, color: true, truecolor: true, unicode: true, animate: true, width }
    }

    /// Lines are rewritten in place (spinners, the field, bars).
    pub const fn live(&self) -> bool {
        self.tty && self.animate
    }

    /// These caps at `width` columns.
    pub const fn at_width(mut self, width: u16) -> Caps {
        self.width = width;
        self
    }
}

/// UTF-8 locale (LC_ALL, then LC_CTYPE, then LANG). No locale at all: a
/// modern terminal is assumed, except the Linux console.
fn unicode_locale(get: &dyn Fn(&str) -> Option<String>, term: &str) -> bool {
    for k in ["LC_ALL", "LC_CTYPE", "LANG"] {
        if let Some(v) = get(k).filter(|v| !v.is_empty()) {
            let v = v.to_ascii_lowercase();
            return v.contains("utf-8") || v.contains("utf8");
        }
    }
    cfg!(target_os = "macos") || term != "linux"
}

static CAPS: OnceLock<Caps> = OnceLock::new();

/// The process's capabilities ([`Caps::detect`] on first use).
pub fn caps() -> &'static Caps {
    CAPS.get_or_init(Caps::detect)
}

/// Overrides detection (`--plain`, `-o json`, tests). False when [`caps`] already ran.
pub fn set_caps(c: Caps) -> bool {
    CAPS.set(c).is_ok()
}

// ── palette ──────────────────────────────────────────────────────────────────

/// The palette: monochrome plus one accent. `Warn` and `Err` color only a
/// glyph (`!`, `✗`), never a sentence.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tone {
    /// The terminal's own foreground.
    Text,
    /// Bold foreground: names, the one thing on a line that matters.
    Strong,
    /// Secondary text: details, timings, hints. rgb(140,140,150).
    Dim,
    /// Structure: rules, the field's contours. rgb(82,82,91).
    Faint,
    /// The accent, ice blue rgb(110,190,255) (256-color 75): ✓, spinners, bars, the field's traces.
    Accent,
    /// rgb(245,180,80), glyph only.
    Warn,
    /// rgb(248,113,113), glyph only.
    Err,
}

/// `s` in `tone`, or as is without color. `format!("{}", paint(Tone::Dim, "x"))`.
pub fn paint<T: fmt::Display>(tone: Tone, s: T) -> Painted<T> {
    Painted { tone, inner: s }
}

pub struct Painted<T> {
    pub tone: Tone,
    pub inner: T,
}

impl<T: fmt::Display> fmt::Display for Painted<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let start = sgr(self.tone, caps());
        if start.is_empty() {
            write!(f, "{}", self.inner)
        } else {
            write!(f, "{start}{}{RESET}", self.inner)
        }
    }
}

/// The SGR sequence that starts `tone` under `caps` ("" without color).
pub fn sgr(tone: Tone, caps: &Caps) -> &'static str {
    if !caps.color {
        return "";
    }
    match (tone, caps.truecolor) {
        (Tone::Text, _) => "",
        (Tone::Strong, _) => "\x1b[1m",
        (Tone::Dim, true) => "\x1b[38;2;140;140;150m",
        (Tone::Dim, false) => "\x1b[38;5;245m",
        (Tone::Faint, true) => "\x1b[38;2;82;82;91m",
        (Tone::Faint, false) => "\x1b[38;5;239m",
        (Tone::Accent, true) => "\x1b[38;2;110;190;255m",
        (Tone::Accent, false) => "\x1b[38;5;75m",
        (Tone::Warn, true) => "\x1b[38;2;245;180;80m",
        (Tone::Warn, false) => "\x1b[38;5;215m",
        (Tone::Err, true) => "\x1b[38;2;248;113;113m",
        (Tone::Err, false) => "\x1b[38;5;203m",
    }
}

pub const RESET: &str = "\x1b[0m";

/// `s` in `tone` under explicit caps (components render for any caps, not
/// just the process's).
pub(crate) fn tint(tone: Tone, s: &str, caps: &Caps) -> String {
    let start = sgr(tone, caps);
    if start.is_empty() || s.is_empty() {
        s.to_string()
    } else {
        format!("{start}{s}{RESET}")
    }
}

/// Glyphs in Unicode or ASCII.
#[derive(Clone, Copy, Debug)]
pub struct Glyphs {
    pub ok: &'static str,
    pub fail: &'static str,
    pub warn: &'static str,
    pub skip: &'static str,
    pub on: &'static str,
    pub off: &'static str,
    pub arrow: &'static str,
    pub dot: &'static str,
    pub bar_full: &'static str,
    pub bar_empty: &'static str,
    pub spinner: &'static [&'static str],
}

#[rustfmt::skip]
pub const UNICODE: Glyphs = Glyphs {
    ok: "✓", fail: "✗", warn: "!", skip: "–", on: "●", off: "○", arrow: "→", dot: "·",
    bar_full: "█", bar_empty: "░",
    spinner: &["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
};

#[rustfmt::skip]
pub const ASCII: Glyphs = Glyphs {
    ok: "ok", fail: "x", warn: "!", skip: "-", on: "*", off: "o", arrow: "->", dot: ".",
    bar_full: "#", bar_empty: ".",
    spinner: &["-", "\\", "|", "/"],
};

pub fn glyphs() -> &'static Glyphs {
    glyphs_for(caps())
}

pub(crate) fn glyphs_for(caps: &Caps) -> &'static Glyphs {
    if caps.unicode {
        &UNICODE
    } else {
        &ASCII
    }
}

// ── formatting ───────────────────────────────────────────────────────────────

const UNITS: [&str; 6] = ["B", "KB", "MB", "GB", "TB", "PB"];

/// `512 B`, `1.2 KB`, `34 MB`, `10.7 GB` (1024-based; one decimal under 10,
/// and under 100 from GB up, where the tenth is still a real difference).
pub fn fmt_bytes(n: u64) -> String {
    if n < 1024 {
        return format!("{n} B");
    }
    let (v, u) = scaled(n);
    if v < 9.95 || (u >= 3 && v < 99.95) {
        format!("{v:.1} {}", UNITS[u])
    } else {
        format!("{v:.0} {}", UNITS[u])
    }
}

/// Always one decimal, so a bar's numbers keep their width while they grow.
pub(crate) fn fmt_bytes_fixed(n: u64) -> String {
    if n < 1024 {
        return format!("{n} B");
    }
    let (v, u) = scaled(n);
    format!("{v:.1} {}", UNITS[u])
}

fn scaled(n: u64) -> (f64, usize) {
    let mut v = n as f64;
    let mut u = 0;
    // Round first, so 1023.97 KB reads 1.0 MB and never "1024.0 KB".
    while v >= 1023.95 && u < UNITS.len() - 1 {
        v /= 1024.0;
        u += 1;
    }
    (v, u)
}

/// `40 ms`, `0.3 s`, `1.2 s`, `12 s`, `3 min 04 s`, `1 h 02 min`: the spec's
/// way, everywhere a person reads a time.
pub fn fmt_duration(d: Duration) -> String {
    let ms = d.as_millis();
    if ms < 100 {
        return format!("{ms} ms");
    }
    if ms < 9950 {
        return format!("{:.1} s", ms as f64 / 1000.0);
    }
    let s = (ms + 500) / 1000;
    if s < 60 {
        return format!("{s} s");
    }
    if s < 3600 {
        return format!("{} min {:02} s", s / 60, s % 60);
    }
    format!("{} h {:02} min", s / 3600, (s % 3600) / 60)
}

/// Escape sequences in a string: (start, end) byte ranges of CSI (`ESC [`),
/// OSC (`ESC ]` … BEL or `ESC \`, e.g. hyperlinks) and two-byte escapes.
fn escape_len(s: &str, i: usize) -> usize {
    let b = s.as_bytes();
    if b.get(i) != Some(&0x1b) {
        return 0;
    }
    match b.get(i + 1) {
        Some(b'[') => {
            let mut j = i + 2;
            while j < b.len() && !(0x40..=0x7e).contains(&b[j]) {
                j += 1;
            }
            (j + 1).min(b.len()) - i
        }
        Some(b']') => {
            let mut j = i + 2;
            while j < b.len() {
                if b[j] == 0x07 {
                    return j + 1 - i;
                }
                if b[j] == 0x1b && b.get(j + 1) == Some(&b'\\') {
                    return j + 2 - i;
                }
                j += 1;
            }
            b.len() - i
        }
        Some(_) => 2,
        None => 1,
    }
}

fn char_w(c: char) -> usize {
    unicode_width::UnicodeWidthChar::width(c).unwrap_or(0)
}

/// Display width of `s`, ignoring SGR sequences.
pub fn width(s: &str) -> usize {
    let mut w = 0;
    let mut i = 0;
    while i < s.len() {
        let e = escape_len(s, i);
        if e > 0 {
            i += e;
            continue;
        }
        let c = s[i..].chars().next().unwrap_or(' ');
        w += char_w(c);
        i += c.len_utf8();
    }
    w
}

/// `s` cut to `w` display columns with `…`, SGR kept intact.
pub fn truncate(s: &str, w: usize) -> String {
    if width(s) <= w {
        return s.to_string();
    }
    if w == 0 {
        return String::new();
    }
    let room = w - 1;
    let mut out = String::with_capacity(s.len());
    let mut used = 0;
    let mut styled = false;
    let mut i = 0;
    while i < s.len() {
        let e = escape_len(s, i);
        if e > 0 {
            out.push_str(&s[i..i + e]);
            styled = true;
            i += e;
            continue;
        }
        let c = s[i..].chars().next().unwrap_or(' ');
        let cw = char_w(c);
        if used + cw > room {
            break;
        }
        out.push(c);
        used += cw;
        i += c.len_utf8();
    }
    out.push('…');
    if styled {
        out.push_str(RESET);
    }
    out
}

/// `s` in rows of at most `w` columns, broken at spaces (a word longer than
/// a row is split), every row after the first indented by `indent`. SGR is
/// kept: a row that ends inside a style resets it, the next one reopens it.
/// For lines a person must read whole: notices, errors, finished steps.
pub fn wrap(s: &str, w: usize, indent: usize) -> Vec<String> {
    if width(s) <= w || w <= indent + 4 {
        return vec![s.to_string()];
    }
    // Words: (text with its escapes, visible width); `style` = the SGR open at its start.
    let mut words: Vec<(String, usize, String)> = Vec::new();
    let (mut cur, mut cw, mut style, mut open) = (String::new(), 0usize, String::new(), String::new());
    let mut i = 0;
    while i < s.len() {
        let e = escape_len(s, i);
        if e > 0 {
            let esc = &s[i..i + e];
            cur.push_str(esc);
            if esc == RESET || esc == "\x1b[m" { open.clear() } else if esc.ends_with('m') { open.push_str(esc) }
            i += e;
            continue;
        }
        let c = s[i..].chars().next().unwrap_or(' ');
        if c == ' ' {
            if cw > 0 || !cur.is_empty() {
                words.push((std::mem::take(&mut cur), cw, std::mem::take(&mut style)));
                cw = 0;
            }
            style.clone_from(&open);
        } else {
            cur.push(c);
            cw += char_w(c);
        }
        i += c.len_utf8();
    }
    if cw > 0 || !cur.is_empty() {
        words.push((cur, cw, style));
    }
    let lead = s.len() - s.trim_start_matches(' ').len();
    let mut rows: Vec<String> = Vec::new();
    let mut row = " ".repeat(lead);
    let mut used = lead;
    let mut row_style = String::new();
    let mut fresh = true;
    let pad_w = indent;
    for (text, ww, st) in words {
        let need = if fresh { ww } else { ww + 1 };
        if !fresh && used + need > w {
            if !row_style.is_empty() || text.contains('\x1b') { row.push_str(RESET) }
            rows.push(std::mem::take(&mut row));
            row = format!("{}{st}", " ".repeat(pad_w));
            used = pad_w;
            fresh = true;
        }
        if !fresh {
            row.push(' ');
            used += 1;
        }
        if used + ww <= w {
            row.push_str(&text);
            used += ww;
        } else {
            // Longer than a row: split it.
            for c in strip(&text).chars() {
                if used + char_w(c) > w {
                    rows.push(std::mem::take(&mut row));
                    row = " ".repeat(pad_w);
                    used = pad_w;
                }
                row.push(c);
                used += char_w(c);
            }
        }
        row_style = st;
        fresh = false;
    }
    if !row.trim().is_empty() {
        rows.push(row);
    }
    rows
}

/// The hanging indent of a line like `  ✓ label  detail` or `  ! message`:
/// past the glyph (a token of at most 2 columns), else its leading spaces.
pub fn hanging(s: &str) -> usize {
    let plain = strip(s);
    let lead = plain.len() - plain.trim_start_matches(' ').len();
    let first = plain.trim_start().split(' ').next().unwrap_or("");
    if !first.is_empty() && width(first) <= 2 { lead + width(first) + 1 } else { lead }
}

/// `s` padded with spaces to `w` display columns.
pub(crate) fn pad(s: &str, w: usize) -> String {
    let n = width(s);
    if n >= w {
        s.to_string()
    } else {
        format!("{s}{}", " ".repeat(w - n))
    }
}

/// SGR and other escapes removed (plain logs, tests).
pub fn strip(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < s.len() {
        let e = escape_len(s, i);
        if e > 0 {
            i += e;
            continue;
        }
        let c = s[i..].chars().next().unwrap_or(' ');
        out.push(c);
        i += c.len_utf8();
    }
    out
}

/// Restore the cursor, autowrap and cooked mode if ptxp-ui left them
/// changed. Safe to call any time (a panic hook, an exit path).
pub fn restore_terminal() {
    term::restore();
}

#[cfg(test)]
thread_local! {
    /// Tests: what this thread wrote to stderr, instead of writing it.
    pub(crate) static CAPTURE: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
}

/// Write `s` to stderr unbuffered.
pub(crate) fn write_err(s: &str) -> io::Result<()> {
    use io::Write;
    #[cfg(test)]
    if CAPTURE.with(|c| c.borrow_mut().as_mut().map(|b| b.push_str(s)).is_some()) {
        return Ok(());
    }
    let mut e = io::stderr().lock();
    e.write_all(s.as_bytes())?;
    e.flush()
}

#[cfg(test)]
mod tests;
