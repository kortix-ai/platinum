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

/// A generic password's value (macOS), or None (see [`keychain_read`]).
fn keychain(service: &str) -> Option<Vec<u8>> {
    match keychain_read(service, None) {
        KeychainRead::Value(v) => Some(v),
        _ => None,
    }
}

/// What reading one Keychain item gave. Never skipped silently: `Denied`
/// is an item that exists but whose value macOS did not hand over (its
/// access dialog went unanswered or was refused).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum KeychainRead {
    Value(Vec<u8>),
    Missing,
    Denied,
}

/// The line said before the second read: `macOS will ask to let ptxp read
/// your Claude login — click Always Allow`.
pub fn keychain_ask(service: &str) -> String {
    let what = if service == "Claude Code-credentials" { "your Claude login".to_string() } else { format!("the Keychain item {service}") };
    format!("macOS will ask to let ptxp read {what} \u{2014} click Always Allow")
}

/// The macOS Keychain's `security` (None elsewhere: nothing to read).
pub fn keychain_read(service: &str, account: Option<&str>) -> KeychainRead {
    if !cfg!(target_os = "macos") {
        return KeychainRead::Missing;
    }
    let ask = |line: &str| {
        let _ = ptxp_ui::eprintln_above(&format!("  {line}"));
    };
    keychain_with("security", service, account, Duration::from_secs(60), &ask)
}

/// [`keychain_read`] with `bin` as `security` (tests: a fake). The item's
/// attributes first (no dialog, no value): absent is `Missing`. Then the
/// value, which may raise macOS's access dialog (an item made by the
/// claude app allows only it); unanswered or refused, it is read once
/// more after `ask` says what to click.
pub fn keychain_with(bin: &str, service: &str, account: Option<&str>, wait: Duration, ask: &dyn Fn(&str)) -> KeychainRead {
    let mut args = vec!["find-generic-password", "-s", service];
    if let Some(a) = account {
        args.extend(["-a", a]);
    }
    if run(bin, &args, None, Duration::from_secs(10), false).is_none() {
        return KeychainRead::Missing;
    }
    args.push("-w");
    for attempt in 0..2 {
        if attempt == 1 {
            ask(&keychain_ask(service));
        }
        if let Some(out) = run(bin, &args, None, if attempt == 0 { wait } else { wait * 2 }, true) {
            let v = trim(out);
            if !v.is_empty() {
                return KeychainRead::Value(v);
            }
        }
    }
    KeychainRead::Denied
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

    /// A fake `security`: the item exists unless `missing`; `-w` fails
    /// `deny` times (the unanswered dialog), then prints the value.
    fn fake_security(dir: &Path, missing: bool, deny: u32) -> String {
        use std::os::unix::fs::PermissionsExt;
        let bin = dir.join("security");
        let n = dir.join("denied");
        let body = format!(
            "#!/bin/sh\n[ {m} = 1 ] && exit 44\ncase \"$*\" in *-w*) ;; *) exit 0 ;; esac\nc=$(cat {n} 2>/dev/null || echo 0)\nif [ \"$c\" -lt {deny} ]; then echo $((c+1)) > {n}; exit 51; fi\nprintf '%s\\n' '{{\"claudeAiOauth\":{{}}}}'\n",
            m = u8::from(missing),
            n = n.display(),
        );
        std::fs::write(&bin, body).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        bin.display().to_string()
    }

    #[test]
    fn keychain_reads_retry_once_after_saying_what_to_click() {
        let t = tempfile::tempdir().unwrap();
        let said = std::sync::Mutex::new(Vec::<String>::new());
        let ask = |l: &str| said.lock().unwrap().push(l.to_string());
        let w = Duration::from_secs(5);
        // Allowed at once: no line.
        let ok = fake_security(&t.path().join("a").tap_mkdir(), false, 0);
        assert_eq!(keychain_with(&ok, "Claude Code-credentials", None, w, &ask), KeychainRead::Value(b"{\"claudeAiOauth\":{}}".to_vec()));
        assert!(said.lock().unwrap().is_empty());
        // The first dialog unanswered: the line, then the value.
        let once = fake_security(&t.path().join("b").tap_mkdir(), false, 1);
        assert!(matches!(keychain_with(&once, "Claude Code-credentials", None, w, &ask), KeychainRead::Value(_)));
        assert_eq!(said.lock().unwrap().as_slice(), ["macOS will ask to let ptxp read your Claude login \u{2014} click Always Allow"]);
        // Never allowed: Denied, not a silent skip. No item: Missing, no dialog.
        let never = fake_security(&t.path().join("c").tap_mkdir(), false, 9);
        assert_eq!(keychain_with(&never, "svc", Some("me"), w, &ask), KeychainRead::Denied);
        let none = fake_security(&t.path().join("d").tap_mkdir(), true, 0);
        assert_eq!(keychain_with(&none, "svc", None, w, &ask), KeychainRead::Missing);
        assert_eq!(said.lock().unwrap().len(), 2);
    }

    trait TapMkdir {
        fn tap_mkdir(self) -> Self;
    }
    impl TapMkdir for std::path::PathBuf {
        fn tap_mkdir(self) -> Self {
            std::fs::create_dir_all(&self).unwrap();
            self
        }
    }

    #[test]
    fn trims_values() {
        assert_eq!(trim(b"  tok\n".to_vec()), b"tok");
        assert_eq!(trim(b"\n".to_vec()), b"");
    }
}
