//! Names and message shapes both ends share (box/link/protocol.ts).
use serde_json::Value;

pub const AGENT_PORT: u16 = 47000;
/// On the box. One JSON line each way (the binary is the only client).
pub const SOCKET_PATH: &str = "/tmp/pt-link-1000.sock";
pub const SECRET_PATH: &str = "/run/pt-link/secret";
/// The agent's pid, written once both listeners are bound (prepare waits on it).
pub const AGENT_PIDFILE: &str = "/tmp/pt-link-1000.pid";
pub const AGENT_LOG: &str = "/tmp/pt-link.log";
pub const SECRET_HEADER: &str = "x-pt-link-secret";
/// The secret also rides as a WebSocket subprotocol `ptxp-link.<secret>`:
/// the preview proxy forwards only an allowlist of headers on the WS path
/// (cookie, origin, sec-websocket-protocol, …), so a custom header never
/// reaches the agent there (measured live: 101, then close 1011).
pub const SECRET_PROTOCOL: &str = "ptxp-link.";
pub const PREVIEW_TOKEN_HEADER: &str = "x-pt-preview-token";
/// How often the agent re-reads /proc/net/tcp{,6}.
pub const PORTS_POLL_MS: u64 = 250;
/// The agent's app-level heartbeat on /ports and /link (`{"hb":"<boot id>"}`).
/// WebSocket pings alone never see a box behind the preview edge restart:
/// live, after a cold resize, the computer's leg stayed up with its pings
/// answered for minutes, and the link never redialled.
pub const HEARTBEAT_MS: u64 = 15_000;
/// No heartbeat for this long on a connection that had one: the box is gone.
pub const HEARTBEAT_LIMIT_MS: u64 = 3 * HEARTBEAT_MS;

pub fn heartbeat(boot: &str) -> String {
    serde_json::json!({ "hb": boot }).to_string()
}

/// The boot id in a heartbeat, None for any other message.
pub fn parse_heartbeat(text: &str) -> Option<String> {
    if !text.starts_with("{\"hb\"") {
        return None;
    }
    serde_json::from_str::<Value>(text).ok()?.get("hb")?.as_str().map(String::from)
}

/// This kernel's boot id ("" off Linux): a change says the box restarted.
pub fn boot_id() -> String {
    std::fs::read_to_string("/proc/sys/kernel/random/boot_id").map(|s| s.trim().to_string()).unwrap_or_default()
}

/// One request's answer may carry a 100 MB file as base64; tungstenite's
/// defaults (64 MiB message, 16 MiB frame) would cut `fs.read`/`fs.write`.
pub const MAX_MESSAGE: usize = 256 << 20;
/// On the box's unix socket: `ptxp local` gives up a little after the agent does.
pub const REQUEST_TIMEOUT_S: u64 = 120;
pub const EXEC_TIMEOUT_S: u64 = 15 * 60;

/// Never forwarded: privileged ports (22 among them) and the agent itself.
pub fn not_forwarded(port: u16) -> bool {
    port < 1024 || port == AGENT_PORT
}

pub(crate) fn ws_config() -> tokio_tungstenite::tungstenite::protocol::WebSocketConfig {
    tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE))
        .max_frame_size(Some(MAX_MESSAGE))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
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

impl Op {
    /// How long the box waits for this computer's answer.
    pub fn timeout(self) -> std::time::Duration {
        std::time::Duration::from_secs(if self == Op::Exec { EXEC_TIMEOUT_S } else { REQUEST_TIMEOUT_S })
    }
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

impl Response {
    pub fn ok(id: u64, result: Value) -> Response {
        Response { id, ok: true, result: Some(result), error: None }
    }
    pub fn err(id: u64, error: impl Into<String>) -> Response {
        Response { id, ok: false, result: None, error: Some(error.into()) }
    }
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
