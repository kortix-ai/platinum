//! `ptxp move-secret` (docs/internal/ptxp.md "Credential discovery"): one
//! Keychain item or login-shell variable to the home volume, read in-process
//! and never in an argument, a log or the screen. On the box the
//! `security` shim answers `find-generic-password … -w` from
//! `~/.pt/secrets/keychain/`, and login shells export `~/.pt/secrets/env/*`
//! ([`crate::image::secrets_sh`]).

use ptxp_api::boxes::{self, DevBox};
use ptxp_api::volumes::{Uploader, Volume};
use ptxp_api::{exec, spec, Bytes, CliError, Ctx};
use std::process::{Command, Stdio};
use std::time::Duration;

/// On the home volume.
pub const DIR: &str = "/.pt/secrets";
/// Values above this are not a secret (and not what the shim should return).
const MAX: usize = 1 << 20;

/// `<service>` or `<service>@<account>`: a file name the shim can rebuild.
pub fn keychain_name(service: &str, account: Option<&str>) -> anyhow::Result<String> {
    let ok = |s: &str| !s.is_empty() && s.len() < 200 && !s.contains(['/', '\0', '\n']) && s != "." && s != "..";
    if !ok(service) || account.is_some_and(|a| !ok(a) || a.contains('@')) {
        return Err(CliError::new("a Keychain service or account with '/', a newline or nothing in it cannot be stored").code(2).into());
    }
    Ok(match account {
        Some(a) => format!("{service}@{a}"),
        None => service.to_string(),
    })
}

/// `[A-Za-z_][A-Za-z0-9_]*`.
pub fn env_name_ok(n: &str) -> bool {
    n.bytes().next().is_some_and(|c| c.is_ascii_alphabetic() || c == b'_') && n.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_') && n.len() < 128
}

/// The Keychain item's password, from `security`'s stdout (the service name
/// is an argument; the value never is).
fn read_keychain(service: &str, account: Option<&str>) -> anyhow::Result<Vec<u8>> {
    if !cfg!(target_os = "macos") {
        return Err(CliError::new("--keychain reads the macOS Keychain; this computer has none").code(2).into());
    }
    // Tests and fixtures: never the real Keychain.
    if std::env::var_os("PTXP_NO_KEYCHAIN").is_some() {
        return Err(CliError::new("the Keychain is off here (PTXP_NO_KEYCHAIN)").code(2).into());
    }
    // `security` from PATH, as the scan reads it (a fixture's stub stands in).
    let mut c = Command::new("security");
    c.args(["find-generic-password", "-s", service]);
    if let Some(a) = account {
        c.args(["-a", a]);
    }
    let o = c.arg("-w").stdin(Stdio::null()).stderr(Stdio::null()).output()?;
    if !o.status.success() {
        return Err(CliError::new(format!("no Keychain item for {service}{}", account.map(|a| format!(" ({a})")).unwrap_or_default()))
            .hint("security find-generic-password -s <service> lists what it would read")
            .into());
    }
    Ok(strip_nl(o.stdout))
}

/// `$NAME` as the user's login shell sets it (`$SHELL -lic`), between
/// markers so whatever the rc files print is left out.
fn read_env(name: &str) -> anyhow::Result<Vec<u8>> {
    let shell = std::env::var("SHELL").ok().filter(|s| s.starts_with('/')).unwrap_or_else(|| "/bin/zsh".into());
    read_env_in(&shell, name, None)
}

/// [`read_env`] with `shell`; `home`: a fixture HOME (and nothing else from this environment).
fn read_env_in(shell: &str, name: &str, home: Option<&std::path::Path>) -> anyhow::Result<Vec<u8>> {
    let script = format!("printf '\\036%s\\036' \"${{{name}}}\"");
    let mut c = Command::new(shell);
    c.args(["-lic", &script]);
    if let Some(h) = home {
        c.env_clear().env("HOME", h).env("ZDOTDIR", h);
    }
    // The shell hook stays out of it (no terminal either way).
    let o = c.env("PT_LOCAL", "1").stdin(Stdio::null()).stderr(Stdio::null()).output()?;
    let out = o.stdout;
    let a = out.iter().position(|&b| b == 0x1e);
    let z = out.iter().rposition(|&b| b == 0x1e);
    match (a, z) {
        (Some(a), Some(z)) if z > a + 1 => Ok(out[a + 1..z].to_vec()),
        _ => Err(CliError::new(format!("{name} is not set in your login shell")).hint(format!("{shell} -lic 'echo ${{{name}:+set}}'")).into()),
    }
}

fn strip_nl(mut v: Vec<u8>) -> Vec<u8> {
    while v.last() == Some(&b'\n') {
        v.pop();
    }
    v
}

/// A 0600 file on the home volume; on a running box, owned by dev and visible now.
pub async fn put_home_file(c: &Ctx, dst: &str, data: Vec<u8>) -> anyhow::Result<()> {
    let vol = Volume::open(&c.client, &spec::home_volume()).await?;
    let mut up = Uploader::new();
    up.bytes(Bytes::from(data), dst, 0o600);
    vol.upload(up, Default::default(), &ptxp_ui::Quiet).await?;
    if let Some(b) = boxes::find(c, None).await?.filter(DevBox::is_running) {
        crate::setup::pull_home(c, &b).await;
        let f = format!("/home/dev{dst}");
        let fix = format!("f={}; [ -e \"$f\" ] && chown dev:dev \"$f\" && chmod 600 \"$f\"; chown dev:dev /home/dev/.pt/secrets /home/dev/.pt/secrets/* 2>/dev/null; true", exec::sh_quote(&f));
        let _ = exec::exec(c, &b, &fix, Duration::from_secs(20)).await;
    }
    Ok(())
}

/// What `--keychain` or `--env` stored: (where on the home, how it reads on a box).
pub async fn move_one(c: &Ctx, keychain: Option<&str>, account: Option<&str>, env: Option<&str>) -> anyhow::Result<(String, String)> {
    let (dst, value, how) = match (keychain, env) {
        (Some(s), None) => {
            let n = keychain_name(s, account)?;
            let acct = account.map(|a| format!(" -a {}", exec::sh_quote(a))).unwrap_or_default();
            (format!("{DIR}/keychain/{n}"), read_keychain(s, account)?, format!("security find-generic-password -s {}{acct} -w", exec::sh_quote(s)))
        }
        (None, Some(n)) => {
            if !env_name_ok(n) {
                return Err(CliError::new(format!("{n:?} is not a variable name")).code(2).into());
            }
            (format!("{DIR}/env/{n}"), read_env(n)?, format!("${n} in every login shell"))
        }
        _ => return Err(CliError::new("pass --keychain <service>, --env <NAME>, --list or --rm <name>").code(2).into()),
    };
    if value.is_empty() || value.len() > MAX {
        return Err(CliError::new("that secret is empty or over 1 MB: nothing was moved").into());
    }
    put_home_file(c, &dst, value).await?;
    Ok((format!("~{dst}"), how))
}

/// The moved secrets: (`env/NAME` or `keychain/service[@account]`, source). Never values.
pub async fn list(c: &Ctx) -> anyhow::Result<Vec<(String, &'static str)>> {
    let vol = Volume::open(&c.client, &spec::home_volume()).await?;
    let entries = match vol.list(DIR, true).await {
        Ok(e) => e,
        Err(e) if e.is_not_found() => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };
    let mut out: Vec<(String, &'static str)> = entries
        .iter()
        .filter(|e| e.kind == "file")
        .filter_map(|e| {
            let rel = e.path.trim_start_matches('/').strip_prefix(DIR.trim_start_matches('/'))?.trim_start_matches('/').to_string();
            let src = if rel.starts_with("env/") {
                "login shell"
            } else if rel.starts_with("keychain/") {
                "Keychain"
            } else {
                "file"
            };
            Some((rel, src))
        })
        .collect();
    out.sort();
    Ok(out)
}

/// Removes `name` (`env/X`, `keychain/svc`, or a bare name found in either).
pub async fn remove(c: &Ctx, name: &str) -> anyhow::Result<String> {
    if name.contains("..") || name.contains('\0') {
        return Err(CliError::new(format!("{name:?} is not a moved secret")).code(2).into());
    }
    let have = list(c).await?;
    let hit = have
        .iter()
        .map(|(n, _)| n.as_str())
        .find(|n| *n == name || n.strip_prefix("env/") == Some(name) || n.strip_prefix("keychain/") == Some(name))
        .ok_or_else(|| CliError::new(format!("no moved secret named {name}")).hint("ptxp move-secret --list"))?
        .to_string();
    let vol = Volume::open(&c.client, &spec::home_volume()).await?;
    vol.remove(&format!("{DIR}/{hit}"), false).await?;
    Ok(hit)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        assert_eq!(keychain_name("Claude Code-credentials", None).unwrap(), "Claude Code-credentials");
        assert_eq!(keychain_name("svc", Some("me")).unwrap(), "svc@me");
        assert!(keychain_name("a/b", None).is_err() && keychain_name("", None).is_err() && keychain_name("s", Some("a@b")).is_err());
        assert!(env_name_ok("OPENAI_API_KEY") && env_name_ok("_x1"));
        assert!(!env_name_ok("1X") && !env_name_ok("A-B") && !env_name_ok("") && !env_name_ok("A;rm"));
    }

    /// The variable comes from a login shell, between markers, whatever the rc prints.
    #[test]
    fn env_reads_through_the_login_shell() {
        if !std::path::Path::new("/bin/zsh").exists() {
            return;
        }
        let h = tempfile::tempdir().unwrap();
        std::fs::write(h.path().join(".zshrc"), "echo noise from rc\nexport PTXP_T_SECRET='a b$c'\n").unwrap();
        assert_eq!(read_env_in("/bin/zsh", "PTXP_T_SECRET", Some(h.path())).unwrap(), b"a b$c");
        assert!(read_env_in("/bin/zsh", "PTXP_T_UNSET", Some(h.path())).is_err());
    }
}
