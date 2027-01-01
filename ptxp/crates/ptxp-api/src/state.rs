//! This computer's own ptxp files (config.toml, credentials, ptxp.toml,
//! boxes.json, link.json): never the reason a command fails or a window
//! hangs, and never silently overwritten.
//!
//! - A file that does not parse (half written, hand-edited, binary junk, a
//!   folder where a file belongs) is moved aside as `<name>.corrupt-<time>`,
//!   kept for the user, and the defaults are used. The run says so once,
//!   in one line ([`take_notices`]), naming where the copy is.
//! - A file that cannot be read (permissions) is left alone; a writer that
//!   would replace it refuses ([`read_for_write`]) instead of writing the
//!   defaults over what the user has, and says how to fix it.
//! - ptxp.toml's `[hook] paths` survive its corruption: the shell's own
//!   `hook-paths` list (compiled from them) still names every folder, and
//!   the new ptxp.toml starts with them.
//!
//! [`check`] runs once per command on this computer, before anything reads
//! these files, so every reader downstream sees a good file or none.
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

static NOTICES: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// What this run had to do to the files, one line each (drained).
pub fn take_notices() -> Vec<String> {
    std::mem::take(&mut *NOTICES.lock().unwrap_or_else(|e| e.into_inner()))
}

fn notice(s: String) {
    NOTICES.lock().unwrap_or_else(|e| e.into_inner()).push(s);
}

/// How a file is checked.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Toml,
    /// A JSON object.
    Json,
    /// `name = value` lines (UTF-8).
    Lines,
}

/// The files [`check`] looks at, in `dir` (the platinum config folder).
pub const FILES: [(&str, Kind); 5] = [
    ("config.toml", Kind::Toml),
    ("credentials", Kind::Lines),
    ("ptxp.toml", Kind::Toml),
    ("boxes.json", Kind::Json),
    ("link.json", Kind::Json),
];

/// What [`inspect`] found.
#[derive(Debug, PartialEq, Eq)]
pub enum Health {
    Missing,
    Good,
    /// Does not parse: the reason.
    Corrupt(String),
    /// Cannot be read: the OS's reason.
    Unreadable(String),
}

/// Whether `path` is a good `kind` file.
pub fn inspect(path: &Path, kind: Kind) -> Health {
    let meta = match std::fs::symlink_metadata(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Health::Missing,
        Err(e) => return Health::Unreadable(e.to_string()),
        Ok(m) => m,
    };
    if meta.is_dir() {
        return Health::Corrupt("a folder where a file belongs".into());
    }
    let bytes = match std::fs::read(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Health::Missing,
        Err(e) if e.raw_os_error() == Some(libc::EISDIR) => {
            return Health::Corrupt("a folder where a file belongs".into())
        }
        Err(e) => return Health::Unreadable(e.to_string()),
        Ok(b) => b,
    };
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return Health::Corrupt("not text".into());
    };
    if text.contains('\0') {
        return Health::Corrupt("not text (zero bytes: a write cut short?)".into());
    }
    match kind {
        Kind::Toml => match text.parse::<toml::Table>() {
            Ok(_) => Health::Good,
            Err(e) => Health::Corrupt(
                e.message()
                    .lines()
                    .next()
                    .unwrap_or("does not parse")
                    .to_string(),
            ),
        },
        Kind::Json => {
            if text.trim().is_empty() {
                return Health::Corrupt("empty".into());
            }
            match serde_json::from_str::<serde_json::Value>(text) {
                Ok(v) if v.is_object() => Health::Good,
                Ok(_) => Health::Corrupt("not a JSON object".into()),
                Err(e) => Health::Corrupt(e.to_string()),
            }
        }
        Kind::Lines => Health::Good,
    }
}

/// Move `path` aside as `<name>.corrupt-<unix time>` (kept, mode
/// unchanged). The copy's path, or None when it could not be moved.
pub fn quarantine(path: &Path) -> Option<PathBuf> {
    let name = path.file_name()?.to_string_lossy().to_string();
    let t = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let mut dest = path.with_file_name(format!("{name}.corrupt-{t}"));
    let mut n = 1;
    while dest.exists() {
        dest = path.with_file_name(format!("{name}.corrupt-{t}-{n}"));
        n += 1;
    }
    std::fs::rename(path, &dest).ok()?;
    Some(dest)
}

/// Every file of [`FILES`] in `dir`: a corrupt one is moved aside (and its
/// [`notice`] recorded), an unreadable one is reported. The lines recorded.
pub fn check_in(dir: &Path) -> Vec<String> {
    let mut out = Vec::new();
    for (name, kind) in FILES {
        let path = dir.join(name);
        match inspect(&path, kind) {
            Health::Missing | Health::Good => {}
            Health::Unreadable(why) => {
                let l = format!(
                    "cannot read {} ({why}): ptxp leaves it as it is · chmod u+rw {}",
                    path.display(),
                    path.display()
                );
                notice(l.clone());
                out.push(l);
            }
            Health::Corrupt(why) => {
                // ptxp.toml: the hook's folders come back from the shell's own list.
                let hook = if name == "ptxp.toml" {
                    salvage_hook_paths(dir)
                } else {
                    Vec::new()
                };
                let Some(kept) = quarantine(&path) else {
                    let l = format!(
                        "{} is damaged ({why}) and could not be moved aside · mv {} {}.bad",
                        path.display(),
                        path.display(),
                        path.display()
                    );
                    notice(l.clone());
                    out.push(l);
                    continue;
                };
                let mut l = format!(
                    "{name} was damaged ({why}): kept it as {} and started from the defaults",
                    kept.file_name()
                        .map(|f| f.to_string_lossy().to_string())
                        .unwrap_or_default()
                );
                if !hook.is_empty() && write_hook_paths(&path, &hook).is_ok() {
                    l.push_str(&format!(
                        " (your {} hook folder{} kept)",
                        hook.len(),
                        if hook.len() == 1 { "" } else { "s" }
                    ));
                }
                if name == "credentials" {
                    l.push_str(" · ptxp login");
                }
                if name == "link.json" {
                    l.push_str(" · ptxp link --help (to choose what boxes may use again)");
                }
                notice(l.clone());
                out.push(l);
            }
        }
    }
    out
}

/// [`check_in`] for this computer's config folder.
pub fn check() -> Vec<String> {
    check_in(&super::paths::config_dir())
}

/// The folders `hook-paths` names (`p <abs>` / `g <abs>` lines), each once.
fn salvage_hook_paths(dir: &Path) -> Vec<String> {
    let Ok(text) = std::fs::read_to_string(dir.join("hook-paths")) else {
        return Vec::new();
    };
    let mut seen = Vec::new();
    for l in text.lines() {
        let Some((k, v)) = l.split_once(' ') else {
            continue;
        };
        if (k == "p" || k == "g") && !v.trim().is_empty() && !seen.iter().any(|s: &String| s == v) {
            seen.push(v.to_string());
        }
    }
    seen
}

fn write_hook_paths(path: &Path, paths: &[String]) -> io::Result<()> {
    let mut t = toml::Table::new();
    let mut h = toml::Table::new();
    h.insert(
        "paths".into(),
        toml::Value::Array(
            paths
                .iter()
                .map(|p| toml::Value::String(p.clone()))
                .collect(),
        ),
    );
    t.insert("hook".into(), toml::Value::Table(h));
    let body = toml::to_string(&t).map_err(io::Error::other)?;
    super::config::write_atomic(path, body.as_bytes(), 0o644)
}

/// The text of a file a writer is about to replace: "" when missing; an
/// error (never the defaults) when it exists but cannot be read, so a
/// write never replaces what the user has with less. A file that does not
/// parse is moved aside first ([`quarantine`]), so the writer starts clean.
pub fn read_for_write(path: &Path, kind: Kind) -> io::Result<String> {
    match inspect(path, kind) {
        Health::Missing => Ok(String::new()),
        Health::Good => std::fs::read_to_string(path),
        Health::Unreadable(why) => Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!(
                "cannot read {} ({why}); fix it first: chmod u+rw {}",
                path.display(),
                path.display()
            ),
        )),
        Health::Corrupt(why) => {
            if let Some(kept) = quarantine(path) {
                notice(format!(
                    "{} was damaged ({why}): kept it as {}",
                    path.display(),
                    kept.display()
                ));
            }
            Ok(String::new())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_damaged_file_is_kept_aside_and_said_once() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(
            d.path().join("config.toml"),
            "[profile.default\napi_url = 1",
        )
        .unwrap();
        std::fs::write(d.path().join("boxes.json"), b"{\"main\": {\"id\"\0\0\0").unwrap();
        std::fs::create_dir(d.path().join("link.json")).unwrap();
        std::fs::write(d.path().join("credentials"), "default = pt_live_x\n").unwrap();
        let lines = check_in(d.path());
        assert_eq!(lines.len(), 3, "{lines:?}");
        for f in ["config.toml", "boxes.json", "link.json"] {
            assert!(!d.path().join(f).exists(), "{f} moved aside");
            assert!(
                lines
                    .iter()
                    .any(|l| l.starts_with(&format!("{f} was damaged"))),
                "{lines:?}"
            );
        }
        let kept: Vec<_> = std::fs::read_dir(d.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.contains(".corrupt-"))
            .collect();
        assert_eq!(kept.len(), 3, "{kept:?}");
        assert!(
            d.path().join("credentials").is_file(),
            "a good file is never touched"
        );
        assert!(
            check_in(d.path()).is_empty(),
            "said once: the next run has nothing to do"
        );
    }

    #[test]
    fn ptxp_toml_keeps_its_hook_folders() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(
            d.path().join("ptxp.toml"),
            "[hook]\npaths = [\"~/Projects\"\n",
        )
        .unwrap();
        std::fs::write(
            d.path().join("hook-paths"),
            "# Written by ptxp\np /Users/u/Projects\np /private/Users/u/Projects\ng /Users/u/w/*\n",
        )
        .unwrap();
        let lines = check_in(d.path());
        assert!(lines[0].contains("hook folders kept"), "{lines:?}");
        let t: toml::Table = std::fs::read_to_string(d.path().join("ptxp.toml"))
            .unwrap()
            .parse()
            .unwrap();
        let paths: Vec<&str> = t["hook"]["paths"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert_eq!(
            paths,
            [
                "/Users/u/Projects",
                "/private/Users/u/Projects",
                "/Users/u/w/*"
            ]
        );
    }

    #[test]
    fn a_writer_never_replaces_a_file_it_cannot_read() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("credentials");
        std::fs::write(&p, "default = a\nwork = b\n").unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o000)).unwrap();
        // Root reads anything: the case only exists for a normal user.
        if std::fs::read(&p).is_err() {
            let e = read_for_write(&p, Kind::Lines).unwrap_err();
            assert!(e.to_string().contains("chmod u+rw"), "{e}");
            assert!(
                crate::config::store_token_in(d.path(), "default", &crate::Secret::new("c"))
                    .is_err(),
                "never written over"
            );
        }
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(
            std::fs::read_to_string(&p).unwrap(),
            "default = a\nwork = b\n"
        );
    }

    #[test]
    fn a_damaged_file_a_writer_meets_is_kept_and_replaced() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("config.toml"), "= = =").unwrap();
        crate::config::set_profile_in(d.path(), "default", &[("region", Some("eu"))], false)
            .unwrap();
        let t: toml::Table = std::fs::read_to_string(d.path().join("config.toml"))
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!(t["profile"]["default"]["region"].as_str(), Some("eu"));
        assert!(std::fs::read_dir(d.path()).unwrap().any(|e| e
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with("config.toml.corrupt-")));
    }
}
