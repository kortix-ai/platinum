//! The visual language of ptxp. DESIGN.md "UI design system" is the spec.
//!
//! Everything a person reads goes to stderr; stdout carries data (tables of
//! results, `-o json`). One renderer owns the terminal while it runs
//! ([`Screen`]): the animated brand field, a title, finished steps and the
//! active task, redrawing only the rows that changed. Off a terminal, under
//! `NO_COLOR` or `TERM=dumb`, the same calls print plain lines: no color, no
//! animation, no carriage returns, ASCII glyphs.
//!
//! No heavy init: nothing here runs before the first call, and [`caps`] is a
//! few `isatty`/env reads.
#![allow(unused_variables, dead_code)] // skeleton: remove once implemented

use std::fmt;
use std::io;
use std::sync::OnceLock;
use std::time::Duration;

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
        todo!()
    }

    /// Pipes, `NO_COLOR`, `TERM=dumb`: lines only.
    pub const fn plain() -> Caps {
        Caps { tty: false, stdin_tty: false, color: false, truecolor: false, unicode: false, animate: false, width: 80 }
    }

    /// A full-featured terminal of `width` columns (tests, screenshots).
    pub const fn rich(width: u16) -> Caps {
        Caps { tty: true, stdin_tty: true, color: true, truecolor: true, unicode: true, animate: true, width }
    }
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
        todo!()
    }
}

/// The SGR sequence that starts `tone` under `caps` ("" without color).
pub fn sgr(tone: Tone, caps: &Caps) -> &'static str {
    todo!()
}

pub const RESET: &str = "\x1b[0m";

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

pub const UNICODE: Glyphs = Glyphs {
    ok: "✓", fail: "✗", warn: "!", skip: "–", on: "●", off: "○", arrow: "→", dot: "·",
    bar_full: "█", bar_empty: "░",
    spinner: &["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
};

pub const ASCII: Glyphs = Glyphs {
    ok: "ok", fail: "x", warn: "!", skip: "-", on: "*", off: "o", arrow: "->", dot: ".",
    bar_full: "#", bar_empty: ".",
    spinner: &["-", "\\", "|", "/"],
};

pub fn glyphs() -> &'static Glyphs {
    if caps().unicode { &UNICODE } else { &ASCII }
}

// ── the brand ────────────────────────────────────────────────────────────────

/// The PTXP mark and its procedural field (DESIGN.md "The brand").
pub mod brand {
    use super::Caps;
    use std::io;
    use std::time::Duration;

    /// The mark, half-block pixel art: P T X P, 36 columns by 4 rows.
    pub const MARK: [&str; 4] = [
        "██▀▀▀▀▄  ▀▀▀██▀▀▀  ▀█▄  ▄█▀  ██▀▀▀▀▄",
        "██▄▄▄▄▀     ██       ▀██▀    ██▄▄▄▄▀",
        "██          ██       ▄██▄    ██     ",
        "██          ██     ▄█▀  ▀█▄  ██     ",
    ];
    pub const MARK_W: usize = 36;
    /// The field band: one row of air above and below the mark.
    pub const BAND_H: usize = MARK.len() + 2;
    /// Columns left of the mark.
    pub const INDENT: usize = 3;
    /// Below this width the band is skipped and only the wordmark line shows.
    pub const MIN_WIDTH: usize = 48;
    /// One tick of the field.
    pub const TICK: Duration = Duration::from_millis(80);

    /// What a cell of the field is, which picks its tone.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub enum Layer {
        Empty,
        /// Ambient dots (Faint).
        Dust,
        /// The contour wave (Faint).
        Contour,
        /// The horizon dashes (Dim, every third Accent).
        Horizon,
        /// Scan columns right of the mark (Dim).
        Scan,
        /// The three particle traces (Accent; sparks Strong).
        Trace,
        Spark,
        /// The mark itself (Strong).
        Mark,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub struct Cell {
        pub ch: char,
        pub layer: Layer,
        /// Higher wins when two layers land on one cell.
        pub pri: u8,
    }

    /// Frame `frame` of the field, `width` × [`BAND_H`] cells. Deterministic in
    /// (frame, width): the same frame at the same width is the same canvas.
    pub fn field(frame: u32, width: usize) -> Vec<Vec<Cell>> {
        todo!()
    }

    /// One frame as `BAND_H` printable rows (SGR per tone run, RESET at the end).
    pub fn rows(frame: u32, width: usize, caps: &Caps) -> Vec<String> {
        todo!()
    }

    /// The still mark for plain output and narrow terminals: `PTXP · tagline`.
    pub fn wordmark(caps: &Caps) -> String {
        todo!()
    }

    /// The first-run splash: animates the field over `title` for `dur` on
    /// stderr (or until a key is pressed), then freezes on the last frame.
    /// Plain mode prints the wordmark once and returns at once.
    pub fn splash(title: &str, subtitle: &str, dur: Duration) -> io::Result<()> {
        todo!()
    }
}

// ── components ───────────────────────────────────────────────────────────────

/// The outcome glyph of a finished line.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Ok,
    Warn,
    Fail,
    Skip,
    /// A dim note with no glyph.
    Info,
}

/// One finished line: `  ✓ label   detail   1.2s`.
#[derive(Clone, Debug, PartialEq)]
pub struct Step {
    pub status: Status,
    pub label: String,
    pub detail: Option<String>,
    pub took: Option<Duration>,
}

impl Step {
    pub fn new(status: Status, label: impl Into<String>) -> Step {
        Step { status, label: label.into(), detail: None, took: None }
    }
    pub fn ok(label: impl Into<String>) -> Step {
        Step::new(Status::Ok, label)
    }
    pub fn warn(label: impl Into<String>) -> Step {
        Step::new(Status::Warn, label)
    }
    pub fn fail(label: impl Into<String>) -> Step {
        Step::new(Status::Fail, label)
    }
    pub fn detail(mut self, d: impl Into<String>) -> Step {
        self.detail = Some(d.into());
        self
    }
    pub fn took(mut self, d: Duration) -> Step {
        self.took = Some(d);
        self
    }
    /// The line, label padded to `label_w`, truncated to `caps.width`.
    pub fn render(&self, caps: &Caps, label_w: usize) -> String {
        todo!()
    }
}

/// Where a library reports what it is doing. Libraries take `&dyn Sink`, so
/// they never draw: the binary passes a [`Task`], tests a recorder, `-o json`
/// a [`Quiet`].
pub trait Sink: Send + Sync {
    /// The active line's detail ("uploading 12 files").
    fn status(&self, msg: &str);
    /// Bytes or items done of a known total; draws a bar.
    fn progress(&self, done: u64, total: u64) {
        let _ = (done, total);
    }
    /// A finished sub-step worth keeping on screen.
    fn step(&self, s: Step) {
        let _ = s;
    }
}

/// Reports nothing.
pub struct Quiet;
impl Sink for Quiet {
    fn status(&self, _msg: &str) {}
}

/// Plain stderr lines, one per distinct status (the daemon's log, pipes).
pub struct Lines;
impl Sink for Lines {
    fn status(&self, msg: &str) {
        todo!()
    }
}

/// How a [`Screen`] starts.
#[derive(Clone, Debug, Default)]
pub struct ScreenOpts {
    /// Draw the animated field band on top (onboarding, the installer).
    pub banner: bool,
    /// The title row under the band.
    pub title: Option<String>,
}

/// The one renderer that owns stderr while it lives. A thread redraws the
/// rows that changed every [`brand::TICK`]; finished steps scroll up as
/// ordinary lines. Dropping it (or [`Screen::finish`]) freezes the last
/// frame and shows the cursor again. Cheap to clone; all clones draw on the
/// same region.
#[derive(Clone)]
pub struct Screen {
    inner: std::sync::Arc<std::sync::Mutex<ScreenState>>,
}

struct ScreenState;

impl Screen {
    pub fn start(opts: ScreenOpts) -> Screen {
        todo!()
    }
    /// A finished line above the active tasks.
    pub fn step(&self, s: Step) {
        todo!()
    }
    /// A plain line above the active tasks (verbatim, no glyph).
    pub fn line(&self, s: &str) {
        todo!()
    }
    /// A new active line with a spinner. Several may be active at once (scale N).
    pub fn task(&self, label: impl Into<String>) -> Task {
        todo!()
    }
    /// Stop drawing: the region stays as last drawn, the cursor returns.
    pub fn finish(&self) {
        todo!()
    }
    /// Suspend drawing while `f` owns the terminal (a prompt, a child process).
    pub fn pause<R>(&self, f: impl FnOnce() -> R) -> R {
        todo!()
    }
}

/// An active line: spinner, label, detail or a progress bar. Ends as a
/// [`Step`] via `ok`/`warn`/`fail`; dropped unfinished, it disappears.
#[derive(Clone)]
pub struct Task {
    screen: Screen,
    id: u64,
}

impl Task {
    pub fn set(&self, detail: &str) {
        todo!()
    }
    pub fn set_label(&self, label: &str) {
        todo!()
    }
    pub fn bar(&self, done: u64, total: u64) {
        todo!()
    }
    pub fn ok(&self, detail: Option<&str>) {
        todo!()
    }
    pub fn warn(&self, detail: &str) {
        todo!()
    }
    pub fn fail(&self, detail: &str) {
        todo!()
    }
    /// Time since the task started.
    pub fn elapsed(&self) -> Duration {
        todo!()
    }
}

impl Sink for Task {
    fn status(&self, msg: &str) {
        self.set(msg)
    }
    fn progress(&self, done: u64, total: u64) {
        self.bar(done, total)
    }
    fn step(&self, s: Step) {
        self.screen.step(s)
    }
}

/// A lone spinner: a [`Screen`] with no banner holding one task.
pub fn spinner(label: impl Into<String>) -> Task {
    Screen::start(ScreenOpts::default()).task(label)
}

/// `██████░░░░  12.0 MB / 40.1 MB` style bar of `cells` cells.
pub fn bar(done: u64, total: u64, cells: usize, caps: &Caps) -> String {
    todo!()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Align {
    Left,
    Right,
}

/// A borderless table: a dim header row, columns two spaces apart, the last
/// column free to run long. Plain mode: the same without color.
#[derive(Clone, Debug, Default)]
pub struct Table {
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub align: Vec<Align>,
}

impl Table {
    pub fn new<I: IntoIterator<Item = S>, S: Into<String>>(headers: I) -> Table {
        let headers: Vec<String> = headers.into_iter().map(Into::into).collect();
        let align = vec![Align::Left; headers.len()];
        Table { headers, rows: Vec::new(), align }
    }
    pub fn align(mut self, col: usize, a: Align) -> Table {
        self.align[col] = a;
        self
    }
    pub fn row<I: IntoIterator<Item = S>, S: Into<String>>(&mut self, cells: I) -> &mut Table {
        self.rows.push(cells.into_iter().map(Into::into).collect());
        self
    }
    /// Display-width aware (CJK, emoji), cells may carry SGR.
    pub fn render(&self, caps: &Caps) -> String {
        todo!()
    }
}

// ── prompts ──────────────────────────────────────────────────────────────────

/// Questions on stderr, answers from the terminal. Every prompt fails with
/// [`PromptError::NoInput`] when stdin is not a terminal or `--no-input` is
/// set, so callers choose the default explicitly instead of hanging.
pub mod prompt {
    use std::io;

    #[derive(Debug)]
    pub enum PromptError {
        NoInput,
        /// Ctrl-C or Esc.
        Interrupted,
        Io(io::Error),
    }

    impl std::fmt::Display for PromptError {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            match self {
                PromptError::NoInput => f.write_str("a question needs a terminal (pass --yes, or the flags it asks for)"),
                PromptError::Interrupted => f.write_str("interrupted"),
                PromptError::Io(e) => write!(f, "{e}"),
            }
        }
    }
    impl std::error::Error for PromptError {}

    /// Forbid prompts for the rest of the process (`--no-input`).
    pub fn disable() {
        todo!()
    }

    #[derive(Clone, Debug)]
    pub struct Choice {
        pub label: String,
        pub hint: Option<String>,
    }

    impl Choice {
        pub fn new(label: impl Into<String>) -> Choice {
            Choice { label: label.into(), hint: None }
        }
        pub fn hint(mut self, h: impl Into<String>) -> Choice {
            self.hint = Some(h.into());
            self
        }
    }

    /// `? question (Y/n)`; Enter takes `default`.
    pub fn confirm(question: &str, default: bool) -> Result<bool, PromptError> {
        todo!()
    }

    /// A line of text; Enter takes `default` when there is one.
    pub fn ask(question: &str, default: Option<&str>) -> Result<String, PromptError> {
        todo!()
    }

    /// One of `choices` (arrows, j/k or its number; Enter), starting at `initial`.
    pub fn select(question: &str, choices: &[Choice], initial: usize) -> Result<usize, PromptError> {
        todo!()
    }

    /// Toggle each of `choices` (space), starting from `on`; Enter accepts.
    pub fn multi(question: &str, choices: &[Choice], on: &[bool]) -> Result<Vec<bool>, PromptError> {
        todo!()
    }
}

// ── formatting ───────────────────────────────────────────────────────────────

/// `512 B`, `1.2 KB`, `34 MB`, `10.7 GB` (1024-based, one decimal under 10).
pub fn fmt_bytes(n: u64) -> String {
    todo!()
}

/// `340ms`, `1.2s`, `12s`, `3m04s`.
pub fn fmt_duration(d: Duration) -> String {
    todo!()
}

/// Display width of `s`, ignoring SGR sequences.
pub fn width(s: &str) -> usize {
    todo!()
}

/// `s` cut to `w` display columns with `…`, SGR kept intact.
pub fn truncate(s: &str, w: usize) -> String {
    todo!()
}

/// Write `s` and a newline to stderr above any active [`Screen`] region.
pub fn eprintln_above(s: &str) -> io::Result<()> {
    todo!()
}

#[cfg(test)]
mod tests {
    use super::brand::*;

    #[test]
    fn mark_is_rectangular() {
        for row in MARK {
            assert_eq!(row.chars().count(), MARK_W);
        }
        assert!(INDENT + MARK_W < MIN_WIDTH);
    }
}
