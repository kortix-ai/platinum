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
/// answered for minutes, and the link never redialled. Every 5 s, so an open
/// terminal learns its box is gone within 15 s (term.rs); agents before
/// this beat every 15 s.
pub const HEARTBEAT_MS: u64 = 5_000;
/// What agents before 5 s beats send at (a limit must allow for them).
pub const HEARTBEAT_OLD_MS: u64 = 15_000;
/// The daemon's heartbeat on /link (`{"hb":"computer"}`): /mac on the box
/// fails at once after [`crate::macfs::Opts::quiet_limit`] without one.
pub const COMPUTER_BEAT: std::time::Duration = std::time::Duration::from_secs(2);
/// No computer heartbeat for this long (once it sent one): it is gone, and
/// every request through the box's agent fails at once.
pub const COMPUTER_QUIET: std::time::Duration = std::time::Duration::from_secs(7);
/// No heartbeat for this long on a connection that had one: the box is gone.
/// The ceiling: three beats of an agent before 5 s beats. A connection's own
/// limit is three of the beats it sees (15 s for a 5 s agent): `pulse.rs`.
pub const HEARTBEAT_LIMIT_MS: u64 = 3 * HEARTBEAT_OLD_MS;
/// How a link connection that ended because this computer slept (or its
/// network changed) says so: it redials at once.
pub const WOKE: &str = "this computer slept or its network changed";

/// `/link` closed for a newer one from the same client (the same computer
/// and config: its pidfile lock allows one daemon, so the older connection is
/// a dead one). An older agent closes this for any newer client.
pub const CLOSE_REPLACED: u16 = 4000;
/// `/link` refused: the client is a machine (or the machine itself). The
/// user's computer runs the link; a machine never links a machine.
pub const CLOSE_REFUSED: u16 = 4003;
/// Why a machine's agent refuses a link from a machine.
pub const MACHINE_REFUSED: &str = "a machine never links a machine: the user's computer runs the link";

/// Who a `/link` is: `/link?client=<id>&host=<hostname>&since=<ms>[&machine=1]`.
/// `since` is when the daemon started: of several computers, the one
/// started last answers the box's requests; a reconnect keeps its place.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LinkClient {
    pub client: String,
    pub host: String,
    pub since: u64,
    pub machine: bool,
}

/// `[A-Za-z0-9._-]`, at most 64: a query value and a log word, never markup.
pub fn clean_word(s: &str) -> String {
    s.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')).take(64).collect()
}

impl LinkClient {
    pub fn query(&self) -> String {
        let mut q = format!("client={}&host={}&since={}", clean_word(&self.client), clean_word(&self.host), self.since);
        if self.machine {
            q.push_str("&machine=1");
        }
        q
    }
    /// From a `/link` query; an older daemon names nothing (client "").
    pub fn parse(query: &str) -> LinkClient {
        let get = |k: &str| query.split('&').find_map(|kv| kv.strip_prefix(k)?.strip_prefix('=')).unwrap_or("");
        LinkClient { client: clean_word(get("client")), host: clean_word(get("host")), since: get("since").parse().unwrap_or(0), machine: get("machine") == "1" }
    }
    /// How a log line or the context names it.
    pub fn name(&self) -> String {
        match (self.host.is_empty(), self.client.is_empty()) {
            (false, _) => self.host.clone(),
            (true, false) => format!("client {}", &self.client[..self.client.len().min(8)]),
            (true, true) => "an older ptxp".into(),
        }
    }
}

/// The agent → daemon message on `/link` when who answers changes:
/// `{"link_role":"primary"}` or `{"link_role":"standby","by":"<host>"}`.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct LinkRole {
    pub link_role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
}

impl LinkRole {
    pub fn parse(text: &str) -> Option<LinkRole> {
        if !text.starts_with("{\"link_role\"") {
            return None;
        }
        serde_json::from_str(text).ok()
    }
}

pub fn heartbeat(boot: &str) -> String {
    serde_json::json!({ "hb": boot }).to_string()
}

/// The agent's heartbeat, which also says which build it is (the first
/// message on every `/link` and `/ports`: the link's hello). An older
/// daemon reads only `hb`.
pub fn heartbeat_with_build(boot: &str, build: &str) -> String {
    // `hb` first: an older daemon knows a heartbeat by its first key.
    let q = |s: &str| serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into());
    format!("{{\"hb\":{},\"build\":{}}}", q(boot), q(build))
}

/// The build in a heartbeat (`0.2.3790 (808b1984b6c3)`), None from an older agent.
pub fn heartbeat_build(text: &str) -> Option<String> {
    if !text.starts_with("{\"hb\"") {
        return None;
    }
    serde_json::from_str::<Value>(text).ok()?.get("build")?.as_str().map(|s| s.chars().filter(|c| !c.is_control()).take(80).collect())
}

/// Shell (root, on the box): `ptxp_keep <pid>` is 0 when that pid is a link
/// agent to keep. One running a binary that was replaced (`(deleted)`) is
/// stopped; one running another build than `$B` points at is kept only when
/// it is newer (an older computer's setup put its build at `$B`; the agent
/// puts its own back), else stopped so `$B`'s build takes over. Needs `B`.
/// Only a `ptxp agent` process counts: after a restart the pid file's pid
/// can be any process, a terminal's `ptxp hold` included, which must never
/// be kept as the agent nor stopped as an old one (`ptxp_is_agent`).
pub const AGENT_KEEP_SH: &str = r#"ptxp_is_agent() {
  case "$(readlink "/proc/$1/exe" 2>/dev/null)" in */ptxp|*"/ptxp (deleted)") ;; *) return 1 ;; esac
  tr '\0' ' ' < "/proc/$1/cmdline" 2>/dev/null | grep -Eq '^[^ ]*ptxp agent( |$)'
}
# A stopped agent gone within 3 s; still there (a stuck runtime never handles
# TERM: it kept :47000 and every new agent failed "Address in use"), killed.
ptxp_gone() {
  [ -n "$1" ] || return 0
  for i in $(seq 1 30); do kill -0 "$1" 2>/dev/null || return 0; sleep 0.1; done
  if ptxp_is_agent "$1"; then kill -9 "$1" 2>/dev/null || true; sleep 0.3; fi
  return 0
}
ptxp_ver() { "$1" --version 2>/dev/null </dev/null | sed -n '1s/^ptxp \([0-9][0-9]*\)\.\([0-9][0-9]*\)\.\([0-9][0-9]*\).*/\1 \2 \3/p'; }
ptxp_newer() { a=$(ptxp_ver "$1"); c=$(ptxp_ver "$2"); [ -n "$a" ] && [ -n "$c" ] && awk -v a="$a" -v c="$c" 'BEGIN { split(a, x, " "); split(c, y, " "); for (i = 1; i <= 3; i++) { if (x[i] + 0 > y[i] + 0) exit 0; if (x[i] + 0 < y[i] + 0) exit 1 } exit 1 }'; }
ptxp_keep() {
  [ -n "$1" ] && kill -0 "$1" 2>/dev/null && ptxp_is_agent "$1" || return 1
  e=$(readlink "/proc/$1/exe" 2>/dev/null || true)
  case "$e" in
    *" (deleted)") kill "$1" 2>/dev/null; sleep 0.2; return 1 ;;
    */ptxp) ;;
    *) return 1 ;;
  esac
  [ "$e" = "$(readlink -f "$B" 2>/dev/null || echo "$B")" ] && return 0
  ptxp_newer "$e" "$B" && return 0
  kill "$1" 2>/dev/null; sleep 0.2; return 1
}
"#;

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
    // ── /mac (macfs.rs): the computer's files as a filesystem on the box ──
    /// What boxes may reach, resolved here: `{}` → `{home, user, roots: [{path, write}], write_under: [path]}`.
    #[serde(rename = "fs.roots")]
    FsRoots,
    /// One entry, the last component not followed: `{path}` → [`FsAttr`].
    #[serde(rename = "fs.lstat")]
    FsLstat,
    /// A folder with every entry's [`FsAttr`]: `{path}` → `{entries: [FsAttr + name]}`.
    #[serde(rename = "fs.readdir")]
    FsReaddir,
    /// Bytes of a file as a binary frame ([`bin_frame`]), no base64:
    /// `{path, offset, len}` → `{size, mtime_ns}` + the bytes.
    #[serde(rename = "fs.pread")]
    FsPread,
    #[serde(rename = "fs.unlink")]
    FsUnlink,
    #[serde(rename = "fs.rmdir")]
    FsRmdir,
    /// `{path, to}`: both must be writable.
    #[serde(rename = "fs.rename")]
    FsRename,
    /// `{path, size}`.
    #[serde(rename = "fs.truncate")]
    FsTruncate,
    /// This computer's clipboard by type: `{target: "TARGETS" | "text" | "image/png"}`
    /// → `{targets: [..]}`, `{text}`, or the PNG as a binary frame.
    #[serde(rename = "clipboard.read")]
    ClipboardRead,
    /// Answered by the box's agent itself: the /mac mount, its counters.
    #[serde(rename = "macfs.status")]
    MacfsStatus,
    /// A command streamed both ways (stream.rs): `{cmd, cwd, tty, cols,
    /// rows, term}` → `{stream}`, then stream frames with the request's id.
    #[serde(rename = "exec.stream")]
    ExecStream,
    /// A TCP connection to this computer's localhost (`ptxp local port`):
    /// `{port}` → `{stream}`, then stream frames.
    #[serde(rename = "tcp.open")]
    TcpOpen,
    /// Answered by the box's agent itself: its forwards of the computer's
    /// localhost ports (`{port, box_port?, stop?}`, `{}` lists them).
    #[serde(rename = "local.port")]
    LocalPort,
}

impl Op {
    /// The ops /mac sends: an older computer answers "does not know that request".
    pub fn is_macfs(self) -> bool {
        matches!(self, Op::FsRoots | Op::FsLstat | Op::FsReaddir | Op::FsPread | Op::FsUnlink | Op::FsRmdir | Op::FsRename | Op::FsTruncate)
    }

    /// How long the box waits for this computer's answer.
    pub fn timeout(self) -> std::time::Duration {
        std::time::Duration::from_secs(match self {
            Op::Exec | Op::Scale => EXEC_TIMEOUT_S,
            // Until the command started (the login shell, its PATH asked once).
            Op::ExecStream => 40,
            Op::TcpOpen | Op::LocalPort => 15,
            // Someone waits on these (a Ctrl+V, a `cat`): an answer or a clear failure soon.
            Op::ClipboardRead | Op::ClipboardPaste | Op::ClipboardCopy | Op::FsRoots | Op::FsLstat | Op::FsReaddir | Op::FsUnlink | Op::FsRmdir | Op::FsRename | Op::FsTruncate => 15,
            Op::FsPread => 30,
            _ => REQUEST_TIMEOUT_S,
        })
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

/// In [`LinkPolicy::read_only`]: this computer's per-user temp folder.
pub const TMPDIR_ROOT: &str = "$TMPDIR";

// ── binary answers on /link ──────────────────────────────────────────────────

/// A binary /link message: `MAGIC · json length u32 BE · Response JSON · bytes`.
/// Only answers to [`Op::FsPread`] and [`Op::ClipboardRead`] use it (a box
/// asks for those only from a computer that knows them), so file data never
/// goes through base64 or one 100 MB message.
pub const BIN_MAGIC: &[u8; 4] = b"\0ptb";

pub fn bin_frame(r: &Response, data: &[u8]) -> Vec<u8> {
    let head = serde_json::to_vec(r).unwrap_or_default();
    let mut b = Vec::with_capacity(8 + head.len() + data.len());
    b.extend_from_slice(BIN_MAGIC);
    b.extend_from_slice(&(head.len() as u32).to_be_bytes());
    b.extend_from_slice(&head);
    b.extend_from_slice(data);
    b
}

/// The answer and its bytes; None for anything that is not a [`bin_frame`].
pub fn parse_bin_frame(b: &[u8]) -> Option<(Response, &[u8])> {
    if b.len() < 8 || &b[..4] != BIN_MAGIC {
        return None;
    }
    let n = u32::from_be_bytes([b[4], b[5], b[6], b[7]]) as usize;
    let head = b.get(8..8 + n)?;
    Some((serde_json::from_slice(head).ok()?, &b[8 + n..]))
}

/// A file error a box maps to an errno: `"ENOENT: ~/x: no such file"`.
pub fn fs_err(code: &str, msg: impl std::fmt::Display) -> String {
    format!("{code}: {msg}")
}

/// The errno name a [`fs_err`] starts with (`EACCES`), else None.
pub fn fs_errno(s: &str) -> Option<&str> {
    let (code, _) = s.split_once(':')?;
    (code.len() >= 3 && code.starts_with('E') && code.bytes().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())).then_some(code)
}

/// One entry as /mac sees it (`fs.lstat`, `fs.readdir`): the last
/// component never followed, so a symlink is a symlink.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct FsAttr {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub name: String,
    /// `dir`, `file`, `link`, `other`; `denied` when the policy hides it.
    pub kind: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub mode: u32,
    #[serde(default)]
    pub mtime_ns: i64,
    #[serde(default)]
    pub ctime_ns: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
}

/// What the computer lets boxes reach, resolved there (`fs.roots`).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct FsRoots {
    #[serde(default)]
    pub home: String,
    #[serde(default)]
    pub user: String,
    #[serde(default)]
    pub roots: Vec<FsRoot>,
    /// Writes land only under these (empty: anywhere under a writable root).
    #[serde(default)]
    pub write_under: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct FsRoot {
    pub path: String,
    #[serde(default)]
    pub write: bool,
    /// What it is in `ptxp link --status`: `files`, `temp`.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub why: String,
}

/// The out-of-box policy's revision. 2 (2026-11-04, founder: "make sure all
/// of this is allowed by default"): exec, paste and writes anywhere under
/// `files` on. A stored policy below it gets these defaults on read for
/// every setting the user did not choose ([`LinkPolicy::migrate`]).
pub const DEFAULTS_REV: u32 = 2;

/// The settings `ptxp link` flags name, as recorded in [`LinkPolicy::chosen`].
pub const CHOSEN_KEYS: &[&str] = &["files", "write", "exec", "paste", "temp", "paste_images", "localhost"];

fn legacy_rev() -> u32 {
    0
}

/// What the user allowed boxes to do here (`~/.config/platinum/link.json`).
/// The default is everything `ptxp local` offers: a box uses the computer
/// it is linked to out of the box. What never changes with it: the held-back
/// files ([`LinkPolicy::deny`]), logins, keys and production secrets, and
/// the files that run code by themselves (`policy::protected`).
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct LinkPolicy {
    /// Roots boxes may read (and with `write`, write) under. `~` is this computer's home.
    pub files: Vec<String>,
    pub write: bool,
    /// Where writes may land; empty (the default) = anywhere under `files`.
    /// Releases before [`DEFAULTS_REV`] 2 narrowed it to Desktop and Downloads.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub write_files: Vec<String>,
    pub open: bool,
    /// Box → this computer's clipboard (`ptxp local copy`).
    pub clipboard: bool,
    /// This computer's clipboard → a box (`ptxp local paste`). On by
    /// default; each read is announced here with a notification.
    pub paste: bool,
    /// Commands from a box run here (`ptxp local exec`). On by default;
    /// each is logged in the link's log (`link-<box>.log`), and the first
    /// one shows a notification.
    pub exec: bool,
    /// Roots boxes may only read, whatever `write` says (`$TMPDIR` is this
    /// computer's per-user temp folder, where a screenshot dragged into a
    /// terminal lives: `/var/folders/…/T/TemporaryItems/…`). Always
    /// written, so an emptied list (`ptxp link --deny-temp`) stays empty.
    pub read_only: Vec<String>,
    /// Images on this computer's clipboard → a box (`xclip -t image/png -o`,
    /// Claude Code's Ctrl+V). On by default. Each read is announced here.
    pub paste_images: bool,
    /// Boxes may connect to this computer's localhost ports (`ptxp local
    /// port`). On by default (absent in older files: on); the first
    /// connection to each port is a line in the link's log.
    pub localhost: bool,
    /// Never read or written from a box, whatever `files` says: absolute
    /// paths or `~/…`. Onboarding and `ptxp move` add every repository
    /// secret they held back (`--skip-prod`, `--secrets`), so the link
    /// cannot hand a box what the move kept here. The file lives under
    /// this computer's config, which no box can reach.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub deny: Vec<String>,
    /// The defaults revision this file was written against; absent (0) in
    /// files from releases before [`DEFAULTS_REV`].
    #[serde(default = "legacy_rev")]
    pub rev: u32,
    /// The settings the user set with a flag ([`CHOSEN_KEYS`]): a later
    /// change of defaults never overrides them.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub chosen: Vec<String>,
}

impl Default for LinkPolicy {
    fn default() -> LinkPolicy {
        LinkPolicy {
            files: vec!["~".into()],
            write: true,
            write_files: Vec::new(),
            open: true,
            clipboard: true,
            paste: true,
            exec: true,
            read_only: vec![TMPDIR_ROOT.to_string()],
            paste_images: true,
            localhost: true,
            deny: Vec::new(),
            rev: DEFAULTS_REV,
            chosen: Vec::new(),
        }
    }
}

impl LinkPolicy {
    /// Nothing reachable, nothing run: the base tests and callers narrow from.
    pub fn closed() -> LinkPolicy {
        LinkPolicy { files: Vec::new(), write: false, paste: false, exec: false, localhost: false, ..LinkPolicy::default() }
    }

    /// `key` ([`CHOSEN_KEYS`]) was set by the user with a flag.
    pub fn is_chosen(&self, key: &str) -> bool {
        self.chosen.iter().any(|c| c == key)
    }

    /// Record that the user set `key` with a flag.
    pub fn choose(&mut self, key: &str) {
        if !self.is_chosen(key) {
            self.chosen.push(key.to_string());
        }
    }

    /// A policy stored by an older release, brought to [`DEFAULTS_REV`].
    /// Files before rev 2 recorded no choices, and their `exec: false` and
    /// `paste: false` were the defaults then (a `--deny-exec` wrote the same
    /// bytes), so both turn on; the old write default (exactly Desktop and
    /// Downloads) widens to anywhere under `files`. What only a user could
    /// have written stays: fewer `files`, `write: false`, no temp folder,
    /// no clipboard images, every held-back file. True when it changed.
    pub fn migrate(&mut self) -> bool {
        if self.rev >= DEFAULTS_REV {
            return false;
        }
        let before = self.clone();
        if !self.is_chosen("exec") {
            self.exec = true;
        }
        if !self.is_chosen("paste") {
            self.paste = true;
        }
        if !self.is_chosen("write") && self.write && self.write_files == ["~/Desktop", "~/Downloads"] {
            self.write_files.clear();
        }
        self.rev = DEFAULTS_REV;
        *self != before
    }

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
