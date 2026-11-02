//! The one renderer that owns stderr: [`Screen`], its [`Task`]s, and the
//! [`Region`] diff that rewrites only the rows that changed.
//!
//! Live (a terminal that animates): a thread ticks every [`SPIN`]; the band,
//! title, finished steps and active tasks are composed as rows and diffed
//! against what is on screen. Rows that scroll past the terminal's height are
//! left alone for good. Otherwise every call prints plain lines at once.

use crate::brand;
use crate::step::{bar, compose, front, header_for, label_w_for, LABEL_W};
use crate::{fmt_bytes_fixed, fmt_duration, glyphs_for, term, tint, width, write_err, Caps, Step, Tone};
use std::io;
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};

/// The spinner's tick: braille at 80 ms (the field moves every [`brand::TICK`]).
pub(crate) const SPIN: Duration = Duration::from_millis(80);
/// Cells of a task's progress bar.
const BAR_CELLS: usize = 20;

// ── the region ───────────────────────────────────────────────────────────────

/// Rows drawn at the bottom of the terminal. The cursor parks at column 0 of
/// the line under the last row, so anything printed after release lands
/// below. Rows must fit the width (callers truncate): autowrap is off while
/// the region is live.
#[derive(Default)]
pub(crate) struct Region {
    drawn: Vec<String>,
    hidden: bool,
}

fn mv(out: &mut String, from: usize, to: usize) {
    use std::fmt::Write;
    if to < from {
        let _ = write!(out, "\x1b[{}A", from - to);
    } else if to > from {
        let _ = write!(out, "\x1b[{}B", to - from);
    }
}

impl Region {
    /// The bytes that turn what is drawn into `rows`, and how many rows
    /// scrolled past `height` (now out of reach, dropped from the region).
    pub(crate) fn diff(&mut self, rows: &[String], height: usize) -> (String, usize) {
        let mut out = String::new();
        let mut cur = self.drawn.len();
        let common = cur.min(rows.len());
        for (i, (old, new)) in self.drawn.iter_mut().zip(&rows[..common]).enumerate() {
            if old != new {
                mv(&mut out, cur, i);
                out.push('\r');
                out.push_str(new);
                out.push_str("\x1b[K");
                old.clone_from(new);
                cur = i;
            }
        }
        if rows.len() < self.drawn.len() {
            mv(&mut out, cur, rows.len());
            out.push_str("\r\x1b[J");
            self.drawn.truncate(rows.len());
        } else {
            if cur != self.drawn.len() || rows.len() > self.drawn.len() {
                mv(&mut out, cur, self.drawn.len());
                out.push('\r');
            }
            for r in &rows[self.drawn.len()..] {
                out.push_str(r);
                out.push_str("\x1b[K\r\n");
                self.drawn.push(r.clone());
            }
        }
        if !out.is_empty() && !self.hidden {
            out.insert_str(0, term::HIDE);
            self.hidden = true;
        }
        let keep = height.saturating_sub(1).max(1);
        let gone = self.drawn.len().saturating_sub(keep);
        self.drawn.drain(..gone);
        (out, gone)
    }

    pub(crate) fn draw(&mut self, rows: &[String], height: usize) -> io::Result<usize> {
        let (out, gone) = self.diff(rows, height);
        if !out.is_empty() {
            live_on();
            write_err(&out)?;
        }
        Ok(gone)
    }

    /// The bytes that move to the region's top and clear it, after a width
    /// change: a reflowing terminal re-wrapped each row into
    /// `ceil(width / cols)` lines.
    pub(crate) fn wipe(&mut self, cols: usize) -> String {
        let cols = cols.max(1);
        let up: usize = self.drawn.iter().map(|r| width(r).div_ceil(cols).max(1)).sum();
        self.drawn.clear();
        if up == 0 {
            return String::new();
        }
        format!("\x1b[{up}A\r\x1b[J")
    }

    /// Stop owning the rows: they stay, the cursor and autowrap return.
    pub(crate) fn release(&mut self) -> io::Result<()> {
        self.drawn.clear();
        if std::mem::take(&mut self.hidden) {
            term::LIVE.store(false, std::sync::atomic::Ordering::SeqCst);
            term::unhook_signals();
            write_err(term::RESTORE)?;
        }
        Ok(())
    }
}

/// The terminal is about to be changed: arm every restore path.
fn live_on() {
    if !term::LIVE.swap(true, std::sync::atomic::Ordering::SeqCst) {
        term::install_panic_hook();
        term::install_at_exit();
        term::hook_signals();
    }
}

// ── state ────────────────────────────────────────────────────────────────────

enum Row {
    Step(Step),
    Line(String),
}

struct Prog {
    done: u64,
    total: u64,
    bytes: bool,
    first: Instant,
    mark: (Instant, u64),
    /// Bytes (or items) per second, smoothed.
    rate: f64,
}

struct TaskSt {
    id: u64,
    label: String,
    detail: Option<String>,
    prog: Option<Prog>,
    t0: Instant,
    /// Plain mode: the last line printed, and the last decile of a bar.
    plain_last: String,
    plain_decile: Option<u64>,
}

struct State {
    caps: Caps,
    live: bool,
    banner: bool,
    title: Option<String>,
    t0: Instant,
    committed: Vec<Row>,
    tasks: Vec<TaskSt>,
    next_id: u64,
    region: Region,
    /// Composed rows already in scrollback (above the region).
    skip: usize,
    cols: usize,
    height: usize,
    /// The band stopped moving at this frame.
    band_frozen: Option<u32>,
    finished: bool,
    paused: bool,
}

pub(crate) struct Shared {
    st: Mutex<State>,
}

impl Drop for Shared {
    fn drop(&mut self) {
        let st = self.st.get_mut().unwrap_or_else(|e| e.into_inner());
        st.finish();
    }
}

static ACTIVE: Mutex<Weak<Shared>> = Mutex::new(Weak::new());

fn lock(m: &Mutex<State>) -> MutexGuard<'_, State> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn active() -> Option<Arc<Shared>> {
    ACTIVE.lock().unwrap_or_else(|e| e.into_inner()).upgrade()
}

impl State {
    fn frame(&self) -> u32 {
        self.band_frozen.unwrap_or((self.t0.elapsed().as_millis() / brand::TICK.as_millis()) as u32)
    }

    fn label_w(&self) -> usize {
        let steps = self.committed.iter().filter_map(|r| match r {
            Row::Step(s) => Some(s.label.as_str()),
            Row::Line(_) => None,
        });
        label_w_for(steps.chain(self.tasks.iter().map(|t| t.label.as_str())))
    }

    fn caps_now(&self) -> Caps {
        self.caps.at_width(self.cols.min(u16::MAX as usize) as u16)
    }

    fn head(&self, caps: &Caps) -> Vec<String> {
        let mut rows = Vec::new();
        if self.banner {
            let f = self.frame();
            rows.extend(brand::block(f, self.band_frozen.is_none() && self.live, self.cols, caps));
            rows.push(String::new());
        }
        if let Some(t) = &self.title {
            rows.push(if self.banner { format!("  {}", tint(Tone::Strong, t, caps)) } else { header_for(caps, t, None) });
            rows.push(String::new());
        }
        rows
    }

    fn task_row(&self, t: &TaskSt, caps: &Caps, label_w: usize) -> String {
        let g = glyphs_for(caps);
        let spin = g.spinner[(t.t0.elapsed().as_millis() / SPIN.as_millis()) as usize % g.spinner.len()];
        let front = front(spin, Tone::Accent, &t.label, Tone::Text, label_w, caps);
        match &t.prog {
            Some(p) => {
                let b = if p.bytes { bar(p.done, p.total, BAR_CELLS, caps) } else { count_bar(p.done, p.total, caps) };
                let stats = rate_eta(p);
                let detail = match &t.detail {
                    Some(d) => format!("{b}  {}", tint(Tone::Dim, d, caps)),
                    None => b,
                };
                compose(&front, Some(&detail), false, stats.as_deref(), caps)
            }
            None => {
                let e = t.t0.elapsed();
                let tail = (e >= Duration::from_secs(2)).then(|| fmt_duration(Duration::from_secs(e.as_secs())));
                compose(&front, t.detail.as_deref(), true, tail.as_deref(), caps)
            }
        }
    }

    fn compose(&self, with_tasks: bool) -> Vec<String> {
        let caps = self.caps_now();
        let label_w = self.label_w();
        let mut rows = self.head(&caps);
        // Lines that stay wrap (a person must read them whole); only the
        // rows that redraw (tasks) are cut to the width.
        for r in &self.committed {
            match r {
                Row::Step(s) => rows.extend(s.render_rows(&caps, label_w)),
                Row::Line(l) => rows.extend(crate::wrap(l, self.cols.saturating_sub(1), crate::hanging(l))),
            }
        }
        if with_tasks {
            for t in &self.tasks {
                rows.push(self.task_row(t, &caps, label_w));
            }
        }
        rows
    }

    fn draw(&mut self) {
        if !self.live || self.paused || self.finished {
            return;
        }
        self.redraw(true);
    }

    fn redraw(&mut self, with_tasks: bool) {
        if let Some((c, h)) = term::size(2) {
            let (c, h) = (c as usize, h as usize);
            if c != self.cols {
                let wipe = self.region.wipe(c.min(self.cols));
                self.cols = c;
                if !wipe.is_empty() {
                    let _ = write_err(&wipe);
                }
            }
            self.height = h;
        }
        let rows = self.compose(with_tasks);
        let from = self.skip.min(rows.len());
        if let Ok(gone) = self.region.draw(&rows[from..], self.height) {
            self.skip += gone;
            // Once the band has scrolled away it never needs drawing again.
            if gone > 0 && self.band_frozen.is_none() {
                self.band_frozen = Some(self.frame());
            }
        }
    }

    fn print(&self, s: &str) {
        let _ = write_err(&format!("{s}\n"));
    }

    fn finish(&mut self) {
        if self.finished {
            return;
        }
        self.tasks.clear();
        if self.live && !self.paused {
            let f = self.frame();
            self.band_frozen.get_or_insert(f);
            self.redraw(false);
            let _ = self.region.release();
        }
        self.finished = true;
    }
}

fn rate_eta(p: &Prog) -> Option<String> {
    if p.rate <= 0.0 || p.first.elapsed() < Duration::from_secs(1) {
        return None;
    }
    let rate = if p.bytes { format!("{}/s", fmt_bytes_fixed(p.rate as u64)) } else { format!("{:.0}/s", p.rate) };
    if p.total == 0 || p.done >= p.total {
        return Some(rate);
    }
    let left = Duration::from_secs_f64(((p.total - p.done) as f64 / p.rate).min(359_999.0));
    Some(format!("{rate} · {}", fmt_duration(Duration::from_secs(left.as_secs().max(1)))))
}

/// The bar for counted items: `████░░░░  12 / 40`.
fn count_bar(done: u64, total: u64, caps: &Caps) -> String {
    if total == 0 {
        return tint(Tone::Dim, &done.to_string(), caps);
    }
    let b = bar(done, total, BAR_CELLS, caps);
    // Same cells, item counts in place of sizes.
    let sizes = format!("{} / {}", fmt_bytes_fixed(done.min(total)), fmt_bytes_fixed(total));
    let counts = format!("{} / {total}", done.min(total));
    if caps.color {
        b.replace(&sizes, &counts)
    } else {
        format!("{}% {counts}", done.min(total) * 100 / total)
    }
}

// ── the screen ───────────────────────────────────────────────────────────────

/// How a [`Screen`] starts.
#[derive(Clone, Debug, Default)]
pub struct ScreenOpts {
    /// Draw the animated field band on top (onboarding, the installer).
    pub banner: bool,
    /// The title row under the band.
    pub title: Option<String>,
}

/// The one renderer that owns stderr while it lives. A thread redraws the
/// rows that changed every tick; finished steps scroll up as ordinary lines.
/// Dropping the last clone (or [`Screen::finish`]) freezes the last frame
/// and shows the cursor again. Cheap to clone; all clones draw on the same
/// region. Starting a screen while one is live returns that one, so a
/// library's [`spinner`] nests inside the command's screen.
///
/// While a screen is live nothing else may write to stderr directly: use
/// [`eprintln_above`], [`Screen::line`] or [`Screen::pause`].
#[derive(Clone)]
pub struct Screen {
    inner: Arc<Shared>,
}

impl Screen {
    pub fn start(opts: ScreenOpts) -> Screen {
        Screen::start_with(opts, *crate::caps())
    }

    /// [`Screen::start`] under explicit caps (tests, the demo).
    pub fn start_with(opts: ScreenOpts, caps: Caps) -> Screen {
        if let Some(sh) = active() {
            let s = Screen { inner: sh };
            if let Some(t) = opts.title {
                s.line(&header_for(&caps, &t, None));
            }
            return s;
        }
        let live = caps.live();
        let banner = opts.banner && !(live && brand::SPLASHED.swap(false, std::sync::atomic::Ordering::SeqCst));
        let (cols, height) = if live { term::size(2).map_or((caps.width as usize, 24), |(c, h)| (c as usize, h as usize)) } else { (caps.width as usize, 24) };
        let st = State {
            caps,
            live,
            banner,
            title: opts.title,
            t0: Instant::now(),
            committed: Vec::new(),
            tasks: Vec::new(),
            next_id: 0,
            region: Region::default(),
            skip: 0,
            cols,
            height,
            band_frozen: None,
            finished: false,
            paused: false,
        };
        if !live {
            let head = st.head(&caps);
            if !head.is_empty() {
                st.print(&head.join("\n"));
            }
        }
        let inner = Arc::new(Shared { st: Mutex::new(st) });
        if live {
            *ACTIVE.lock().unwrap_or_else(|e| e.into_inner()) = Arc::downgrade(&inner);
            lock(&inner.st).draw();
            let weak = Arc::downgrade(&inner);
            let _ = std::thread::Builder::new().name("ptxp-ui".into()).spawn(move || loop {
                std::thread::sleep(SPIN);
                let Some(sh) = weak.upgrade() else { break };
                let mut st = lock(&sh.st);
                if st.finished {
                    break;
                }
                st.draw();
            });
        }
        Screen { inner }
    }

    fn st(&self) -> MutexGuard<'_, State> {
        lock(&self.inner.st)
    }

    /// A finished line above the active tasks.
    pub fn step(&self, s: Step) {
        let mut st = self.st();
        if st.live && !st.paused && !st.finished {
            st.committed.push(Row::Step(s));
            st.draw();
        } else {
            let caps = st.caps;
            st.print(&s.render(&caps, label_w_for([s.label.as_str()].into_iter()).max(LABEL_W)));
        }
    }

    /// A plain line above the active tasks (verbatim, no glyph).
    pub fn line(&self, s: &str) {
        let mut st = self.st();
        if st.live && !st.paused && !st.finished {
            for l in s.split('\n') {
                st.committed.push(Row::Line(l.to_string()));
            }
            st.draw();
        } else {
            st.print(s);
        }
    }

    /// A new active line with a spinner. Several may be active at once (scale N).
    pub fn task(&self, label: impl Into<String>) -> Task {
        let mut st = self.st();
        let id = st.next_id;
        st.next_id += 1;
        let t0 = Instant::now();
        st.tasks.push(TaskSt { id, label: label.into(), detail: None, prog: None, t0, plain_last: String::new(), plain_decile: None });
        st.draw();
        drop(st);
        Task { _guard: Arc::new(TaskGuard { shared: Arc::downgrade(&self.inner), id }), screen: self.clone(), id, t0 }
    }

    /// Stop drawing: the region stays as last drawn, the cursor returns.
    pub fn finish(&self) {
        self.st().finish();
        let mut a = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
        if a.upgrade().is_some_and(|sh| Arc::ptr_eq(&sh, &self.inner)) {
            *a = Weak::new();
        }
    }

    /// Suspend drawing while `f` owns the terminal (a prompt, a child process).
    /// The band freezes; active tasks reappear under whatever `f` printed.
    pub fn pause<R>(&self, f: impl FnOnce() -> R) -> R {
        {
            let mut st = self.st();
            if !st.live || st.finished || st.paused {
                drop(st);
                return f();
            }
            let f = st.frame();
            st.band_frozen.get_or_insert(f);
            st.redraw(false);
            let n = st.compose(false).len();
            st.skip = n;
            let _ = st.region.release();
            st.paused = true;
        }
        let r = f();
        let mut st = self.st();
        st.paused = false;
        st.draw();
        r
    }

    fn with_task(&self, id: u64, f: impl FnOnce(&mut TaskSt, &Caps, usize) -> Option<String>) {
        let mut st = self.st();
        let caps = st.caps;
        let label_w = st.label_w();
        let Some(t) = st.tasks.iter_mut().find(|t| t.id == id) else { return };
        if let Some(line) = f(t, &caps, label_w) {
            if !st.live {
                st.print(&line);
            }
        }
    }

    fn end_task(&self, id: u64, status: crate::Status, detail: Option<&str>) {
        let mut st = self.st();
        let Some(i) = st.tasks.iter().position(|t| t.id == id) else { return };
        let t = st.tasks.remove(i);
        let step = Step { status, label: t.label, detail: detail.map(str::to_string), took: Some(t.t0.elapsed()) };
        if st.live && !st.paused && !st.finished {
            st.committed.push(Row::Step(step));
            st.draw();
        } else {
            let caps = st.caps;
            st.print(&step.render(&caps, label_w_for([step.label.as_str()].into_iter()).max(LABEL_W)));
        }
    }
}

/// The plain line for a task's status: `  · label  detail`.
fn plain_status(t: &TaskSt, caps: &Caps, label_w: usize, detail: &str) -> String {
    let g = glyphs_for(caps);
    compose(&front(g.dot, Tone::Dim, &t.label, Tone::Text, label_w.max(LABEL_W), caps), Some(detail), true, None, caps)
}

/// An active line: spinner, label, detail or a progress bar. Ends as a
/// [`Step`] via `ok`/`warn`/`fail`; dropped unfinished (every clone), it
/// disappears.
#[derive(Clone)]
pub struct Task {
    _guard: Arc<TaskGuard>,
    screen: Screen,
    id: u64,
    t0: Instant,
}

struct TaskGuard {
    shared: Weak<Shared>,
    id: u64,
}

impl Drop for TaskGuard {
    fn drop(&mut self) {
        if let Some(sh) = self.shared.upgrade() {
            let mut st = lock(&sh.st);
            st.tasks.retain(|t| t.id != self.id);
            st.draw();
        }
    }
}

impl Task {
    pub fn set(&self, detail: &str) {
        self.screen.with_task(self.id, |t, caps, w| {
            t.detail = Some(detail.to_string());
            if detail.is_empty() || t.plain_last == detail {
                return None;
            }
            detail.clone_into(&mut t.plain_last);
            Some(plain_status(t, caps, w, detail))
        });
    }

    pub fn set_label(&self, label: &str) {
        self.screen.with_task(self.id, |t, _, _| {
            t.label = label.to_string();
            None
        });
    }

    /// Bytes done of `total`: a bar with sizes, rate and time left.
    pub fn bar(&self, done: u64, total: u64) {
        self.progress_(done, total, true);
    }

    /// Items done of `total`: a bar with counts.
    pub fn count(&self, done: u64, total: u64) {
        self.progress_(done, total, false);
    }

    fn progress_(&self, done: u64, total: u64, bytes: bool) {
        self.screen.with_task(self.id, |t, caps, w| {
            let now = Instant::now();
            match &mut t.prog {
                Some(p) if done >= p.mark.1 => {
                    let dt = now.duration_since(p.mark.0).as_secs_f64();
                    if dt >= 0.25 {
                        let inst = (done - p.mark.1) as f64 / dt;
                        p.rate = if p.rate == 0.0 { inst } else { 0.7 * p.rate + 0.3 * inst };
                        p.mark = (now, done);
                    }
                    p.done = done;
                    p.total = total;
                }
                _ => t.prog = Some(Prog { done, total, bytes, first: now, mark: (now, done), rate: 0.0 }),
            }
            // Plain: a line at most every 10 %.
            let decile = (done.min(total) * 10).checked_div(total).unwrap_or(0);
            if total == 0 || t.plain_decile.is_some_and(|d| d >= decile) {
                return None;
            }
            t.plain_decile = Some(decile);
            let b = if bytes { bar(done, total, BAR_CELLS, &Caps { color: false, ..*caps }) } else { count_bar(done, total, &Caps { color: false, ..*caps }) };
            Some(plain_status(t, caps, w, &b))
        });
    }

    pub fn ok(&self, detail: Option<&str>) {
        self.screen.end_task(self.id, crate::Status::Ok, detail);
    }
    pub fn warn(&self, detail: &str) {
        self.screen.end_task(self.id, crate::Status::Warn, Some(detail));
    }
    pub fn fail(&self, detail: &str) {
        self.screen.end_task(self.id, crate::Status::Fail, Some(detail));
    }
    /// Ends with no line at all (the step was not worth one).
    pub fn clear(&self) {
        let mut st = self.screen.st();
        st.tasks.retain(|t| t.id != self.id);
        st.draw();
    }
    /// Time since the task started.
    pub fn elapsed(&self) -> Duration {
        self.t0.elapsed()
    }
    /// The screen this task draws on.
    pub fn screen(&self) -> &Screen {
        &self.screen
    }
}

impl crate::Sink for Task {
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

/// A lone spinner: a [`Screen`] with no banner holding one task (or a task
/// on the screen already live).
pub fn spinner(label: impl Into<String>) -> Task {
    Screen::start(ScreenOpts::default()).task(label)
}

/// Write `s` and a newline to stderr above any active [`Screen`] region.
pub fn eprintln_above(s: &str) -> io::Result<()> {
    if let Some(sh) = active() {
        let live = {
            let st = lock(&sh.st);
            st.live && !st.paused && !st.finished
        };
        if live {
            Screen { inner: sh }.line(s);
            return Ok(());
        }
    }
    write_err(&format!("{s}\n"))
}

/// Write `s` whole (never cut, never split: a link to click or copy) above
/// any active [`Screen`]: the region pauses so the terminal wraps it.
pub fn eprintln_whole(s: &str) -> io::Result<()> {
    paused(|| write_err(&format!("{s}\n")))
}

/// The live screen's label column ([`LABEL_W`] without one): answered
/// prompts line up with the steps around them.
pub(crate) fn label_w_active() -> usize {
    active().map_or(LABEL_W, |sh| lock(&sh.st).label_w())
}

/// Runs `f` with the live screen (if any) paused: prompts call this.
pub(crate) fn paused<R>(f: impl FnOnce() -> R) -> R {
    match active() {
        Some(sh) => Screen { inner: sh }.pause(f),
        None => f(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{strip, Status, UNICODE};

    fn rows(n: usize) -> Vec<String> {
        (0..n).map(|i| format!("row {i}")).collect()
    }

    #[test]
    fn region_appends_then_rewrites_only_changes() {
        let mut r = Region::default();
        let (out, gone) = r.diff(&rows(3), 24);
        assert_eq!(gone, 0);
        assert!(out.starts_with(term::HIDE));
        assert_eq!(out.matches("\r\n").count(), 3);
        assert_eq!(r.diff(&rows(3), 24).0, "", "nothing changed, nothing written");
        let mut next = rows(3);
        next[1] = "changed".into();
        let (out, _) = r.diff(&next, 24);
        // Up two (from the parking line to row 1), rewrite, back down.
        assert_eq!(out, "\x1b[2A\rchanged\x1b[K\x1b[2B\r");
        assert!(!out.contains("row 0") && !out.contains("row 2"));
    }

    #[test]
    fn region_grows_and_shrinks() {
        let mut r = Region::default();
        r.diff(&rows(2), 24);
        let (out, _) = r.diff(&rows(4), 24);
        assert_eq!(out, "\rrow 2\x1b[K\r\nrow 3\x1b[K\r\n");
        let (out, _) = r.diff(&rows(1), 24);
        assert_eq!(out, "\x1b[3A\r\x1b[J");
        assert_eq!(r.drawn.len(), 1);
    }

    #[test]
    fn region_lets_rows_scroll_away() {
        let mut r = Region::default();
        let (_, gone) = r.diff(&rows(10), 5);
        assert_eq!(gone, 6, "a 5-row terminal keeps 4 rows in reach");
        assert_eq!(r.drawn, rows(10)[6..].to_vec());
        assert_eq!(r.wipe(80), "\x1b[4A\r\x1b[J");
        let mut r = Region::default();
        r.diff(&["x".repeat(50)], 24);
        assert_eq!(r.wipe(20), "\x1b[3A\r\x1b[J", "a 50-column row reflows into 3 lines of 20");
    }

    fn state(caps: Caps, banner: bool) -> State {
        State {
            caps,
            live: caps.live(),
            banner,
            title: Some("Onboarding".into()),
            t0: Instant::now(),
            committed: Vec::new(),
            tasks: Vec::new(),
            next_id: 0,
            region: Region::default(),
            skip: 0,
            cols: caps.width as usize,
            height: 40,
            band_frozen: None,
            finished: false,
            paused: false,
        }
    }

    fn task(id: u64, label: &str) -> TaskSt {
        TaskSt { id, label: label.into(), detail: None, prog: None, t0: Instant::now(), plain_last: String::new(), plain_decile: None }
    }

    #[test]
    fn live_compose_layout() {
        let mut st = state(Caps::rich(100), true);
        st.committed.push(Row::Step(Step::ok("signed in").detail("demo").took(Duration::from_millis(300))));
        st.tasks.push(task(0, "scanning your home"));
        let mut up = task(1, "uploading");
        up.prog = Some(Prog { done: 10 << 20, total: 40 << 20, bytes: true, first: Instant::now() - Duration::from_secs(3), mark: (Instant::now(), 10 << 20), rate: 2.0 * (1 << 20) as f64 });
        st.tasks.push(up);
        let rows = st.compose(true);
        // air, band, wordmark, gap, title, gap, step, two tasks
        assert_eq!(rows.len(), 1 + brand::BAND_H + 1 + 1 + 2 + 1 + 2);
        let plain: Vec<String> = rows.iter().map(|r| strip(r)).collect();
        assert!(plain[brand::BAND_H + 1].contains("PTXP  the Platinum Experience"));
        assert_eq!(plain[brand::BAND_H + 3], "  Onboarding");
        let step = &plain[brand::BAND_H + 5];
        let scan = &plain[brand::BAND_H + 6];
        let upl = &plain[brand::BAND_H + 7];
        assert!(step.starts_with("  ✓ signed in"));
        assert!(UNICODE.spinner.iter().any(|s| scan.starts_with(&format!("  {s} scanning your home"))), "{scan}");
        // Steps and tasks share the label column.
        assert_eq!(width(&step[..step.find("demo").unwrap()]), 4 + LABEL_W + 2);
        assert_eq!(width(&scan[..scan.find("scanning").unwrap()]), 4);
        assert!(upl.contains("10.0 MB / 40.0 MB"), "{upl}");
        assert!(upl.ends_with("2.0 MB/s · 15 s"), "{upl}");
        assert!(rows.iter().all(|r| width(r) < 100));
        // Without tasks (pause, finish) the tasks are gone.
        assert_eq!(st.compose(false).len(), rows.len() - 2);
    }

    #[test]
    fn frozen_band_stops_moving() {
        let mut st = state(Caps::rich(100), true);
        st.band_frozen = Some(brand::CONDENSE + 3);
        let a = st.compose(false);
        st.t0 -= Duration::from_secs(5);
        assert_eq!(a, st.compose(false));
    }

    #[test]
    fn narrow_terminals_get_the_wordmark_only() {
        let st = state(Caps::rich(40), true);
        let rows = st.compose(false);
        assert!(strip(&rows[0]).trim_start().starts_with("PTXP"));
        assert!(rows.iter().all(|r| width(r) <= 40 || strip(r).starts_with("   PTXP")));
    }

    #[test]
    fn no_banner_uses_the_header() {
        let st = state(Caps::rich(100), false);
        assert_eq!(strip(&st.compose(false)[0]), "  ptxp · Onboarding");
    }

    #[test]
    fn rate_and_eta() {
        let mut p = Prog { done: 0, total: 100, bytes: false, first: Instant::now(), mark: (Instant::now(), 0), rate: 0.0 };
        assert_eq!(rate_eta(&p), None, "no rate yet");
        p.rate = 10.0;
        assert_eq!(rate_eta(&p), None, "too early to say");
        p.first -= Duration::from_secs(2);
        p.done = 50;
        assert_eq!(rate_eta(&p).as_deref(), Some("10/s · 5.0 s"));
        p.done = 100;
        assert_eq!(rate_eta(&p).as_deref(), Some("10/s"));
        assert_eq!(strip(&count_bar(3, 4, &Caps::rich(80))).trim_start_matches(['█', '░', '▏', '▎', '▍', '▌', '▋', '▊', '▉']), "  3 / 4");
        assert_eq!(count_bar(3, 4, &Caps::plain()), "75% 3 / 4");
    }

    #[test]
    fn ended_tasks_become_steps() {
        crate::CAPTURE.with(|c| *c.borrow_mut() = Some(String::new()));
        let s = Screen::start_with(ScreenOpts::default(), Caps::plain());
        let t = s.task("box main");
        let t2 = t.clone();
        drop(t);
        t2.warn("slow");
        assert!(s.st().tasks.is_empty());
        let out = crate::CAPTURE.with(|c| c.borrow_mut().take().unwrap());
        assert!(out.starts_with("  !  box main") && out.contains("slow"), "{out}");
        let _ = Status::Ok;
    }
}
