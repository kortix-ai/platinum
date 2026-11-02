//! The ports table: what the link forwards from one box to this computer,
//! as the daemon keeps it (`~/.config/platinum/link-<box>.json`, 0600,
//! rewritten whole on every change) and as `ptxp ports`, `ptxp status`,
//! `ptxp local ports` (pushed to the box over `/ports`) and the box's
//! context file show it. The same file remembers each shifted port per box
//! port (`remembered`), so a restart or a reconnect lands on the same one.
//!
//! The user's settings are `[ports]` in `~/.config/platinum/ptxp.toml`:
//!
//! ```toml
//! [ports]
//! 5432 = 15432        # box port 5432 is always localhost:15432 here
//! ignore = [9229]     # never forwarded
//! notify = "http"     # all | http (default) | none
//! ```
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

/// What a forwarded port speaks, from a probe through the tunnel.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Proto {
    #[default]
    Unknown,
    Http,
    Tcp,
}

/// How the local port relates to the box port.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mapping {
    /// localhost:N is box port N.
    #[default]
    Same,
    /// N was taken here: the next free port, remembered.
    Shifted,
    /// `[ports] N = M` in ptxp.toml.
    Pinned,
}

/// A process on this computer that holds a port.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Holder {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cmd: Option<String>,
    /// A command that would stop it (`supabase stop`, `brew services stop …`): offered, never run unasked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop: Option<String>,
}

impl Holder {
    /// `postgres (pid 812)`.
    pub fn describe(&self) -> String {
        match self.pid {
            Some(p) => format!("{} (pid {p})", self.name),
            None => self.name.clone(),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct PortRow {
    pub box_port: u16,
    pub local_port: u16,
    #[serde(default)]
    pub mapping: Mapping,
    /// `localhost:5433`.
    pub address: String,
    /// `http://localhost:3000` once the port answered HTTP.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default)]
    pub protocol: Proto,
    /// What listens on the box (`python3 -m http.server 3000`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub process: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    /// Shifted: who holds the box port's number here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub holder: Option<Holder>,
    /// Why it is not 1:1, in words (`5432 is used here by postgres (pid 812)`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
    /// Unix seconds it has been forwarded since.
    #[serde(default)]
    pub since: u64,
}

/// A box port seen but not forwarded yet.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Waiting {
    pub box_port: u16,
    pub why: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub process: Option<String>,
}

/// An app on the box whose pages call a box port that is shifted here: the
/// browser reaches this computer's own server on that number instead.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Warning {
    /// The HTTP app (box port) whose page names the port.
    pub app: u16,
    /// The box port it calls, which is not 1:1 here.
    pub port: u16,
    pub text: String,
}

/// The whole file.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Table {
    #[serde(rename = "box")]
    pub box_name: String,
    /// The daemon runs (set by the reader, from the pidfile lock).
    pub running: bool,
    /// The box's port list is arriving now.
    pub connected: bool,
    /// The computer this table is on (shown on the box).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub computer: Option<String>,
    /// Unix seconds.
    pub updated: u64,
    pub ports: Vec<PortRow>,
    pub waiting: Vec<Waiting>,
    /// Box ports listening but ignored (`ignore` in ptxp.toml).
    pub ignored: Vec<u16>,
    pub warnings: Vec<Warning>,
    /// Box port → the shifted port it got here last time.
    pub remembered: BTreeMap<u16, u16>,
    /// Box port → its live share link (`ptxp share`), filled in by [`read`].
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub shares: BTreeMap<u16, String>,
    /// Another link client for this box, in one sentence (it replaced this
    /// one, or answers the box's requests while this one stands by).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub competing: Option<String>,
    /// The box agent's build (`0.2.3790 (808b1984b6c3)`), as its heartbeat says.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_build: Option<String>,
}

impl Table {
    pub fn row(&self, box_port: u16) -> Option<&PortRow> {
        self.ports.iter().find(|r| r.box_port == box_port)
    }
    /// Box port → local port.
    pub fn map(&self) -> BTreeMap<u16, u16> {
        self.ports.iter().map(|r| (r.box_port, r.local_port)).collect()
    }
}

pub fn now_secs() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

// ── the file ─────────────────────────────────────────────────────────────────

/// `~/.config/platinum/link-<box>.json`.
pub fn path(box_name: &str) -> PathBuf {
    ptxp_api::paths::config_dir().join(format!("link-{box_name}.json"))
}

/// The table the daemon for `box_name` last wrote, `running` from its pidfile.
/// A table from a daemon that stopped keeps only what it remembers.
pub fn read(box_name: &str) -> Option<Table> {
    let mut t: Table = serde_json::from_slice(&std::fs::read(path(box_name)).ok()?).ok()?;
    t.running = super::daemon::running(box_name);
    t.shares = super::share::for_box(box_name).into_iter().map(|(p, s)| (p, s.url)).collect();
    if !t.running {
        t.ports.clear();
        t.waiting.clear();
        t.warnings.clear();
        t.connected = false;
    }
    Some(t)
}

/// Every box with a table here, sorted.
pub fn boxes() -> Vec<String> {
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(ptxp_api::paths::config_dir()) else { return out };
    for e in rd.flatten() {
        let n = e.file_name().to_string_lossy().into_owned();
        if let Some(b) = n.strip_prefix("link-").and_then(|r| r.strip_suffix(".json")) {
            if !b.is_empty() {
                out.push(b.to_string());
            }
        }
    }
    out.sort();
    out
}

pub fn write(path: &std::path::Path, t: &Table) -> std::io::Result<()> {
    let b = serde_json::to_vec_pretty(t).map_err(std::io::Error::other)?;
    ptxp_api::config::write_atomic(path, &b, 0o600)
}

// ── ptxp.toml ────────────────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NotifyMode {
    All,
    #[default]
    Http,
    None,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PortsConfig {
    /// Box port → the local port it always gets.
    pub pins: BTreeMap<u16, u16>,
    pub ignore: BTreeSet<u16>,
    pub notify: NotifyMode,
}

pub fn config_path() -> PathBuf {
    ptxp_api::paths::config_dir().join("ptxp.toml")
}

/// `[ports]` of ptxp.toml; a missing file or table is the defaults.
pub fn parse_config(text: &str) -> Result<PortsConfig, String> {
    let t: toml::Table = text.parse().map_err(|e: toml::de::Error| e.message().to_string())?;
    let mut c = PortsConfig::default();
    let Some(p) = t.get("ports") else { return Ok(c) };
    let p = p.as_table().ok_or("[ports] is not a table")?;
    let port = |v: &toml::Value, what: &str| -> Result<u16, String> {
        v.as_integer().and_then(|i| u16::try_from(i).ok()).filter(|p| *p > 0).ok_or_else(|| format!("{what}: {v} is not a port"))
    };
    for (k, v) in p {
        match k.as_str() {
            "ignore" => {
                let a = v.as_array().ok_or("ignore is a list of ports: ignore = [9229]")?;
                for x in a {
                    c.ignore.insert(port(x, "ignore")?);
                }
            }
            "notify" => {
                c.notify = match v.as_str() {
                    Some("all") => NotifyMode::All,
                    Some("http") => NotifyMode::Http,
                    Some("none") => NotifyMode::None,
                    _ => return Err(format!("notify = {v}: all, http or none")),
                }
            }
            k => {
                let Ok(b) = k.parse::<u16>() else { return Err(format!("[ports] {k}: a box port (5432 = 15432), ignore or notify")) };
                c.pins.insert(b, port(v, k)?);
            }
        }
    }
    Ok(c)
}

/// The settings now (read on every use: an edit applies at once). A file
/// that does not parse is the defaults, and says why on stderr once per text.
pub fn read_config() -> PortsConfig {
    let Ok(text) = std::fs::read_to_string(config_path()) else { return PortsConfig::default() };
    parse_config(&text).unwrap_or_else(|e| {
        static SAID: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);
        let mut s = SAID.lock().unwrap();
        if s.as_deref() != Some(&e) {
            eprintln!("{} ptxp.toml [ports]: {e} (using the defaults)", super::clock());
            *s = Some(e);
        }
        PortsConfig::default()
    })
}

// ── rendering ────────────────────────────────────────────────────────────────

/// `12s`, `4m`, `3h`, `2d`.
pub fn age(secs: u64) -> String {
    match secs {
        s if s < 60 => format!("{s}s"),
        s if s < 3600 => format!("{}m", s / 60),
        s if s < 86_400 => format!("{}h", s / 3600),
        s => format!("{}d", s / 86_400),
    }
}

/// Who reads the table: this computer (`ptxp ports`) or the box (`ptxp local ports`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum View {
    Here,
    OnBox,
}

fn paint(tone: ptxp_ui::Tone, s: &str, caps: &ptxp_ui::Caps) -> String {
    let start = ptxp_ui::sgr(tone, caps);
    if start.is_empty() || s.is_empty() {
        s.to_string()
    } else {
        format!("{start}{s}\x1b[0m")
    }
}

fn short(s: &str, w: usize) -> String {
    ptxp_ui::truncate(s, w)
}

/// The table and its notes, every line ended. `now` in unix seconds.
pub fn render(t: &Table, now: u64, view: View, caps: &ptxp_ui::Caps) -> String {
    use ptxp_ui::Tone;
    let mut out = String::new();
    if !t.running && view == View::Here {
        out.push_str(&format!("no link to {} is running: `ptxp link {}` starts it\n", t.box_name, t.box_name));
        return out;
    }
    let here = if view == View::Here { "here" } else { "on your computer" };
    if t.ports.is_empty() {
        out.push_str(if t.connected { "no box ports forwarded yet (nothing listens on the box)\n" } else { "no box ports forwarded (the link is connecting)\n" });
    } else {
        let shared = !t.shares.is_empty();
        let mut head = vec!["box", here, "process", "proto", "state", "age"];
        if shared {
            head.push("share");
        }
        let mut tb = ptxp_ui::Table::new(head).align(0, ptxp_ui::Align::Right);
        for r in &t.ports {
            let reach = r.url.clone().unwrap_or_else(|| r.address.clone());
            let state = match r.mapping {
                Mapping::Same => "1:1".to_string(),
                Mapping::Shifted => paint(Tone::Warn, &format!("shifted from {}", r.box_port), caps),
                Mapping::Pinned => "pinned".to_string(),
            };
            let proto = match r.protocol {
                Proto::Http => "http",
                Proto::Tcp => "tcp",
                Proto::Unknown => "…",
            };
            let mut cells = vec![r.box_port.to_string(), reach, short(r.process.as_deref().unwrap_or(""), 34), proto.into(), state, age(now.saturating_sub(r.since))];
            if shared {
                cells.push(t.shares.get(&r.box_port).cloned().unwrap_or_default());
            }
            tb.row(cells);
        }
        out.push_str(&tb.render(caps));
        out.push('\n');
    }
    for r in t.ports.iter().filter(|r| r.mapping == Mapping::Shifted) {
        let who = r.why.clone().unwrap_or_else(|| format!("{} is taken {here}", r.box_port));
        let fix = if view == View::Here { format!("`ptxp ports --take {}` names it and waits for it to go", r.box_port) } else { "it moves to 1:1 by itself once that is free".into() };
        out.push_str(&format!("  {} → {}: {who}; {fix}\n", r.box_port, r.local_port, ));
    }
    for w in &t.warnings {
        out.push_str(&format!("{} {}\n", paint(Tone::Warn, "!", caps), w.text));
    }
    for w in &t.waiting {
        out.push_str(&paint(Tone::Dim, &format!("  waiting  {} {}\n", w.box_port, w.why), caps));
    }
    if !t.ignored.is_empty() {
        let l: Vec<String> = t.ignored.iter().map(u16::to_string).collect();
        out.push_str(&paint(Tone::Dim, &format!("  ignored  {} (ptxp.toml)\n", l.join(", ")), caps));
    }
    out
}

/// `3000 5432→5433`: the compact form `ptxp status` prints per box.
pub fn compact(t: &Table) -> String {
    t.ports
        .iter()
        .map(|r| if r.local_port == r.box_port { r.box_port.to_string() } else { format!("{}→{}", r.box_port, r.local_port) })
        .collect::<Vec<_>>()
        .join(" ")
}
