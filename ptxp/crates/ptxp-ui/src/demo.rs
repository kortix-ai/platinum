//! `ptxp ui-demo` (hidden): every component, for screenshots and review.
//! Live on a terminal: the splash, then a mock onboarding on a [`Screen`]
//! with real prompts. Anywhere else: [`gallery`], every component drawn once.

use crate::brand::{self, CONDENSE};
use crate::prompt::{self, Choice};
use crate::step::{bar, compose, front, header_for, LABEL_W};
use crate::{caps, error_line, glyphs_for, note_line, prompt::PromptError, tint, warn_line, write_err, Align, Caps, Screen, ScreenOpts, Status, Step, Table, Tone};
use std::io;
use std::thread::sleep;
use std::time::Duration;

/// Every component rendered once under `caps`, as text.
pub fn gallery(caps: &Caps) -> String {
    let w = brand::band_width(caps.width as usize);
    let mut out: Vec<String> = Vec::new();
    let title = |out: &mut Vec<String>, t: &str| {
        out.push(String::new());
        out.push(tint(Tone::Faint, &format!("── {t} "), caps));
    };

    title(&mut out, "field: condensing");
    for f in [0, 3, 5, 7, CONDENSE] {
        out.push(tint(Tone::Faint, &format!("frame {f}"), caps));
        out.extend(brand::rows(f, w, caps));
    }
    title(&mut out, "field: settled, glint");
    out.extend(brand::rows(CONDENSE + 6, w, caps));
    title(&mut out, "field: frozen");
    out.extend(brand::block(CONDENSE + 30, false, caps.width as usize, caps));

    title(&mut out, "header");
    out.push(header_for(caps, "status", Some("2 boxes · home 10.7 GB")));

    title(&mut out, "steps");
    let steps = [
        Step::ok("signed in").detail("demo@platinum.dev").took(Duration::from_millis(340)),
        Step::ok("scanned your home").detail("21,402 files").took(Duration::from_millis(412)),
        Step::warn("gcloud").detail("no credentials found"),
        Step::fail("box main").detail("failed-start: image pull timed out").took(Duration::from_secs(64)),
        Step::new(Status::Skip, "repos").detail("none chosen"),
        Step::new(Status::Info, "tip").detail("ptxp attach opens a terminal on main"),
    ];
    for s in &steps {
        out.push(s.render(caps, LABEL_W));
    }

    title(&mut out, "tasks");
    let g = glyphs_for(caps);
    let spin = g.spinner[3 % g.spinner.len()];
    out.push(compose(&front(spin, Tone::Accent, "starting box main", Tone::Text, LABEL_W, caps), Some("provisioning"), true, Some("4s"), caps));
    let up = bar(172 << 20, 412 << 20, 20, caps);
    out.push(compose(&front(spin, Tone::Accent, "uploading home", Tone::Text, LABEL_W, caps), Some(&up), false, Some("38.2 MB/s · 6s"), caps));

    title(&mut out, "bars");
    for (d, t) in [(0u64, 1u64), (37, 100), (1, 3), (100, 100)] {
        out.push(format!("  {}", bar(d * (40 << 20) / t, 40 << 20, 20, caps)));
    }

    title(&mut out, "table");
    let mut t = Table::new(["NAME", "STATE", "CPU", "RAM", "REGION"]).align(2, Align::Right).align(3, Align::Right);
    t.row(["main", "running", "4", "8 GB", "eu-west"]);
    t.row(["bench-1", "stopped", "8", "16 GB", "eu-west"]);
    t.row(["研究", "sleeping", "2", "4 GB", "us-east"]);
    out.push(t.render(caps));

    title(&mut out, "prompts");
    out.push(prompt::render_confirm(caps, "Install the shell hook?", true));
    let mut input = prompt::Input::default();
    for c in "main".chars() {
        input.key(prompt::Key::Char(c));
    }
    out.push(prompt::render_input(caps, "Box name", Some("main"), &input, false).0);
    let sizes = sizes();
    out.extend(prompt::render_select(caps, "Box size", &sizes, 1));
    let kinds = kinds();
    out.extend(prompt::render_multi(caps, "What moves to your box?", &kinds, &prompt::Multi { idx: 2, on: vec![true, true, false, true] }));
    out.push(prompt::answered(caps, "What moves to your box?", &prompt::summary(&kinds, &[true, true, false, true])));

    title(&mut out, "notes");
    out.push(note_line(caps, "your computer stays on until ptxp stop; extra machines sleep after 30 idle minutes"));
    out.push(warn_line(caps, "node share is off: other boxes see home writes after a commit"));
    out.push(error_line(caps, "box main is failed-start: image pull timed out", Some("ptxp up main")));
    out.push(String::new());
    out.join("\n")
}

fn sizes() -> Vec<Choice> {
    vec![
        Choice::new("2 cpu · 4 GB").hint("light editing"),
        Choice::new("4 cpu · 8 GB").hint("most projects"),
        Choice::new("8 cpu · 16 GB").hint("monorepos, builds"),
    ]
}

fn kinds() -> Vec<Choice> {
    vec![
        Choice::new("Claude Code").hint("settings, skills, 30 days of sessions"),
        Choice::new("GitHub").hint("gh login, git identity"),
        Choice::new("AWS").hint("2 profiles"),
        Choice::new("shell").hint("history, aliases"),
    ]
}

/// Ok, or the prompt was skipped (no terminal / interrupted): the demo goes on.
fn soft<T>(r: Result<T, PromptError>) -> io::Result<Option<T>> {
    match r {
        Ok(v) => Ok(Some(v)),
        Err(PromptError::Io(e)) => Err(e),
        Err(_) => Ok(None),
    }
}

/// The hidden `ptxp ui-demo`.
pub fn demo() -> io::Result<()> {
    let c = *caps();
    if !c.live() {
        return write_err(&gallery(&c));
    }
    brand::splash("Welcome to PTXP", "your computer, in the cloud", Duration::from_millis(1200))?;
    let s = Screen::start(ScreenOpts { banner: true, title: Some("Onboarding".into()) });

    let t = s.task("signing in");
    sleep(Duration::from_millis(700));
    t.ok(Some("demo@platinum.dev"));

    let t = s.task("scanning your home");
    for n in (0..=21_402).step_by(1_337) {
        t.set(&format!("{n} files"));
        sleep(Duration::from_millis(45));
    }
    t.ok(Some("21,402 files · 11 kinds"));

    let t = s.task("building the box image");
    for d in ["base ubuntu 24.04", "agents", "runtimes", "tmux, zsh"] {
        t.set(d);
        sleep(Duration::from_millis(500));
    }
    t.ok(Some("pt-experience rev 3"));

    if prompt::possible() {
        let kinds = kinds();
        soft(prompt::multi("What moves to your box?", &kinds, &[true, true, false, true]))?;
        soft(prompt::select("Box size", &sizes(), 1))?;
        soft(prompt::ask("Box name", Some("main")))?;
        soft(prompt::confirm("Open every new terminal on the box?", true))?;
    }

    let t = s.task("uploading home");
    let total: u64 = 412 << 20;
    let mut done = 0u64;
    let mut speed = 6u64 << 20;
    while done < total {
        done = (done + speed / 12).min(total);
        speed = (speed + (2 << 20)).min(60 << 20);
        t.bar(done, total);
        sleep(Duration::from_millis(80));
    }
    t.ok(Some("412 MB · 3,118 missing blocks sent"));

    let boxes: Vec<_> = (1..=3).map(|i| (i, s.task(format!("forking main → bench-{i}")))).collect();
    let handles: Vec<_> = boxes
        .into_iter()
        .map(|(i, t)| {
            std::thread::spawn(move || {
                for p in ["committing", "copying metadata", "booting", "setup"] {
                    t.set(p);
                    sleep(Duration::from_millis(350 + i * 120));
                }
                if i == 3 {
                    t.warn("running, link not ready yet");
                } else {
                    t.ok(Some("running"));
                }
            })
        })
        .collect();
    for h in handles {
        let _ = h.join();
    }
    s.step(Step::new(Status::Skip, "repos").detail("none chosen"));
    s.step(Step::fail("doctor: aws").detail("no credentials on the box"));
    s.step(Step::new(Status::Info, "tip").detail("ptxp attach opens a terminal on main"));
    s.finish();

    let c = *caps();
    let mut t = Table::new(["NAME", "STATE", "CPU", "RAM", "REGION"]).align(2, Align::Right).align(3, Align::Right);
    t.row(["main", &tint(Tone::Accent, "running", &c), "4", "8 GB", "eu-west"]);
    for i in 1..=3 {
        t.row([format!("bench-{i}").as_str(), "running", "4", "8 GB", "eu-west"]);
    }
    write_err(&format!("\n{}\n\n", t.render(&c)))?;
    crate::note("your computer stays on until ptxp stop; extra machines sleep after 30 idle minutes");
    crate::warn("node share is off: other boxes see home writes after a commit");
    crate::error("box bench-3 has no link", Some("ptxp link bench-3"));
    Ok(())
}
