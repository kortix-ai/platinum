//! The shell hook in a real interactive zsh and bash on a pty: whatever
//! Platinum does (refused, blackholed, 401, no computer yet), and whatever
//! happens to ptxp (it wedges, or it is SIGKILLed with the terminal raw),
//! the shell reaches the end of its rc within seconds, prints "staying
//! local", and the terminal is exactly as it was before the hook ran.
//! HOME and the XDG folders are temporary.
mod common;
use common::*;
use std::io::{Read, Write};
use std::os::fd::{FromRawFd, RawFd};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

fn pty() -> (RawFd, RawFd) {
    // SAFETY: posix_openpt and friends on fds we own.
    unsafe {
        let m = libc::posix_openpt(libc::O_RDWR | libc::O_NOCTTY);
        assert!(m >= 0);
        assert_eq!(libc::grantpt(m), 0);
        assert_eq!(libc::unlockpt(m), 0);
        let name = std::ffi::CStr::from_ptr(libc::ptsname(m)).to_owned();
        let s = libc::open(name.as_ptr(), libc::O_RDWR | libc::O_NOCTTY);
        assert!(s >= 0);
        (m, s)
    }
}

fn which(p: &str) -> Option<String> {
    ["/bin", "/usr/bin", "/opt/homebrew/bin", "/usr/local/bin"]
        .iter()
        .map(|d| format!("{d}/{p}"))
        .find(|f| Path::new(f).is_file())
}

/// An interactive `shell` in `home`'s hook folder, its rc the hook block for
/// `exe` between two `stty -g` lines: what it printed, and how long until
/// its rc was done.
fn shell_start(
    shell: &str,
    home: &Home,
    exe: &Path,
    api_url: &str,
    extra: &[(&str, &str)],
) -> (String, Duration) {
    use std::os::unix::process::CommandExt;
    let sh = if shell == "zsh" {
        ptxp_term::hook::Shell::Zsh
    } else {
        ptxp_term::hook::Shell::Bash
    };
    let block = ptxp_term::hook::block(sh, Some(exe));
    let rc =
        format!("echo \"BEFORE=$(stty -g)\"\n{block}\necho \"AFTER=$(stty -g)\"\necho RC_DONE\n");
    let rcfile = home
        .path()
        .join(if shell == "zsh" { ".zshrc" } else { ".bashrc" });
    std::fs::write(&rcfile, rc).unwrap();
    let folder = home.hook_folder().canonicalize().unwrap();
    std::fs::write(
        home.config().join("hook-paths"),
        format!("p {}\n", folder.display()),
    )
    .unwrap();
    home.with_hook_folder();
    let bin = which(shell).unwrap();
    let (m, s) = pty();
    let mut c = Command::new(&bin);
    if shell == "zsh" {
        c.args(["-d", "-i"]);
    } else {
        c.arg("--noprofile").arg("--rcfile").arg(&rcfile).arg("-i");
    }
    home.env(&mut c, api_url);
    c.env("ZDOTDIR", home.path())
        .env("TERM", "xterm-256color")
        .env("SHLVL", "0")
        .env("SHELL", &bin)
        .env_remove("NO_COLOR");
    for (k, v) in extra {
        c.env(k, v);
    }
    c.current_dir(&folder);
    // SAFETY: dup'ed fds for stdio; the pty is the shell's controlling terminal.
    unsafe {
        c.stdin(Stdio::from_raw_fd(libc::dup(s)))
            .stdout(Stdio::from_raw_fd(libc::dup(s)))
            .stderr(Stdio::from_raw_fd(libc::dup(s)));
        c.pre_exec(|| {
            libc::setsid();
            libc::ioctl(0, libc::TIOCSCTTY as _, 0);
            Ok(())
        });
    }
    let t0 = Instant::now();
    let mut child = c.spawn().unwrap();
    // SAFETY: dups of the master for reading and writing.
    let mut rd = unsafe { std::fs::File::from_raw_fd(libc::dup(m)) };
    let mut wr = unsafe { std::fs::File::from_raw_fd(libc::dup(m)) };
    let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut b = [0u8; 4096];
        while let Ok(n) = rd.read(&mut b) {
            if n == 0 || tx.send(b[..n].to_vec()).is_err() {
                break;
            }
        }
    });
    let mut seen = Vec::new();
    let mut done = None;
    while t0.elapsed() < Duration::from_secs(40) {
        if let Ok(b) = rx.recv_timeout(Duration::from_millis(50)) {
            seen.extend(b);
        }
        if done.is_none() && String::from_utf8_lossy(&seen).contains("RC_DONE") {
            done = Some(t0.elapsed());
            let _ = wr.write_all(b"exit\n");
        }
        if done.is_some() && child.try_wait().unwrap().is_some() {
            break;
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    // SAFETY: our own fds.
    unsafe {
        libc::close(m);
        libc::close(s);
    }
    let text = String::from_utf8_lossy(&seen).to_string();
    (
        text.clone(),
        done.unwrap_or_else(|| panic!("{shell}: the rc never finished: {text}")),
    )
}

/// `stty -g` before and after the hook are the same settings. The local
/// flags may differ only in PENDIN, which the tty driver sets by itself when
/// canonical mode comes back with input still queued (a state, not a mode).
fn same_terminal(text: &str) -> bool {
    let grab = |k: &str| {
        text.lines()
            .find_map(|l| l.trim_end_matches('\r').split(k).nth(1).map(str::to_string))
    };
    let norm = |g: &String| -> Vec<String> {
        g.split(':')
            .enumerate()
            .map(|(i, f)| match (i, u64::from_str_radix(f, 16)) {
                // tcflag_t is u64 on macOS, u32 on Linux.
                #[allow(clippy::unnecessary_cast)]
                (3, Ok(v)) => format!("{:x}", v & !(libc::PENDIN as u64)),
                _ => f.to_string(),
            })
            .collect()
    };
    matches!((grab("BEFORE="), grab("AFTER=")), (Some(a), Some(b)) if !a.is_empty() && norm(&a) == norm(&b))
}

fn shells() -> Vec<&'static str> {
    ["zsh", "bash"]
        .into_iter()
        .filter(|s| which(s).is_some())
        .collect()
}

#[test]
fn the_hook_never_holds_shell_startup() {
    let exe = Path::new(env!("CARGO_BIN_EXE_ptxp"));
    type Case<'a> = (&'a str, String, Vec<(&'a str, &'a str)>, u64);
    let cases: Vec<Case> = vec![
        ("refused", refused_url(), vec![], 8),
        ("blackhole", api(Mode::Blackhole).url, vec![], 8),
        ("401", api(Mode::Status(401)).url, vec![], 8),
        ("no computer yet", api(Mode::Ok).url, vec![], 8),
        // ptxp wedges inside: the watchdog (12 s) gives the shell back.
        (
            "wedged",
            api(Mode::Ok).url,
            vec![("PTXP_CHAOS_WEDGE", "1")],
            18,
        ),
    ];
    std::thread::scope(|sc| {
        for shell in shells() {
            for (name, url, extra, bound) in &cases {
                sc.spawn(move || {
                    let h = Home::new();
                    let (text, took) = shell_start(shell, &h, exe, url, extra);
                    assert!(
                        took < Duration::from_secs(*bound),
                        "{shell}/{name}: {took:?}\n{text}"
                    );
                    assert!(text.contains("staying local"), "{shell}/{name}: {text}");
                    assert!(
                        text.contains("ptxp: "),
                        "{shell}/{name}: one line says why: {text}"
                    );
                    assert!(
                        same_terminal(&text),
                        "{shell}/{name}: the terminal is as it was: {text}"
                    );
                });
            }
        }
    });
}

/// A ptxp killed by SIGKILL with the terminal raw (no handler can run): the
/// hook block itself puts the terminal back and the rc goes on.
#[test]
fn a_killed_ptxp_never_leaves_the_shell_on_a_raw_terminal() {
    use std::os::unix::fs::PermissionsExt;
    for shell in shells() {
        let h = Home::new();
        let fake = h.path().join("fake-ptxp");
        std::fs::write(
            &fake,
            "#!/bin/sh\nstty raw -echo\nprintf '\\033[?1049h\\033[?1003h'\nkill -9 $$\n",
        )
        .unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let (text, took) = shell_start(shell, &h, &fake, "http://127.0.0.1:9", &[]);
        assert!(took < Duration::from_secs(8), "{shell}: {took:?}");
        assert!(text.contains("staying local"), "{shell}: {text}");
        assert!(
            same_terminal(&text),
            "{shell}: the terminal is as it was: {text}"
        );
        assert!(
            text.contains("\x1b[?1049l") && text.contains("\x1b[?1003l"),
            "{shell}: the box's modes turned off: {text:?}"
        );
    }
}
