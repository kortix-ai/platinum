//! Boxes: root-volume sandboxes with the home volume at /home/dev (port of
//! packages/cli/src/commands/box/api.ts). Every lifecycle call is a timed
//! [`Span`] with the platform's part split from ours.
use super::metrics::Span;
use super::spec::{self, Size};
use super::{sandbox, volumes, CliError, Ctx, Result, Value};
use ptxp_ui::Sink;
use futures_util::StreamExt;
use std::time::{Duration, Instant};

/// How long create, start and fork wait for `running` by default.
pub const BOOT_TIMEOUT: Duration = Duration::from_secs(180);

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
    /// The root disk as the API reports it (`root_disk`): whether it is
    /// being saved. None from an API without the field, or a box not
    /// booting from a volume.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_disk: Option<super::root_disk::RootDisk>,
    /// ptxp-v2 P1: its exclusive work volume (`work_disk`), shaped like
    /// `root_disk`, and its never-saved scratch disk (`scratch_disk`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub work_disk: Option<super::root_disk::RootDisk>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scratch_disk: Option<super::root_disk::ScratchDisk>,
    /// When the sandbox was made (ISO 8601), as the API says.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    /// The API's last sign of use (`lastActivityAt`, ISO 8601): with /work
    /// per box, how old a sleeping box's work is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_active_at: Option<String>,
    /// `pt.role` (`extra`: asked for, never the primary while another exists).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    /// `pt.supersedes`: the sandbox id of the machine this one replaced.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supersedes: Option<String>,
    /// What this running box can change to without a restart (`live_resize`,
    /// apps/api liveResize.ts liveResizeView). None when the API does not
    /// know (stopped, just booted, an older API).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live: Option<LiveRange>,
    /// Whether its guest answers, and a restart or heal (apps/api
    /// boxRestart.ts). None from an API without the fields.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub health: Option<Health>,
    /// Its idle timer as the API reports it (`autoStopMinutes`): idle this
    /// long, Platinum stops it; 0 never (spend caps still do). None when
    /// the API does not say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_stop_minutes: Option<u32>,
}

/// A box's guest as the platform sees it: answering or not (the host probes
/// it every ~30 s), since when, when Platinum heals it by itself, and the
/// last restart (`restart`).
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Health {
    /// `agent_ready`: None when unknown (stopped, no fresh sample).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answering: Option<bool>,
    /// `agent_unready_since` (ISO 8601).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub silent_since: Option<String>,
    /// `heal_after_s` / `heal_after_storm_s`: the silence after which
    /// Platinum restarts it (the longer one while its disk reports freeze
    /// trouble). None: it is not healed by itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub heal_after_s: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub heal_after_storm_s: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restart: Option<Restart>,
}

/// `restart`: a restart asked for by its user or by the heal, and how it went.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Restart {
    #[serde(default)]
    pub id: String,
    /// `user` or `heal`.
    #[serde(default)]
    pub reason: String,
    /// `stopping`, `starting`, `done`, `failed`.
    #[serde(default)]
    pub phase: String,
    #[serde(default)]
    pub requested_at: String,
    #[serde(default)]
    pub finished_at: Option<String>,
    /// The guest was not answering (the save is crash-consistent).
    #[serde(default)]
    pub hung: bool,
    #[serde(default)]
    pub hung_since: Option<String>,
    #[serde(default, rename = "move")]
    pub elsewhere: bool,
    #[serde(default)]
    pub host_from: Option<String>,
    #[serde(default)]
    pub host_to: Option<String>,
    /// `saved`, `crash_consistent`, `lost`.
    #[serde(default)]
    pub data: Option<String>,
    #[serde(default)]
    pub saved_at: Option<String>,
    /// One line for a person: what happened to the data.
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    /// It could not be stopped on its host (a hypervisor that would not
    /// exit, a host that went silent): taken off it and started elsewhere.
    #[serde(default)]
    pub fenced: bool,
    /// Mounts released without their last writes (`data` is then `lost`).
    #[serde(default)]
    pub losses: Vec<Loss>,
    /// What the host said it saved: `saved` or `crash_consistent`.
    #[serde(default)]
    pub host_saved: Option<String>,
}

/// A mount a restart released without its last writes: kept up to `saved_at`.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Loss {
    #[serde(default)]
    pub mount_path: String,
    #[serde(default)]
    pub saved_at: Option<String>,
}

impl Restart {
    /// The earliest save a lost mount was kept at (what "changes after" means).
    pub fn lost_after(&self) -> Option<&str> {
        let from_losses = self.losses.iter().filter_map(|l| l.saved_at.as_deref()).min();
        match (self.data.as_deref(), from_losses) {
            (_, Some(t)) => Some(t),
            (Some("lost"), None) => self.saved_at.as_deref(),
            _ => None,
        }
    }
    pub fn active(&self) -> bool {
        matches!(self.phase.as_str(), "stopping" | "starting")
    }
}

impl Health {
    fn parse(v: &Value) -> Option<Health> {
        let restart = v.get("restart").filter(|x| x.is_object()).and_then(|x| serde_json::from_value::<Restart>(x.clone()).ok());
        let h = Health {
            answering: v.get("agent_ready").and_then(|x| x.as_bool()),
            silent_since: s(v, &["agent_unready_since"]),
            heal_after_s: v.get("heal_after_s").and_then(|x| x.as_u64()),
            heal_after_storm_s: v.get("heal_after_storm_s").and_then(|x| x.as_u64()),
            restart,
        };
        (h != Health::default()).then_some(h)
    }
}

/// A running box's live-resize range, as its host reported it.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct LiveRange {
    #[serde(default)]
    pub min_cpu: u32,
    pub max_cpu: u32,
    pub min_ram_mb: u32,
    pub max_ram_mb: u32,
    /// Booted with room to change at all.
    pub supported: bool,
    /// A live resize running now, to (cpu, ram_mb).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub in_flight: Option<(u32, u32)>,
}

impl LiveRange {
    fn parse(v: &Value) -> Option<LiveRange> {
        let o = v.get("live_resize").filter(|x| x.is_object())?;
        let num = |k: &str| o.get(k).and_then(|x| x.as_u64()).map(|x| x as u32);
        let in_flight = o.get("in_flight").filter(|x| x.is_object()).and_then(|f| Some((f.get("cpu")?.as_u64()? as u32, f.get("ram_mb")?.as_u64()? as u32)));
        Some(LiveRange {
            min_cpu: num("min_cpu").unwrap_or(1).max(1),
            max_cpu: num("max_cpu")?,
            min_ram_mb: num("min_ram_mb")?,
            max_ram_mb: num("max_ram_mb")?,
            supported: o.get("supported").and_then(|x| x.as_bool()).unwrap_or(true),
            in_flight,
        })
    }

    /// Why `cpu`/`ram_mb` cannot be reached live, or None when it can.
    pub fn why_not(&self, cpu: u32, ram_mb: u32) -> Option<String> {
        if !self.supported {
            return Some("it started without room to change size live; one restart gives it that room".into());
        }
        if cpu > self.max_cpu {
            return Some(format!("{cpu} CPU is above the {} it can reach live", self.max_cpu));
        }
        if cpu < self.min_cpu {
            return Some(format!("{cpu} CPU is below the {} it needs", self.min_cpu));
        }
        if ram_mb > self.max_ram_mb {
            return Some(format!("{} RAM is above the {} it can reach live", spec::ram_text(ram_mb), spec::ram_text(self.max_ram_mb)));
        }
        if ram_mb < self.min_ram_mb {
            return Some(format!("{} RAM is below the {} it started with, the least it can go to live", spec::ram_text(ram_mb), spec::ram_text(self.min_ram_mb)));
        }
        None
    }

    /// `2–16 CPU · 16–64 GB live`.
    pub fn text(&self) -> String {
        format!("{}–{} CPU · {}–{} live", self.min_cpu.max(1), self.max_cpu, spec::ram_text(self.min_ram_mb), spec::ram_text(self.max_ram_mb))
    }
}

fn s(v: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|k| v.get(*k)).and_then(|x| x.as_str()).filter(|x| !x.is_empty()).map(String::from)
}
fn n(v: &Value, keys: &[&str]) -> u32 {
    keys.iter().find_map(|k| v.get(*k)).and_then(|x| x.as_u64().or_else(|| x.as_str().and_then(|s| s.parse().ok()))).unwrap_or(0) as u32
}

impl DevBox {
    /// A sandbox row as a box: metadata `pt.experience=box`, or a `box-`
    /// name (a fork made before forks carried metadata). Deleted rows are not boxes.
    pub fn from_sandbox(v: &Value) -> Option<DevBox> {
        let md = v.get("metadata");
        let marked = md.and_then(|m| m.get(spec::META_KIND)).and_then(|x| x.as_str()) == Some(spec::KIND_BOX);
        let named = v.get("name").and_then(|x| x.as_str()).is_some_and(|n| n.starts_with(spec::BOX_PREFIX));
        let b = DevBox::parse(v)?;
        ((marked || named) && b.state != BoxState::Deleted).then_some(b)
    }

    /// Any sandbox row (the caller already knows it is a box).
    pub(crate) fn parse(v: &Value) -> Option<DevBox> {
        let id = s(v, &["id"])?;
        let md = v.get("metadata").cloned().unwrap_or(Value::Null);
        let sandbox_name = s(v, &["name"]).unwrap_or_default();
        // The sandbox name first: `ptxp rename` changes it, and the API
        // cannot change `pt.box` yet (it stays the name the box was made with).
        let name = sandbox_name
            .strip_prefix(spec::BOX_PREFIX)
            .filter(|n| !n.is_empty())
            .map(String::from)
            .or_else(|| s(&md, &[spec::META_BOX]))
            .unwrap_or_else(|| if sandbox_name.is_empty() { id.clone() } else { sandbox_name.clone() });
        Some(DevBox {
            name,
            sandbox_name,
            state: BoxState::from(s(v, &["state", "status"]).unwrap_or_else(|| "unknown".into())),
            cpu: n(v, &["cpu", "vcpus"]),
            ram_mb: n(v, &["ram_mb", "ramMb", "memory_mb", "memoryMb"]),
            disk_gb: n(v, &["disk_gb", "diskGb"]),
            region: s(v, &["region"]),
            api_url: s(v, &["api_url", "apiUrl"]),
            home: s(&md, &[spec::META_HOME]),
            error: s(v, &["error", "error_message", "errorMessage", "last_error", "lastError", "failure_reason", "failureReason"]),
            root_disk: super::root_disk::RootDisk::from_sandbox(v),
            work_disk: v.get("work_disk").filter(|x| x.is_object()).and_then(|x| serde_json::from_value(x.clone()).ok()),
            scratch_disk: v.get("scratch_disk").filter(|x| x.is_object()).and_then(|x| serde_json::from_value(x.clone()).ok()),
            created_at: s(v, &["created_at", "createdAt"]),
            last_active_at: s(v, &["last_activity_at", "lastActivityAt"]),
            role: s(&md, &[spec::META_ROLE]),
            supersedes: s(&md, &[spec::META_SUPERSEDES]),
            live: LiveRange::parse(v),
            health: Health::parse(v),
            // A timer written outside the create can be negative: the
            // reconciler acts on > 0 only, so that is 0 (never).
            auto_stop_minutes: ["auto_stop_minutes", "autoStopMinutes"].iter().find_map(|k| v.get(*k)).and_then(Value::as_i64).map(|m| m.clamp(0, i64::from(u32::MAX)) as u32),
            id,
        })
    }

    /// `4 cpu · 8 GB` ([`spec::size_text`]).
    pub fn size_label(&self) -> String {
        spec::size_text(self.cpu, self.ram_mb)
    }

    /// The home volume this box mounts (`pt.home`, else this org's default).
    pub fn home_volume(&self) -> String {
        self.home.clone().unwrap_or_else(spec::home_volume)
    }

    pub fn is_running(&self) -> bool {
        self.state == BoxState::Running
    }

    /// Retired (`retired-…`): kept, but never in a listing, picker or default.
    pub fn is_retired(&self) -> bool {
        self.name.starts_with(spec::RETIRED_PREFIX)
    }

    /// `disk not saving since 00:43 UTC (14.6 GB unsaved): …` when the API
    /// says this box's disk is not being saved ([`super::root_disk`]).
    pub fn disk_warning(&self) -> Option<String> {
        self.root_disk.as_ref().and_then(|d| d.warning_line(super::root_disk::now_secs())).or_else(|| self.work_warning())
    }

    /// `work volume not saving since …`: the API's warning for its exclusive
    /// work volume (ptxp-v2: /work), when it has one.
    pub fn work_warning(&self) -> Option<String> {
        let line = self.work_disk.as_ref()?.warning_line(super::root_disk::now_secs())?;
        Some(line.strip_prefix("disk ").map(|r| format!("work volume {r}")).unwrap_or(line))
    }

    /// `disk last saved 4 min ago (…)`: the client's RPO watch
    /// ([`super::root_disk::RootDisk::behind_line`]). Only for a row just
    /// read from the API, never a cached one.
    pub fn save_behind(&self) -> Option<String> {
        if !self.is_running() {
            return None;
        }
        self.root_disk.as_ref()?.behind_line(super::root_disk::now_secs())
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
    /// Its root disk is being moved to object storage; settles `archived`.
    Archiving,
    /// Coming back from an archive; settles `running` (or `failed-start`).
    Unarchiving,
    /// Moving to another host; settles where it was (running or stopped).
    Migrating,
    FailedStart,
    /// It never booted: waiting or starting will not make it run.
    FailedProvision,
    /// Its host is gone with its state: waiting will not bring it back.
    Lost,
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
            BoxState::Archiving => "archiving",
            BoxState::Unarchiving => "unarchiving",
            BoxState::Migrating => "migrating",
            BoxState::FailedStart => "failed-start",
            BoxState::FailedProvision => "failed-provision",
            BoxState::Lost => "lost",
            BoxState::Failed => "failed",
            BoxState::Deleted => "deleted",
            BoxState::Other(s) => s,
        }
    }
    /// Waiting on it will not make it run, and neither will a start: a box
    /// that never booted (`failed-provision`), whose host took it (`lost`), or
    /// that is deleted. `failed-start` is not dead: a start may still run it.
    pub fn is_dead(&self) -> bool {
        matches!(self, BoxState::FailedProvision | BoxState::Lost | BoxState::Failed | BoxState::Deleted)
            || matches!(self, BoxState::Other(s) if s == "error")
    }
    /// On its way to another state by itself (starting, stopping, archiving,
    /// unarchiving, migrating): waiting settles it.
    pub fn is_settling(&self) -> bool {
        matches!(self, BoxState::Starting | BoxState::Stopping | BoxState::Archiving | BoxState::Unarchiving | BoxState::Migrating)
    }
    /// Going to sleep (stopping, archiving): it settles stopped or archived,
    /// so a window on it is asleep, and a wake waits it out, then starts it.
    pub fn is_falling_asleep(&self) -> bool {
        matches!(self, BoxState::Stopping | BoxState::Archiving)
    }
    /// A start makes it run (stopped, archived, a failed start).
    pub fn is_startable(&self) -> bool {
        matches!(self, BoxState::Stopped | BoxState::Archived | BoxState::FailedStart)
    }
}

impl From<String> for BoxState {
    fn from(s: String) -> BoxState {
        match s.as_str() {
            "running" => BoxState::Running,
            "starting" | "creating" | "pending" | "provisioning" | "restoring" | "resuming" => BoxState::Starting,
            "paused" | "pausing" => BoxState::Paused,
            "stopping" => BoxState::Stopping,
            "stopped" => BoxState::Stopped,
            "archived" => BoxState::Archived,
            "archiving" => BoxState::Archiving,
            "unarchiving" => BoxState::Unarchiving,
            "migrating" => BoxState::Migrating,
            "failed-start" => BoxState::FailedStart,
            "failed-provision" => BoxState::FailedProvision,
            "lost" => BoxState::Lost,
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

impl std::fmt::Display for BoxState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// The rows of a list answer: a bare array, or `{rows|data|sandboxes|templates: […]}`.
pub(crate) fn rows(v: &Value) -> &[Value] {
    if let Some(a) = v.as_array() {
        return a;
    }
    for k in ["rows", "data", "sandboxes", "templates", "mounts"] {
        if let Some(a) = v.get(k).and_then(|x| x.as_array()) {
            return a;
        }
    }
    &[]
}

/// `main` first, then by name.
pub fn sort(boxes: &mut [DevBox]) {
    boxes.sort_by(|a, b| (a.name != "main", &a.name).cmp(&(b.name != "main", &b.name)));
}

/// Every box of this home, `main` first, then by name.
///
/// An org can hold thousands of sandboxes (production: 13,621 on one org,
/// 68 pages and 39 s to list), so boxes are not found by listing them all:
/// every box mounts the home volume, and the home's mounts name them in one
/// call (a stopped box's mount is parked, not gone). Running sandboxes and
/// the boxes in `boxes.json` are added in case a mount went missing (a fork
/// before fix/root-fork-carries-mounts). Every id is read once, in parallel.
pub async fn list(ctx: &Ctx) -> Result<Vec<DevBox>> {
    Ok(offered(list_all(ctx).await?))
}

/// [`list`] with retired boxes (`ptxp status --all`).
pub async fn list_all(ctx: &Ctx) -> Result<Vec<DevBox>> {
    list_until(ctx, None).await
}

/// The boxes a listing, picker or default may offer: no retired one.
pub fn offered(mut boxes: Vec<DevBox>) -> Vec<DevBox> {
    boxes.retain(|b| !b.is_retired());
    boxes
}

/// How long one cached id may take to read: a deleted sandbox's GET took
/// 3.7–8.5 s to answer 404 (live 2026-10-24), and a listing waits on its
/// slowest id. One that does not answer in time is left out this once.
const CACHED_ID_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

/// [`list`], or as soon as the mounts and running boxes hold a box named
/// `want`: a new window looking for its box never waits on the cache's other
/// (stopped or stale) entries.
async fn list_until(ctx: &Ctx, want: Option<&str>) -> Result<Vec<DevBox>> {
    let cached = super::cache::all();
    let (out, gone) = list_from(ctx, want, &cached).await?;
    // Deleted since (stale cache entries): forgotten, so no listing asks again.
    for name in gone {
        super::cache::forget(&name);
    }
    // Renamed since (the web page, another computer, the machine itself):
    // this computer's pin, record and cache follow the new name.
    for (from, to) in renames(&cached, &out) {
        super::renamed::follow(&from, &to);
    }
    Ok(out)
}

/// (old name, new name) of each cached machine listed under another name.
pub fn renames(cached: &[DevBox], listed: &[DevBox]) -> Vec<(String, String)> {
    cached.iter().filter_map(|c| listed.iter().find(|b| b.id == c.id && b.name != c.name).map(|b| (c.name.clone(), b.name.clone()))).collect()
}

/// [`list_until`] over the given cache entries: the boxes, and the names of
/// cache entries whose sandbox is gone.
pub(crate) async fn list_from(ctx: &Ctx, want: Option<&str>, cache: &[DevBox]) -> Result<(Vec<DevBox>, Vec<String>)> {
    let home = spec::home_volume();
    let (mounted, running) = tokio::join!(home_sandboxes(ctx, &home), sandboxes(ctx, Some("running"), 10));
    let mut found: std::collections::BTreeMap<String, DevBox> = std::collections::BTreeMap::new();
    for b in running?.iter().filter_map(DevBox::from_sandbox) {
        found.insert(b.id.clone(), b);
    }
    let mut ids: Vec<String> = match mounted {
        Ok(ids) => ids,
        // No home volume yet: no boxes of it either.
        Err(e) if e.is_not_found() => Vec::new(),
        // Volumes unavailable: the slow way, newest first.
        Err(_) => {
            for b in sandboxes(ctx, None, 20).await?.iter().filter_map(DevBox::from_sandbox) {
                found.insert(b.id.clone(), b);
            }
            Vec::new()
        }
    };
    // The named box is running: nothing else is needed.
    let hit = want.filter(|w| !w.is_empty()).is_some_and(|w| found.values().any(|b| (b.name == w || b.id == w || b.sandbox_name == w) && b.home.as_deref().is_none_or(|h| h == home)));
    let cached: &[DevBox] = if hit { &[] } else { cache };
    if hit {
        ids.clear();
    }
    ids.extend(cached.iter().map(|b| b.id.clone()));
    let mut gone = Vec::new();
    ids.retain(|id| !found.contains_key(id));
    ids.sort();
    ids.dedup();
    let fetched: Vec<(String, Result<Value>)> = futures_util::stream::iter(ids)
        .map(|id| async move {
            let r = match seg(&id) {
                Ok(s) => ctx.client.get(format!("/v1/sandboxes/{s}")).timeout(CACHED_ID_TIMEOUT).send::<Value>().await,
                Err(e) => Err(e),
            };
            (id, r)
        })
        .buffer_unordered(16)
        .collect()
        .await;
    for (id, r) in fetched {
        match r {
            Ok(v) => {
                if let Some(b) = DevBox::from_sandbox(&v) {
                    found.insert(b.id.clone(), b);
                }
            }
            // Deleted since (a stale cache entry): not a box, and forgotten
            // so the next listing does not ask again.
            Err(e) if e.is_not_found() => gone.extend(cached.iter().filter(|c| c.id == id).map(|c| c.name.clone())),
            Err(e) if e.status() == Some(403) || matches!(e, super::ApiError::Timeout(_)) => {}
            Err(e) => return Err(e),
        }
    }
    let mut out: Vec<DevBox> = found.into_values().filter(|b| b.home.as_deref().is_none_or(|h| h == home)).collect();
    sort(&mut out);
    Ok((out, gone))
}

/// Sandbox ids with a live (or parked) mount of `home` at /home/dev.
async fn home_sandboxes(ctx: &Ctx, home: &str) -> Result<Vec<String>> {
    let v: Value = ctx.client.get(format!("/v1/volumes/{}/mounts", volumes::volume_segment(home)?)).send().await?;
    Ok(rows(&v)
        .iter()
        .filter(|m| m.get("mount_path").and_then(|p| p.as_str()) == Some(spec::HOME_MOUNT))
        .filter_map(|m| m.get("sandbox_id").and_then(|s| s.as_str()).map(String::from))
        .collect())
}

/// Sandbox rows, newest first, `pages` of 200 at most. A bare page each:
/// `paginated=true` costs a count of the whole org per page (5.6 s vs 0.7 s).
async fn sandboxes(ctx: &Ctx, state: Option<&str>, pages: usize) -> Result<Vec<Value>> {
    const PAGE: usize = 200;
    let mut out = Vec::new();
    for page in 0..pages {
        let v: Value = ctx.client.get("/v1/sandboxes").query("limit", PAGE).query("offset", page * PAGE).query_opt("state", state).send().await?;
        let rs = rows(&v);
        out.extend(rs.iter().cloned());
        if rs.len() < PAGE {
            break;
        }
    }
    Ok(out)
}

/// The machine `name` names in `boxes` (machine name, sandbox id or
/// sandbox name). No name: `--box`, else `$PT_BOX`, else the primary
/// ([`super::primary::choose`] with this computer's pin and record).
pub fn pick<'a>(boxes: &'a [DevBox], name: Option<&str>) -> Option<&'a DevBox> {
    let named = name.filter(|n| !n.is_empty()).map(String::from).or_else(spec::target).or_else(|| std::env::var("PT_BOX").ok().filter(|s| !s.is_empty()));
    match named {
        Some(n) => boxes.iter().find(|b| b.name == n).or_else(|| boxes.iter().find(|b| b.id == n || b.sandbox_name == n)),
        None => super::primary::choose(boxes, super::primary::pinned().as_deref(), super::primary::recorded().as_deref()),
    }
}

/// Nothing names a machine: the primary is chosen (and recorded).
fn unnamed(name: Option<&str>) -> bool {
    name.is_none_or(|n| n.is_empty()) && spec::target().is_none() && std::env::var("PT_BOX").ok().filter(|s| !s.is_empty()).is_none()
}

/// `name` (machine name, sandbox id or sandbox name), or the one [`pick`]
/// chooses; the primary, when chosen, is recorded for the next window.
pub async fn find(ctx: &Ctx, name: Option<&str>) -> Result<Option<DevBox>> {
    let want = name.filter(|n| !n.is_empty()).map(String::from).or_else(spec::target);
    let boxes = list_until(ctx, want.as_deref()).await?;
    if unnamed(name) {
        let found = super::primary::resolve(&boxes).cloned();
        if let Some(b) = &found {
            super::cache::remember(b);
        }
        return Ok(found);
    }
    // A retired machine is found only by its own name.
    let found = pick(&boxes, want.as_deref()).cloned();
    if let Some(b) = &found {
        super::cache::remember(b);
    }
    Ok(found)
}

/// [`find`], or a [`super::CliError`]: "no box named X" / "you have no box yet", hint `ptxp`.
pub async fn must(ctx: &Ctx, name: Option<&str>) -> anyhow::Result<DevBox> {
    match find(ctx, name).await? {
        Some(b) => Ok(b),
        None => Err(match name.filter(|n| !n.is_empty()) {
            Some(n) => CliError::new(format!("no machine named {n}")).hint("ptxp status -v   (lists your machines)"),
            None => match spec::target() {
                Some(n) => CliError::new(format!("no machine named {n}")).hint("ptxp status -v   (lists your machines)"),
                None => CliError::new("your computer on Platinum is not set up yet").hint("ptxp   (sets it up)"),
            },
        }
        .into()),
    }
}

pub async fn get(ctx: &Ctx, id: &str) -> Result<DevBox> {
    let v: Value = ctx.client.get(format!("/v1/sandboxes/{}", seg(id)?)).send().await?;
    DevBox::parse(&v).ok_or_else(|| super::ApiError::Decode(format!("GET /v1/sandboxes/{id}"), "no id".into()))
}

/// A sandbox id as one path segment.
pub(crate) fn seg(id: &str) -> Result<&str> {
    if id.is_empty() || !id.bytes().all(|c| c.is_ascii_alphanumeric() || b"_-.".contains(&c)) {
        return Err(super::ApiError::Invalid(format!("not a sandbox id: {id:?}")));
    }
    Ok(id)
}

/// The create body (exported for tests and `ptxp bench`).
/// The region boxes go to when nothing chose one: the home volume's (a box
/// is placed where the home it mounts lives; volumes are regional), else the
/// one region this org may use; None when only the API can tell (it places
/// a new home where this computer reaches it).
pub async fn nearest_region(ctx: &Ctx) -> Option<String> {
    if let Ok(v) = volumes::Volume::get(&ctx.client, &spec::home_volume()).await {
        if let Some(r) = v.data.region.clone().filter(|r| !r.is_empty()) {
            return Some(r);
        }
    }
    let v: Value = ctx.client.get("/v1/regions").timeout(std::time::Duration::from_secs(4)).send().await.ok()?;
    let rows = v.as_array().or_else(|| v.get("regions").and_then(|r| r.as_array()))?;
    let names: Vec<String> = rows.iter().filter_map(|r| r.get("region").or_else(|| r.get("key")).and_then(|x| x.as_str()).map(String::from)).collect();
    (names.len() == 1).then(|| names.into_iter().next()).flatten()
}

/// The org's largest box: `/v1/billing/tier` limits (owner/admin), else the
/// plan caps every member may read (`/v1/auth/orgs/quota` `perSandbox`);
/// None when neither answers in time. Never an error: onboarding goes on
/// with its own default. `disk_gb` is the cap (callers clamp to it).
pub async fn box_cap(ctx: &Ctx) -> Option<Size> {
    let t = std::time::Duration::from_secs(4);
    let tier = ctx.client.get("/v1/billing/tier").timeout(t).no_retry().send::<Value>();
    let quota = ctx.client.get("/v1/auth/orgs/quota").timeout(t).no_retry().send::<Value>();
    let (tier, quota) = tokio::join!(tier, quota);
    tier.ok().as_ref().and_then(super::billing::cap_from_tier).or_else(|| quota.ok().as_ref().and_then(super::billing::cap_from_quota))
}

/// The [`DevBox`] fields a [`Kind`] sets.
pub fn kind_fields(kind: &Kind) -> (Option<String>, Option<String>) {
    match kind {
        Kind::Line => (None, None),
        Kind::Extra => (Some(spec::ROLE_EXTRA.into()), None),
        Kind::Replaces(id) => (None, Some(id.clone())),
    }
}

/// What a new machine is to the primary rule (docs/internal/ptxp-v2.md
/// §11, [`super::primary`]): written into its metadata at create, since the
/// API cannot change metadata later.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Kind {
    /// The primary line: the first machine, or one made for itself (`up`).
    #[default]
    Line,
    /// Asked for (`ptxp new`, `fork`, `scale`, the autopilot): `pt.role=extra`.
    Extra,
    /// Takes over this sandbox id's work (a rescue, `fork --replace`): `pt.supersedes`.
    Replaces(String),
}

impl Kind {
    /// What `b` was made as: a machine booted again under its own name
    /// (`ptxp save`) stays what it was.
    pub fn of(b: &DevBox) -> Kind {
        match (b.role.as_deref(), &b.supersedes) {
            (Some(r), _) if r == spec::ROLE_EXTRA => Kind::Extra,
            (_, Some(id)) => Kind::Replaces(id.clone()),
            _ => Kind::Line,
        }
    }

    /// Its metadata keys, added to `md`.
    pub fn add_to(&self, md: &mut Value) {
        match self {
            Kind::Line => {}
            Kind::Extra => md[spec::META_ROLE] = Value::from(spec::ROLE_EXTRA),
            Kind::Replaces(id) => md[spec::META_SUPERSEDES] = Value::from(id.as_str()),
        }
    }
}

/// The idle window before a machine sleeps (R28 "Pay for use"), by its
/// role, not its name: 30 min for an extra machine; 0 (never) for the
/// primary line and a rescue that takes it over. Founder, 2026-12-12: "why
/// does the machine ever shut down just keep it on 24/7" (CONTEXT.md
/// "Idle"): the primary runs until `ptxp stop`. Spend caps still stop it.
pub fn auto_stop_minutes(kind: &Kind) -> u32 {
    if *kind == Kind::Extra {
        30
    } else {
        0
    }
}

/// `b` is the user's primary machine made before the primary stayed on
/// (CONTEXT.md "Idle", 2026-12-12): not an extra by role or by name, and
/// the API reports an idle timer that would still stop it. `all` is the
/// listing it came from (a machine made before roles is an extra by name).
pub fn wants_always_on(b: &DevBox, all: &[DevBox]) -> bool {
    Kind::of(b) != Kind::Extra && !super::primary::is_extra(b, all) && b.auto_stop_minutes.is_some_and(|m| m != 0)
}

/// Turns `b`'s idle timer off (`PATCH /v1/sandboxes/:id {auto_stop_minutes: 0}`),
/// once, for every user, with nothing to do on their side. Ok(true) when the
/// API now reports 0. An API without the field is never an error the user
/// sees: a 4xx, or a 200 that ignored the field, is Ok(false) and the next
/// prepare asks again. Network trouble and 5xx are errors, for the log.
pub async fn keep_on(ctx: &Ctx, b: &DevBox) -> Result<bool> {
    let r: Result<Value> = ctx
        .client
        .for_origin(b.api_url.as_deref())
        .patch(format!("/v1/sandboxes/{}", seg(&b.id)?))
        .json(&serde_json::json!({ "auto_stop_minutes": 0 }))
        .timeout(Duration::from_secs(20))
        .no_retry()
        .send()
        .await;
    match r {
        Ok(v) => Ok(DevBox::parse(&v).and_then(|nb| nb.auto_stop_minutes) == Some(0)),
        Err(e) if e.status().is_some_and(|s| (400..500).contains(&s)) => Ok(false),
        Err(e) => Err(e),
    }
}

pub fn create_body(name: &str, size: Size, home: &str, region: Option<&str>, kind: &Kind) -> Value {
    let mut body = serde_json::json!({
        "template": spec::TEMPLATE,
        "name": spec::sandbox_name(name),
        "cpu": size.cpu,
        "ram_mb": size.ram_mb,
        "disk_gb": size.disk_gb,
        "root_volume": true,
        "volumes": { spec::HOME_MOUNT: sandbox::node_mount_spec(home) },
        "metadata": { spec::META_KIND: spec::KIND_BOX, spec::META_BOX: name, spec::META_HOME: home },
        // No env vars: a root-volume box with env fails to boot on hosts before
        // fix/root-volume-boot-env ("inject boot environment … not a regular
        // file"). The name reaches its shells through /etc/pt-experience/box.
        // The primary never sleeps by itself (it runs until `ptxp stop`); an
        // extra machine sleeps when left (stop = a final commit of its root
        // volume). Neither is ever archived or deleted for it.
        "auto_stop_minutes": auto_stop_minutes(kind),
        "auto_archive_days": 0,
        "auto_delete_days": 0,
    });
    kind.add_to(&mut body["metadata"]);
    if let Some(r) = region.filter(|r| !r.is_empty()) {
        body["region"] = Value::from(r);
    }
    body
}

/// A new box: template `pt-experience`, `root_volume: true`, the home at
/// `/home/dev` with `share: "node"`, the three metadata keys, no auto-stop
/// for the primary and 30 min for extra boxes ([`auto_stop_minutes`]),
/// never archived or deleted. No env (Known issues).
pub async fn create(ctx: &Ctx, name: &str, size: Size) -> anyhow::Result<DevBox> {
    create_as(ctx, name, size, &Kind::Line).await
}

/// [`create`] as `kind` ([`Kind`]).
pub async fn create_as(ctx: &Ctx, name: &str, size: Size, kind: &Kind) -> anyhow::Result<DevBox> {
    create_within(ctx, name, size, kind, CREATE_REFUSED_BUDGET).await
}

/// How long a create waits out capacity and in-flight refusals (429/503).
const CREATE_REFUSED_BUDGET: Duration = Duration::from_secs(120);
/// How long a create of a box with a smaller one to fall back to waits for
/// room before it asks for that smaller box.
const CAPACITY_TRY: Duration = Duration::from_secs(20);

/// The API refused a create because no host has room for its size right now
/// (`503 capacity`; an API from before the code: `503 "no capacity…"`). Not
/// the org's in-flight cap (429), which a smaller box would not help.
pub fn is_capacity_refusal(e: &anyhow::Error) -> bool {
    e.chain().filter_map(|c| c.downcast_ref::<super::ApiError>()).any(|a| {
        a.status() == Some(503)
            && match a.code() {
                Some(c) => c == "capacity",
                None => matches!(a, super::ApiError::Http { message, .. } if message.contains("no capacity")),
            }
    })
}

/// The sizes a create of `size` tries, in order: `size`, then each of
/// [`spec::CAPACITY_FALLBACK`] that is smaller in CPU or RAM, its disk never
/// past `size`'s (a disk grows by itself; it never needs to start bigger).
pub fn capacity_ladder(size: Size) -> Vec<Size> {
    let mut out = vec![size];
    for f in spec::CAPACITY_FALLBACK {
        let last = *out.last().unwrap();
        if f.cpu < last.cpu || f.ram_mb < last.ram_mb {
            out.push(Size { cpu: f.cpu.min(last.cpu), ram_mb: f.ram_mb.min(last.ram_mb), disk_gb: f.disk_gb.min(size.disk_gb) });
        }
    }
    out
}

/// [`create_as`], and when no host has room for `size` right now, a
/// smaller box ([`capacity_ladder`]) instead of a failure two minutes later:
/// each size but the last waits [`CAPACITY_TRY`] for room. `smaller` hears
/// each smaller size before it is asked for. A box made smaller can grow
/// later (`ptxp resize`).
pub async fn create_fitting(ctx: &Ctx, name: &str, size: Size, kind: &Kind, smaller: impl Fn(Size)) -> anyhow::Result<DevBox> {
    let ladder = capacity_ladder(size);
    let mut last_err = None;
    for (i, s) in ladder.iter().enumerate() {
        let final_try = i + 1 == ladder.len();
        if i > 0 {
            smaller(*s);
        }
        match create_within(ctx, name, *s, kind, if final_try { CREATE_REFUSED_BUDGET } else { CAPACITY_TRY }).await {
            Err(e) if !final_try && is_capacity_refusal(&e) => last_err = Some(e),
            r => return r,
        }
    }
    Err(last_err.unwrap_or_else(|| anyhow::anyhow!("no size to create")))
}

async fn create_within(ctx: &Ctx, name: &str, size: Size, kind: &Kind, refused: Duration) -> anyhow::Result<DevBox> {
    let mut span = Span::start("box.create");
    span.attr("cpu", size.cpu).attr("ram_mb", size.ram_mb).attr("disk_gb", size.disk_gb);
    let r = async {
        let home = spec::home_volume();
        let mut body = create_body(name, size, &home, ctx.region(), kind);
        // v2 (PTXP_LAYOUT=v2): a work volume of its own and a scratch disk,
        // never the shared workspace.
        let work = if spec::layout_v2() {
            let v = volumes::Volume::open_block(&ctx.client, &spec::new_work_volume_name()).await?;
            with_layout_v2(&mut body, v.name());
            span.attr("layout", "v2");
            Work::Local { reason: WorkLocal::Disabled }
        } else {
            work_for_create(ctx).await
        };
        with_work(&mut body, &work);
        let v: Value = ctx
            .client
            .post("/v1/sandboxes")
            .json(&body)
            .query("wait_for_state", "running")
            .query("wait_timeout_ms", BOOT_TIMEOUT.as_millis())
            .timeout(BOOT_TIMEOUT + Duration::from_secs(30))
            // Capacity and the org's in-flight cap answer 429/503: nothing was made.
            .retry_refused(refused)
            .send()
            .await?;
        span.phase("accept");
        let mut b = DevBox::parse(&v).ok_or_else(|| anyhow::anyhow!("the API answered a create without an id"))?;
        // The create answer has no size or metadata: they are what was asked.
        if b.cpu == 0 {
            (b.cpu, b.ram_mb, b.disk_gb) = (size.cpu, size.ram_mb, size.disk_gb);
        }
        b.name = name.to_string();
        b.home = Some(home);
        (b.role, b.supersedes) = kind_fields(kind);
        span.on_box(&b.name, &b.id, b.region.as_deref());
        let b = if b.is_running() { b } else { wait_running(ctx, &b.id, BOOT_TIMEOUT).await? };
        span.phase("running");
        if work.volume().is_some() {
            let w = settle_work(ctx, &b).await;
            span.attr("work", if w == WorkMount::Node { "shared" } else { "fell_back" });
        }
        super::cache::remember(&b);
        Ok(b)
    }
    .await;
    ctx.client.record(span.end_with(&r));
    r
}

/// How many looks in a row a wait may miss (a 502, a reset, a timeout)
/// before it gives up: a blip of the API never ends a wait of minutes.
pub const POLL_MISSES: u32 = 6;

/// One look in a loop that waits on a box: Some(box), or None when the
/// look failed in a way worth looking again (counted in `misses`; the
/// [`POLL_MISSES`]-th in a row, or a failure that is not transient, is the
/// error). A good look resets the count.
pub async fn poll_get(ctx: &Ctx, id: &str, misses: &mut u32) -> anyhow::Result<Option<DevBox>> {
    match get(ctx, id).await {
        Ok(b) => {
            *misses = 0;
            Ok(Some(b))
        }
        Err(e) => {
            *misses += 1;
            if e.is_transient() && *misses < POLL_MISSES {
                Ok(None)
            } else {
                Err(e.into())
            }
        }
    }
}

/// Until running (the first look at once, then 250 ms rising to 1 s); a
/// dead state fails with its error.
pub async fn wait_running(ctx: &Ctx, id: &str, timeout: Duration) -> anyhow::Result<DevBox> {
    let t0 = Instant::now();
    let mut every = Duration::from_millis(250);
    let mut misses = 0;
    loop {
        let Some(b) = poll_get(ctx, id, &mut misses).await? else {
            if t0.elapsed() > timeout {
                return Err(CliError::new(format!(
                    "Platinum stopped answering while box {id} started"
                ))
                .hint("ptxp status")
                .into());
            }
            tokio::time::sleep(super::error::backoff(misses).max(every)).await;
            continue;
        };
        match &b.state {
            BoxState::Running => return Ok(b),
            st if st.is_dead() || *st == BoxState::FailedStart => {
                let why = b.error.as_deref().map(|e| format!(": {e}")).unwrap_or_default();
                return Err(CliError::new(format!("box {} is {}{why}", b.name, b.state)).hint(format!("ptxp doctor {}", b.name)).into());
            }
            _ => {}
        }
        if t0.elapsed() > timeout {
            return Err(CliError::new(format!("box {} is still {} after {}s", b.name, b.state, timeout.as_secs())).hint(format!("ptxp status   (then ptxp up {})", b.name)).into());
        }
        tokio::time::sleep(every).await;
        every = (every * 3 / 2).min(Duration::from_secs(1));
    }
}

/// How long a start refused because the root disk is still being saved
/// (`root_volume_flushing`, `root_volume_busy`) is asked again.
const ROOT_BUSY_WAIT: Duration = Duration::from_secs(90);

fn is_root_busy(e: &super::ApiError) -> bool {
    e.status() == Some(409) && matches!(e.code(), Some("root_volume_flushing") | Some("root_volume_busy"))
}

/// A start the API refused because of the box's root disk, as the person
/// reads it: the server's message verbatim and what to do. None for any
/// other failure.
///
/// - `root_volume_unsaved`: the last session's changes could not be saved;
///   they are kept on the host, and a fork from the last save works now.
/// - `root_volume_flushing` / `root_volume_busy`: the last session is still
///   being saved; trying again in a minute starts it.
pub fn start_refusal(e: &super::ApiError, name: &str) -> Option<CliError> {
    if e.status() != Some(409) {
        return None;
    }
    let msg = e.human();
    match e.code()? {
        "root_volume_unsaved" => Some(CliError::new(msg).hint(format!(
            "your box's last changes are kept on its host; see `ptxp status`; to keep working now, fork from the last save: `ptxp fork {name} <new>`"
        ))),
        "root_volume_flushing" | "root_volume_busy" => {
            Some(CliError::new(msg).hint(format!("its disk is still being saved from the last session; try again in a minute: `ptxp up {name}`")))
        }
        _ => None,
    }
}

/// How long the API holds a start or resume until the box runs (its cap).
const WAKE_WAIT_MS: u64 = 60_000;

/// How long a wake waits out a box that is stopping, archiving (its root
/// disk going to object storage takes minutes) or migrating before it starts it.
const SETTLE_WAIT: Duration = Duration::from_secs(600);

/// Running: resumed when paused, started when stopped, archived or failed-start.
/// A box still stopping, archiving or migrating is waited out first, then started.
pub async fn wake(ctx: &Ctx, b: DevBox) -> anyhow::Result<DevBox> {
    if b.is_running() {
        return Ok(b);
    }
    let mut span = Span::start("box.start");
    span.on_box(&b.name, &b.id, b.region.as_deref()).attr("from", b.state.as_str());
    let r = async {
        let c = ctx.client.for_origin(b.api_url.as_deref());
        let mut cur = b.clone();
        let path = |id: &str, verb: &str| format!("/v1/sandboxes/{id}/{verb}");
        // The API holds the answer until the box runs (and lets a stop that
        // is still settling finish first): no client-side polling.
        let post = |id: String, verb: &'static str| {
            c.post(path(&id, verb))
                .json(&serde_json::json!({}))
                .query("wait_for_state", "running")
                .query("wait_timeout_ms", WAKE_WAIT_MS)
                .retry_refused(Duration::from_secs(120))
                .timeout(Duration::from_millis(WAKE_WAIT_MS) + Duration::from_secs(30))
                .send::<Value>()
        };
        // Falling asleep (stopping, archiving) or migrating is started too:
        // the API settles it first, or refuses `in_progress` and it is waited
        // out below. Starting/unarchiving is already on its way: no POST.
        let verb = |st: &BoxState| match st {
            BoxState::Paused => Some("resume"),
            st if st.is_falling_asleep() || *st == BoxState::Migrating => Some("start"),
            st if st.is_startable() => Some("start"),
            _ => None,
        };
        // The root disk's last session is still being saved (flushing/busy):
        // asked again for up to ROOT_BUSY_WAIT, then refused with the reason.
        let post_settled = |id: String, verb: &'static str| async move {
            let t0 = Instant::now();
            let mut every = Duration::from_secs(2);
            loop {
                match post(id.clone(), verb).await {
                    Err(e) if is_root_busy(&e) && t0.elapsed() < ROOT_BUSY_WAIT => {
                        tokio::time::sleep(every).await;
                        every = (every * 3 / 2).min(Duration::from_secs(10));
                    }
                    r => return r,
                }
            }
        };
        let answer = match verb(&cur.state) {
            Some(v) => match post_settled(cur.id.clone(), v).await {
                Ok(a) => Some(a),
                // Refused while it settles (`in_progress`: stopping, archiving,
                // migrating): wait it out here, then once more.
                Err(e) if e.status() == Some(409) && start_refusal(&e, &b.name).is_none() => {
                    let t0 = Instant::now();
                    let mut every = Duration::from_millis(250);
                    let settling = |st: &BoxState| st.is_falling_asleep() || *st == BoxState::Migrating;
                    loop {
                        cur = get(ctx, &cur.id).await?;
                        if !settling(&cur.state) || t0.elapsed() > SETTLE_WAIT {
                            break;
                        }
                        tokio::time::sleep(every).await;
                        every = (every * 3 / 2).min(Duration::from_secs(2));
                    }
                    if settling(&cur.state) {
                        return Err(CliError::new(format!("box {} is still {} after {}s", b.name, cur.state, SETTLE_WAIT.as_secs()))
                            .hint(format!("ptxp status   (then ptxp up {})", b.name))
                            .into());
                    }
                    match verb(&cur.state) {
                        Some(v) => match post_settled(cur.id.clone(), v).await {
                            Ok(a) => Some(a),
                            Err(e) => return Err(start_refusal(&e, &b.name).map(anyhow::Error::from).unwrap_or_else(|| e.into())),
                        },
                        _ => None,
                    }
                }
                Err(e) => return Err(start_refusal(&e, &b.name).map(anyhow::Error::from).unwrap_or_else(|| e.into())),
            },
            None => None,
        };
        span.phase("accept");
        // A 202 `wait_timed_out` (or an API that did not wait) is the only case that polls.
        let running = answer.as_ref().and_then(|a| a.get("state")).and_then(|s| s.as_str()) == Some("running");
        let b = if running { get(ctx, &cur.id).await.map_err(anyhow::Error::from)? } else { wait_running(ctx, &cur.id, BOOT_TIMEOUT).await? };
        let b = if b.is_running() { b } else { wait_running(ctx, &cur.id, BOOT_TIMEOUT).await? };
        span.phase("running");
        super::cache::remember(&b);
        Ok(b)
    }
    .await;
    ctx.client.record(span.end_with(&r));
    r
}

pub async fn stop(ctx: &Ctx, b: &DevBox) -> Result<()> {
    let mut span = Span::start("box.stop");
    span.on_box(&b.name, &b.id, b.region.as_deref());
    let r = ctx
        .client
        .for_origin(b.api_url.as_deref())
        .post(format!("/v1/sandboxes/{}/stop", seg(&b.id)?))
        .json(&serde_json::json!({}))
        .query("wait_for_state", "stopped")
        .timeout(Duration::from_secs(150))
        .send_unit()
        .await;
    let r = match r {
        // Already stopped is the goal.
        Err(e) if e.status() == Some(409) && matches!(e.code(), Some("sandbox_not_running") | Some("invalid_state")) => Ok(()),
        r => r,
    };
    ctx.client.record(span.end_with(&r.as_ref().map(|_| ()).map_err(|e| anyhow::anyhow!("{e}"))));
    r
}

/// Asks for a restart (`POST /v1/sandboxes/:id/restart`): one that works when
/// the box does not answer. Answers at once; the box's `health.restart`
/// follows it. None from an API without the route (the caller stops and
/// starts it itself).
pub async fn restart(ctx: &Ctx, b: &DevBox, elsewhere: bool) -> Result<Option<Restart>> {
    let r = ctx
        .client
        .for_origin(b.api_url.as_deref())
        .post(format!("/v1/sandboxes/{}/restart", seg(&b.id)?))
        .json(&serde_json::json!({ "move": elsewhere }))
        .timeout(Duration::from_secs(30))
        .send::<Value>()
        .await;
    match r {
        Ok(v) => Ok(v.get("restart").and_then(|x| serde_json::from_value::<Restart>(x.clone()).ok())),
        Err(e) if matches!(e.status(), Some(404) | Some(405)) && e.code() != Some("sandbox_not_found") => Ok(None),
        Err(e) => Err(e),
    }
}

/// Renames a box (`PATCH /v1/sandboxes/:id {name: box-<to>}`): the handle
/// changes, its volumes (named by id) and processes do not. `409 name_taken`
/// is a [`CliError`] naming the holder. The cache follows.
pub async fn rename(ctx: &Ctx, b: &DevBox, to: &str) -> anyhow::Result<DevBox> {
    let mut span = Span::start("box.rename");
    span.on_box(&b.name, &b.id, b.region.as_deref());
    let r: Result<Value> = ctx.client.patch(format!("/v1/sandboxes/{}", seg(&b.id)?)).json(&serde_json::json!({ "name": spec::sandbox_name(to) })).send().await;
    ctx.client.record(span.end(r.is_ok(), r.as_ref().err().and_then(|e| e.code())));
    let v = match r {
        Ok(v) => v,
        Err(e) if e.status() == Some(409) => return Err(CliError::new(format!("a box (or sandbox) named {to} already exists")).hint("ptxp status --all").code(2).into()),
        Err(e) => return Err(e.into()),
    };
    let mut out = DevBox::parse(&v).unwrap_or_else(|| b.clone());
    out.name = to.to_string();
    out.sandbox_name = spec::sandbox_name(to);
    // A PATCH answer may lack fields a listing has (api_url): keep ours.
    if out.api_url.is_none() {
        out.api_url = b.api_url.clone();
    }
    if out.home.is_none() {
        out.home = b.home.clone();
    }
    super::cache::forget(&b.name);
    super::cache::remember(&out);
    Ok(out)
}

/// A gone box is not an error.
pub async fn delete(ctx: &Ctx, b: &DevBox) -> Result<()> {
    let mut span = Span::start("box.delete");
    span.on_box(&b.name, &b.id, b.region.as_deref());
    let r = match ctx.client.for_origin(b.api_url.as_deref()).delete(format!("/v1/sandboxes/{}", seg(&b.id)?)).timeout(Duration::from_secs(90)).send_unit().await {
        Err(e) if e.is_not_found() => Ok(()),
        r => r,
    };
    super::cache::forget(&b.name);
    ctx.client.record(span.end(r.is_ok(), r.as_ref().err().and_then(|e| e.code())));
    r
}

/// Fork `from` into `name` with the box metadata, renamed to `box-<name>`
/// when the API kept the old name, and the home re-attached when the fork
/// came back without it (until fix/root-fork-carries-mounts ships). The
/// caller runs box setup.
pub async fn fork(ctx: &Ctx, from: &DevBox, name: &str) -> anyhow::Result<DevBox> {
    let mut span = Span::start("box.fork");
    span.attr("from", from.id.as_str());
    let r = async {
        let home = from.home_volume();
        let want = spec::sandbox_name(name);
        let v: Value = ctx
            .client
            .for_origin(from.api_url.as_deref())
            .post(format!("/v1/sandboxes/{}/fork", seg(&from.id)?))
            .json(&serde_json::json!({
                "name": want,
                "metadata": { spec::META_KIND: spec::KIND_BOX, spec::META_BOX: name, spec::META_HOME: home },
            }))
            .query("wait_for_state", "running")
            .timeout(BOOT_TIMEOUT + Duration::from_secs(30))
            .retry_refused(Duration::from_secs(120))
            .send()
            .await?;
        span.phase("accept");
        let id = v.get("id").and_then(|x| x.as_str()).ok_or_else(|| anyhow::anyhow!("the API answered a fork without an id"))?.to_string();
        span.on_box(name, &id, from.region.as_deref());
        let mut b = wait_running(ctx, &id, BOOT_TIMEOUT).await?;
        span.phase("running");
        let c = ctx.client.for_origin(b.api_url.as_deref());
        if b.sandbox_name != want {
            // A root-volume fork used to keep the source's name. (PATCH takes
            // only the name; without metadata the box is named from it.)
            let _ = c.patch(format!("/v1/sandboxes/{}", b.id)).json(&serde_json::json!({ "name": want })).send_unit().await;
        }
        let mounts = sandbox::mounts(ctx, &b).await.unwrap_or_default();
        if !mounts.iter().any(|m| m.mount_path == spec::HOME_MOUNT) {
            sandbox::attach_mount(ctx, &b, &sandbox::MountReq::node(home.clone(), spec::HOME_MOUNT)).await?;
            span.attr("home_reattached", true);
        }
        span.phase("fixup");
        b = get(ctx, &b.id).await?;
        if b.name != name {
            b.name = name.to_string();
        }
        super::cache::remember(&b);
        Ok(b)
    }
    .await;
    ctx.client.record(span.end_with(&r));
    r
}

/// How a live resize of a running box went (`POST /resize` while it runs).
#[derive(Clone, Debug, PartialEq)]
pub enum LiveResize {
    /// Changed in place: nothing restarted. `partial` when the box kept more
    /// memory than asked (the guest was using it: `in_use_mb`).
    Done { cpu: u32, ram_mb: u32, partial: bool, in_use_mb: Option<u32> },
    /// The platform cannot do this one live (its reason): it needs a restart.
    NeedsRestart(String),
}

/// How long a live resize may take before we stop waiting for it to settle:
/// a large memory shrink empties the guest 128 MiB at a time.
const LIVE_SETTLE: Duration = Duration::from_secs(240);

/// Resize a running box in place. Never stops or restarts it: what the
/// platform cannot do live comes back as [`LiveResize::NeedsRestart`].
pub async fn resize_live(ctx: &Ctx, b: &DevBox, cpu: Option<u32>, ram_mb: Option<u32>) -> anyhow::Result<LiveResize> {
    let mut span = Span::start("box.resize_live");
    span.on_box(&b.name, &b.id, b.region.as_deref());
    let r = async {
        let mut body = serde_json::Map::new();
        if let Some(c) = cpu {
            body.insert("cpu".into(), Value::from(c));
        }
        if let Some(r) = ram_mb {
            body.insert("ram_mb".into(), Value::from(r));
        }
        let c = ctx.client.for_origin(b.api_url.as_deref());
        let path = format!("/v1/sandboxes/{}/resize", seg(&b.id)?);
        let v: Value = match c.post(&path).json(&body).timeout(Duration::from_secs(75)).send().await {
            Ok(v) => v,
            // 409 sandbox_not_resizable: the platform's reason it needs a restart.
            Err(e) if e.status() == Some(409) && e.code() == Some("sandbox_not_resizable") => {
                let why = e
                    .body()
                    .and_then(|b| b.pointer("/live_resize/reason").or_else(|| b.get("message")).or_else(|| b.get("error")))
                    .and_then(|x| x.as_str())
                    .unwrap_or("this machine cannot change CPU or RAM while it runs")
                    .to_string();
                return Ok(LiveResize::NeedsRestart(why));
            }
            Err(e) => return Err(e.into()),
        };
        if v.get("code").and_then(|x| x.as_str()) == Some("live_resize_pending") {
            // Still settling on the host (a big memory shrink): wait for the
            // claim to close, then report what the box has.
            span.phase("pending");
            let t0 = Instant::now();
            loop {
                tokio::time::sleep(Duration::from_secs(3)).await;
                let nb = get(ctx, &b.id).await?;
                if nb.live.as_ref().is_some_and(|l| l.in_flight.is_none()) || t0.elapsed() > LIVE_SETTLE {
                    let want = (cpu.unwrap_or(b.cpu), ram_mb.unwrap_or(b.ram_mb));
                    return Ok(LiveResize::Done { cpu: nb.cpu, ram_mb: nb.ram_mb, partial: (nb.cpu, nb.ram_mb) != want, in_use_mb: None });
                }
            }
        }
        span.attr("live", true).phase("resize");
        Ok(LiveResize::Done {
            cpu: n(&v, &["cpu"]),
            ram_mb: n(&v, &["ram_mb"]),
            partial: v.get("partial").and_then(|x| x.as_bool()).unwrap_or(false),
            in_use_mb: v.pointer("/live/in_use_mb").and_then(|x| x.as_u64()).map(|x| x as u32),
        })
    }
    .await;
    ctx.client.record(span.end_with(&r));
    r
}

/// Stop (when running), resize, start again (when it was running): a cold
/// boot at the new size. A stopped box takes the size at its next start.
/// The caller has said yes to the restart ([`resize_live`] first).
pub async fn resize(ctx: &Ctx, b: &DevBox, cpu: Option<u32>, ram_mb: Option<u32>) -> anyhow::Result<DevBox> {
    let mut span = Span::start("box.resize");
    span.on_box(&b.name, &b.id, b.region.as_deref());
    let r = async {
        let mut body = serde_json::Map::new();
        if let Some(c) = cpu {
            body.insert("cpu".into(), Value::from(c));
        }
        if let Some(r) = ram_mb {
            body.insert("ram_mb".into(), Value::from(r));
        }
        if body.is_empty() {
            return Ok(b.clone());
        }
        let c = ctx.client.for_origin(b.api_url.as_deref());
        let path = format!("/v1/sandboxes/{}/resize", seg(&b.id)?);
        let was_running = b.is_running();
        if was_running {
            stop(ctx, b).await?;
            span.phase("stop");
        }
        c.post(&path).json(&body).timeout(Duration::from_secs(60)).send_unit().await?;
        span.phase("resize");
        let nb = get(ctx, &b.id).await?;
        let nb = if was_running { wake(ctx, nb).await? } else { nb };
        span.phase("start");
        super::cache::remember(&nb);
        Ok(nb)
    }
    .await;
    ctx.client.record(span.end_with(&r));
    r
}

/// How a disk grow went (`POST /resize {"disk_gb"}`, apps/api diskGrow.ts).
#[derive(Clone, Debug, PartialEq)]
pub enum DiskGrow {
    /// Grown live: the filesystem is the new size now (its bytes, when the host said).
    Now(Option<u64>),
    /// Kept: the box takes the size at its next start (the platform's reason).
    NextStart(String),
    /// Asked; the host has not answered yet (it is sent again until it lands).
    Pending,
}

/// Grow a box's disk to `disk_gb`: live on a running box, at its next start
/// on a stopped one. Never stops, restarts or copies the box.
pub async fn grow_disk(ctx: &Ctx, b: &DevBox, disk_gb: u32) -> anyhow::Result<DiskGrow> {
    let mut span = Span::start("box.grow_disk");
    span.on_box(&b.name, &b.id, b.region.as_deref());
    span.attr("disk_gb", disk_gb);
    let r = async {
        let c = ctx.client.for_origin(b.api_url.as_deref());
        let path = format!("/v1/sandboxes/{}/resize", seg(&b.id)?);
        let v: Value = c.post(&path).json(&serde_json::json!({ "disk_gb": disk_gb })).timeout(Duration::from_secs(90)).send().await?;
        Ok(parse_disk_grow(&v))
    }
    .await;
    ctx.client.record(span.end_with(&r));
    r
}

fn parse_disk_grow(v: &Value) -> DiskGrow {
    match v.get("applies_at").and_then(|x| x.as_str()) {
        Some("now") => DiskGrow::Now(v.get("fs_bytes").and_then(|x| x.as_u64())),
        Some("next_start") => DiskGrow::NextStart(s(v, &["message"]).unwrap_or_else(|| "it takes the new size at its next start".into())),
        _ => DiskGrow::Pending,
    }
}

/// Set how far a box's disk grows by itself when nearly full (0 = off).
pub async fn set_disk_autogrow(ctx: &Ctx, b: &DevBox, max_gb: u32) -> anyhow::Result<()> {
    let c = ctx.client.for_origin(b.api_url.as_deref());
    let path = format!("/v1/sandboxes/{}/resize", seg(&b.id)?);
    c.post(&path).json(&serde_json::json!({ "disk_autogrow_max_gb": max_gb })).send_unit().await?;
    Ok(())
}

/// The box template, built from `spec` when missing (or `rebuild`), polled
/// every 5 s until ready (30 min cap).
pub async fn ensure_template(ctx: &Ctx, spec: &Value, rebuild: bool, sink: &dyn Sink) -> anyhow::Result<()> {
    let mut span = Span::start("template.ensure");
    let r = async {
        let list: Value = ctx.client.get("/v1/templates").query("name", spec::TEMPLATE).query("limit", 200).send().await?;
        let mine: Vec<&Value> = rows(&list).iter().filter(|t| t.get("name").and_then(|n| n.as_str()) == Some(spec::TEMPLATE)).collect();
        let state = |t: &Value| s(t, &["state", "status"]).unwrap_or_default();
        let found = mine.iter().find(|t| state(t) == "ready").or_else(|| mine.iter().find(|t| state(t) == "building")).map(|t| (*t).clone());
        if rebuild {
            // Same name: the one there goes first (the platform keeps one
            // live template per name and answers a build with it).
            for t in mine.iter().filter(|t| matches!(state(t).as_str(), "ready" | "building")) {
                let id = s(t, &["id"]).unwrap_or_default();
                if let Err(e) = ctx.client.delete(format!("/v1/templates/{id}")).send_unit().await {
                    let why = if e.code() == Some("template_in_use") { "boxes still use it" } else { "it could not be removed" };
                    return Err(CliError::new(format!("{} cannot be rebuilt in place: {why}", spec::TEMPLATE))
                        .hint("bump the image rev (spec::TEMPLATE, image/setup.sh REV) for a new template")
                        .into());
                }
            }
        }
        let mut tpl = match found {
            Some(t) if !rebuild => t,
            _ => {
                sink.status("building the box image (one time, a few minutes)");
                span.attr("built", true);
                ctx.client.post("/v1/templates/from-spec").json(spec).timeout(Duration::from_secs(120)).send::<Value>().await?
            }
        };
        let t0 = Instant::now();
        loop {
            let st = state(&tpl);
            if st == "ready" {
                return Ok(());
            }
            if st == "failed" || st == "error" {
                let why = s(&tpl, &["error", "build_error", "buildError"]).unwrap_or_else(|| "unknown error".into());
                return Err(CliError::new(format!("the box image failed to build: {why}")).hint("ptxp image --rebuild").into());
            }
            if t0.elapsed() > Duration::from_secs(30 * 60) {
                return Err(CliError::new("the box image is still building after 30 minutes").hint("ptxp image   (checks it again)").into());
            }
            sink.status(&format!("building the box image ({}, {}s)", if st.is_empty() { "queued" } else { &st }, t0.elapsed().as_secs()));
            tokio::time::sleep(Duration::from_secs(5)).await;
            let id = s(&tpl, &["id"]).ok_or_else(|| anyhow::anyhow!("the template has no id"))?;
            tpl = ctx.client.get(format!("/v1/templates/{id}")).send().await?;
        }
    }
    .await;
    ctx.client.record(span.end_with(&r));
    r
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct Home {
    pub name: String,
    /// Node share is live for this org (`/v1/volumes/limits`).
    pub node_share: bool,
}

/// Opens (or creates) the home volume. The limits are read at the same time.
pub async fn ensure_home(ctx: &Ctx) -> anyhow::Result<Home> {
    let name = spec::home_volume();
    let (vol, limits) = tokio::join!(volumes::Volume::open(&ctx.client, &name), volumes::limits(&ctx.client));
    vol?;
    Ok(Home { name, node_share: limits.ok().and_then(|l| l.node_share) == Some(true) })
}

// ── the shared /work (R27) ───────────────────────────────────────────────────

/// What a new box's `/work` is.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum Work {
    /// The workspace volume, mounted `share: "node"` at [`spec::WORK`].
    Shared { volume: String },
    /// The box's own root disk (the model before R27), and why.
    Local { reason: WorkLocal },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkLocal {
    /// `/v1/volumes/limits` says `node_share: false` (or did not answer).
    NodeShareOff,
    /// Node share is on, but no workspace volume yet (`ptxp work share` makes it).
    NotShared,
    /// `PTXP_WORK_SHARE=0`.
    Disabled,
}

impl WorkLocal {
    /// One clause for status and the box context.
    pub fn why(self) -> &'static str {
        match self {
            WorkLocal::NodeShareOff => "node share is off for your org",
            WorkLocal::NotShared => "node share is on; `ptxp work share` moves it into the shared workspace",
            WorkLocal::Disabled => "PTXP_WORK_SHARE=0",
        }
    }
}

impl Work {
    pub fn volume(&self) -> Option<&str> {
        match self {
            Work::Shared { volume } => Some(volume),
            Work::Local { .. } => None,
        }
    }
}

/// The rule, without I/O. `env` is `PTXP_WORK_SHARE`: `0`/`off` keeps
/// `/work` per box; `request` asks for the shared mount even when the limits
/// say node share is off (to see the platform's fallback; a mount that runs
/// private is detached again by [`settle_work`]). Otherwise `/work` is shared
/// exactly when node share is on and the workspace volume exists: the
/// volume's existence is the migration's mark, so a box created before
/// `ptxp work share` moved `main`'s code never mounts an empty workspace
/// over it.
pub fn decide_work(node_share: Option<bool>, volume_exists: bool, env: Option<&str>, volume: &str) -> Work {
    match env.map(str::trim) {
        Some("0" | "off" | "false" | "no") => return Work::Local { reason: WorkLocal::Disabled },
        Some("request") => return Work::Shared { volume: volume.into() },
        _ => {}
    }
    if node_share != Some(true) {
        Work::Local { reason: WorkLocal::NodeShareOff }
    } else if !volume_exists {
        Work::Local { reason: WorkLocal::NotShared }
    } else {
        Work::Shared { volume: volume.into() }
    }
}

/// [`decide_work`] for this org now: the limits and the workspace volume,
/// read at once (4 s each; an answer that does not come keeps `/work` local).
pub async fn work_for_create(ctx: &Ctx) -> Work {
    let volume = spec::work_volume();
    let env = std::env::var("PTXP_WORK_SHARE").ok();
    if matches!(env.as_deref().map(str::trim), Some("0" | "off" | "false" | "no" | "request")) {
        return decide_work(None, false, env.as_deref(), &volume);
    }
    let t = Duration::from_secs(4);
    let node_share = tokio::time::timeout(t, volumes::limits(&ctx.client)).await.ok().and_then(|r| r.ok()).and_then(|l| l.node_share);
    // The workspace volume is read only when node share is on: with it off
    // the answer is per-box /work either way, and the read was a 404 on
    // every create (the volume does not exist until `ptxp work share`).
    let exists = node_share == Some(true) && matches!(tokio::time::timeout(t, volumes::Volume::get(&ctx.client, &volume)).await, Ok(Ok(_)));
    decide_work(node_share, exists, env.as_deref(), &volume)
}

/// The v2 layout on a create body (ptxp-v2 P1): `/work` is `work_volume`,
/// mounted exclusive (one writer: this box), and a scratch disk of
/// [`spec::SCRATCH_GB`] for every rebuildable byte. The volume outlives the
/// box (never `delete_with_sandbox`): it is the user's work.
pub fn with_layout_v2(body: &mut Value, work_volume: &str) {
    if let Some(vols) = body.get_mut("volumes").and_then(|v| v.as_object_mut()) {
        vols.insert(spec::WORK.into(), serde_json::json!({ "volume": work_volume, "exclusive": true }));
    }
    body["scratch_gb"] = Value::from(spec::SCRATCH_GB);
    if let Some(md) = body.get_mut("metadata").and_then(|v| v.as_object_mut()) {
        md.insert(spec::META_LAYOUT.into(), Value::from(spec::LAYOUT_V2));
        md.insert(spec::META_WORK.into(), Value::from(work_volume));
    }
}

/// A create body with the workspace mount added when `/work` is shared.
pub fn with_work(body: &mut Value, work: &Work) {
    if let (Some(v), Some(vols)) = (work.volume(), body.get_mut("volumes").and_then(|v| v.as_object_mut())) {
        vols.insert(spec::WORK.into(), sandbox::node_mount_spec(v));
    }
}

/// What a box's `/work` mount turned out to be.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub enum WorkMount {
    /// Mounted, served node-shared.
    Node,
    /// The platform ran the `node` request private (with its reason): a
    /// private copy of a shared workspace merges at commit, the stale-mount
    /// data-loss path (Known issues), so it is detached unflushed.
    FellBack(Option<String>),
    /// No mount at `/work`: the box's own disk.
    None,
}

/// The kind of a `/work` mount, without I/O.
pub fn work_mount_kind(mounts: &[sandbox::Mount]) -> WorkMount {
    match mounts.iter().find(|m| m.mount_path == spec::WORK) {
        Some(m) if m.share_effective.as_deref() == Some("node") => WorkMount::Node,
        Some(m) => WorkMount::FellBack(m.share_fallback_reason.clone()),
        None => WorkMount::None,
    }
}

/// After a create that asked for the shared `/work`: a mount that runs
/// private is detached without committing (nothing was written yet) and
/// the box keeps its own disk. Never an error: the answer says what happened.
pub async fn settle_work(ctx: &Ctx, b: &DevBox) -> WorkMount {
    let Ok(mounts) = sandbox::mounts(ctx, b).await else { return WorkMount::None };
    let kind = work_mount_kind(&mounts);
    if let WorkMount::FellBack(_) = &kind {
        if let Some(m) = mounts.iter().find(|m| m.mount_path == spec::WORK) {
            let _ = sandbox::detach_mount(ctx, b, &m.id, false).await;
        }
    }
    kind
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_running_box_knows_what_it_can_change_to_live() {
        let v = json!({"id": "sbx_1", "name": "box-main", "state": "running", "cpu": 16, "ram_mb": 65536,
            "live_resize": {"min_cpu": 2, "max_cpu": 32, "min_ram_mb": 16384, "max_ram_mb": 131072, "supported": true, "in_flight": null, "as_of": "x"}});
        let b = DevBox::parse(&v).unwrap();
        let l = b.live.clone().unwrap();
        assert_eq!((l.max_cpu, l.min_ram_mb, l.max_ram_mb, l.in_flight), (32, 16384, 131072, None));
        // Down to 48, 32, 16 GB and up to 128 GB: live. 8 GB and 256 GB: a restart, said why.
        for ram in [49152, 32768, 16384, 131072] {
            assert_eq!(l.why_not(16, ram), None, "{ram}");
        }
        assert!(l.why_not(16, 8192).unwrap().contains("below the 16 GB it started with"));
        assert!(l.why_not(16, 262144).unwrap().contains("above the 128 GB"));
        assert!(l.why_not(64, 65536).unwrap().contains("above the 32"));
        assert!(l.why_not(1, 65536).unwrap().contains("below the 2 it needs"));
        let old = LiveRange { min_cpu: 1, max_cpu: 16, min_ram_mb: 65536, max_ram_mb: 65536, supported: false, in_flight: None };
        assert!(old.why_not(16, 49152).unwrap().contains("without room"));
        // An API without the field: unknown, not "unsupported".
        assert_eq!(DevBox::parse(&json!({"id": "sbx_2", "state": "running"})).unwrap().live, None);
        let pending = json!({"id": "sbx_3", "state": "running", "live_resize": {"max_cpu": 8, "min_ram_mb": 2048, "max_ram_mb": 16384, "supported": true, "in_flight": {"cpu": 4, "ram_mb": 4096}}});
        assert_eq!(DevBox::parse(&pending).unwrap().live.unwrap().in_flight, Some((4, 4096)));
    }

    #[test]
    fn a_listing_sees_a_rename_made_elsewhere() {
        let b = |name: &str, id: &str| DevBox::from_sandbox(&json!({"id": id, "name": format!("box-{name}"), "state": "running", "metadata": {"pt.experience": "box", "pt.box": "main2"}})).unwrap();
        let cached = [b("main2", "sbx_1"), b("other", "sbx_2"), b("gone", "sbx_3")];
        // Renamed on the web page: the sandbox name wins over the pt.box it was made with.
        let listed = [b("marko", "sbx_1"), b("other", "sbx_2")];
        assert_eq!(listed[0].name, "marko");
        assert_eq!(renames(&cached, &listed), vec![("main2".to_string(), "marko".to_string())]);
        assert!(renames(&listed, &listed).is_empty());
    }

    #[test]
    fn a_create_with_no_room_steps_down_to_a_smaller_box() {
        let d = spec::DEFAULT_SIZE;
        assert_eq!(
            capacity_ladder(d),
            vec![d, Size { cpu: 8, ram_mb: 32768, disk_gb: 100 }, spec::FALLBACK_SIZE],
            "16c/64g, then 8c/32g, then 4c/8g"
        );
        let mid = Size { cpu: 8, ram_mb: 16384, disk_gb: 60 };
        assert_eq!(capacity_ladder(mid), vec![mid, Size { cpu: 4, ram_mb: 8192, disk_gb: 40 }], "only the sizes that are smaller");
        let tiny_disk = Size { cpu: 16, ram_mb: 65536, disk_gb: 20 };
        assert!(capacity_ladder(tiny_disk).iter().all(|s| s.disk_gb == 20), "a fallback never starts with a bigger disk than asked");
        assert_eq!(capacity_ladder(spec::FALLBACK_SIZE), vec![spec::FALLBACK_SIZE], "the smallest box has nothing to fall back to");
    }

    #[test]
    fn only_a_capacity_503_is_a_reason_to_ask_for_less() {
        let http = |status: u16, code: Option<&str>, message: &str| -> anyhow::Error {
            super::super::ApiError::Http {
                method: "POST".into(),
                path: "/v1/sandboxes".into(),
                status,
                code: code.map(str::to_string),
                message: message.to_string(),
                body: json!({}),
                retry_after: None,
            }
            .into()
        };
        assert!(is_capacity_refusal(&http(503, Some("capacity"), "no capacity")));
        assert!(is_capacity_refusal(&http(503, None, "no capacity")), "an API from before the code");
        assert!(!is_capacity_refusal(&http(429, Some("too_many_inflight"), "slow down")), "the in-flight cap: a smaller box would not help");
        assert!(!is_capacity_refusal(&http(503, Some("creation_disabled"), "sandbox creation is temporarily disabled")));
        assert!(!is_capacity_refusal(&http(400, Some("spec_over_tier_cap"), "over the cap")));
    }

    #[test]
    fn a_disk_grow_answer_says_when_it_lands() {
        assert_eq!(parse_disk_grow(&json!({"applies_at":"now","disk_gb":200,"fs_bytes":214_748_364_800u64})), DiskGrow::Now(Some(214_748_364_800)));
        assert_eq!(
            parse_disk_grow(&json!({"applies_at":"next_start","message":"the root disk started on a 80 GB device; it grows to 200 GB at its next start"})),
            DiskGrow::NextStart("the root disk started on a 80 GB device; it grows to 200 GB at its next start".into())
        );
        assert_eq!(parse_disk_grow(&json!({"applies_at":"pending"})), DiskGrow::Pending);
    }

    #[test]
    fn the_work_rule() {
        let v = "work";
        assert_eq!(decide_work(Some(true), true, None, v), Work::Shared { volume: "work".into() });
        assert_eq!(decide_work(Some(true), false, None, v), Work::Local { reason: WorkLocal::NotShared }, "no volume yet: main's code has not moved");
        assert_eq!(decide_work(Some(false), true, None, v), Work::Local { reason: WorkLocal::NodeShareOff });
        assert_eq!(decide_work(None, true, None, v), Work::Local { reason: WorkLocal::NodeShareOff }, "no answer: per box");
        assert_eq!(decide_work(Some(true), true, Some("0"), v), Work::Local { reason: WorkLocal::Disabled });
        assert_eq!(decide_work(Some(false), false, Some("request"), v), Work::Shared { volume: "work".into() });
        let mut b = create_body("main", Size::default(), "home", None, &Kind::Line);
        let mut v2 = create_body("main", Size::default(), "home", None, &Kind::Line);
        with_layout_v2(&mut v2, "work-abc");
        assert_eq!(v2["volumes"]["/work"], json!({"volume":"work-abc","exclusive":true}));
        assert_eq!(v2["volumes"]["/home/dev"], json!({"volume":"home","share":"node","share_fallback":"private"}), "the home stays shared");
        assert_eq!(v2["scratch_gb"], 100);
        assert_eq!((v2["metadata"]["pt.layout"].as_str(), v2["metadata"]["pt.work"].as_str()), (Some("v2"), Some("work-abc")));
        let n = spec::new_work_volume_name();
        assert!(n.starts_with("work-") && n.len() == 15 && n[5..].chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()), "{n}");
        with_work(&mut b, &Work::Local { reason: WorkLocal::NodeShareOff });
        assert!(b["volumes"].get("/work").is_none());
        with_work(&mut b, &Work::Shared { volume: "home-e2e-vc-1-work".into() });
        assert_eq!(b["volumes"]["/work"], json!({"volume":"home-e2e-vc-1-work","share":"node","share_fallback":"private"}));
        assert_eq!(b["volumes"]["/home/dev"], json!({"volume":"home","share":"node","share_fallback":"private"}), "the home stays");
    }

    #[test]
    fn a_private_work_mount_is_a_fallback() {
        let m = |p: &str, eff: &str, why: Option<&str>| sandbox::Mount { id: "vm_1".into(), volume_name: None, mount_path: p.into(), read_only: false, state: "mounted".into(), share_effective: Some(eff.into()), share_fallback_reason: why.map(String::from) };
        assert_eq!(work_mount_kind(&[m("/home/dev", "private", None), m("/work", "node", None)]), WorkMount::Node);
        assert_eq!(work_mount_kind(&[m("/work", "private", Some("flag_off"))]), WorkMount::FellBack(Some("flag_off".into())));
        assert_eq!(work_mount_kind(&[m("/home/dev", "node", None)]), WorkMount::None);
    }

    #[test]
    fn rows_to_boxes() {
        let marked = json!({"id":"sbx_1","name":"box-main","state":"running","cpu":4,"ram_mb":8192,"disk_gb":40,"region":"eu-west","api_url":"https://api.platinum.dev","metadata":{"pt.experience":"box","pt.box":"main","pt.home":"home"}});
        let b = DevBox::from_sandbox(&marked).unwrap();
        assert_eq!((b.name.as_str(), b.state.clone(), b.size_label()), ("main", BoxState::Running, "4 cpu · 8 GB".to_string()));
        assert_eq!(b.home.as_deref(), Some("home"));
        // A fork that lost its metadata is still a box, named from its sandbox name.
        let fork = json!({"id":"sbx_2","name":"box-dev","state":"stopped","ramMb":4096,"diskGb":20,"cpu":2});
        let f = DevBox::from_sandbox(&fork).unwrap();
        assert_eq!((f.name.as_str(), f.ram_mb, f.disk_gb), ("dev", 4096, 20));
        assert_eq!(f.home_volume(), spec::home_volume());
        assert!(DevBox::from_sandbox(&json!({"id":"sbx_3","name":"web","state":"running"})).is_none());
        assert!(DevBox::from_sandbox(&json!({"id":"sbx_4","name":"box-x","state":"deleted"})).is_none());
        assert!(DevBox::from_sandbox(&json!({"name":"box-x"})).is_none());
        let failed = json!({"id":"sbx_5","name":"box-y","state":"failed-start","errorMessage":"no capacity"});
        assert_eq!(DevBox::from_sandbox(&failed).unwrap().error.as_deref(), Some("no capacity"));
    }

    #[test]
    fn states() {
        assert_eq!(BoxState::from("creating".to_string()), BoxState::Starting);
        assert_eq!(BoxState::from("weird".to_string()), BoxState::Other("weird".into()));
        assert!(BoxState::Other("error".into()).is_dead());
        assert!(BoxState::FailedStart.is_startable() && !BoxState::FailedStart.is_dead());
    }

    /// Every state the API sends (its OpenAPI set) has one meaning here: none
    /// falls into Other, and each is exactly one of running, settling by
    /// itself, startable, or dead.
    #[test]
    fn every_api_state_is_classified() {
        let api = [
            "pending", "provisioning", "starting", "running", "stopping", "stopped", "resuming", "restoring", "migrating", "archiving", "archived",
            "unarchiving", "failed-provision", "failed-start", "lost", "deleted",
        ];
        for s in api {
            let st = BoxState::from(s.to_string());
            assert!(!matches!(st, BoxState::Other(_)), "{s} has no meaning");
            let kinds = [st == BoxState::Running, st.is_settling(), st.is_startable(), st.is_dead()];
            assert_eq!(kinds.iter().filter(|k| **k).count(), 1, "{s}: {kinds:?}");
        }
        for s in ["lost", "failed-provision", "deleted"] {
            assert!(BoxState::from(s.to_string()).is_dead(), "{s} is dead");
        }
        for s in ["stopping", "archiving"] {
            assert!(BoxState::from(s.to_string()).is_falling_asleep(), "{s} settles asleep");
        }
        assert_eq!(BoxState::from("failed-provision".to_string()).as_str(), "failed-provision");
        assert_eq!(BoxState::from("archiving".to_string()).to_string(), "archiving");
        let j = serde_json::to_string(&BoxState::FailedStart).unwrap();
        assert_eq!(j, "\"failed-start\"");
        assert_eq!(serde_json::from_str::<BoxState>(&j).unwrap(), BoxState::FailedStart);
    }

    #[test]
    fn picking() {
        let mk = |id: &str, name: &str| DevBox::from_sandbox(&json!({"id":id,"name":format!("box-{name}"),"state":"running"})).unwrap();
        let mut v = vec![mk("sbx_b", "zeta"), mk("sbx_a", "alpha"), mk("sbx_m", "main")];
        sort(&mut v);
        assert_eq!(v.iter().map(|b| b.name.as_str()).collect::<Vec<_>>(), ["main", "alpha", "zeta"]);
        assert_eq!(pick(&v, Some("alpha")).unwrap().id, "sbx_a");
        assert_eq!(pick(&v, Some("sbx_b")).unwrap().name, "zeta");
        assert_eq!(pick(&v, Some("box-zeta")).unwrap().name, "zeta");
        assert!(pick(&v, Some("nope")).is_none());
        assert!(pick(&[], None).is_none());
    }

    #[test]
    fn the_create_body() {
        let b = create_body("main", Size::default(), "home-e2e-1", Some("eu-west"), &Kind::Line);
        assert_eq!(b["name"], "box-main");
        assert_eq!(b["root_volume"], true);
        assert_eq!(b["volumes"]["/home/dev"], json!({"volume":"home-e2e-1","share":"node","share_fallback":"private"}));
        assert_eq!(b["metadata"], json!({"pt.experience":"box","pt.box":"main","pt.home":"home-e2e-1"}));
        assert_eq!(b["region"], "eu-west");
        assert_eq!(b["auto_archive_days"], 0);
        assert_eq!(b["auto_stop_minutes"], 0, "the primary line never sleeps by itself (founder, 2026-12-12)");
        let extra = create_body("main-2", Size::default(), "h", None, &Kind::Extra);
        assert_eq!(extra["auto_stop_minutes"], 30, "an extra machine after half an hour");
        assert_eq!(extra["metadata"]["pt.role"], "extra");
        let rescue = create_body("main2", Size::default(), "h", None, &Kind::Replaces("sbx_old".into()));
        assert_eq!((rescue["auto_stop_minutes"].as_u64(), rescue["metadata"]["pt.supersedes"].as_str()), (Some(0), Some("sbx_old")), "a rescue is the primary: on");
        let parsed = DevBox::from_sandbox(&json!({"id": "sbx_n", "name": "box-main2", "state": "running", "metadata": rescue["metadata"]})).unwrap();
        assert_eq!(Kind::of(&parsed), Kind::Replaces("sbx_old".into()), "a save boots it again as what it was");
        // Known issue: env on a root-volume box breaks its boot.
        assert!(b.get("env").is_none() && b.get("envVars").is_none() && b.get("env_vars").is_none());
        assert!(create_body("x", Size::default(), "h", None, &Kind::Line).get("region").is_none());
    }

    #[test]
    fn only_a_primary_that_still_sleeps_is_kept_on() {
        let mk = |id: &str, name: &str, md: Value, stop: Value| {
            DevBox::from_sandbox(&json!({"id": id, "name": format!("box-{name}"), "state": "running", "metadata": md, "autoStopMinutes": stop})).unwrap()
        };
        let main = mk("sbx_m", "main2", json!({"pt.experience": "box"}), json!(60));
        let extra = mk("sbx_e", "main2-1", json!({"pt.experience": "box", "pt.role": "extra"}), json!(30));
        let legacy_extra = mk("sbx_l", "main2-2", json!({"pt.experience": "box"}), json!(30));
        let rescue = mk("sbx_r", "main3", json!({"pt.experience": "box", "pt.supersedes": "sbx_m"}), json!(60));
        let all = vec![main.clone(), extra.clone(), legacy_extra.clone(), rescue.clone()];
        assert!(wants_always_on(&main, &all), "a primary made before 2026-12-12 sleeps after an hour: kept on");
        assert!(wants_always_on(&rescue, &all), "a rescue is the primary line too");
        assert!(!wants_always_on(&extra, &all), "an extra keeps sleeping (pt.role)");
        assert!(!wants_always_on(&legacy_extra, &all), "an extra made before roles keeps sleeping (its name)");
        let on = mk("sbx_m", "main2", json!({"pt.experience": "box"}), json!(0));
        assert_eq!(on.auto_stop_minutes, Some(0));
        assert!(!wants_always_on(&on, std::slice::from_ref(&on)), "already on: no call");
        let silent = DevBox::from_sandbox(&json!({"id": "sbx_m", "name": "box-main", "state": "running"})).unwrap();
        assert_eq!(silent.auto_stop_minutes, None);
        assert!(!wants_always_on(&silent, std::slice::from_ref(&silent)), "an API that does not report the timer: nothing to fix");
        let negative = mk("sbx_n", "main", json!({"pt.experience": "box"}), json!(-1));
        assert_eq!(negative.auto_stop_minutes, Some(0), "a negative timer is off to the reconciler");
        let snake = DevBox::from_sandbox(&json!({"id": "sbx_s", "name": "box-main", "state": "running", "auto_stop_minutes": 60})).unwrap();
        assert_eq!(snake.auto_stop_minutes, Some(60));
    }

    #[test]
    fn list_shapes() {
        assert_eq!(rows(&json!([1, 2])).len(), 2);
        assert_eq!(rows(&json!({"rows":[1]})).len(), 1);
        assert_eq!(rows(&json!({"mounts":[1, 2, 3]})).len(), 3);
        assert!(rows(&json!({"x":1})).is_empty());
        assert!(seg("sbx_01J").is_ok() && seg("../x").is_err() && seg("").is_err());
    }
}
