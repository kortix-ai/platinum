//! The Platinum HTTP API, as ptxp uses it. DESIGN.md "ptxp-api" is the map;
//! the wire shapes are apps/api/src/api/{sandboxes,volumes}.ts.
//!
//! - [`config`]: the `pt` CLI's profile (`~/.config/platinum`) and token.
//! - [`Client`]: one pooled HTTPS client, pinned per sandbox origin.
//! - [`boxes`]: a box is a root-volume sandbox with `pt.experience=box`.
//! - [`exec`], [`sandbox`]: commands, managed processes, files, mounts, previews.
//! - [`volumes`]: the home volume's files API and the missing-blocks upload.
//! - [`ws`]: WebSocket connect (terminal, link) on the same TLS stack.
//!
//! Every fn is async on the caller's tokio runtime; nothing here spawns a
//! runtime or blocks a worker (hashing runs in `spawn_blocking`).
#![allow(unused_variables, dead_code)] // skeleton: remove once implemented

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

pub use bytes::Bytes;
pub use reqwest::Method;
pub use serde_json::Value;

pub use error::{ApiError, CliError};

// ── names ────────────────────────────────────────────────────────────────────

/// Names from docs/internal/ptxp.md "Objects" and "Disk layout", in one place.
/// The box image itself (spec, setup script) belongs to the `ptxp` crate.
pub mod spec {
    pub const TEMPLATE: &str = "pt-experience";
    pub const HOME_MOUNT: &str = "/home/dev";
    pub const WORK: &str = "/work";
    pub const BOX_PREFIX: &str = "box-";
    /// Sandbox metadata keys (every value a string).
    pub const META_KIND: &str = "pt.experience";
    pub const META_BOX: &str = "pt.box";
    pub const META_HOME: &str = "pt.home";
    pub const KIND_BOX: &str = "box";
    /// Where box setup puts this binary on every box.
    pub const BOX_BIN: &str = "/usr/local/bin/ptxp";
    /// The box's name, for its shells (boxes get no env at create: Known issues).
    pub const BOX_NAME_FILE: &str = "/etc/pt-experience/box";
    pub const MANIFEST: &str = "/.pt/manifest.json";

    #[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
    pub struct Size {
        pub cpu: u32,
        pub ram_mb: u32,
        pub disk_gb: u32,
    }
    pub const DEFAULT_SIZE: Size = Size { cpu: 4, ram_mb: 8192, disk_gb: 40 };

    impl Default for Size {
        fn default() -> Size {
            DEFAULT_SIZE
        }
    }

    /// `PT_HOME_VOLUME`, else `home`.
    pub fn home_volume() -> String {
        std::env::var("PT_HOME_VOLUME").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "home".into())
    }

    /// `PT_BOX`, else `main`.
    pub fn default_box() -> String {
        std::env::var("PT_BOX").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "main".into())
    }

    /// `box-<name>`.
    pub fn sandbox_name(box_name: &str) -> String {
        format!("{BOX_PREFIX}{box_name}")
    }
}

/// Local files ptxp reads and writes, all under the config dir.
pub mod paths {
    use std::path::PathBuf;

    /// `$HOME` (read on each call: tests set a fixture HOME).
    pub fn home() -> PathBuf {
        todo!()
    }
    /// `$XDG_CONFIG_HOME/platinum`, else `~/.config/platinum` (the `pt` CLI's dir).
    pub fn config_dir() -> PathBuf {
        todo!()
    }
    /// The last box each name resolved to (`boxes.json`).
    pub fn boxes_cache() -> PathBuf {
        config_dir().join("boxes.json")
    }
    /// What boxes may do on this computer (`link.json`).
    pub fn link_policy() -> PathBuf {
        config_dir().join("link.json")
    }
    /// The link daemon for `box_name` (`link-<box>.pid`).
    pub fn link_pid(box_name: &str) -> PathBuf {
        config_dir().join(format!("link-{box_name}.pid"))
    }
    pub fn link_log(box_name: &str) -> PathBuf {
        config_dir().join(format!("link-{box_name}.log"))
    }
    /// Present = the shell hook stays local (`ptxp hook off`).
    pub fn hook_off() -> PathBuf {
        config_dir().join("hook-off")
    }
    /// Per-file block hashes from the last upload (`~/.cache/ptxp/hashes.json`).
    pub fn hash_cache() -> PathBuf {
        todo!()
    }
}

// ── secrets ──────────────────────────────────────────────────────────────────

/// A bearer value. Never printed: Debug and Display show `***`. Read it with
/// [`Secret::expose`] only where it goes on the wire or into a 0600 file.
#[derive(Clone, PartialEq, Eq)]
pub struct Secret(String);

impl Secret {
    pub fn new(s: impl Into<String>) -> Secret {
        Secret(s.into())
    }
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Secret(***)")
    }
}
impl fmt::Display for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("***")
    }
}

// ── errors ───────────────────────────────────────────────────────────────────

pub mod error {
    use std::time::Duration;

    /// A failed API call, typed so retry logic can tell refused from broken.
    #[derive(Debug, thiserror::Error)]
    pub enum ApiError {
        #[error("{method} {path}: {status} {message}")]
        Http {
            method: String,
            path: String,
            status: u16,
            /// The body's `code` (`not_found`, `commit_failed`, …).
            code: Option<String>,
            message: String,
            body: serde_json::Value,
            /// `Retry-After`, or the body's `retry_after`/`retryAfterSeconds`.
            retry_after: Option<Duration>,
        },
        #[error("{0}: timed out")]
        Timeout(String),
        /// Refused, reset or cut before an answer (the API restarting, the network).
        #[error("{0}: {1}")]
        Connection(String, String),
        #[error("{0}: unexpected answer: {1}")]
        Decode(String, String),
        #[error("{0}")]
        Invalid(String),
    }

    impl ApiError {
        pub fn status(&self) -> Option<u16> {
            match self {
                ApiError::Http { status, .. } => Some(*status),
                _ => None,
            }
        }
        pub fn code(&self) -> Option<&str> {
            match self {
                ApiError::Http { code, .. } => code.as_deref(),
                _ => None,
            }
        }
        pub fn body(&self) -> Option<&serde_json::Value> {
            match self {
                ApiError::Http { body, .. } => Some(body),
                _ => None,
            }
        }
        pub fn is_not_found(&self) -> bool {
            self.status() == Some(404)
        }
        /// The server refused without doing it (429, or a 503 that is not
        /// `commit_failed`): safe to send again after [`ApiError::retry_wait`].
        pub fn is_refused(&self) -> bool {
            todo!()
        }
        /// May succeed if sent again: refused, timed out, cut, or a 5xx from
        /// the API or the edge (500 502 503 504 520-524).
        pub fn is_transient(&self) -> bool {
            todo!()
        }
        /// The server's hint, else exponential backoff with jitter (cap 30 s).
        pub fn retry_wait(&self, attempt: u32) -> Duration {
            todo!()
        }
    }

    /// A failure the user reads: one line, and the command that fixes it.
    /// Libraries return it inside `anyhow::Error`; the binary downcasts to
    /// print the hint and pick the exit code.
    #[derive(Debug, thiserror::Error)]
    #[error("{message}")]
    pub struct CliError {
        pub message: String,
        pub hint: Option<String>,
        /// Process exit code (1 by default; 2 for usage).
        pub code: i32,
    }

    impl CliError {
        pub fn new(message: impl Into<String>) -> CliError {
            CliError { message: message.into(), hint: None, code: 1 }
        }
        pub fn hint(mut self, hint: impl Into<String>) -> CliError {
            self.hint = Some(hint.into());
            self
        }
        pub fn code(mut self, code: i32) -> CliError {
            self.code = code;
            self
        }
    }
}

pub type Result<T, E = ApiError> = std::result::Result<T, E>;

// ── settings and auth ────────────────────────────────────────────────────────

/// The `pt` CLI's settings, resolved the same way (packages/cli/src/config.ts):
/// flag > env > profile > default.
pub mod config {
    use super::Secret;
    use std::collections::BTreeMap;

    pub const DEFAULT_API_URL: &str = "https://api.platinum.dev";

    /// What the command line overrides.
    #[derive(Clone, Debug, Default)]
    pub struct Overrides {
        pub profile: Option<String>,
        pub api_url: Option<String>,
    }

    #[derive(Clone, Debug, PartialEq, Eq)]
    pub struct Settings {
        pub profile: String,
        pub api_url: String,
        pub web_url: String,
        pub region: Option<String>,
    }

    /// `PLATINUM_PROFILE`, `PLATINUM_API_URL`/`PT_API_URL`, `PLATINUM_WEB_URL`,
    /// `PLATINUM_REGION`, then `config.toml`'s `[profile.<name>]`.
    pub fn resolve(o: &Overrides) -> Settings {
        todo!()
    }

    /// `https://api.example.dev` → `https://example.dev`.
    pub fn default_web_url(api_url: &str) -> String {
        todo!()
    }

    /// `PLATINUM_API_KEY`, `PT_TOKEN`, then the credentials file's `profile = token` line.
    pub fn token(profile: &str) -> Option<Secret> {
        todo!()
    }

    /// The credentials file: `name = value` lines.
    pub fn parse_credentials(text: &str) -> BTreeMap<String, String> {
        todo!()
    }

    /// Store a login (0600, written atomically). `ptxp login` only.
    pub fn store_token(profile: &str, token: &Secret) -> std::io::Result<std::path::PathBuf> {
        todo!()
    }
}

// ── the client ───────────────────────────────────────────────────────────────

/// One pooled HTTPS client (rustls, HTTP/2, keep-alive) and a bearer token.
/// Cheap to clone. [`Client::for_origin`] gives the client for a sandbox's own
/// `api_url` (same token, same pool), accepted only under the configured
/// API's parent domain (packages/sdk-ts/src/origin.ts `pinnableOrigin`).
#[derive(Clone)]
pub struct Client {
    inner: Arc<ClientInner>,
}

struct ClientInner;

impl Client {
    pub fn new(api_url: &str, token: Secret) -> Result<Client> {
        todo!()
    }
    pub fn api_url(&self) -> &str {
        todo!()
    }
    pub fn token(&self) -> &Secret {
        todo!()
    }
    /// The client for `origin` when it is pinnable, else this one.
    pub fn for_origin(&self, origin: Option<&str>) -> Client {
        todo!()
    }
    pub fn call(&self, method: Method, path: impl Into<String>) -> Call<'_> {
        Call { client: self, method, path: path.into(), query: Vec::new(), body: Body::None, headers: Vec::new(), timeout: None }
    }
    pub fn get(&self, path: impl Into<String>) -> Call<'_> {
        self.call(Method::GET, path)
    }
    pub fn post(&self, path: impl Into<String>) -> Call<'_> {
        self.call(Method::POST, path)
    }
    pub fn put(&self, path: impl Into<String>) -> Call<'_> {
        self.call(Method::PUT, path)
    }
    pub fn patch(&self, path: impl Into<String>) -> Call<'_> {
        self.call(Method::PATCH, path)
    }
    pub fn delete(&self, path: impl Into<String>) -> Call<'_> {
        self.call(Method::DELETE, path)
    }
}

/// `pinnableOrigin`: `candidate` when it may receive the token, else None.
pub fn pinnable_origin(configured: &str, candidate: &str) -> Option<String> {
    todo!()
}

enum Body {
    None,
    Json(Value),
    Bytes(Bytes),
}

/// One request. `client.post("/v1/sandboxes").json(&body).query("wait_for_state", "running").send::<Value>()`.
pub struct Call<'a> {
    client: &'a Client,
    method: Method,
    path: String,
    query: Vec<(String, String)>,
    body: Body,
    headers: Vec<(String, String)>,
    timeout: Option<Duration>,
}

impl<'a> Call<'a> {
    pub fn query(mut self, k: &str, v: impl ToString) -> Self {
        self.query.push((k.to_string(), v.to_string()));
        self
    }
    pub fn json<T: serde::Serialize>(mut self, body: &T) -> Self {
        self.body = Body::Json(serde_json::to_value(body).unwrap_or(Value::Null));
        self
    }
    pub fn bytes(mut self, body: Bytes) -> Self {
        self.body = Body::Bytes(body);
        self
    }
    pub fn header(mut self, k: &str, v: impl Into<String>) -> Self {
        self.headers.push((k.to_string(), v.into()));
        self
    }
    /// Default 30 s; long calls (uploads, waits) set their own.
    pub fn timeout(mut self, d: Duration) -> Self {
        self.timeout = Some(d);
        self
    }
    /// The answer, decoded. A non-2xx is [`ApiError::Http`] with the body's code.
    pub async fn send<T: serde::de::DeserializeOwned>(self) -> Result<T> {
        todo!()
    }
    /// The answer discarded.
    pub async fn send_unit(self) -> Result<()> {
        todo!()
    }
    /// The raw response (streams, SSE, ranges). Non-2xx is still an error.
    pub async fn send_raw(self) -> Result<reqwest::Response> {
        todo!()
    }
}

/// What every command gets: a client and the settings it came from.
#[derive(Clone)]
pub struct Ctx {
    pub client: Client,
    pub settings: config::Settings,
}

impl Ctx {
    /// Settings and token from the environment. No token: a [`CliError`]
    /// with the hint `ptxp login` (or set PLATINUM_API_KEY).
    pub fn from_env(o: &config::Overrides) -> anyhow::Result<Ctx> {
        todo!()
    }
    pub fn region(&self) -> Option<&str> {
        self.settings.region.as_deref()
    }
}

// ── boxes ────────────────────────────────────────────────────────────────────

pub mod boxes {
    use super::spec::Size;
    use super::{Ctx, Result, Value};
    use ptxp_ui::Sink;
    use std::time::Duration;

    /// A box. (Not `Box`: that name is std's.)
    #[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
    pub struct DevBox {
        pub id: String,
        /// `pt.box`, else the sandbox name without `box-`.
        pub name: String,
        pub sandbox_name: String,
        pub state: BoxState,
        pub cpu: u32,
        pub ram_mb: u32,
        pub disk_gb: u32,
        pub region: Option<String>,
        /// The sandbox's own API origin (terminal, exec go there).
        pub api_url: Option<String>,
        /// `pt.home`: the home volume it mounts.
        pub home: Option<String>,
        /// Why it failed, when it did.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub error: Option<String>,
    }

    impl DevBox {
        /// A sandbox row as a box: metadata `pt.experience=box`, or a `box-`
        /// name (a fork made before forks carried metadata). Deleted rows are not boxes.
        pub fn from_sandbox(v: &Value) -> Option<DevBox> {
            todo!()
        }
        /// `4c/8g/40g`.
        pub fn size_label(&self) -> String {
            format!("{}c/{}g/{}g", self.cpu, self.ram_mb / 1024, self.disk_gb)
        }
    }

    #[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
    #[serde(from = "String", into = "String")]
    pub enum BoxState {
        Running,
        Starting,
        Paused,
        Stopping,
        Stopped,
        Archived,
        FailedStart,
        Failed,
        Deleted,
        Other(String),
    }

    impl BoxState {
        pub fn as_str(&self) -> &str {
            match self {
                BoxState::Running => "running",
                BoxState::Starting => "starting",
                BoxState::Paused => "paused",
                BoxState::Stopping => "stopping",
                BoxState::Stopped => "stopped",
                BoxState::Archived => "archived",
                BoxState::FailedStart => "failed-start",
                BoxState::Failed => "failed",
                BoxState::Deleted => "deleted",
                BoxState::Other(s) => s,
            }
        }
        /// Waiting on it will not make it run.
        pub fn is_dead(&self) -> bool {
            matches!(self, BoxState::Failed | BoxState::Deleted) || matches!(self, BoxState::Other(s) if s == "error")
        }
    }

    impl From<String> for BoxState {
        fn from(s: String) -> BoxState {
            match s.as_str() {
                "running" => BoxState::Running,
                "starting" | "creating" | "pending" => BoxState::Starting,
                "paused" => BoxState::Paused,
                "stopping" => BoxState::Stopping,
                "stopped" => BoxState::Stopped,
                "archived" => BoxState::Archived,
                "failed-start" => BoxState::FailedStart,
                "failed" => BoxState::Failed,
                "deleted" => BoxState::Deleted,
                _ => BoxState::Other(s),
            }
        }
    }
    impl From<BoxState> for String {
        fn from(s: BoxState) -> String {
            s.as_str().to_string()
        }
    }

    /// Every box, `main` first, then by name. Pages `/v1/sandboxes` (200 a page).
    pub async fn list(ctx: &Ctx) -> Result<Vec<DevBox>> {
        todo!()
    }

    /// `name` (box name, sandbox id or sandbox name), or the default box
    /// ([`super::spec::default_box`], else the first).
    pub async fn find(ctx: &Ctx, name: Option<&str>) -> Result<Option<DevBox>> {
        todo!()
    }

    /// [`find`], or a [`super::CliError`]: "no box named X" / "you have no box yet", hint `ptxp`.
    pub async fn must(ctx: &Ctx, name: Option<&str>) -> anyhow::Result<DevBox> {
        todo!()
    }

    pub async fn get(ctx: &Ctx, id: &str) -> Result<DevBox> {
        todo!()
    }

    /// A new box: template `pt-experience`, `root_volume: true`, the home at
    /// `/home/dev` with `share: "node"`, the three metadata keys, auto-stop
    /// 60 min, never archived or deleted. No env (Known issues).
    pub async fn create(ctx: &Ctx, name: &str, size: Size) -> anyhow::Result<DevBox> {
        todo!()
    }

    /// Polls every second until running; a dead state fails with its error.
    pub async fn wait_running(ctx: &Ctx, id: &str, timeout: Duration) -> anyhow::Result<DevBox> {
        todo!()
    }

    /// Running: resumed when paused, started when stopped, archived or failed-start.
    pub async fn wake(ctx: &Ctx, b: DevBox) -> anyhow::Result<DevBox> {
        todo!()
    }

    pub async fn stop(ctx: &Ctx, b: &DevBox) -> Result<()> {
        todo!()
    }

    /// A gone box is not an error.
    pub async fn delete(ctx: &Ctx, b: &DevBox) -> Result<()> {
        todo!()
    }

    /// Fork `from` into `name` with the box metadata, renamed to `box-<name>`
    /// when the API kept the old name, and the home re-attached when the fork
    /// came back without it (until fix/root-fork-carries-mounts ships). The
    /// caller runs box setup.
    pub async fn fork(ctx: &Ctx, from: &DevBox, name: &str) -> anyhow::Result<DevBox> {
        todo!()
    }

    /// Stop (when running), resize, start again (when it was running).
    pub async fn resize(ctx: &Ctx, b: &DevBox, cpu: Option<u32>, ram_mb: Option<u32>) -> anyhow::Result<DevBox> {
        todo!()
    }

    /// The box template, built from `spec` when missing (or `rebuild`), polled
    /// every 5 s until ready (30 min cap).
    pub async fn ensure_template(ctx: &Ctx, spec: &Value, rebuild: bool, sink: &dyn Sink) -> anyhow::Result<()> {
        todo!()
    }

    #[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
    pub struct Home {
        pub name: String,
        /// Node share is live for this org (`/v1/volumes/limits`).
        pub node_share: bool,
    }

    /// Opens (or creates) the home volume.
    pub async fn ensure_home(ctx: &Ctx) -> anyhow::Result<Home> {
        todo!()
    }
}

/// The last box each name resolved to, so a new terminal window connects
/// without listing sandboxes. A stale entry costs one failed connect.
pub mod cache {
    use super::boxes::DevBox;

    /// `name`, else `$PT_BOX`/`main`, else any. Its state reads `running`.
    pub fn cached(name: Option<&str>) -> Option<DevBox> {
        todo!()
    }
    /// Best effort; never fails the caller.
    pub fn remember(b: &DevBox) {
        todo!()
    }
    pub fn forget(name: &str) {
        todo!()
    }
}

// ── commands on a box ────────────────────────────────────────────────────────

pub mod exec {
    use super::boxes::DevBox;
    use super::{Ctx, Result};
    use std::time::Duration;

    #[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize)]
    pub struct ExecResult {
        pub code: i32,
        pub stdout: String,
        pub stderr: String,
    }

    impl ExecResult {
        pub fn ok(&self) -> bool {
            self.code == 0
        }
        /// The last `n` chars of stderr, else stdout, trimmed: for error messages.
        pub fn tail(&self, n: usize) -> String {
            todo!()
        }
    }

    /// A short command as root: `POST /v1/sandboxes/:id/exec` `sh -c script`
    /// (the edge caps one request near 100 s; keep `timeout` ≤ 80 s).
    pub async fn exec(ctx: &Ctx, b: &DevBox, script: &str, timeout: Duration) -> Result<ExecResult> {
        todo!()
    }

    /// A long command as a managed process: start, stream its SSE output
    /// (each line to `on_line`), wait for the exit. Output tail capped at 64 KB.
    pub async fn run_long(
        ctx: &Ctx,
        b: &DevBox,
        script: &str,
        on_line: &(dyn Fn(&str) + Send + Sync),
        timeout: Duration,
    ) -> anyhow::Result<ExecResult> {
        todo!()
    }

    /// POSIX single-quoted: `it's` → `'it'\''s'`.
    pub fn sh_quote(s: &str) -> String {
        format!("'{}'", s.replace('\'', r"'\''"))
    }

    /// `script` as dev with a login shell: `su - dev -s /bin/bash -c '<script>'`.
    pub fn as_dev(script: &str) -> String {
        format!("su - dev -s /bin/bash -c {}", sh_quote(script))
    }
}

pub mod sandbox {
    use super::boxes::DevBox;
    use super::{Bytes, Ctx, Result, Secret, Value};
    use std::time::Duration;

    /// `PUT /v1/sandboxes/:id/files` (or `/files/atomic`: a temp file renamed
    /// over `path`, which also replaces a running executable without ETXTBSY).
    pub async fn put_file(ctx: &Ctx, b: &DevBox, path: &str, data: Bytes, mode: u32, atomic: bool) -> Result<()> {
        todo!()
    }

    #[derive(Clone, Debug)]
    pub struct Preview {
        /// `https://<port>-<sbx>.sbx.platinum.dev/…`, query stripped.
        pub url: String,
        pub token: Secret,
    }

    /// A private preview of `port` (`POST /v1/sandboxes/:id/expose`).
    pub async fn expose(ctx: &Ctx, b: &DevBox, port: u16, ttl: Duration) -> Result<Preview> {
        todo!()
    }

    #[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
    pub struct Mount {
        pub id: String,
        #[serde(default)]
        pub volume_name: Option<String>,
        pub mount_path: String,
        #[serde(default)]
        pub read_only: bool,
        #[serde(default)]
        pub state: String,
        #[serde(default)]
        pub share_effective: Option<String>,
    }

    #[derive(Clone, Debug, serde::Serialize)]
    pub struct MountReq {
        pub volume: String,
        pub mount_path: String,
        pub read_only: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub share: Option<String>,
    }

    pub async fn mounts(ctx: &Ctx, b: &DevBox) -> Result<Vec<Mount>> {
        todo!()
    }

    /// `POST /v1/sandboxes/:id/volumes/_`, then polls until it leaves `pending` (60 s).
    pub async fn attach_mount(ctx: &Ctx, b: &DevBox, req: &MountReq) -> Result<Mount> {
        todo!()
    }

    /// `commit: false` drops the mount's writes (a read-only transfer mount).
    pub async fn detach_mount(ctx: &Ctx, b: &DevBox, mount_id: &str, commit: bool) -> Result<()> {
        todo!()
    }

    /// `wss://<box origin>/v1/sandboxes/:id/terminal` (packages/cli/src/commands/sandbox.ts `terminalWsUrl`).
    pub fn terminal_ws_url(ctx: &Ctx, b: &DevBox) -> String {
        todo!()
    }

    /// A new API key for the box's own `ptxp` (`POST /v1/auth/api-keys`).
    pub async fn create_api_key(ctx: &Ctx, name: &str, scopes: &[&str]) -> Result<Secret> {
        todo!()
    }

    /// `GET /v1/auth/me`.
    pub async fn whoami(ctx: &Ctx) -> Result<Value> {
        todo!()
    }
}

/// WebSockets on the same rustls stack: the terminal and the link.
pub mod ws {
    use super::Result;
    use std::time::Duration;

    pub type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;
    pub use tokio_tungstenite::tungstenite::Message;

    /// Connect with extra headers (`authorization`, `x-pt-preview-token`, …):
    /// TCP_NODELAY, no permessage-deflate, `timeout` for TCP + TLS + upgrade.
    /// A refused upgrade is [`super::ApiError::Http`] with its status.
    pub async fn connect(url: &str, headers: &[(&str, &str)], timeout: Duration) -> Result<Ws> {
        todo!()
    }
}

// ── volumes ──────────────────────────────────────────────────────────────────

/// Port of packages/sdk-ts/src/volumes.ts: the files API and the
/// missing-blocks upload (plan → PUT only the blocks the org lacks → commit).
pub mod volumes {
    use super::{Bytes, Client, Result};
    use ptxp_ui::Sink;
    use std::path::PathBuf;
    use std::time::Duration;

    /// Block size and upload chunk: 1 MiB.
    pub const BLOCK_SIZE: usize = 1_048_576;
    /// Largest body `write` sends as one request; bigger goes through `upload`.
    pub const MAX_PUT_BYTES: usize = 8 * 1_048_576;
    pub const PLAN_MAX_FILES: usize = 10_000;
    pub const PLAN_MAX_BLOCKS: usize = 1_000_000;
    pub const BLOCK_PUT_CONCURRENCY: usize = 16;
    pub const UPLOAD_RETRIES: u32 = 8;
    pub const COMMIT_RETRIES: u32 = 3;
    pub const PLAN_WAIT_BUDGET: Duration = Duration::from_secs(600);
    pub const SLOW_START_BLOCKS: usize = 4;
    pub const TARGET_BLOCK: Duration = Duration::from_secs(20);
    pub const BLOCK_TIMEOUT_MIN: Duration = Duration::from_secs(60);
    pub const BLOCK_TIMEOUT_MAX: Duration = Duration::from_secs(300);

    #[derive(Clone, Debug, serde::Deserialize)]
    pub struct VolumeData {
        pub id: String,
        pub name: String,
        #[serde(default)]
        pub head_commit_id: String,
        #[serde(default)]
        pub logical_bytes: u64,
        #[serde(default)]
        pub file_count: u64,
        #[serde(default)]
        pub sync_mode: Option<String>,
        #[serde(default)]
        pub live_mounts: u64,
    }

    #[derive(Clone, Debug, Default, serde::Deserialize)]
    pub struct Limits {
        #[serde(default)]
        pub node_share: Option<bool>,
        #[serde(default)]
        pub max_bytes_per_volume: Option<u64>,
        #[serde(default)]
        pub max_mounts_per_sandbox: Option<u32>,
    }

    #[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
    pub struct CommitResult {
        #[serde(default)]
        pub commit_id: String,
        /// `fast`, `merged`, `queued`, `noop`.
        #[serde(default)]
        pub outcome: String,
        #[serde(default)]
        pub head_commit_id: String,
    }

    #[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
    pub struct Entry {
        pub path: String,
        /// `file`, `dir`, `symlink`, `other`.
        #[serde(rename = "type")]
        pub kind: String,
        #[serde(default)]
        pub size: u64,
        /// Unix ms.
        #[serde(default)]
        pub mtime: u64,
    }

    pub async fn limits(client: &Client) -> Result<Limits> {
        todo!()
    }

    /// A volume handle; calls address it by id.
    #[derive(Clone)]
    pub struct Volume {
        client: Client,
        pub data: VolumeData,
    }

    impl Volume {
        /// Get or create (`PUT /v1/volumes/:name`).
        pub async fn open(client: &Client, name: &str) -> Result<Volume> {
            todo!()
        }
        pub async fn get(client: &Client, name_or_id: &str) -> Result<Volume> {
            todo!()
        }
        pub fn id(&self) -> &str {
            &self.data.id
        }
        pub fn name(&self) -> &str {
            &self.data.name
        }
        /// A file's bytes at head; a broken body resumes with a range.
        pub async fn read(&self, path: &str) -> Result<Bytes> {
            todo!()
        }
        /// [`Volume::read`], with a missing file as None.
        pub async fn read_opt(&self, path: &str) -> Result<Option<Bytes>> {
            todo!()
        }
        /// One file as one commit; over [`MAX_PUT_BYTES`] it goes through [`Volume::upload`].
        pub async fn write(&self, path: &str, data: Bytes, mode: Option<u32>) -> Result<CommitResult> {
            todo!()
        }
        pub async fn list(&self, path: &str, recursive: bool) -> Result<Vec<Entry>> {
            todo!()
        }
        pub async fn remove(&self, path: &str, recursive: bool) -> Result<CommitResult> {
            todo!()
        }
        /// Many files, one commit per ≤10k files, sending only the blocks the
        /// org lacks. Blocks are retried on their own (timeouts, cuts, 429,
        /// 5xx) and paced to the link ([`Pacer`]); a lost plan (404) is planned
        /// again; a failed upload cancels its plan. Progress: bytes sent of
        /// bytes missing.
        pub async fn upload(&self, up: Uploader, opts: UploadOpts, sink: &dyn Sink) -> anyhow::Result<UploadResult> {
            todo!()
        }
    }

    /// Where a planned file's bytes come from.
    #[derive(Clone, Debug)]
    pub enum Source {
        /// Read lazily. `nofollow`: found by a walk, opened with O_NOFOLLOW.
        Path { path: PathBuf, nofollow: bool },
        Bytes(Bytes),
    }

    #[derive(Clone, Debug)]
    pub struct Planned {
        /// Absolute path on the volume.
        pub dst: String,
        pub size: u64,
        pub mode: u32,
        pub mtime_ms: u64,
        pub source: Source,
    }

    /// What one upload sends. Paths are statted when added, read when sent.
    #[derive(Clone, Debug, Default)]
    pub struct Uploader {
        pub files: Vec<Planned>,
        pub dirs: Vec<String>,
    }

    impl Uploader {
        pub fn new() -> Uploader {
            Uploader::default()
        }
        /// A local file; `mode` defaults to its own.
        pub fn file(&mut self, src: PathBuf, dst: &str, mode: Option<u32>) -> std::io::Result<&mut Uploader> {
            todo!()
        }
        /// Bytes produced in-process (credentials, rewritten configs).
        pub fn bytes(&mut self, data: Bytes, dst: &str, mode: u32) -> &mut Uploader {
            todo!()
        }
        /// A file found by a walk: size, mode and mtime already known.
        pub fn walked(&mut self, src: PathBuf, dst: &str, size: u64, mode: u32, mtime_ms: u64) -> &mut Uploader {
            todo!()
        }
        /// An empty directory (and parents).
        pub fn mkdir(&mut self, dst: &str) -> &mut Uploader {
            self.dirs.push(dst.to_string());
            self
        }
        pub fn total_bytes(&self) -> u64 {
            self.files.iter().map(|f| f.size).sum()
        }
    }

    #[derive(Clone, Debug)]
    pub struct UploadOpts {
        /// False: an existing path fails the batch with `path_exists`.
        pub overwrite: bool,
        pub concurrency: usize,
        /// Reuse block hashes of files whose (dev, ino, size, mtime) did not change.
        pub hash_cache: Option<PathBuf>,
    }

    impl Default for UploadOpts {
        fn default() -> UploadOpts {
            UploadOpts { overwrite: true, concurrency: BLOCK_PUT_CONCURRENCY, hash_cache: None }
        }
    }

    #[derive(Clone, Debug, Default, serde::Serialize)]
    pub struct UploadResult {
        pub files: usize,
        /// Blocks and bytes the server did not have. Zero on a re-upload.
        pub uploaded_blocks: u64,
        pub uploaded_bytes: u64,
        pub commits: Vec<CommitResult>,
        pub head_commit_id: String,
    }

    /// Consecutive index ranges of `files` that fit one plan (≤10k files, ≤1M blocks).
    pub fn batches(files: &[Planned]) -> Vec<std::ops::Range<usize>> {
        todo!()
    }

    /// sha256 (hex) of each 1 MiB block of a source, streamed.
    pub fn hash_blocks(src: &Source, size: u64) -> std::io::Result<Vec<String>> {
        todo!()
    }

    /// Blocks in flight and per-block timeouts from the measured link speed:
    /// starts at [`SLOW_START_BLOCKS`], grows one per landed block, aims each
    /// block at [`TARGET_BLOCK`], halves on a stall.
    pub struct Pacer {
        max: usize,
        cap: usize,
        bytes: u64,
        started: std::time::Instant,
    }

    impl Pacer {
        pub fn new(max: usize) -> Pacer {
            Pacer { max, cap: max.min(SLOW_START_BLOCKS), bytes: 0, started: std::time::Instant::now() }
        }
        pub fn width(&self) -> usize {
            todo!()
        }
        pub fn block_timeout(&self, len: usize) -> Duration {
            todo!()
        }
        pub fn landed(&mut self, len: usize) {
            todo!()
        }
        pub fn stalled(&mut self) {
            todo!()
        }
    }
}

// ── small things ─────────────────────────────────────────────────────────────

pub mod util {
    use std::path::{Path, PathBuf};

    /// `2026-10-24T03:24:30.421Z` (UTC, no dependency).
    pub fn now_iso() -> String {
        todo!()
    }
    /// `n` random bytes as lowercase hex (getrandom).
    pub fn rand_hex(n: usize) -> String {
        todo!()
    }
    /// `n` random bytes, base64url without padding (link secrets).
    pub fn rand_token(n: usize) -> String {
        todo!()
    }
    /// `~` and `~/x` against `home`; anything else as is (not canonicalized).
    pub fn expand_tilde(p: &str, home: &Path) -> PathBuf {
        todo!()
    }
    /// The machine's short hostname.
    pub fn hostname() -> String {
        todo!()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secrets_never_print() {
        let s = Secret::new("not-a-token");
        assert_eq!(format!("{s} {s:?}"), "*** Secret(***)");
    }

    #[test]
    fn quoting() {
        assert_eq!(exec::sh_quote("it's"), r"'it'\''s'");
    }
}
