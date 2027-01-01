//! A new link agent that finds `:47000` taken: who holds it, and whether
//! that one still serves.
//!
//! The pidfile is how box setup and the link's prepare find the agent. When
//! it is lost (a cleanup of /tmp, a pid file copied from another box) while
//! an agent still holds the port, every new agent failed "Address in use"
//! and prepare, finding no pid, started another one every 30 s: main's link
//! was down for seven days that way (2026-12-23 to 12-29). The holder is
//! now found by its socket, not by the pidfile: a link agent that answers
//! `/health` is adopted (its pid written back, the new one leaves), one that
//! does not is stopped (TERM, then KILL: a stuck runtime never handles
//! TERM) and the port taken. Anything that is not this user's link agent is
//! never signalled.
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// Whether a pid (under a procfs) is a link agent.
pub type IsAgent = Arc<dyn Fn(&Path, u32) -> bool + Send + Sync>;

/// What a new agent may do about the holder of its port.
#[derive(Clone)]
pub struct Takeover {
    /// `/proc`.
    pub procfs: PathBuf,
    /// Whether a pid is a link agent (its binary ptxp, its command `agent`).
    pub is_agent: IsAgent,
    /// How long the holder has to answer `/health`, each of two tries.
    pub health_wait: Duration,
    /// How long TERM has before KILL.
    pub term_wait: Duration,
}

impl std::fmt::Debug for Takeover {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Takeover").field("procfs", &self.procfs).field("health_wait", &self.health_wait).field("term_wait", &self.term_wait).finish_non_exhaustive()
    }
}

impl Takeover {
    /// The box's: `/proc`, a ptxp `agent` process.
    pub fn on_box() -> Takeover {
        Takeover { procfs: PathBuf::from("/proc"), is_agent: Arc::new(is_link_agent), health_wait: Duration::from_secs(2), term_wait: Duration::from_secs(3) }
    }
}

/// What was found holding the port.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Holder {
    /// A link agent that answers: it stays, the new one leaves.
    Live(u32),
    /// A link agent that did not answer: stopped; the port is free.
    Stopped(u32),
    /// No holder this user may judge (another user's, not a link agent,
    /// or none found): nothing was signalled.
    Other(Option<u32>),
}

/// The pid's binary is ptxp (replaced or not) and its first argument `agent`.
pub fn is_link_agent(procfs: &Path, pid: u32) -> bool {
    let d = procfs.join(pid.to_string());
    let exe = std::fs::read_link(d.join("exe")).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    if !exe.trim_end_matches(" (deleted)").ends_with("/ptxp") {
        return false;
    }
    let argv = std::fs::read(d.join("cmdline")).unwrap_or_default();
    argv.split(|b| *b == 0).nth(1) == Some(b"agent".as_slice())
}

/// The real uid of `pid`, from `status`.
fn uid_of(procfs: &Path, pid: u32) -> Option<u32> {
    let s = std::fs::read_to_string(procfs.join(pid.to_string()).join("status")).ok()?;
    s.lines().find_map(|l| l.strip_prefix("Uid:"))?.split_whitespace().next()?.parse().ok()
}

/// This user's processes holding a listening socket on `port`.
fn holders(procfs: &Path, port: u16) -> Vec<u32> {
    // SAFETY: plain query.
    let me = unsafe { libc::getuid() };
    let inodes: std::collections::HashSet<u64> = super::ports::all_socks().into_iter().filter(|s| s.port == port && s.uid == me).map(|s| s.inode).collect();
    let mut pids: Vec<u32> = super::ports::owners(procfs, &inodes).into_values().collect();
    pids.sort_unstable();
    pids.dedup();
    pids
}

/// `GET /health` on `addr` answers 200 within `wait`.
pub async fn answers(addr: std::net::SocketAddr, wait: Duration) -> bool {
    let ask = async {
        let mut s = tokio::net::TcpStream::connect(addr).await?;
        s.write_all(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n").await?;
        let mut head = [0u8; 12];
        s.read_exact(&mut head).await?;
        Ok::<bool, std::io::Error>(head.starts_with(b"HTTP/1.1 200"))
    };
    matches!(tokio::time::timeout(wait, ask).await, Ok(Ok(true)))
}

fn alive(pid: u32) -> bool {
    // SAFETY: signal 0 only asks whether the pid exists.
    unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
}

fn signal(pid: u32, sig: libc::c_int) {
    // SAFETY: a pid verified just before as this user's link agent.
    unsafe {
        libc::kill(pid as libc::pid_t, sig);
    }
}

/// Judge the holder of `listen`'s port: adopt a live link agent, stop a
/// stuck one. Only this user's link agents (`t.is_agent`) are signalled,
/// and KILL only while that pid still holds the port.
pub async fn judge(t: &Takeover, listen: std::net::SocketAddr) -> Holder {
    let port = listen.port();
    let procfs = t.procfs.clone();
    let found = tokio::task::spawn_blocking(move || holders(&procfs, port)).await.unwrap_or_default();
    // SAFETY: plain query.
    let me = unsafe { libc::getuid() };
    let mine = |pid: u32| pid != std::process::id() && uid_of(&t.procfs, pid) == Some(me) && (t.is_agent)(&t.procfs, pid);
    let Some(&pid) = found.iter().find(|p| mine(**p)) else {
        return Holder::Other(found.first().copied());
    };
    let ip = if listen.ip().is_unspecified() { std::net::IpAddr::from([127, 0, 0, 1]) } else { listen.ip() };
    let at = std::net::SocketAddr::new(ip, port);
    for _ in 0..2 {
        if answers(at, t.health_wait).await {
            return Holder::Live(pid);
        }
    }
    // Verified again right before the signal: the health tries took
    // seconds, and a pid that exited in them may be another process now.
    let procfs = t.procfs.clone();
    let still = tokio::task::spawn_blocking(move || holders(&procfs, port)).await.unwrap_or_default();
    if !(still.contains(&pid) && mine(pid)) {
        return Holder::Stopped(pid);
    }
    eprintln!("{} pid {pid} holds :{port} and does not answer /health: stopping it", super::clock());
    signal(pid, libc::SIGTERM);
    let until = Instant::now() + t.term_wait;
    while alive(pid) && Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    if alive(pid) {
        // The same process, still holding the port (never a pid reused since).
        let procfs = t.procfs.clone();
        let still = tokio::task::spawn_blocking(move || holders(&procfs, port)).await.unwrap_or_default();
        if still.contains(&pid) && mine(pid) {
            eprintln!("{} pid {pid} ignored TERM for {} s: killing it", super::clock(), t.term_wait.as_secs());
            signal(pid, libc::SIGKILL);
            let until = Instant::now() + Duration::from_secs(2);
            while alive(pid) && Instant::now() < until {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
    }
    Holder::Stopped(pid)
}

/// Write `pid` to `pidfile` (through a temp file).
pub(crate) fn write_pidfile(pidfile: &Path, pid: u32) -> std::io::Result<()> {
    let tmp = pidfile.with_extension("pid.new");
    std::fs::write(&tmp, format!("{pid}\n"))?;
    std::fs::rename(&tmp, pidfile)
}

/// The pid in `pidfile`, when it parses.
pub(crate) fn read_pidfile(pidfile: &Path) -> Option<u32> {
    std::fs::read_to_string(pidfile).ok()?.trim().parse().ok()
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use crate::agent::{Agent, AlreadyServed, Opts};
    use std::io::BufRead;

    /// A process holding a port, as the stale agent of 2026-12-23 held
    /// :47000: `live` answers `/health`; `stuck` never answers and ignores
    /// TERM (a runtime that never runs its signal handler).
    struct Held {
        child: std::process::Child,
        port: u16,
    }

    impl Drop for Held {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }

    fn hold(mode: &str) -> Held {
        let code = r#"
import signal, socket, sys, time
mode = sys.argv[1]
if mode == "stuck":
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
s = socket.socket()
s.bind(("127.0.0.1", 0))
s.listen(16)
print(s.getsockname()[1], flush=True)
while True:
    if mode == "stuck":
        time.sleep(60)
        continue
    c, _ = s.accept()
    c.recv(4096)
    c.sendall(b"HTTP/1.1 200 OK\r\ncontent-length: 3\r\nconnection: close\r\n\r\nok\n")
    c.close()
"#;
        let mut child = std::process::Command::new("python3").args(["-c", code, mode]).stdout(std::process::Stdio::piped()).spawn().expect("python3");
        let mut line = String::new();
        std::io::BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
        Held { port: line.trim().parse().expect("the port"), child }
    }

    fn opts(dir: &Path, port: u16, agent_pid: Option<u32>) -> Opts {
        Opts {
            listen: format!("127.0.0.1:{port}").parse().unwrap(),
            socket: dir.join("link.sock"),
            secret: dir.join("secret"),
            pidfile: Some(dir.join("agent.pid")),
            ports: Some(Arc::new(Vec::new)),
            heartbeat: Duration::from_secs(5),
            macfs: None,
            clean: None,
            procfs: None,
            takeover: Some(Takeover {
                procfs: PathBuf::from("/proc"),
                // The held process stands for a link agent (or for none).
                is_agent: Arc::new(move |_: &Path, pid: u32| Some(pid) == agent_pid),
                health_wait: Duration::from_millis(300),
                term_wait: Duration::from_millis(500),
            }),
            pidfile_check: Duration::from_secs(3600),
        }
    }

    #[tokio::test]
    async fn a_stuck_agent_on_the_port_is_killed_and_the_new_one_takes_it() {
        let dir = tempfile::tempdir().unwrap();
        let mut held = hold("stuck");
        let pid = held.child.id();
        let a = Agent::bind(opts(dir.path(), held.port, Some(pid))).await.expect("the port, taken over");
        assert_eq!(a.local_addr().port(), held.port);
        let st = held.child.try_wait().unwrap().expect("the stuck holder is gone");
        use std::os::unix::process::ExitStatusExt;
        assert_eq!(st.signal(), Some(libc::SIGKILL), "TERM was ignored, KILL ended it");
        assert_eq!(read_pidfile(&dir.path().join("agent.pid")), Some(std::process::id()));
    }

    #[tokio::test]
    async fn a_live_agent_on_the_port_is_adopted_never_signalled() {
        let dir = tempfile::tempdir().unwrap();
        let mut held = hold("live");
        let pid = held.child.id();
        let e = Agent::bind(opts(dir.path(), held.port, Some(pid))).await.err().expect("the port stays the live agent's");
        assert_eq!(e.downcast_ref::<AlreadyServed>().map(|a| a.0), Some(pid));
        assert!(held.child.try_wait().unwrap().is_none(), "the live agent keeps running");
    }

    #[tokio::test]
    async fn a_holder_that_is_not_a_link_agent_is_never_signalled() {
        let dir = tempfile::tempdir().unwrap();
        let mut held = hold("stuck");
        let e = Agent::bind(opts(dir.path(), held.port, None)).await.err().expect("the port stays taken");
        assert!(format!("{e:#}").contains("Address in use") || format!("{e:#}").contains("in use"), "{e:#}");
        assert!(held.child.try_wait().unwrap().is_none(), "never signalled");
    }

    /// The pidfile is how prepare finds the agent: lost (a cleanup of /tmp,
    /// prepare's own `rm` while it found no agent), it comes back.
    #[tokio::test]
    async fn the_agent_puts_its_pidfile_back() {
        let dir = tempfile::tempdir().unwrap();
        let mut o = opts(dir.path(), 0, None);
        o.pidfile_check = Duration::from_millis(50);
        let a = Agent::bind(o).await.unwrap();
        let task = tokio::spawn(a.serve());
        let pf = dir.path().join("agent.pid");
        std::fs::remove_file(&pf).unwrap();
        async fn back(pf: &Path) -> bool {
            for _ in 0..100 {
                if read_pidfile(pf) == Some(std::process::id()) {
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            false
        }
        assert!(back(&pf).await, "the pidfile is back");
        std::fs::write(&pf, "1\n").unwrap();
        assert!(back(&pf).await, "a pidfile naming another pid is this agent's again");
        task.abort();
    }

    #[test]
    fn only_a_ptxp_agent_process_is_a_link_agent() {
        let proc = tempfile::tempdir().unwrap();
        let fake = |pid: u32, exe: &str, argv: &[&str]| {
            let d = proc.path().join(pid.to_string());
            std::fs::create_dir_all(&d).unwrap();
            std::os::unix::fs::symlink(exe, d.join("exe")).unwrap();
            std::fs::write(d.join("cmdline"), argv.iter().map(|a| format!("{a}\0")).collect::<String>()).unwrap();
        };
        fake(10, "/usr/local/lib/ptxp/82d4d0ae48e53df1/ptxp", &["/usr/local/bin/ptxp", "agent"]);
        fake(11, "/usr/local/lib/ptxp/2aa7034903319e5d/ptxp (deleted)", &["/usr/local/bin/ptxp", "agent"]);
        fake(12, "/usr/local/lib/ptxp/82d4d0ae48e53df1/ptxp", &["/usr/local/bin/ptxp", "hold", "tab-1"]);
        fake(13, "/usr/bin/python3", &["python3", "agent"]);
        assert!(is_link_agent(proc.path(), 10));
        assert!(is_link_agent(proc.path(), 11), "an agent whose binary was replaced");
        assert!(!is_link_agent(proc.path(), 12), "a terminal's holder is never one");
        assert!(!is_link_agent(proc.path(), 13));
        assert!(!is_link_agent(proc.path(), 14), "no such pid");
    }
}
