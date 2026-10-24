//! Lines: the finished [`Step`], the progress [`bar`], notes, warnings and
//! errors, the header, and the [`Sink`] libraries report through.

use crate::{fmt_bytes_fixed, fmt_duration, glyphs_for, pad, tint, truncate, width, Caps, Tone};
use std::sync::Mutex;
use std::time::Duration;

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

/// Lines end here: timings right-align to this column (or the terminal).
pub(crate) const LINE_W: usize = 80;
/// Labels pad to at least this, so a column of steps lines up.
pub(crate) const LABEL_W: usize = 20;
/// ... and at most this; a longer label just takes its room.
pub(crate) const LABEL_MAX: usize = 32;

/// The column a line of `caps` right-aligns to (one short of a terminal's
/// width: the last column would wrap).
pub(crate) fn line_w(caps: &Caps) -> usize {
    let w = if caps.tty { (caps.width as usize).saturating_sub(1) } else { caps.width as usize };
    w.clamp(20, LINE_W)
}

/// The glyph cell: one column in Unicode, two in ASCII (`ok`).
pub(crate) fn glyph_cell(g: &str, tone: Tone, caps: &Caps) -> String {
    let w = if caps.unicode { 1 } else { 2 };
    pad(&tint(tone, g, caps), w)
}

/// `  G label··  ` — the shared front of steps, tasks and answered prompts.
pub(crate) fn front(glyph: &str, tone: Tone, label: &str, label_tone: Tone, label_w: usize, caps: &Caps) -> String {
    format!("  {} {}", glyph_cell(glyph, tone, caps), pad(&tint(label_tone, label, caps), label_w))
}

/// `front  detail ······ tail`: the detail Dim (when `dim`; else it carries
/// its own color), the tail right-aligned at [`line_w`]; on a terminal the
/// detail is cut so the line fits.
pub(crate) fn compose(front: &str, detail: Option<&str>, dim: bool, tail: Option<&str>, caps: &Caps) -> String {
    let target = line_w(caps);
    let fw = width(front);
    let tail_w = tail.map(|t| width(t) + 2).unwrap_or(0);
    let mut line = front.trim_end().to_string();
    let mut used = width(&line);
    if let Some(d) = detail.filter(|d| !d.is_empty()) {
        line = front.to_string();
        used = fw;
        let room = if caps.tty { (caps.width as usize).saturating_sub(fw + 2 + tail_w + 1) } else { usize::MAX };
        let d = truncate(d, room.max(1));
        line.push_str("  ");
        line.push_str(&if dim { tint(Tone::Dim, &d, caps) } else { d.clone() });
        used += 2 + width(&d);
    }
    if let Some(t) = tail {
        let gap = target.saturating_sub(used + width(t)).max(2);
        line.push_str(&" ".repeat(gap));
        line.push_str(&tint(Tone::Dim, t, caps));
    }
    if caps.tty {
        truncate(&line, (caps.width as usize).saturating_sub(1))
    } else {
        line
    }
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
    pub fn skip(label: impl Into<String>) -> Step {
        Step::new(Status::Skip, label)
    }
    pub fn info(label: impl Into<String>) -> Step {
        Step::new(Status::Info, label)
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
        let g = glyphs_for(caps);
        let (glyph, tone, label_tone) = match self.status {
            Status::Ok => (g.ok, Tone::Accent, Tone::Text),
            Status::Warn => (g.warn, Tone::Warn, Tone::Text),
            Status::Fail => (g.fail, Tone::Err, Tone::Text),
            Status::Skip => (g.skip, Tone::Dim, Tone::Dim),
            Status::Info => ("", Tone::Dim, Tone::Dim),
        };
        let front = front(glyph, tone, &self.label, label_tone, label_w, caps);
        let took = self.took.map(fmt_duration);
        compose(&front, self.detail.as_deref(), true, took.as_deref(), caps)
    }

    /// [`Step::render`] for a line that stays: a detail that does not fit
    /// wraps under itself (hanging indent) instead of being cut.
    pub fn render_rows(&self, caps: &Caps, label_w: usize) -> Vec<String> {
        let one = self.render(caps, label_w);
        let Some(d) = self.detail.as_deref().filter(|_| caps.tty && one.contains('…')) else { return vec![one] };
        let head = front_only(self, caps, label_w);
        let fw = width(&head) + 2;
        let room = (caps.width as usize).saturating_sub(1 + fw);
        if room < 16 {
            return vec![one];
        }
        let mut rows = Vec::new();
        for (i, chunk) in crate::wrap(d, room, 0).into_iter().enumerate() {
            let lead = if i == 0 { format!("{head}  ") } else { " ".repeat(fw) };
            rows.push(format!("{lead}{}", tint(Tone::Dim, chunk.trim_start(), caps)));
        }
        rows
    }
}

fn front_only(s: &Step, caps: &Caps, label_w: usize) -> String {
    let g = glyphs_for(caps);
    let (glyph, tone, label_tone) = match s.status {
        Status::Ok => (g.ok, Tone::Accent, Tone::Text),
        Status::Warn => (g.warn, Tone::Warn, Tone::Text),
        Status::Fail => (g.fail, Tone::Err, Tone::Text),
        Status::Skip => (g.skip, Tone::Dim, Tone::Dim),
        Status::Info => ("", Tone::Dim, Tone::Dim),
    };
    front(glyph, tone, &s.label, label_tone, label_w, caps)
}

/// The label column for a set of labels: at least [`LABEL_W`], at most [`LABEL_MAX`].
pub(crate) fn label_w_for<'a>(labels: impl Iterator<Item = &'a str>) -> usize {
    labels.map(width).max().unwrap_or(0).clamp(LABEL_W, LABEL_MAX)
}

/// Where a library reports what it is doing. Libraries take `&dyn Sink`, so
/// they never draw: the binary passes a [`crate::Task`], tests a recorder,
/// `-o json` a [`Quiet`].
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
    /// A link the user may need to open by hand: `what` as a note, then the
    /// whole URL on its own line (never cut, never split).
    fn link(&self, what: &str, url: &str) {
        let _ = crate::eprintln_whole(&note_line(crate::caps(), what));
        let _ = crate::eprintln_whole(&format!("    {url}"));
    }
}

/// Reports nothing.
pub struct Quiet;
impl Sink for Quiet {
    fn status(&self, _msg: &str) {}
}

/// Plain stderr lines, one per distinct status (the daemon's log, pipes).
pub struct Lines;

static LAST_LINE: Mutex<String> = Mutex::new(String::new());

impl Sink for Lines {
    fn status(&self, msg: &str) {
        let mut last = LAST_LINE.lock().unwrap_or_else(|e| e.into_inner());
        if *last != msg {
            msg.clone_into(&mut last);
            drop(last);
            let _ = crate::eprintln_above(msg);
        }
    }
    fn step(&self, s: Step) {
        let _ = crate::eprintln_above(&s.render(crate::caps(), LABEL_W));
    }
}

/// `██████░░░░  12.0 MB / 40.1 MB` style bar of `cells` cells. The head cell
/// is drawn in eighths so a slow upload still visibly moves. Plain:
/// `40% 12.0 MB / 40.1 MB`. An unknown total (0) shows the bytes alone.
pub fn bar(done: u64, total: u64, cells: usize, caps: &Caps) -> String {
    if total == 0 {
        return tint(Tone::Dim, &fmt_bytes_fixed(done), caps);
    }
    let done = done.min(total);
    let sizes = format!("{} / {}", fmt_bytes_fixed(done), fmt_bytes_fixed(total));
    if !caps.color {
        return format!("{}% {sizes}", done * 100 / total);
    }
    let g = glyphs_for(caps);
    let eighths = (done as u128 * cells as u128 * 8 / total as u128) as usize;
    let full = eighths / 8;
    let mut filled = g.bar_full.repeat(full);
    let mut used = full;
    if caps.unicode && full < cells && !eighths.is_multiple_of(8) {
        const HEAD: [&str; 8] = [" ", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];
        filled.push_str(HEAD[eighths % 8]);
        used += 1;
    }
    let empty = g.bar_empty.repeat(cells - used);
    format!("{}{}  {}", tint(Tone::Accent, &filled, caps), tint(Tone::Faint, &empty, caps), tint(Tone::Dim, &sizes, caps))
}

/// `ptxp · title  detail`: the calm one-line header of a command without the band.
pub fn header(title: &str, detail: Option<&str>) -> String {
    header_for(crate::caps(), title, detail)
}

pub(crate) fn header_for(caps: &Caps, title: &str, detail: Option<&str>) -> String {
    let g = glyphs_for(caps);
    let mut s = format!("  {} {} {}", tint(Tone::Strong, "ptxp", caps), tint(Tone::Faint, g.dot, caps), tint(Tone::Strong, title, caps));
    if let Some(d) = detail.filter(|d| !d.is_empty()) {
        s.push_str("  ");
        s.push_str(&tint(Tone::Dim, d, caps));
    }
    s
}

/// `  · message` in Dim: an aside.
pub fn note_line(caps: &Caps, msg: &str) -> String {
    let g = glyphs_for(caps);
    format!("  {} {}", glyph_cell(g.dot, Tone::Dim, caps), tint(Tone::Dim, msg, caps))
}

/// `  ! message`: the glyph in Warn, the sentence as is.
pub fn warn_line(caps: &Caps, msg: &str) -> String {
    format!("  {} {msg}", glyph_cell(glyphs_for(caps).warn, Tone::Warn, caps))
}

/// `  ✗ message` and `    → hint` (the command that fixes it).
pub fn error_line(caps: &Caps, msg: &str, hint: Option<&str>) -> String {
    let g = glyphs_for(caps);
    let mut s = format!("  {} {msg}", glyph_cell(g.fail, Tone::Err, caps));
    if let Some(h) = hint.filter(|h| !h.is_empty()) {
        let indent = if caps.unicode { "    " } else { "     " };
        s.push_str(&format!("\n{indent}{} {h}", tint(Tone::Dim, g.arrow, caps)));
    }
    s
}

/// Prints a [`note_line`] above any active screen.
pub fn note(msg: &str) {
    let _ = crate::eprintln_above(&note_line(crate::caps(), msg));
}

/// Prints a [`warn_line`] above any active screen.
pub fn warn(msg: &str) {
    let _ = crate::eprintln_above(&warn_line(crate::caps(), msg));
}

/// Prints an [`error_line`] above any active screen.
pub fn error(msg: &str, hint: Option<&str>) {
    for l in error_line(crate::caps(), msg, hint).lines() {
        let _ = crate::eprintln_above(l);
    }
}
