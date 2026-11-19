//! Questions on stderr, answers from the terminal. Every prompt fails with
//! [`PromptError::NoInput`] when stdin is not a terminal or `--no-input` is
//! set, so callers choose the default explicitly instead of hanging.
//!
//! On a terminal each prompt is a small state machine fed keys in raw mode
//! and redrawn in place; once answered it collapses into a [`Step`] line
//! (`✓ question  answer`). Plain caps (`--plain`, `TERM=dumb`) ask the same
//! questions as cooked lines. A live [`crate::Screen`] is paused meanwhile.

use crate::step::{compose, front, glyph_cell};
use crate::{glyphs_for, pad, term, tint, truncate, width, write_err, Caps, Step, Tone};
use std::io;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Debug)]
pub enum PromptError {
    NoInput,
    /// Ctrl-C (or the input ended).
    Interrupted,
    /// Esc: back out of this prompt only; the caller returns to where it was.
    Back,
    Io(io::Error),
}

impl std::fmt::Display for PromptError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PromptError::NoInput => f.write_str("a question needs a terminal (pass --yes, or the flags it asks for)"),
            PromptError::Interrupted => f.write_str("interrupted"),
            PromptError::Back => f.write_str("back"),
            PromptError::Io(e) => write!(f, "{e}"),
        }
    }
}
impl std::error::Error for PromptError {}

impl From<io::Error> for PromptError {
    fn from(e: io::Error) -> PromptError {
        PromptError::Io(e)
    }
}

static DISABLED: AtomicBool = AtomicBool::new(false);

/// Forbid prompts for the rest of the process (`--no-input`).
pub fn disable() {
    DISABLED.store(true, Ordering::SeqCst);
}

/// A prompt can be asked: not disabled, stdin and stderr are terminals.
pub fn possible() -> bool {
    !DISABLED.load(Ordering::SeqCst) && term::isatty(0) && term::isatty(2)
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

// ── keys and state machines (pure; the tests drive these) ────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Key {
    Char(char),
    Enter,
    Esc,
    Interrupt,
    Backspace,
    Delete,
    Left,
    Right,
    Up,
    Down,
    Home,
    End,
    Tab,
    /// Ctrl-U: clear the line.
    Kill,
    /// Ctrl-W: delete the word before the cursor.
    KillWord,
    Other,
}

/// What a key did to a prompt.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Flow<T> {
    More,
    Done(T),
    Cancel,
}

pub(crate) fn confirm_key(default: bool, k: Key) -> Flow<bool> {
    match k {
        Key::Char('y' | 'Y') => Flow::Done(true),
        Key::Char('n' | 'N') => Flow::Done(false),
        Key::Enter => Flow::Done(default),
        Key::Esc | Key::Interrupt => Flow::Cancel,
        _ => Flow::More,
    }
}

/// A line editor: chars, cursor movement, Backspace/Delete, Ctrl-U, Ctrl-W.
#[derive(Clone, Debug, Default)]
pub(crate) struct Input {
    pub(crate) buf: Vec<char>,
    pub(crate) pos: usize,
}

impl Input {
    pub(crate) fn text(&self) -> String {
        self.buf.iter().collect()
    }

    pub(crate) fn key(&mut self, k: Key) -> Flow<String> {
        match k {
            Key::Char(c) if !c.is_control() => {
                self.buf.insert(self.pos, c);
                self.pos += 1;
            }
            Key::Backspace if self.pos > 0 => {
                self.pos -= 1;
                self.buf.remove(self.pos);
            }
            Key::Delete if self.pos < self.buf.len() => {
                self.buf.remove(self.pos);
            }
            Key::Left => self.pos = self.pos.saturating_sub(1),
            Key::Right => self.pos = (self.pos + 1).min(self.buf.len()),
            Key::Home => self.pos = 0,
            Key::End => self.pos = self.buf.len(),
            Key::Kill => {
                self.buf.drain(..self.pos);
                self.pos = 0;
            }
            Key::KillWord => {
                let mut i = self.pos;
                while i > 0 && self.buf[i - 1] == ' ' {
                    i -= 1;
                }
                while i > 0 && self.buf[i - 1] != ' ' {
                    i -= 1;
                }
                self.buf.drain(i..self.pos);
                self.pos = i;
            }
            Key::Enter => return Flow::Done(self.text()),
            Key::Esc | Key::Interrupt => return Flow::Cancel,
            _ => {}
        }
        Flow::More
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Select {
    pub(crate) idx: usize,
    pub(crate) n: usize,
}

impl Select {
    pub(crate) fn key(&mut self, k: Key) -> Flow<usize> {
        if self.n == 0 {
            return if matches!(k, Key::Esc | Key::Interrupt) { Flow::Cancel } else { Flow::More };
        }
        match k {
            Key::Up | Key::Char('k') => self.idx = (self.idx + self.n - 1) % self.n,
            Key::Down | Key::Char('j') | Key::Tab => self.idx = (self.idx + 1) % self.n,
            Key::Home => self.idx = 0,
            Key::End => self.idx = self.n - 1,
            Key::Char(c @ '1'..='9') => {
                let i = c as usize - '1' as usize;
                if i < self.n {
                    self.idx = i;
                    return Flow::Done(i);
                }
            }
            Key::Enter => return Flow::Done(self.idx),
            Key::Esc | Key::Interrupt => return Flow::Cancel,
            _ => {}
        }
        Flow::More
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Multi {
    pub(crate) idx: usize,
    pub(crate) on: Vec<bool>,
}

impl Multi {
    pub(crate) fn key(&mut self, k: Key) -> Flow<Vec<bool>> {
        let n = self.on.len();
        match k {
            Key::Up | Key::Char('k') if n > 0 => self.idx = (self.idx + n - 1) % n,
            Key::Down | Key::Char('j') | Key::Tab if n > 0 => self.idx = (self.idx + 1) % n,
            Key::Char(' ') | Key::Char('x') if n > 0 => self.on[self.idx] = !self.on[self.idx],
            Key::Char('a') => {
                let all = self.on.iter().all(|b| *b);
                self.on.iter_mut().for_each(|b| *b = !all);
            }
            Key::Char(c @ '1'..='9') => {
                let i = c as usize - '1' as usize;
                if i < n {
                    self.idx = i;
                    self.on[i] = !self.on[i];
                }
            }
            Key::Enter => return Flow::Done(self.on.clone()),
            Key::Esc | Key::Interrupt => return Flow::Cancel,
            _ => {}
        }
        Flow::More
    }
}

// ── rendering (pure) ─────────────────────────────────────────────────────────

/// `  ? question` with the Accent `?`.
fn ask_front(caps: &Caps, question: &str) -> String {
    format!("  {} {}", glyph_cell("?", Tone::Accent, caps), tint(Tone::Strong, question, caps))
}

pub(crate) fn render_confirm(caps: &Caps, question: &str, default: bool) -> String {
    let yn = if default { "Y/n" } else { "y/N" };
    format!("{} {}", ask_front(caps, question), tint(Tone::Dim, &format!("({yn})"), caps))
}

/// The input line and the cursor's display column. Long input scrolls so
/// the cursor stays in view; a secret shows one `•` per character.
pub(crate) fn render_input(caps: &Caps, question: &str, default: Option<&str>, input: &Input, secret: bool) -> (String, usize) {
    let head = ask_front(caps, question);
    let mask = if caps.unicode { '•' } else { '*' };
    let shown: Vec<char> = if secret { vec![mask; input.buf.len()] } else { input.buf.clone() };
    let mut line = format!("{head}  ");
    let start = width(&line);
    if shown.is_empty() {
        if let Some(d) = default.filter(|d| !d.is_empty()) {
            line.push_str(&tint(Tone::Faint, d, caps));
        }
        return (line, start);
    }
    let room = (caps.width as usize).saturating_sub(start + 2).max(8);
    let cw = |c: &char| unicode_width::UnicodeWidthChar::width(*c).unwrap_or(0);
    // Window the text so the cursor is visible.
    let mut lo = 0;
    while shown[lo..input.pos].iter().map(cw).sum::<usize>() >= room {
        lo += 1;
    }
    let mut vis = String::new();
    let mut used = 0;
    for c in &shown[lo..] {
        if used + cw(c) > room {
            break;
        }
        vis.push(*c);
        used += cw(c);
    }
    line.push_str(&vis);
    let col = start + shown[lo..input.pos].iter().map(cw).sum::<usize>();
    (line, col)
}

pub(crate) fn render_select(caps: &Caps, question: &str, choices: &[Choice], idx: usize) -> Vec<String> {
    let g = glyphs_for(caps);
    let pointer = if caps.unicode { "›" } else { ">" };
    let lw = choices.iter().map(|c| width(&c.label)).max().unwrap_or(0);
    let mut out = vec![ask_front(caps, question)];
    for (i, c) in choices.iter().enumerate() {
        let here = i == idx;
        let mark = if here { tint(Tone::Accent, pointer, caps) } else { " ".into() };
        let label = if here { tint(Tone::Strong, &c.label, caps) } else { c.label.clone() };
        let num = tint(Tone::Faint, &if i < 9 { format!("{}", i + 1) } else { " ".into() }, caps);
        let mut l = format!("    {mark} {num} {}", pad(&label, lw));
        if let Some(h) = &c.hint {
            l.push_str("  ");
            l.push_str(&tint(Tone::Dim, h, caps));
        }
        out.push(fit(caps, l));
    }
    out.push(fit(caps, format!("      {}", tint(Tone::Faint, &format!("↑↓ move {} enter choose {} esc cancel", g.dot, g.dot), caps))));
    if !caps.unicode {
        let last = out.len() - 1;
        out[last] = format!("      {}", tint(Tone::Faint, "up/down move . enter choose . esc cancel", caps));
    }
    out
}

pub(crate) fn render_multi(caps: &Caps, question: &str, choices: &[Choice], m: &Multi) -> Vec<String> {
    let g = glyphs_for(caps);
    let pointer = if caps.unicode { "›" } else { ">" };
    let lw = choices.iter().map(|c| width(&c.label)).max().unwrap_or(0);
    let mut out = vec![ask_front(caps, question)];
    for (i, c) in choices.iter().enumerate() {
        let here = i == m.idx;
        let on = m.on.get(i).copied().unwrap_or(false);
        let mark = if here { tint(Tone::Accent, pointer, caps) } else { " ".into() };
        let boxg = if on { tint(Tone::Accent, g.on, caps) } else { tint(Tone::Faint, g.off, caps) };
        let label = if here { tint(Tone::Strong, &c.label, caps) } else { c.label.clone() };
        let mut l = format!("    {mark} {boxg} {}", pad(&label, lw));
        if let Some(h) = &c.hint {
            l.push_str("  ");
            l.push_str(&tint(Tone::Dim, h, caps));
        }
        out.push(fit(caps, l));
    }
    let keys = if caps.unicode { "space toggle · a all · enter done · esc cancel" } else { "space toggle . a all . enter done . esc cancel" };
    out.push(format!("      {}", tint(Tone::Faint, keys, caps)));
    out
}

fn fit(caps: &Caps, l: String) -> String {
    if caps.tty {
        truncate(&l, (caps.width as usize).saturating_sub(1))
    } else {
        l
    }
}

/// The answered prompt as it stays on screen.
pub(crate) fn answered(caps: &Caps, question: &str, answer: &str) -> String {
    Step::ok(question).detail(answer).render(caps, crate::screen::label_w_active())
}

fn cancelled(caps: &Caps, question: &str) -> String {
    let g = glyphs_for(caps);
    compose(&front(g.skip, Tone::Dim, question, Tone::Dim, crate::screen::label_w_active(), caps), Some("cancelled"), true, None, caps)
}

// ── the terminal side ────────────────────────────────────────────────────────

fn key_of(e: crossterm::event::KeyEvent) -> Key {
    use crossterm::event::{KeyCode, KeyModifiers};
    let ctrl = e.modifiers.contains(KeyModifiers::CONTROL);
    match e.code {
        KeyCode::Char('c' | 'd') if ctrl => Key::Interrupt,
        KeyCode::Char('u') if ctrl => Key::Kill,
        KeyCode::Char('w') if ctrl => Key::KillWord,
        KeyCode::Char('a') if ctrl => Key::Home,
        KeyCode::Char('e') if ctrl => Key::End,
        KeyCode::Char('p') if ctrl => Key::Up,
        KeyCode::Char('n') if ctrl => Key::Down,
        KeyCode::Char('h') if ctrl => Key::Backspace,
        KeyCode::Char(_) if ctrl => Key::Other,
        KeyCode::Char(c) => Key::Char(c),
        KeyCode::Enter => Key::Enter,
        KeyCode::Esc => Key::Esc,
        KeyCode::Backspace => Key::Backspace,
        KeyCode::Delete => Key::Delete,
        KeyCode::Left => Key::Left,
        KeyCode::Right => Key::Right,
        KeyCode::Up => Key::Up,
        KeyCode::Down => Key::Down,
        KeyCode::Home => Key::Home,
        KeyCode::End => Key::End,
        KeyCode::Tab => Key::Tab,
        _ => Key::Other,
    }
}

/// The next key press, or a resize (`None`).
fn next_key() -> io::Result<Option<Key>> {
    use crossterm::event::{read, Event, KeyEventKind};
    loop {
        match read()? {
            Event::Key(k) if k.kind != KeyEventKind::Release => return Ok(Some(key_of(k))),
            Event::Resize(..) => return Ok(None),
            _ => {}
        }
    }
}

/// Caps for drawing a prompt now: the process's, at the current width.
fn caps_now() -> Caps {
    let c = *crate::caps();
    c.at_width(term::size(2).map_or(c.width, |s| s.0))
}

/// Rows a prompt redraws in place; the cursor parks on the last row (at the
/// input column of a one-line prompt).
struct Live {
    park: usize,
}

impl Live {
    fn top(&self) -> String {
        let mut s = String::from("\r");
        if self.park > 0 {
            s.push_str(&format!("\x1b[{}A", self.park));
        }
        s.push_str("\x1b[J");
        s
    }

    fn paint(&mut self, lines: &[String], cursor_col: Option<usize>) -> io::Result<()> {
        let mut s = self.top();
        s.push_str(&lines.join("\x1b[K\r\n"));
        s.push_str("\x1b[K\r");
        match cursor_col {
            Some(c) if c > 0 => s.push_str(&format!("\x1b[{c}C\x1b[?25h")),
            Some(_) => s.push_str("\x1b[?25h"),
            None => s.push_str("\x1b[?25l"),
        }
        self.park = lines.len().saturating_sub(1);
        write_err(&s)
    }

    /// Erase the drawing; the cursor where it began.
    fn clear(&mut self) -> io::Result<()> {
        let s = format!("{}\x1b[?25h", self.top());
        self.park = 0;
        write_err(&s)
    }

    /// Replace the drawing with its one-line answer and move below it.
    fn close(&mut self, line: &str) -> io::Result<()> {
        let mut s = self.top();
        s.push_str(line);
        s.push_str("\x1b[K\r\n\x1b[?25h");
        self.park = 0;
        write_err(&s)
    }
}

fn run<T>(
    question: &str,
    mut draw: impl FnMut(&Caps) -> (Vec<String>, Option<usize>),
    mut key: impl FnMut(Key) -> Flow<T>,
    answer: impl Fn(&T) -> String,
) -> Result<T, PromptError> {
    if !possible() {
        return Err(PromptError::NoInput);
    }
    crate::screen::paused(|| {
        let raw = term::Raw::on()?;
        let mut live = Live { park: 0 };
        let mut caps = caps_now();
        let (lines, col) = draw(&caps);
        live.paint(&lines, col)?;
        let out = loop {
            let Some(k) = next_key()? else {
                caps = caps_now();
                let (lines, col) = draw(&caps);
                live.paint(&lines, col)?;
                continue;
            };
            let esc = k == Key::Esc;
            match key(k) {
                Flow::More => {
                    let (lines, col) = draw(&caps);
                    live.paint(&lines, col)?;
                }
                Flow::Done(v) => {
                    live.close(&answered(&caps, question, &answer(&v)))?;
                    break Ok(v);
                }
                // Esc leaves no line: the caller redraws what it backed out to.
                Flow::Cancel if esc => {
                    live.clear()?;
                    break Err(PromptError::Back);
                }
                Flow::Cancel => {
                    live.close(&cancelled(&caps, question))?;
                    break Err(PromptError::Interrupted);
                }
            }
        };
        drop(raw);
        out
    })
}

/// Plain caps on a terminal: the question as a cooked line.
fn plain_caps() -> bool {
    let c = crate::caps();
    !c.tty || !c.unicode && !c.color
}

fn read_line(prompt: &str) -> Result<String, PromptError> {
    write_err(prompt)?;
    let mut s = String::new();
    if io::stdin().read_line(&mut s)? == 0 {
        return Err(PromptError::Interrupted);
    }
    Ok(s.trim_end_matches(['\n', '\r']).to_string())
}

/// `? question (Y/n)`; Enter takes `default`.
pub fn confirm(question: &str, default: bool) -> Result<bool, PromptError> {
    if !possible() {
        return Err(PromptError::NoInput);
    }
    if plain_caps() {
        let caps = *crate::caps();
        loop {
            let a = read_line(&format!("{} ", render_confirm(&caps, question, default)))?;
            match a.trim().to_ascii_lowercase().as_str() {
                "" => return Ok(default),
                "y" | "yes" => return Ok(true),
                "n" | "no" => return Ok(false),
                _ => {}
            }
        }
    }
    let q = question.to_string();
    run(question, |c| (vec![render_confirm(c, &q, default)], Some(width(&render_confirm(c, &q, default)) + 1)), |k| confirm_key(default, k), |v| if *v { "yes".into() } else { "no".into() })
}

/// A line of text; Enter takes `default` when there is one.
pub fn ask(question: &str, default: Option<&str>) -> Result<String, PromptError> {
    ask_(question, default, false)
}

/// A line of text shown as `•••` (a pasted token). Never echoed, never kept
/// on screen: the answered line says `hidden`.
pub fn secret(question: &str) -> Result<String, PromptError> {
    ask_(question, None, true)
}

fn ask_(question: &str, default: Option<&str>, secret: bool) -> Result<String, PromptError> {
    if !possible() {
        return Err(PromptError::NoInput);
    }
    let pick = |s: String| if s.is_empty() { default.unwrap_or("").to_string() } else { s };
    if plain_caps() && !secret {
        let caps = *crate::caps();
        let d = default.map(|d| format!(" [{d}]")).unwrap_or_default();
        return read_line(&format!("{}{d} ", ask_front(&caps, question))).map(pick);
    }
    let state = std::cell::RefCell::new(Input::default());
    let v = run(
        question,
        |c| {
            let (l, col) = render_input(c, question, default, &state.borrow(), secret);
            (vec![l], Some(col))
        },
        |k| state.borrow_mut().key(k),
        |v: &String| {
            if secret {
                "hidden".into()
            } else if v.is_empty() {
                default.unwrap_or("").into()
            } else {
                v.clone()
            }
        },
    )?;
    Ok(pick(v))
}

/// One of `choices` (arrows, j/k or its number; Enter), starting at `initial`.
pub fn select(question: &str, choices: &[Choice], initial: usize) -> Result<usize, PromptError> {
    if !possible() {
        return Err(PromptError::NoInput);
    }
    let initial = initial.min(choices.len().saturating_sub(1));
    if plain_caps() {
        let caps = *crate::caps();
        let mut s = ask_front(&caps, question);
        for (i, c) in choices.iter().enumerate() {
            s.push_str(&format!("\n    {}) {}{}", i + 1, c.label, c.hint.as_ref().map(|h| format!("  {h}")).unwrap_or_default()));
        }
        write_err(&format!("{s}\n"))?;
        loop {
            let a = read_line(&format!("    [1-{}, default {}] ", choices.len(), initial + 1))?;
            if a.trim().is_empty() {
                return Ok(initial);
            }
            if let Ok(n) = a.trim().parse::<usize>() {
                if (1..=choices.len()).contains(&n) {
                    return Ok(n - 1);
                }
            }
        }
    }
    let st = std::cell::RefCell::new(Select { idx: initial, n: choices.len() });
    run(question, |c| (render_select(c, question, choices, st.borrow().idx), None), |k| st.borrow_mut().key(k), |i| choices.get(*i).map(|c| c.label.clone()).unwrap_or_default())
}

/// Toggle each of `choices` (space), starting from `on`; Enter accepts.
pub fn multi(question: &str, choices: &[Choice], on: &[bool]) -> Result<Vec<bool>, PromptError> {
    if !possible() {
        return Err(PromptError::NoInput);
    }
    let start: Vec<bool> = (0..choices.len()).map(|i| on.get(i).copied().unwrap_or(false)).collect();
    if plain_caps() {
        let caps = *crate::caps();
        let mut cur = start;
        loop {
            let mut s = ask_front(&caps, question);
            for (i, c) in choices.iter().enumerate() {
                s.push_str(&format!("\n    [{}] {}) {}", if cur[i] { "x" } else { " " }, i + 1, c.label));
            }
            write_err(&format!("{s}\n"))?;
            let a = read_line("    numbers to toggle, enter to accept: ")?;
            if a.trim().is_empty() {
                return Ok(cur);
            }
            for n in a.split([',', ' ']).filter_map(|t| t.trim().parse::<usize>().ok()) {
                if (1..=cur.len()).contains(&n) {
                    cur[n - 1] = !cur[n - 1];
                }
            }
        }
    }
    let st = std::cell::RefCell::new(Multi { idx: 0, on: start });
    run(question, |c| (render_multi(c, question, choices, &st.borrow()), None), |k| st.borrow_mut().key(k), |v: &Vec<bool>| summary(choices, v))
}

/// `claude, codex, +3` — the chosen labels, short.
pub(crate) fn summary(choices: &[Choice], on: &[bool]) -> String {
    let picked: Vec<&str> = choices.iter().zip(on).filter(|(_, b)| **b).map(|(c, _)| c.label.as_str()).collect();
    match picked.len() {
        0 => "none".into(),
        n if n == choices.len() && n > 2 => "all".into(),
        n if n <= 3 => picked.join(", "),
        n => format!("{}, +{}", picked[..2].join(", "), n - 2),
    }
}

// ── one-key picks in a terminal someone else holds raw ───────────────────────

/// A one-line choice answered by a single key, for a caller that already
/// holds the terminal raw and reads its keys (a new window's attach): this
/// renders the line and maps keys; the caller does the IO and the timeout.
///
/// `  ? main is busy · cpu 92% · mem 81% — open this window on a new box? [Y/n]`
/// when no option has a label, else
/// `  ? main is busy · … — open this window on  1 main-2 (running) · Y new · n main`.
/// The default's key is upper case; Enter takes it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pick {
    pub question: String,
    pub options: Vec<PickOption>,
    pub default: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PickOption {
    /// A digit or a letter (matched case-insensitively).
    pub key: char,
    /// Empty: the option is only its key (`[Y/n]`).
    pub label: String,
}

impl PickOption {
    pub fn new(key: char, label: impl Into<String>) -> PickOption {
        PickOption { key, label: label.into() }
    }
}

/// What one key did to a [`Pick`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PickKey {
    /// The option at this index.
    Done(usize),
    /// Ctrl-C.
    Cancel,
    /// Any other key: still asking.
    Ignore,
}

impl Pick {
    fn shown_key(&self, i: usize) -> char {
        let k = self.options[i].key;
        if i == self.default {
            k.to_ascii_uppercase()
        } else {
            k.to_ascii_lowercase()
        }
    }

    /// The answer part: `[Y/n]` or `1 main-2 · Y new · n main`.
    pub fn keys_text(&self) -> String {
        if self.options.iter().all(|o| o.label.is_empty()) {
            let ks: Vec<String> = (0..self.options.len()).map(|i| self.shown_key(i).to_string()).collect();
            return format!("[{}]", ks.join("/"));
        }
        let parts: Vec<String> = (0..self.options.len()).map(|i| format!("{} {}", self.shown_key(i), self.options[i].label)).collect();
        parts.join(" · ")
    }

    /// One line, at most `caps.width` columns (it is redrawn with `\r`, so it
    /// must never wrap): the question is cut first, the keys never, and of
    /// the question its head before its ask (`… — open this window on`).
    pub fn render(&self, caps: &Caps) -> String {
        let keys = self.keys_text();
        let room = usize::from(caps.width).saturating_sub(width(&keys) + 6).max(8);
        let q = match self.question.rsplit_once(" — ") {
            Some((head, ask)) if width(&self.question) > room && width(ask) + 4 < room => {
                format!("{} — {ask}", truncate(head, room - width(ask) - 3))
            }
            _ => truncate(&self.question, room),
        };
        format!("{} {}", ask_front(caps, &q), tint(Tone::Dim, &keys, caps))
    }

    /// The bytes of one read from the terminal: the first key that answers.
    pub fn key(&self, input: &[u8]) -> PickKey {
        for &b in input {
            match b {
                b'\r' | b'\n' => return PickKey::Done(self.default.min(self.options.len().saturating_sub(1))),
                0x03 => return PickKey::Cancel,
                c if c.is_ascii_alphanumeric() => {
                    let c = (c as char).to_ascii_lowercase();
                    if let Some(i) = self.options.iter().position(|o| o.key.to_ascii_lowercase() == c) {
                        return PickKey::Done(i);
                    }
                }
                _ => {}
            }
        }
        PickKey::Ignore
    }
}
