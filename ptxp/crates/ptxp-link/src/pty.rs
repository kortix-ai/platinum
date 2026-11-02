//! `/pty`: a terminal over the link, the box's side.
//!
//! The same contract as the platform's `/terminal` WebSocket (raw bytes both
//! ways, the first text frame typed into a fresh shell, close 1000 when the
//! shell exits) on another route: the private preview goes straight to the
//! region's preview edge (DNS only), whose Caddy hands it to the API's
//! preview proxy and on to the host's edge; `/terminal` goes through the
//! API's Cloudflare edge. Which one echoes faster depends on where the user
//! is (eu-west from Berlin: link RTT + 1.5 ms, `/terminal` RTT + 8 ms; from
//! Belgrade: link 55 ms, `/terminal` 38 ms, the edge's backbone beating the
//! public route), so attach measures both and leads with the faster
//! (ptxp-term `paths`). The shell is `/bin/sh` as the agent's user (dev) with a clean
//! login environment, like `su - dev`; attach's init line then execs the
//! login shell into tmux. A dropped connection hangs up the shell (the tmux
//! client detaches, the session stays), as the platform's terminal does.
use futures_util::{SinkExt, StreamExt};
use std::ffi::CStr;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use tokio::io::unix::AsyncFd;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

const READ_BUF: usize = 64 * 1024;

/// A PTY master and the shell on its slave.
pub(crate) struct Pty {
    master: AsyncFd<OwnedFd>,
    child: tokio::process::Child,
}

/// `name` from the passwd entry of this process's user.
fn passwd() -> (String, String, String) {
    // SAFETY: getpwuid returns a pointer into static storage or null; read at once.
    unsafe {
        let p = libc::getpwuid(libc::getuid());
        if p.is_null() {
            return ("dev".into(), "/home/dev".into(), "/bin/sh".into());
        }
        let s = |c: *const libc::c_char| if c.is_null() { String::new() } else { CStr::from_ptr(c).to_string_lossy().into_owned() };
        ((s((*p).pw_name)), s((*p).pw_dir), s((*p).pw_shell))
    }
}

fn winsize(fd: i32, cols: u16, rows: u16) {
    let ws = libc::winsize { ws_row: rows, ws_col: cols, ws_xpixel: 0, ws_ypixel: 0 };
    // SAFETY: a valid fd and winsize.
    unsafe { libc::ioctl(fd, libc::TIOCSWINSZ, &ws) };
}

impl Pty {
    /// `/bin/sh` on a new PTY of `cols`×`rows`, its own session with the PTY
    /// as controlling terminal, in the user's home with a login environment.
    pub fn spawn(cols: u16, rows: u16) -> std::io::Result<Pty> {
        use std::os::unix::process::CommandExt as _;
        let (mut m, mut s) = (-1, -1);
        // SAFETY: out-pointers to two ints; no name, termios or size.
        if unsafe { libc::openpty(&mut m, &mut s, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut()) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
        // openpty makes them inheritable: a shell (and anything spawned meanwhile)
        // would hold this window's master open, so a dropped window's processes
        // never see the hangup and stay attached to their session forever.
        // SAFETY: fcntl on the two fds openpty just returned.
        unsafe {
            libc::fcntl(m, libc::F_SETFD, libc::FD_CLOEXEC);
            libc::fcntl(s, libc::F_SETFD, libc::FD_CLOEXEC);
        }
        // SAFETY: openpty just returned both fds, owned by nobody else.
        let (master, slave) = unsafe { (OwnedFd::from_raw_fd(m), OwnedFd::from_raw_fd(s)) };
        winsize(master.as_raw_fd(), cols.max(1), rows.max(1));
        let (user, home, shell) = passwd();
        let shell = if shell.is_empty() { "/bin/sh".to_string() } else { shell };
        let mut cmd = std::process::Command::new("/bin/sh");
        cmd.env_clear()
            .env("HOME", &home)
            .env("USER", &user)
            .env("LOGNAME", &user)
            .env("SHELL", &shell)
            .env("PATH", "/usr/local/bin:/usr/bin:/bin:/usr/games")
            .env("TERM", "xterm-256color")
            .current_dir(if std::path::Path::new(&home).is_dir() { home.as_str() } else { "/" })
            .stdin(slave.try_clone()?)
            .stdout(slave.try_clone()?)
            .stderr(slave);
        if let Ok(l) = std::env::var("LANG") {
            cmd.env("LANG", l);
        }
        // SAFETY: async-signal-safe calls only; stdio is the slave by now.
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() < 0 || libc::ioctl(0, libc::TIOCSCTTY as _, 0) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let child = tokio::process::Command::from(cmd).spawn()?;
        // SAFETY: fcntl on our own fd.
        unsafe {
            let fl = libc::fcntl(master.as_raw_fd(), libc::F_GETFL);
            libc::fcntl(master.as_raw_fd(), libc::F_SETFL, fl | libc::O_NONBLOCK);
        }
        // SAFETY: the OwnedFd lives inside the AsyncFd and is never swapped.
        let master = unsafe { AsyncFd::register(master) }?;
        Ok(Pty { master, child })
    }

    async fn read(&self, buf: &mut [u8]) -> std::io::Result<usize> {
        loop {
            let mut g = self.master.readable().await?;
            // SAFETY: buf is valid for its length.
            match g.try_io(|fd| match unsafe { libc::read(fd.as_raw_fd(), buf.as_mut_ptr().cast(), buf.len()) } {
                n if n >= 0 => Ok(n as usize),
                _ => Err(std::io::Error::last_os_error()),
            }) {
                Ok(r) => return r,
                Err(_would_block) => continue,
            }
        }
    }

    async fn write_all(&self, mut data: &[u8]) -> std::io::Result<()> {
        while !data.is_empty() {
            let mut g = self.master.writable().await?;
            // SAFETY: data is valid for its length.
            match g.try_io(|fd| match unsafe { libc::write(fd.as_raw_fd(), data.as_ptr().cast(), data.len()) } {
                n if n >= 0 => Ok(n as usize),
                _ => Err(std::io::Error::last_os_error()),
            }) {
                Ok(Ok(n)) => data = &data[n..],
                Ok(Err(e)) => return Err(e),
                Err(_would_block) => continue,
            }
        }
        Ok(())
    }

    /// SIGHUP to the shell's session (it leads it), as a closed window does.
    fn hangup(&self) {
        if let Some(pid) = self.child.id() {
            // SAFETY: plain syscall on the session we made.
            unsafe { libc::kill(-(pid as libc::pid_t), libc::SIGHUP) };
        }
    }
}

/// Bytes between `ws` and a new shell until either ends: the shell exiting
/// closes with 1000, the socket going away hangs the shell up.
pub(crate) async fn serve<S>(ws: WebSocketStream<S>, cols: u16, rows: u16)
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let (mut tx, mut rx) = ws.split();
    let mut pty = match Pty::spawn(cols, rows) {
        Ok(p) => p,
        Err(e) => {
            let _ = tx.send(Message::Close(Some(CloseFrame { code: CloseCode::Error, reason: format!("no terminal: {e}").into() }))).await;
            return;
        }
    };
    let shell_done = {
        let out = async {
            let mut buf = vec![0u8; READ_BUF];
            loop {
                // EIO (Linux) or 0 (macOS): the slave closed, the shell is gone.
                match pty.read(&mut buf).await {
                    Ok(0) | Err(_) => return true,
                    Ok(n) => {
                        if tx.send(Message::Binary(buf[..n].to_vec().into())).await.is_err() {
                            return false;
                        }
                    }
                }
            }
        };
        let input = async {
            while let Some(Ok(m)) = rx.next().await {
                let r = match m {
                    Message::Binary(b) => pty.write_all(&b).await,
                    Message::Text(t) => pty.write_all(t.as_bytes()).await,
                    Message::Close(_) => break,
                    _ => continue,
                };
                if r.is_err() {
                    break;
                }
            }
            false
        };
        tokio::select! { d = out => d, d = input => d }
    };
    if shell_done {
        let _ = tx.send(Message::Close(Some(CloseFrame { code: CloseCode::Normal, reason: "exited".into() }))).await;
    } else {
        pty.hangup();
    }
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), pty.child.wait()).await;
    if pty.child.try_wait().ok().flatten().is_none() {
        let _ = pty.child.start_kill();
        let _ = pty.child.wait().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn the_master_is_never_inherited() {
        let p = Pty::spawn(80, 24).unwrap();
        let fd = p.master.get_ref().as_raw_fd();
        // SAFETY: F_GETFD on our own fd.
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
        assert!(flags & libc::FD_CLOEXEC != 0, "a spawned process would hold this window's master open");
        p.hangup();
    }
}
