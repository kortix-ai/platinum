//! The command's screen, or nothing (`-o json`, `-q`): commands draw through
//! [`Ui`] and its [`Tk`] tasks either way, so a JSON run prints only data.

use ptxp_ui::{Screen, ScreenOpts, Sink, Step, Task};
use std::time::{Duration, Instant};

#[derive(Clone)]
pub struct Ui {
    screen: Option<Screen>,
}

impl Ui {
    /// A screen on stderr, unless `silent`.
    pub fn new(silent: bool, banner: bool, title: Option<String>) -> Ui {
        Ui { screen: (!silent).then(|| Screen::start(ScreenOpts { banner, title })) }
    }
    pub fn none() -> Ui {
        Ui { screen: None }
    }
    pub fn task(&self, label: impl Into<String>) -> Tk {
        Tk { task: self.screen.as_ref().map(|s| s.task(label)), t0: Instant::now() }
    }
    pub fn step(&self, s: Step) {
        if let Some(sc) = &self.screen {
            sc.step(s);
        }
    }
    pub fn line(&self, s: &str) {
        if let Some(sc) = &self.screen {
            sc.line(s);
        }
    }
    pub fn note(&self, s: &str) {
        self.line(&ptxp_ui::note_line(ptxp_ui::caps(), s));
    }
    pub fn warn(&self, s: &str) {
        self.line(&ptxp_ui::warn_line(ptxp_ui::caps(), s));
    }
    pub fn finish(&self) {
        if let Some(sc) = &self.screen {
            sc.finish();
        }
    }
    /// `f` owns the terminal meanwhile (a prompt, a child process).
    pub fn pause<R>(&self, f: impl FnOnce() -> R) -> R {
        match &self.screen {
            Some(sc) => sc.pause(f),
            None => f(),
        }
    }
    pub fn silent(&self) -> bool {
        self.screen.is_none()
    }
}

/// A task line, or a stopwatch when there is no screen.
#[derive(Clone)]
pub struct Tk {
    task: Option<Task>,
    t0: Instant,
}

impl Tk {
    /// A stopwatch that draws nothing.
    pub fn none() -> Tk {
        Tk { task: None, t0: Instant::now() }
    }
    pub fn set(&self, s: &str) {
        if let Some(t) = &self.task {
            t.set(s);
        }
    }
    pub fn set_label(&self, s: &str) {
        if let Some(t) = &self.task {
            t.set_label(s);
        }
    }
    pub fn ok(&self, detail: Option<&str>) {
        if let Some(t) = &self.task {
            t.ok(detail);
        }
    }
    pub fn warn(&self, detail: &str) {
        if let Some(t) = &self.task {
            t.warn(detail);
        }
    }
    pub fn fail(&self, detail: &str) {
        if let Some(t) = &self.task {
            t.fail(detail);
        }
    }
    pub fn clear(&self) {
        if let Some(t) = &self.task {
            t.clear();
        }
    }
    pub fn elapsed(&self) -> Duration {
        self.t0.elapsed()
    }
    pub fn ms(&self) -> u64 {
        self.t0.elapsed().as_millis() as u64
    }
}

impl Sink for Tk {
    fn status(&self, msg: &str) {
        self.set(msg);
    }
    fn progress(&self, done: u64, total: u64) {
        if let Some(t) = &self.task {
            t.bar(done, total);
        }
    }
    fn step(&self, s: Step) {
        if let Some(t) = &self.task {
            t.screen().step(s);
        }
    }
}

/// The first line of an error, for a task's detail.
pub fn short(e: &anyhow::Error) -> String {
    let s = match (e.downcast_ref::<ptxp_api::CliError>(), e.chain().find_map(|c| c.downcast_ref::<ptxp_api::ApiError>())) {
        (Some(c), _) => c.message.clone(),
        (None, Some(a)) => a.human(),
        _ => format!("{e:#}"),
    };
    s.lines().next().unwrap_or("").to_string()
}
