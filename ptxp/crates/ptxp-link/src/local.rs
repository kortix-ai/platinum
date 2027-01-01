//! `ptxp local …`: on a box, reach the computer the user works from.
//!
//! One JSON line to the agent's unix socket, one back: the agent forwards it
//! over /link and returns this computer's answer. `PT_LINK_SOCKET` points at
//! another socket (tests).
use super::protocol::{Op, Request, Response, SOCKET_PATH};
use anyhow::Context as _;
use base64::Engine as _;
use ptxp_api::CliError;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

fn socket_path() -> PathBuf {
    std::env::var_os("PT_LINK_SOCKET").map(PathBuf::from).unwrap_or_else(|| SOCKET_PATH.into())
}

fn cli(msg: impl Into<String>) -> anyhow::Error {
    anyhow::Error::new(CliError::new(msg))
}

/// One request over the agent's unix socket. Errors read as the user
/// should see them ("your computer is not connected: …").
pub async fn call(op: Op, args: Value) -> anyhow::Result<Value> {
    call_at(&socket_path(), op, args).await
}

pub(crate) async fn call_at(socket: &Path, op: Op, args: Value) -> anyhow::Result<Value> {
    let sock = UnixStream::connect(socket).await.map_err(|_| {
        anyhow::Error::new(
            CliError::new("no link agent on this box")
                .hint("it starts when your computer connects: run `ptxp attach` (or `ptxp link`) there"),
        )
    })?;
    let (r, mut w) = sock.into_split();
    let mut line = serde_json::to_string(&Request { id: 0, op, args })?;
    line.push('\n');
    w.write_all(line.as_bytes()).await.context("the link agent hung up")?;
    let mut reply = String::new();
    // The agent times out first (exec 15 min, else 120 s); this only guards a wedged agent.
    let wait = op.timeout() + std::time::Duration::from_secs(10);
    let n = tokio::time::timeout(wait, BufReader::new(r).read_line(&mut reply))
        .await
        .map_err(|_| cli("the link agent did not answer"))?
        .context("the link agent hung up")?;
    if n == 0 {
        return Err(cli("the link agent hung up"));
    }
    let r: Response = serde_json::from_str(&reply).map_err(|_| cli("the link agent answered nonsense"))?;
    if r.ok {
        Ok(r.result.unwrap_or(Value::Null))
    } else {
        Err(cli(r.error.unwrap_or_else(|| "failed".into())))
    }
}

/// A `ptxp local` failure that blames the computer, while this box cannot
/// read its own login: the box's problem first, with its fix (2026-12-29:
/// "your computer is not connected" sent the user to the Mac while the
/// box's credentials were root's).
pub fn explain(e: anyhow::Error) -> anyhow::Error {
    explain_with(e, ptxp_api::config::login_problem(), &ptxp_api::config::login_fix())
}

/// [`explain`] with the login's problem and fix given.
pub fn explain_with(e: anyhow::Error, problem: Option<String>, fix: &str) -> anyhow::Error {
    let Some(why) = problem else { return e };
    let Some(c) = e.downcast_ref::<CliError>() else { return e };
    let blames_computer = ["your computer", "no link agent on this box", "the computer went away", "the computer did not answer"].iter().any(|p| c.message.starts_with(p));
    if !blames_computer {
        return e;
    }
    let link = c.message.clone();
    anyhow::Error::new(CliError::new(format!("this box is not signed in ({why})")).hint(format!("{fix}   (then ptxp status here; the link also said: {link})")))
}

/// `mac:~/x` or `local:~/x` → `~/x`.
pub fn mac_path(s: &str) -> Option<&str> {
    s.strip_prefix("mac:").or_else(|| s.strip_prefix("local:"))
}

/// The path on the computer: `mac:`/`local:` dropped, `~` when empty.
fn remote(p: &str) -> &str {
    let p = mac_path(p).unwrap_or(p);
    if p.is_empty() {
        "~"
    } else {
        p
    }
}

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct DirEntry {
    pub name: String,
    pub dir: bool,
    pub size: u64,
    pub mtime: f64,
}

/// Folders first, then by name.
pub async fn ls(path: &str) -> anyhow::Result<Vec<DirEntry>> {
    let v = call(Op::FsList, json!({ "path": remote(path) })).await?;
    let mut rows: Vec<DirEntry> = serde_json::from_value(v).map_err(|_| cli("the link agent answered nonsense"))?;
    sort_entries(&mut rows);
    Ok(rows)
}

pub(crate) fn sort_entries(rows: &mut [DirEntry]) {
    rows.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| a.name.cmp(&b.name)));
}

fn decode(v: &Value) -> anyhow::Result<(Vec<u8>, Option<u32>)> {
    let b = B64.decode(v.get("b64").and_then(Value::as_str).unwrap_or("")).map_err(|_| cli("the link agent answered nonsense"))?;
    Ok((b, v.get("mode").and_then(Value::as_u64).map(|m| m as u32)))
}

/// An answer from a computer whose ptxp predates the chunked ops.
fn unknown_op(e: &anyhow::Error) -> bool {
    e.to_string().contains("does not know that request")
}

fn part_id() -> String {
    ptxp_api::util::rand_hex(8)
}

/// Box → computer in [`super::protocol::CHUNK`]s. None when the computer
/// takes only whole files.
async fn push_chunked(src: &str, to: &str, name: &str, size: u64, mode: u32) -> anyhow::Result<Option<Copied>> {
    use std::os::unix::fs::FileExt;
    if size > super::protocol::MAX_CHUNKED {
        return Err(cli(format!("{src} is over 8 GB: put it on your home volume instead")));
    }
    let f = std::fs::File::open(src).with_context(|| src.to_string())?;
    let part = part_id();
    let mut off = 0u64;
    let mut shown = to.to_string();
    let mut buf = vec![0u8; super::protocol::CHUNK];
    loop {
        let n = (size - off).min(buf.len() as u64) as usize;
        f.read_exact_at(&mut buf[..n], off).with_context(|| src.to_string())?;
        let done = off + n as u64 >= size;
        let r = call(Op::FsWriteAt, json!({ "path": to, "name": name, "part": part, "offset": off, "b64": B64.encode(&buf[..n]), "done": done, "mode": mode })).await;
        let r = match r {
            Err(e) if off == 0 && unknown_op(&e) => return Ok(None),
            r => r?,
        };
        if let Some(s) = r.get("shown").and_then(Value::as_str) {
            shown = s.to_string();
        }
        off += n as u64;
        if done {
            return Ok(Some(Copied { path: format!("mac:{shown}"), bytes: size }));
        }
    }
}

/// Computer → box in chunks into a part file, renamed at the end. None when
/// the computer serves only whole files (or the file is small: one request).
async fn pull_chunked(from: &str, out: &Path) -> anyhow::Result<Option<u64>> {
    use std::os::unix::fs::{FileExt, PermissionsExt};
    let first = match call(Op::FsReadAt, json!({ "path": from, "offset": 0, "len": super::protocol::CHUNK })).await {
        Err(e) if unknown_op(&e) => return Ok(None),
        r => r?,
    };
    let size = first.get("size").and_then(Value::as_u64).unwrap_or(0);
    let mode = first.get("mode").and_then(Value::as_u64).map(|m| m as u32).unwrap_or(0o644) & 0o777;
    if let Some(d) = out.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = out.with_file_name(format!(".{}.ptxp-part-{}", out.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(), part_id()));
    let r = async {
        let f = std::fs::File::create(&tmp).with_context(|| tmp.display().to_string())?;
        let (mut chunk, _) = decode(&first)?;
        let mut off = 0u64;
        loop {
            f.write_all_at(&chunk, off)?;
            off += chunk.len() as u64;
            if off >= size || chunk.is_empty() {
                break;
            }
            chunk = decode(&call(Op::FsReadAt, json!({ "path": from, "offset": off, "len": super::protocol::CHUNK })).await?)?.0;
        }
        if off != size {
            return Err(cli(format!("{from} changed while it was copied")));
        }
        f.set_permissions(std::fs::Permissions::from_mode(mode))?;
        std::fs::rename(&tmp, out)?;
        anyhow::Ok(size)
    }
    .await;
    if r.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    r.map(Some)
}

pub async fn cat(path: &str) -> anyhow::Result<Vec<u8>> {
    Ok(decode(&call(Op::FsRead, json!({ "path": remote(path) })).await?)?.0)
}

fn base_name(p: &str) -> String {
    Path::new(p.trim_end_matches('/')).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

/// What a copy wrote: the path (`mac:~/…` on the computer), as a person
/// reads it, and its size.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct Copied {
    pub path: String,
    pub bytes: u64,
}

/// One side `mac:PATH`, the other a box path; a directory destination
/// keeps the source's name.
pub async fn cp(src: &str, dst: &str) -> anyhow::Result<Copied> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    match (mac_path(src), mac_path(dst)) {
        (Some(from), None) => {
            let from = remote(from);
            let mut out = std::path::absolute(dst)?;
            if out.is_dir() || dst.ends_with('/') {
                out.push(base_name(from));
            }
            if let Some(n) = pull_chunked(from, &out).await? {
                let here = std::env::current_dir().ok();
                let shown = here.as_deref().and_then(|h| out.strip_prefix(h).ok()).map(|r| r.display().to_string()).unwrap_or_else(|| out.display().to_string());
                return Ok(Copied { path: shown, bytes: n });
            }
            let (data, mode) = decode(&call(Op::FsRead, json!({ "path": from })).await?)?;
            if out.is_dir() || dst.ends_with('/') {
                out.push(base_name(from));
            }
            if let Some(d) = out.parent() {
                std::fs::create_dir_all(d)?;
            }
            let mode = mode.unwrap_or(0o644) & 0o777;
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(mode)
                .open(&out)
                .with_context(|| out.display().to_string())?;
            std::io::Write::write_all(&mut f, &data)?;
            f.set_permissions(std::fs::Permissions::from_mode(mode))?;
            let here = std::env::current_dir().ok();
            let shown = here.as_deref().and_then(|h| out.strip_prefix(h).ok()).map(|r| r.display().to_string()).unwrap_or_else(|| out.display().to_string());
            Ok(Copied { path: shown, bytes: data.len() as u64 })
        }
        (None, Some(to)) => {
            let md = std::fs::metadata(src).with_context(|| src.to_string())?;
            if md.is_dir() {
                return Err(cli(format!("{src} is a directory: copy files one at a time, or put folders on your home volume")));
            }
            let name = base_name(src);
            let mut to = remote(to).to_string();
            if to.ends_with('/') {
                to.push_str(&name);
            }
            if md.len() > super::protocol::CHUNK as u64 {
                if let Some(c) = push_chunked(src, &to, &name, md.len(), md.permissions().mode() & 0o777).await? {
                    return Ok(c);
                }
            }
            if md.len() > super::answer::MAX_READ {
                return Err(cli(format!("{src} is over 100 MB and this computer's ptxp copies it whole: update ptxp there")));
            }
            let data = std::fs::read(src)?;
            let r =
                call(Op::FsWrite, json!({ "path": to, "b64": B64.encode(&data), "mode": md.permissions().mode() & 0o777, "name": name }))
                    .await?;
            let shown = r.get("shown").or_else(|| r.get("path")).and_then(Value::as_str).unwrap_or(&to).to_string();
            Ok(Copied { path: format!("mac:{shown}"), bytes: data.len() as u64 })
        }
        _ => Err(anyhow::Error::new(
            CliError::new("one side must be mac:PATH, the other a path on this box")
                .hint("ptxp local cp mac:~/Downloads/data.csv .   ·   ptxp local cp out.pdf mac:~/Desktop/")
                .code(2),
        )),
    }
}

pub async fn open(url: &str) -> anyhow::Result<()> {
    call(Op::Open, json!({ "url": url })).await.map(drop)
}

pub async fn copy(text: &str) -> anyhow::Result<()> {
    call(Op::ClipboardCopy, json!({ "text": text })).await.map(drop)
}

pub async fn paste() -> anyhow::Result<String> {
    let v = call(Op::ClipboardPaste, Value::Null).await?;
    Ok(v.get("text").and_then(Value::as_str).unwrap_or("").to_string())
}

/// The name box setup wrote (a rename rewrites it), else `PT_BOX`, else
/// `box`: a shell opened before a rename still has the old `PT_BOX`.
pub(crate) fn box_name() -> String {
    std::fs::read_to_string(ptxp_api::spec::BOX_NAME_FILE)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| std::env::var("PT_BOX").ok().filter(|s| !s.is_empty()))
        .unwrap_or_else(|| "box".into())
}

pub async fn notify(message: &str, title: Option<&str>) -> anyhow::Result<()> {
    let title = title.map(str::to_string).unwrap_or_else(|| format!("Platinum · {}", box_name()));
    call(Op::Notify, json!({ "title": title, "body": message })).await.map(drop)
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ExecOut {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

pub async fn exec(cmd: &str, cwd: Option<&str>) -> anyhow::Result<ExecOut> {
    let mut args = json!({ "cmd": cmd });
    if let Some(c) = cwd {
        args["cwd"] = json!(remote(c));
    }
    serde_json::from_value(call(Op::Exec, args).await?).map_err(|_| cli("the link agent answered nonsense"))
}

pub async fn info() -> anyhow::Result<Value> {
    call(Op::Info, Value::Null).await
}

/// `{ connected, ports }`; answered by the agent itself.
pub async fn status() -> anyhow::Result<Value> {
    call(Op::Status, Value::Null).await
}

/// The tables computers pushed (newest first) and the box's own ports.
pub async fn ports() -> anyhow::Result<(bool, Vec<super::table::Table>, Vec<u16>)> {
    let v = status().await?;
    let connected = v.get("connected").and_then(Value::as_bool).unwrap_or(false);
    let tables: Vec<super::table::Table> = v.get("tables").cloned().and_then(|t| serde_json::from_value(t).ok()).unwrap_or_default();
    let ports: Vec<u16> = v.get("ports").cloned().and_then(|t| serde_json::from_value(t).ok()).unwrap_or_default();
    Ok((connected, tables, ports))
}

/// The URL on the user's computer for this box's `port`
/// (`http://localhost:54325` when 54321 is shifted there).
pub async fn url(port: u16) -> anyhow::Result<String> {
    let (connected, tables, ports) = ports().await?;
    if !connected {
        return Err(cli(super::agent::NOT_CONNECTED));
    }
    let Some(t) = tables.first() else {
        // A computer whose ptxp predates the table: forwarded 1:1 as far as anyone knows.
        if ports.contains(&port) {
            return Ok(format!("http://localhost:{port}"));
        }
        return Err(cli(format!("nothing listens on box port {port}")));
    };
    match t.row(port) {
        Some(r) => Ok(r.url.clone().unwrap_or_else(|| format!("http://{}", r.address))),
        None if t.waiting.iter().any(|w| w.box_port == port) => Err(cli(format!("box port {port} is not on your computer yet (it forwards once it has listened a moment)"))),
        None if t.ignored.contains(&port) => Err(cli(format!("box port {port} is ignored on your computer (ptxp.toml [ports] ignore)"))),
        None => Err(cli(format!("box port {port} is not forwarded: nothing listens on it"))),
    }
}

/// A private share link for `port`, minted by the computer.
pub async fn share(port: u16, ttl_seconds: u64) -> anyhow::Result<Value> {
    call(Op::Share, json!({ "port": port, "ttl_seconds": ttl_seconds })).await
}

/// `/mac` on this box: mounted, the roots the computer shares, counters.
pub async fn fs_status() -> anyhow::Result<Value> {
    call(Op::MacfsStatus, Value::Null).await
}

// ── streamed exec: `ptxp local exec` as if it ran here ───────────────────────

/// What `ptxp local exec` asks for.
#[derive(Clone, Debug, Default)]
pub struct ExecOpts {
    pub cmd: String,
    pub cwd: Option<String>,
    /// A terminal on the computer (`-t`): raw keys in, one output stream.
    pub tty: bool,
    /// Stop it after this long (`--timeout`); no limit by default.
    pub timeout: Option<std::time::Duration>,
}

/// A signal the caller got, forwarded to the command.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Sig {
    Int,
    Term,
    Hup,
    Quit,
    Winch,
}

impl Sig {
    fn name(self) -> &'static str {
        match self {
            Sig::Int => "INT",
            Sig::Term => "TERM",
            Sig::Hup => "HUP",
            Sig::Quit => "QUIT",
            Sig::Winch => "WINCH",
        }
    }
    fn code(self) -> i32 {
        128 + match self {
            Sig::Int => libc::SIGINT,
            Sig::Term => libc::SIGTERM,
            Sig::Hup => libc::SIGHUP,
            Sig::Quit => libc::SIGQUIT,
            Sig::Winch => libc::SIGWINCH,
        }
    }
}

/// Where a streamed command's bytes come from and go: this process's
/// stdio and signals ([`ExecIo::std`]), or a test's.
pub struct ExecIo {
    /// None: no stdin (EOF at once).
    pub stdin: Option<Box<dyn std::io::Read + Send>>,
    pub stdout: Box<dyn std::io::Write + Send>,
    pub stderr: Box<dyn std::io::Write + Send>,
    pub signals: tokio::sync::mpsc::UnboundedReceiver<Sig>,
    /// The terminal to put in raw mode and size the command's from (`-t`).
    pub tty_fd: Option<i32>,
}

fn isatty(fd: i32) -> bool {
    // SAFETY: isatty on any fd number is safe.
    unsafe { libc::isatty(fd) == 1 }
}

fn winsize(fd: i32) -> Option<(u16, u16)> {
    let mut ws = libc::winsize { ws_row: 0, ws_col: 0, ws_xpixel: 0, ws_ypixel: 0 };
    // SAFETY: TIOCGWINSZ into a winsize we own.
    (unsafe { libc::ioctl(fd, libc::TIOCGWINSZ, &mut ws) } == 0 && ws.ws_col > 0).then_some((ws.ws_col, ws.ws_row))
}

/// The terminal's modes before raw mode, put back on drop.
struct Raw(i32, libc::termios);

impl Raw {
    fn on(fd: i32) -> Option<Raw> {
        // SAFETY: tcgetattr/tcsetattr on a terminal fd with termios we own.
        unsafe {
            let mut t: libc::termios = std::mem::zeroed();
            if libc::tcgetattr(fd, &mut t) != 0 {
                return None;
            }
            let orig = t;
            libc::cfmakeraw(&mut t);
            (libc::tcsetattr(fd, libc::TCSANOW, &t) == 0).then_some(Raw(fd, orig))
        }
    }
}

impl Drop for Raw {
    fn drop(&mut self) {
        // SAFETY: as in Raw::on.
        unsafe { libc::tcsetattr(self.0, libc::TCSANOW, &self.1) };
    }
}

impl ExecIo {
    /// This process: stdin unless `no_stdin`, stdout, stderr, and SIGINT,
    /// SIGTERM, SIGHUP, SIGQUIT (and with `tty`, SIGWINCH) forwarded.
    pub fn std(no_stdin: bool, tty: bool) -> ExecIo {
        use tokio::signal::unix::{signal, SignalKind};
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let mut kinds = vec![(SignalKind::interrupt(), Sig::Int), (SignalKind::terminate(), Sig::Term), (SignalKind::hangup(), Sig::Hup), (SignalKind::quit(), Sig::Quit)];
        if tty {
            kinds.push((SignalKind::window_change(), Sig::Winch));
        }
        for (k, s) in kinds {
            if let Ok(mut st) = signal(k) {
                let tx = tx.clone();
                tokio::spawn(async move {
                    while st.recv().await.is_some() {
                        if tx.send(s).is_err() {
                            return;
                        }
                    }
                });
            }
        }
        let tty_fd = (tty && isatty(0)).then_some(0).or_else(|| (tty && isatty(1)).then_some(1));
        ExecIo {
            stdin: (!no_stdin).then(|| Box::new(std::io::stdin()) as Box<dyn std::io::Read + Send>),
            stdout: Box::new(std::io::stdout()),
            stderr: Box::new(std::io::stderr()),
            signals: rx,
            tty_fd,
        }
    }
}

/// What a computer whose ptxp cannot stream answers (or this box's own agent).
fn predates_streams(e: &str) -> bool {
    e.contains("does not know that request") || e.contains("unknown variant")
}

/// A writer on its own thread: a slow stdout never stalls signals or stdin.
fn writer_thread(mut w: Box<dyn std::io::Write + Send>) -> (tokio::sync::mpsc::Sender<Vec<u8>>, std::thread::JoinHandle<()>) {
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<u8>>(8);
    let h = std::thread::spawn(move || {
        while let Some(b) = rx.blocking_recv() {
            if w.write_all(&b).and_then(|_| w.flush()).is_err() {
                // A closed stdout (`| head`): what follows is dropped, as SIGPIPE would.
                while rx.blocking_recv().is_some() {}
                return;
            }
        }
    });
    (tx, h)
}

enum Ctl {
    Exit(Value),
    Iack(u64),
    Note(String),
    /// The agent hung up without an exit.
    Gone,
}

/// `ptxp local exec` streamed: stdin to the command as it is read, its
/// stdout and stderr back as they come (each to its own), signals
/// forwarded, its exit code returned. None when the computer's ptxp
/// predates streaming (the caller runs it the old way).
pub async fn exec_stream(o: &ExecOpts, io: ExecIo) -> anyhow::Result<Option<i32>> {
    exec_stream_at(&socket_path(), o, io).await
}

pub async fn exec_stream_at(socket: &Path, o: &ExecOpts, mut io: ExecIo) -> anyhow::Result<Option<i32>> {
    use super::stream as s;
    let sock = UnixStream::connect(socket).await.map_err(|_| {
        anyhow::Error::new(
            CliError::new("no link agent on this box")
                .hint("it starts when your computer connects: run `ptxp attach` (or `ptxp link`) there"),
        )
    })?;
    let (r, mut w) = sock.into_split();
    let mut r = BufReader::new(r);
    let (cols, rows) = io.tty_fd.and_then(winsize).unwrap_or((80, 24));
    let mut args = json!({ "cmd": o.cmd, "tty": o.tty, "cols": cols, "rows": rows });
    if let Some(c) = &o.cwd {
        args["cwd"] = json!(remote(c));
    }
    if o.tty {
        args["term"] = json!(std::env::var("TERM").unwrap_or_else(|_| "xterm-256color".into()));
    }
    let mut line = serde_json::to_string(&Request { id: 0, op: Op::ExecStream, args })?;
    line.push('\n');
    w.write_all(line.as_bytes()).await.context("the link agent hung up")?;
    let mut reply = String::new();
    let wait = Op::ExecStream.timeout() + std::time::Duration::from_secs(10);
    let n = tokio::time::timeout(wait, r.read_line(&mut reply)).await.map_err(|_| cli("the link agent did not answer"))?.context("the link agent hung up")?;
    if n == 0 {
        return Err(cli("the link agent hung up"));
    }
    let resp: Response = serde_json::from_str(&reply).map_err(|_| cli("the link agent answered nonsense"))?;
    if !resp.ok {
        let e = resp.error.unwrap_or_else(|| "failed".into());
        if predates_streams(&e) {
            return Ok(None);
        }
        return Err(cli(e));
    }

    let raw = io.tty_fd.filter(|_| o.tty).and_then(Raw::on);
    let (out_tx, out_h) = writer_thread(io.stdout);
    let (err_tx, err_h) = writer_thread(io.stderr);
    // Stdin on its own thread (a blocking read never holds up the exit).
    let (in_tx, mut in_rx) = tokio::sync::mpsc::channel::<Vec<u8>>(2);
    if let Some(mut inp) = io.stdin.take() {
        std::thread::spawn(move || {
            let mut buf = vec![0u8; s::CHUNK];
            loop {
                match inp.read(&mut buf) {
                    Ok(0) | Err(_) => return,
                    Ok(n) => {
                        if in_tx.blocking_send(buf[..n].to_vec()).is_err() {
                            return;
                        }
                    }
                }
            }
        });
    } else {
        drop(in_tx);
    }
    let (ctl_tx, mut ctl) = tokio::sync::mpsc::unbounded_channel::<Ctl>();
    let (o2, e2) = (out_tx.clone(), err_tx.clone());
    let reader = tokio::spawn(async move {
        while let Some((kind, p)) = s::read_sock_frame(&mut r).await {
            match kind {
                s::OUT | s::ERR => {
                    let to = if kind == s::OUT { &o2 } else { &e2 };
                    if to.send(p).await.is_err() {
                        return;
                    }
                }
                s::IACK => {
                    let _ = ctl_tx.send(Ctl::Iack(s::u64_of(&p)));
                }
                s::NOTE => {
                    let _ = ctl_tx.send(Ctl::Note(String::from_utf8_lossy(&p).into_owned()));
                }
                s::EXIT => {
                    let _ = ctl_tx.send(Ctl::Exit(serde_json::from_slice(&p).unwrap_or(json!({ "code": 255, "error": "the link agent answered nonsense" }))));
                    return;
                }
                _ => {}
            }
        }
        let _ = ctl_tx.send(Ctl::Gone);
    });
    drop(out_tx);

    let mut sent = 0u64;
    let mut acked = 0u64;
    let mut stdin_open = true;
    let mut dropped = false;
    let mut ints: Vec<std::time::Instant> = Vec::new();
    let mut ending: Option<(tokio::time::Instant, i32)> = None;
    let far = tokio::time::Instant::now() + std::time::Duration::from_secs(100 * 365 * 86_400);
    let deadline = o.timeout.map(|t| tokio::time::Instant::now() + t).unwrap_or(far);
    let mut timed_out = false;
    let say = |t: &str| {
        let mut t = format!("{t}\n");
        if raw.is_some() {
            t = t.replace('\n', "\r\n");
        }
        let _ = err_tx.try_send(t.into_bytes());
    };
    let result: Result<i32, String> = loop {
        let end_at = ending.map(|e| e.0).unwrap_or(far);
        tokio::select! {
            c = ctl.recv() => match c {
                Some(Ctl::Exit(v)) => {
                    let code = v.get("code").and_then(Value::as_i64).unwrap_or(255) as i32;
                    if let Some(e) = v.get("error").and_then(Value::as_str) {
                        break Err(e.to_string());
                    }
                    break Ok(if timed_out { 124 } else { code });
                }
                Some(Ctl::Iack(n)) => acked = n.max(acked),
                Some(Ctl::Note(t)) => {
                    dropped = t.contains("link to your computer dropped");
                    say(&t);
                }
                Some(Ctl::Gone) | None => break Err("the link agent on this machine stopped: the command is stopped on your computer".into()),
            },
            b = in_rx.recv(), if stdin_open && sent - acked + s::CHUNK as u64 <= s::WINDOW => match b {
                Some(b) => {
                    sent += b.len() as u64;
                    if w.write_all(&s::sock_frame(s::IN, &b)).await.is_err() {
                        stdin_open = false;
                    }
                }
                None => {
                    stdin_open = false;
                    let _ = w.write_all(&s::sock_frame(s::EOF, &[])).await;
                }
            },
            g = io.signals.recv() => {
                let Some(g) = g else { continue };
                if g == Sig::Winch {
                    if let Some((c, r)) = io.tty_fd.and_then(winsize) {
                        let mut p = c.to_be_bytes().to_vec();
                        p.extend_from_slice(&r.to_be_bytes());
                        let _ = w.write_all(&s::sock_frame(s::RESIZE, &p)).await;
                    }
                    continue;
                }
                let _ = w.write_all(&s::sock_frame(s::SIG, g.name().as_bytes())).await;
                if g == Sig::Int {
                    ints.retain(|t| t.elapsed() < std::time::Duration::from_secs(3));
                    ints.push(std::time::Instant::now());
                    // Never trapped: with the link down at once, else on the third Ctrl-C.
                    if dropped || ints.len() >= 3 {
                        break Err("stopped waiting: the command is stopped on your computer".into());
                    }
                } else if ending.is_none() {
                    // The command gets a moment to exit by itself, then this ends (and so does it).
                    ending = Some((tokio::time::Instant::now() + std::time::Duration::from_secs(5), g.code()));
                }
            }
            _ = tokio::time::sleep_until(end_at), if ending.is_some() => {
                break Ok(ending.map(|e| e.1).unwrap_or(1));
            }
            _ = tokio::time::sleep_until(deadline), if !timed_out => {
                timed_out = true;
                let t = o.timeout.unwrap_or_default();
                say(&format!("ptxp: the command ran over {} s (--timeout) and was stopped", t.as_secs()));
                let _ = w.write_all(&s::sock_frame(s::SIG, b"TERM")).await;
                ending = Some((tokio::time::Instant::now() + std::time::Duration::from_secs(5), 124));
            }
        }
    };
    // Every byte of output reaches stdout before the exit, and the terminal is put back first.
    reader.abort();
    let _ = reader.await;
    drop(err_tx);
    let _ = tokio::task::spawn_blocking(move || {
        let _ = out_h.join();
        let _ = err_h.join();
    })
    .await;
    drop(raw);
    drop(w);
    match result {
        Ok(c) => Ok(Some(c)),
        Err(e) => Err(anyhow::Error::new(CliError::new(e).code(255))),
    }
}

// ── `ptxp local port` ───────────────────────────────────────────────────────

/// Forward this computer's `localhost:port` to the box (`box_port`, else the
/// same number when free). `{forward: {port, box_port}, note?}`.
pub async fn port_add(port: u16, box_port: Option<u16>) -> anyhow::Result<Value> {
    let mut a = json!({ "port": port });
    if let Some(b) = box_port {
        a["box_port"] = json!(b);
    }
    call(Op::LocalPort, a).await.map_err(older_agent)
}

/// This machine's link agent predates what was asked (its ptxp is newer: the agent moves to it by itself).
pub const OLDER_AGENT: &str = "this machine's link agent runs an older ptxp than this command: it moves to the new one by itself once no window is open on it, or when your computer's link next starts";

fn older_agent(e: anyhow::Error) -> anyhow::Error {
    if predates_streams(&e.to_string()) {
        return anyhow::Error::new(CliError::new(OLDER_AGENT).hint("ptxp local status shows when it is connected again"));
    }
    e
}

pub async fn port_stop(port: u16) -> anyhow::Result<Value> {
    call(Op::LocalPort, json!({ "port": port, "stop": true })).await.map_err(older_agent)
}

pub async fn port_list() -> anyhow::Result<Vec<super::agent::Forward>> {
    let v = call(Op::LocalPort, json!({})).await.map_err(older_agent)?;
    Ok(v.get("ports").cloned().and_then(|p| serde_json::from_value(p).ok()).unwrap_or_default())
}

/// `30s`, `10m`, `2h`, `1d`, or plain seconds.
pub fn parse_duration(s: &str) -> Option<std::time::Duration> {
    let s = s.trim();
    let (n, unit) = s.find(|c: char| !c.is_ascii_digit()).map_or((s, ""), |i| s.split_at(i));
    let n: u64 = n.parse().ok()?;
    let secs = match unit {
        "" | "s" => n,
        "m" => n * 60,
        "h" => n * 3600,
        "d" => n * 86_400,
        _ => return None,
    };
    (secs > 0).then(|| std::time::Duration::from_secs(secs))
}
