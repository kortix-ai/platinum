//! Developer CLIs the box installs as Linux builds when this computer has
//! them or a moved repo needs them (docs/internal/ptxp-devflow-kortix.md
//! section 4): the home move skips Mach-O binaries, so `~/.local/bin/kortix`
//! does not come along, and company's `kortix validate` and suna's browser
//! checks need one on the box. Only names and versions are read here.

use crate::repos::RepoPlan;
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct BoxTool {
    pub name: &'static str,
    /// The version this computer runs; None: the latest release.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// `on this computer`, or the repo that needs it.
    pub why: String,
}

/// (name, files in a repo that say it needs the tool, where else it lives here).
const TOOLS: &[(&str, &[&str], &[&str])] = &[
    // The kortix CLI: company's `kortix validate` (kortix.yaml at its root).
    ("kortix", &["kortix.yaml"], &[".local/bin/kortix", ".kortix/kortix"]),
    // agent-browser: the agents' browser checks (company's agent-browser.json).
    ("agent-browser", &["agent-browser.json"], &[]),
];

/// The first `x.y.z` in a `--version` line (`  Kortix CLI  v0.14.7`, `agent-browser 0.38.1`).
pub fn parse_version(s: &str) -> Option<String> {
    s.split(|c: char| !(c.is_ascii_digit() || c == '.')).find(|w| w.split('.').count() == 3 && w.split('.').all(|p| !p.is_empty())).map(str::to_string)
}

fn local(home: &Path, name: &str, extra: &[&str]) -> Option<PathBuf> {
    crate::sys::which(name).or_else(|| extra.iter().map(|e| home.join(e)).find(|p| p.is_file()))
}

fn semver(v: &str) -> (u64, u64, u64) {
    let mut p = v.split('.').map(|x| x.parse::<u64>().unwrap_or(0));
    (p.next().unwrap_or(0), p.next().unwrap_or(0), p.next().unwrap_or(0))
}

/// An npm global install of `name` under a node manager's prefix that a
/// non-interactive PATH does not have (`~/.nvm/versions/node/*`, `~/.npm-global`,
/// `~/.volta/tools/image/node/*`): the newest version, read from its
/// `package.json` (nothing is run). The kortix Mac's agent-browser 0.38.1
/// is under nvm, and the box got 0.34.0 (round 2, finding 3).
fn node_global(home: &Path, name: &str) -> Option<String> {
    let mut prefixes: Vec<PathBuf> = vec![home.join(".npm-global"), home.join(".local")];
    for d in [".nvm/versions/node", ".volta/tools/image/node"] {
        if let Ok(rd) = std::fs::read_dir(home.join(d)) {
            prefixes.extend(rd.flatten().map(|e| e.path()));
        }
    }
    prefixes
        .iter()
        .filter(|p| p.join("bin").join(name).exists())
        .filter_map(|p| std::fs::read_to_string(p.join("lib/node_modules").join(name).join("package.json")).ok())
        .filter_map(|t| serde_json::from_str::<serde_json::Value>(&t).ok()?.get("version")?.as_str().and_then(parse_version))
        .max_by_key(|v| semver(v))
}

/// Of several installs on this computer, the newest version.
fn newest(a: Option<String>, b: Option<String>) -> Option<String> {
    match (a, b) {
        (Some(a), Some(b)) => Some(if semver(&b) > semver(&a) { b } else { a }),
        (a, b) => a.or(b),
    }
}

/// What the box should get: each tool this computer has (its version) or a
/// moved repo needs (the latest). `PTXP_NO_TOOLS=1`: none.
pub fn for_box(home: &Path, repos: &[&RepoPlan]) -> Vec<BoxTool> {
    if std::env::var("PTXP_NO_TOOLS").is_ok_and(|v| !v.is_empty() && v != "0") {
        return Vec::new();
    }
    let mut out = Vec::new();
    for (name, markers, extra) in TOOLS {
        let here = local(home, name, extra);
        // Always looked at, not only when PATH has nothing: a ptxp started
        // from a non-interactive context (Homebrew first on PATH) found
        // Homebrew's agent-browser 0.34.0 and shadowed nvm's 0.38.1, the one
        // the user's login shell runs (kortix parity round 3).
        let global = node_global(home, name);
        let needed = repos.iter().find(|r| r.worktree_of.is_none() && markers.iter().any(|m| r.path.join(m).is_file()));
        let why = match (&here, needed) {
            (Some(_), _) => "on this computer".to_string(),
            (None, _) if global.is_some() => "on this computer".to_string(),
            (None, Some(r)) => format!("{} needs it", r.name),
            (None, None) => continue,
        };
        let on_path = here.and_then(|p| crate::sys::run(&p.to_string_lossy(), &["--version"], None, Duration::from_secs(5), true)).and_then(|o| parse_version(&String::from_utf8_lossy(&o)));
        let version = newest(on_path, global);
        out.push(BoxTool { name, version, why });
    }
    out
}

/// As dev, best effort, each line logged to `/tmp/ptxp-clis.log`: the
/// kortix CLI from suna's GitHub release (`kortix-linux-<arch>`, checked
/// against the release's SHA256SUMS; this computer's version, else the
/// latest) into `/opt/pt/bin`; agent-browser through npm, then its browser.
pub fn install_lines(tools: &[BoxTool]) -> String {
    let mut s = String::new();
    for t in tools {
        let v = t.version.as_deref().unwrap_or("");
        match t.name {
            "kortix" => s.push_str(&format!(
                r#"kx() {{ a=$(uname -m | sed 's/x86_64/x64/; s/aarch64/arm64/'); t=$(mktemp -d) || return 1
  curl -fsSL "$1/SHA256SUMS" -o "$t/SUMS" && curl -fsSL "$1/kortix-linux-$a" -o "$t/kortix-linux-$a" \
    && (cd "$t" && grep -E "[[:space:]](\./)?kortix-linux-$a\$" SUMS | sed 's#\./##' | sha256sum -c --quiet -) \
    && install -m 755 "$t/kortix-linux-$a" /opt/pt/bin/kortix; r=$?; rm -rf "$t"; return $r; }}
V='{v}'; if [ -x /opt/pt/bin/kortix ] && {{ [ -z "$V" ] || /opt/pt/bin/kortix --version 2>/dev/null | grep -q "v$V\$"; }}; then :; else {{ [ -n "$V" ] && kx "https://github.com/kortix-ai/suna/releases/download/v$V"; }} || kx https://github.com/kortix-ai/suna/releases/latest/download || echo "ptxp: kortix CLI not installed" >>/tmp/ptxp-clis.log; fi
"#
            )),
            // Kept when it is this computer's version (or any, with none
            // asked for); else installed at it: an image's older copy is
            // replaced, not kept.
            "agent-browser" => s.push_str(&format!(
                r#"V='{v}'; if command -v agent-browser >/dev/null 2>&1 && {{ [ -z "$V" ] || agent-browser --version 2>/dev/null | grep -qE "(^|[^0-9.])$V([^0-9.]|\$)"; }}; then :; else {{ npm install -g --no-fund --no-audit "agent-browser@${{V:-latest}}" >>/tmp/ptxp-clis.log 2>&1 && agent-browser install >>/tmp/ptxp-clis.log 2>&1; }} || echo 'ptxp: agent-browser not installed' >>/tmp/ptxp-clis.log; fi
"#
            )),
            _ => {}
        }
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_and_needs() {
        assert_eq!(parse_version("  Kortix CLI  v0.14.7\n").as_deref(), Some("0.14.7"));
        assert_eq!(parse_version("agent-browser 0.38.1").as_deref(), Some("0.38.1"));
        assert_eq!(parse_version("no version"), None);
        let r = tempfile::tempdir().unwrap();
        std::fs::write(r.path().join("kortix.yaml"), "x: 1\n").unwrap();
        let p = RepoPlan { path: r.path().to_path_buf(), name: "company".into(), ..Default::default() };
        let h = tempfile::tempdir().unwrap();
        let t = for_box(h.path(), &[&p]);
        let k = t.iter().find(|t| t.name == "kortix").expect("kortix for kortix.yaml");
        if k.why != "on this computer" {
            assert_eq!((k.version.as_deref(), k.why.as_str()), (None, "company needs it"));
        }
        let s = install_lines(&t);
        assert!(s.contains("sha256sum -c") && s.contains("/opt/pt/bin/kortix"));
        let o = std::process::Command::new("bash").arg("-n").arg("-c").arg(&s).output().unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    }

    /// agent-browser under nvm (not on PATH) is found at its newest version,
    /// and the box replaces an older copy instead of keeping it.
    #[test]
    fn a_node_managers_global_install_is_this_computers_version() {
        let h = tempfile::tempdir().unwrap();
        for v in ["0.36.0", "0.38.1", "0.9.9"] {
            let p = h.path().join(format!(".nvm/versions/node/v22.{v}"));
            std::fs::create_dir_all(p.join("bin")).unwrap();
            std::fs::create_dir_all(p.join("lib/node_modules/agent-browser")).unwrap();
            std::fs::write(p.join("bin/agent-browser"), "").unwrap();
            std::fs::write(p.join("lib/node_modules/agent-browser/package.json"), format!("{{\"name\":\"agent-browser\",\"version\":\"{v}\"}}")).unwrap();
        }
        assert_eq!(node_global(h.path(), "agent-browser").as_deref(), Some("0.38.1"));
        // Homebrew's older copy first on PATH does not shadow nvm's newer one.
        assert_eq!(newest(Some("0.34.0".into()), Some("0.38.1".into())).as_deref(), Some("0.38.1"));
        assert_eq!(newest(Some("0.40.0".into()), Some("0.38.1".into())).as_deref(), Some("0.40.0"));
        assert_eq!(newest(None, Some("0.38.1".into())).as_deref(), Some("0.38.1"));
        assert_eq!(newest(Some("0.34.0".into()), None).as_deref(), Some("0.34.0"));
        let s = install_lines(&[BoxTool { name: "agent-browser", version: Some("0.38.1".into()), why: "on this computer".into() }]);
        let fake = tempfile::tempdir().unwrap();
        let bin = fake.path().join("agent-browser");
        std::fs::write(&bin, "#!/bin/sh\necho \"agent-browser $FAKE_V\"\n").unwrap();
        std::fs::write(fake.path().join("npm"), "#!/bin/sh\necho npm >> \"$NPM_LOG\"\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        for f in ["agent-browser", "npm"] {
            std::fs::set_permissions(fake.path().join(f), std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let log = fake.path().join("npm.log");
        let run = |have: &str| {
            let _ = std::fs::remove_file(&log);
            let path = format!("{}:/usr/bin:/bin", fake.path().display());
            std::process::Command::new("bash").arg("-c").arg(&s).env("PATH", path).env("FAKE_V", have).env("NPM_LOG", &log).status().unwrap();
            log.exists()
        };
        assert!(run("0.34.0"), "an older copy is replaced");
        assert!(!run("0.38.1"), "the same version is kept");
        assert!(run("0.38.10"), "a prefix is not the version");
    }
}
