use super::brand::*;
use super::*;
use std::collections::HashMap;

fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
    let m: HashMap<String, String> = pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
    move |k| m.get(k).cloned()
}

/// What `f` wrote to stderr on this thread.
fn captured(f: impl FnOnce()) -> String {
    CAPTURE.with(|c| *c.borrow_mut() = Some(String::new()));
    f();
    CAPTURE.with(|c| c.borrow_mut().take().unwrap_or_default())
}

const PLAIN: Caps = Caps::plain();
const RICH: Caps = Caps::rich(100);

// ── caps ─────────────────────────────────────────────────────────────────────

#[test]
fn caps_terminal() {
    let c = Caps::from_env(&env(&[("TERM", "xterm-256color"), ("LANG", "en_US.UTF-8")]), true, true, Some(120));
    assert!(c.tty && c.color && c.unicode && c.animate && !c.truecolor);
    assert_eq!(c.width, 120);
    assert!(c.live());
    let c = Caps::from_env(&env(&[("TERM", "xterm-256color"), ("COLORTERM", "truecolor")]), true, true, None);
    assert!(c.truecolor);
    assert_eq!(c.width, 80);
    let c = Caps::from_env(&env(&[("TERM_PROGRAM", "iTerm.app")]), true, false, Some(90));
    assert!(c.truecolor && !c.stdin_tty);
}

#[test]
fn caps_no_color_keeps_unicode_drops_animation() {
    let c = Caps::from_env(&env(&[("NO_COLOR", "1"), ("LANG", "en_US.UTF-8")]), true, true, Some(80));
    assert!(c.tty && !c.color && c.unicode && !c.animate && !c.truecolor);
    // An empty NO_COLOR does not count (no-color.org).
    let c = Caps::from_env(&env(&[("NO_COLOR", ""), ("LANG", "C.UTF-8")]), true, true, Some(80));
    assert!(c.color);
}

#[test]
fn caps_ci_and_no_anim_keep_color() {
    for e in [&[("CI", "true")][..], &[("PTXP_NO_ANIM", "1")][..]] {
        let c = Caps::from_env(&env(e), true, true, Some(80));
        assert!(c.color && !c.animate && !c.live(), "{e:?}");
    }
    let c = Caps::from_env(&env(&[("CI", "false")]), true, true, Some(80));
    assert!(c.animate);
}

#[test]
fn caps_dumb_and_pipes_are_plain() {
    let c = Caps::from_env(&env(&[("TERM", "dumb"), ("LANG", "en_US.UTF-8")]), true, true, Some(80));
    assert!(!c.color && !c.unicode && !c.animate);
    let c = Caps::from_env(&env(&[("LANG", "en_US.UTF-8")]), false, false, None);
    assert!(!c.tty && !c.color && !c.unicode && !c.animate);
    // A recorder over a pipe can keep color, never animation.
    let c = Caps::from_env(&env(&[("FORCE_COLOR", "1"), ("LANG", "en_US.UTF-8")]), false, false, None);
    assert!(c.color && c.unicode && !c.animate);
}

#[test]
fn caps_locale() {
    let c = Caps::from_env(&env(&[("LANG", "C")]), true, true, None);
    assert!(!c.unicode);
    // LC_ALL wins over LANG.
    let c = Caps::from_env(&env(&[("LC_ALL", "en_US.UTF-8"), ("LANG", "C")]), true, true, None);
    assert!(c.unicode);
    let c = Caps::from_env(&env(&[("LC_ALL", "C"), ("LANG", "en_US.UTF-8")]), true, true, None);
    assert!(!c.unicode);
    let c = Caps::from_env(&env(&[("COLUMNS", "132")]), false, false, None);
    assert_eq!(c.width, 132);
}

// ── palette ──────────────────────────────────────────────────────────────────

#[test]
fn sgr_by_caps() {
    assert_eq!(sgr(Tone::Accent, &PLAIN), "");
    assert_eq!(sgr(Tone::Text, &RICH), "");
    assert_eq!(sgr(Tone::Strong, &RICH), "\x1b[1m");
    assert_eq!(sgr(Tone::Accent, &RICH), "\x1b[38;2;110;190;255m");
    let c256 = Caps { truecolor: false, ..RICH };
    assert_eq!(sgr(Tone::Accent, &c256), "\x1b[38;5;75m");
    assert_eq!(sgr(Tone::Dim, &c256), "\x1b[38;5;245m");
    assert_eq!(sgr(Tone::Faint, &c256), "\x1b[38;5;239m");
    assert_eq!(tint(Tone::Dim, "x", &PLAIN), "x");
    assert_eq!(tint(Tone::Dim, "x", &RICH), "\x1b[38;2;140;140;150mx\x1b[0m");
    assert_eq!(tint(Tone::Dim, "", &RICH), "");
}

#[test]
fn glyph_sets() {
    assert_eq!(glyphs_for(&PLAIN).ok, "ok");
    assert_eq!(glyphs_for(&RICH).ok, "✓");
    for g in [&UNICODE, &ASCII] {
        assert!(!g.spinner.is_empty());
    }
    assert!(ASCII.spinner.iter().chain([ASCII.ok, ASCII.fail, ASCII.bar_full, ASCII.arrow].iter()).all(|s| s.is_ascii()));
}

// ── formatting ───────────────────────────────────────────────────────────────

#[test]
fn bytes() {
    assert_eq!(fmt_bytes(0), "0 B");
    assert_eq!(fmt_bytes(512), "512 B");
    assert_eq!(fmt_bytes(1023), "1023 B");
    assert_eq!(fmt_bytes(1024), "1.0 KB");
    assert_eq!(fmt_bytes(1536), "1.5 KB");
    assert_eq!(fmt_bytes(34 << 20), "34 MB");
    assert_eq!(fmt_bytes(10_200 << 10), "10 MB");
    assert_eq!(fmt_bytes((107u64 << 30) / 10), "10.7 GB");
    assert_eq!(fmt_bytes(250 << 30), "250 GB");
    // Rounds up through a unit boundary instead of printing 1024.0 KB.
    assert_eq!(fmt_bytes((1 << 20) - 10), "1.0 MB");
    assert!(fmt_bytes(u64::MAX).ends_with("PB"));
    assert_eq!(fmt_bytes_fixed(12 << 20), "12.0 MB");
    assert_eq!(fmt_bytes_fixed(100), "100 B");
}

#[test]
fn durations() {
    let ms = Duration::from_millis;
    assert_eq!(fmt_duration(ms(0)), "0 ms");
    assert_eq!(fmt_duration(ms(40)), "40 ms");
    assert_eq!(fmt_duration(ms(340)), "0.3 s");
    assert_eq!(fmt_duration(ms(1_200)), "1.2 s");
    assert_eq!(fmt_duration(ms(9_960)), "10 s");
    assert_eq!(fmt_duration(ms(12_000)), "12 s");
    assert_eq!(fmt_duration(ms(184_000)), "3 min 04 s");
    assert_eq!(fmt_duration(ms(3_720_000)), "1 h 02 min");
}

#[test]
fn display_width() {
    assert_eq!(width(""), 0);
    assert_eq!(width("abc"), 3);
    assert_eq!(width("\x1b[1mabc\x1b[0m"), 3);
    assert_eq!(width("\x1b[38;2;1;2;3m研究\x1b[0m"), 4);
    assert_eq!(width("✓ ok"), 4);
    // OSC 8 hyperlinks are invisible.
    assert_eq!(width("\x1b]8;;https://platinum.dev\x1b\\link\x1b]8;;\x1b\\"), 4);
    assert_eq!(width("\x1b]0;title\x07x"), 1);
    assert_eq!(strip("\x1b[1ma\x1b[0mb"), "ab");
}

#[test]
fn truncation() {
    assert_eq!(truncate("hello", 5), "hello");
    assert_eq!(truncate("hello", 4), "hel…");
    assert_eq!(truncate("hello", 1), "…");
    assert_eq!(truncate("hello", 0), "");
    // SGR survives and is closed.
    let t = truncate("\x1b[1mhello world\x1b[0m", 6);
    assert_eq!(strip(&t), "hello…");
    assert!(t.starts_with("\x1b[1m") && t.ends_with(RESET));
    assert_eq!(width(&t), 6);
    // Never half a wide character.
    let t = truncate("研究研究", 4);
    assert_eq!(t, "研…");
    assert!(width(&t) <= 4);
    for w in 0..12 {
        assert!(width(&truncate("a研b究c研d", w)) <= w);
    }
}

// ── steps, bars, notes ───────────────────────────────────────────────────────

#[test]
fn step_plain_lines() {
    let s = Step::ok("signed in").detail("demo@platinum.dev").took(Duration::from_millis(340));
    let line = s.render(&PLAIN, 20);
    assert!(line.starts_with(&format!("  ok {:<20}  demo@platinum.dev", "signed in")), "{line:?}");
    assert!(line.ends_with("0.3 s"));
    assert_eq!(width(&line), 80, "timing right-aligns to the line width");
    assert_eq!(Step::fail("x").render(&PLAIN, 0), "  x  x");
    assert_eq!(Step::info("tip").detail("d").render(&PLAIN, 0), "     tip  d");
    assert!(!line.contains('\x1b'));
}

#[test]
fn step_rich_lines() {
    let line = Step::ok("signed in").detail("d").took(Duration::from_secs(2)).render(&RICH, 20);
    assert!(line.starts_with("  \x1b[38;2;110;190;255m✓\x1b[0m signed in"), "{line:?}");
    assert_eq!(width(&line), 80);
    // Warn and Err color only the glyph.
    let w = Step::warn("gcloud").render(&RICH, 0);
    assert_eq!(w, "  \x1b[38;2;245;180;80m!\x1b[0m gcloud");
    // A narrow terminal cuts the detail, never past the width.
    let narrow = RICH.at_width(30);
    let l = Step::ok("uploading").detail("a very long detail that will not fit at all").took(Duration::from_secs(3)).render(&narrow, 12);
    assert!(width(&l) < 30, "{}", strip(&l));
    assert!(strip(&l).contains('…'));
}

#[test]
fn bars() {
    assert_eq!(bar(16 << 20, 40 << 20, 20, &PLAIN), "40% 16.0 MB / 40.0 MB");
    assert_eq!(bar(5, 0, 20, &PLAIN), "5 B");
    assert_eq!(bar(80, 40, 20, &PLAIN), "100% 40 B / 40 B");
    for (d, t) in [(0u64, 100u64), (1, 100), (37, 100), (99, 100), (100, 100), (1, 3)] {
        let b = bar(d, t, 20, &RICH);
        let cells: String = strip(&b).chars().take(20).collect();
        assert_eq!(width(&cells), 20, "{d}/{t}: {b:?}");
        assert!(strip(&b)[cells.len()..].starts_with("  "));
    }
    // Eighths: 1/16 of 20 cells = 1.25 cells -> one full cell and a quarter.
    assert!(strip(&bar(1, 16, 20, &RICH)).starts_with("█▎░"));
    assert!(strip(&bar(100, 100, 20, &RICH)).starts_with(&"█".repeat(20)));
    let ascii = Caps { unicode: false, ..RICH };
    assert!(strip(&bar(1, 2, 10, &ascii)).starts_with("#####....."));
}

#[test]
fn notes_and_errors() {
    assert_eq!(note_line(&PLAIN, "aside"), "  .  aside");
    assert_eq!(warn_line(&PLAIN, "careful"), "  !  careful");
    assert_eq!(error_line(&PLAIN, "box main is failed-start", Some("ptxp up main")), "  x  box main is failed-start\n     -> ptxp up main");
    assert_eq!(error_line(&RICH, "e", Some("fix")), "  \x1b[38;2;248;113;113m✗\x1b[0m e\n    \x1b[38;2;140;140;150m→\x1b[0m fix");
    assert_eq!(error_line(&PLAIN, "e", None), "  x  e");
    assert_eq!(step::header_for(&PLAIN, "status", Some("2 boxes")), "  ptxp . status  2 boxes");
}

#[test]
fn lines_sink_prints_each_distinct_status_once() {
    let out = captured(|| {
        for m in ["a", "a", "b", "b", "a"] {
            Lines.status(m);
        }
    });
    assert_eq!(out, "a\nb\na\n");
}

// ── table ────────────────────────────────────────────────────────────────────

#[test]
fn table_layout() {
    let mut t = Table::new(["NAME", "CPU", "NOTE"]).align(1, Align::Right);
    t.row(["main", "4", "fine"]);
    t.row(["研究", "16", ""]);
    t.row(["x"]);
    let s = t.render(&PLAIN);
    assert_eq!(s, "  NAME  CPU  NOTE\n  main    4  fine\n  研究   16\n  x");
    // Cells may carry SGR; widths ignore it. The header is Dim.
    let mut t = Table::new(["A", "B"]);
    t.row([tint(Tone::Accent, "running", &RICH).as_str(), "z"]);
    let s = t.render(&RICH);
    let lines: Vec<&str> = s.lines().collect();
    assert!(lines[0].starts_with("  \x1b[38;2;140;140;150mA\x1b[0m"));
    assert_eq!(strip(lines[1]), "  running  z");
    assert_eq!(strip(lines[0]), "  A        B");
    assert_eq!(Table::new(["only"]).render(&PLAIN), "  only");
    assert_eq!(Table::default().render(&PLAIN), "");
}

// ── the brand ────────────────────────────────────────────────────────────────

#[test]
fn mark_is_rectangular() {
    for row in MARK {
        assert_eq!(row.chars().count(), MARK_W);
    }
    const { assert!(INDENT + MARK_W < MIN_WIDTH) };
    assert_eq!(BAND_H, 6);
}

fn mark_cells() -> Vec<(usize, usize, char)> {
    let mut v = Vec::new();
    for (y, row) in MARK.iter().enumerate() {
        for (x, ch) in row.chars().enumerate() {
            if ch != ' ' {
                v.push((INDENT + x, 1 + y, ch));
            }
        }
    }
    v
}

#[test]
fn field_is_deterministic_and_sized() {
    for w in [0, 1, 10, 47, 48, 80, 96, 200] {
        for f in [0, 3, CONDENSE, 40, 1000, u32::MAX / 2] {
            let a = field(f, w);
            assert_eq!(a, field(f, w));
            assert_eq!(a.len(), BAND_H);
            assert!(a.iter().all(|r| r.len() == w));
        }
    }
}

#[test]
fn field_condenses_into_the_mark() {
    let cells = mark_cells();
    let w = 90;
    // Frame 0: the ghost of every letter, nothing landed.
    let f0 = field(0, w);
    let landed = |c: &Vec<Vec<Cell>>| cells.iter().filter(|(x, y, _)| matches!(c[*y][*x].layer, Layer::Mark | Layer::Spark)).count();
    assert_eq!(landed(&f0), 0);
    let ghosts = cells.iter().filter(|(x, y, _)| f0[*y][*x].layer == Layer::Ghost).count();
    assert!(ghosts * 10 >= cells.len() * 9, "{ghosts} of {}", cells.len());
    // Landing only ever adds cells.
    let mut prev = 0;
    for f in 0..=CONDENSE {
        let n = landed(&field(f, w));
        assert!(n >= prev, "frame {f}: {n} < {prev}");
        prev = n;
    }
    // From CONDENSE on, the whole mark, exactly.
    for f in [CONDENSE, CONDENSE + 1, 77, 5000] {
        let c = field(f, w);
        for (x, y, ch) in &cells {
            assert_eq!(c[*y][*x], Cell { ch: *ch, layer: Layer::Mark, pri: 8 }, "frame {f} at {x},{y}");
        }
        // ...and nothing else inside the letters' box.
        for (y, row) in c.iter().enumerate().take(5).skip(1) {
            for (x, cell) in row.iter().enumerate().skip(INDENT).take(MARK_W) {
                let l = cell.layer;
                assert!(l == Layer::Mark || l == Layer::Empty, "frame {f} at {x},{y}: {l:?}");
            }
        }
    }
}

#[test]
fn right_letters_land_first() {
    let cells = mark_cells();
    let first_landing = |x: usize, y: usize| (0..=CONDENSE).find(|f| field(*f, 90)[y][x].layer != Layer::Ghost && matches!(field(*f, 90)[y][x].layer, Layer::Mark | Layer::Spark)).unwrap();
    let mean = |pred: &dyn Fn(usize) -> bool| {
        let v: Vec<u32> = cells.iter().filter(|(x, _, _)| pred(*x)).map(|(x, y, _)| first_landing(*x, *y)).collect();
        v.iter().sum::<u32>() as f32 / v.len() as f32
    };
    let left = mean(&|x| x < INDENT + 10);
    let right = mean(&|x| x >= INDENT + 26);
    assert!(right < left, "right {right} vs left {left}");
}

#[test]
fn field_moves_and_particles_fly() {
    let w = 90;
    let flying = |f| field(f, w).iter().flatten().filter(|c| c.layer == Layer::Trace).count();
    assert!((1..CONDENSE).any(|f| flying(f) > 5));
    assert_ne!(field(CONDENSE + 10, w), field(CONDENSE + 11, w), "the settled field still breathes");
}

#[test]
fn still_has_nothing_in_motion() {
    for f in [0, 4, CONDENSE + 20, 300] {
        let s = still(f, 90);
        assert!(s.iter().flatten().all(|c| !matches!(c.layer, Layer::Trace | Layer::Spark | Layer::Ghost) && c.ch != '━'));
        for (x, y, ch) in mark_cells() {
            assert_eq!(s[y][x].ch, ch);
        }
    }
}

#[test]
fn rows_render_per_caps() {
    let w = 90;
    for f in [0, 5, CONDENSE + 4, CONDENSE + 30] {
        let plain = rows(f, w, &Caps { color: false, ..RICH });
        assert_eq!(plain.len(), BAND_H);
        for r in &plain {
            assert!(!r.contains('\x1b'));
            assert!(width(r) <= w);
        }
        let rich = rows(f, w, &RICH);
        for (r, p) in rich.iter().zip(&plain) {
            assert_eq!(strip(r), *p, "colour never changes the text");
            if !p.is_empty() {
                assert!(r.ends_with(RESET));
            }
        }
        assert!(rich.iter().any(|r| r.contains("38;2;")));
        let c256 = rows(f, w, &Caps { truecolor: false, ..RICH });
        assert!(c256.iter().all(|r| !r.contains("38;2;")) && c256.iter().any(|r| r.contains("38;5;")));
        let ascii = rows(f, w, &Caps { unicode: false, ..RICH });
        assert!(ascii.iter().all(|r| strip(r).is_ascii()));
    }
    // The mark is drawn bold, top row brightest.
    let r = rows(CONDENSE, w, &RICH);
    assert!(r[1].contains("\x1b[0;1;38;2;238;240;245m██"));
}

#[test]
fn glint_sweeps_after_the_mark_forms() {
    let w = 90;
    let lit = |f| rows(f, w, &RICH)[1..5].iter().any(|r| r.contains("255;255;255") || r.contains("250;251;255"));
    assert!(!lit(CONDENSE));
    assert!((CONDENSE..CONDENSE + 40).any(lit));
    assert!(!rows_still(CONDENSE + 16, w, &RICH).iter().any(|r| r.contains("255;255;255")));
}

#[test]
fn wordmark_and_block() {
    assert_eq!(wordmark(&PLAIN), "PTXP  the Platinum Experience . cloud-first development");
    assert_eq!(strip(&wordmark(&RICH)), "PTXP  the Platinum Experience · cloud-first development");
    // Narrow or colorless: the wordmark line only.
    assert_eq!(block(0, true, 40, &RICH).len(), 1);
    assert_eq!(block(0, true, 120, &PLAIN).len(), 1);
    let b = block(0, true, 120, &RICH);
    assert_eq!(b.len(), BAND_H + 2);
    assert!(b.iter().all(|r| width(r) <= MAX_W));
    assert_eq!(band_width(200), MAX_W);
    assert_eq!(band_width(60), 59);
}

#[test]
fn splash_in_plain_mode_prints_once() {
    // The test process's caps are not live (no terminal under cargo test
    // capture, or CI): the wordmark, title and subtitle as lines.
    if caps().live() {
        return;
    }
    let out = captured(|| splash("Welcome", "sub", Duration::from_secs(5)).unwrap());
    assert!(strip(&out).contains("PTXP  the Platinum Experience"));
    assert!(out.contains("Welcome") && out.contains("sub"));
    assert!(!out.contains('\r'));
}

// ── plain screens ────────────────────────────────────────────────────────────

#[test]
fn plain_screen_prints_lines() {
    let out = captured(|| {
        let s = Screen::start_with(ScreenOpts { banner: true, title: Some("Onboarding".into()) }, PLAIN);
        let t = s.task("scanning");
        t.set("100 files");
        t.set("100 files");
        t.set("200 files");
        t.ok(Some("2 kinds"));
        let u = s.task("uploading");
        for d in (0..=1000u64).step_by(7) {
            u.bar(d << 10, 1000 << 10);
        }
        u.bar(1000 << 10, 1000 << 10);
        u.fail("network");
        let gone = s.task("dropped");
        gone.set("");
        drop(gone);
        s.step(Step::warn("gcloud").detail("none"));
        s.line("verbatim");
        s.finish();
    });
    assert!(!out.contains('\r') && !out.contains('\x1b'), "{out:?}");
    let lines: Vec<&str> = out.lines().collect();
    assert!(lines[0].contains("PTXP  the Platinum Experience"));
    assert!(out.contains("\n  Onboarding\n"));
    assert_eq!(out.matches("100 files").count(), 1);
    assert_eq!(out.matches("200 files").count(), 1);
    assert!(lines.iter().any(|l| l.starts_with("  ok scanning") && l.contains("2 kinds")));
    // A bar prints at most every 10 %.
    let bars = lines.iter().filter(|l| l.contains("uploading") && l.contains('%')).count();
    assert!((10..=11).contains(&bars), "{bars} bar lines");
    assert!(out.contains("100% 1000.0 KB / 1000.0 KB"));
    assert!(lines.iter().any(|l| l.starts_with("  x  uploading") && l.contains("network")));
    assert!(!out.contains("dropped"));
    assert!(out.contains("  !  gcloud"));
    assert!(out.ends_with("verbatim\n"));
}

#[test]
fn eprintln_above_without_a_screen() {
    assert_eq!(captured(|| eprintln_above("hello").unwrap()), "hello\n");
}

#[test]
fn task_elapsed_and_sink() {
    let out = captured(|| {
        let s = Screen::start_with(ScreenOpts::default(), PLAIN);
        let t = s.task("t");
        let sink: &dyn Sink = &t;
        sink.status("working");
        sink.progress(1, 2);
        sink.step(Step::ok("sub"));
        assert!(t.elapsed() < Duration::from_secs(5));
        t.clear();
    });
    assert!(out.contains("working") && out.contains("50% 1 B / 2 B") && out.contains("ok sub"));
}

// ── prompts ──────────────────────────────────────────────────────────────────

mod prompts {
    use super::*;
    use crate::prompt::*;

    #[test]
    fn confirm_keys() {
        assert_eq!(confirm_key(true, Key::Enter), Flow::Done(true));
        assert_eq!(confirm_key(false, Key::Enter), Flow::Done(false));
        assert_eq!(confirm_key(false, Key::Char('Y')), Flow::Done(true));
        assert_eq!(confirm_key(true, Key::Char('n')), Flow::Done(false));
        assert_eq!(confirm_key(true, Key::Char('x')), Flow::More);
        assert_eq!(confirm_key(true, Key::Esc), Flow::Cancel);
        assert_eq!(confirm_key(true, Key::Interrupt), Flow::Cancel);
    }

    fn typed(keys: &[Key]) -> (Input, Flow<String>) {
        let mut i = Input::default();
        let mut last = Flow::More;
        for k in keys {
            last = i.key(*k);
        }
        (i, last)
    }

    fn chars(s: &str) -> Vec<Key> {
        s.chars().map(Key::Char).collect()
    }

    #[test]
    fn line_editing() {
        let (i, _) = typed(&chars("main"));
        assert_eq!(i.text(), "main");
        let (i, _) = typed(&[chars("mian").as_slice(), &[Key::Left, Key::Left, Key::Backspace, Key::Right, Key::Char('i')]].concat());
        assert_eq!(i.text(), "main");
        let (i, _) = typed(&[chars("hello big world").as_slice(), &[Key::KillWord]].concat());
        assert_eq!(i.text(), "hello big ");
        let (i, _) = typed(&[chars("hello big  ").as_slice(), &[Key::KillWord]].concat());
        assert_eq!(i.text(), "hello ");
        let (i, _) = typed(&[chars("abc").as_slice(), &[Key::Left, Key::Kill]].concat());
        assert_eq!((i.text().as_str(), i.pos), ("c", 0));
        let (i, _) = typed(&[chars("ab").as_slice(), &[Key::Home, Key::Delete, Key::End, Key::Char('研')]].concat());
        assert_eq!(i.text(), "b研");
        let (_, f) = typed(&[chars("x").as_slice(), &[Key::Enter]].concat());
        assert_eq!(f, Flow::Done("x".into()));
        let (_, f) = typed(&[Key::Esc]);
        assert_eq!(f, Flow::Cancel);
        // Backspace at the start and control characters do nothing.
        let (i, _) = typed(&[Key::Backspace, Key::Char('\u{7}'), Key::Delete]);
        assert_eq!(i.text(), "");
    }

    #[test]
    fn select_keys() {
        let mut s = Select { idx: 0, n: 3 };
        assert_eq!(s.key(Key::Up), Flow::More);
        assert_eq!(s.idx, 2, "wraps");
        s.key(Key::Char('j'));
        assert_eq!(s.idx, 0);
        s.key(Key::Down);
        assert_eq!(s.key(Key::Enter), Flow::Done(1));
        assert_eq!(s.key(Key::Char('3')), Flow::Done(2));
        assert_eq!(s.key(Key::Char('9')), Flow::More, "no ninth choice");
        assert_eq!(s.key(Key::Esc), Flow::Cancel);
        let mut e = Select { idx: 0, n: 0 };
        assert_eq!(e.key(Key::Down), Flow::More);
        assert_eq!(e.key(Key::Enter), Flow::More);
    }

    #[test]
    fn multi_keys() {
        let mut m = Multi { idx: 0, on: vec![false, true, false] };
        m.key(Key::Char(' '));
        assert_eq!(m.on, vec![true, true, false]);
        m.key(Key::Char('a'));
        assert_eq!(m.on, vec![true, true, true]);
        m.key(Key::Char('a'));
        assert_eq!(m.on, vec![false, false, false]);
        m.key(Key::Char('2'));
        assert_eq!((m.idx, m.on.clone()), (1, vec![false, true, false]));
        m.key(Key::Down);
        m.key(Key::Char('x'));
        assert_eq!(m.key(Key::Enter), Flow::Done(vec![false, true, true]));
    }

    #[test]
    fn renders() {
        assert_eq!(render_confirm(&PLAIN, "Go?", true), "  ?  Go? (Y/n)");
        assert_eq!(strip(&render_confirm(&RICH, "Go?", false)), "  ? Go? (y/N)");
        let mut i = Input::default();
        let (l, col) = render_input(&RICH, "Name", Some("main"), &i, false);
        assert_eq!(strip(&l), "  ? Name  main");
        assert_eq!(col, 10, "the cursor sits where typing starts, on the placeholder");
        for c in "secret".chars() {
            i.key(Key::Char(c));
        }
        let (l, col) = render_input(&RICH, "Token", None, &i, true);
        assert_eq!(strip(&l), "  ? Token  ••••••");
        assert!(!l.contains("secret"));
        assert_eq!(col, 11 + 6);
        // Long input scrolls to keep the cursor in view.
        let narrow = RICH.at_width(30);
        let mut long = Input::default();
        for c in "abcdefghijklmnopqrstuvwxyz0123456789".chars() {
            long.key(Key::Char(c));
        }
        let (l, col) = render_input(&narrow, "Q", None, &long, false);
        assert!(width(&l) <= 30, "{}", strip(&l));
        assert!(col <= 30);
        assert!(strip(&l).ends_with('9'));
        let choices = [Choice::new("one").hint("1"), Choice::new("two")];
        let s = render_select(&PLAIN, "Pick", &choices, 1);
        assert_eq!(s.len(), 4);
        assert_eq!(s[1], "      1 one  1");
        assert_eq!(s[2], "    > 2 two");
        let m = render_multi(&RICH, "Pick", &choices, &Multi { idx: 0, on: vec![true, false] });
        assert_eq!(strip(&m[1]), "    › ● one  1");
        assert_eq!(strip(&m[2]), "      ○ two");
        assert_eq!(strip(&answered(&RICH, "Pick", "one")), format!("  ✓ {:<20}  one", "Pick"));
    }

    #[test]
    fn summaries() {
        let c: Vec<Choice> = ["a", "b", "c", "d", "e"].iter().map(|s| Choice::new(*s)).collect();
        assert_eq!(summary(&c, &[false; 5]), "none");
        assert_eq!(summary(&c, &[true; 5]), "all");
        assert_eq!(summary(&c, &[true, false, true, false, false]), "a, c");
        assert_eq!(summary(&c, &[true, true, true, true, false]), "a, b, +2");
    }

    #[test]
    fn disabled_prompts_need_input() {
        disable();
        assert!(!possible());
        assert!(matches!(confirm("q", true), Err(PromptError::NoInput)));
        assert!(matches!(ask("q", None), Err(PromptError::NoInput)));
        assert!(matches!(secret("q"), Err(PromptError::NoInput)));
        assert!(matches!(select("q", &[Choice::new("a")], 0), Err(PromptError::NoInput)));
        assert!(matches!(multi("q", &[Choice::new("a")], &[]), Err(PromptError::NoInput)));
        assert!(PromptError::NoInput.to_string().contains("--yes"));
    }
}

// ── the gallery ──────────────────────────────────────────────────────────────

#[test]
fn gallery_renders_everywhere() {
    for w in [30u16, 48, 80, 100, 240] {
        let g = gallery(&RICH.at_width(w));
        assert!(g.contains("PTXP"));
        let p = gallery(&PLAIN.at_width(w));
        assert!(!p.contains('\x1b'));
    }
}

#[test]
fn notices_and_errors_wrap_with_a_hanging_indent() {
    let s = "  ! home changes reach other boxes in about 1-3 s (node share is off for your org)";
    let rows = crate::wrap(s, 40, crate::hanging(s));
    assert!(rows.len() > 1 && rows.iter().all(|r| crate::width(r) <= 40), "{rows:?}");
    assert!(rows[0].starts_with("  ! home") && rows[1].starts_with("    ") && !rows[1].starts_with("     "), "{rows:?}");
    assert_eq!(crate::strip(&rows.join(" ")).split_whitespace().collect::<Vec<_>>(), s.split_whitespace().collect::<Vec<_>>(), "nothing lost");
    // A word longer than a row is split, never cut.
    let long = format!("  x {}", "a".repeat(100));
    let rows = crate::wrap(&long, 30, 4);
    assert_eq!(rows.iter().map(|r| r.matches('a').count()).sum::<usize>(), 100);
    assert!(rows.iter().all(|r| crate::width(r) <= 30));
    // Fits: untouched.
    assert_eq!(crate::wrap("  ✓ short", 40, 4), vec!["  ✓ short".to_string()]);
}

#[test]
fn a_finished_step_wraps_its_detail() {
    let caps = Caps { tty: true, width: 50, ..Caps::plain() };
    let s = Step::warn("Doctor").detail("Failed to log in to github.com account marko (/home/dev/.config/gh/hosts.yml) because the token is invalid");
    let rows = s.render_rows(&caps, 20);
    assert!(rows.len() > 1 && rows.iter().all(|r| crate::width(r) <= 49), "{rows:?}");
    assert!(crate::strip(&rows.join(" ")).contains("token is invalid"));
}

/// install.sh plays the binary's own band: its copy of the frames is this
/// code's (`PTXP_BLESS=1 cargo test -p ptxp-ui installer` rewrites it).
#[test]
fn the_installer_plays_the_same_band() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../install.sh");
    let text = std::fs::read_to_string(&path).unwrap();
    let (begin, end) = ("# >>> ptxp brand frames >>>\n", "# <<< ptxp brand frames <<<");
    let a = text.find(begin).expect("the frames block") + begin.len();
    let b = text.find(end).expect("the frames block's end");
    let frames = brand::installer_frames();
    assert!(!frames.contains('\''), "single-quoted in sh");
    let want = format!("ptxp_frames='{frames}'\n");
    if std::env::var("PTXP_BLESS").as_deref() == Ok("1") {
        std::fs::write(&path, format!("{}{want}{}", &text[..a], &text[b..])).unwrap();
        return;
    }
    assert!(text[a..b] == want, "install.sh's band drifted from brand::installer_frames: PTXP_BLESS=1 cargo test -p ptxp-ui installer");
    // The frozen frame is the still the binary leaves on screen.
    let caps = Caps::plain();
    let still: Vec<String> = brand::rows_still(brand::INSTALLER_FRAMES - 1, brand::INSTALLER_W, &caps);
    let s_rows: Vec<&str> = frames.lines().filter_map(|l| l.strip_prefix("S ")).map(|l| l.split('\t').next().unwrap_or("")).collect();
    assert_eq!(s_rows.len(), brand::BAND_H);
    for (a, b) in s_rows.iter().zip(&still) {
        assert_eq!(a.trim_end(), b.trim_end());
    }
}

mod pick {
    use crate::prompt::{Pick, PickKey, PickOption};
    use crate::Caps;

    fn yn(default_new: bool) -> Pick {
        Pick { question: "main is busy · cpu 92% — open this window on a new box?".into(), options: vec![PickOption::new('y', ""), PickOption::new('n', "")], default: if default_new { 0 } else { 1 } }
    }

    #[test]
    fn two_options_read_as_y_n_with_the_default_upper() {
        let caps = Caps::plain().at_width(120);
        assert_eq!(yn(true).keys_text(), "[Y/n]");
        assert_eq!(yn(false).keys_text(), "[y/N]");
        let l = yn(true).render(&caps);
        assert!(l.ends_with("open this window on a new box? [Y/n]"), "{l}");
        assert!(!l.contains('\n') && !l.contains('\r'));
    }

    #[test]
    fn labelled_options_list_their_keys() {
        let p = Pick { question: "main is busy — open this window on".into(), options: vec![PickOption::new('1', "main-2 (running)"), PickOption::new('2', "main-3 (asleep)"), PickOption::new('y', "new"), PickOption::new('n', "main")], default: 2 };
        assert_eq!(p.keys_text(), "1 main-2 (running) · 2 main-3 (asleep) · Y new · n main");
    }

    #[test]
    fn keys_pick_and_enter_takes_the_default() {
        let p = yn(true);
        assert_eq!(p.key(b"\r"), PickKey::Done(0));
        assert_eq!(p.key(b"n"), PickKey::Done(1));
        assert_eq!(p.key(b"N"), PickKey::Done(1));
        assert_eq!(p.key(b"Y"), PickKey::Done(0));
        assert_eq!(p.key(b"x"), PickKey::Ignore);
        assert_eq!(p.key(b"\x1b[A"), PickKey::Ignore, "an arrow is no answer");
        assert_eq!(p.key(b"\x03"), PickKey::Cancel);
        assert_eq!(yn(false).key(b"\n"), PickKey::Done(1));
    }

    #[test]
    fn a_long_question_keeps_its_ask() {
        let p = Pick { question: "e2e-newwin-main is busy · cpu 100% · mem 8% · 0 sessions — open this window on".into(), options: vec![PickOption::new('1', "e2e-newwin-main-1 (idle)"), PickOption::new('y', "new"), PickOption::new('n', "e2e-newwin-main")], default: 1 };
        let l = p.render(&Caps::plain().at_width(110));
        assert!(crate::width(&l) <= 110, "{l}");
        assert!(l.contains("… — open this window on 1 e2e-newwin-main-1 (idle) · Y new · n e2e-newwin-main"), "{l}");
    }

    #[test]
    fn a_narrow_window_cuts_the_question_never_the_keys() {
        let caps = Caps::plain().at_width(40);
        let l = yn(true).render(&caps);
        assert!(crate::width(&l) <= 40, "{l}");
        assert!(l.ends_with("[Y/n]"), "{l}");
    }
}
