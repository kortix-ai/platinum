//! Which ptxp this is: its version, commit and target (build.rs stamps
//! them). DESIGN.md "Releases": a release is `ptxp-v<major>.<minor>.<build>`,
//! the build number being the commit's count on the release line, so a
//! later build is a larger version; `ptxp --version` prints
//! `ptxp 0.2.3790 (808b1984b6c3, aarch64-macos)`.
//!
//! Every binary also carries [`STAMP`], which reads the same from its bytes:
//! box setup checks that a Linux build it found (or downloaded) is this
//! build before it sends it to a box, without running it.

/// `<major>.<minor>.<build number>`.
pub const VERSION: &str = env!("PTXP_BUILD_VERSION");
/// The commit, 40 hex ("unknown" for a build outside git).
pub const SHA: &str = env!("PTXP_BUILD_SHA");
/// The target triple this binary was built for.
pub const TARGET: &str = env!("PTXP_TARGET");

/// `PTXP-BUILD:<sha>:<version>;` in the binary's bytes ([`Build::of_binary`]).
static STAMP: &str = concat!("\0PTXP-BUILD:", env!("PTXP_BUILD_SHA"), ":", env!("PTXP_BUILD_VERSION"), ";\0");
const STAMP_TAG: &[u8] = b"PTXP-BUILD:";

/// A ptxp build: its version and (when known) its commit.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct Build {
    pub version: String,
    /// Full or abbreviated (`--version` shows 12); None when unknown.
    pub sha: Option<String>,
}

fn semver(v: &str) -> Option<(u64, u64, u64)> {
    let core = v.split(['-', '+']).next()?;
    let mut it = core.split('.').map(|p| p.parse::<u64>().ok());
    let t = (it.next()??, it.next()??, it.next()??);
    it.next().is_none().then_some(t)
}

fn hex_sha(s: &str) -> Option<String> {
    (s.len() >= 7 && s.len() <= 40 && s.bytes().all(|b| b.is_ascii_hexdigit())).then(|| s.to_ascii_lowercase())
}

impl Build {
    /// This binary.
    pub fn this() -> Build {
        // Through the stamp, so it is in every binary (the linker keeps what is used).
        let s = std::hint::black_box(STAMP);
        Build::from_stamp(s.trim_matches('\0').as_bytes()).unwrap_or(Build { version: VERSION.into(), sha: hex_sha(SHA) })
    }

    /// `ptxp 0.2.3790 (808b1984b6c3, x86_64-linux)`, and an older build's
    /// `ptxp 0.1.1 (x86_64-linux)` (no commit).
    pub fn parse_version_line(line: &str) -> Option<Build> {
        let rest = line.trim().lines().next()?.strip_prefix("ptxp ")?;
        let (version, more) = rest.split_once(' ').unwrap_or((rest, ""));
        semver(version)?;
        let first = more.trim().trim_start_matches('(').split([',', ')', ' ']).next().unwrap_or("");
        Some(Build { version: version.to_string(), sha: hex_sha(first) })
    }

    /// The build a ptxp binary's bytes say it is (its [`STAMP`]); None for
    /// a build from before stamps, or one with no commit.
    pub fn of_binary(bytes: &[u8]) -> Option<Build> {
        let mut at = 0;
        while let Some(i) = find(&bytes[at..], STAMP_TAG) {
            let start = at + i;
            if let Some(b) = Build::from_stamp(&bytes[start..bytes.len().min(start + 128)]) {
                return Some(b);
            }
            at = start + STAMP_TAG.len();
        }
        None
    }

    /// `PTXP-BUILD:<40 hex>:<version>;`
    fn from_stamp(s: &[u8]) -> Option<Build> {
        let s = s.strip_prefix(STAMP_TAG)?;
        let sha = std::str::from_utf8(s.get(..40)?).ok().and_then(hex_sha).filter(|h| h.len() == 40)?;
        let rest = s.get(40..)?.strip_prefix(b":")?;
        let end = rest.iter().position(|&b| b == b';')?;
        let version = std::str::from_utf8(&rest[..end]).ok()?;
        semver(version)?;
        Some(Build { version: version.to_string(), sha: Some(sha) })
    }

    /// The version, compared as numbers (0.2.10 > 0.2.9; 0.1.1 < 0.2.0).
    pub fn key(&self) -> (u64, u64, u64) {
        semver(&self.version).unwrap_or_default()
    }

    /// A larger version than `other`.
    pub fn newer_than(&self, other: &Build) -> bool {
        self.key() > other.key()
    }

    /// The same commit (one sha may be the other's abbreviation).
    pub fn same_commit(&self, other: &Build) -> bool {
        match (&self.sha, &other.sha) {
            (Some(a), Some(b)) => a.starts_with(b.as_str()) || b.starts_with(a.as_str()),
            _ => false,
        }
    }

    /// `0.2.3790 (808b1984b6c3)`.
    pub fn label(&self) -> String {
        match &self.sha {
            Some(s) => format!("{} ({})", self.version, &s[..s.len().min(12)]),
            None => self.version.clone(),
        }
    }
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    let first = needle[0];
    let mut i = 0;
    while i + needle.len() <= hay.len() {
        match hay[i..].iter().position(|&b| b == first) {
            Some(p) => i += p,
            None => return None,
        }
        if hay[i..].starts_with(needle) {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// `ptxp --version`: `ptxp 0.2.3790 (808b1984b6c3, aarch64-macos)`.
pub fn version_line() -> String {
    let b = Build::this();
    let sha = b.sha.as_deref().map(|s| format!("{}, ", &s[..12.min(s.len())])).unwrap_or_default();
    format!("ptxp {} ({sha}{}-{})", b.version, std::env::consts::ARCH, std::env::consts::OS)
}

/// [`version_line`] without `ptxp `: what clap's `--version` prints after the name.
pub fn version_text() -> &'static str {
    static V: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    V.get_or_init(|| version_line().trim_start_matches("ptxp ").to_string())
}

// ── the daily update check ──────────────────────────────────────────────────

/// How often a computer asks whether a newer ptxp is out.
pub const UPDATE_EVERY: std::time::Duration = std::time::Duration::from_secs(24 * 3600);

/// When this computer last asked (its mtime).
pub fn update_stamp() -> std::path::PathBuf {
    crate::paths::state_dir().join("update-check")
}

/// No automatic update: `PTXP_NO_UPDATE=1`, CI, a box (box setup gives a
/// box its build), or a build outside git (a checkout's own build).
pub fn auto_update_off() -> bool {
    let set = |k: &str| std::env::var(k).is_ok_and(|v| !v.is_empty() && v != "0");
    set("PTXP_NO_UPDATE") || set("CI") || (cfg!(target_os = "linux") && std::path::Path::new(crate::spec::BOX_NAME_FILE).exists()) || Build::this().sha.is_none()
}

/// The check is due: never asked, or longer ago than [`UPDATE_EVERY`].
pub fn update_due() -> bool {
    if auto_update_off() {
        return false;
    }
    match std::fs::metadata(update_stamp()).and_then(|m| m.modified()) {
        Ok(t) => t.elapsed().map(|e| e >= UPDATE_EVERY).unwrap_or(true),
        Err(_) => true,
    }
}

/// Asked now (before the answer: one check per day even when it fails).
pub fn mark_update_checked() {
    let p = update_stamp();
    if let Some(d) = p.parent() {
        let _ = std::fs::create_dir_all(d);
    }
    let _ = std::fs::write(&p, format!("{}\n", VERSION));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_lines_parse() {
        let b = Build::parse_version_line("ptxp 0.2.3790 (808b1984b6c3, x86_64-linux)\n").unwrap();
        assert_eq!((b.version.as_str(), b.sha.as_deref()), ("0.2.3790", Some("808b1984b6c3")));
        let old = Build::parse_version_line("ptxp 0.1.1 (x86_64-linux)").unwrap();
        assert_eq!((old.version.as_str(), old.sha.as_deref()), ("0.1.1", None));
        assert!(b.newer_than(&old) && !old.newer_than(&b));
        assert_eq!(Build::parse_version_line("ptxp 0.2.0"), Some(Build { version: "0.2.0".into(), sha: None }));
        for bad in ["", "ptxp", "ptxp x.y.z (a)", "sh: ptxp: not found", "ptxp 1.2 (x)"] {
            assert_eq!(Build::parse_version_line(bad), None, "{bad}");
        }
        // Numbers, not text: 0.2.10 is after 0.2.9.
        let v = |s: &str| Build { version: s.into(), sha: None };
        assert!(v("0.2.10").newer_than(&v("0.2.9")));
        assert!(v("1.0.0").newer_than(&v("0.99.99")));
        assert!(!v("0.2.5").newer_than(&v("0.2.5")));
        // This build's own line reads back as itself.
        let me = Build::parse_version_line(&version_line()).unwrap();
        assert_eq!(me.version, VERSION);
        assert!(me.sha.is_none() || me.same_commit(&Build::this()));
    }

    #[test]
    fn a_binary_says_which_build_it_is() {
        let sha = "808b1984b6c3aa00bb11cc22dd33ee44ff556677";
        let mut bin = b"\x7fELF....PTXP-BUILD:\0 the needle itself, then junk PTXP-BUILD:nothex".to_vec();
        bin.extend_from_slice(format!("\0PTXP-BUILD:{sha}:0.2.3790;\0more").as_bytes());
        let b = Build::of_binary(&bin).unwrap();
        assert_eq!(b, Build { version: "0.2.3790".into(), sha: Some(sha.into()) });
        assert!(b.same_commit(&Build { version: "0.2.3790".into(), sha: Some("808b1984b6c3".into()) }));
        assert!(!b.same_commit(&Build { version: "0.2.3790".into(), sha: Some("aaaaaaaaaaaa".into()) }));
        assert_eq!(Build::of_binary(b"\x7fELF an old build"), None);
        assert_eq!(b.label(), "0.2.3790 (808b1984b6c3)");
        // This very test binary carries this build's stamp.
        if let Some(me) = Build::this().sha {
            let exe = std::fs::read(std::env::current_exe().unwrap()).unwrap();
            assert_eq!(Build::of_binary(&exe).and_then(|b| b.sha), Some(me));
        }
    }
}
