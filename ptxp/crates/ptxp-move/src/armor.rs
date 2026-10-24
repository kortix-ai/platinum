//! dotenvx keys a repo keeps in Dotenv Armor, not in a `.env.keys` file
//! (platinum: "no `.env.keys` on the Mac", docs/internal/ptxp-devflow-kortix.md
//! section 3). The plan lists them as one `.env.keys` per profile folder
//! ([`candidates`], names only); the move pulls each allowed key one profile
//! at a time ([`pull`]): only that profile's file is copied into a private
//! temporary folder, `dotenvx armor pull -f .env.<lane>` runs there, the
//! one key is read in-process, the folder is removed. A key is never
//! printed, logged or passed as an argument; Armor's own login never moves.

use crate::envclass::{key_class, key_names, EnvFile, EnvKey, SecretClass};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// `PTXP_NO_ARMOR=1`: no Armor pull is planned or run.
pub fn disabled() -> bool {
    std::env::var("PTXP_NO_ARMOR").is_ok_and(|v| !v.is_empty() && v != "0")
}

/// `.env.<lane>` → `DOTENV_PRIVATE_KEY_<LANE>`; `.env` → `DOTENV_PRIVATE_KEY`.
pub fn key_for_profile(base: &str) -> Option<String> {
    if base == ".env" {
        return Some("DOTENV_PRIVATE_KEY".into());
    }
    let lane = base.strip_prefix(".env.")?;
    if lane.is_empty() || !lane.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') || matches!(lane, "keys" | "example" | "sample" | "template" | "vault" | "local") {
        return None;
    }
    Some(format!("DOTENV_PRIVATE_KEY_{}", lane.to_ascii_uppercase()))
}

/// The profile file a key opens: the inverse of [`key_for_profile`].
pub fn profile_for_key(key: &str) -> Option<String> {
    if key == "DOTENV_PRIVATE_KEY" {
        return Some(".env".into());
    }
    let lane = key.strip_prefix("DOTENV_PRIVATE_KEY_")?;
    (!lane.is_empty()).then(|| format!(".env.{}", lane.to_ascii_lowercase()))
}

/// A dotenvx-encrypted profile: it carries its public key.
fn public_key_name(base: &str) -> Option<String> {
    key_for_profile(base).map(|k| k.replacen("PRIVATE", "PUBLIC", 1))
}

/// Tracked dotenvx profiles (`files`: paths in the repo) whose folder has no
/// `.env.keys` here: one Armor entry per folder, its keys by lane. A folder
/// with a key file keeps its keys locally (suna): nothing to pull.
pub fn candidates(repo: &Path, files: &[String]) -> Vec<EnvFile> {
    if disabled() {
        return Vec::new();
    }
    let mut by_dir: Vec<(String, Vec<String>)> = Vec::new();
    for f in files {
        let (dir, base) = match f.rsplit_once('/') {
            Some((d, b)) => (d.to_string(), b),
            None => (String::new(), f.as_str()),
        };
        let (Some(key), Some(public)) = (key_for_profile(base), public_key_name(base)) else { continue };
        let keys_file = repo.join(&dir).join(".env.keys");
        if keys_file.symlink_metadata().is_ok() {
            continue;
        }
        let text = std::fs::read_to_string(repo.join(f)).unwrap_or_default();
        if !key_names(&text).iter().any(|n| n == &public) {
            continue;
        }
        match by_dir.iter_mut().find(|(d, _)| d == &dir) {
            Some((_, ks)) => ks.push(key),
            None => by_dir.push((dir, vec![key])),
        }
    }
    by_dir
        .into_iter()
        .filter(|(dir, _)| dotenvx_for(repo, dir).is_some())
        .map(|(dir, mut keys)| {
            keys.sort();
            keys.dedup();
            let keys: Vec<EnvKey> = keys.into_iter().map(|n| EnvKey { class: key_class(&n), name: n }).collect();
            let class = keys.iter().map(|k| k.class).max().unwrap_or(SecretClass::Dev);
            let path = if dir.is_empty() { ".env.keys".to_string() } else { format!("{dir}/.env.keys") };
            EnvFile { path, class, keys, armor: true, unused: None }
        })
        .collect()
}

/// The repo's own dotenvx (`node_modules/.bin/dotenvx` in the profile's
/// folder or above it, inside the repo; its flags match the repo's
/// scripts), else one on PATH.
pub fn dotenvx_for(repo: &Path, dir: &str) -> Option<PathBuf> {
    let mut d = repo.join(dir);
    loop {
        let c = d.join("node_modules/.bin/dotenvx");
        if c.is_file() {
            return Some(c);
        }
        if d == repo || !d.pop() || !d.starts_with(repo) {
            break;
        }
    }
    crate::sys::which("dotenvx")
}

/// A private temporary folder, removed on drop (with what Armor wrote in it).
struct Tmp(PathBuf);
impl Drop for Tmp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// `f`'s keys from Armor as a `.env.keys` text holding only them. Each
/// profile alone in a fresh 0700 folder (so Armor can write nothing else
/// next to it), Armor's output discarded, a minute at most per profile.
/// `PTXP_ARMOR_HOME`: the home Armor's login is read from (a fixture-home
/// run of ptxp still pulls with the user's own login).
pub fn pull(repo: &Path, f: &EnvFile) -> anyhow::Result<String> {
    let dir = Path::new(&f.path).parent().map(Path::to_path_buf).unwrap_or_default();
    let dir_s = dir.to_string_lossy().into_owned();
    let bin = dotenvx_for(repo, &dir_s).ok_or_else(|| anyhow::anyhow!("{}: no dotenvx for an Armor pull", f.path))?;
    let mut out = String::from("#/ dotenvx private keys, pulled from Dotenv Armor by ptxp: only these\n");
    for k in &f.keys {
        let profile = profile_for_key(&k.name).ok_or_else(|| anyhow::anyhow!("{}: {} names no profile", f.path, k.name))?;
        let src = repo.join(&dir).join(&profile);
        let tmp = Tmp(std::env::temp_dir().join(format!("ptxp-armor-{}-{}", std::process::id(), seq())));
        std::fs::create_dir_all(&tmp.0)?;
        std::fs::set_permissions(&tmp.0, std::fs::Permissions::from_mode(0o700))?;
        std::fs::copy(&src, tmp.0.join(&profile)).map_err(|e| anyhow::anyhow!("{}: copying {profile}: {e}", f.path))?;
        let mut cmd = Command::new(&bin);
        cmd.args(["armor", "pull", "-f", &profile]).current_dir(&tmp.0).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        if let Ok(h) = std::env::var("PTXP_ARMOR_HOME") {
            if !h.is_empty() {
                cmd.env("HOME", h);
            }
        }
        let mut child = cmd.spawn().map_err(|e| anyhow::anyhow!("{}: running dotenvx: {e}", f.path))?;
        let t0 = Instant::now();
        let status = loop {
            if let Some(s) = child.try_wait()? {
                break Some(s);
            }
            if t0.elapsed() > Duration::from_secs(60) {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
            std::thread::sleep(Duration::from_millis(50));
        };
        match status {
            Some(s) if s.success() => {}
            Some(s) => anyhow::bail!("{}: dotenvx armor pull -f {profile} exited {} (signed in to Dotenv Armor?)", f.path, s.code().unwrap_or(-1)),
            None => anyhow::bail!("{}: dotenvx armor pull -f {profile} timed out", f.path),
        }
        let keys = std::fs::read_to_string(tmp.0.join(".env.keys")).unwrap_or_default();
        let line = keys.lines().find(|l| key_names(l).first() == Some(&k.name)).ok_or_else(|| anyhow::anyhow!("{}: Armor has no {} for {profile}", f.path, k.name))?;
        out.push_str(line.trim_start_matches("export ").trim());
        out.push('\n');
    }
    Ok(out)
}

/// Unique per call in this process (and across processes with the pid).
fn seq() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    format!("{t:x}-{}", N.fetch_add(1, Ordering::Relaxed))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profiles_and_keys_map_both_ways() {
        assert_eq!(key_for_profile(".env.dev").as_deref(), Some("DOTENV_PRIVATE_KEY_DEV"));
        assert_eq!(key_for_profile(".env").as_deref(), Some("DOTENV_PRIVATE_KEY"));
        assert_eq!(key_for_profile(".env.keys"), None);
        assert_eq!(key_for_profile(".env.local"), None);
        assert_eq!(key_for_profile(".env.example"), None);
        assert_eq!(profile_for_key("DOTENV_PRIVATE_KEY_PROD").as_deref(), Some(".env.prod"));
        assert_eq!(profile_for_key("DOTENV_PRIVATE_KEY").as_deref(), Some(".env"));
    }

    /// platinum's layout: encrypted profiles, no key file: one Armor entry
    /// with a key per lane, classed by lane. A folder with `.env.keys` (suna)
    /// or a plain `.env.dev` gives none.
    #[test]
    fn a_folder_without_a_key_file_pulls_from_armor() {
        let r = tempfile::tempdir().unwrap();
        let api = r.path().join("apps/api");
        std::fs::create_dir_all(&api).unwrap();
        for lane in ["dev", "staging", "prod"] {
            std::fs::write(api.join(format!(".env.{lane}")), format!("DOTENV_PUBLIC_KEY_{}=\"03ab\"\nA=\"encrypted:xyz\"\n", lane.to_uppercase())).unwrap();
        }
        let web = r.path().join("apps/web");
        std::fs::create_dir_all(&web).unwrap();
        std::fs::write(web.join(".env.dev"), "DOTENV_PUBLIC_KEY_DEV=x\n").unwrap();
        std::fs::write(web.join(".env.keys"), "DOTENV_PRIVATE_KEY_DEV=x\n").unwrap();
        std::fs::write(r.path().join(".env.dev"), "PLAIN=1\n").unwrap();
        let bin = api.join("node_modules/.bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("dotenvx"), "#!/bin/sh\n").unwrap();
        let files: Vec<String> = ["apps/api/.env.dev", "apps/api/.env.staging", "apps/api/.env.prod", "apps/web/.env.dev", ".env.dev"].map(String::from).to_vec();
        let c = candidates(r.path(), &files);
        assert_eq!(c.len(), 1, "{c:?}");
        assert_eq!(c[0].path, "apps/api/.env.keys");
        assert!(c[0].armor);
        assert_eq!(c[0].class, SecretClass::Prod);
        let ks: Vec<(&str, SecretClass)> = c[0].keys.iter().map(|k| (k.name.as_str(), k.class)).collect();
        assert_eq!(ks, [("DOTENV_PRIVATE_KEY_DEV", SecretClass::Dev), ("DOTENV_PRIVATE_KEY_PROD", SecretClass::Prod), ("DOTENV_PRIVATE_KEY_STAGING", SecretClass::Staging)]);
        // --secrets dev keeps the dev key only.
        let (m, h) = crate::envclass::limit(&c[0], crate::envclass::SecretLevel::Dev);
        assert_eq!(m.unwrap().keys.iter().map(|k| k.name.as_str()).collect::<Vec<_>>(), ["DOTENV_PRIVATE_KEY_DEV"]);
        assert_eq!(h.unwrap().keys.len(), 2);
    }

    /// The pull: a fake dotenvx writes every lane's key into `.env.keys`
    /// (as a careless Armor might); only the asked key comes back, the
    /// temporary folder is gone, and the profile was alone in it.
    #[test]
    fn a_pull_keeps_only_the_asked_key() {
        let r = tempfile::tempdir().unwrap();
        let api = r.path().join("apps/api");
        let bin = api.join("node_modules/.bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(api.join(".env.dev"), "DOTENV_PUBLIC_KEY_DEV=x\n").unwrap();
        std::fs::write(api.join(".env.prod"), "DOTENV_PUBLIC_KEY_PROD=x\n").unwrap();
        let fake = bin.join("dotenvx");
        let seen = r.path().join("seen");
        std::fs::write(&fake, format!("#!/bin/sh\nls -A > {}\nprintf 'DOTENV_PRIVATE_KEY_DEV=\"devkey\"\\nDOTENV_PRIVATE_KEY_PROD=\"prodkey\"\\n' > .env.keys\n", seen.display())).unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let f = EnvFile { path: "apps/api/.env.keys".into(), class: SecretClass::Dev, keys: vec![EnvKey { name: "DOTENV_PRIVATE_KEY_DEV".into(), class: SecretClass::Dev }], armor: true, unused: None };
        let text = pull(r.path(), &f).unwrap();
        assert!(text.contains("DOTENV_PRIVATE_KEY_DEV=\"devkey\""));
        assert!(!text.contains("prodkey"));
        assert_eq!(std::fs::read_to_string(&seen).unwrap().trim(), ".env.dev");
        // A failing Armor says which profile, never a value.
        std::fs::write(&fake, "#!/bin/sh\nexit 3\n").unwrap();
        let e = pull(r.path(), &f).unwrap_err().to_string();
        assert!(e.contains("-f .env.dev exited 3"), "{e}");
    }
}
