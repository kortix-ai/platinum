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

pub async fn cat(path: &str) -> anyhow::Result<Vec<u8>> {
    Ok(decode(&call(Op::FsRead, json!({ "path": remote(path) })).await?)?.0)
}

fn base_name(p: &str) -> String {
    Path::new(p.trim_end_matches('/')).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

/// One side `mac:PATH`, the other a box path; a directory destination
/// keeps the source's name. The path written.
pub async fn cp(src: &str, dst: &str) -> anyhow::Result<String> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    match (mac_path(src), mac_path(dst)) {
        (Some(from), None) => {
            let from = remote(from);
            let (data, mode) = decode(&call(Op::FsRead, json!({ "path": from })).await?)?;
            let mut out = std::path::absolute(dst)?;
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
            Ok(out.display().to_string())
        }
        (None, Some(to)) => {
            let md = std::fs::metadata(src).with_context(|| src.to_string())?;
            if md.is_dir() {
                return Err(cli(format!("{src} is a directory: copy files one at a time, or put folders on your home volume")));
            }
            if md.len() > super::answer::MAX_READ {
                return Err(cli(format!("{src} is over 100 MB: put it on your home volume instead")));
            }
            let data = std::fs::read(src)?;
            let name = base_name(src);
            let mut to = remote(to).to_string();
            if to.ends_with('/') {
                to.push_str(&name);
            }
            let r =
                call(Op::FsWrite, json!({ "path": to, "b64": B64.encode(&data), "mode": md.permissions().mode() & 0o777, "name": name }))
                    .await?;
            Ok(format!("mac:{}", r.get("path").and_then(Value::as_str).unwrap_or(&to)))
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

/// `PT_BOX`, else the name box setup wrote, else `box`.
pub(crate) fn box_name() -> String {
    std::env::var("PT_BOX")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| std::fs::read_to_string(ptxp_api::spec::BOX_NAME_FILE).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()))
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
