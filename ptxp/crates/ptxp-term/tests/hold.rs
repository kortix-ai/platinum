//! The holder for real, in its own process (it forks: no other test's
//! threads or fds around).

use ptxp_term::hold::*;
use std::io::Read;
use std::time::Duration;

/// A real session in a fixture dir: every byte of a burst, in order; a
/// reconnect from an offset gets exactly the rest; the end is announced.
#[test]
fn a_session_keeps_every_byte_and_resumes_from_an_offset() {
    let d = tempfile::Builder::new().prefix("ptxp-hold-").tempdir_in("/tmp").unwrap();
    let o = HoldOpts { session: "tab-t".into(), cols: 80, rows: 24, dir: Some("/".into()), from: None, records: None };
    std::env::set_var("SHELL", "/bin/sh");
    let mut c = ensure(d.path(), &o).unwrap();
    let mut hello = vec![0, 80, 0, 24, 0];
    frame(&mut c, HELLO, &hello).unwrap();
    frame(&mut c, DATA, b"stty -echo; i=0; while [ $i -lt 3000 ]; do i=$((i+1)); echo L$i; done; echo EN$((1+1))D\n").unwrap();
    let mut got = Vec::new();
    let mut inbuf = Vec::new();
    let mut start = None;
    let mut buf = vec![0u8; 65536];
    c.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
    while !String::from_utf8_lossy(&got).contains("EN2D\r\n") {
        let k = c.read(&mut buf).unwrap();
        assert!(k > 0, "{:?}", String::from_utf8_lossy(&got));
        inbuf.extend_from_slice(&buf[..k]);
        for (kind, p) in frames(&mut inbuf) {
            match kind {
                START => start = Some(u64::from_be_bytes(p[..8].try_into().unwrap())),
                DATA => got.extend_from_slice(&p),
                _ => {}
            }
        }
    }
    assert_eq!(start, Some(0));
    let text = String::from_utf8_lossy(&got);
    // The shell's prompt ("$ ", or "# " as root) can land in front of the
    // first line: it prints after the typed command's echo, not before it.
    let lines: Vec<&str> = text.split("\r\n").map(|l| l.trim_start_matches(['$', '#', ' '])).filter(|l| l.starts_with('L')).collect();
    assert_eq!(lines.len(), 3000, "every line, none dropped");
    if let Some((i, l)) = lines.iter().enumerate().find(|(i, l)| **l != format!("L{}", i + 1)) {
        panic!("line {i}: {l:?} (around: {:?})", &lines[i.saturating_sub(2)..(i + 3).min(lines.len())]);
    }
    drop(c);
    // Back from the middle: exactly what follows.
    let cut = got.len() as u64 / 2;
    let mut c = connect(d.path(), "tab-t").expect("the session outlived its client");
    hello = vec![0, 80, 0, 24, 1];
    hello.extend_from_slice(&cut.to_be_bytes());
    frame(&mut c, HELLO, &hello).unwrap();
    frame(&mut c, DATA, b"exit 3\n").unwrap();
    c.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
    let (mut again, mut exit) = (Vec::new(), None);
    while exit.is_none() {
        let k = c.read(&mut buf).unwrap();
        assert!(k > 0, "the server ended without an exit frame");
        inbuf.extend_from_slice(&buf[..k]);
        for (kind, p) in frames(&mut inbuf) {
            match kind {
                START => assert_eq!(u64::from_be_bytes(p[..8].try_into().unwrap()), cut),
                DATA => again.extend_from_slice(&p),
                EXIT => exit = Some(i32::from_be_bytes(p[..4].try_into().unwrap())),
                _ => {}
            }
        }
    }
    assert!(again.starts_with(&got[cut as usize..]), "resumes at the byte");
    assert_eq!(exit, Some(3));
    std::thread::sleep(Duration::from_millis(200));
    assert!(connect(d.path(), "tab-t").is_none(), "the server ends with its shell");
}

/// `ptxp hold --resize` sizes the session's PTY from another connection: the
/// shell sees it at once.
#[test]
fn a_resize_from_another_connection_sizes_the_pty() {
    let d = tempfile::Builder::new().prefix("ptxp-hold-").tempdir_in("/tmp").unwrap();
    let o = HoldOpts { session: "tab-r".into(), cols: 80, rows: 24, dir: Some("/".into()), from: None, records: None };
    std::env::set_var("SHELL", "/bin/sh");
    let mut c = ensure(d.path(), &o).unwrap();
    frame(&mut c, HELLO, &[0, 80, 0, 24, 0]).unwrap();
    let mut r = connect(d.path(), "tab-r").unwrap();
    frame(&mut r, RESIZE, &[0, 120, 0, 33]).unwrap();
    drop(r);
    std::thread::sleep(Duration::from_millis(200));
    frame(&mut c, DATA, b"stty size; echo S$((1+1))Z\n").unwrap();
    c.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
    let (mut got, mut inbuf, mut buf) = (Vec::new(), Vec::new(), vec![0u8; 65536]);
    while !String::from_utf8_lossy(&got).contains("S2Z") {
        let k = c.read(&mut buf).unwrap();
        assert!(k > 0);
        inbuf.extend_from_slice(&buf[..k]);
        for (kind, p) in frames(&mut inbuf) {
            if kind == DATA {
                got.extend_from_slice(&p);
            }
        }
    }
    assert!(String::from_utf8_lossy(&got).contains("33 120"), "{}", String::from_utf8_lossy(&got));
    frame(&mut c, KILL, &[]).unwrap();
}

// ── continuity: a session the machine took down comes back ──────────────────

use ptxp_term::hold::agents::{Agent, Kind};
use ptxp_term::hold::record::{self, Record};
use std::os::unix::net::UnixStream;
use std::path::Path;

/// Read frames from `c` until `done` says so over the DATA seen (or 20 s):
/// (START offset, DATA, exit code).
fn read_until(c: &mut UnixStream, done: impl Fn(&str) -> bool) -> (Option<u64>, String, Option<i32>) {
    read_for(c, done, Duration::from_secs(20))
}

fn read_for(c: &mut UnixStream, done: impl Fn(&str) -> bool, max: Duration) -> (Option<u64>, String, Option<i32>) {
    let (mut start, mut got, mut exit, mut inbuf, mut buf) = (None, Vec::new(), None, Vec::new(), vec![0u8; 65536]);
    c.set_read_timeout(Some(Duration::from_millis(200))).unwrap();
    let t0 = std::time::Instant::now();
    while !done(&String::from_utf8_lossy(&got)) && exit.is_none() && t0.elapsed() < max {
        let k = match c.read(&mut buf) {
            Ok(0) => break,
            Ok(k) => k,
            Err(_) => continue,
        };
        inbuf.extend_from_slice(&buf[..k]);
        for (kind, p) in frames(&mut inbuf) {
            match kind {
                START => start = Some(u64::from_be_bytes(p[..8].try_into().unwrap())),
                DATA => got.extend_from_slice(&p),
                EXIT => exit = Some(i32::from_be_bytes(p[..4].try_into().unwrap())),
                _ => {}
            }
        }
    }
    (start, String::from_utf8_lossy(&got).into_owned(), exit)
}

/// A window 200 columns wide (a typed line never wraps).
fn hello(from: Option<u64>) -> Vec<u8> {
    let mut h = vec![0, 200, 0, 24];
    match from {
        Some(f) => {
            h.push(1);
            h.extend_from_slice(&f.to_be_bytes());
        }
        None => h.push(0),
    }
    h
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

/// The machine restarted under a session that ran Claude Code in a
/// directory of its own: the next server under its name starts there, with
/// the old screen's tail, a note, the environment essentials (never anything
/// else), and `claude --resume <id>` typed at the prompt but not run.
#[test]
fn a_recorded_session_comes_back_in_its_directory_with_its_tail_and_the_agent_typed_not_run() {
    std::env::set_var("SHELL", "/bin/sh");
    let d = tempfile::Builder::new().prefix("ptxp-hold-").tempdir_in("/tmp").unwrap();
    let recs = tempfile::tempdir().unwrap();
    let work = tempfile::tempdir().unwrap();
    let app = work.path().join("my app");
    std::fs::create_dir_all(&app).unwrap();
    let app_s = real(&app);
    let id = "0f8fad5b-d9cb-469f-a165-70867728950e";
    let mut env = std::collections::BTreeMap::new();
    env.insert("NODE_ENV".to_string(), "staging".to_string());
    env.insert("SECRET_TOKEN".to_string(), "never".to_string());
    let r = Record {
        v: 1,
        session: "tab-c".into(),
        boot: "an-old-boot".into(),
        cwd: app_s.clone(),
        agent: Some(Agent { kind: Kind::Claude, id: Some(id.into()), cwd: app_s.clone(), resume: format!("claude --resume {id}") }),
        env,
        total: 5000,
        cols: 100,
        rows: 30,
        at: 1,
        ..Record::default()
    };
    record::save(recs.path(), &r, b"the old screen's last line\r\n$ ").unwrap();
    let o = HoldOpts { session: "tab-c".into(), cols: 80, rows: 24, dir: Some("/".into()), from: None, records: Some(recs.path().to_path_buf()) };
    // A window of the session before the restart reconnects at the offset it had.
    let mut c = ensure(d.path(), &o).unwrap();
    frame(&mut c, HELLO, &hello(Some(5000))).unwrap();
    let typed = format!("claude --resume {id}");
    let (start, out, _) = read_until(&mut c, |o| o.contains(&typed));
    assert!(start.unwrap() >= 1 << 40, "an offset of the new session's own block");
    assert!(!out.contains("the old screen's last line"), "it already shows that: {out:?}");
    assert!(out.contains("restarted: this window is back in") && out.contains("my app"), "{out:?}");
    assert!(out.contains("Claude Code was running here: its resume command is typed below, Enter runs it"), "{out:?}");
    assert!(out.contains(&typed), "typed at the prompt: {out:?}");
    // Not run: nothing answers it (claude does not exist here: sh would say so).
    let (_, more, _) = read_for(&mut c, |_| false, Duration::from_millis(1500));
    assert!(!more.contains("not found") && !out.contains("not found"), "the typed command ran: {more:?}");
    // One keypress (here: clear the line, then a probe) acts on it.
    frame(&mut c, DATA, b"\x15pwd; echo E=$NODE_ENV S=${SECRET_TOKEN:-none} Z$((1+1))Z\n").unwrap();
    let (_, out, _) = read_until(&mut c, |o| o.contains("Z2Z"));
    assert!(out.contains(&app_s), "in its directory: {out:?}");
    assert!(out.contains("E=staging S=none"), "the listed environment only: {out:?}");
    // A fresh window on it sees the old screen's tail first.
    let mut f = connect(d.path(), "tab-c").unwrap();
    frame(&mut f, HELLO, &hello(None)).unwrap();
    let (_, fresh, _) = read_until(&mut f, |o| o.contains("Z2Z"));
    assert!(fresh.starts_with("the old screen's last line"), "{fresh:?}");
    frame(&mut c, KILL, &[]).unwrap();
    wait_for("closed on purpose: its record goes", || record::load(recs.path(), "tab-c").is_none());
}

/// Only an end on purpose forgets a session: its shell exiting or its window
/// closed (KILL). A shell the machine killed (here SIGKILL) keeps its record.
#[test]
fn a_session_is_forgotten_only_when_it_ends_on_purpose() {
    std::env::set_var("SHELL", "/bin/sh");
    std::env::set_var("PTXP_HOLD_SAVE_MS", "200");
    let d = tempfile::Builder::new().prefix("ptxp-hold-").tempdir_in("/tmp").unwrap();
    let recs = tempfile::tempdir().unwrap();
    let start = |name: &str| {
        let o = HoldOpts { session: name.into(), cols: 90, rows: 20, dir: Some("/".into()), from: None, records: Some(recs.path().to_path_buf()) };
        let mut c = ensure(d.path(), &o).unwrap();
        frame(&mut c, HELLO, &hello(None)).unwrap();
        frame(&mut c, DATA, format!("echo hi-{name}\n").as_bytes()).unwrap();
        // Its echo and its output (a prompt may land in front of the output).
        let twice = |o: &str| o.matches(&format!("hi-{name}\r\n")).count() >= 2;
        let _ = read_until(&mut c, twice);
        wait_for("recorded once it had output", || record::load(recs.path(), name).is_some_and(|(_, t)| twice(&String::from_utf8_lossy(&t))));
        c
    };
    let mut a = start("tab-exit");
    frame(&mut a, DATA, b"exit 0\n").unwrap();
    assert_eq!(read_until(&mut a, |_| false).2, Some(0));
    assert!(record::load(recs.path(), "tab-exit").is_none(), "exited: forgotten (before the exit frame)");
    let mut b = start("tab-kill");
    frame(&mut b, KILL, &[]).unwrap();
    let _ = read_until(&mut b, |_| false);
    wait_for("closed: forgotten", || record::load(recs.path(), "tab-kill").is_none());
    let mut c = start("tab-crash");
    let pid: i32 = std::fs::read_to_string(d.path().join("tab-crash.pid")).unwrap().trim().parse().unwrap();
    unsafe { libc::kill(pid, libc::SIGKILL) };
    let _ = read_until(&mut c, |_| false);
    wait_for("its server is gone", || connect(d.path(), "tab-crash").is_none());
    assert!(record::load(recs.path(), "tab-crash").is_some(), "killed by something else: kept to come back");
    // And it does: the next server under its name (a window, or the machine's restore).
    assert_eq!(restore_all(d.path(), recs.path()), 1);
    let mut again = connect(d.path(), "tab-crash").unwrap();
    frame(&mut again, HELLO, &hello(None)).unwrap();
    let (_, out, _) = read_until(&mut again, |o| o.contains("hi-tab-crash") && o.contains("back in"));
    assert!(out.contains("this session's holder stopped") || out.contains("restarted"), "{out:?}");
    frame(&mut again, KILL, &[]).unwrap();
}

/// The machine started: `ptxp hold --restore` brings back every recorded
/// session that is not running, each in its directory, and leaves a running
/// one alone (one server per name, whoever starts it).
#[test]
fn restore_brings_back_every_recorded_session_once() {
    std::env::set_var("SHELL", "/bin/sh");
    let d = tempfile::Builder::new().prefix("ptxp-hold-").tempdir_in("/tmp").unwrap();
    let recs = tempfile::tempdir().unwrap();
    let dirs: Vec<_> = (0..3).map(|_| tempfile::tempdir().unwrap()).collect();
    for (i, dd) in dirs.iter().enumerate() {
        let r = Record { v: 1, session: format!("tab-{i}"), boot: "old".into(), cwd: real(dd.path()), total: 100, cols: 80, rows: 24, at: 1, ..Record::default() };
        record::save(recs.path(), &r, format!("window {i}\r\n").as_bytes()).unwrap();
    }
    assert_eq!(restore_all(d.path(), recs.path()), 3);
    assert_eq!(restore_all(d.path(), recs.path()), 0, "all running: nothing started twice");
    for (i, dd) in dirs.iter().enumerate() {
        let mut c = connect(d.path(), &format!("tab-{i}")).unwrap();
        frame(&mut c, HELLO, &hello(None)).unwrap();
        frame(&mut c, DATA, b"pwd; echo P$((1+1))P\n").unwrap();
        let (_, out, _) = read_until(&mut c, |o| o.contains("P2P"));
        assert!(out.starts_with(&format!("window {i}")), "its own tail: {out:?}");
        assert!(out.contains(&real(dd.path())), "its own directory: {out:?}");
        frame(&mut c, KILL, &[]).unwrap();
    }
}

/// On Linux the server reads the rest from /proc: the shell's directory, the
/// command in the foreground and, for an agent, its session: here a process
/// named `claude` with a transcript written since it started.
#[cfg(target_os = "linux")]
#[test]
fn the_server_records_the_directory_and_the_agent_in_the_foreground() {
    std::env::set_var("SHELL", "/bin/sh");
    let home = tempfile::tempdir().unwrap();
    std::env::set_var("HOME", home.path());
    let d = tempfile::Builder::new().prefix("ptxp-hold-").tempdir_in("/tmp").unwrap();
    let recs = tempfile::tempdir().unwrap();
    let work = tempfile::tempdir().unwrap();
    let app = real(work.path());
    let o = HoldOpts { session: "tab-a".into(), cols: 80, rows: 24, dir: Some("/".into()), from: None, records: Some(recs.path().to_path_buf()) };
    let mut c = ensure(d.path(), &o).unwrap();
    frame(&mut c, HELLO, &hello(None)).unwrap();
    frame(&mut c, DATA, format!("cd '{app}' && bash -c 'exec -a claude sleep 60'\n").as_bytes()).unwrap();
    std::thread::sleep(Duration::from_millis(500));
    let folder = home.path().join(".claude/projects").join(ptxp_term::hold::agents::claude_folder(&app));
    std::fs::create_dir_all(&folder).unwrap();
    let id = "5973b6c0-94b8-487b-a530-2aeb6098ae0e";
    std::fs::write(folder.join(format!("{id}.jsonl")), "{}\n").unwrap();
    // Recorded within the refresh (30 s); output makes it sooner.
    frame(&mut c, DATA, b"x").unwrap();
    wait_for("the agent recorded", || record::load(recs.path(), "tab-a").is_some_and(|(r, _)| r.agent.is_some()));
    let (r, _) = record::load(recs.path(), "tab-a").unwrap();
    assert_eq!(r.cwd, app);
    let a = r.agent.unwrap();
    assert_eq!((a.kind, a.id.as_deref(), a.resume.as_str()), (Kind::Claude, Some(id), format!("claude --resume {id}").as_str()));
    assert_eq!(r.cmd.as_ref().and_then(|c| c.first()).map(String::as_str), Some("claude"));
    frame(&mut c, KILL, &[]).unwrap();
}

// ── modes: what a program leaves on, and a window coming back ───────────────

/// Frames from `c` until `done` holds over the DATA seen (or 20 s):
/// (every START payload, DATA).
fn frames_until(c: &mut UnixStream, done: impl Fn(&[u8]) -> bool) -> (Vec<Vec<u8>>, Vec<u8>) {
    let (mut starts, mut got, mut inbuf, mut buf) = (Vec::new(), Vec::new(), Vec::new(), vec![0u8; 65536]);
    c.set_read_timeout(Some(Duration::from_millis(200))).unwrap();
    let t0 = std::time::Instant::now();
    while !done(&got) && t0.elapsed() < Duration::from_secs(20) {
        let k = match c.read(&mut buf) {
            Ok(0) => break,
            Ok(k) => k,
            Err(_) => continue,
        };
        inbuf.extend_from_slice(&buf[..k]);
        for (kind, p) in frames(&mut inbuf) {
            match kind {
                START => starts.push(p),
                DATA => got.extend_from_slice(&p),
                _ => {}
            }
        }
    }
    (starts, got)
}

fn has(hay: &[u8], needle: &[u8]) -> bool {
    hay.windows(needle.len()).any(|w| w == needle)
}

/// A program that turned the mouse on and died without turning it off
/// (killed, crashed): the shell is in front again, and would type every
/// mouse move as `35;1;1M`. The holder turns the modes off in the stream
/// (every window's terminal stops sending) and drops the reports meanwhile.
#[test]
fn a_program_that_dies_with_the_mouse_on_leaves_the_shell_untyped() {
    let d = tempfile::Builder::new().prefix("ptxp-hold-").tempdir_in("/tmp").unwrap();
    let o = HoldOpts { session: "tab-m".into(), cols: 80, rows: 24, dir: Some("/".into()), from: None, records: None };
    std::env::set_var("SHELL", "/bin/sh");
    let mut c = ensure(d.path(), &o).unwrap();
    frame(&mut c, HELLO, &[0, 80, 0, 24, 0]).unwrap();
    frame(&mut c, DATA, b"stty -echo; sh -c 'printf \"\\033[?1003h\\033[?1006hTUI\"; kill -9 $$'; echo AFTER$((1+1))\n").unwrap();
    let (_, got) = frames_until(&mut c, |g| has(g, b"AFTER2") && has(g, b"\x1b[?1003l"));
    assert!(has(&got, b"\x1b[?1003h") && has(&got, b"TUI"), "{:?}", String::from_utf8_lossy(&got));
    let on = got.windows(8).position(|w| w == b"\x1b[?1003h").unwrap();
    let off = got.windows(8).rposition(|w| w == b"\x1b[?1003l").expect("the dead program's mouse mode turned off in the stream");
    assert!(off > on);
    // A move the terminal sent before it saw that: never typed.
    frame(&mut c, DATA, b"\x1b[<35;1;1M\x1b[<35;2;1Mecho Q$((2+1))\n").unwrap();
    let (_, more) = frames_until(&mut c, |g| has(g, b"Q3"));
    let text = String::from_utf8_lossy(&more);
    assert!(text.contains("Q3") && !text.contains("35;1;1M") && !text.contains("35;2;1M"), "{text:?}");
    frame(&mut c, KILL, &[]).unwrap();
}

/// The same under a shell started from the session's shell (`bash`, a
/// `nix develop`): the TUI dies, that shell is in front, its prompt never
/// gets a report and the mode is turned off in the stream.
#[cfg(target_os = "linux")]
#[test]
fn a_program_that_dies_under_a_nested_shell_leaves_it_untyped() {
    let d = tempfile::Builder::new().prefix("ptxp-hold-").tempdir_in("/tmp").unwrap();
    let o = HoldOpts { session: "tab-n".into(), cols: 80, rows: 24, dir: Some("/".into()), from: None, records: None };
    std::env::set_var("SHELL", "/bin/sh");
    let mut c = ensure(d.path(), &o).unwrap();
    frame(&mut c, HELLO, &[0, 80, 0, 24, 0]).unwrap();
    // An interactive shell inside the session's shell, then the TUI in it.
    frame(&mut c, DATA, b"stty -echo; exec 3>&1; sh -i\n").unwrap();
    std::thread::sleep(Duration::from_millis(300));
    frame(&mut c, DATA, b"sh -c 'printf \"\\033[?1003h\\033[?1006h\\033[?1004hTUI\"; kill -9 $$'; echo NESTED$((1+1))\n").unwrap();
    let (_, got) = frames_until(&mut c, |g| has(g, b"NESTED2") && has(g, b"\x1b[?1003l"));
    let on = got.windows(8).position(|w| w == b"\x1b[?1003h").unwrap();
    let off = got.windows(8).rposition(|w| w == b"\x1b[?1003l").expect("turned off under the nested shell");
    assert!(off > on && has(&got[on..], b"\x1b[?1004l"), "{:?}", String::from_utf8_lossy(&got));
    frame(&mut c, DATA, b"\x1b[<35;43;22M\x1b[<64;43;17M\x1b[Iecho Q$((2+1))\n").unwrap();
    let (_, more) = frames_until(&mut c, |g| has(g, b"Q3"));
    let text = String::from_utf8_lossy(&more);
    assert!(text.contains("Q3") && !text.contains("43;22M") && !text.contains("43;17M"), "{text:?}");
    frame(&mut c, KILL, &[]).unwrap();
}

/// Reports never stay on under a shell at its prompt, even when the shell
/// itself asked (a program can turn them on and die before its output is
/// read, and then who asked looks like the shell): turned off in the
/// stream, and a report never typed into it.
#[test]
fn a_shell_at_its_prompt_never_keeps_mouse_reports() {
    let d = tempfile::Builder::new().prefix("ptxp-hold-").tempdir_in("/tmp").unwrap();
    let o = HoldOpts { session: "tab-s".into(), cols: 80, rows: 24, dir: Some("/".into()), from: None, records: None };
    std::env::set_var("SHELL", "/bin/sh");
    let mut c = ensure(d.path(), &o).unwrap();
    frame(&mut c, HELLO, &[0, 80, 0, 24, 0]).unwrap();
    // A builtin: the shell itself prints it.
    frame(&mut c, DATA, b"stty -echo; printf '\\033[?1000hON\\n'; echo R$((0+1))\n").unwrap();
    let (_, got) = frames_until(&mut c, |g| has(g, b"R1") && has(g, b"\x1b[?1000l"));
    assert!(has(&got, b"\x1b[?1000hON"), "{:?}", String::from_utf8_lossy(&got));
    frame(&mut c, DATA, b"\x1b[<0;5;5Mecho R$((1+1))\n").unwrap();
    let (_, more) = frames_until(&mut c, |g| has(g, b"R2"));
    assert!(!String::from_utf8_lossy(&more).contains("0;5;5M"), "{:?}", String::from_utf8_lossy(&more));
    frame(&mut c, KILL, &[]).unwrap();
}

/// A window back after more output than the ring holds (a long sleep over a
/// busy program): its START says where the stream is and the modes where
/// its replay starts, and the program in front is asked to repaint.
#[test]
fn a_window_back_after_a_gap_gets_the_modes_and_a_repaint() {
    let d = tempfile::Builder::new().prefix("ptxp-hold-").tempdir_in("/tmp").unwrap();
    let o = HoldOpts { session: "tab-g".into(), cols: 80, rows: 24, dir: Some("/".into()), from: None, records: None };
    std::env::set_var("SHELL", "/bin/sh");
    // A ring of 256 KiB (4 MiB on a box), read when the server starts.
    std::env::set_var("PTXP_HOLD_RING", "262144");
    let mut c = ensure(d.path(), &o).unwrap();
    std::env::remove_var("PTXP_HOLD_RING");
    frame(&mut c, HELLO, &[0, 80, 0, 24, 0]).unwrap();
    // A full-screen program that repaints on SIGWINCH, after 400 KB of output.
    frame(
        &mut c,
        DATA,
        b"stty -echo; sh -c 'trap \"echo REP\\$((6*7))\" WINCH; printf \"\\033[?1049h\\033[?1003h\\033[?1006h\"; head -c 400000 /dev/zero | tr \"\\\\0\" x; echo; echo BU$((1))SY; while :; do sleep 0.05; done'\n",
    )
    .unwrap();
    let (_, got) = frames_until(&mut c, |g| has(g, b"BU1SY"));
    assert!(got.len() > 400_000, "{} {:?}", got.len(), String::from_utf8_lossy(&got[got.len().saturating_sub(300)..]));
    drop(c);
    // Back from byte 10: long gone from the ring.
    let mut c = connect(d.path(), "tab-g").unwrap();
    let mut hello = vec![0, 80, 0, 24, 1];
    hello.extend_from_slice(&10u64.to_be_bytes());
    frame(&mut c, HELLO, &hello).unwrap();
    let (starts, again) = frames_until(&mut c, |g| has(g, b"REP42"));
    let p = &starts[0];
    let (from, total) = (u64::from_be_bytes(p[..8].try_into().unwrap()), u64::from_be_bytes(p[8..16].try_into().unwrap()));
    assert!(from > 10 && total >= from && total - from <= 256 << 10, "{from} {total}");
    let modes = std::str::from_utf8(&p[16..]).unwrap();
    assert!(modes.contains("m1003") && modes.contains("e1006") && modes.contains("a1049"), "{modes}");
    assert!(has(&again, b"REP42"), "the program repainted");
    frame(&mut c, KILL, &[]).unwrap();
}

