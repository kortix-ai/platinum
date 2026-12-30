//! The `pt` CLI's settings, resolved the same way (packages/cli/src/config.ts,
//! auth.ts): flag > env > profile > default. Same files, same format, so
//! `pt` and `ptxp` share one login: `config.toml` (non-secret, per profile)
//! and `credentials` (`profile = token` lines, 0600) under the config dir.
//!
//! The pure parts take their inputs (`*_from`, `*_in`) so tests never read
//! the real `~/.config/platinum`.
use super::{paths, CliError, Secret};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};

pub const DEFAULT_API_URL: &str = "https://api.platinum.dev";
pub const DEFAULT_PROFILE: &str = "default";

// ── lanes ────────────────────────────────────────────────────────────────────

/// A release lane (AGENTS.md): each has its own API and web origin.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Lane {
    Dev,
    Staging,
    Prod,
}

impl Lane {
    pub const ALL: [Lane; 3] = [Lane::Dev, Lane::Staging, Lane::Prod];

    /// `dev|development`, `staging`, `prod|production`.
    pub fn parse(s: &str) -> Option<Lane> {
        match s.trim().to_ascii_lowercase().as_str() {
            "dev" | "development" => Some(Lane::Dev),
            "staging" | "stage" => Some(Lane::Staging),
            "prod" | "production" => Some(Lane::Prod),
            _ => None,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Lane::Dev => "dev",
            Lane::Staging => "staging",
            Lane::Prod => "prod",
        }
    }
    pub fn api_url(self) -> &'static str {
        match self {
            Lane::Dev => "https://api-dev.platinum.dev",
            Lane::Staging => "https://api-staging.platinum.dev",
            Lane::Prod => DEFAULT_API_URL,
        }
    }
    pub fn web_url(self) -> &'static str {
        match self {
            Lane::Dev => "https://dev.platinum.dev",
            Lane::Staging => "https://staging.platinum.dev",
            Lane::Prod => "https://platinum.dev",
        }
    }
    /// The lane an API URL belongs to, if it is one of the three.
    pub fn of(api_url: &str) -> Option<Lane> {
        let u = trim_url(api_url);
        Lane::ALL.into_iter().find(|l| l.api_url() == u)
    }
}

impl std::fmt::Display for Lane {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

// ── settings ─────────────────────────────────────────────────────────────────

/// What the command line overrides.
#[derive(Clone, Debug, Default)]
pub struct Overrides {
    pub profile: Option<String>,
    pub api_url: Option<String>,
    /// `--lane`: both URLs from the lane table (a flag `api_url` still wins).
    pub lane: Option<Lane>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Settings {
    pub profile: String,
    pub api_url: String,
    pub web_url: String,
    pub region: Option<String>,
}

impl Settings {
    pub fn lane(&self) -> Option<Lane> {
        Lane::of(&self.api_url)
    }
}

pub fn config_path() -> PathBuf {
    paths::config_dir().join("config.toml")
}
pub fn credentials_path() -> PathBuf {
    paths::config_dir().join("credentials")
}

/// `config.toml`, or an empty table (missing or unreadable: pt does the same).
pub fn load() -> toml::Table {
    load_in(&paths::config_dir())
}
pub fn load_in(dir: &Path) -> toml::Table {
    std::fs::read_to_string(dir.join("config.toml")).ok().and_then(|s| s.parse::<toml::Table>().ok()).unwrap_or_default()
}

pub fn save(cfg: &toml::Table) -> std::io::Result<()> {
    save_in(&paths::config_dir(), cfg)
}
pub fn save_in(dir: &Path, cfg: &toml::Table) -> std::io::Result<()> {
    let text = toml::to_string(cfg).map_err(std::io::Error::other)?;
    write_atomic(&dir.join("config.toml"), text.as_bytes(), 0o644)
}

/// `PLATINUM_PROFILE`, `PLATINUM_API_URL`/`PT_API_URL`, `PLATINUM_WEB_URL`,
/// `PLATINUM_REGION`, then `config.toml`'s `[profile.<name>]`.
pub fn resolve(o: &Overrides) -> Settings {
    resolve_from(o, &|k| std::env::var(k).ok(), &load())
}

/// [`resolve`] with its inputs given. The web URL follows the API: a
/// profile's `web_url` is used only with that profile's (or the default) API;
/// an API from a flag, the environment or a lane gets its own web origin.
pub fn resolve_from(o: &Overrides, env: &dyn Fn(&str) -> Option<String>, cfg: &toml::Table) -> Settings {
    let env = |k: &str| env(k).map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    let profile = o
        .profile
        .clone()
        .filter(|p| !p.is_empty())
        .or_else(|| env("PLATINUM_PROFILE"))
        .or_else(|| cfg.get("default_profile").and_then(|v| v.as_str()).map(String::from))
        .unwrap_or_else(|| DEFAULT_PROFILE.into());
    let p = profile_table(cfg, &profile);
    let field = |k: &str| p.and_then(|t| t.get(k)).and_then(|v| v.as_str()).map(trim_url).filter(|s| !s.is_empty());

    let (api_url, profile_api) = if let Some(u) = o.api_url.as_deref().filter(|s| !s.is_empty()) {
        (trim_url(u), false)
    } else if let Some(l) = o.lane {
        (l.api_url().to_string(), false)
    } else if let Some(u) = env("PLATINUM_API_URL").or_else(|| env("PT_API_URL")) {
        (trim_url(&u), false)
    } else if let Some(u) = field("api_url") {
        (u, true)
    } else {
        (DEFAULT_API_URL.to_string(), true)
    };
    let web_url = env("PLATINUM_WEB_URL")
        .map(|u| trim_url(&u))
        .or_else(|| if profile_api { field("web_url") } else { None })
        .unwrap_or_else(|| default_web_url(&api_url));
    let region = env("PLATINUM_REGION").or_else(|| p.and_then(|t| t.get("region")).and_then(|v| v.as_str()).map(String::from));
    Settings { profile, api_url, web_url, region }
}

fn profile_table<'a>(cfg: &'a toml::Table, profile: &str) -> Option<&'a toml::Table> {
    cfg.get("profile").and_then(|v| v.as_table()).and_then(|t| t.get(profile)).and_then(|v| v.as_table())
}

fn trim_url(u: &str) -> String {
    u.trim().trim_end_matches('/').to_string()
}

/// `https://api.example.dev` → `https://example.dev`; a lane's
/// `https://api-dev.example.dev` → `https://dev.example.dev`; a lane in the
/// table → its web URL. Anything else is its own web origin.
pub fn default_web_url(api_url: &str) -> String {
    let u = trim_url(api_url);
    if let Some(l) = Lane::of(&u) {
        return l.web_url().to_string();
    }
    for scheme in ["https://", "http://"] {
        if let Some(rest) = u.strip_prefix(scheme) {
            if let Some(r) = rest.strip_prefix("api.") {
                return format!("{scheme}{r}");
            }
            if let Some(r) = rest.strip_prefix("api-") {
                if let Some((lane, dom)) = r.split_once('.') {
                    if !lane.is_empty() && lane.bytes().all(|c| c.is_ascii_alphanumeric()) && dom.contains('.') {
                        return format!("{scheme}{lane}.{dom}");
                    }
                }
            }
        }
    }
    u
}

// ── profiles ─────────────────────────────────────────────────────────────────

/// Patch `[profile.<profile>]`: `Some` sets a key, `None` removes it; keys
/// not named are kept. The first profile written becomes `default_profile`
/// (pt's rule); `make_default` makes it so anyway.
pub fn set_profile(profile: &str, patch: &[(&str, Option<&str>)], make_default: bool) -> std::io::Result<()> {
    set_profile_in(&paths::config_dir(), profile, patch, make_default)
}

/// `config.toml` as a writer must start from it: an unreadable file is an
/// error (never replaced by less), a damaged one moved aside first
/// ([`super::state::read_for_write`]).
fn load_for_write_in(dir: &Path) -> std::io::Result<toml::Table> {
    let text = super::state::read_for_write(&dir.join("config.toml"), super::state::Kind::Toml)?;
    Ok(text.parse::<toml::Table>().unwrap_or_default())
}

pub fn set_profile_in(
    dir: &Path,
    profile: &str,
    patch: &[(&str, Option<&str>)],
    make_default: bool,
) -> std::io::Result<()> {
    let mut cfg = load_for_write_in(dir)?;
    let profiles = cfg
        .entry("profile")
        .or_insert_with(|| toml::Value::Table(Default::default()));
    if !profiles.is_table() {
        *profiles = toml::Value::Table(Default::default());
    }
    let t = profiles.as_table_mut().expect("table");
    let p = t.entry(profile).or_insert_with(|| toml::Value::Table(Default::default()));
    if !p.is_table() {
        *p = toml::Value::Table(Default::default());
    }
    let p = p.as_table_mut().expect("table");
    for (k, v) in patch {
        match v {
            Some(v) => {
                p.insert((*k).to_string(), toml::Value::String((*v).to_string()));
            }
            None => {
                p.remove(*k);
            }
        }
    }
    if make_default || cfg.get("default_profile").and_then(|v| v.as_str()).is_none() {
        cfg.insert("default_profile".into(), toml::Value::String(profile.to_string()));
    }
    save_in(dir, &cfg)
}

/// Profile names in `config.toml` and the default one.
pub fn profiles() -> (Vec<String>, Option<String>) {
    let cfg = load();
    let names = cfg.get("profile").and_then(|v| v.as_table()).map(|t| t.keys().cloned().collect()).unwrap_or_default();
    (names, cfg.get("default_profile").and_then(|v| v.as_str()).map(String::from))
}

/// What `ptxp config get|set` names.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Key {
    ApiUrl,
    WebUrl,
    Region,
    /// The default profile.
    Profile,
    /// Sets api-url and web-url from the lane table.
    Lane,
}

impl Key {
    pub const NAMES: &'static str = "api-url | web-url | region | profile | lane";

    pub fn parse(s: &str) -> Option<Key> {
        match s.trim().to_ascii_lowercase().replace('_', "-").as_str() {
            "api-url" | "url" | "api" => Some(Key::ApiUrl),
            "web-url" | "web" => Some(Key::WebUrl),
            "region" => Some(Key::Region),
            "profile" | "default-profile" => Some(Key::Profile),
            "lane" => Some(Key::Lane),
            _ => None,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Key::ApiUrl => "api-url",
            Key::WebUrl => "web-url",
            Key::Region => "region",
            Key::Profile => "profile",
            Key::Lane => "lane",
        }
    }
}

/// The resolved value (`-` when unset; lane `custom` off the table).
pub fn get(s: &Settings, key: Key) -> String {
    match key {
        Key::ApiUrl => s.api_url.clone(),
        Key::WebUrl => s.web_url.clone(),
        Key::Region => s.region.clone().unwrap_or_else(|| "-".into()),
        Key::Profile => s.profile.clone(),
        Key::Lane => s.lane().map(|l| l.as_str().to_string()).unwrap_or_else(|| "custom".into()),
    }
}

/// `ptxp config set <key> <value>` on `profile`. `-`, `none` or an empty
/// value clears a key (region, web-url).
pub fn set(profile: &str, key: Key, value: &str) -> anyhow::Result<()> {
    set_in(&paths::config_dir(), profile, key, value)
}

pub fn set_in(dir: &Path, profile: &str, key: Key, value: &str) -> anyhow::Result<()> {
    let v = value.trim();
    let clear = v.is_empty() || v == "-" || v.eq_ignore_ascii_case("none");
    match key {
        Key::ApiUrl => {
            if clear {
                set_profile_in(dir, profile, &[("api_url", None), ("web_url", None)], false)?;
            } else {
                let u = check_url(v)?;
                // The old web URL belonged to the old API.
                set_profile_in(dir, profile, &[("api_url", Some(&u)), ("web_url", None)], false)?;
            }
        }
        Key::WebUrl => {
            let u = if clear { None } else { Some(check_url(v)?) };
            set_profile_in(dir, profile, &[("web_url", u.as_deref())], false)?;
        }
        Key::Region => set_profile_in(dir, profile, &[("region", if clear { None } else { Some(v) })], false)?,
        Key::Lane => {
            let l = Lane::parse(v)
                .ok_or_else(|| CliError::new(format!("unknown lane \"{v}\"")).hint("one of: dev | staging | prod").code(2))?;
            set_profile_in(dir, profile, &[("api_url", Some(l.api_url())), ("web_url", Some(l.web_url()))], false)?;
        }
        Key::Profile => {
            if clear || !v.bytes().all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c)) {
                return Err(CliError::new(format!("invalid profile name \"{v}\"")).hint("letters, digits, . _ -").code(2).into());
            }
            let mut cfg = load_for_write_in(dir)?;
            cfg.insert("default_profile".into(), toml::Value::String(v.to_string()));
            save_in(dir, &cfg)?;
        }
    }
    Ok(())
}

fn check_url(v: &str) -> anyhow::Result<String> {
    let u = trim_url(v);
    match url::Url::parse(&u) {
        Ok(p) if matches!(p.scheme(), "https" | "http") && p.host_str().is_some() => Ok(u),
        _ => Err(CliError::new(format!("not a URL: {v}")).hint("e.g. https://api.platinum.dev").code(2).into()),
    }
}

// ── the token ────────────────────────────────────────────────────────────────

/// Where a token came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TokenSource {
    /// `PLATINUM_API_KEY` or `PT_TOKEN`.
    Env(&'static str),
    /// The credentials file.
    Stored,
}

/// `PLATINUM_API_KEY`, `PT_TOKEN`, then the credentials file's `profile = token` line.
pub fn token(profile: &str) -> Option<Secret> {
    token_with_source(profile).map(|(t, _)| t)
}

pub fn token_with_source(profile: &str) -> Option<(Secret, TokenSource)> {
    for k in ["PLATINUM_API_KEY", "PT_TOKEN"] {
        if let Some(v) = std::env::var(k).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty()) {
            return Some((Secret::new(v), TokenSource::Env(k)));
        }
    }
    stored_token(profile).map(|t| (t, TokenSource::Stored))
}

/// Why this login cannot be read, when its files exist but this user may
/// not read them: `credentials unreadable: <path> owned by root`. Something
/// that writes them as another user (the volume files API writes as root)
/// left the box's ptxp signed out, and every message blamed the computer
/// instead (2026-12-29).
pub fn login_problem() -> Option<String> {
    login_problem_in(&paths::config_dir())
}

/// [`login_problem`] for the files in `dir`.
pub fn login_problem_in(dir: &Path) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    for name in ["credentials", "config.toml"] {
        let p = dir.join(name);
        let Ok(m) = std::fs::metadata(&p) else { continue };
        match std::fs::File::open(&p) {
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
                let what = if name == "credentials" { "credentials" } else { "config" };
                return Some(format!("{what} unreadable: {} owned by {}", p.display(), user_name(m.uid())));
            }
            _ => {}
        }
    }
    None
}

/// The fix for [`login_problem`]: the files given back to this user.
pub fn login_fix() -> String {
    let dir = paths::config_dir();
    format!("sudo chown $(id -u):$(id -g) {} {}", dir.join("credentials").display(), dir.join("config.toml").display())
}

/// `root`, a name from /etc/passwd, else `uid N`.
pub fn user_name(uid: u32) -> String {
    if uid == 0 {
        return "root".into();
    }
    std::fs::read_to_string("/etc/passwd")
        .ok()
        .and_then(|t| t.lines().find_map(|l| {
            let f: Vec<&str> = l.split(':').collect();
            (f.len() > 2 && f[2] == uid.to_string()).then(|| f[0].to_string())
        }))
        .unwrap_or_else(|| format!("uid {uid}"))
}

/// The credentials file's token for `profile` (no environment).
pub fn stored_token(profile: &str) -> Option<Secret> {
    stored_token_in(&paths::config_dir(), profile)
}
pub fn stored_token_in(dir: &Path, profile: &str) -> Option<Secret> {
    let text = std::fs::read_to_string(dir.join("credentials")).ok()?;
    parse_credentials(&text).remove(profile).filter(|t| !t.is_empty()).map(Secret::new)
}

/// The credentials file: `name = value` lines.
pub fn parse_credentials(text: &str) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for line in text.lines() {
        let line = line.trim();
        let Some((k, v)) = line.split_once('=') else { continue };
        let k = k.trim_end();
        let v = v.trim_start();
        // pt's `^([\w.-]+)\s*=\s*(.+)$`.
        if k.is_empty() || v.is_empty() || !k.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '.' || c == '-') {
            continue;
        }
        out.insert(k.to_string(), v.to_string());
    }
    out
}

/// The file [`parse_credentials`] reads.
pub fn render_credentials(map: &BTreeMap<String, String>) -> String {
    let mut s = String::new();
    for (k, v) in map {
        s.push_str(k);
        s.push_str(" = ");
        s.push_str(v);
        s.push('\n');
    }
    s
}

/// Store a login (0600, written atomically). `ptxp login` only.
pub fn store_token(profile: &str, token: &Secret) -> std::io::Result<PathBuf> {
    store_token_in(&paths::config_dir(), profile, token)
}

pub fn store_token_in(dir: &Path, profile: &str, token: &Secret) -> std::io::Result<PathBuf> {
    let path = dir.join("credentials");
    // Every other profile's key stays: an unreadable file is an error, never
    // rewritten with this one login.
    let mut map = parse_credentials(&super::state::read_for_write(
        &path,
        super::state::Kind::Lines,
    )?);
    let t = token.expose().trim();
    if t.is_empty() || t.contains(['\n', '\r']) {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "an API key is one line"));
    }
    map.insert(profile.to_string(), t.to_string());
    write_atomic(&path, render_credentials(&map).as_bytes(), 0o600)?;
    Ok(path)
}

/// Remove `profile`'s stored token. True when there was one.
pub fn delete_token(profile: &str) -> std::io::Result<bool> {
    delete_token_in(&paths::config_dir(), profile)
}

pub fn delete_token_in(dir: &Path, profile: &str) -> std::io::Result<bool> {
    let path = dir.join("credentials");
    let text = super::state::read_for_write(&path, super::state::Kind::Lines)?;
    if text.is_empty() {
        return Ok(false);
    }
    let mut map = parse_credentials(&text);
    if map.remove(profile).is_none() {
        return Ok(false);
    }
    write_atomic(&path, render_credentials(&map).as_bytes(), 0o600)?;
    Ok(true)
}

/// Who a file written as `euid` should belong to: as root, the user who
/// owns the file it replaces, else the user who owns its directory. A
/// user's login written by `sudo ptxp …` stays (or becomes again) theirs,
/// never root's: root's, the user's own ptxp cannot read it and is signed
/// out (2026-12-29). Root's own files stay root's.
pub fn owner_to_keep(euid: u32, existing: Option<(u32, u32)>, dir: Option<(u32, u32)>) -> Option<(u32, u32)> {
    if euid != 0 {
        return None;
    }
    let user = |o: Option<(u32, u32)>| o.filter(|(uid, _)| *uid != 0);
    user(existing).or(user(dir))
}

/// Write `path` through a temp file in the same directory, renamed over it,
/// created with `mode` (so a 0600 file is never readable, even briefly).
/// The directory is made 0700 when missing. As root, the file keeps its
/// owner ([`owner_to_keep`]).
pub fn write_atomic(path: &Path, data: &[u8], mode: u32) -> std::io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
    let dir = path.parent().unwrap_or(Path::new("."));
    if !dir.exists() {
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
    }
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tmp = dir.join(format!(".{name}.{}.tmp", super::util::rand_hex(6)));
    let res = (|| {
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(mode).open(&tmp)?;
        f.write_all(data)?;
        // The umask may have narrowed it; never widened.
        f.set_permissions(std::fs::Permissions::from_mode(mode))?;
        {
            use std::os::unix::fs::MetadataExt;
            let owner = |p: &Path| std::fs::metadata(p).ok().map(|m| (m.uid(), m.gid()));
            // SAFETY: plain query.
            if let Some((uid, gid)) = owner_to_keep(unsafe { libc::geteuid() }, owner(path), owner(dir)) {
                // Best effort: a mount that refuses chown still gets the write.
                let _ = std::os::unix::fs::fchown(&f, Some(uid), Some(gid));
            }
        }
        f.sync_all()?;
        std::fs::rename(&tmp, path)
    })();
    if res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn env(pairs: &'static [(&'static str, &'static str)]) -> impl Fn(&str) -> Option<String> {
        move |k| pairs.iter().find(|(n, _)| *n == k).map(|(_, v)| v.to_string())
    }
    fn cfg(s: &str) -> toml::Table {
        s.parse().unwrap()
    }

    #[test]
    fn a_login_written_as_root_stays_the_users() {
        let (dev, root) = (Some((1000, 1000)), Some((0, 0)));
        assert_eq!(owner_to_keep(0, dev, dev), dev, "sudo ptxp keeps the user's file theirs");
        assert_eq!(owner_to_keep(0, None, dev), dev, "a new file in the user's folder is theirs");
        assert_eq!(owner_to_keep(0, root, dev), dev, "one root took is given back");
        assert_eq!(owner_to_keep(0, root, root), None, "root's own login stays root's");
        assert_eq!(owner_to_keep(1000, root, dev), None, "only root changes an owner");
    }

    /// As root for real (CI runs as a user: there it is the decision above).
    #[test]
    fn write_atomic_as_root_keeps_the_folders_owner() {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: plain query.
        if unsafe { libc::geteuid() } != 0 {
            return;
        }
        let d = tempfile::tempdir().unwrap();
        std::os::unix::fs::chown(d.path(), Some(65534), Some(65534)).unwrap();
        let p = d.path().join("credentials");
        write_atomic(&p, b"default = x\n", 0o600).unwrap();
        let m = std::fs::metadata(&p).unwrap();
        assert_eq!((m.uid(), m.gid(), m.mode() & 0o777), (65534, 65534, 0o600));
    }

    /// The login is there but not this user's to read: said, with whose it is.
    #[test]
    fn an_unreadable_login_says_whose_it_is() {
        // SAFETY: plain query. Root reads anything: nothing to see there.
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let d = tempfile::tempdir().unwrap();
        assert_eq!(login_problem_in(d.path()), None, "no login: nothing unreadable");
        let p = d.path().join("credentials");
        std::fs::write(&p, "default = x\n").unwrap();
        assert_eq!(login_problem_in(d.path()), None);
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o000)).unwrap();
        // SAFETY: plain query.
        let me = user_name(unsafe { libc::getuid() });
        assert_eq!(login_problem_in(d.path()), Some(format!("credentials unreadable: {} owned by {me}", p.display())));
        assert_eq!(user_name(0), "root");
    }

    #[test]
    fn web_urls() {
        assert_eq!(default_web_url("https://api.platinum.dev/"), "https://platinum.dev");
        assert_eq!(default_web_url("https://api-dev.platinum.dev"), "https://dev.platinum.dev");
        assert_eq!(default_web_url("https://api-staging.platinum.dev"), "https://staging.platinum.dev");
        assert_eq!(default_web_url("https://api.preview.example.com"), "https://preview.example.com");
        assert_eq!(default_web_url("https://api-x.example.com"), "https://x.example.com");
        assert_eq!(default_web_url("http://localhost:8080"), "http://localhost:8080");
    }

    #[test]
    fn lanes() {
        assert_eq!(Lane::parse("Production"), Some(Lane::Prod));
        assert_eq!(Lane::parse("dev"), Some(Lane::Dev));
        assert_eq!(Lane::parse("qa"), None);
        assert_eq!(Lane::of("https://api-staging.platinum.dev/"), Some(Lane::Staging));
        assert_eq!(Lane::of("https://api.example.com"), None);
        for l in Lane::ALL {
            assert_eq!(default_web_url(l.api_url()), l.web_url());
        }
    }

    #[test]
    fn precedence() {
        let c = cfg(r#"
default_profile = "work"
[profile.work]
api_url = "https://api-staging.platinum.dev/"
web_url = "https://preview.platinum.dev"
region = "eu-west"
[profile.default]
api_url = "https://api.platinum.dev"
"#);
        let none = env(&[]);
        let s = resolve_from(&Overrides::default(), &none, &c);
        assert_eq!(s.profile, "work");
        assert_eq!(s.api_url, "https://api-staging.platinum.dev");
        assert_eq!(s.web_url, "https://preview.platinum.dev");
        assert_eq!(s.region.as_deref(), Some("eu-west"));
        assert_eq!(s.lane(), Some(Lane::Staging));

        // The env picks the profile; a flag beats the env.
        let e = env(&[("PLATINUM_PROFILE", "default")]);
        assert_eq!(resolve_from(&Overrides::default(), &e, &c).profile, "default");
        let o = Overrides { profile: Some("work".into()), ..Default::default() };
        assert_eq!(resolve_from(&o, &e, &c).profile, "work");

        // PT_API_URL overrides the profile, and the web follows that API.
        let e = env(&[("PT_API_URL", "https://api-dev.platinum.dev")]);
        let s = resolve_from(&Overrides::default(), &e, &c);
        assert_eq!((s.api_url.as_str(), s.web_url.as_str()), ("https://api-dev.platinum.dev", "https://dev.platinum.dev"));
        // PLATINUM_API_URL wins over PT_API_URL.
        let e = env(&[("PT_API_URL", "https://a.example.com"), ("PLATINUM_API_URL", "https://b.example.com")]);
        assert_eq!(resolve_from(&Overrides::default(), &e, &c).api_url, "https://b.example.com");

        // --lane, and a flag URL over the lane.
        let o = Overrides { lane: Some(Lane::Prod), ..Default::default() };
        let s = resolve_from(&o, &none, &c);
        assert_eq!((s.api_url.as_str(), s.web_url.as_str()), ("https://api.platinum.dev", "https://platinum.dev"));
        let o = Overrides { lane: Some(Lane::Prod), api_url: Some("http://localhost:3000/".into()), ..Default::default() };
        assert_eq!(resolve_from(&o, &none, &c).api_url, "http://localhost:3000");

        // PLATINUM_WEB_URL and PLATINUM_REGION beat everything.
        let e = env(&[("PLATINUM_WEB_URL", "https://w.example.com/"), ("PLATINUM_REGION", "us-east")]);
        let s = resolve_from(&Overrides::default(), &e, &c);
        assert_eq!((s.web_url.as_str(), s.region.as_deref()), ("https://w.example.com", Some("us-east")));

        // Nothing at all: the defaults.
        let s = resolve_from(&Overrides::default(), &none, &toml::Table::new());
        assert_eq!(s, Settings { profile: "default".into(), api_url: DEFAULT_API_URL.into(), web_url: "https://platinum.dev".into(), region: None });
        // Empty env values count as unset.
        let e = env(&[("PLATINUM_PROFILE", ""), ("PT_API_URL", " ")]);
        assert_eq!(resolve_from(&Overrides::default(), &e, &toml::Table::new()).api_url, DEFAULT_API_URL);
    }

    #[test]
    fn credentials_file() {
        let m = parse_credentials("default = pt_live_a_b\n  work=pt_live_c  \n# comment\nbad line\n=x\nk.e-y_1 = v = w\nsp ace = x\n");
        assert_eq!(m.get("default").map(String::as_str), Some("pt_live_a_b"));
        assert_eq!(m.get("work").map(String::as_str), Some("pt_live_c"));
        assert_eq!(m.get("k.e-y_1").map(String::as_str), Some("v = w"));
        assert_eq!(m.len(), 3);
        assert_eq!(parse_credentials(&render_credentials(&m)), m);
    }

    #[test]
    fn store_and_delete_tokens() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().join("platinum");
        let p = store_token_in(&dir, "default", &Secret::new("pt_live_one")).unwrap();
        store_token_in(&dir, "work", &Secret::new(" pt_live_two \n")).unwrap();
        assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "default = pt_live_one\nwork = pt_live_two\n");
        assert_eq!(stored_token_in(&dir, "work").unwrap().expose(), "pt_live_two");
        assert!(store_token_in(&dir, "x", &Secret::new("a\nb")).is_err());
        assert!(delete_token_in(&dir, "default").unwrap());
        assert!(!delete_token_in(&dir, "default").unwrap());
        assert!(stored_token_in(&dir, "default").is_none());
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "work = pt_live_two\n");
        // No temp files left behind.
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
    }

    #[test]
    fn profile_patches_keep_unknown_keys() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        std::fs::write(dir.join("config.toml"), "[profile.default]\noutput = \"json\"\napi_url = \"https://old.example.com\"\n").unwrap();
        set_profile_in(dir, "default", &[("api_url", Some("https://api.platinum.dev")), ("web_url", None)], false).unwrap();
        let c = load_in(dir);
        assert_eq!(c["default_profile"].as_str(), Some("default"));
        assert_eq!(c["profile"]["default"]["output"].as_str(), Some("json"));
        assert_eq!(c["profile"]["default"]["api_url"].as_str(), Some("https://api.platinum.dev"));
        // A second profile does not take the default.
        set_profile_in(dir, "work", &[("region", Some("eu-west"))], false).unwrap();
        assert_eq!(load_in(dir)["default_profile"].as_str(), Some("default"));
        let text = std::fs::read_to_string(dir.join("config.toml")).unwrap();
        assert!(text.contains("[profile.work]"), "{text}");
    }

    #[test]
    fn config_set_get() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        let none = env(&[]);
        set_in(dir, "default", Key::Lane, "staging").unwrap();
        let s = resolve_from(&Overrides::default(), &none, &load_in(dir));
        assert_eq!(get(&s, Key::Lane), "staging");
        assert_eq!(get(&s, Key::WebUrl), "https://staging.platinum.dev");
        set_in(dir, "default", Key::ApiUrl, "https://api.example.com/").unwrap();
        let s = resolve_from(&Overrides::default(), &none, &load_in(dir));
        assert_eq!((s.api_url.as_str(), s.web_url.as_str()), ("https://api.example.com", "https://example.com"));
        assert_eq!(get(&s, Key::Lane), "custom");
        set_in(dir, "default", Key::Region, "eu-west").unwrap();
        set_in(dir, "default", Key::Region, "-").unwrap();
        assert_eq!(get(&resolve_from(&Overrides::default(), &none, &load_in(dir)), Key::Region), "-");
        set_in(dir, "work", Key::Profile, "work").unwrap();
        assert_eq!(resolve_from(&Overrides::default(), &none, &load_in(dir)).profile, "work");
        assert!(set_in(dir, "default", Key::Lane, "qa").is_err());
        assert!(set_in(dir, "default", Key::ApiUrl, "ftp://x").is_err());
        assert!(set_in(dir, "default", Key::Profile, "a b").is_err());
        assert_eq!(Key::parse("api_url"), Some(Key::ApiUrl));
        assert_eq!(Key::parse("web"), Some(Key::WebUrl));
        assert_eq!(Key::parse("nope"), None);
    }
}
