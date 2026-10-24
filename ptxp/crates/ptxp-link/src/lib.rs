//! The link between this computer and each box. docs/internal/ptxp.md
//! "The link"; port of packages/cli/src/commands/box/link/*.
//!
//! One channel per box over what Platinum already has: a private preview of
//! the box's link agent (`ptxp agent`, dev, :47000). Three WebSocket routes:
//!   /tcp?port=N   raw TCP to 127.0.0.1:N (bytes untouched: Host stays localhost:N)
//!   /ports        the box's listening ports, pushed when they change
//!   /link         the box → computer request channel (the newest wins)
//! and a unix socket on the box for `ptxp local …`, whose requests go out over
//! /link and come back with this computer's answer, within [`LinkPolicy`].
//!
//! Trust: the preview token gates the internet side; the per-link secret
//! (`/run/pt-link/secret`, root:dev 0640, written through the sandbox files
//! API, never in a command line) is required on every agent request; the
//! unix socket is 0600 dev.
#![allow(unused_variables, dead_code)] // skeleton: remove once implemented

pub use protocol::{LinkPolicy, Op, Request, Response};

pub mod protocol {
    use serde_json::Value;

    pub const AGENT_PORT: u16 = 47000;
    /// On the box. One JSON line each way (the binary is the only client).
    pub const SOCKET_PATH: &str = "/tmp/pt-link-1000.sock";
    pub const SECRET_PATH: &str = "/run/pt-link/secret";
    pub const SECRET_HEADER: &str = "x-pt-link-secret";
    pub const PREVIEW_TOKEN_HEADER: &str = "x-pt-preview-token";
    /// How often the agent re-reads /proc/net/tcp{,6}.
    pub const PORTS_POLL_MS: u64 = 250;

    /// Never forwarded: privileged ports (22 among them) and the agent itself.
    pub fn not_forwarded(port: u16) -> bool {
        port < 1024 || port == AGENT_PORT
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
    pub enum Op {
        #[serde(rename = "info")]
        Info,
        #[serde(rename = "status")]
        Status,
        #[serde(rename = "fs.list")]
        FsList,
        #[serde(rename = "fs.stat")]
        FsStat,
        #[serde(rename = "fs.read")]
        FsRead,
        #[serde(rename = "fs.write")]
        FsWrite,
        #[serde(rename = "fs.mkdir")]
        FsMkdir,
        #[serde(rename = "open")]
        Open,
        #[serde(rename = "clipboard.copy")]
        ClipboardCopy,
        #[serde(rename = "clipboard.paste")]
        ClipboardPaste,
        #[serde(rename = "notify")]
        Notify,
        #[serde(rename = "exec")]
        Exec,
    }

    #[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
    pub struct Request {
        /// Assigned by the agent; 0 from `ptxp local`.
        #[serde(default)]
        pub id: u64,
        pub op: Op,
        #[serde(default)]
        pub args: Value,
    }

    #[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
    pub struct Response {
        #[serde(default)]
        pub id: u64,
        pub ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub result: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub error: Option<String>,
    }

    /// What the user allowed boxes to do here (`~/.config/platinum/link.json`).
    #[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
    #[serde(default)]
    pub struct LinkPolicy {
        /// Roots boxes may read (and with `write`, write) under. `~` is this computer's home.
        pub files: Vec<String>,
        pub write: bool,
        pub open: bool,
        pub clipboard: bool,
        pub exec: bool,
    }

    impl Default for LinkPolicy {
        fn default() -> LinkPolicy {
            LinkPolicy { files: Vec::new(), write: false, open: true, clipboard: true, exec: false }
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum LinkError {
    #[error("{0}")]
    Denied(String),
    #[error("{0}")]
    Io(#[from] std::io::Error),
}

pub mod policy {
    use super::{LinkError, LinkPolicy};
    use std::path::{Path, PathBuf};

    /// The stored policy over the defaults; defaults when absent or unreadable.
    pub fn read() -> LinkPolicy {
        todo!()
    }
    pub fn read_from(path: &Path) -> LinkPolicy {
        todo!()
    }
    pub fn write(p: &LinkPolicy) -> std::io::Result<()> {
        todo!()
    }

    /// `p` resolved through symlinks (a path that does not exist yet through
    /// its nearest existing ancestor) and inside an allowed root, else
    /// [`LinkError::Denied`] naming the flag that would allow it.
    pub fn allowed_path(policy: &LinkPolicy, p: &str, for_write: bool, home: &Path) -> Result<PathBuf, LinkError> {
        todo!()
    }
}

/// This computer's answers to a box.
pub mod answer {
    use super::{LinkPolicy, Request};
    use serde_json::Value;
    use std::collections::BTreeMap;
    use std::path::Path;

    /// Box port → local port.
    pub type PortMap = BTreeMap<u16, u16>;
    /// `fs.read` refuses bigger files (put them on the home volume instead).
    pub const MAX_READ: u64 = 100 * 1024 * 1024;

    /// The result of `req` under `policy`, or the error text sent back.
    pub async fn answer(policy: &LinkPolicy, req: &Request, ports: &PortMap, home: &Path) -> Result<Value, String> {
        todo!()
    }

    /// A box's `http://localhost:N/…` (127.0.0.1, 0.0.0.0, [::1], [::]) → this
    /// computer's forwarded port for N; other URLs unchanged.
    pub fn rewrite_local_url(url: &str, ports: &PortMap) -> String {
        todo!()
    }

    /// A macOS notification (osascript, detached; the text passed as argv
    /// items, never interpolated into the script).
    pub fn notify(title: &str, body: &str) {
        todo!()
    }
}

pub mod ports {
    /// Listening TCP ports (state 0A) in /proc/net/tcp and tcp6 texts,
    /// sorted, without [`super::protocol::not_forwarded`] ones.
    pub fn listening_ports(texts: &[&str]) -> Vec<u16> {
        todo!()
    }
    /// This machine's (the box's) listening ports.
    pub fn read_ports() -> Vec<u16> {
        todo!()
    }
}

/// This computer's side, one process per box (`ptxp link <box>`).
pub mod daemon {
    use ptxp_api::boxes::DevBox;
    use ptxp_api::{Ctx, Secret};

    /// Is the daemon for `box_name` alive (pidfile + `kill(pid, 0)`)?
    pub fn running(box_name: &str) -> bool {
        todo!()
    }

    /// Spawn `<this exe> link <box> --daemon` detached (setsid, stdio to the
    /// link log) unless one runs. True when it started one. Never blocks attach.
    pub fn ensure(box_name: &str) -> std::io::Result<bool> {
        todo!()
    }

    /// SIGTERM the daemon. False when none ran.
    pub fn stop(box_name: &str) -> std::io::Result<bool> {
        todo!()
    }

    #[derive(Clone, Debug)]
    pub struct Transport {
        /// `wss://47000-<sbx>.sbx.platinum.dev`, no trailing slash.
        pub base: String,
        pub token: Secret,
        pub secret: Secret,
    }

    /// A fresh secret on the box (files API, then chown/chmod/mv over exec),
    /// the agent started when it is not answering, the private preview minted.
    pub async fn prepare(ctx: &Ctx, b: &DevBox) -> anyhow::Result<Transport> {
        todo!()
    }

    /// Run until killed: write the pidfile, keep /ports and /link connected
    /// (each reconnects on its own with backoff; a 401/403/404 re-prepares),
    /// bind every box port on 127.0.0.1 and ::1 (same port, else the next
    /// free one, 20 tries) with a notification, unbind ports that close.
    pub async fn run(ctx: &Ctx, b: DevBox) -> anyhow::Result<()> {
        todo!()
    }
}

/// The box's side (`ptxp agent`, hidden): runs as dev on the box.
pub mod agent {
    /// Serve :47000 (WebSocket routes, the secret checked in constant time)
    /// and [`super::protocol::SOCKET_PATH`] (0600) until killed.
    pub async fn run() -> anyhow::Result<()> {
        todo!()
    }
}

/// `ptxp local …`: on a box, reach the computer the user works from.
pub mod local {
    use super::Op;
    use serde_json::Value;

    /// One request over the agent's unix socket. Errors read as the user
    /// should see them ("your computer is not connected: …").
    pub async fn call(op: Op, args: Value) -> anyhow::Result<Value> {
        todo!()
    }

    /// `mac:~/x` or `local:~/x` → `~/x`.
    pub fn mac_path(s: &str) -> Option<&str> {
        s.strip_prefix("mac:").or_else(|| s.strip_prefix("local:"))
    }

    #[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
    pub struct DirEntry {
        pub name: String,
        pub dir: bool,
        pub size: u64,
        pub mtime: f64,
    }

    pub async fn ls(path: &str) -> anyhow::Result<Vec<DirEntry>> {
        todo!()
    }
    pub async fn cat(path: &str) -> anyhow::Result<Vec<u8>> {
        todo!()
    }
    /// One side `mac:PATH`, the other a box path; a directory destination
    /// keeps the source's name. The path written.
    pub async fn cp(src: &str, dst: &str) -> anyhow::Result<String> {
        todo!()
    }
    pub async fn open(url: &str) -> anyhow::Result<()> {
        todo!()
    }
    pub async fn copy(text: &str) -> anyhow::Result<()> {
        todo!()
    }
    pub async fn paste() -> anyhow::Result<String> {
        todo!()
    }
    pub async fn notify(message: &str, title: Option<&str>) -> anyhow::Result<()> {
        todo!()
    }

    #[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
    pub struct ExecOut {
        pub code: i32,
        pub stdout: String,
        pub stderr: String,
    }

    pub async fn exec(cmd: &str, cwd: Option<&str>) -> anyhow::Result<ExecOut> {
        todo!()
    }
    pub async fn info() -> anyhow::Result<Value> {
        todo!()
    }
    /// `{ connected, ports }`; answered by the agent itself.
    pub async fn status() -> anyhow::Result<Value> {
        todo!()
    }
}

#[cfg(test)]
mod tests {
    use super::protocol::*;

    #[test]
    fn ops_keep_their_wire_names() {
        let r: Request = serde_json::from_str(r#"{"op":"fs.read","args":{"path":"~"}}"#).unwrap();
        assert_eq!(r.op, Op::FsRead);
        assert_eq!(serde_json::to_string(&Op::ClipboardCopy).unwrap(), r#""clipboard.copy""#);
    }

    #[test]
    fn default_policy_reaches_nothing() {
        let p = LinkPolicy::default();
        assert!(p.files.is_empty() && !p.write && !p.exec && p.open && p.clipboard);
        assert!(not_forwarded(22) && not_forwarded(AGENT_PORT) && !not_forwarded(3000));
    }
}
