//! Names and message shapes both ends share (box/link/protocol.ts).
use serde_json::Value;

pub const AGENT_PORT: u16 = 47000;
/// On the box. One JSON line each way (the binary is the only client).
pub const SOCKET_PATH: &str = "/tmp/pt-link-1000.sock";
pub const SECRET_PATH: &str = "/run/pt-link/secret";
/// One secret per computer linked to the box (`<client id>`): two computers
/// (a laptop and a desktop, a bench's fixture HOME) never lock each other out.
pub const SECRETS_DIR: &str = "/run/pt-link/secrets";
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
/// How often the agent asks for the box's listeners (a netlink query that
/// costs what the listeners cost, so it can be often).
pub const PORTS_POLL_MS: u64 = 100;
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

/// A copy above this goes in chunks of this size: each request stays small,
/// so `/link` keeps answering (and its heartbeats arrive) during a big copy,
/// and memory stays flat.
pub const CHUNK: usize = 4 << 20;
/// The largest file a chunked copy takes.
pub const MAX_CHUNKED: u64 = 8 << 30;
/// One request's answer may carry a 100 MB file as base64; tungstenite's
/// defaults (64 MiB message, 16 MiB frame) would cut `fs.read`/`fs.write`.
pub const MAX_MESSAGE: usize = 256 << 20;
/// On the box's unix socket: `ptxp local` gives up a little after the agent does.
pub const REQUEST_TIMEOUT_S: u64 = 120;
pub const EXEC_TIMEOUT_S: u64 = 15 * 60;

/// `/ports?v=2`: the agent sends [`PortsMsg`] (who listens, the box's
/// ephemeral range) instead of a bare list. An older agent ignores the
/// query and sends the list, which the daemon still reads.
pub const PORTS_V2: &str = "/ports?v=2";
/// Many forwarded connections over one WebSocket (mux.rs). An older agent
/// answers 404 and the daemon dials `/tcp` per connection.
pub const MUX_PATH: &str = "/mux";

/// One listening port on the box and what holds it.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Listener {
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    /// The process name (`/proc/<pid>/comm`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Its command line (program by name, arguments), short.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cmd: Option<String>,
    /// ptxp's own or the sandbox's: never forwarded.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub platform: bool,
}

/// The agent's `/ports?v=2` message.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct PortsMsg {
    pub ports: Vec<Listener>,
    /// `ip_local_port_range` on the box.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub eph: Option<(u16, u16)>,
}

impl PortsMsg {
    /// A v2 message, or an older agent's bare list.
    pub fn parse(text: &str) -> Option<PortsMsg> {
        if let Ok(v) = serde_json::from_str::<Vec<u16>>(text) {
            return Some(PortsMsg { ports: v.into_iter().map(|port| Listener { port, ..Listener::default() }).collect(), eph: None });
        }
        serde_json::from_str::<PortsMsg>(text).ok().filter(|_| text.starts_with("{\"ports\""))
    }
}

/// The daemon → agent message on `/ports`: this computer's table, so the
/// box can say where its ports are (`ptxp local ports`, the context file).
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Forwarded {
    pub forwarded: super::table::Table,
}

/// The daemon → agent message on `/ports`: the box ports this computer
/// shared (`ptxp share`); the agent relays those whose server listens on
/// loopback only, so the preview proxy reaches them.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Relay {
    pub relay: Vec<u16>,
}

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
    /// One chunk of a big file: `{path, offset, len}` → `{b64, size, mode}`.
    #[serde(rename = "fs.read_at")]
    FsReadAt,
    /// One chunk into a part file beside the target, renamed into place on
    /// `done`: `{path, name, part, offset, b64, done, mode}`.
    #[serde(rename = "fs.write_at")]
    FsWriteAt,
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
    /// A private share link for a box port, minted by the computer with its
    /// own login: `{port, ttl_seconds}` → `{url, expires}`.
    #[serde(rename = "share")]
    Share,
    /// Boxes for agents on this box, decided by the computer's autopilot
    /// (budget, ask): `{agents, reason}` → `{granted: [{name, how}], refused, why}`.
    #[serde(rename = "scale")]
    Scale,
}

impl Op {
    /// How long the box waits for this computer's answer.
    pub fn timeout(self) -> std::time::Duration {
        std::time::Duration::from_secs(if matches!(self, Op::Exec | Op::Scale) { EXEC_TIMEOUT_S } else { REQUEST_TIMEOUT_S })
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
    /// Where writes may land; empty = anywhere under `files`. Onboarding
    /// narrows it to Desktop and Downloads: a write elsewhere in `~` can be
    /// code execution here (an rc file, a git hook) even with `exec` off.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub write_files: Vec<String>,
    pub open: bool,
    /// Box → this computer's clipboard (`ptxp local copy`).
    pub clipboard: bool,
    /// This computer's clipboard → a box (`ptxp local paste`). Off by
    /// default: people copy passwords and one-time codes, and any process on
    /// a box could poll for them. Each paste is announced here when on.
    pub paste: bool,
    pub exec: bool,
    /// Never read or written from a box, whatever `files` says: absolute
    /// paths or `~/…`. Onboarding and `ptxp move` add every repository
    /// secret they held back (`--skip-prod`, `--secrets`), so the link
    /// cannot hand a box what the move kept here. The file lives under
    /// this computer's config, which no box can reach.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub deny: Vec<String>,
}

impl Default for LinkPolicy {
    fn default() -> LinkPolicy {
        LinkPolicy { files: Vec::new(), write: false, write_files: Vec::new(), open: true, clipboard: true, paste: false, exec: false, deny: Vec::new() }
    }
}

impl LinkPolicy {
    /// `paths` added to [`LinkPolicy::deny`] (once each). True when it changed.
    pub fn deny_paths<I: IntoIterator<Item = String>>(&mut self, paths: I) -> bool {
        let mut changed = false;
        for p in paths {
            if !p.is_empty() && !self.deny.contains(&p) {
                self.deny.push(p);
                changed = true;
            }
        }
        changed
    }
}
