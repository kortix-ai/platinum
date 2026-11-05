//! `ptxp move-secret` (docs/internal/ptxp.md "Credential discovery"): one
//! Keychain item or login-shell variable to the home volume, read in-process
//! and never in an argument, a log or the screen. On the box the
//! `security` shim answers `find-generic-password … -w` from
//! `~/.pt/secrets/keychain/`, and login shells export `~/.pt/secrets/env/*`
//! ([`crate::image::security_shim`], [`crate::image::env_extra`], written by
//! box setup). `ptxp move-file` is here too: one file, as a credential.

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
    // `security` from PATH, as the scan reads it (a fixture's stub stands in);
    // an unanswered access dialog is asked once more, saying what to click.
    use ptxp_move::collect::KeychainRead;
    let item = || format!("{service}{}", account.map(|a| format!(" ({a})")).unwrap_or_default());
    match ptxp_move::collect::keychain_read(service, account) {
        KeychainRead::Value(v) => Ok(strip_nl(v)),
        KeychainRead::Missing => Err(CliError::new(format!("no Keychain item for {}", item())).hint("security find-generic-password -s <service> lists what it would read").into()),
        KeychainRead::Denied => Err(CliError::new(format!("macOS did not let ptxp read {}: nothing was moved", item())).hint("run it again and click Always Allow when macOS asks").into()),
    }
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
    // Bounded: an rc file that waits (a prompt, a network mount) never
    // holds the command. Not its own process group: an interactive shell
    // in the background group would stop on the terminal.
    let o = ptxp_api::util::output_within(
        c.env("PT_LOCAL", "1").stdin(Stdio::null()),
        std::time::Duration::from_secs(20),
        false,
    )
    .map_err(|e| {
        CliError::new(format!("your login shell did not answer: {e}")).hint(format!(
            "{shell} -lic true   (what in your rc files waits?)"
        ))
    })?;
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

/// `ptxp move-file <path>`: (its path on the home volume, what lands there).
/// One file under the home, made to work on a box: a config naming this
/// home rewritten to /home/dev, `~/.docker/config.json` without Docker
/// Desktop's helpers and context; never a macOS binary or what never moves
/// (Docker Desktop's state, the kortix worktree registry, toolchains).
pub fn file_for_box(home: &std::path::Path, path: &str) -> anyhow::Result<(String, Vec<u8>)> {
    use ptxp_move::portable;
    let outside = || CliError::new(format!("{path} is not a file under your home folder")).hint("ptxp local cp mac:… on the box copies anything else").code(2);
    let lexical = ptxp_move::resolve_folder(path, home);
    // Containment on the real path: a `~/x` symlink to /etc/… or another
    // user's file is outside the home, whatever its name says.
    let p = std::fs::canonicalize(&lexical).map_err(|e| CliError::new(format!("{path}: {e}")).code(2))?;
    let real_home = std::fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
    let rel = p.strip_prefix(&real_home).ok().filter(|r| !r.as_os_str().is_empty()).ok_or_else(outside)?;
    let rel_s = rel.to_string_lossy().into_owned();
    // The name it lands under on the box: the path as given, unless that
    // was itself a symlink out of place (then the real one).
    let dest_rel = lexical.strip_prefix(home).ok().map(|r| r.to_string_lossy().into_owned()).filter(|r| !r.is_empty()).unwrap_or_else(|| rel_s.clone());
    if let Some(why) = never_a_move_file(&p, &real_home, &rel_s).or_else(|| never_a_move_file(&lexical, home, &dest_rel)) {
        return Err(CliError::new(format!("{path} stays on this computer: {why}")).code(2).into());
    }
    let m = std::fs::metadata(&p).map_err(|e| CliError::new(format!("{path}: {e}")).code(2))?;
    if !m.is_file() {
        return Err(CliError::new(format!("{path} is not a file")).hint("move-file takes one file; ptxp move takes a repository").code(2).into());
    }
    if m.len() > 100 << 20 {
        return Err(CliError::new(format!("{path} is over 100 MB: move-file is for credentials and configs")).code(2).into());
    }
    let docker = rel_s == ".docker/config.json";
    if ptxp_move::scan::never_moves(&rel_s) && !docker {
        return Err(CliError::new(format!("{path} stays on this computer: it only works here")).hint("a box keeps its own (Docker, the kortix worktree registry, toolchains)").code(2).into());
    }
    if portable::is_macho_file(&p) {
        return Err(CliError::new(format!("{path} is a macOS binary: it cannot run on a box")).hint("install the Linux build there (ptxp exec -- …)").code(2).into());
    }
    let data = std::fs::read(&p).map_err(|e| CliError::new(format!("{path}: {e}")))?;
    let local_home = home.to_string_lossy();
    let data = match String::from_utf8(data) {
        Ok(t) if docker => portable::docker_config(&t).ok_or_else(|| CliError::new(format!("{path} is not JSON")).code(2))?.into_bytes(),
        // The same rewrite as onboarding's upload (ptxp_move::home).
        Ok(t) => match portable::config_for_box(&rel_s, &t, &local_home) {
            Some(r) => r.into_bytes(),
            None => t.into_bytes(),
        },
        Err(e) => e.into_bytes(),
    };
    Ok((format!("/{dest_rel}"), data))
}

/// Why `p` (real or as given; `rel` under `home`) is never a move-file
/// source or destination: this computer's Platinum login (an operator key,
/// wider than the box's own scoped one, which it would replace on the
/// home), the Keychain, and the `~/.pt` files ptxp owns on the box.
fn never_a_move_file(p: &std::path::Path, home: &std::path::Path, rel: &str) -> Option<&'static str> {
    let canon = |q: std::path::PathBuf| std::fs::canonicalize(&q).unwrap_or(q);
    let mut login = vec![home.join(".config/platinum"), canon(ptxp_api::paths::config_dir())];
    if let Some(x) = std::env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
        login.push(canon(std::path::PathBuf::from(x).join("platinum")));
    }
    if login.iter().any(|d| p.starts_with(d)) || rel == ".config/platinum" || rel.starts_with(".config/platinum/") {
        return Some("this computer's Platinum login never goes to a box (each box has its own key)");
    }
    if p.starts_with(home.join("Library/Keychains")) {
        return Some("the Keychain moves one item at a time (ptxp move-secret --keychain)");
    }
    if rel == ".pt" || rel.starts_with(".pt/") {
        return Some("~/.pt is ptxp's own folder on the box");
    }
    None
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
        let fix = format!("f={}; [ -e \"$f\" ] && chown dev:dev \"$f\" && chmod 600 \"$f\"; {}; chown dev:dev /home/dev/.pt/secrets /home/dev/.pt/secrets/* 2>/dev/null; true", exec::sh_quote(&f), ptxp_move::sessions::CHOWN_UP);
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
                "repository"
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

    #[test]
    fn move_file_makes_one_file_work_on_a_box() {
        let h = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(h.path()).unwrap();
        let w = |rel: &str, data: &[u8]| {
            let p = home.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, data).unwrap();
        };
        w(".kube/config", format!("certificate: {}/.kube/ca.crt\n", home.display()).as_bytes());
        w(".docker/config.json", br#"{"auths":{"r":{"auth":"ZmFrZQ=="}},"credsStore":"desktop"}"#);
        w(".docker/contexts/meta.json", b"{}");
        w(".kortix/worktrees/registry.json", b"{}");
        w("bin/tool", &[0xcf, 0xfa, 0xed, 0xfe, 1, 2]);
        w(".pgpass", b"localhost:5432:*:me:fake\n");
        let (dst, data) = file_for_box(&home, "~/.kube/config").unwrap();
        assert_eq!((dst.as_str(), String::from_utf8(data).unwrap()), ("/.kube/config", "certificate: /home/dev/.kube/ca.crt\n".to_string()));
        let (_, d) = file_for_box(&home, &home.join(".docker/config.json").display().to_string()).unwrap();
        let d = String::from_utf8(d).unwrap();
        assert!(d.contains("ZmFrZQ==") && !d.contains("credsStore"));
        assert_eq!(file_for_box(&home, "~/.pgpass").unwrap().1, b"localhost:5432:*:me:fake\n");
        for no in ["~/.docker/contexts/meta.json", "~/.kortix/worktrees/registry.json", "~/bin/tool", "~/.kube", "~/missing", "/etc/hosts", "~"] {
            assert!(file_for_box(&home, no).is_err(), "{no}");
        }
    }

    /// A symlink out of the home is outside it; this computer's own
    /// Platinum login and ptxp's ~/.pt never move, by any name.
    #[test]
    fn move_file_refuses_symlinks_out_and_the_platinum_login() {
        let h = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(h.path()).unwrap();
        std::fs::write(outside.path().join("secret"), b"not yours").unwrap();
        std::os::unix::fs::symlink(outside.path().join("secret"), home.join("x")).unwrap();
        let e = file_for_box(&home, "~/x").unwrap_err().to_string();
        assert!(e.contains("not a file under your home"), "{e}");
        std::fs::create_dir_all(home.join(".config/platinum")).unwrap();
        std::fs::write(home.join(".config/platinum/credentials"), b"{}").unwrap();
        assert!(file_for_box(&home, "~/.config/platinum/credentials").is_err());
        // Through a symlink with an innocent name, too.
        std::os::unix::fs::symlink(home.join(".config/platinum/credentials"), home.join("innocent.json")).unwrap();
        assert!(file_for_box(&home, "~/innocent.json").is_err());
        // And never onto ~/.pt or the box's own login, by a link's name.
        std::fs::write(home.join("plain"), b"x").unwrap();
        std::fs::create_dir_all(home.join(".pt")).unwrap();
        std::os::unix::fs::symlink(home.join("plain"), home.join(".pt/manifest.json")).unwrap();
        assert!(file_for_box(&home, "~/.pt/manifest.json").is_err());
        // A symlink inside the home to a file inside it is fine.
        std::os::unix::fs::symlink(home.join("plain"), home.join("alias")).unwrap();
        assert_eq!(file_for_box(&home, "~/alias").unwrap().0, "/alias");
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
