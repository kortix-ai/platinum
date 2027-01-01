//! A new terminal window, as the bench measures it: this very binary run as
//! the shell hook runs it (`ptxp attach --from-hook`) on a fresh pty, timed
//! from spawn to the box's prompt (`›`), then keystrokes timed to their echo.
//! What the user feels: process start, the box cache, the link race, tmux
//! and zsh on the box, and every hop between.

use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

/// The box image's prompt ends in this (image.rs `PROMPT`).
pub const PROMPT: &str = "›";

pub struct Window {
    master: std::fs::File,
    child: Child,
    rx: mpsc::Receiver<(Instant, Vec<u8>)>,
    /// Everything read so far.
    pub out: Vec<u8>,
    pub started: Instant,
    last: Option<Instant>,
}

/// What one window measured.
#[derive(Clone, Debug, Default)]
pub struct WindowRun {
    pub first_byte_ms: Option<u64>,
    pub prompt_ms: u64,
    /// Keystroke → its echo, µs.
    pub echo_us: Vec<u64>,
    pub lost: u64,
}

impl Window {
    /// `exe args…` on a new pty of `cols`×`rows`, its session leader, with
    /// `env` added to this process's environment.
    pub fn spawn(exe: &std::path::Path, args: &[String], env: &[(&str, &str)], cols: u16, rows: u16) -> std::io::Result<Window> {
        let (mut m, mut s) = (-1, -1);
        let ws = libc::winsize { ws_row: rows, ws_col: cols, ws_xpixel: 0, ws_ypixel: 0 };
        // SAFETY: out-pointers to two ints; the name and termios may be null.
        if unsafe { libc::openpty(&mut m, &mut s, std::ptr::null_mut(), std::ptr::null_mut(), &ws as *const _ as *mut _) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
        // SAFETY: openpty returned two fds this process owns from here on.
        let (master, slave) = unsafe { (OwnedFd::from_raw_fd(m), OwnedFd::from_raw_fd(s)) };
        // SAFETY: plain fcntl on an fd we own; the child must not inherit the master.
        unsafe { libc::fcntl(master.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) };
        let mut cmd = Command::new(exe);
        cmd.args(args).envs(env.iter().copied()).stdin(Stdio::from(slave.try_clone()?)).stdout(Stdio::from(slave.try_clone()?)).stderr(Stdio::from(slave));
        // SAFETY: setsid and TIOCSCTTY are async-signal-safe; the pty on fd 0
        // becomes the controlling terminal, as a terminal emulator does it.
        unsafe {
            use std::os::unix::process::CommandExt;
            cmd.pre_exec(|| {
                if libc::setsid() < 0 || libc::ioctl(0, libc::TIOCSCTTY as _, 0) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let started = Instant::now();
        let child = cmd.spawn()?;
        let master = std::fs::File::from(master);
        let mut reader = master.try_clone()?;
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let mut buf = [0u8; 16 << 10];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => return,
                    Ok(n) => {
                        if tx.send((Instant::now(), buf[..n].to_vec())).is_err() {
                            return;
                        }
                    }
                }
            }
        });
        Ok(Window { master, child, rx, out: Vec::new(), started, last: None })
    }

    /// Reads until `done(out)` holds; the time of the chunk that made it
    /// (the last one read, when it already holds).
    pub fn wait(&mut self, timeout: Duration, done: impl Fn(&[u8]) -> bool) -> Option<Instant> {
        if done(&self.out) {
            return self.last;
        }
        let deadline = Instant::now() + timeout;
        loop {
            let left = deadline.checked_duration_since(Instant::now())?;
            let (at, chunk) = self.rx.recv_timeout(left).ok()?;
            self.out.extend_from_slice(&chunk);
            self.last = Some(at);
            if done(&self.out) {
                return Some(at);
            }
        }
    }

    pub fn send(&mut self, b: &[u8]) -> std::io::Result<()> {
        self.master.write_all(b)
    }

    /// The last bytes shown, readable (for a failure).
    pub fn tail(&self) -> String {
        let s = String::from_utf8_lossy(&self.out[self.out.len().saturating_sub(300)..]).to_string();
        s.chars().filter(|c| !c.is_control()).collect()
    }

    /// Closes the window: SIGHUP (attach ends its tmux session, as a closed
    /// window does), then a kill when it lingers.
    pub fn close(mut self) {
        let pid = self.child.id() as libc::pid_t;
        // SAFETY: a signal to our own child.
        unsafe { libc::kill(pid, libc::SIGHUP) };
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// One window on `box_name`: spawn → prompt, then `keys` keystrokes, each
/// timed to the first output that carries it (Ctrl-U every 40 keeps the line
/// short). Blocking; the bench runs it off the runtime.
pub fn measure(exe: &std::path::Path, args: &[String], env: &[(&str, &str)], keys: usize) -> anyhow::Result<WindowRun> {
    let mut w = Window::spawn(exe, args, env, 120, 40)?;
    let t0 = w.started;
    let r = (|| {
        let first = w.wait(Duration::from_secs(30), |o| !o.is_empty()).ok_or_else(|| anyhow::anyhow!("the window stayed blank for 30 s"))?;
        let prompt = w
            .wait(Duration::from_secs(30), |o| contains(o, PROMPT.as_bytes()))
            .ok_or_else(|| anyhow::anyhow!("no prompt within 30 s · the window said: {}", w.tail()))?;
        let mut run = WindowRun { first_byte_ms: Some(ms(first - t0)), prompt_ms: ms(prompt - t0), ..WindowRun::default() };
        // zsh draws its prompt in more than one write: let it settle.
        let _ = w.wait(Duration::from_millis(300), |_| false);
        for i in 0..keys {
            if i > 0 && i % 40 == 0 {
                w.send(&[0x15])?;
                let _ = w.wait(Duration::from_millis(150), |_| false);
            }
            let ch = b'a' + (i % 26) as u8;
            let from = w.out.len();
            let sent = Instant::now();
            w.send(&[ch])?;
            match w.wait(Duration::from_secs(5), |o| o[from..].contains(&ch)) {
                Some(at) => run.echo_us.push(at.saturating_duration_since(sent).as_micros() as u64),
                None => run.lost += 1,
            }
        }
        let _ = w.send(&[0x15]);
        anyhow::Ok(run)
    })();
    w.close();
    r
}

fn ms(d: Duration) -> u64 {
    d.as_millis() as u64
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    hay.windows(needle.len()).any(|w| w == needle)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A shell on the pty: the prompt is found and keystrokes echo.
    #[test]
    fn a_window_on_a_local_shell() {
        let sh = std::path::Path::new("/bin/sh");
        if !sh.exists() {
            return;
        }
        let args = vec!["-c".to_string(), format!("printf 'ready {PROMPT} '; exec cat")];
        let r = measure(sh, &args, &[], 30).unwrap();
        assert!(r.prompt_ms < 5000);
        assert_eq!((r.echo_us.len(), r.lost), (30, 0));
    }

    #[test]
    fn no_prompt_is_an_error_with_the_screen() {
        let args = vec!["-c".to_string(), "printf 'nothing here'; sleep 40".to_string()];
        let mut w = Window::spawn(std::path::Path::new("/bin/sh"), &args, &[], 80, 24).unwrap();
        assert!(w.wait(Duration::from_secs(5), |o| contains(o, b"nothing")).is_some());
        assert!(w.wait(Duration::from_millis(200), |o| contains(o, PROMPT.as_bytes())).is_none());
        assert!(w.tail().contains("nothing here"));
        w.close();
    }
}
