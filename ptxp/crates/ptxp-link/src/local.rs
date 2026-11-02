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
