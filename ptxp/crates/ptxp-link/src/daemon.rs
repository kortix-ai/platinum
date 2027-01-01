//! This computer's side, one process per box (`ptxp link <box> --daemon`).
//!
//! Keeps /ports and /link connected to the box's agent through its private
//! preview, binds every box port here, and answers the box's requests within
//! the policy, re-read per request so `ptxp link --allow-…` applies at once,
//! and serves the box's terminals on localhost (term.rs).
//! The pidfile is held with flock: a stale pid (the daemon crashed, the pid
//! was reused) never reads as running, and two daemons for one box cannot start.
use super::answer::{self, PortMap};
use super::protocol::{
    parse_heartbeat, ws_config, Request, Response, AGENT_LOG, AGENT_PIDFILE, AGENT_PORT, HEARTBEAT_LIMIT_MS, PREVIEW_TOKEN_HEADER, SECRET_HEADER,
    SECRETS_DIR, SECRET_PATH, SECRET_PROTOCOL,
};
use super::gate::{self, Gate, Timing, DEFAULT_EPHEMERAL};
use super::protocol::{Listener, PortsMsg, MUX_PATH, PORTS_V2};
use super::table::{self, Holder, Mapping, PortRow, PortsConfig, Proto, Waiting, Warning};
use super::{clock, holder, mux, policy, probe, tunnel, LinkPolicy};
use futures_util::{SinkExt, StreamExt};
use ptxp_api::boxes::{self, BoxState, DevBox};
use ptxp_api::{CliError, Ctx, Secret};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::File;
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::net::{TcpListener, TcpSocket, TcpStream};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

/// Next free port tries when the box's port is taken here.
pub const PORT_TRIES: u16 = 20;
const DIAL_TIMEOUT: Duration = Duration::from_secs(10);
/// A dial not open after this gets a second one beside it (and a third
/// after twice this): a handshake lost on a network that just came back
/// (a fresh Wi-Fi association drops packets) never costs the full timeout.
const HEDGE_AFTER: Duration = Duration::from_millis(2500);
/// The longest pause between two redials of a connection: a network that
/// is back is found within this, at most.
const REDIAL_CAP: Duration = Duration::from_secs(2);
/// A forwarded connection slower than this to reach the box is logged.
const SLOW_TUNNEL: Duration = Duration::from_secs(2);
/// A send that does not complete in this long is a dead connection.
const SEND_TIMEOUT: Duration = Duration::from_secs(15);

/// When a connection counts as dead.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Liveness {
    /// WebSocket pings, so proxies never idle the connection out.
    pub ping: Duration,
    /// No frame for this long (pongs included): dead.
    pub idle: Duration,
    /// No heartbeat for three of the agent's beats, once it sent one: dead,
    /// though the preview edge may still answer pings (it does after a box
    /// restart). At most this long (an agent beating every 15 s)…
    pub heartbeat: Duration,
    /// …and at least this long (one beating every 5 s): [`crate::pulse`].
    pub heartbeat_min: Duration,
}

impl Default for Liveness {
    fn default() -> Liveness {
        Liveness {
            ping: Duration::from_secs(20),
            idle: Duration::from_secs(50),
            heartbeat: Duration::from_millis(HEARTBEAT_LIMIT_MS),
            heartbeat_min: Duration::from_millis(3 * super::protocol::HEARTBEAT_MS),
        }
    }
}

impl Liveness {
    /// How often a connection looks at the heartbeat (1 s in the daemon).
    pub fn check(&self) -> Duration {
        (self.heartbeat_min / 15).max(Duration::from_millis(10))
    }

    /// Bursts of queued beats closer than this say nothing of the cadence.
    pub fn burst(&self) -> Duration {
        self.heartbeat_min / 15
    }
}
const PREVIEW_TTL: Duration = Duration::from_secs(7 * 86_400);
const LOG_MAX: u64 = 1 << 20;

pub(crate) type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;
use tokio_tungstenite::tungstenite::handshake::client as tungstenite_request;

/// A WebSocket request again (each try of a dial sends its own).
fn clone_request(r: &tungstenite_request::Request) -> tungstenite_request::Request {
    let mut c = tungstenite_request::Request::new(());
    *c.method_mut() = r.method().clone();
    *c.uri_mut() = r.uri().clone();
    *c.version_mut() = r.version();
    *c.headers_mut() = r.headers().clone();
    c
}

// ── the pidfile ──────────────────────────────────────────────────────────────

/// Is the daemon for `box_name` alive (pidfile + `kill(pid, 0)`)?
pub fn running(box_name: &str) -> bool {
    running_at(&ptxp_api::paths::link_pid(box_name))
}

fn flock(f: &File, op: libc::c_int) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    // SAFETY: a valid open fd; flock has no memory effects.
    if unsafe { libc::flock(f.as_raw_fd(), op | libc::LOCK_NB) } == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

/// Someone holds the pidfile's lock (a probe takes it shared for an instant).
pub(crate) fn running_at(pidfile: &Path) -> bool {
    let Ok(f) = File::open(pidfile) else { return false };
    flock(&f, libc::LOCK_SH).is_err()
}

pub(crate) struct Pidlock {
    _file: File,
    path: PathBuf,
}

impl Pidlock {
    /// The lock and our pid in the file, or None when another daemon holds it.
    /// Retried briefly: a [`running_at`] probe may hold it shared right now.
    pub(crate) fn acquire(path: &Path) -> io::Result<Option<Pidlock>> {
        use std::io::Write;
        if let Some(d) = path.parent() {
            std::fs::create_dir_all(d)?;
        }
        let mut f = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path)?;
        // ~1 s: a probe's shared hold, or a holder that is just exiting.
        for _ in 0..20 {
            if flock(&f, libc::LOCK_EX).is_ok() {
                // A holder that stopped meanwhile removed the path: this lock
                // is on a deleted file, which no probe can see. Open it again.
                if !same_file(&f, path) {
                    f = std::fs::OpenOptions::new().read(true).write(true).create(true).truncate(false).open(path)?;
                    continue;
                }
                f.set_len(0)?;
                writeln!(f, "{}", std::process::id())?;
                return Ok(Some(Pidlock { _file: f, path: path.to_path_buf() }));
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        Ok(None)
    }
}

/// `a` and `b` name one file (a disk that ignores case).
fn same_path(a: &Path, b: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (std::fs::metadata(a), std::fs::metadata(b)) {
        (Ok(x), Ok(y)) => x.dev() == y.dev() && x.ino() == y.ino(),
        _ => false,
    }
}

/// `f` is what `path` names now (same device and inode).
fn same_file(f: &File, path: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (f.metadata(), std::fs::metadata(path)) {
        (Ok(a), Ok(b)) => a.dev() == b.dev() && a.ino() == b.ino(),
        _ => false,
    }
}

impl Drop for Pidlock {
    fn drop(&mut self) {
        // Only while the path is still ours: a successor may hold a new file there.
        if same_file(&self._file, &self.path) {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// Spawn `<this exe> link <box> --daemon` detached (setsid, stdio to the
/// link log) unless one runs. True when it started one. Never blocks attach.
pub fn ensure(box_name: &str) -> io::Result<bool> {
    ensure_with(box_name, None)
}

/// [`ensure`] for a profile other than the environment's (`--profile`).
/// A daemon running another build (an update, a rebuild, or one from
/// before builds were recorded) is stopped and this build started: the
/// policy checks it applies are the binary's, not link.json's alone.
pub fn ensure_with(box_name: &str, profile: Option<&str>) -> io::Result<bool> {
    // On a machine, never: a machine linking a machine (or itself) took the
    // user's computer's `/link` every few seconds (prod 2026-10-27).
    if ptxp_api::spec::on_machine() {
        return Ok(false);
    }
    if running(box_name) {
        if is_current(box_name) {
            return Ok(false);
        }
        let _ = stop(box_name);
    } else if let Some(id) = ptxp_api::cache::cached(Some(box_name)).map(|b| b.id) {
        // Renamed, its daemon still under the old name: that one re-keys
        // (two daemons for one machine take each other's link, #2068).
        if let Some(old) = serving_elsewhere(&id, box_name) {
            if ask_rekey(&old) && wait_running(box_name, Duration::from_secs(5)) {
                return Ok(false);
            }
            let _ = stop(&old);
        }
    }
    let log = ptxp_api::paths::link_log(box_name);
    spawn_daemon(&std::env::current_exe()?, box_name, profile, &log)?;
    Ok(true)
}

/// This build as a file on disk: the version, and the binary's path,
/// size and mtime (an update or a rebuild in place changes one of them).
pub fn build_id_of(exe: &Path) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    // The real file: the same build reached through a symlink is the same build.
    let real = std::fs::canonicalize(exe).ok()?;
    let md = std::fs::metadata(&real).ok()?;
    Some(format!("{} {} {} {}.{}", ptxp_api::build::Build::this().label(), real.display(), md.len(), md.mtime(), md.mtime_nsec()))
}

/// [`build_id_of`] this process's binary.
pub fn build_id() -> Option<String> {
    build_id_of(&std::env::current_exe().ok()?)
}

/// Beside the pidfile: the build the daemon for `box_name` started as.
pub fn build_file(box_name: &str) -> PathBuf {
    ptxp_api::paths::link_pid(box_name).with_extension("build")
}

/// The daemon for `box_name` runs this build (false when none runs, or it
/// recorded no build: one from before builds were recorded).
pub fn is_current(box_name: &str) -> bool {
    let have = std::fs::read_to_string(build_file(box_name)).ok();
    have.is_some() && have.map(|h| h.trim().to_string()) == build_id()
}

/// Set in the daemon a [`supervise`] runs (so it does not supervise again).
pub const SUPERVISED_ENV: &str = "PT_LINK_SUPERVISED";
/// Crashes in an hour after which the supervisor stops restarting.
const MAX_CRASHES_PER_HOUR: usize = 10;

/// The link daemon's keeper: runs it (this binary, the same arguments) and
/// starts it again when it crashes (a panic, a signal it did not ask for, an
/// error exit), after 1 s, 2 s, 4 s … 60 s, at most [`MAX_CRASHES_PER_HOUR`]
/// times an hour, then stops and says so in the log (`ptxp doctor --fix`).
/// A stop (`ptxp link --stop`: SIGTERM, then SIGKILL), a clean exit, another
/// daemon already running, or a usage error (exit 2) ends it too.
pub fn supervise() -> i32 {
    let Ok(exe) = std::env::current_exe() else {
        return 1;
    };
    let args: Vec<std::ffi::OsString> = std::env::args_os().skip(1).collect();
    let mut crashes: Vec<Instant> = Vec::new();
    loop {
        let st = std::process::Command::new(&exe)
            .args(&args)
            .env(SUPERVISED_ENV, "1")
            .stdin(std::process::Stdio::null())
            .status();
        let st = match st {
            Ok(s) => s,
            Err(e) => {
                log(&format!("the link could not start: {e}"));
                return 1;
            }
        };
        use std::os::unix::process::ExitStatusExt;
        let stopped = st.success()
            || st.code() == Some(2)
            || matches!(
                st.signal(),
                Some(libc::SIGTERM | libc::SIGKILL | libc::SIGINT | libc::SIGHUP)
            );
        if stopped {
            return 0;
        }
        crashes.retain(|t| t.elapsed() < Duration::from_secs(3600));
        crashes.push(Instant::now());
        if crashes.len() > MAX_CRASHES_PER_HOUR {
            log(&format!(
                "the link crashed {} times in an hour ({st}): it stays stopped · ptxp doctor --fix",
                crashes.len()
            ));
            return 1;
        }
        let wait = backoff(crashes.len() as u32 - 1, 1000, Duration::from_secs(60));
        log(&format!(
            "the link crashed ({st}): starting it again in {} s",
            wait.as_secs().max(1)
        ));
        std::thread::sleep(wait);
    }
}

/// This process is a link daemon that nobody supervises yet (main asks,
/// before anything else, and hands it to [`supervise`]).
pub fn wants_supervisor() -> bool {
    std::env::var("PT_LINK_DAEMON").as_deref() == Ok("1")
        && std::env::var_os(SUPERVISED_ENV).is_none()
        && std::env::args().any(|a| a == "--daemon")
}

pub(crate) fn spawn_daemon(
    exe: &Path,
    box_name: &str,
    profile: Option<&str>,
    log: &Path,
) -> io::Result<()> {
    use std::os::unix::process::CommandExt;
    if let Some(d) = log.parent() {
        std::fs::create_dir_all(d)?;
    }
    if std::fs::metadata(log).is_ok_and(|m| m.len() > LOG_MAX) {
        let _ = std::fs::remove_file(log);
    }
    let out = std::fs::OpenOptions::new().create(true).append(true).open(log)?;
    let mut cmd = std::process::Command::new(exe);
    cmd.args(["link", box_name, "--daemon"]).env("PT_LINK_DAEMON", "1");
    if let Some(p) = profile {
        cmd.env("PLATINUM_PROFILE", p);
    }
    cmd.stdin(std::process::Stdio::null()).stdout(out.try_clone()?).stderr(out);
    // SAFETY: setsid is async-signal-safe; the child leaves the terminal's
    // session, so closing the window (SIGHUP) does not end the link.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let mut child = cmd.spawn()?;
    std::thread::spawn(move || child.wait());
    Ok(())
}

/// Link daemons running on this machine itself (`ptxp link <box> --daemon`
/// under `proc`): pid and box. A machine never runs one; one started by an
/// older build took the user's computer's `/link` every few seconds.
pub fn daemons_here(proc: &Path) -> Vec<(u32, String)> {
    let mut out = Vec::new();
    let me = std::process::id();
    for e in std::fs::read_dir(proc).into_iter().flatten().flatten() {
        let Some(pid) = e.file_name().to_str().and_then(|n| n.parse::<u32>().ok()) else { continue };
        if pid == me {
            continue;
        }
        let Ok(raw) = std::fs::read(e.path().join("cmdline")) else { continue };
        let args: Vec<&str> = raw.split(|b| *b == 0).filter_map(|a| std::str::from_utf8(a).ok()).collect();
        let is_ptxp = args.first().is_some_and(|a| Path::new(a).file_name().is_some_and(|n| n == "ptxp"));
        if let Some(i) = args.iter().position(|a| *a == "link") {
            if is_ptxp && args.contains(&"--daemon") {
                let b = args.get(i + 1).filter(|b| !b.starts_with('-')).map(|b| b.to_string()).unwrap_or_default();
                out.push((pid, b));
            }
        }
    }
    out.sort();
    out
}

/// SIGTERM the daemon. False when none ran.
pub fn stop(box_name: &str) -> io::Result<bool> {
    stop_at(&ptxp_api::paths::link_pid(box_name))
}

/// Every link daemon of this config (`link-<box>.pid`) stopped: the boxes they served.
pub fn stop_all() -> Vec<String> {
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(ptxp_api::paths::config_dir()) else { return out };
    for e in rd.flatten() {
        let n = e.file_name().to_string_lossy().into_owned();
        if let Some(b) = n.strip_prefix("link-").and_then(|r| r.strip_suffix(".pid")) {
            if stop_at(&e.path()).unwrap_or(false) {
                out.push(b.to_string());
            }
        }
    }
    out.sort();
    out
}

pub(crate) fn stop_at(pidfile: &Path) -> io::Result<bool> {
    if !running_at(pidfile) {
        return Ok(false);
    }
    let pid: libc::pid_t = std::fs::read_to_string(pidfile)?.trim().parse().map_err(|_| io::Error::other("unreadable pidfile"))?;
    // SAFETY: plain syscall.
    if pid <= 1 || unsafe { libc::kill(pid, libc::SIGTERM) } != 0 {
        return Err(io::Error::last_os_error());
    }
    // Wait for the lock to go so an `ensure` right after starts a fresh one.
    let until = Instant::now() + Duration::from_secs(3);
    while running_at(pidfile) && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(30));
    }
    // Still there (its terminals took longer to close than they may): ended
    // for good, so a new daemon never starts beside it, gives up on the
    // lock, and leaves this computer with no link at all.
    if running_at(pidfile) {
        // SAFETY: plain syscall on the pid the lock holder wrote.
        unsafe { libc::kill(pid, libc::SIGKILL) };
        let until = Instant::now() + Duration::from_secs(2);
        while running_at(pidfile) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(30));
        }
    }
    Ok(true)
}

// ── prepare ──────────────────────────────────────────────────────────────────

#[derive(Clone, Debug)]
pub struct Transport {
    /// `wss://47000-<sbx>.sbx.platinum.dev`, no trailing slash.
    pub base: String,
    pub token: Secret,
    pub secret: Secret,
}

/// A preview URL as the WebSocket base: query and trailing slashes dropped.
pub(crate) fn ws_base(url: &str) -> String {
    let u = url.split(['?', '#']).next().unwrap_or("").trim_end_matches('/');
    if let Some(r) = u.strip_prefix("https://") {
        format!("wss://{r}")
    } else if let Some(r) = u.strip_prefix("http://") {
        format!("ws://{r}")
    } else {
        u.to_string()
    }
}

/// This computer, as the box's secrets folder names it: a hash of its
/// hostname and config dir (a fixture HOME is another computer).
pub fn client_id() -> String {
    // FNV-1a: stable across builds (DefaultHasher is not).
    let key = format!("{}:{}", ptxp_api::util::hostname(), ptxp_api::paths::config_dir().display());
    let mut h: u64 = 0xcbf29ce484222325;
    for b in key.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}")
}

/// Root on the box: the secret (already on disk at `tmp`, root 0600) moved
/// into place root:dev 0640; the agent started as dev unless one runs this
/// binary. One whose binary was replaced (`/proc/<pid>/exe … (deleted)`,
/// box setup swaps it atomically) is restarted, so a new version takes over.
pub(crate) fn prepare_script(tmp: &str) -> String {
    let dir = Path::new(SECRET_PATH).parent().and_then(Path::to_str).unwrap_or("/run/pt-link");
    let bin = ptxp_api::spec::BOX_BIN;
    let start = format!("setsid {bin} agent >>{AGENT_LOG} 2>&1 </dev/null &");
    let mine = format!("{SECRETS_DIR}/{}", client_id());
    // Ours replaced, a week-old one of a computer gone pruned; the shared file
    // too, for an agent older than the folder (it is restarted below anyway).
    format!(
        r#"set -e
install -d -m 750 -o root -g dev {dir} {SECRETS_DIR}
find {SECRETS_DIR} -type f -mtime +7 -delete 2>/dev/null || true
chown root:dev {tmp} && chmod 640 {tmp} && cp -f {tmp} {mine}.new && mv -f {mine}.new {mine} && mv -f {tmp} {SECRET_PATH}
pidf={AGENT_PIDFILE}
pid=$(cat "$pidf" 2>/dev/null || true)
B={bin}
{keep}if ptxp_keep "$pid"; then exit 0; fi
ptxp_gone "$pid"
rm -f "$pidf"
# A log box setup's root shell opened is root's: dev could not append, and the agent never started.
touch {AGENT_LOG} && chown dev:dev {AGENT_LOG} 2>/dev/null || true
su - dev -s /bin/sh -c {start}
# 15 s: a box under I/O pressure took 4 s to start it (2026-12-30), and an
# agent that finds a stuck one on the port stops it first (takeover.rs, ~9 s).
for i in $(seq 1 150); do
  p=$(cat "$pidf" 2>/dev/null || true)
  if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then exit 0; fi
  sleep 0.1
done
tail -n 5 {AGENT_LOG} >&2 2>/dev/null || true
exit 1
"#,
        start = ptxp_api::exec::sh_quote(&start),
        keep = super::protocol::AGENT_KEEP_SH,
    )
}

/// Root on the box: its name file says `name` (a machine renamed while it
/// slept, or from the web page, takes the name the next time it links).
pub(crate) fn name_script(name: &str) -> String {
    let (n, f) = (ptxp_api::exec::sh_quote(name), ptxp_api::spec::BOX_NAME_FILE);
    format!("[ \"$(cat {f} 2>/dev/null)\" = {n} ] || {{ [ -d \"$(dirname {f})\" ] && printf %s {n} > {f} && chmod 644 {f}; }} || true")
}

/// The line [`secret_script`] prints the secret it made on.
const SECRET_LINE: &str = "ptxp-link-secret ";

/// Root on the box: a fresh secret made there (24 random bytes, hex) at `tmp`,
/// 0600, and printed once on stdout for the daemon. Made on the box, not sent
/// to it: the files API it used to go through refuses every upload while the
/// control plane's upload spool is short of disk (prod 2026-10-27, `overloaded`
/// `disk-short`), and that left every computer unlinked.
pub(crate) fn secret_script(tmp: &str) -> String {
    format!(
        r#"set -e
umask 077
od -An -tx1 -N24 /dev/urandom | tr -d ' \n' > {tmp}
[ "$(wc -c < {tmp})" -eq 48 ]
printf '{SECRET_LINE}%s\n' "$(cat {tmp})"
"#
    )
}

/// Why prepare failed, for the log and the error: the output's end, never
/// the secret line [`secret_script`] printed (with an empty stderr the
/// output's end was stdout, and the secret went into the 0644 log,
/// 2026-12-30).
pub(crate) fn failure_tail(r: &ptxp_api::exec::ExecResult) -> String {
    let keep = |t: &str| t.lines().filter(|l| !l.contains(SECRET_LINE.trim_end())).collect::<Vec<_>>().join("\n");
    let r = ptxp_api::exec::ExecResult { code: r.code, stdout: keep(&r.stdout), stderr: keep(&r.stderr) };
    let t = r.tail(300);
    if t.is_empty() {
        format!("the start script exited {} with nothing on stderr", r.code)
    } else {
        t
    }
}

/// The secret [`secret_script`] printed.
pub(crate) fn secret_from(stdout: &str) -> Option<String> {
    stdout.lines().find_map(|l| l.strip_prefix(SECRET_LINE)).map(str::trim).filter(|s| s.len() == 48 && s.bytes().all(|b| b.is_ascii_hexdigit())).map(str::to_owned)
}

/// A fresh secret made on the box and moved into place (one exec), the agent
/// started when it is not answering, the private preview minted.
/// `span` gets the two halves, which run at once: `agent` (secret + start)
/// and `preview` (minted).
pub async fn prepare(ctx: &Ctx, b: &DevBox, span: &mut ptxp_api::metrics::Span) -> anyhow::Result<Transport> {
    use ptxp_api::{exec, sandbox, util};
    let t0 = Instant::now();
    // Never in a command line: the box's process list would show it.
    let tmp = format!("/run/.pt-link-secret-{}", util::rand_hex(6));
    let agent = async {
        // A managed process, not an exec: the box reaps whatever an exec
        // started (setsid or not) when it answers, the agent included.
        let script = format!("{}\n{}\n{}", name_script(&b.name), secret_script(&tmp), prepare_script(&tmp));
        let r = exec::run_long(ctx, b, &script, &|_| {}, Duration::from_secs(30)).await?;
        if !r.ok() {
            return Err(anyhow::Error::new(CliError::new(format!("the link agent did not start on {}: {}", b.name, failure_tail(&r)))));
        }
        let Some(secret) = secret_from(&r.stdout) else {
            return Err(anyhow::Error::new(CliError::new(format!("{} made no link secret", b.name))));
        };
        Ok((Secret::new(secret), t0.elapsed()))
    };
    let preview = async {
        let p = sandbox::expose(ctx, b, AGENT_PORT, PREVIEW_TTL).await?;
        anyhow::Ok((p, t0.elapsed()))
    };
    let ((secret, agent_took), (preview, preview_took)) = tokio::try_join!(agent, preview)?;
    span.phase_took("agent", agent_took).phase_took("preview", preview_took);
    Ok(Transport { base: ws_base(&preview.url), token: preview.token, secret })
}

// ── the session ──────────────────────────────────────────────────────────────

pub(crate) enum DialError {
    /// 401/403/404 from the preview or the agent: the transport is stale.
    Refused(u16),
    /// An answer that is not the upgrade (a 502 from the preview: its agent
    /// is gone).
    Other(String),
    /// No answer at all (no network, DNS, a timeout): says nothing about
    /// the transport, which is kept. Preparing again needs the same network,
    /// and its backoff outlived the outage (the link was back ~30 s after the
    /// network, 2026-10-30).
    Unreachable(String),
}

struct Forward {
    local: u16,
    tasks: Vec<JoinHandle<()>>,
    since: u64,
    mapping: Mapping,
    holder: Option<Holder>,
    why: Option<String>,
    protocol: Proto,
    probes: u8,
    /// Box ports this HTTP app's pages call.
    refs: BTreeSet<u16>,
    /// Which bind this is (a rebind to 1:1 makes a new one).
    gen: u64,
}

type PolicyFn = Arc<dyn Fn() -> LinkPolicy + Send + Sync>;
pub type ConfigFn = Arc<dyn Fn() -> PortsConfig + Send + Sync>;
/// Mints a private share link for a box port: (port, ttl) → `{url, expires}`.
pub type ShareFn = Arc<dyn Fn(u16, Duration) -> futures_util::future::BoxFuture<'static, Result<serde_json::Value, String>> + Send + Sync>;

/// A probe that never got an answer is asked again this many times (a dev
/// server compiling its first page stays silent for a while).
const PROBES: u8 = 6;
/// A port announced is not announced again within this long.
const RENOTIFY: Duration = Duration::from_secs(600);

/// The box's ports as the daemon sees them, beside the forwards.
#[derive(Default)]
struct PortsState {
    latest: BTreeMap<u16, Listener>,
    eph: Option<(u16, u16)>,
    gate: Gate,
    waiting: Vec<Waiting>,
    ignored: Vec<u16>,
    remembered: BTreeMap<u16, u16>,
    notified: HashMap<u16, Instant>,
    warned: BTreeSet<(u16, u16)>,
    batch: Vec<u16>,
    /// Shift notices waiting to go out as one.
    shifts: Vec<String>,
    /// The shared ports last sent to the box for relaying (None: not on this connection yet).
    relayed: Option<Vec<u16>>,
    wake_at: Option<Instant>,
}

fn proc_label(l: &Listener) -> Option<String> {
    l.cmd.clone().or_else(|| l.name.clone())
}

/// One link to one box, without the API: tests run it against a local agent.
pub(crate) struct Session {
    /// The machine's name: it follows a rename ([`Session::set_label`]).
    label: Mutex<String>,
    transport: watch::Sender<Option<Transport>>,
    forwards: Mutex<BTreeMap<u16, Forward>>,
    policy: PolicyFn,
    home: PathBuf,
    pub notify: bool,
    pub live: Liveness,
    /// The box's boot id from its last heartbeat.
    boot: Mutex<Option<String>>,
    /// The agent sends heartbeats: from then on a connection that carries
    /// none within the limit is dead from its start.
    beating: std::sync::atomic::AtomicBool,
    /// The current `/ports` connection has delivered the box's list: ports
    /// forward from here on (`/ready` on the terminal endpoint).
    pub ports_live: std::sync::atomic::AtomicBool,
    /// Where `port.forward` goes (the daemon's; tests record nothing).
    metrics: OnceLock<Metrics>,
    /// Where the forwarded ports are written for `ptxp status` (the daemon's only).
    pub ports_file: Slot,
    /// Where the box's cleanup record is written for `ptxp status` (the daemon's only).
    pub clean_file: Slot,
    /// The table (`link-<box>.json`): what `ptxp ports` reads (the daemon's only).
    pub state_file: Slot,
    ports: Mutex<PortsState>,
    /// One evaluation of the port list at a time.
    eval: tokio::sync::Mutex<()>,
    timing: Mutex<Timing>,
    config: Mutex<ConfigFn>,
    gens: std::sync::atomic::AtomicU64,
    /// The current `/ports` connection's queue: the table goes to the box on it.
    ports_out: Mutex<Option<mpsc::UnboundedSender<Message>>>,
    /// Pre-warmed `/mux` connections (mux.rs); none open: `/tcp` per connection.
    mux: [Mutex<Option<Arc<mux::Conn>>>; mux::POOL],
    pub mux_on: std::sync::atomic::AtomicBool,
    /// Check shifted ports now (`ptxp ports --take`).
    pub recheck: Arc<tokio::sync::Notify>,
    /// `ptxp local share` from the box (the daemon's: it holds the login).
    pub sharer: OnceLock<ShareFn>,
    /// Who this link is on `/link` (the agent keeps one per client).
    who: Mutex<super::protocol::LinkClient>,
    /// Another link client for this box, in one sentence (the table's).
    competing: Mutex<Option<String>>,
    /// The box agent's build, from its heartbeat (the link's hello).
    agent_build: Mutex<Option<String>>,
    /// This `/link` stands by while another computer answers the box.
    standby: std::sync::atomic::AtomicBool,
    /// The box as the open terminals need it (term.rs).
    pub(crate) terms: super::term::Lifeline,
    /// Commands and connections boxes opened here (stream.rs).
    pub(crate) procs: Arc<super::stream::Procs>,
    /// The box's `/link` is connected now (the channel the box asks on).
    link_up: std::sync::atomic::AtomicBool,
    /// Why the box's side is not connected, and since when: the last
    /// prepare or `/link` failure (`ptxp link --status`, doctor).
    down: Mutex<Option<(String, std::time::SystemTime)>>,
    /// The box is not running (stopped, starting): the link waits for it,
    /// nothing is wrong with the link.
    box_away: std::sync::atomic::AtomicBool,
    /// This computer slept or its network changed ([`ptxp_api::wake`]):
    /// every connection from before is dropped and redialled at once.
    pub wakes: ptxp_api::wake::Wakes,
}

/// The API client's recorder and the box an event is about.
struct Metrics {
    client: ptxp_api::Client,
    /// The sandbox now behind the name (a first `ptxp save` makes a new one).
    id: Mutex<String>,
    region: Option<String>,
}

/// The process's descriptor limit raised toward the hard one: at most
/// OPEN_MAX on macOS (what setrlimit takes there), 65536 elsewhere. A daemon started from launchd or an app gets macOS's soft 256;
/// forwarding ~70 box ports (two listeners each) and their connections ran
/// it out, and every accept failed "Too many open files" (2026-12-29
/// 23:58Z). Returns (soft before, soft after, hard).
pub fn raise_fd_limit() -> (u64, u64, u64) {
    let mut r = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    // SAFETY: plain query into a local.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut r) } != 0 {
        return (0, 0, 0);
    }
    let before = r.rlim_cur;
    // macOS refuses a soft limit past OPEN_MAX (10240) whatever the hard
    // one says (often infinite). Elsewhere 65536: what this process starts
    // (a box's shells, `ptxp local exec`) inherits it, and some programs
    // walk every descriptor up to the limit.
    let cap: libc::rlim_t = if cfg!(target_os = "macos") { 10240 } else { 65536 };
    let want = r.rlim_max.min(cap);
    if want > r.rlim_cur {
        let n = libc::rlimit { rlim_cur: want, rlim_max: r.rlim_max };
        // SAFETY: raising the soft limit within the hard one.
        unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &n) };
    }
    // SAFETY: plain query into a local.
    unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut r) };
    (before, r.rlim_cur, r.rlim_max)
}

/// `ptxp link --status`'s line for the link: whether this computer's
/// daemon runs and, from its `/status` ([`Session::health`]), whether the
/// box's side is connected. A daemon that runs is never just "true": the
/// box may not reach this computer at all (2026-12-29: `running true` for
/// a week while every agent start on main failed). The bool is end to end.
pub fn status_line(box_name: &str, running: bool, health: Option<&serde_json::Value>) -> (bool, String) {
    if !running {
        return (false, "false (this computer's link is not running)".into());
    }
    let Some(h) = health else {
        return (false, format!("this computer's side runs; {box_name}'s side unknown (the link did not answer its status: an older build, or busy)"));
    };
    if h.get("connected").and_then(|v| v.as_bool()) == Some(true) {
        let beat = h.get("heartbeat_ms").and_then(|v| v.as_u64()).map(|ms| format!(" (heartbeat {} s ago)", ms / 1000)).unwrap_or_default();
        return (true, format!("true · {box_name}'s side connected{beat}"));
    }
    let why = h.get("why").and_then(|v| v.as_str()).unwrap_or("not connected");
    // A box that is not running: the link waits for it, nothing is broken.
    if h.get("box_running").and_then(|v| v.as_bool()) == Some(false) {
        return (false, format!("this computer's side runs; {why}"));
    }
    let since = h.get("down_s").and_then(|v| v.as_u64()).map(|s| format!(", for {}", ptxp_ui::fmt_duration(Duration::from_secs(s)))).unwrap_or_default();
    (false, format!("this computer's side only: {box_name}'s side is not connected ({why}{since})"))
}

/// The running daemon for `box_name` forwards the box's ports (its
/// terminal endpoint answers `/ready`): what to wait on after [`ensure`].
pub async fn ports_live(box_name: &str) -> bool {
    ptxp_api::ws::link_ready(box_name).await
}

/// A box asked for a path the policy refuses: one line in the daemon's log,
/// the same path at most once a minute (a tool probing a folder asks often).
fn refused(label: &str, e: &str) {
    static SEEN: std::sync::OnceLock<Mutex<std::collections::HashMap<String, Instant>>> = std::sync::OnceLock::new();
    let mut seen = SEEN.get_or_init(Mutex::default).lock().unwrap();
    seen.retain(|_, t| t.elapsed() < Duration::from_secs(60));
    if seen.len() < 512 && !seen.contains_key(e) {
        seen.insert(e.to_string(), Instant::now());
        log(&format!("{label}: refused a file request: {}", e.trim_start_matches("EACCES: ")));
    }
}

/// [`answer::answer_full`], with every command a box runs here seen first ([`exec_seen`]).
async fn answered(policy: &LinkPolicy, q: &super::Request, ports: &PortMap, home: &std::path::Path, label: &str, notify: bool) -> Result<(serde_json::Value, Option<Vec<u8>>), String> {
    if q.op == super::Op::Exec && policy.exec {
        exec_seen(label, q.args.get("cmd").and_then(|v| v.as_str()).unwrap_or(""), notify);
    }
    answer::answer_full(policy, q, ports, home).await
}

/// A box runs a command here: one line in the link's log (the command,
/// secrets in it elided), and the first time on this computer a
/// notification that says where they are listed and how to turn it off.
fn exec_seen(label: &str, cmd: &str, notify: bool) {
    log(&format!("{label}: ran on this computer: {}", answer::command_for_log(cmd)));
    let marker = ptxp_api::paths::config_dir().join("link-exec-noticed");
    if notify && !marker.exists() && std::fs::write(&marker, b"").is_ok() {
        let at = ptxp_api::paths::link_log(label).display().to_string().replacen(&ptxp_api::paths::home().display().to_string(), "~", 1);
        answer::notify(&format!("Platinum · {label}"), &format!("a box ran a command on this computer. Every one is listed in {at}; ptxp link --deny-exec turns it off."));
    }
}

/// When this daemon started, and its request to prepare the link again.
static STARTED: OnceLock<Instant> = OnceLock::new();
static REPREPARE: OnceLock<tokio::sync::Notify> = OnceLock::new();

/// The box's ptxp was just brought current ([`set_on_prepared`]'s update).
/// Its link agent still runs the build it had (prepare kept it, the build
/// arrived after): right after this daemon started, while every window is
/// reconnecting anyway, the link is prepared once more, which moves the
/// agent to the new build. Later (a release mid-day) the agent catches up
/// by itself once no window is open on it (agent.rs `catch_up`).
pub fn box_build_installed() {
    if STARTED.get().is_some_and(|t| t.elapsed() < Duration::from_secs(180)) {
        REPREPARE.get_or_init(tokio::sync::Notify::new).notify_one();
    }
}

pub fn log(s: &str) {
    eprintln!("{} {s}", clock());
}

/// Called with the box each time the link is prepared on it (the daemon's
/// start, and every box start or restart after): `ptxp` brings the box's
/// own ptxp current from here ([`set_on_prepared`]).
pub type OnPrepared = Arc<dyn Fn(DevBox) + Send + Sync>;
static ON_PREPARED: OnceLock<OnPrepared> = OnceLock::new();

/// [`OnPrepared`], set once before [`run`].
pub fn set_on_prepared(f: OnPrepared) {
    let _ = ON_PREPARED.set(f);
}

/// `base · 2^n` up to `cap`, less a random quarter: daemons that lost the
/// same box (a restart, a network change) never redial it in lockstep.
fn backoff(n: u32, base_ms: u64, cap: Duration) -> Duration {
    let d = backoff_exact(n, base_ms, cap);
    let r = u32::from_str_radix(&ptxp_api::util::rand_hex(1), 16).unwrap_or(0) % 64;
    d - d * r / 256
}

fn backoff_exact(n: u32, base_ms: u64, cap: Duration) -> Duration {
    Duration::from_millis(base_ms.saturating_mul(1 << n.min(10))).min(cap)
}

/// Quick redials after a connection the agent answered, before backing off.
pub(crate) const FLAPS_BEFORE_BACKOFF: u32 = 5;

/// After the `n`th replace in a row: 5 s, 10 s, 20 s … 2 min.
pub(crate) fn replaced_backoff(n: u32) -> Duration {
    backoff_exact(n.saturating_sub(1), 5_000, Duration::from_secs(120))
}

/// The close code at the start of a disconnect reason (`4000 replaced`).
pub(crate) fn close_code(why: &str) -> Option<u16> {
    why.split(' ').next()?.parse().ok()
}

/// A file the daemon writes, which moves when the machine is renamed.
#[derive(Default)]
pub struct Slot(Mutex<Option<PathBuf>>);

impl Slot {
    pub fn get(&self) -> Option<PathBuf> {
        self.0.lock().unwrap().clone()
    }
    pub fn set(&self, p: PathBuf) -> Result<(), PathBuf> {
        *self.0.lock().unwrap() = Some(p);
        Ok(())
    }
}

impl Session {
    /// The machine's name now.
    pub fn label(&self) -> String {
        self.label.lock().unwrap().clone()
    }

    pub(crate) fn set_label(&self, to: &str) {
        *self.label.lock().unwrap() = to.to_string();
    }

    pub fn new(label: impl Into<String>, policy: PolicyFn, home: PathBuf, notify: bool) -> Arc<Session> {
        Session::with_liveness(label, policy, home, notify, Liveness::default())
    }

    pub fn with_liveness(label: impl Into<String>, policy: PolicyFn, home: PathBuf, notify: bool, live: Liveness) -> Arc<Session> {
        Arc::new(Session {
            label: Mutex::new(label.into()),
            transport: watch::channel(None).0,
            forwards: Mutex::default(),
            policy,
            home,
            notify,
            live,
            boot: Mutex::default(),
            terms: Default::default(),
            procs: Default::default(),
            beating: Default::default(),
            ports_live: Default::default(),
            metrics: OnceLock::new(),
            ports_file: Slot::default(),
            clean_file: Slot::default(),
            state_file: Slot::default(),
            ports: Mutex::default(),
            eval: tokio::sync::Mutex::new(()),
            timing: Mutex::new(Timing::default()),
            config: Mutex::new(Arc::new(PortsConfig::default)),
            gens: Default::default(),
            ports_out: Mutex::default(),
            mux: std::array::from_fn(|_| Mutex::new(None)),
            mux_on: std::sync::atomic::AtomicBool::new(std::env::var("PT_LINK_MUX").map_or(true, |v| v != "0")),
            recheck: Arc::new(tokio::sync::Notify::new()),
            sharer: OnceLock::new(),
            who: Mutex::new(super::protocol::LinkClient {
                client: client_id(),
                host: ptxp_api::util::hostname(),
                since: std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64),
                machine: ptxp_api::spec::on_machine(),
            }),
            competing: Mutex::default(),
            agent_build: Mutex::default(),
            standby: Default::default(),
            wakes: ptxp_api::wake::Wakes::manual(),
            link_up: Default::default(),
            down: Mutex::default(),
            box_away: Default::default(),
        })
    }

    /// The box's side is not connected, and why (the first reason of a
    /// stretch keeps its time; a newer reason replaces its text).
    pub(crate) fn set_down(&self, why: impl Into<String>) {
        let mut d = self.down.lock().unwrap();
        let since = d.as_ref().map(|x| x.1).unwrap_or_else(std::time::SystemTime::now);
        *d = Some((why.into(), since));
    }

    /// The link end to end, as `ptxp link --status` shows it: this daemon
    /// runs (it answers), and the box's side is connected only while its
    /// `/link` is up and the box's agent beat within its limit (each beat
    /// crossed box → edge → here). [`status_line`] says it in words.
    pub fn health(&self) -> serde_json::Value {
        use std::sync::atomic::Ordering::Relaxed;
        let link = self.link_up.load(Relaxed);
        let quiet = self.terms.quiet_for();
        let fresh = quiet.is_some_and(|q| q <= self.terms.quiet_limit());
        let connected = link && fresh;
        let mut v = serde_json::json!({
            "connected": connected,
            "link": link,
            "ports": self.ports_live.load(Relaxed),
            "transport": self.has_transport(),
            "heartbeat_ms": quiet.map(|q| q.as_millis() as u64),
        });
        v["box_running"] = serde_json::json!(!self.box_away.load(Relaxed));
        if !connected {
            let down = self.down.lock().unwrap().clone();
            // Started, nothing failed yet: the first prepare is under way.
            v["preparing"] = serde_json::json!(down.is_none() && !link);
            let why = match down {
                Some((w, since)) => (w, since.elapsed().map(|d| d.as_secs()).ok()),
                None if link => (format!("no heartbeat from the box's agent for {} s", quiet.map_or(0, |q| q.as_secs())), None),
                None => ("the link to the box is being prepared".to_string(), None),
            };
            v["why"] = serde_json::json!(why.0);
            if let Some(s) = why.1 {
                v["down_s"] = serde_json::json!(s);
            }
        }
        v
    }

    #[cfg(test)]
    pub fn set_timing(&self, t: Timing) {
        *self.timing.lock().unwrap() = t;
    }

    /// Name this link as another client (tests: two computers in one process).
    #[cfg(test)]
    pub fn set_client(&self, client: &str, host: &str, since: u64) {
        *self.who.lock().unwrap() = super::protocol::LinkClient { client: client.into(), host: host.into(), since, machine: false };
    }

    /// Another link client, as the table says it.
    #[cfg(test)]
    pub fn competing(&self) -> Option<String> {
        self.competing.lock().unwrap().clone()
    }

    fn set_competing(&self, c: Option<String>) {
        let changed = {
            let mut cur = self.competing.lock().unwrap();
            let changed = *cur != c;
            *cur = c;
            changed
        };
        if changed {
            self.publish();
        }
    }

    pub fn set_config(&self, f: ConfigFn) {
        *self.config.lock().unwrap() = f;
    }

    fn cfg(&self) -> PortsConfig {
        let f = self.config.lock().unwrap().clone();
        f()
    }

    /// Shifted ports remembered from an earlier run (the table file's).
    pub fn remember(&self, m: BTreeMap<u16, u16>) {
        self.ports.lock().unwrap().remembered = m;
    }

    /// A `/mux` connection is open.
    #[cfg(test)]
    pub fn mux_up(&self) -> bool {
        mux::pick(&self.mux).is_some()
    }

    fn record(&self, mut span: ptxp_api::metrics::Span, ok: bool, error: Option<&str>) {
        if let Some(m) = self.metrics.get() {
            let id = m.id.lock().unwrap().clone();
            span.on_box(&self.label(), &id, m.region.as_deref());
            m.client.record(span.end(ok, error));
        }
    }

    pub fn set_transport(&self, t: Option<Transport>) {
        self.transport.send_replace(t);
    }

    /// The transport, once there is one.
    /// A transport is in place now (not being prepared).
    pub fn has_transport(&self) -> bool {
        self.transport.borrow().is_some()
    }

    /// The transport as it changes (an open terminal ends when it does).
    pub(crate) fn transport_rx(&self) -> watch::Receiver<Option<Transport>> {
        self.transport.subscribe()
    }

    pub async fn current(&self) -> Transport {
        let mut rx = self.transport.subscribe();
        let t = rx.wait_for(Option::is_some).await.expect("sender lives in self");
        t.clone().expect("waited for Some")
    }

    /// Drop `t` (only if it is still the current one) so the preparer makes a new one.
    pub fn invalidate(&self, t: &Transport) {
        self.transport.send_if_modified(|cur| {
            if cur.as_ref().is_some_and(|c| c.secret == t.secret) {
                *cur = None;
                true
            } else {
                false
            }
        });
    }

    pub fn port_map(&self) -> PortMap {
        self.forwards.lock().unwrap().iter().map(|(b, f)| (*b, f.local)).collect()
    }

    pub async fn dial(&self, t: &Transport, path: &str) -> Result<Ws, DialError> {
        use tokio_tungstenite::tungstenite::Error as E;
        let mut req = format!("{}{path}", t.base).into_client_request().map_err(|e| DialError::Other(e.to_string()))?;
        let h = req.headers_mut();
        for (k, v) in [(PREVIEW_TOKEN_HEADER, &t.token), (SECRET_HEADER, &t.secret)] {
            if !v.expose().is_empty() {
                h.insert(k, HeaderValue::from_str(v.expose()).map_err(|_| DialError::Other("a header that is not text".into()))?);
            }
        }
        // The link's own connections are not use of the box: redialling them
        // after a platform restart must not reset its idle clock (the box's
        // agent judges what really happens on it).
        h.insert("x-pt-activity", HeaderValue::from_static("none"));
        if !t.secret.expose().is_empty() {
            let p = format!("{SECRET_PROTOCOL}{}", t.secret.expose());
            h.insert("sec-websocket-protocol", HeaderValue::from_str(&p).map_err(|_| DialError::Other("a secret that is not a token".into()))?);
        }
        let one = |req: tungstenite_request::Request| async move {
            match ptxp_api::ws::connect_request(req, Some(ws_config())).await {
                Ok((ws, _)) => Ok(ws),
                Err(E::Http(r)) if matches!(r.status().as_u16(), 401 | 403 | 404) => Err(DialError::Refused(r.status().as_u16())),
                Err(E::Http(r)) => Err(DialError::Other(format!("{path}: {}", r.status()))),
                Err(e) => Err(DialError::Unreachable(format!("{path}: {e}"))),
            }
        };
        // Up to three tries side by side, the next one started when the
        // last has not answered within HEDGE_AFTER (or failed). The first
        // connection wins; a refusal is an answer; network errors wait for
        // the tries still going.
        let mut tries = futures_util::stream::FuturesUnordered::new();
        tries.push(one(clone_request(&req)));
        let mut started = 1;
        let mut last: Option<String> = None;
        let deadline = tokio::time::Instant::now() + DIAL_TIMEOUT;
        let mut next_at = tokio::time::Instant::now() + HEDGE_AFTER;
        loop {
            tokio::select! {
                r = tries.next(), if !tries.is_empty() => match r {
                    Some(Ok(ws)) => return Ok(ws),
                    Some(Err(e @ DialError::Refused(_))) => return Err(e),
                    Some(Err(DialError::Other(e))) => return Err(DialError::Other(e)),
                    Some(Err(DialError::Unreachable(e))) => {
                        last = Some(e);
                        if tries.is_empty() {
                            if started >= 3 {
                                break;
                            }
                            // It failed fast (no network yet): the next try soon.
                            next_at = next_at.min(tokio::time::Instant::now() + Duration::from_millis(250));
                        }
                    }
                    None => {}
                },
                _ = tokio::time::sleep_until(next_at), if started < 3 => {
                    started += 1;
                    tries.push(one(clone_request(&req)));
                    next_at = tokio::time::Instant::now() + HEDGE_AFTER;
                }
                _ = tokio::time::sleep_until(deadline) => break,
            }
        }
        Err(DialError::Unreachable(match last {
            Some(e) if tries.is_empty() => e,
            _ => format!("{path}: timed out"),
        }))
    }

    /// `d`, or less: a wake ends it (the network may be back).
    pub(crate) async fn pause(&self, d: Duration) {
        let mut w = self.wakes.subscribe();
        tokio::select! {
            _ = tokio::time::sleep(d) => {}
            _ = ptxp_api::wake::next(&mut w) => {}
        }
    }

    /// `/ports` and `/link`, each reconnecting on its own, the `/mux`
    /// pool, and the check that moves shifted ports to 1:1 once they can.
    pub fn spawn_channels(self: &Arc<Self>) -> Vec<JoinHandle<()>> {
        let mut v: Vec<JoinHandle<()>> = ["/ports", "/link"].into_iter().map(|p| tokio::spawn(self.clone().channel(p))).collect();
        for i in 0..mux::POOL {
            v.push(tokio::spawn(self.clone().mux_slot(i)));
        }
        v.push(tokio::spawn(self.clone().rechecker()));
        v
    }

    /// Keep `/mux` connection `i` open: dialled as soon as there is a
    /// transport, redialled when it drops or stalls.
    async fn mux_slot(self: Arc<Self>, i: usize) {
        use std::sync::atomic::Ordering::Relaxed;
        let mut fails = 0u32;
        loop {
            if !self.mux_on.load(Relaxed) {
                return;
            }
            let t = self.current().await;
            match self.dial(&t, MUX_PATH).await {
                Ok(ws) => {
                    let t0 = Instant::now();
                    if i == 0 {
                        log("/mux connected");
                    }
                    let live = self.live;
                    let watch = mux::Watch { live, known: &|| self.terms.every(), boots: self.terms.boot_rx(), wakes: self.wakes.subscribe() };
                    let why = mux::drive(ws, &self.mux[i], live.ping.min(Duration::from_secs(5)), live.idle.min(Duration::from_secs(15)), watch).await;
                    log(&format!("/mux {i} disconnected: {why}"));
                    fails = if t0.elapsed() > Duration::from_secs(10) || why.starts_with(super::protocol::WOKE) { 0 } else { fails + 1 };
                    self.pause(backoff(fails, 200, REDIAL_CAP)).await;
                }
                Err(DialError::Refused(404)) => {
                    if i == 0 {
                        log("the box's agent has no /mux (an older ptxp there): one tunnel per connection");
                    }
                    tokio::time::sleep(Duration::from_secs(60)).await;
                }
                Err(DialError::Refused(_)) | Err(DialError::Other(_)) | Err(DialError::Unreachable(_)) => {
                    fails += 1;
                    self.pause(backoff(fails, 300, REDIAL_CAP)).await;
                }
            }
        }
    }

    #[cfg(test)]
    pub(crate) async fn channel_for_tests(self: Arc<Self>, path: &'static str) {
        self.channel(path).await
    }

    async fn channel(self: Arc<Self>, path: &'static str) {
        use std::sync::atomic::Ordering::Relaxed;
        let mut fails = 0u32;
        // Times in a row another client took this `/link` (an older agent
        // replaces any computer's link with the newest).
        let mut replaced = 0u32;
        // The last connection ended on a quiet heartbeat: the box may have
        // restarted (its agent and secret gone with it), so the first redial
        // that fails prepares the link again, not the third.
        let mut suspect = false;
        // Connections in a row that the agent answered and then dropped
        // within seconds: past a few, each redial waits longer (a flapping
        // agent never makes this computer redial three times a second).
        let mut flaps = 0u32;
        loop {
            let t = self.current().await;
            let link_at = format!("/link?{}", self.who.lock().unwrap().query());
            let at = match path {
                "/ports" => PORTS_V2,
                "/link" => link_at.as_str(),
                p => p,
            };
            match self.dial(&t, at).await {
                Ok(ws) => {
                    log(&format!("{path} connected"));
                    if path == "/link" {
                        self.link_up.store(true, Relaxed);
                        *self.down.lock().unwrap() = None;
                    }
                    let t0 = Instant::now();
                    // A `/link` that holds a minute is this computer's again.
                    let settle = (path == "/link").then(|| {
                        let s = self.clone();
                        tokio::spawn(async move {
                            tokio::time::sleep(Duration::from_secs(60)).await;
                            if !s.standby.load(Relaxed) {
                                s.set_competing(None);
                            }
                        })
                    });
                    let (why, answered) = self.drive(path, ws).await;
                    if let Some(h) = settle {
                        h.abort();
                    }
                    if path == "/link" {
                        self.link_up.store(false, Relaxed);
                        self.set_down(format!("/link disconnected: {why}"));
                    }
                    if path == "/ports" {
                        self.ports_live.store(false, Relaxed);
                        *self.ports_out.lock().unwrap() = None;
                        self.publish();
                    }
                    let held = t0.elapsed();
                    if held > Duration::from_secs(60) {
                        replaced = 0;
                    }
                    match close_code(&why) {
                        // Another link client has this box's `/link` now: back off, never
                        // replace it straight back (two daemons kicked each other off
                        // every few seconds, prod 2026-10-27), never prepare again.
                        Some(super::protocol::CLOSE_REPLACED) => {
                            replaced += 1;
                            fails = 0;
                            let wait = replaced_backoff(replaced);
                            let by = why.split_once(' ').map(|x| x.1).unwrap_or("").trim();
                            let by = by.strip_prefix("replaced by ").or_else(|| (by != "replaced").then_some(by)).unwrap_or("another computer's link (an older ptxp on the machine replaces any link with the newest)");
                            log(&format!("/link replaced by {by} after {} s (#{replaced}): retrying in {} s", held.as_secs(), wait.as_secs()));
                            let mut span = ptxp_api::metrics::Span::start("link.replaced");
                            span.attr("by", by).attr("count", replaced).attr("held_ms", held.as_millis() as u64);
                            self.record(span, false, Some("replaced"));
                            self.set_competing(Some(format!("replaced by {by} ({replaced}× in a row)")));
                            tokio::time::sleep(wait).await;
                            continue;
                        }
                        // The agent refuses this link (a machine linking a machine).
                        Some(super::protocol::CLOSE_REFUSED) => {
                            log(&format!("/link refused: {}", why.split_once(' ').map(|x| x.1).unwrap_or("")));
                            self.set_competing(Some(super::protocol::MACHINE_REFUSED.into()));
                            tokio::time::sleep(Duration::from_secs(60)).await;
                            continue;
                        }
                        _ => {}
                    }
                    log(&format!("{path} disconnected: {why}"));
                    let woke = why.starts_with(super::protocol::WOKE);
                    if answered || woke {
                        fails = 0;
                        suspect = why.starts_with(super::pulse::QUIET);
                        flaps = if woke || t0.elapsed() > Duration::from_secs(10) {
                            0
                        } else {
                            flaps + 1
                        };
                        let quick = Duration::from_millis(if suspect || woke { 50 } else { 300 });
                        let wait = if flaps < FLAPS_BEFORE_BACKOFF {
                            quick
                        } else {
                            backoff(flaps - FLAPS_BEFORE_BACKOFF, 500, Duration::from_secs(30))
                        };
                        if flaps == FLAPS_BEFORE_BACKOFF {
                            log(&format!(
                                "{path} keeps dropping right after it connects: redialling slower"
                            ));
                        }
                        tokio::time::sleep(wait).await;
                        continue;
                    }
                    // Opened and closed with nothing from the agent: the edge
                    // answered for a box whose agent is gone (1011 "upstream
                    // error" after a restart). Prepare again, which starts it,
                    // unless `/ports` proves this transport reaches the agent.
                    fails += 1;
                    if (fails >= 2 || std::mem::take(&mut suspect)) && !self.ports_live.load(Relaxed) {
                        self.invalidate(&t);
                    }
                    self.pause(backoff(fails, 300, REDIAL_CAP)).await;
                }
                Err(DialError::Refused(code)) => {
                    log(&format!("{path}: {code}, preparing the link again"));
                    if path == "/link" {
                        self.set_down(format!("/link refused ({code}): preparing the link again"));
                    }
                    suspect = false;
                    self.invalidate(&t);
                    fails += 1;
                    self.pause(backoff(fails, 250, REDIAL_CAP)).await;
                }
                Err(DialError::Other(e)) => {
                    fails += 1;
                    log(&format!("link: {e}"));
                    if path == "/link" {
                        self.set_down(format!("/link: {e}"));
                    }
                    // An agent that died answers 502 through the preview: after
                    // a few misses (one, after a quiet heartbeat), prepare again
                    // (which restarts it).
                    if (fails.is_multiple_of(3) || std::mem::take(&mut suspect)) && !(path == "/link" && self.ports_live.load(Relaxed)) {
                        self.invalidate(&t);
                    }
                    self.pause(backoff(fails, 300, REDIAL_CAP)).await;
                }
                Err(DialError::Unreachable(e)) => {
                    // The network, not the link: redial over it until it is back.
                    fails += 1;
                    if path == "/link" {
                        self.set_down(format!("the box is unreachable from here: {e}"));
                    }
                    if fails <= 3 || fails.is_multiple_of(30) {
                        log(&format!("link: {e}"));
                    }
                    self.pause(backoff(fails, 300, REDIAL_CAP)).await;
                }
            }
        }
    }

    /// One connection until it drops; pings keep proxies from idling it out,
    /// the agent's heartbeat proves the box itself is still behind it.
    /// The reason it ended, and whether the agent itself ever said anything.
    async fn drive(self: &Arc<Self>, path: &str, ws: Ws) -> (String, bool) {
        let mut answered = false;
        // A box's commands wait for the link to come back (stream.rs), however this connection ends.
        struct Down(Option<Arc<super::stream::Procs>>);
        impl Drop for Down {
            fn drop(&mut self) {
                if let Some(p) = &self.0 {
                    p.link_down();
                }
            }
        }
        let _down = Down((path == "/link").then(|| self.procs.clone()));
        if path == "/link" {
            self.procs.link_up();
        }
        let why = self.drive_inner(path, ws, &mut answered).await;
        (why, answered)
    }

    async fn drive_inner(self: &Arc<Self>, path: &str, ws: Ws, answered: &mut bool) -> String {
        let (mut tx, mut rx) = ws.split();
        let (out, mut queue) = mpsc::unbounded_channel::<Message>();
        // File bytes (`fs.pread`) wait behind everything else on /link: a
        // stat or a heartbeat never queues behind megabytes of a read.
        let (bulk, mut bulk_queue) = mpsc::unbounded_channel::<Message>();
        let live = self.live;
        let mut ping = tokio::time::interval(live.ping.min(live.heartbeat / 3));
        ping.tick().await;
        // The agent's heartbeat, looked at every second: quiet for three of
        // its beats, or a new boot heard on another connection, ends this one.
        let mut check = tokio::time::interval(live.check());
        check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        check.tick().await;
        let mut boots = self.terms.boot_rx();
        let mut wakes = self.wakes.subscribe();
        // This computer's own heartbeat on /link: the agent's /mac fails fast
        // once these stop (WebSocket pings may be answered by the edge alone).
        let mut beat_out = tokio::time::interval(super::protocol::COMPUTER_BEAT);
        let beats_out = path == "/link";
        use std::sync::atomic::Ordering::Relaxed;
        let mut last = Instant::now();
        let mut pulse = super::pulse::Pulse::new(self.beating.load(Relaxed), live.burst());
        if path == "/ports" {
            *self.ports_out.lock().unwrap() = Some(out.clone());
            self.ports.lock().unwrap().relayed = None;
            self.send_relays();
        }
        loop {
            tokio::select! {
                m = rx.next() => {
                    let m = match m {
                        None => return "closed".into(),
                        Some(Err(e)) => return e.to_string(),
                        Some(Ok(m)) => m,
                    };
                    last = Instant::now();
                    let text = match m {
                        Message::Binary(b) if super::stream::parse(&b).is_some() => {
                            *answered = true;
                            self.procs.on_frame(&b, &bulk);
                            continue;
                        }
                        Message::Text(t) => t.to_string(),
                        Message::Binary(b) => String::from_utf8_lossy(&b).into_owned(),
                        Message::Close(f) => return f.map(|f| format!("{} {}", f.code, f.reason)).unwrap_or_else(|| "closed".into()),
                        _ => continue,
                    };
                    *answered = true;
                    if let Some(boot) = parse_heartbeat(&text) {
                        if let Some(b) = super::protocol::heartbeat_build(&text) {
                            self.saw_build(b);
                        }
                        let gap = pulse.beat(&boot);
                        self.beating.store(true, Relaxed);
                        self.terms.beat(&boot, gap);
                        self.saw_boot(boot);
                    } else if path == "/ports" {
                        if let Some(m) = PortsMsg::parse(&text) {
                            self.on_msg(m).await;
                            self.ports_live.store(true, Relaxed);
                        } else if let Some(c) = super::cleanup::CleanMsg::parse(&text) {
                            self.write_clean(&c.clean);
                        }
                    } else if let Some(r) = super::protocol::LinkRole::parse(&text) {
                        self.on_role(r);
                    } else {
                        self.on_request(text, out.clone(), bulk.clone());
                    }
                }
                biased_m = async { tokio::select! { biased; m = queue.recv() => m, m = bulk_queue.recv() => m } } => {
                    let Some(m) = biased_m else { continue };
                    match tokio::time::timeout(SEND_TIMEOUT, tx.send(m)).await {
                        Ok(Ok(())) => {}
                        Ok(Err(e)) => return e.to_string(),
                        Err(_) => return "a send did not complete".into(),
                    }
                }
                _ = beat_out.tick(), if beats_out => {
                    let _ = out.send(Message::Text(super::protocol::heartbeat("computer").into()));
                }
                r = boots.changed() => {
                    if r.is_ok() && pulse.outlived(boots.borrow_and_update().as_deref()) {
                        return format!("{} restarted (a new boot id on another connection)", self.label());
                    }
                }
                // Its timers did not run while this computer slept: the
                // connection is from before, and its far end forgot it.
                _ = ptxp_api::wake::next(&mut wakes) => return super::protocol::WOKE.to_string(),
                _ = check.tick() => {
                    if let Some(super::pulse::Gone::Quiet(q)) = pulse.check(self.terms.every(), live.heartbeat_min, live.heartbeat, live.check()) {
                        return format!("{} for {} s", super::pulse::QUIET, q.as_secs());
                    }
                }
                _ = ping.tick() => {
                    if last.elapsed() > live.idle {
                        return "no answer to pings".into();
                    }
                    match tokio::time::timeout(SEND_TIMEOUT, tx.send(Message::Ping(Vec::new().into()))).await {
                        Ok(Ok(())) => {}
                        Ok(Err(e)) => return e.to_string(),
                        Err(_) => return "a ping did not go out".into(),
                    }
                }
            }
        }
    }

    /// The agent says whether this `/link` answers the box or stands by.
    fn on_role(&self, r: super::protocol::LinkRole) {
        use std::sync::atomic::Ordering::Relaxed;
        let standby = r.link_role == "standby";
        let was = self.standby.swap(standby, Relaxed);
        if standby {
            let by = r.by.unwrap_or_else(|| "another computer".into());
            if !was {
                log(&format!("/link standing by: {by} answers this machine's requests (both stay linked)"));
            }
            self.set_competing(Some(format!("{by} answers this machine's requests; this computer stands by")));
        } else {
            if was {
                log("/link answers this machine's requests again");
            }
            self.set_competing(None);
        }
    }

    /// The agent's build as its heartbeat says: logged when it changes, in
    /// the table for `ptxp doctor` (a box agent older or newer than this computer's ptxp).
    fn saw_build(&self, b: String) {
        let mut cur = self.agent_build.lock().unwrap();
        if cur.as_deref() != Some(b.as_str()) {
            let me = ptxp_api::build::Build::this().label();
            log(&format!("{} runs ptxp {b}{}", self.label(), if b == me { String::new() } else { format!(" (this computer: {me})") }));
            *cur = Some(b);
            drop(cur);
            self.publish();
        }
    }

    /// A boot id unlike the last one: the box restarted under the link.
    fn saw_boot(&self, boot: String) {
        let mut cur = self.boot.lock().unwrap();
        if cur.as_ref().is_some_and(|c| *c != boot && !boot.is_empty()) {
            log(&format!("{} restarted", self.label()));
        }
        *cur = Some(boot);
    }

    fn on_request(&self, text: String, out: mpsc::UnboundedSender<Message>, bulk: mpsc::UnboundedSender<Message>) {
        let (policy, ports, home) = ((self.policy)(), self.port_map(), self.home.clone());
        let (sharer, label, notify, recheck) = (self.sharer.get().cloned(), self.label(), self.notify, self.recheck.clone());
        let procs = self.procs.clone();
        tokio::spawn(async move {
            let res = match serde_json::from_str::<Request>(&text) {
                // A stream (stream.rs): its frames go out with file bytes, behind control.
                Ok(q) if matches!(q.op, super::Op::ExecStream | super::Op::TcpOpen) => {
                    if q.op == super::Op::ExecStream && policy.exec {
                        exec_seen(&label, q.args.get("cmd").and_then(|v| v.as_str()).unwrap_or(""), notify);
                    }
                    let own_ports = ports.iter().map(|(b, l)| (*b, *l)).collect();
                    let cx = super::stream::StartCtx { policy: &policy, home: &home, own_ports, label: &label, notify };
                    match procs.start(q.op, q.id, &q.args, cx, bulk.clone()).await {
                        Ok(v) => Response::ok(q.id, v),
                        Err(e) => Response::err(q.id, e),
                    }
                }
                // A share link is minted here, with this computer's login; a
                // box asks for a private one only, and the user is told.
                Ok(q) if q.op == super::Op::Share => {
                    let port = q.args.get("port").and_then(|v| v.as_u64()).and_then(|p| u16::try_from(p).ok()).unwrap_or(0);
                    let ttl = q.args.get("ttl_seconds").and_then(|v| v.as_u64()).unwrap_or(86_400).clamp(60, 7 * 86_400);
                    match sharer {
                        None => Response::err(q.id, "this computer's link cannot make share links: update ptxp here"),
                        Some(_) if q.args.get("public").and_then(|v| v.as_bool()) == Some(true) => {
                            Response::err(q.id, "a box cannot make a public link: run `ptxp share <port> --public` on your computer")
                        }
                        Some(f) => match f(port, Duration::from_secs(ttl)).await {
                            Ok(v) => {
                                // The box relays the port if its server is on loopback only.
                                recheck.notify_one();
                                if notify {
                                    answer::notify(&format!("Platinum · {label}"), &format!("the box made a private share link for its port {port}"));
                                }
                                Response::ok(q.id, v)
                            }
                            Err(e) => Response::err(q.id, e),
                        },
                    }
                }
                // Boxes for a box's agents: the binary's autopilot decides (budget, ask).
                Ok(q) if q.op == super::Op::Scale => match super::scale::answer(&label, &q.args).await {
                    Ok(v) => Response::ok(q.id, v),
                    Err(e) => Response::err(q.id, e),
                },
                Ok(q) => match answered(&policy, &q, &ports, &home, &label, notify).await {
                    Ok((v, Some(data))) => {
                        let _ = bulk.send(Message::Binary(super::protocol::bin_frame(&Response::ok(q.id, v), &data).into()));
                        return;
                    }
                    Ok((v, None)) => Response::ok(q.id, v),
                    Err(e) => {
                        if super::protocol::fs_errno(&e) == Some("EACCES") {
                            refused(&label, &e);
                        }
                        Response::err(q.id, e)
                    }
                },
                // A newer box asking for something this ptxp does not know.
                Err(_) => {
                    let id = serde_json::from_str::<serde_json::Value>(&text).ok().and_then(|v| v.get("id")?.as_u64()).unwrap_or(0);
                    Response::err(id, "this computer's ptxp does not know that request: update ptxp here")
                }
            };
            if let Ok(s) = serde_json::to_string(&res) {
                let _ = out.send(Message::Text(s.into()));
            }
        });
    }

    /// A new list from the box: forward and drop through the gate.
    pub async fn on_msg(self: &Arc<Self>, m: PortsMsg) {
        {
            let mut st = self.ports.lock().unwrap();
            st.latest = m.ports.into_iter().map(|l| (l.port, l)).collect();
            if m.eph.is_some() {
                st.eph = m.eph;
            }
        }
        self.evaluate().await;
    }

    /// Bind what the gate lets through, unbind what closed, then say so.
    pub(crate) async fn evaluate(self: &Arc<Self>) {
        let _g = self.eval.lock().await;
        let cfg = self.cfg();
        let t = *self.timing.lock().unwrap();
        let now = Instant::now();
        let step = {
            let fwd: BTreeSet<u16> = self.forwards.lock().unwrap().keys().copied().collect();
            let mut st = self.ports.lock().unwrap();
            let listening: BTreeSet<u16> = st.latest.values().filter(|l| !super::protocol::not_forwarded(l.port) && !l.platform).map(|l| l.port).collect();
            let eph = st.eph.unwrap_or(DEFAULT_EPHEMERAL);
            let step = st.gate.step(now, &listening, &fwd, eph, &cfg, &t);
            st.waiting = step
                .waiting
                .iter()
                .map(|(p, left, h)| Waiting { box_port: *p, why: gate::waiting_why(*left, *h), process: st.latest.get(p).and_then(proc_label) })
                .collect();
            st.ignored = step.ignored.clone();
            step
        };
        for p in &step.drop {
            if let Some(f) = self.forwards.lock().unwrap().remove(p) {
                f.tasks.iter().for_each(JoinHandle::abort);
                log(&format!("stopped forwarding box port {p}"));
            }
        }
        for p in &step.forward {
            self.forward(*p, &cfg).await;
        }
        if let Some(at) = step.next {
            self.wake(at);
        }
        self.publish();
    }

    /// Evaluate again at `at` (a hold or a grace ends), once.
    fn wake(self: &Arc<Self>, at: Instant) {
        {
            let mut st = self.ports.lock().unwrap();
            if st.wake_at.is_some_and(|w| w <= at && w > Instant::now()) {
                return;
            }
            st.wake_at = Some(at);
        }
        let s = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep_until(at.into()).await;
            {
                let mut st = s.ports.lock().unwrap();
                if st.wake_at == Some(at) {
                    st.wake_at = None;
                }
            }
            s.evaluate().await;
        });
    }

    /// Where box port `p` goes here: its pin, else the same number, else the
    /// port it got last time, else the next free one (remembered).
    async fn choose_local(&self, p: u16, cfg: &PortsConfig) -> Option<(u16, Vec<TcpListener>, Mapping)> {
        if let Some(&pin) = cfg.pins.get(&p) {
            if let Some(ls) = bind_at(pin).await {
                return Some((pin, ls, Mapping::Pinned));
            }
            log(&format!("box port {p}: its pinned port {pin} is busy here"));
        }
        if let Some(ls) = bind_at(p).await {
            return Some((p, ls, Mapping::Same));
        }
        let (mine, others) = {
            let st = self.ports.lock().unwrap();
            let mut others: BTreeSet<u16> = self.forwards.lock().unwrap().values().map(|f| f.local).collect();
            others.extend(st.remembered.iter().filter(|(b, _)| **b != p).map(|(_, l)| *l));
            others.extend(cfg.pins.iter().filter(|(b, _)| **b != p).map(|(_, l)| *l));
            (st.remembered.get(&p).copied(), others)
        };
        if let Some(r) = mine.filter(|r| !others.contains(r)) {
            if let Some(ls) = bind_at(r).await {
                return Some((r, ls, Mapping::Shifted));
            }
        }
        for i in 1..PORT_TRIES {
            let Some(q) = p.checked_add(i) else { break };
            if others.contains(&q) {
                continue;
            }
            if let Some(ls) = bind_at(q).await {
                self.ports.lock().unwrap().remembered.insert(p, q);
                return Some((q, ls, Mapping::Shifted));
            }
        }
        None
    }

    async fn forward(self: &Arc<Self>, p: u16, cfg: &PortsConfig) {
        // From the box's port list arriving to bound here (the box polls
        // its listeners every PORTS_POLL_MS on top of this).
        let mut span = ptxp_api::metrics::Span::start("port.forward");
        span.attr("port", p);
        let Some((local, listeners, mapping)) = self.choose_local(p, cfg).await else {
            log(&format!("box port {p}: no free port here from {p} to {}", p.saturating_add(PORT_TRIES - 1)));
            self.record(span, false, Some("no_free_port"));
            return;
        };
        span.attr("remapped", local != p);
        self.record(span, true, None);
        let tasks = listeners.into_iter().map(|l| tokio::spawn(self.clone().accept(l, p))).collect();
        let gen = self.gens.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let process = self.ports.lock().unwrap().latest.get(&p).and_then(proc_label).unwrap_or_default();
        let protocol = if probe::known_tcp(&process) { Proto::Tcp } else { Proto::Unknown };
        let why = (mapping == Mapping::Pinned).then(|| "pinned in ptxp.toml".to_string());
        self.forwards.lock().unwrap().insert(p, Forward { local, tasks, since: table::now_secs(), mapping, holder: None, why, protocol, probes: 0, refs: BTreeSet::new(), gen });
        log(&match mapping {
            Mapping::Same => format!("forwarding localhost:{local}"),
            Mapping::Shifted => format!("forwarding localhost:{local} (box port {p}; {p} is busy here)"),
            Mapping::Pinned => format!("forwarding localhost:{local} (box port {p}, pinned)"),
        });
        tokio::spawn(self.clone().after_bind(p, gen));
    }

    /// (local, mapping, protocol) of box port `p`'s forward, while it is bind `gen`.
    fn fwd(&self, p: u16, gen: u64) -> Option<(u16, Mapping, Proto)> {
        self.forwards.lock().unwrap().get(&p).filter(|f| f.gen == gen).map(|f| (f.local, f.mapping, f.protocol))
    }

    fn update(&self, p: u16, gen: u64, f: impl FnOnce(&mut Forward)) -> bool {
        match self.forwards.lock().unwrap().get_mut(&p).filter(|x| x.gen == gen) {
            Some(x) => {
                f(x);
                true
            }
            None => false,
        }
    }

    /// Who holds the number here (shifted), then what the port speaks.
    async fn after_bind(self: Arc<Self>, p: u16, gen: u64) {
        let Some((_, mapping, proto)) = self.fwd(p, gen) else { return };
        if mapping == Mapping::Shifted {
            let h = tokio::task::spawn_blocking(move || holder::holder(p)).await.ok().flatten();
            let why = holder::why_busy(p, h.as_ref());
            let local = self.fwd(p, gen).map(|x| x.0).unwrap_or(0);
            let who = h.as_ref().map(|h| format!("this computer's {} has {p}", h.describe())).unwrap_or_else(|| format!("{p} is taken here"));
            self.shift_notice(format!("box :{p} → localhost:{local} ({who})"));
            if self.update(p, gen, |f| {
                f.holder = h;
                f.why = Some(why);
            }) {
                self.check_warnings();
                self.publish();
            }
        }
        if proto == Proto::Unknown {
            self.probe(p, gen).await;
        } else if proto == Proto::Tcp && self.cfg().notify == table::NotifyMode::All {
            self.announce(p);
        }
    }

    /// Ask the port whether it speaks HTTP; an HTTP app is announced and its
    /// pages scanned for the other box ports they call.
    async fn probe(self: &Arc<Self>, p: u16, gen: u64) {
        let Some((local, _, _)) = self.fwd(p, gen) else { return };
        let proto = probe::http(local, Duration::from_secs(4)).await;
        if !self.update(p, gen, |f| {
            f.protocol = proto;
            f.probes += 1;
        }) {
            return;
        }
        self.publish();
        match proto {
            Proto::Http => {
                self.announce(p);
                let refs = probe::app_refs(local).await;
                if !refs.is_empty() && self.update(p, gen, |f| f.refs = refs) {
                    self.check_warnings();
                    self.publish();
                }
            }
            Proto::Tcp if self.cfg().notify == table::NotifyMode::All => self.announce(p),
            _ => {}
        }
    }

    /// A port that is not 1:1 is said clearly, several at once as one notification.
    fn shift_notice(self: &Arc<Self>, text: String) {
        if !self.notify || self.cfg().notify == table::NotifyMode::None {
            return;
        }
        let first = {
            let mut st = self.ports.lock().unwrap();
            st.shifts.push(text);
            st.shifts.len() == 1
        };
        if first {
            let s = self.clone();
            let wait = self.timing.lock().unwrap().notify_batch;
            tokio::spawn(async move {
                tokio::time::sleep(wait).await;
                let all = std::mem::take(&mut s.ports.lock().unwrap().shifts);
                if !all.is_empty() {
                    answer::notify_open(&format!("Platinum · {}: ports shifted", s.label()), &all.join("; "), None);
                }
            });
        }
    }

    /// One notification per newly reachable port, several within the batch
    /// window as one (`localhost:3000, :8008 ready`); never an ephemeral
    /// port, never the same one twice within ten minutes.
    fn announce(self: &Arc<Self>, p: u16) {
        if !self.notify || self.cfg().notify == table::NotifyMode::None {
            return;
        }
        let first = {
            let mut st = self.ports.lock().unwrap();
            let eph = st.eph.unwrap_or(DEFAULT_EPHEMERAL);
            if gate::in_range(p, eph) && !gate::DEV_PORTS.contains(&p) && !self.cfg().pins.contains_key(&p) {
                return;
            }
            if st.notified.get(&p).is_some_and(|t| t.elapsed() < RENOTIFY) {
                return;
            }
            st.notified.insert(p, Instant::now());
            st.batch.push(p);
            st.batch.len() == 1
        };
        if first {
            let s = self.clone();
            let wait = self.timing.lock().unwrap().notify_batch;
            tokio::spawn(async move {
                tokio::time::sleep(wait).await;
                s.flush_notes();
            });
        }
    }

    fn flush_notes(&self) {
        let ports = std::mem::take(&mut self.ports.lock().unwrap().batch);
        let rows: Vec<(u16, u16, bool)> = {
            let f = self.forwards.lock().unwrap();
            ports.iter().filter_map(|p| f.get(p).map(|x| (*p, x.local, x.protocol == Proto::Http))).collect()
        };
        if rows.is_empty() {
            return;
        }
        let parts: Vec<String> = rows
            .iter()
            .enumerate()
            .map(|(i, (b, l, _))| {
                let at = if i == 0 { format!("localhost:{l}") } else { format!(":{l}") };
                if b == l { at } else { format!("{at} (box {b})") }
            })
            .collect();
        let url = rows.iter().find(|r| r.2).map(|(_, l, _)| format!("http://localhost:{l}"));
        answer::notify_open(&format!("Platinum · {}", self.label()), &format!("{} ready", parts.join(", ")), url.as_deref());
    }

    /// The warnings now: an HTTP app whose pages call a box port that is
    /// not 1:1 here (the browser reaches this computer's own server there).
    fn warnings(&self) -> Vec<Warning> {
        let f = self.forwards.lock().unwrap();
        let mut out = Vec::new();
        for (app, a) in f.iter().filter(|(_, a)| a.protocol == Proto::Http) {
            for r in &a.refs {
                let Some(x) = f.get(r).filter(|x| x.local != *r) else { continue };
                let who = x.holder.as_ref().map(|h| format!("this computer's own {}", h.describe())).unwrap_or_else(|| "another process here".into());
                let stop = x.holder.as_ref().and_then(|h| h.stop.clone()).map(|c| format!(" (`{c}`)")).unwrap_or_default();
                out.push(Warning {
                    app: *app,
                    port: *r,
                    text: format!(
                        "your browser's app on :{} uses :{r}, but {who} has it (the box's {r} is on :{}): stop it{stop} and ptxp maps it 1:1",
                        a.local, x.local
                    ),
                });
            }
        }
        out
    }

    /// A warning not seen before is a notification too.
    fn check_warnings(&self) {
        let ws = self.warnings();
        let new: Vec<Warning> = {
            let mut st = self.ports.lock().unwrap();
            ws.into_iter().filter(|w| st.warned.insert((w.app, w.port))).collect()
        };
        for w in new {
            log(&w.text);
            if self.notify && self.cfg().notify != table::NotifyMode::None {
                answer::notify_open(&format!("Platinum · {}: port {} is not the box's", self.label(), w.port), &w.text, None);
            }
        }
    }

    /// Every `recheck` (or at once when asked): a shifted port whose own
    /// number came free here moves to it (the new listeners up before the
    /// old ones go), and a probe that got no answer is tried again.
    async fn rechecker(self: Arc<Self>) {
        loop {
            let every = self.timing.lock().unwrap().recheck;
            tokio::select! {
                _ = tokio::time::sleep(every) => {}
                _ = self.recheck.notified() => {}
            }
            let cfg = self.cfg();
            type Shifted = Vec<(u16, u64, u16)>;
            let (shifted, unknown): (Shifted, Vec<(u16, u64)>) = {
                let f = self.forwards.lock().unwrap();
                (
                    f.iter().filter(|(_, x)| x.mapping == Mapping::Shifted).map(|(p, x)| (*p, x.gen, x.local)).collect(),
                    f.iter().filter(|(_, x)| x.protocol == Proto::Unknown && x.probes > 0 && x.probes < PROBES).map(|(p, x)| (*p, x.gen)).collect(),
                )
            };
            let mut changed = false;
            for (p, gen, was) in shifted {
                let (target, mapping) = match cfg.pins.get(&p) {
                    Some(pin) => (*pin, Mapping::Pinned),
                    None => (p, Mapping::Same),
                };
                if target == was {
                    continue;
                }
                let Some(ls) = bind_at(target).await else { continue };
                let mut tasks: Vec<JoinHandle<()>> = ls.into_iter().map(|l| tokio::spawn(self.clone().accept(l, p))).collect();
                let mut old = Vec::new();
                let swapped = self.update(p, gen, |f| {
                    old = std::mem::replace(&mut f.tasks, std::mem::take(&mut tasks));
                    f.local = target;
                    f.mapping = mapping;
                    f.holder = None;
                    f.why = None;
                });
                if swapped {
                    old.iter().for_each(JoinHandle::abort);
                    log(&format!("box port {p} is on localhost:{target} now ({target} came free here; it was on localhost:{was})"));
                    if self.notify && cfg.notify != table::NotifyMode::None {
                        answer::notify_open(&format!("Platinum · {}", self.label()), &format!("box :{p} now at localhost:{target}"), None);
                    }
                    self.ports.lock().unwrap().warned.retain(|(_, r)| *r != p);
                    changed = true;
                } else {
                    tasks.iter().for_each(JoinHandle::abort);
                }
            }
            for (p, gen) in unknown {
                let s = self.clone();
                tokio::spawn(async move { s.probe(p, gen).await });
            }
            self.send_relays();
            if changed {
                self.publish();
            }
        }
    }

    /// The table as it is now.
    pub fn table(&self) -> table::Table {
        let warnings = self.warnings();
        let st = self.ports.lock().unwrap();
        let ports = self
            .forwards
            .lock()
            .unwrap()
            .iter()
            .map(|(b, f)| {
                let l = st.latest.get(b);
                PortRow {
                    box_port: *b,
                    local_port: f.local,
                    mapping: f.mapping,
                    address: format!("localhost:{}", f.local),
                    url: (f.protocol == Proto::Http).then(|| format!("http://localhost:{}", f.local)),
                    protocol: f.protocol,
                    process: l.and_then(proc_label),
                    pid: l.and_then(|l| l.pid),
                    holder: f.holder.clone(),
                    why: f.why.clone(),
                    since: f.since,
                }
            })
            .collect();
        table::Table {
            box_name: self.label(),
            running: true,
            connected: self.ports_out.lock().unwrap().is_some(),
            computer: Some(ptxp_api::util::hostname()),
            updated: table::now_secs(),
            ports,
            waiting: st.waiting.clone(),
            ignored: st.ignored.clone(),
            warnings,
            remembered: st.remembered.clone(),
            shares: if self.state_file.get().is_some() { super::share::for_box(&self.label()).into_iter().map(|(p, s)| (p, s.url)).collect() } else { BTreeMap::new() },
            competing: self.competing.lock().unwrap().clone(),
            agent_build: self.agent_build.lock().unwrap().clone(),
        }
    }

    /// The ports shared from this computer, to the box when they changed.
    fn send_relays(&self) {
        if self.state_file.get().is_none() {
            return;
        }
        let want: Vec<u16> = super::share::for_box(&self.label()).into_keys().collect();
        let mut st = self.ports.lock().unwrap();
        if st.relayed.as_ref() == Some(&want) {
            return;
        }
        if let Some(out) = self.ports_out.lock().unwrap().as_ref() {
            if let Ok(s) = serde_json::to_string(&super::protocol::Relay { relay: want.clone() }) {
                if out.send(Message::Text(s.into())).is_ok() {
                    st.relayed = Some(want);
                }
            }
        }
    }

    /// The table to its file, the legacy ports file, and the box.
    pub(crate) fn publish(&self) {
        let t = self.table();
        if let Some(p) = self.state_file.get() {
            let _ = table::write(&p, &t);
        }
        self.write_ports();
        if let Some(out) = self.ports_out.lock().unwrap().as_ref() {
            if let Ok(s) = serde_json::to_string(&super::protocol::Forwarded { forwarded: t }) {
                let _ = out.send(Message::Text(s.into()));
            }
        }
    }

    async fn accept(self: Arc<Self>, l: TcpListener, box_port: u16) {
        loop {
            let (sock, peer) = match l.accept().await {
                Ok(c) => c,
                Err(e) => {
                    // Out of fds and the like: do not spin.
                    log(&format!("box port {box_port}: accept on {}: {e}", l.local_addr().map(|a| a.to_string()).unwrap_or_default()));
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                }
            };
            let _ = sock.set_nodelay(true);
            tokio::spawn(self.clone().tunnel(sock, box_port, peer));
        }
    }

    /// Bytes read before the WebSocket opens wait in the socket: nothing is lost.
    /// A connection that could not reach the box says why in the log.
    async fn tunnel(self: Arc<Self>, sock: TcpStream, box_port: u16, peer: SocketAddr) {
        if self.mux_on.load(std::sync::atomic::Ordering::Relaxed) {
            if let Some(c) = mux::pick(&self.mux) {
                return c.carry(box_port, sock).await;
            }
        }
        let t0 = Instant::now();
        let Ok(t) = tokio::time::timeout(Duration::from_secs(30), self.current()).await else {
            log(&format!("box port {box_port}: a connection from {peer} dropped: no link for 30 s"));
            return;
        };
        let res = self.dial(&t, &format!("/tcp?port={box_port}")).await;
        let took = t0.elapsed();
        if took > SLOW_TUNNEL {
            log(&format!("box port {box_port}: a connection from {peer} took {} ms to reach the box", took.as_millis()));
        }
        match res {
            Ok(ws) => tunnel::pump(ws, sock).await,
            Err(DialError::Refused(code)) => {
                log(&format!("box port {box_port}: a connection from {peer} was refused ({code}): preparing the link again"));
                self.invalidate(&t)
            }
            Err(DialError::Other(e) | DialError::Unreachable(e)) => log(&format!("box port {box_port}: a connection from {peer} dropped: {e}")),
        }
    }

    pub fn stop_all(&self) {
        for (_, f) in std::mem::take(&mut *self.forwards.lock().unwrap()) {
            f.tasks.iter().for_each(JoinHandle::abort);
        }
        self.publish();
    }

    /// The box's cleanup record as it sent it, for `ptxp status`.
    fn write_clean(&self, r: &super::cleanup::Record) {
        let Some(p) = self.clean_file.get() else { return };
        if let Ok(t) = serde_json::to_vec(r) {
            let _ = ptxp_api::config::write_atomic(&p, &t, 0o600);
        }
    }

    /// `{"<box port>": <local port>}`, replaced whole.
    fn write_ports(&self) {
        let Some(p) = self.ports_file.get() else { return };
        let m: BTreeMap<String, u16> = self.forwards.lock().unwrap().iter().map(|(k, f)| (k.to_string(), f.local)).collect();
        if let Ok(t) = serde_json::to_vec(&m) {
            let _ = ptxp_api::config::write_atomic(&p, &t, 0o600);
        }
    }
}

/// `addr` bound and listening. SO_REUSEADDR so a port we just let go (its
/// connections in TIME_WAIT) binds again; [`busy`] keeps it from shadowing.
fn listen(addr: SocketAddr) -> io::Result<TcpListener> {
    let s = if addr.is_ipv4() { TcpSocket::new_v4()? } else { TcpSocket::new_v6()? };
    s.set_reuseaddr(true)?;
    s.bind(addr)?;
    s.listen(1024)
}

/// Something here answers on `port` already (a wildcard listener included,
/// which macOS would otherwise let a 127.0.0.1 bind shadow).
async fn busy(port: u16) -> bool {
    for ip in [IpAddr::V4(Ipv4Addr::LOCALHOST), IpAddr::V6(Ipv6Addr::LOCALHOST)] {
        let c = TcpStream::connect(SocketAddr::new(ip, port));
        if let Ok(Ok(_)) = tokio::time::timeout(Duration::from_millis(200), c).await {
            return true;
        }
    }
    false
}

/// `p` here on 127.0.0.1 and ::1 when free on both. No IPv6 loopback: 127.0.0.1 alone.
pub(crate) async fn bind_at(p: u16) -> Option<Vec<TcpListener>> {
    if p == 0 || busy(p).await {
        return None;
    }
    let v4 = listen(SocketAddr::from((Ipv4Addr::LOCALHOST, p))).ok()?;
    match listen(SocketAddr::from((Ipv6Addr::LOCALHOST, p))) {
        Ok(v6) => Some(vec![v4, v6]),
        Err(e) if e.kind() == io::ErrorKind::AddrInUse => None,
        Err(_) => Some(vec![v4]),
    }
}

/// The box's port here on 127.0.0.1 and ::1, the same port when free, else
/// the next one free on both (20 tries).
#[cfg(test)]
pub(crate) async fn bind_local(box_port: u16) -> Option<(u16, Vec<TcpListener>)> {
    for i in 0..PORT_TRIES {
        let Some(p) = box_port.checked_add(i) else { break };
        if let Some(ls) = bind_at(p).await {
            return Some((p, ls));
        }
    }
    None
}

// ── run ──────────────────────────────────────────────────────────────────────

/// Every descriptor past stdio closes on exec (sockets made without
/// CLOEXEC, a library's own): the open ones as `/dev/fd` lists them, else
/// every number up to the limit.
pub(crate) fn close_on_exec_all() {
    let set = |fd: i32| {
        // SAFETY: fcntl on a descriptor number; a closed one fails harmlessly.
        unsafe {
            let fl = libc::fcntl(fd, libc::F_GETFD);
            if fl >= 0 && fl & libc::FD_CLOEXEC == 0 {
                libc::fcntl(fd, libc::F_SETFD, fl | libc::FD_CLOEXEC);
            }
        }
    };
    let listed: Option<Vec<i32>> = std::fs::read_dir("/dev/fd").ok().map(|rd| rd.flatten().filter_map(|e| e.file_name().to_str()?.parse().ok()).collect());
    match listed {
        Some(fds) if !fds.is_empty() => fds.into_iter().filter(|fd| *fd > 2).for_each(set),
        _ => {
            // SAFETY: plain query.
            let max = unsafe { libc::getdtablesize() }.clamp(3, 1 << 20);
            (3..max).for_each(set);
        }
    }
}

/// How often the daemon asks the API for its machine's name: a rename made
/// elsewhere (the web page, another computer, the machine itself) re-keys
/// the link within this long. `ptxp rename` here asks at once (SIGUSR1).
const NAME_CHECK: Duration = Duration::from_secs(60);

/// The files this daemon holds under its machine's name.
pub(crate) struct Keys {
    pub(crate) lock: Pidlock,
    pub(crate) endpoint: Option<super::term::Endpoint>,
}

/// `<dir>/link-<name>.<ext>`: the daemon's files ([`ptxp_api::paths`]'s
/// `link_*` under the config dir; a test passes its own dir).
pub(crate) fn at(dir: &Path, name: &str, ext: &str) -> PathBuf {
    dir.join(format!("link-{name}.{ext}"))
}

/// The files of `name`'s daemon that move with a rename (the pidfile and
/// the build are written fresh; the log is the open stdout's, moved).
const MOVING: [&str; 5] = ["ports", "clean", "json", "log", "id"];

/// The build and the box id for the daemon under `name`.
fn write_marks(dir: &Path, name: &str, build: Option<&str>, id: &str) {
    if let Some(b) = build {
        let _ = ptxp_api::config::write_atomic(&at(dir, name, "build"), b.as_bytes(), 0o600);
    }
    let _ = ptxp_api::config::write_atomic(&at(dir, name, "id"), id.as_bytes(), 0o600);
}

/// The machine is now `to`: the daemon's files under `dir` move to the new
/// name and the session takes it, while the connections, the forwarded
/// ports and every open terminal carry on. False when another daemon
/// already holds `to` (this one then ends; that one serves the machine).
pub(crate) fn rekey(s: &Session, keys: &Mutex<Keys>, dir: &Path, to: &str, build: Option<&str>, id: &str) -> bool {
    let from = s.label();
    if from == to {
        return true;
    }
    // Only the case changed, on a disk that ignores case (macOS): the
    // files are ours already; each is renamed to the new spelling in place.
    if from.eq_ignore_ascii_case(to) && same_path(&at(dir, &from, "pid"), &at(dir, to, "pid")) {
        for ext in MOVING.iter().chain(&["pid", "build", "term"]) {
            let _ = std::fs::rename(at(dir, &from, ext), at(dir, to, ext));
        }
        s.set_label(to);
        let _ = s.ports_file.set(at(dir, to, "ports"));
        let _ = s.clean_file.set(at(dir, to, "clean"));
        let _ = s.state_file.set(at(dir, to, "json"));
        if let Some(ep) = keys.lock().unwrap().endpoint.as_mut() {
            ep.set_path(at(dir, to, "term"));
        }
        ptxp_api::renamed::follow_in(dir, &from, to);
        s.publish();
        log(&format!("{from} is now {to}: the link carries on"));
        return true;
    }
    if running_at(&at(dir, to, "pid")) {
        log(&format!("{from} is now {to}, and a link for {to} already runs: this one stops"));
        return false;
    }
    // The build first: a window that finds `to` running checks it before
    // anything else, and would stop a daemon it does not recognise.
    write_marks(dir, to, build, id);
    let lock = match Pidlock::acquire(&at(dir, to, "pid")) {
        Ok(Some(l)) => l,
        Ok(None) => {
            log(&format!("{from} is now {to}, and a link for {to} already runs: this one stops"));
            return false;
        }
        Err(e) => {
            log(&format!("{from} is now {to}, but its pidfile failed ({e}): the link stays under {from}"));
            let _ = std::fs::remove_file(at(dir, to, "build"));
            let _ = std::fs::remove_file(at(dir, to, "id"));
            return true;
        }
    };
    for ext in MOVING {
        let a = at(dir, &from, ext);
        if a.exists() {
            let _ = std::fs::rename(&a, at(dir, to, ext));
        }
    }
    s.set_label(to);
    let _ = s.ports_file.set(at(dir, to, "ports"));
    let _ = s.clean_file.set(at(dir, to, "clean"));
    let _ = s.state_file.set(at(dir, to, "json"));
    {
        let mut k = keys.lock().unwrap();
        if let Some(ep) = k.endpoint.as_mut() {
            if let Err(e) = ep.move_to(at(dir, to, "term")) {
                log(&format!("the terminal endpoint did not move ({e}): new windows use the platform's terminal"));
            }
        }
        // The old pidfile goes with the old lock.
        drop(std::mem::replace(&mut k.lock, lock));
    }
    let _ = std::fs::remove_file(at(dir, &from, "build"));
    write_marks(dir, to, build, id);
    ptxp_api::renamed::follow_in(dir, &from, to);
    s.publish();
    let open = s.terms.open();
    log(&format!("{from} is now {to}: the link carries on (its forwarded ports and {open} open terminal(s) stay)"));
    true
}

/// Asks the running daemon for `from` to look up its machine's name now
/// (after `ptxp rename`): it re-keys itself without dropping anything.
/// False when none runs, or it is another build (whose SIGUSR1 would end
/// it): the caller restarts it instead.
pub fn ask_rekey(from: &str) -> bool {
    let pidfile = ptxp_api::paths::link_pid(from);
    if !running_at(&pidfile) || !is_current(from) {
        return false;
    }
    let Some(pid) = std::fs::read_to_string(&pidfile).ok().and_then(|p| p.trim().parse::<libc::pid_t>().ok()).filter(|p| *p > 1) else { return false };
    // SAFETY: plain syscall.
    unsafe { libc::kill(pid, libc::SIGUSR1) == 0 }
}

/// Waits up to `wait` for a daemon to run under `name`.
pub fn wait_running(name: &str, wait: Duration) -> bool {
    let until = Instant::now() + wait;
    loop {
        if running(name) {
            return true;
        }
        if Instant::now() >= until {
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// A daemon running under another name for the sandbox `id` (the machine
/// was renamed and it has not re-keyed yet): its name.
pub fn serving_elsewhere(id: &str, except: &str) -> Option<String> {
    let rd = std::fs::read_dir(ptxp_api::paths::config_dir()).ok()?;
    rd.flatten().find_map(|e| {
        let n = e.file_name().to_string_lossy().into_owned();
        let name = n.strip_prefix("link-")?.strip_suffix(".id")?.to_string();
        let same = std::fs::read_to_string(e.path()).ok().is_some_and(|v| v.trim() == id);
        (same && name != except && running(&name)).then_some(name)
    })
}

/// Run until killed: write the pidfile, keep /ports and /link connected
/// (each reconnects on its own with backoff; a 401/403/404 re-prepares),
/// bind every box port on 127.0.0.1 and ::1 (same port, else the next
/// free one, 20 tries) with a notification, unbind ports that close.
///
/// A box that went to sleep is not woken (that would keep it up forever):
/// the daemon waits for it to run again (the next attach wakes it). A
/// deleted box ends the daemon. A renamed box keeps its link: the daemon
/// re-keys its files under the new name ([`rekey`]).
pub async fn run(ctx: &Ctx, b: DevBox) -> anyhow::Result<()> {
    if ptxp_api::spec::on_machine() {
        log(&format!("the link to {} does not run here: {}", b.name, ptxp_api::spec::on_machine_text()));
        return Err(CliError::new(ptxp_api::spec::on_machine_text()).code(2).into());
    }
    let Some(lock) = Pidlock::acquire(&ptxp_api::paths::link_pid(&b.name))? else {
        log(&format!("the link to {} is already running", b.name));
        return Ok(());
    };
    let (before, after, _) = raise_fd_limit();
    if after > before {
        log(&format!("descriptors: {before} → {after}"));
    }
    // Before the build is written: `ptxp rename` signals only a daemon of
    // this build, and a SIGUSR1 with no handler would end it.
    let mut usr1 = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::user_defined1())?;
    // The build this daemon is, for `ensure` to compare against.
    let exe = std::env::current_exe().ok();
    let started_as = exe.as_deref().and_then(build_id_of);
    let dir = ptxp_api::paths::config_dir();
    write_marks(&dir, &b.name, started_as.as_deref(), &b.id);
    let home = ptxp_api::paths::home();
    let s = Session::new(b.name.clone(), Arc::new(policy::read), home, true);
    let _ = s.metrics.set(Metrics { client: ctx.client.clone(), id: Mutex::new(b.id.clone()), region: b.region.clone() });
    let _ = s.ports_file.set(ptxp_api::paths::link_ports(&b.name));
    let _ = s.clean_file.set(ptxp_api::paths::link_clean(&b.name));
    let tpath = table::path(&b.name);
    // The shifted ports of the last run: the same box port lands on the same one.
    if let Some(old) = std::fs::read(&tpath).ok().and_then(|x| serde_json::from_slice::<table::Table>(&x).ok()) {
        s.remember(old.remembered);
    }
    let _ = s.state_file.set(tpath);
    s.set_config(Arc::new(table::read_config));
    {
        let (c, sess) = (ctx.clone(), Arc::downgrade(&s));
        let f: ShareFn = Arc::new(move |port, ttl| {
            let (c, sess) = (c.clone(), sess.clone());
            Box::pin(async move {
                // The name now: the machine may have been renamed since.
                let name = sess.upgrade().map(|s| s.label()).ok_or("the link stopped")?;
                let b = boxes::must(&c, Some(&name)).await.map_err(|e| e.to_string())?;
                let sh = super::share::share(&c, &b, port, false, ttl).await.map_err(|e| format!("{e:#}"))?;
                Ok(serde_json::json!({ "url": sh.url, "expires": sh.expires, "public": false }))
            })
        });
        let _ = s.sharer.set(f);
    }
    s.publish();
    log(&format!("link to {} ({})", b.name, b.id));
    // This computer's sleeps and network changes: every connection redials.
    {
        let watcher = ptxp_api::wake::Wakes::spawn();
        let s = s.clone();
        tokio::spawn(async move {
            let mut rx = watcher.subscribe();
            loop {
                ptxp_api::wake::next(&mut rx).await;
                log("this computer slept or its network changed: every connection redials now");
                s.wakes.bump();
            }
        });
    }
    let mut channels = s.spawn_channels();
    // Terminals over the link (term.rs); attach uses the platform's without it.
    let endpoint = match super::term::bind(&ptxp_api::paths::link_term(&b.name)).await {
        Ok((l, token, ep)) => {
            channels.push(tokio::spawn(super::term::serve(s.clone(), l, token)));
            Some(ep)
        }
        Err(e) => {
            log(&format!("terminals over the link are off: {e}"));
            None
        }
    };
    let keys = Mutex::new(Keys { lock, endpoint });
    // The sandbox behind the name (a first `ptxp save` replaces it).
    let id = Mutex::new(b.id.clone());

    let _ = STARTED.set(Instant::now());
    {
        let s2 = s.clone();
        tokio::spawn(async move {
            let n = REPREPARE.get_or_init(tokio::sync::Notify::new);
            loop {
                n.notified().await;
                let cur = s2.transport.borrow().clone();
                if let Some(t) = cur {
                    log("the box's ptxp is newer than its link agent: preparing the link again so the agent runs it");
                    s2.invalidate(&t);
                }
            }
        });
    }
    let preparer = async {
        let mut rx = s.transport.subscribe();
        let mut waiting_for: Option<BoxState> = None;
        let mut waiting_since: Option<Instant> = None;
        loop {
            let _ = rx.wait_for(Option::is_none).await;
            let mut tries = 0u32;
            loop {
                let cur = id.lock().unwrap().clone();
                let b = match boxes::get(ctx, &cur).await {
                    // The box by its name: a first `ptxp save` replaces the
                    // sandbox under it. Gone only when no box has the name.
                    Err(e) if e.is_not_found() => {
                        let label = s.label();
                        match boxes::find(ctx, Some(&label)).await {
                            Ok(Some(nb)) if nb.name == label && nb.id != cur => {
                                log(&format!("{label} is now {}", nb.id));
                                *id.lock().unwrap() = nb.id.clone();
                                write_marks(&dir, &label, None, &nb.id);
                                if let Some(m) = s.metrics.get() {
                                    *m.id.lock().unwrap() = nb.id.clone();
                                }
                                continue;
                            }
                            Ok(_) => return anyhow::Ok(()),
                            Err(e) => {
                                log(&format!("link: {e}"));
                                tries += 1;
                                s.pause(backoff(tries, 1000, Duration::from_secs(30))).await;
                                continue;
                            }
                        }
                    }
                    Err(e) => {
                        log(&format!("link: {e}"));
                        tries += 1;
                        s.pause(backoff(tries, 1000, Duration::from_secs(30))).await;
                        continue;
                    }
                    // Lost, never provisioned or deleted: no start brings it
                    // back, so the link ends instead of polling it forever.
                    Ok(b) if b.state.is_dead() => {
                        log(&format!("{} is {}: the link ends", b.name, b.state.as_str()));
                        return Ok(());
                    }
                    Ok(b) if b.state != BoxState::Running => {
                        if waiting_for.as_ref() != Some(&b.state) {
                            log(&format!("{} is {}: the link resumes when it runs", b.name, b.state.as_str()));
                            s.set_down(format!("{} is {}: the link resumes when it runs", b.name, b.state.as_str()));
                            s.box_away.store(true, std::sync::atomic::Ordering::Relaxed);
                            waiting_for = Some(b.state.clone());
                            waiting_since.get_or_insert_with(Instant::now);
                        }
                        // A restart takes seconds: looked at every 2 s for the
                        // first 3 minutes, then every 10 s (a box left stopped).
                        let left = waiting_since.map(|t| t.elapsed()).unwrap_or_default();
                        let every = if left > Duration::from_secs(3600) {
                            60
                        } else if left > Duration::from_secs(180) {
                            10
                        } else {
                            2
                        };
                        tokio::time::sleep(Duration::from_secs(every)).await;
                        continue;
                    }
                    Ok(b) => b,
                };
                s.box_away.store(false, std::sync::atomic::Ordering::Relaxed);
                waiting_for = None;
                waiting_since = None;
                let mut span = ptxp_api::metrics::Span::start("link.prepare");
                span.attr("attempt", tries + 1);
                match prepare(ctx, &b, &mut span).await {
                    Ok(t) => {
                        log(&format!("prepared in {} ms", span.elapsed().as_millis()));
                        s.record(span, true, None);
                        s.set_transport(Some(t));
                        if let Some(f) = ON_PREPARED.get() {
                            f(b.clone());
                        }
                        break;
                    }
                    Err(e) => {
                        log(&format!("link: {e:#}"));
                        s.set_down(format!("{e:#}"));
                        s.record(span, false, Some(&ptxp_api::metrics::error_code_of(&e)));
                        tries += 1;
                        s.pause(backoff(tries, 1000, Duration::from_secs(30))).await;
                    }
                }
            }
        }
    };
    // The machine's name, looked up every NAME_CHECK and at once on SIGUSR1
    // (`ptxp rename` here). Ends only when another daemon holds the new name.
    let renamer = async {
        let mut tick = tokio::time::interval_at(tokio::time::Instant::now() + NAME_CHECK, NAME_CHECK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            let asked = tokio::select! {
                _ = usr1.recv() => true,
                _ = tick.tick() => false,
            };
            // Asked: the rename was just made; a read may lag it for a moment.
            for attempt in 0..if asked { 6 } else { 1 } {
                if attempt > 0 {
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
                let cur = id.lock().unwrap().clone();
                match boxes::get(ctx, &cur).await {
                    Ok(nb) if !nb.name.is_empty() && nb.name != s.label() => {
                        let from = s.label();
                        if !rekey(&s, &keys, &dir, &nb.name, started_as.as_deref(), &cur) {
                            return;
                        }
                        // The machine takes its name too (a rename on the web
                        // page or another computer never reached it).
                        if nb.state == BoxState::Running {
                            let script = ptxp_api::renamed::on_box_script(&from, &nb.name);
                            if let Err(e) = ptxp_api::exec::exec(ctx, &nb, &script, Duration::from_secs(20)).await {
                                log(&format!("{} did not take its new name now ({e}): it does when the link next prepares", nb.name));
                            }
                        }
                        break;
                    }
                    Ok(_) => {}
                    Err(e) if asked => log(&format!("the machine's name: {e}")),
                    Err(_) => {}
                }
            }
        }
    };
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let mut hup = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::hangup())?;
    // The daily update check (`ptxp update --auto`, its own process): a
    // newer release replaces this binary, and `replaced` below re-execs it.
    if let Some(e) = exe.clone() {
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(600)).await;
                if ptxp_api::build::update_due() && !e.ancestors().any(|a| a.file_name().is_some_and(|n| n == "target")) {
                    let _ = tokio::process::Command::new(&e).args(["update", "--auto"]).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status().await;
                }
                tokio::time::sleep(Duration::from_secs(6 * 3600)).await;
            }
        });
    }
    // The binary replaced on disk (an update, a rebuild): this build's
    // checks are stale, so the new one takes over.
    let log_path = ptxp_api::paths::link_log(&b.name);
    let replaced = async {
        loop {
            tokio::time::sleep(Duration::from_secs(30)).await;
            // The log is this daemon's stdout (appended): kept under its cap
            // while it runs, not only when the next one starts.
            if std::fs::metadata(&log_path).is_ok_and(|m| m.len() > LOG_MAX) {
                if let Ok(f) = std::fs::OpenOptions::new().write(true).open(&log_path) {
                    let _ = f.set_len(0);
                }
            }
            if let (Some(e), Some(was)) = (&exe, &started_as) {
                if build_id_of(e).is_some_and(|now| &now != was) {
                    return;
                }
            }
        }
    };
    let (gone, reexec) = tokio::select! {
        r = preparer => { r?; (true, false) }
        _ = renamer => (false, false),
        _ = term.recv() => (false, false),
        _ = tokio::signal::ctrl_c() => (false, false),
        _ = async { loop { hup.recv().await; } } => (false, false),
        _ = replaced => (false, true),
    };
    let name = s.label();
    if gone {
        log(&format!("{name} is gone: the link stops"));
    }
    // Open terminals first, each told why (attach reconnects at once, to the
    // new build's endpoint): nothing is left to an exec to tear down.
    let why = if reexec { format!("the link to {name} restarts as a new build") } else { format!("the link to {name} stopped") };
    if s.terms.open() > 0 {
        log(&format!("ending {} open terminal(s): {why}", s.terms.open()));
    }
    // Boxes' commands here first: their callers are told while /link still carries it.
    s.procs.stop_all(&if reexec { "your computer's ptxp restarted as a new build".to_string() } else { "the link on your computer stopped".to_string() });
    s.terms.close_all(&why, Duration::from_secs(2)).await;
    channels.iter().for_each(JoinHandle::abort);
    s.stop_all();
    let keys = keys.into_inner().unwrap_or_else(|e| e.into_inner());
    drop(keys.endpoint);
    let _ = std::fs::remove_file(ptxp_api::paths::link_id(&name));
    let _ = std::fs::remove_file(build_file(&name));
    if reexec {
        log("this binary was replaced: the new build takes over");
        drop(keys.lock);
        if let Some(e) = &exe {
            use std::os::unix::process::CommandExt;
            // No socket of this process survives into the new build, where
            // nothing would read it (a window on it would wait forever).
            close_on_exec_all();
            let args = reexec_args(std::env::args_os().skip(1).collect(), &b.name, &name);
            let err = std::process::Command::new(e).args(&args).exec();
            log(&format!("restarting as the new build failed: {err}"));
            // A new build that cannot start: the one the update replaced
            // keeps the link up (`ptxp update --rollback` puts it back).
            let prev = ptxp_api::paths::state_dir().join("ptxp.prev");
            if prev.is_file() {
                let err = std::process::Command::new(&prev).args(&args).exec();
                log(&format!(
                    "restarting as the earlier build failed too: {err}"
                ));
            }
        }
    }
    Ok(())
}

/// The daemon's arguments for its new build, under the name it has now
/// (`link <old> --daemon` → `link <new> --daemon` after a rename).
pub(crate) fn reexec_args(mut args: Vec<std::ffi::OsString>, started: &str, now: &str) -> Vec<std::ffi::OsString> {
    if let Some(i) = args.iter().position(|a| a == "link") {
        if let Some(a) = args.get_mut(i + 1).filter(|a| *a == started) {
            *a = now.into();
        }
    }
    args
}
