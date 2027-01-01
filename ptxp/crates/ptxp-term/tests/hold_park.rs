//! Parking (founder, 2026-11-05): a session no window came to for a week
//! is saved and its holder ended; its window brings it back. The holder for
//! real, in its own process (it forks).

use ptxp_term::hold::agents::{Agent, Kind};
use ptxp_term::hold::record::{self, Record};
use ptxp_term::hold::*;
use std::io::Read;
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::Duration;

const DAY: u64 = 24 * 3600;

fn hello() -> Vec<u8> {
    vec![0, 200, 0, 24, 0]
}

fn real(p: &Path) -> String {
    std::fs::canonicalize(p).unwrap().to_string_lossy().into_owned()
}

fn wait_for(what: &str, f: impl Fn() -> bool) {
    let t0 = std::time::Instant::now();
    while !f() {
        assert!(t0.elapsed() < Duration::from_secs(20), "{what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// The DATA read from `c` until `done` (or 20 s).
fn read_until(c: &mut UnixStream, done: impl Fn(&str) -> bool) -> String {
    let (mut got, mut inbuf, mut buf) = (Vec::new(), Vec::new(), vec![0u8; 65536]);
    c.set_read_timeout(Some(Duration::from_millis(200))).unwrap();
    let t0 = std::time::Instant::now();
    while !done(&String::from_utf8_lossy(&got)) && t0.elapsed() < Duration::from_secs(20) {
        let k = match c.read(&mut buf) {
            Ok(0) => break,
            Ok(k) => k,
            Err(_) => continue,
        };
        inbuf.extend_from_slice(&buf[..k]);
        for (kind, p) in frames(&mut inbuf) {
            if kind == DATA {
                got.extend_from_slice(&p);
            }
        }
    }
    String::from_utf8_lossy(&got).into_owned()
}

fn clients_of(d: &Path, s: &str) -> String {
    std::fs::read_to_string(d.join(format!("{s}.clients"))).unwrap_or_default()
}

/// A session no window was attached to for 7 days is saved (scrollback
/// tail, directory, agent and resume command) and its holder ended; it is
/// still offered (marked saved); the machine's restore leaves it be; a
/// window that comes back gets it from the save, the resume command typed
/// as a restore does, and it is live again.
#[test]
fn a_session_no_window_came_to_for_a_week_is_saved_ended_and_comes_back() {
    std::env::set_var("SHELL", "/bin/sh");
    let d = tempfile::Builder::new().prefix("ptxp-hold-").tempdir_in("/tmp").unwrap();
    let recs = tempfile::tempdir().unwrap();
    let app = tempfile::tempdir().unwrap();
    let app_s = real(app.path());
    let id = "6f1c2b9e-0d4f-4a5e-9b1a-2c3d4e5f6a7b";
    let agent = Agent { kind: Kind::Claude, id: Some(id.into()), cwd: app_s.clone(), resume: format!("claude --resume {id}") };
    // A session the machine's restore brought back, its agent's resume typed.
    let r = Record { v: 1, session: "tab-p".into(), boot: "old".into(), cwd: app_s.clone(), agent: Some(agent), total: 7000, cols: 100, rows: 30, at: 1, ..Record::default() };
    record::save(recs.path(), &r, b"PARKED-MARK the old screen\r\n$ ").unwrap();
    assert_eq!(restore_all(d.path(), recs.path()), 1);
    let typed = format!("claude --resume {id}");
    {
        let mut w = connect(d.path(), "tab-p").unwrap();
        frame(&mut w, HELLO, &hello()).unwrap();
        let _ = read_until(&mut w, |o| o.contains(&typed));
    } // the window closes (its connection only: the session stays)
    wait_for("no window", || clients_of(d.path(), "tab-p") == "0");
    let now = activity::now();

    // A day short of a week: nothing happens.
    assert!(park_idle(d.path(), recs.path(), now + 6 * DAY, PARK_AFTER).is_empty());
    assert!(connect(d.path(), "tab-p").is_some());
    // A week on: saved, then ended.
    assert_eq!(park_idle(d.path(), recs.path(), now + 8 * DAY, PARK_AFTER), vec!["tab-p".to_string()]);
    assert!(connect(d.path(), "tab-p").is_none(), "its holder is gone");
    let (rec, tail) = record::load(recs.path(), "tab-p").expect("saved");
    assert!(rec.parked.is_some(), "{rec:?}");
    assert_eq!(rec.agent.as_ref().map(|a| a.resume.as_str()), Some(typed.as_str()), "the resume command is kept");
    assert!(String::from_utf8_lossy(&tail).contains("PARKED-MARK"), "the scrollback is kept");
    assert_eq!(saved(d.path(), recs.path()), vec![("tab-p".to_string(), rec.cwd.clone())], "listed as resumable");
    // The machine starting again does not bring it back by itself.
    assert_eq!(restore_all(d.path(), recs.path()), 0);
    assert!(connect(d.path(), "tab-p").is_none());

    // Its window comes back the way a window attaches.
    let o = HoldOpts { session: "tab-p".into(), cols: 100, rows: 30, dir: Some("/".into()), from: None, records: Some(recs.path().to_path_buf()) };
    let mut c = ensure(d.path(), &o).unwrap();
    frame(&mut c, HELLO, &hello()).unwrap();
    let out = read_until(&mut c, |o| o.contains(&typed) && o.contains("saved after a week"));
    assert!(out.contains("PARKED-MARK"), "the scrollback replayed: {out:?}");
    assert!(out.contains("saved after a week with no window") && out.contains("Claude Code was running here") && out.contains(&typed), "{out:?}");
    wait_for("live again: its record no longer says saved", || record::load(recs.path(), "tab-p").is_some_and(|(r, _)| r.parked.is_none()));
    assert!(saved(d.path(), recs.path()).is_empty());
    frame(&mut c, KILL, &[]).unwrap();
}

/// A window attached, one on its way in (connected, no hello yet), or one
/// that came after the cutoff (the server knows, whatever `.seen` says):
/// never parked, the same shell with its scrollback whole.
#[test]
fn a_session_a_window_is_on_is_never_parked() {
    std::env::set_var("SHELL", "/bin/sh");
    let d = tempfile::Builder::new().prefix("ptxp-hold-").tempdir_in("/tmp").unwrap();
    let recs = tempfile::tempdir().unwrap();
    let o = HoldOpts { session: "tab-w".into(), cols: 80, rows: 24, dir: Some("/".into()), from: None, records: Some(recs.path().to_path_buf()) };
    let mut w = ensure(d.path(), &o).unwrap();
    frame(&mut w, HELLO, &hello()).unwrap();
    frame(&mut w, DATA, b"echo W$((1+1))W\n").unwrap();
    let _ = read_until(&mut w, |o| o.contains("W2W"));
    let now = activity::now();
    assert!(park_idle(d.path(), recs.path(), now + 30 * DAY, PARK_AFTER).is_empty(), "a window is attached");
    drop(w);
    wait_for("no window", || clients_of(d.path(), "tab-w") == "0");
    // One on its way in: connected, not said hello yet.
    let arriving = connect(d.path(), "tab-w").unwrap();
    wait_for("it is there", || clients_of(d.path(), "tab-w") == "1");
    assert!(park_idle(d.path(), recs.path(), now + 30 * DAY, PARK_AFTER).is_empty(), "a window is arriving");
    drop(arriving);
    wait_for("gone", || clients_of(d.path(), "tab-w") == "0");
    // `.seen` says a month ago, but a window was here a moment ago.
    std::fs::write(d.path().join("tab-w.seen"), (now - 30 * DAY).to_string()).unwrap();
    assert!(park_idle(d.path(), recs.path(), now + 3600, PARK_AFTER).is_empty(), "the server's own clock of windows wins");
    let mut back = connect(d.path(), "tab-w").expect("still live");
    frame(&mut back, HELLO, &hello()).unwrap();
    frame(&mut back, DATA, b"echo B$((1+1))B\n").unwrap();
    let out = read_until(&mut back, |o| o.contains("B2B"));
    assert!(out.contains("W2W"), "the same shell, its scrollback whole: {out:?}");
    assert!(record::load(recs.path(), "tab-w").is_none_or(|(r, _)| r.parked.is_none()));
    frame(&mut back, KILL, &[]).unwrap();
}

/// The machine went down after the save and before the holder ended:
/// nothing is lost. The save is offered as saved, left alone by the
/// restore, and the window that comes back gets its session from it.
#[test]
fn a_crash_between_the_save_and_the_end_loses_nothing() {
    std::env::set_var("SHELL", "/bin/sh");
    let d = tempfile::Builder::new().prefix("ptxp-hold-").tempdir_in("/tmp").unwrap();
    let recs = tempfile::tempdir().unwrap();
    let r = Record { v: 1, session: "tab-x".into(), boot: "old".into(), cwd: "/".into(), total: 900, cols: 80, rows: 24, at: 5, parked: Some(5), ..Record::default() };
    record::save(recs.path(), &r, b"CRASH-MARK before the end\r\n$ ").unwrap();
    assert_eq!(saved(d.path(), recs.path()).len(), 1);
    assert_eq!(restore_all(d.path(), recs.path()), 0, "not started by the machine");
    let o = HoldOpts { session: "tab-x".into(), cols: 80, rows: 24, dir: Some("/".into()), from: Some(900), records: Some(recs.path().to_path_buf()) };
    let mut c = ensure(d.path(), &o).unwrap();
    frame(&mut c, HELLO, &hello()).unwrap();
    let out = read_until(&mut c, |o| o.contains("CRASH-MARK") && o.contains("saved after a week"));
    assert!(out.contains("CRASH-MARK") && out.contains("saved after a week"), "{out:?}");
    frame(&mut c, KILL, &[]).unwrap();
}
