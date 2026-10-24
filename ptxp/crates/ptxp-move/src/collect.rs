//! Values for generated items, read only after the user said yes. Each one is
//! read in-process (a child's stdout, never its argv) and goes straight into
//! the upload.

use super::kinds::{GenSource, Generated};
use super::portable;
use super::sys::{have, hostname, run};
use std::path::Path;
use std::time::Duration;

/// The rc files portable aliases come from.
pub const RC_FILES: &[&str] = &[".zshrc", ".zsh_aliases", ".aliases", ".bash_aliases", ".bashrc"];

pub fn read(g: &Generated, home: &Path) -> Option<Vec<u8>> {
    match g.source {
        GenSource::Keychain(service) => keychain(service),
        GenSource::GhHosts => gh_hosts(home),
        GenSource::Gitconfig => {
            // XDG's config is git's second place for the same thing.
            let text = [".gitconfig", ".config/git/config"].iter().find_map(|f| std::fs::read_to_string(home.join(f)).ok())?;
            Some(portable::gitconfig_for(&text, &home.to_string_lossy()).into_bytes())
        }
        GenSource::Aliases => {
            let texts: Vec<String> = RC_FILES.iter().filter_map(|f| std::fs::read_to_string(home.join(f)).ok()).collect();
            let refs: Vec<&str> = texts.iter().map(String::as_str).collect();
            portable::aliases(&refs, &hostname()).map(String::into_bytes)
        }
    }
}

/// A generic password's value (macOS). The first read may show the system's
/// access dialog, hence the long wait.
fn keychain(service: &str) -> Option<Vec<u8>> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let out = run("security", &["find-generic-password", "-s", service, "-w"], None, Duration::from_secs(120), true)?;
    let v = trim(out);
    (!v.is_empty()).then_some(v)
}

fn gh_hosts(home: &Path) -> Option<Vec<u8>> {
    if !have("gh") {
        return None;
    }
    let token = String::from_utf8(trim(run("gh", &["auth", "token", "--hostname", "github.com"], None, Duration::from_secs(15), true)?)).ok()?;
    if token.is_empty() {
        return None;
    }
    // The login is in gh's own hosts.yml; ask GitHub only when it is not.
    let cfg = std::env::var_os("GH_CONFIG_DIR").map(std::path::PathBuf::from).unwrap_or_else(|| home.join(".config/gh"));
    let login = std::fs::read_to_string(cfg.join("hosts.yml"))
        .ok()
        .and_then(|y| portable::gh_login(&y))
        .or_else(|| {
            let out = run("gh", &["api", "user", "--jq", ".login"], None, Duration::from_secs(15), true)?;
            String::from_utf8(trim(out)).ok()
        })
        .unwrap_or_default();
    Some(portable::gh_hosts(&login, &token).into_bytes())
}

fn trim(mut v: Vec<u8>) -> Vec<u8> {
    while v.last().is_some_and(|b| b.is_ascii_whitespace()) {
        v.pop();
    }
    let start = v.iter().position(|b| !b.is_ascii_whitespace()).unwrap_or(v.len());
    v.drain(..start);
    v
}

#[cfg(test)]
mod tests {
    use super::super::kinds::{registry, KindId};
    use super::*;

    fn generated(id: KindId) -> Generated {
        registry("linux").into_iter().find(|k| k.id == id).unwrap().generated[0].clone()
    }

    #[test]
    fn gitconfig_and_aliases_read_the_fixture_home() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        assert_eq!(read(&generated(KindId::Git), home), None);
        assert_eq!(read(&generated(KindId::Shell), home), None);
        std::fs::create_dir_all(home.join(".config/git")).unwrap();
        std::fs::write(home.join(".config/git/config"), "[user]\n\temail = x@y\n").unwrap();
        let g = String::from_utf8(read(&generated(KindId::Git), home).unwrap()).unwrap();
        assert!(g.contains("email = x@y"));
        std::fs::write(home.join(".bash_aliases"), "alias k=kubectl\n").unwrap();
        let a = String::from_utf8(read(&generated(KindId::Shell), home).unwrap()).unwrap();
        assert!(a.contains("alias k=kubectl"));
    }

    #[test]
    fn trims_values() {
        assert_eq!(trim(b"  tok\n".to_vec()), b"tok");
        assert_eq!(trim(b"\n".to_vec()), b"");
    }
}
