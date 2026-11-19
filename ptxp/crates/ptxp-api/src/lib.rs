//! The Platinum HTTP API, as ptxp uses it. DESIGN.md "ptxp-api" is the map;
//! the wire shapes are apps/api/src/api/{sandboxes,volumes}.ts.
//!
//! - [`config`]: the `pt` CLI's profiles, lanes and token (`~/.config/platinum`).
//! - [`auth`]: `ptxp login` (pt's loopback flow), whoami, logout.
//! - [`Client`]: one pooled HTTPS client, pinned per sandbox origin.
//! - [`metrics`]: every call and box operation timed, for the hill-climb loop.
//! - [`boxes`]: a box is a root-volume sandbox with `pt.experience=box`.
//! - [`exec`], [`sandbox`]: commands, managed processes, files, mounts, previews.
//! - [`volumes`]: the home volume's files API and the missing-blocks upload.
//! - [`ws`]: WebSocket connect (terminal, link) on the same TLS stack.
//! - [`wake`]: this computer slept (or the process was stopped): redial everything.
//!
//! Every fn is async on the caller's tokio runtime; nothing here spawns a
//! runtime or blocks a worker (hashing runs in `spawn_blocking`).
// ApiError::Http carries the body the retry rules read (code, missing,
// upload_released); failures are rare next to the round trip they report.
#![allow(clippy::result_large_err)]

use std::fmt;

pub use bytes::Bytes;
pub use reqwest::Method;
pub use serde_json::Value;

pub use client::{pinnable_origin, renew_pools, Call, Client, Ctx};
pub use error::{ApiError, CliError, Problem, Reported};

pub mod auth;
pub mod billing;
pub mod boxes;
pub mod build;
pub mod cache;
mod client;
pub mod config;
pub mod error;
pub mod exec;
pub mod metrics;
pub mod primary;
pub mod renamed;
pub mod root_disk;
pub mod sandbox;
pub mod state;
pub mod util;
pub mod volumes;
pub mod wake;
pub mod ws;

#[cfg(test)]
mod mock;
#[cfg(test)]
mod wire_tests;

// ── names ────────────────────────────────────────────────────────────────────

/// Names from docs/internal/ptxp.md "Objects" and "Disk layout", in one place.
/// The box image itself (spec, setup script) belongs to the `ptxp` crate.
pub mod spec {
    /// The box template: one per image rev (`ptxp image`). A template its
    /// boxes still use cannot be rebuilt in place (the platform refuses to
    /// delete it, and a same-name build would rewrite the rootfs they share),
    /// so a new rev is a new name and older boxes keep theirs.
    pub const TEMPLATE: &str = "pt-experience-4";
    /// The image rev [`TEMPLATE`] is built from (ptxp/image/setup.sh `REV`).
    pub const IMAGE_REV: &str = "4";
    pub const HOME_MOUNT: &str = "/home/dev";
    pub const WORK: &str = "/work";
    pub const BOX_PREFIX: &str = "box-";
    /// A retired box's name starts with this (`ptxp retire`, `ptxp repoint`):
    /// kept, never offered (docs/internal/ptxp-v2.md §5). The API cannot
    /// change metadata yet, so the name carries it.
    pub const RETIRED_PREFIX: &str = "retired-";
    /// Sandbox metadata keys (every value a string).
    pub const META_KIND: &str = "pt.experience";
    pub const META_BOX: &str = "pt.box";
    pub const META_HOME: &str = "pt.home";
    /// `extra`: a machine asked for (`ptxp new`, `fork`, `scale`, the
    /// autopilot), never the primary while another exists (ptxp-v2 §11).
    pub const META_ROLE: &str = "pt.role";
    pub const ROLE_EXTRA: &str = "extra";
    /// The sandbox id of the machine this one replaced (a rescue): that one
    /// is never a window's target again.
    pub const META_SUPERSEDES: &str = "pt.supersedes";
    pub const KIND_BOX: &str = "box";
    /// Where box setup puts this binary on every box.
    pub const BOX_BIN: &str = "/usr/local/bin/ptxp";
    /// The box's name, for its shells (boxes get no env at create: Known issues).
    pub const BOX_NAME_FILE: &str = "/etc/pt-experience/box";
    /// What `/work` on this box started as, while it is per box: `box=<name>`,
    /// then one sentence (`ptxp new` and `ptxp fork` write it; the box
    /// context shows it). A fork carries its source's: the box line tells.
    pub const WORK_ORIGIN_FILE: &str = "/etc/pt-experience/work-origin";
    /// ptxp-v2 P1 (docs/internal/ptxp-v2.md): the box layout split by
    /// durability. `pt.layout=v2` on a box made with it; `pt.work` names its
    /// work volume (exclusive at [`WORK`]); its rebuildable data lives on a
    /// scratch disk at [`SCRATCH`].
    pub const META_LAYOUT: &str = "pt.layout";
    pub const META_WORK: &str = "pt.work";
    pub const LAYOUT_V2: &str = "v2";
    pub const SCRATCH: &str = "/scratch";
    /// A v2 box's scratch disk: thin, billed by what it holds (§3 Scratch).
    pub const SCRATCH_GB: u32 = 100;

    /// `PTXP_LAYOUT=v2`: new boxes get the v2 layout (a work volume of their
    /// own at /work and a scratch disk). Opt-in while the platform's P1
    /// flags are off by default; the platform refuses it where they are off.
    pub fn layout_v2() -> bool {
        std::env::var("PTXP_LAYOUT").is_ok_and(|v| v.trim().eq_ignore_ascii_case(LAYOUT_V2))
    }

    /// A new work volume's name: `work-` and a random suffix. Volumes are
    /// named by nothing a rename changes (§5); the box records it in
    /// [`META_WORK`].
    pub fn new_work_volume_name() -> String {
        use std::hash::{BuildHasher, Hasher};
        let mut h = std::collections::hash_map::RandomState::new().build_hasher();
        h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
        h.write_u32(std::process::id());
        const A: &[u8] = b"0123456789abcdefghjkmnpqrstvwxyz";
        let mut x = h.finish();
        let mut s = String::from("work-");
        for _ in 0..10 {
            s.push(A[(x % 32) as usize] as char);
            x /= 32;
        }
        s
    }
    pub const MANIFEST: &str = "/.pt/manifest.json";

    #[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
    pub struct Size {
        pub cpu: u32,
        pub ram_mb: u32,
        pub disk_gb: u32,
    }
    /// A new box when the plan does not say otherwise: a workstation, not a
    /// sandbox (16 vCPU, 64 GB, a 100 GB disk). Its disk is a root volume:
    /// thin, billed by the bytes it stores, and it grows by itself, live,
    /// when it is 90% full, up to the plan's root disk cap (500 GB on the
    /// largest plans; the API's diskGrow.ts). It starts below the cap so the
    /// autogrow has room to work: a box made at the cap could never grow,
    /// and a running box holds its whole disk_gb on its host, so a 500 GB
    /// start also kept new windows off hosts with room for the box itself.
    pub const DEFAULT_SIZE: Size = Size { cpu: 16, ram_mb: 65536, disk_gb: 100 };
    /// What a create falls back to when no host has room for the default
    /// box right now (a capacity 503): half of it, then [`FALLBACK_SIZE`].
    pub const CAPACITY_FALLBACK: [Size; 2] = [Size { cpu: 8, ram_mb: 32768, disk_gb: 100 }, FALLBACK_SIZE];
    /// What a create falls back to when the plan refuses a bigger box: fits
    /// every paid tier.
    pub const FALLBACK_SIZE: Size = Size { cpu: 4, ram_mb: 8192, disk_gb: 40 };
    /// The box template's own minimum disk (its build; a box may be bigger).
    pub const TEMPLATE_DISK_GB: u32 = 40;

    /// The small box (benchmarks, tests): [`FALLBACK_SIZE`]. A new box of
    /// the user's is [`DEFAULT_SIZE`] or the plan's cap (usage_size.rs).
    impl Default for Size {
        fn default() -> Size {
            FALLBACK_SIZE
        }
    }

    /// On a box: the home volume it mounts, written by box setup.
    pub const HOME_FILE: &str = "/etc/pt-experience/home";

    /// `PT_HOME_VOLUME`, else (on a box) [`HOME_FILE`], else `home`. Without
    /// the file a box on another home (a second home, a test home) took the
    /// org's `home`: its context listed that home's boxes, not its own.
    pub fn home_volume() -> String {
        std::env::var("PT_HOME_VOLUME")
            .ok()
            .filter(|s| !s.is_empty())
            .or_else(|| if cfg!(target_os = "linux") { std::fs::read_to_string(HOME_FILE).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) } else { None })
            .unwrap_or_else(|| "home".into())
    }

    /// The shared workspace volume at [`WORK`] (R27): `PT_WORK_VOLUME`, else
    /// `work` for the org's home and `<home>-work` for any other home (a
    /// fixture home never names the real workspace).
    pub fn work_volume() -> String {
        if let Some(v) = std::env::var("PT_WORK_VOLUME").ok().filter(|s| !s.is_empty()) {
            return v;
        }
        let home = home_volume();
        if home == "home" {
            "work".into()
        } else {
            format!("{home}-work")
        }
    }

    static TARGET: std::sync::OnceLock<String> = std::sync::OnceLock::new();

    /// `--box <name>`: the one machine this run is about (scripts, agents).
    /// Set once, before any command runs.
    pub fn set_target(name: &str) {
        if !name.is_empty() {
            let _ = TARGET.set(name.to_string());
        }
    }

    /// This process runs on a machine (Platinum's side, not the user's
    /// computer): `$PT_BOX` is set or box setup's `/etc/pt-experience` is
    /// there. A machine never links a machine (nor itself): the user's
    /// computer runs the link and attaches its windows.
    pub fn on_machine() -> bool {
        machine_signs(std::env::var("PT_BOX").ok().as_deref(), std::path::Path::new("/etc/pt-experience").exists())
    }

    /// [`on_machine`] from its two signs.
    pub fn machine_signs(pt_box: Option<&str>, setup_dir: bool) -> bool {
        pt_box.is_some_and(|v| !v.trim().is_empty()) || setup_dir
    }

    /// What `ptxp attach` and `ptxp link` say on a machine.
    pub fn on_machine_text() -> String {
        let here = std::env::var("PT_BOX").ok().filter(|s| !s.trim().is_empty()).or_else(|| std::fs::read_to_string(BOX_NAME_FILE).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()));
        let here = here.map(|h| format!(" ({h})")).unwrap_or_default();
        format!("this shell is already on your computer on Platinum{here}: a machine never attaches or links to a machine; your local computer runs the link and opens windows here")
    }

    /// `--box`, when given.
    pub fn target() -> Option<String> {
        TARGET.get().cloned()
    }

    /// The machine a command means when it names none, without a listing:
    /// `--box`, else `PT_BOX` (on a machine: itself), else the pin (`ptxp
    /// use`), else the recorded primary ([`super::primary`]), else `main`.
    /// With a listing, [`super::boxes::pick`] checks it is still live.
    pub fn default_box() -> String {
        target()
            .or_else(|| std::env::var("PT_BOX").ok().filter(|s| !s.is_empty()))
            .or_else(super::primary::pinned)
            .or_else(super::primary::recorded)
            .unwrap_or_else(|| "main".into())
    }

    /// `8 cpu · 16 GB`: the one way a size is written, everywhere.
    pub fn size_text(cpu: u32, ram_mb: u32) -> String {
        if ram_mb.is_multiple_of(1024) {
            format!("{cpu} cpu · {} GB", ram_mb / 1024)
        } else {
            format!("{cpu} cpu · {:.1} GB", ram_mb as f64 / 1024.0)
        }
    }

    /// `16 GB`, `11.6 GB`: a RAM size as [`size_text`] writes it.
    pub fn ram_text(ram_mb: u32) -> String {
        if ram_mb.is_multiple_of(1024) {
            format!("{} GB", ram_mb / 1024)
        } else {
            format!("{:.1} GB", ram_mb as f64 / 1024.0)
        }
    }

    /// `box-<name>`.
    pub fn sandbox_name(box_name: &str) -> String {
        format!("{BOX_PREFIX}{box_name}")
    }
}

/// Local files ptxp reads and writes, all under the config dir.
pub mod paths {
    use std::path::PathBuf;

    fn env_dir(k: &str) -> Option<PathBuf> {
        std::env::var_os(k).filter(|v| !v.is_empty()).map(PathBuf::from).filter(|p| p.is_absolute())
    }
    /// `$HOME` (read on each call: tests set a fixture HOME).
    pub fn home() -> PathBuf {
        env_dir("HOME").unwrap_or_else(|| PathBuf::from("/"))
    }
    /// `$XDG_CONFIG_HOME/platinum`, else `~/.config/platinum` (the `pt` CLI's dir).
    pub fn config_dir() -> PathBuf {
        env_dir("XDG_CONFIG_HOME").unwrap_or_else(|| home().join(".config")).join("platinum")
    }
    /// `$XDG_STATE_HOME/ptxp`, else `~/.local/state/ptxp` (metrics.jsonl).
    pub fn state_dir() -> PathBuf {
        env_dir("XDG_STATE_HOME").unwrap_or_else(|| home().join(".local/state")).join("ptxp")
    }
    /// The pin (`ptxp use <name>`): the machine new terminals and commands
    /// use when none is named, over the automatic primary.
    pub fn default_box_file() -> PathBuf {
        config_dir().join(DEFAULT_BOX_FILE)
    }
    pub const DEFAULT_BOX_FILE: &str = "default-box";
    /// The automatic primary as last chosen ([`super::primary`]), under the config dir.
    pub const PRIMARY_FILE: &str = "primary";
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
    /// The ports the link forwards here (`{"<box port>": <local port>}`), for `ptxp status`.
    pub fn link_ports(box_name: &str) -> PathBuf {
        config_dir().join(format!("link-{box_name}.ports"))
    }
    /// What the box last cleaned by itself, as its agent pushed it (`ptxp status`).
    pub fn link_clean(box_name: &str) -> PathBuf {
        config_dir().join(format!("link-{box_name}.clean"))
    }
    /// The link's terminal endpoint while its daemon runs: `{"port","token"}`, 0600.
    pub fn link_term(box_name: &str) -> PathBuf {
        config_dir().join(format!("link-{box_name}.term"))
    }
    /// The sandbox id the daemon for `box_name` serves: a daemon still under
    /// a machine's old name is found by it (and re-keyed, never doubled).
    pub fn link_id(box_name: &str) -> PathBuf {
        config_dir().join(format!("link-{box_name}.id"))
    }
    /// Present = the shell hook stays local (`ptxp hook off`).
    pub fn hook_off() -> PathBuf {
        config_dir().join("hook-off")
    }
    /// Per-file block hashes from the last upload (`~/.cache/ptxp/hashes.json`).
    pub fn hash_cache() -> PathBuf {
        env_dir("XDG_CACHE_HOME").unwrap_or_else(|| home().join(".cache")).join("ptxp/hashes.json")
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

pub type Result<T, E = ApiError> = std::result::Result<T, E>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secrets_never_print() {
        let s = Secret::new("not-a-token");
        assert_eq!(format!("{s} {s:?}"), "*** Secret(***)");
    }

    /// A machine is `$PT_BOX` or box setup's folder; the user's computer has neither.
    #[test]
    fn a_machine_is_known_by_its_signs() {
        assert!(spec::machine_signs(Some("main2"), false));
        assert!(spec::machine_signs(None, true));
        assert!(!spec::machine_signs(None, false));
        assert!(!spec::machine_signs(Some("  "), false));
        assert!(spec::on_machine_text().contains("never attaches or links"));
    }

    #[test]
    fn quoting() {
        assert_eq!(exec::sh_quote("it's"), r"'it'\''s'");
    }
}
