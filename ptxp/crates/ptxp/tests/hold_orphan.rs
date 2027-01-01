//! The real `ptxp hold` client, orphaned the way a box's terminal service
//! orphans it: the `su` a window's exec started is killed, its PTY stays
//! open (no EOF, no hangup), and the client used to live on as one more
//! connection of the session, forever (main2, 2026-11-05: 6 dead ones on
//! one tab, 31 across the box). Unix only: the holder is a box program.
#![cfg(unix)]

use std::io::{BufRead, BufReader};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// Running (a zombie nobody reaped yet, in a container whose init does not, has exited).
fn alive(pid: i32) -> bool {
    let zombie = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok().and_then(|s| s.rsplit_once(')').map(|(_, r)| r.trim_start().starts_with('Z'))).unwrap_or(false);
    // SAFETY: signal 0 only checks that the process exists.
    !zombie && unsafe { libc::kill(pid, 0) == 0 }
}

fn clients(d: &std::path::Path, s: &str) -> String {
    std::fs::read_to_string(d.join(format!("{s}.clients"))).unwrap_or_default()
}

/// A window's connection whose parent died (its terminal still open, so no
/// EOF ever reaches it) leaves the session: one holder per window, never a
/// pile of dead connections. The session itself stays for the window's
/// next connection.
#[test]
fn a_client_whose_window_died_leaves_the_session() {
    let d = tempfile::Builder::new().prefix("ptxp-hold-").tempdir_in("/tmp").unwrap();
    let recs = tempfile::tempdir().unwrap();
    let cfg = tempfile::tempdir().unwrap();
    let s = "tab-orphan";
    // The client's stdin: a pipe this test keeps open (the PTY the terminal
    // service never closed). Its parent: a shell standing in for `su`.
    let mut parent = Command::new("/bin/sh")
        .arg("-c")
        .arg(r#"exec 3<&0; "$0" hold "$1" --cols 80 --rows 24 --dir / <&3 >/dev/null 2>&1 & echo $!; exec sleep 600"#)
        .arg(env!("CARGO_BIN_EXE_ptxp"))
        .arg(s)
        .env("PTXP_HOLD_DIR", d.path())
        .env("PTXP_SESSIONS_DIR", recs.path())
        .env("XDG_CONFIG_HOME", cfg.path())
        .env("SHELL", "/bin/sh")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let _keep_open = parent.stdin.take().unwrap();
    let mut line = String::new();
    BufReader::new(parent.stdout.take().unwrap()).read_line(&mut line).unwrap();
    let client: i32 = line.trim().parse().unwrap();
    let wait = |what: &str, f: &dyn Fn() -> bool| {
        let t0 = Instant::now();
        while !f() {
            assert!(t0.elapsed() < Duration::from_secs(10), "{what}");
            std::thread::sleep(Duration::from_millis(50));
        }
    };
    wait("the client connects", &|| clients(d.path(), s) == "1");
    assert!(alive(client));

    // The window's `su` is killed; its terminal stays open.
    parent.kill().unwrap();
    parent.wait().unwrap();

    wait("the orphaned client exits and the session counts no window", &|| clients(d.path(), s) == "0" && !alive(client));
    // The session is kept: the window's next connection comes back to it.
    let mut c = ptxp_term::hold::connect(d.path(), s).expect("the session outlived its dead connection");
    ptxp_term::hold::frame(&mut c, ptxp_term::hold::KILL, &[]).unwrap();
}
